import { eligibleReviewConfig, reviewEffortLevels, selectReviewModel } from './review-selection.js'
import { execSync, execFileSync } from 'child_process'
import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import chalk from 'chalk'
import type { Config, RepoWorkflowStep } from '../config/schema.js'
import { filterStepsByTypes } from './repo-workflow.js'
import type { PREvent } from '../github/webhook.js'
import type { PROrigin } from '../github/detector.js'
import { vendorDisplayName, type Vendor } from '../lib/vendor.js'
import { runCodexReview } from '../reviewers/codex.js'
import { runClaudeReview } from '../reviewers/claude.js'
import { runOpenCodeReview } from '../reviewers/opencode.js'
import { runFixStep, runCodexFixStep, runOpenCodeFixStep } from '../reviewers/fix.js'
import { runConflictResolveForVendor, findConflictedFiles } from '../reviewers/conflict-resolve.js'
import { parseVerdict, prependVerdictToComment, NULL_VERDICT_WARNING, applySeverityGate, SEVERITY_GATE_NOTE, DOC_ONLY_GATE_NOTE, detectInconclusiveReview, reviewHasNoFindings } from '../lib/verdict.js'
import { createGithubClient, postReviewComment, getLastCrossCheckCommentId, getLastCrossCheckReviewComment } from '../github/client.js'
import type { Octokit } from 'octokit'
import { fetchCommentsAfter, selectHumanFeedback, formatHumanFeedback } from '../lib/human-feedback.js'
import { autoFixBranchName, autoFixPRIntro, sourcePRHasMerged } from '../github/superseded-fix-pr.js'
import { verifyReviewedSha, isVerifiedReviewedSha, reviewedShaRejection } from '../github/reviewed-sha.js'
import { resolveLinearAuth, withWorker, type ResolvedLinearAuth } from '../linear/identity.js'
import { notifyLinear } from '../linear/notify.js'
import { shouldPostToLinear } from '../linear/comment.js'
import { getLinearCredentials, resolveReviewerToken } from '../config/loader.js'
import { acquireRemoteLock, releaseRemoteLock } from '../github/review-status.js'
import { log as fileLog, logError, classifyError, type LogEntry } from '../lib/logger.js'
import { buildCommitTrailers, parseAnnotation } from '../lib/annotation.js'
import { shaCovers } from '../lib/pr-workflow-state.js'
import { resolveClaudeModel, resolveCodexModel, resolveOpenCodeModel } from '../lib/review-models.js'
import { resolveReviewStrategy, escalate, clampToLevels, isDocOnlyChange, type PRContext, type ResolvedStrategy } from './review-strategy.js'
import { CLAUDE_EFFORT_LEVELS, CODEX_EFFORT_LEVELS, OPENCODE_EFFORT_LEVELS } from '../config/schema.js'
import { buildStepIdentityFields, type StepIdentityFields } from '../lib/event-fields.js'
import { planAutoFixDelivery, forceWithLeaseArgs, parseLsRemoteOid, isLeaseRejection, assessFixBranchOwnership, isInvalidBaseError } from '../lib/auto-fix-branch.js'
import type { FixBranchPR } from '../lib/auto-fix-branch.js'
import { prOpenToVerdictMs } from '../lib/adoption.js'
import { buildAttributionFooter, buildFixAppliedCommentBody, buildFixFailedCommentBody, buildConflictResolvedCommentBody, buildRetriedReviewBanner } from '../lib/comment-bodies.js'
import { linearWritePossible, loadWorkflow, loadHarnessSection, evaluateWhen, DEFAULT_REVIEW_INSTRUCTIONS, type StepResult, type WorkflowStep } from '../lib/workflow.js'
import { reviewReceipt } from './run-outcome.js'
import { prepareReviewPlan, finishReviewOrFallback, savePublishedReview, assertReviewFresh } from '../lib/review-memory.js'
import type { PRPhase } from '../lib/board.js'
import { isSubscriptionLimitError, isTransientVendorError, isVendorFailoverError } from '../lib/smart-switch.js'
import { tierTimeoutMs } from '../reviewers/tier-timeouts.js'
import { loadSkillCatalog } from '../skills/catalog.js'
import { createSkillActivationSession, type SkillActivationSession } from '../skills/broker.js'
import { formatSkillAttribution } from '../skills/attribution.js'
import { parseAuthorAttribution } from './author-attribution.js'
import { CompromisedCloneError, gitCredentialEnv, runGitWithoutHooks, changedFilesVsBase } from './clone.js'

const MAX_CROSSCHECK_COMMITS = 5
const FIX_RETRY_DELAY_MS = 2 * 60 * 1000
const REVIEW_RETRY_DELAY_MS = 2 * 60 * 1000

// Per-vendor configured timeout (seconds) → execa milliseconds, or undefined when
// unset so the reviewer falls back to its built-in default. A per-run override
// (ctx.overrideTimeoutMs, set by --timeout / --crazy / --halfcrazy) always wins
// over this; 0 from that override means "no cap" and is preserved by `??`.
function vendorTimeoutMs(timeoutSec: number | null): number | undefined {
  return timeoutSec == null ? undefined : timeoutSec * 1000
}

// Auth and quota/credit failures are operator/vendor-capacity issues that won't
// self-heal through an immediate retry. Transient subprocess failures can retry.
export function isRetryableFixError(err: unknown): boolean {
  if (err instanceof CompromisedCloneError) return false
  const msg = err instanceof Error ? err.message : String(err)
  return !/auth failure|not logged in|claude auth/i.test(msg) && !isSubscriptionLimitError(err)
}

// Transient model API errors (rate-limit, provider 5xx, overloaded, transport
// failures) are safe to retry
// with a delay. Auth, budget, and subscription-limit errors are operator/capacity
// issues that don't self-heal and should surface immediately.
function isTransientApiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  if (/quota|credit|plan.?limit/i.test(msg)) return false
  return isTransientVendorError(err)
}

// When a PR has already been reviewed, subsequent webhook runs treat every
// 'review' step as a 'recheck' so the first review's CR result is preserved.
export function getEffectiveStepType(stepType: string, isRecheckRun: boolean): string {
  return stepType === 'review' && isRecheckRun ? 'recheck' : stepType
}

// Counts crosscheck-authored commits unique to this PR (ahead of base) rather
// than the branch's full history. Long-lived integration branches like
// `staging` accumulate [crosscheck] commits from many merged PRs — counting
// those would trip the per-PR fix-loop guard immediately and skip fix/recheck.
//
// Fails closed: when `origin/<base>` isn't available (e.g. clone fetched the
// base ref with `base_branch_fetch_skipped`), fall back to the full-history
// count rather than returning 0. Over-counting can stop fix early; returning 0
// would silently disable the cap and let runaway fix loops keep pushing.
export interface CrosscheckCommitCount {
  count: number
  /**
   * false when origin/<base> was unavailable and the count covers the whole
   * history rather than just this PR. Such a count is an upper bound, usually a
   * wild over-count, and must be reported as such rather than as a real limit hit.
   */
  scoped: boolean
}

export function countCrosscheckCommitsForPRDetailed(tmpDir: string, baseRef: string): CrosscheckCommitCount {
  const runLog = (args: string[]): string =>
    execFileSync(
      'git',
      ['log', '--oneline', ...args],
      { cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
  const count = (out: string): number => out.split('\n').filter(l => l.includes('[crosscheck]')).length

  try {
    return { count: count(runLog([`origin/${baseRef}..HEAD`])), scoped: true }
  } catch {
    // Scoped range unavailable — fall back to full history so the cap still
    // applies. Over-counts when the branch has prior merged crosscheck commits,
    // but that's preferable to bypassing the safety guard.
    try {
      return { count: count(runLog([])), scoped: false }
    } catch {
      return { count: 0, scoped: false }
    }
  }
}

export function countCrosscheckCommitsForPR(tmpDir: string, baseRef: string): number {
  return countCrosscheckCommitsForPRDetailed(tmpDir, baseRef).count
}

// Subset of WorkflowContext + accumulators the workflow_complete event needs.
// Kept narrow so this can be tested without constructing a full WorkflowContext.
// How the workflow was triggered. Included in workflow_complete, review_complete,
// fix_complete, and conflict_resolve_complete so log analysis can segment outcomes
// by entry point (e.g. kickass vs webhook vs direct run).
export type WorkflowTrigger = 'run' | 'kickass' | 'watch' | 'serve' | 'backtrace' | 'comment'

export interface WorkflowCompleteInputs {
  owner: string
  repoName: string
  prNumber: number
  workflowId: string
  workflowStart: number
  stepsRun: string[]
  results: Record<string, StepResult>
  workflowFailed: boolean
  round?: number
  trigger?: WorkflowTrigger
  qualityTier?: string
  workflowError?: unknown
  failedStep?: string
  now?: number  // injectable for testing total_duration_ms; defaults to Date.now()
}

// Reasons workflow can end. Today's runner emits only 'completed' and 'error';
// 'progress_gate' arrives with the single-gate work (PR-C of the redesign) and
// 'max_iterations' with the loop primitive (PR-D). 'manual_abort' is reserved
// for SIGINT/SIGTERM-driven exits — the current signal handler bypasses the
// finally so it's not wired up here yet.
export type WorkflowEndedReason =
  | 'completed'
  | 'error'
  | 'progress_gate'
  | 'max_iterations'
  | 'manual_abort'

export function buildWorkflowCompleteEvent(
  inputs: WorkflowCompleteInputs,
): Record<string, unknown> {
  const stepValues = Object.values(inputs.results)
  const lastVerdict = stepValues.reverse().find(r => r.verdict !== undefined)?.verdict ?? null
  const lastStep = inputs.stepsRun.length > 0 ? inputs.stepsRun[inputs.stepsRun.length - 1] : null
  const endedReason: WorkflowEndedReason = inputs.workflowFailed ? 'error' : 'completed'
  const now = inputs.now ?? Date.now()
  const rawErrorMessage = inputs.workflowError instanceof Error ? inputs.workflowError.message : inputs.workflowError !== undefined ? String(inputs.workflowError) : undefined
  const errorMessage = rawErrorMessage !== undefined && rawErrorMessage.length > 500
    ? `${rawErrorMessage.slice(0, 500)} …[truncated]`
    : rawErrorMessage

  const totalTokens = stepValues.reduce((s, r) => s + (r.tokens_used ?? 0), 0)
  // Only emit split fields when at least one step actually recorded them — avoid
  // emitting 0/0 for codex-only or fix-only workflows where splits are unavailable.
  const hasSplits = stepValues.some(r => r.input_tokens !== undefined || r.output_tokens !== undefined)
  const totalInputTokens = hasSplits ? stepValues.reduce((s, r) => s + (r.input_tokens ?? 0), 0) : undefined
  const totalOutputTokens = hasSplits ? stepValues.reduce((s, r) => s + (r.output_tokens ?? 0), 0) : undefined
  const vendorsUsed = [...new Set(stepValues.map(r => r.vendor).filter(Boolean))]

  return {
    level: inputs.workflowFailed ? 'warn' : 'info',
    event: 'workflow_complete',
    repo: `${inputs.owner}/${inputs.repoName}`,
    pr: inputs.prNumber,
    workflow_id: inputs.workflowId,
    steps_run: inputs.stepsRun,
    last_step: lastStep,
    last_verdict: lastVerdict,
    ended_reason: endedReason,
    total_duration_ms: now - inputs.workflowStart,
    ...(totalTokens > 0 && { total_tokens: totalTokens, ...(hasSplits && { total_input_tokens: totalInputTokens, total_output_tokens: totalOutputTokens }) }),
    ...(vendorsUsed.length > 0 && { vendors_used: vendorsUsed }),
    ...(inputs.qualityTier !== undefined && { quality_tier: inputs.qualityTier }),
    ...(inputs.round !== undefined && { round: inputs.round }),
    ...(inputs.trigger !== undefined && { trigger: inputs.trigger }),
    ...(inputs.failedStep !== undefined && { failed_step: inputs.failedStep }),
    ...(errorMessage !== undefined && { error_message: errorMessage, error_category: classifyError(rawErrorMessage ?? '') }),
  }
}

// Returns true when fix/recheck steps should be skipped because the configured
// max_rounds cap has been reached. The review step (even when coerced to recheck)
// is never skipped — it always produces a verdict for the current push.
export function exceedsMaxRounds(
  effectiveType: string,
  originalStepType: string,
  maxRounds: number,
  round: number | undefined,
): boolean {
  if (round === undefined) return false
  if (effectiveType === 'fix') return round > maxRounds
  if (effectiveType === 'conflict-resolve') return round > maxRounds
  // Recheck step from the workflow (not a review coerced to recheck) is gated
  if (effectiveType === 'recheck' && originalStepType !== 'review') return round > maxRounds
  return false
}

// True when any step recorded in this session applied at least one change
// (fix or conflict-resolve). Used to decide whether a following recheck has
// anything new to evaluate.
export function anyFixApplied(results: Record<string, StepResult>): boolean {
  return Object.values(results).some(r => (r.applied_count ?? 0) > 0)
}

export type FixDeliveryMode = 'pull_request' | 'commit' | 'comment'

// How a fix should be delivered once its edits are applied. Fork PRs are handled
// upstream (the fix step skips them with `fork_pr`), so by the time delivery runs
// the PR branch is one we can push to. Both `commit` and `pull_request` therefore
// land the fix directly on the PR's own branch — keeping the fix, recheck, and
// approval on the original PR. The ONLY difference: `pull_request` may fall back
// to opening a separate follow-up PR if that push can't succeed (e.g. the PR was
// merged and its branch deleted, or the branch is protected), whereas `commit`
// surfaces the push failure and `comment` never pushes at all.
//   'branch'                 → commit + push onto the PR branch; no fallback
//   'branch-then-separate-pr'→ same, but fall back to a follow-up PR on push failure
//   'comment'                → post the diff as a suggestion, no push
export type FixLanding = 'branch' | 'branch-then-separate-pr' | 'comment'
export function resolveFixLanding(deliveryMode: FixDeliveryMode): FixLanding {
  switch (deliveryMode) {
    case 'comment': return 'comment'
    case 'commit': return 'branch'
    case 'pull_request': return 'branch-then-separate-pr'
  }
}

export interface PRPhaseData {
  phase?: PRPhase
  verdict?: string | null
  commentCount?: number
  fixCount?: number
  recheckVerdict?: string | null
  crTokens?: number
  recheckTokens?: number
  fixTokens?: number
  crReviewer?: string
  recheckReviewer?: string
  qualityTier?: string
}

export interface WorkflowContext {
  owner: string
  repoName: string
  prNumber: number
  pr: PREvent['pull_request']
  tmpDir: string
  token: string
  config: Config
  origin: PROrigin
  reviewStart: number
  log: (msg: string) => void
  onPhaseChange: (label: string, data?: PRPhaseData) => void
  // SHAs crosscheck pushed — used to skip self-triggered synchronize events
  crosscheckShas: Set<string>
  // When true, all 'review' steps are coerced to 'recheck' steps — preserving
  // the first round's CR result on the board while still posting a verdict.
  isRecheckRun?: boolean
  // 1-based round counter passed to log events and the board display.
  round?: number
  // When true, review output is printed but the GitHub comment is not posted
  // and the fix step is skipped. Used by `crosscheck run --dry-run`.
  dryRun?: boolean
  // Linear identity resolved once at the command-run boundary and reused across
  // every round, so a multi-round run mints exactly one token.
  linearAuth?: ResolvedLinearAuth | null
  // Override the steps to execute instead of loading from workflow.yml.
  // Used by `crosscheck run --steps` to run only a subset of the pipeline.
  steps?: import('./workflow.js').WorkflowStep[]
  // True only when `steps` came from an explicit `--steps` on the command line.
  // Distinguishes a person asking for one step right now from the several
  // internal callers that also narrow `steps` (resume, kickass dispatch, the
  // crazy/halfcrazy fix→recheck loop), and from standing policy like repo config
  // or `crosscheck alter`.
  //
  // Two class decisions yield to it, for the same reason: narrowing the step set
  // (see planStepsForClass) and skipping the PR outright on a null tier. A person
  // who types `--steps review` on a lockfile PR has already been told the class
  // would skip it and asked anyway; silently doing nothing is the #318 failure in
  // a second place.
  stepsExplicitlyScoped?: boolean
  // When smart-switch is active, route to this vendor if the step's configured
  // reviewer resolves to a disabled vendor rather than skipping the step.
  smartSwitchFallback?: Vendor
  // Caller-supplied array the runner appends to whenever it sets a remote
  // pending status on a newly pushed sha (currently only from conflict-resolve).
  // Lets the command-layer signal handler release those shas if SIGINT/SIGTERM
  // fires mid-workflow — otherwise process.exit bypasses the runner's finally
  // and the pending status is leaked indefinitely on GitHub.
  pushedShas?: string[]
  // Optional review comment selected by the caller. Used by operator flows that
  // already scanned the PR and want fix-only runs to avoid reselecting a
  // different comment after dispatch.
  initialReviewComment?: {
    id?: number
    body: string
  }
  // When set, overrides step.max_rounds for all fix and recheck steps in this
  // run. Pass Infinity to disable the per-step cap entirely (used by --crazy /
  // --halfcrazy modes, which apply their own outer ceiling instead).
  overrideMaxRounds?: number
  // Loop mode set by --crazy / --halfcrazy. Included in review_complete and
  // step_skipped log events so operators can filter loop activity in logs.
  roundMode?: 'crazy' | 'halfcrazy'
  // Reviewer subprocess timeout override. 0 = no cap (crazy/halfcrazy).
  // When undefined, each reviewer uses its built-in default.
  overrideTimeoutMs?: number
  // How this workflow was triggered — logged in step events for analysis segmentation.
  trigger?: WorkflowTrigger
  // Linked tracker issue rendered as a prompt block (see issues/enrich.ts).
  // Injected into review/recheck prompts so the reviewer judges against the
  // stated goal; undefined when enrichment is off or the issue didn't resolve.
  issueContext?: string
  // Called when a vendor failure is eligible for an immediate same-step
  // fallback. Long-lived commands use this to activate smart-switch without
  // failing the current PR first.
  onVendorFailure?: (failedVendor: Vendor, fallbackVendor: Vendor | null, reason: string, stepName: string) => void
  // Backward-compatible alias for integrations compiled against the earlier
  // quota-only callback name.
  onVendorLimit?: (failedVendor: Vendor, fallbackVendor: Vendor | null, reason: string, stepName: string) => void
  // Token used to post review output. Resolved from github.app when configured
  // (a bot identity), otherwise identical to `token`. Callers that already
  // resolved it can pass it in; runWorkflow resolves it per PR otherwise.
  reviewerToken?: string
}

export interface WorkflowResult {
  verdict: string | null
  /** Set when the review strategy classified the PR as not worth reviewing
   *  (e.g. a lockfile-only change). Carries the matched class id. */
  strategySkipped?: string
  // Sum of applied_count across all fix steps; 0 means fix ran but made no
  // changes. Suggestions leave this unset as they do not update the PR.
  fixAppliedCount?: number
  // Stop automatic rounds until the author applies the suggested patch.
  fixSuggested?: boolean
  // When fixAppliedCount is undefined, the reason the fix step was skipped
  // (e.g. 'fix_error', 'commit_limit_reached', 'no_vendor', 'fork_pr').
  // Lets callers distinguish transient errors from structural skips.
  fixSkipReason?: string
  // Latest review/recheck comment produced by this workflow. Operator loops
  // feed this into the next fix round so fixes target the freshest failed
  // recheck instead of falling back to the original review comment.
  latestReviewComment?: {
    id?: number
    body: string
  }
  /** What each dispatched step actually did. Lets a caller tell "ran and found
   *  nothing" apart from "never ran", which the verdict alone cannot express —
   *  every step of a conflict-resolve run can skip and still leave verdict null,
   *  exactly like a review that approved nothing. */
  stepOutcomes?: StepOutcomes
}

export interface StepOutcomes {
  /** Steps that executed. A dispatched step with no recorded result counts as
   *  ran: only an explicit skip is evidence that nothing happened. */
  ran: string[]
  /** Steps dispatched but skipped, each with the reason recorded on its
   *  step_skipped log entry. */
  skipped: { step: string; reason: string }[]
  /** What the steps in `ran` actually produced, keyed by step name. Omitted
   *  when nothing was recorded, so a caller comparing whole objects still sees
   *  the two-field shape. Names alone cannot express the outcome that matters
   *  most here: a review that ran, cost full tokens, and yielded no parseable
   *  verdict is in `ran` exactly like one that approved. */
  ranDetail?: Record<string, RanStepDetail>
}

export interface RanStepDetail {
  vendor?: string
  tokensUsed?: number
  /** Fix steps only. 0 means the step ran and changed nothing. */
  appliedCount?: number
  /** Verdict-capable steps only — the key is present iff the step recorded a
   *  verdict field. `null` means it ran and produced no parseable verdict,
   *  which is not the same as a step that produces no verdicts at all. */
  verdict?: string | null
}

/**
 * How a PR class's step set composes with the pipeline the run was given.
 *
 * `narrowed` is the normal path: the class trims the configured pipeline and never
 * widens it, so a repo set to review-only stays review-only whatever the class
 * says — the same way per-repo `crosscheck alter` overrides compose.
 *
 * `bypassed` is the exception a `--steps` flag earns. Narrowing exists to stop a
 * class escalating past standing *policy*, and repo config and `alter` are both
 * policy. A `--steps` flag is not: it is a person naming the step they want on
 * this PR. Treating it as one more ceiling made the specific instruction lose to
 * the general one, so `ck run --steps recheck` on a `trivial` PR ran nothing and
 * exited 0 — indistinguishable from success to anything shelling out.
 *
 * Pure, so the composition rules are testable without a WorkflowContext.
 */
export type StepPlanOutcome = 'unchanged' | 'narrowed' | 'bypassed'

export interface StepPlan {
  steps: WorkflowStep[]
  outcome: StepPlanOutcome
  /** Step types the class permits, after dropping anything off the depth ladder. */
  classTypes: RepoWorkflowStep[]
  /** How many steps narrowing removed. Zero unless `outcome` is 'narrowed'. */
  dropped: number
  /** How many narrowing would have removed. Zero unless `outcome` is 'bypassed'. */
  wouldDrop: number
}

export function planStepsForClass(input: {
  configuredSteps: WorkflowStep[]
  classSteps: string[] | undefined
  stepsExplicitlyScoped: boolean
}): StepPlan {
  const { configuredSteps, classSteps, stepsExplicitlyScoped } = input
  const none = { steps: configuredSteps, outcome: 'unchanged' as const, classTypes: [], dropped: 0, wouldDrop: 0 }
  if (!classSteps || classSteps.length === 0) return none

  // Only the three depth-ladder types narrow. conflict-resolve is orthogonal to
  // depth and is handled by filterStepsByTypes, which keeps it whenever the depth
  // permits code modification — so it must not be treated as a class step here.
  const classTypes = classSteps.filter(
    (t): t is RepoWorkflowStep => t === 'review' || t === 'fix' || t === 'recheck',
  )
  if (classTypes.length === 0) return none

  const narrowed = filterStepsByTypes(configuredSteps, classTypes)
  const delta = configuredSteps.length - narrowed.length

  if (stepsExplicitlyScoped) {
    return { steps: configuredSteps, outcome: delta > 0 ? 'bypassed' : 'unchanged', classTypes, dropped: 0, wouldDrop: delta }
  }
  return { steps: narrowed, outcome: delta > 0 ? 'narrowed' : 'unchanged', classTypes, dropped: delta, wouldDrop: 0 }
}

// stepsRun holds every step the runner dispatched, skips included; results holds
// what each one did. Split them so callers can report a run where nothing
// happened without re-deriving the reasons from the log file.
export function summariseStepOutcomes(
  stepsRun: readonly string[],
  results: Record<string, StepResult>,
): StepOutcomes {
  const outcomes: StepOutcomes = { ran: [], skipped: [] }
  const detail: Record<string, RanStepDetail> = {}
  for (const name of new Set(stepsRun)) {
    const result = results[name]
    if (result?.skipped) { outcomes.skipped.push({ step: name, reason: result.skipReason ?? 'unknown' }); continue }
    outcomes.ran.push(name)
    if (!result) continue
    const entry: RanStepDetail = {
      ...(result.vendor !== undefined && { vendor: result.vendor }),
      ...(result.tokens_used !== undefined && { tokensUsed: result.tokens_used }),
      ...(result.applied_count !== undefined && { appliedCount: result.applied_count }),
      // Spread on key presence, not on truthiness: `verdict: null` is the whole
      // point of recording this, and a falsiness check would drop it.
      ...('verdict' in result && { verdict: result.verdict ?? null }),
    }
    if (Object.keys(entry).length > 0) detail[name] = entry
  }
  if (Object.keys(detail).length > 0) outcomes.ranDetail = detail
  return outcomes
}

// Accumulates outcomes across the fix→recheck rounds of one invocation, so the
// completion line reports whether the run as a whole did work: a first round
// that skips everything followed by a round that applies a fix is not a
// "no step ran" run.
//
// Running once wins over skipping any number of times — the step demonstrably
// happened. A step skipped in several rounds is reported once, carrying its
// latest reason: that is the state the run ended in, and listing the same step
// several times reads as several distinct problems.
export function mergeStepOutcomes(
  base: StepOutcomes | undefined,
  next: StepOutcomes | undefined,
): StepOutcomes | undefined {
  if (!base) return next
  if (!next) return base
  const ran = [...new Set([...base.ran, ...next.ran])]
  const ranSet = new Set(ran)
  // Map.set on an existing key overwrites the reason but keeps the original
  // position, so order stays first-seen while the reason stays last-seen.
  const skipped = new Map<string, string>()
  for (const entry of [...base.skipped, ...next.skipped]) {
    if (!ranSet.has(entry.step)) skipped.set(entry.step, entry.reason)
  }
  // A step observed again in the later round is re-described by it, wholesale:
  // a review that produced no verdict in round 1 and APPROVE in round 2 must not
  // keep round 1's `verdict: null`, or the report calls a judged run unjudged.
  const nextRan = new Set(next.ran)
  const ranDetail: Record<string, RanStepDetail> = {}
  for (const [step, detail] of Object.entries(base.ranDetail ?? {})) {
    if (!nextRan.has(step)) ranDetail[step] = detail
  }
  Object.assign(ranDetail, next.ranDetail ?? {})
  return {
    ran,
    skipped: [...skipped].map(([step, reason]) => ({ step, reason })),
    ...(Object.keys(ranDetail).length > 0 && { ranDetail }),
  }
}

function countComments(reviewText: string): number {
  const bullets = (reviewText.match(/^[-*•]\s/gm) ?? []).length
  const numbered = (reviewText.match(/^\d+\.\s/gm) ?? []).length
  return bullets + numbered
}

type PriorityTask = 'review' | 'fix' | 'conflict_resolve'

function priorityTaskForStep(stepType: string): PriorityTask {
  if (stepType === 'conflict-resolve') return 'conflict_resolve'
  if (stepType === 'fix') return 'fix'
  return 'review'
}

function originVendorOf(origin: PROrigin): Vendor | null {
  return origin === 'claude' || origin === 'codex' || origin === 'opencode' ? origin : null
}

// Configured order first, then any other enabled/capable vendor so a newly
// enabled agent is still usable without re-running onboard. An empty configured
// list returns [] — callers then use the legacy codex-first order, which keeps
// pre-priority configs byte-for-byte behaviourally identical.
function priorityOrder(task: PriorityTask, config: Config, stepType: string): Vendor[] {
  const configured = config.agent_priority?.[task] ?? []
  if (configured.length === 0) return []
  const usable = (vendor: Vendor): boolean => config.vendors[vendor].enabled && supportsStep(vendor, stepType)
  const ordered = configured.filter(usable)
  for (const vendor of ['claude', 'codex', 'opencode'] as const) {
    if (usable(vendor) && !ordered.includes(vendor)) ordered.push(vendor)
  }
  return ordered
}

function legacyAutoReviewer(origin: PROrigin, config: Config): Vendor | null {
  if (origin === 'claude' && config.vendors.codex.enabled) return 'codex'
  if (origin === 'claude' && config.vendors.opencode.enabled) return 'opencode'
  if (origin === 'codex' && config.vendors.claude.enabled) return 'claude'
  if (origin === 'codex' && config.vendors.opencode.enabled) return 'opencode'
  if (origin === 'opencode' && config.vendors.claude.enabled) return 'claude'
  if (origin === 'opencode' && config.vendors.codex.enabled) return 'codex'
  if (config.vendors.codex.enabled) return 'codex'
  if (config.vendors.claude.enabled) return 'claude'
  if (config.vendors.opencode.enabled) return 'opencode'
  return null
}

function resolveReviewer(
  reviewer: string,
  origin: PROrigin,
  config: Config,
  fallback?: Vendor,
  stepType: string = 'review',
): Vendor | null {
  const originVendor = originVendorOf(origin)
  const task = priorityTaskForStep(stepType)
  const writesCode = stepType === 'fix' || stepType === 'conflict-resolve'

  if (reviewer === 'origin') {
    // Fix and conflict-resolve deliberately start from the PR author's own
    // agent — it has the most context on the change. The configured order only
    // decides who runs when the author is human or that agent is unavailable.
    if (originVendor && config.vendors[originVendor].enabled && supportsStep(originVendor, stepType)) return originVendor
    if (writesCode) {
      const preferred = priorityOrder(task, config, stepType)[0]
      if (preferred) return preferred
    }
    return fallback && config.vendors[fallback].enabled ? fallback : null
  }
  if (reviewer === 'auto') {
    if (writesCode && originVendor && config.vendors[originVendor].enabled && supportsStep(originVendor, stepType)) {
      return originVendor
    }
    let ordered = priorityOrder(task, config, stepType)
    if (ordered.length === 0) return legacyAutoReviewer(origin, config)
    // Review is cross-vendor even when the author's agent tops the list. Fall
    // back to it only when it is the sole enabled/capable vendor.
    if (!writesCode && ordered.length > 1 && originVendor) {
      const crossVendor = ordered.filter(vendor => vendor !== originVendor)
      if (crossVendor.length > 0) ordered = crossVendor
    }
    return ordered[0] ?? null
  }
  if (reviewer === 'claude') return config.vendors.claude.enabled ? 'claude' : (fallback && config.vendors[fallback].enabled ? fallback : null)
  if (reviewer === 'codex') return config.vendors.codex.enabled ? 'codex' : (fallback && config.vendors[fallback].enabled ? fallback : null)
  if (reviewer === 'opencode') return config.vendors.opencode.enabled ? 'opencode' : (fallback && config.vendors[fallback].enabled ? fallback : null)
  return null
}

// Exported for tests and for review call sites that need the cross-vendor rule.
export function resolveReviewVendor(
  stepReviewer: string,
  origin: PROrigin,
  config: Config,
  fallback?: Vendor,
): Vendor | null {
  return resolveReviewer(stepReviewer, origin, eligibleReviewConfig(config), fallback, 'review')
}

function supportsStep(vendor: Vendor, stepType: string): boolean {
  void vendor
  return stepType === 'review' || stepType === 'recheck' || stepType === 'fix' || stepType === 'conflict-resolve'
}

function resolveLimitFallbackVendor(failedVendor: Vendor, stepType: string, config: Config): Vendor | null {
  const ordered = priorityOrder(priorityTaskForStep(stepType), config, stepType)
    .filter(vendor => vendor !== failedVendor)
  if (ordered.length > 0) return ordered[0]

  const candidates: Vendor[] = failedVendor === 'claude'
    ? ['codex', 'opencode']
    : failedVendor === 'codex'
      ? ['claude', 'opencode']
      : ['claude', 'codex']
  for (const candidate of candidates) {
    if (config.vendors[candidate].enabled && supportsStep(candidate, stepType)) return candidate
  }
  return null
}

function notifyVendorFailure(
  ctx: WorkflowContext,
  failedVendor: Vendor,
  fallbackVendor: Vendor | null,
  reason: string,
  stepName: string,
): void {
  const handler = ctx.onVendorFailure ?? ctx.onVendorLimit
  handler?.(failedVendor, fallbackVendor, reason, stepName)
}

// ─── commit subjects ──────────────────────────────────────────────────────────
// The vendor is a parameter, not a constant: the vendor that ran the step is
// known at every call site, and a subject crediting a different one contradicts
// the Crosscheck-Reviewer trailer on its own commit.
// The `[crosscheck]` prefix and the step word after it are parsed —
// countCrosscheckCommitsForPR greps the prefix to enforce the commit cap — so
// only the trailing attribution varies.

export function fixCommitSubject(appliedCount: number, vendor: Vendor): string {
  return `[crosscheck] fix: apply ${appliedCount} fix${appliedCount !== 1 ? 'es' : ''} from code review — by ${vendorDisplayName(vendor)}`
}

export function fixPRCommitSubject(prNumber: number, vendor: Vendor): string {
  return `[crosscheck] fix: apply CR fixes from review of PR #${prNumber} — by ${vendorDisplayName(vendor)}`
}

export function conflictResolveCommitSubject(conflictCount: number, vendor: Vendor): string {
  return `[crosscheck] resolve: resolve ${conflictCount} conflict${conflictCount !== 1 ? 's' : ''} — by ${vendorDisplayName(vendor)}`
}

// Extends resolveReviewer with a human-origin fallback for the steps that write
// code (fix, conflict-resolve).
// Scoped to reviewer: 'origin' only — other reviewer types (claude, codex, auto)
// already encode explicit vendor intent and need no fallback.
// When origin is 'human' and no vendor resolved, honours routing.fallback_reviewer
// so the step respects the same routing intent as the review step.
// 'auto' resolves against the vendors that can actually run stepType, so a step
// only one vendor supports doesn't fall back to the other and skip a line later.
// An explicit 'claude'/'codex' is an operator decision and is honoured as written
// even when that vendor cannot run the step — the caller then reports a precise
// unsupported-step skip instead of silently substituting a different vendor.
// null disables the fallback entirely.
function resolveStepVendor(
  stepType: string,
  stepReviewer: string,
  origin: PROrigin,
  config: Config,
  fallback?: Vendor,
): { vendor: Vendor | null; usedHumanFallback: boolean; substitutedOriginVendor?: Vendor } {
  const vendor = resolveReviewer(stepReviewer, origin, config, fallback, stepType)

  // Every current step supports every vendor, so this substitution is a guard
  // for future step capabilities rather than a live path. It stays scoped to
  // origin-derived assignment: an explicit reviewer choice or
  // routing.fallback_reviewer is an operator decision and must be reported
  // precisely instead of silently swapped.
  if (
    stepReviewer === 'origin' &&
    (origin === 'claude' || origin === 'codex' || origin === 'opencode') &&
    vendor !== null &&
    !supportsStep(vendor, stepType)
  ) {
    const capable: Vendor = vendor === 'claude' ? 'codex' : 'claude'
    if (config.vendors[capable].enabled && supportsStep(capable, stepType)) {
      return { vendor: capable, usedHumanFallback: false, substitutedOriginVendor: vendor }
    }
  }

  // A configured task order is the human-origin fallback now, so report it as
  // one: the fix/conflict-resolve callers use this flag for their fallback log.
  const humanOriginPriority = stepReviewer === 'origin' && origin === 'human'
    && priorityOrder(priorityTaskForStep(stepType), config, stepType).length > 0
  if (vendor !== null && humanOriginPriority) {
    return { vendor, usedHumanFallback: true }
  }
  if (vendor !== null || origin !== 'human' || stepReviewer !== 'origin') {
    return { vendor, usedHumanFallback: false }
  }
  const fb = config.routing.fallback_reviewer
  let humanFallback: Vendor | null = null
  if (fb === 'claude') humanFallback = config.vendors.claude.enabled ? 'claude' : null
  else if (fb === 'codex') humanFallback = config.vendors.codex.enabled ? 'codex' : null
  else if (fb === 'opencode') humanFallback = config.vendors.opencode.enabled ? 'opencode' : null
  else if (fb !== null) {
    // 'auto': the configured task order wins; with no order configured, keep
    // the legacy codex-first preference. Either way, narrow to vendors that
    // support this step type.
    const usable = (v: Vendor): boolean => config.vendors[v].enabled && supportsStep(v, stepType)
    humanFallback = priorityOrder(priorityTaskForStep(stepType), config, stepType)[0]
      ?? (usable('codex') ? 'codex' : usable('claude') ? 'claude' : usable('opencode') ? 'opencode' : null)
  }
  if (!humanFallback) return { vendor: null, usedHumanFallback: false }
  return { vendor: humanFallback, usedHumanFallback: true }
}

// Exported so callers can detect when the fallback was applied (e.g. for logging).
export function resolveFixVendor(
  stepReviewer: string,
  origin: PROrigin,
  config: Config,
  fallback?: Vendor,
): { vendor: Vendor | null; usedHumanFallback: boolean; substitutedOriginVendor?: Vendor } {
  return resolveStepVendor('fix', stepReviewer, origin, config, fallback)
}

// The default workflow gives conflict-resolve `reviewer: origin`, so every PR
// crosscheck cannot attribute resolved to null here and skipped with 'no_vendor'
// — the fix step honoured routing.fallback_reviewer, this one did not.
export function resolveConflictResolveVendor(
  stepReviewer: string,
  origin: PROrigin,
  config: Config,
  fallback?: Vendor,
): { vendor: Vendor | null; usedHumanFallback: boolean; substitutedOriginVendor?: Vendor } {
  return resolveStepVendor('conflict-resolve', stepReviewer, origin, config, fallback)
}

// ─── pr_complexity helpers ────────────────────────────────────────────────────

const EXT_LANG: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
  mjs: 'javascript', cjs: 'javascript', py: 'python', go: 'go', java: 'java',
  rb: 'ruby', rs: 'rust', cs: 'csharp', cpp: 'cpp', cc: 'cpp', php: 'php',
  kt: 'kotlin', swift: 'swift',
}

function classifyFile(filePath: string): string {
  const lower = filePath.toLowerCase()
  const ext = lower.split('.').pop() ?? ''
  if (/\.(test|spec)\.[jt]sx?$/.test(lower) || /(\/__tests__\/|\/test\/|\/spec\/)/.test(lower)) return 'test'
  if (/\.(md|mdx|rst|txt)$/.test(lower)) return 'docs'
  if (/^(dockerfile|tf|hcl)$/.test(ext) || lower === 'dockerfile' || /\/(\.github|infra|k8s|docker|ci\/)/.test(lower)) return 'infra'
  if (/\.(css|scss|sass|less|html|svelte|vue)$/.test(lower) || /\.(tsx|jsx)$/.test(lower)) return 'frontend'
  if (/\/(components|pages|views|ui|client|browser|public|assets|styles)/.test(lower)) return 'frontend'
  if (/^(json|yml|yaml|toml|ini|cfg|env|lock)$/.test(ext)) return 'config'
  if (['ts', 'js', 'mjs', 'cjs', 'py', 'go', 'java', 'rb', 'rs', 'cs', 'cpp', 'cc', 'php', 'kt', 'swift'].includes(ext)) return 'backend'
  return 'other'
}

function diffBucket(totalLines: number): string {
  if (totalLines < 50) return 'tiny'
  if (totalLines < 200) return 'small'
  if (totalLines < 500) return 'medium'
  if (totalLines < 2000) return 'large'
  return 'xlarge'
}

/**
 * The clone and the PR fields classification reads. Narrower than
 * WorkflowContext so `crosscheck review`, which clones the same way but runs no
 * workflow, classifies through the same functions as run and watch.
 */
export interface PRContextSource {
  tmpDir: string
  pr: Pick<WorkflowContext['pr'], 'title' | 'base' | 'labels'>
}

/**
 * Builds the input the review strategy classifies on, from the already-cloned
 * working copy rather than the API — the runner has the repo on disk, so this
 * costs one `git diff` instead of a round trip.
 *
 * Returns null when the diff can't be read. Callers then fall back to the
 * configured tier, which is why `quality.tier` stays meaningful under smart mode.
 */
export function buildPRContext(ctx: PRContextSource): PRContext | null {
  const { tmpDir, pr } = ctx
  const changed = changedFilesVsBase(tmpDir, pr.base.ref)
  if (!changed) return null

  return {
    files: changed.files,
    additions: changed.additions,
    deletions: changed.deletions,
    labels: pr.labels?.map(l => l.name) ?? [],
    title: pr.title,
    baseRef: pr.base.ref,
    ...(pr.base.repo.default_branch !== undefined && { defaultBranch: pr.base.repo.default_branch }),
  }
}

/**
 * Folds a resolved strategy into the quality config the reviewers receive, so
 * every downstream `quality.tier` read picks up the per-PR decision without
 * threading a new parameter through each vendor signature.
 *
 * A null strategy — fixed mode, or an unreadable diff — returns the config
 * untouched, which is why `quality.tier` remains the documented fallback.
 */
export function strategyQuality(
  quality: WorkflowContext['config']['quality'],
  strategy: ResolvedStrategy | null,
): WorkflowContext['config']['quality'] {
  if (!strategy?.tier) return quality
  return { ...quality, tier: strategy.tier }
}

/**
 * Applies the class's effort alongside its tier. Without this the strategy's
 * effort was resolved and logged but never sent, so the run line named a level
 * the CLI was never given.
 *
 * `accepted` is the vendor CLI's vocabulary, which is narrower than the model's:
 * the strategy escalates to `xhigh` on round 3 and claude-opus-5 reasons at that
 * level, but the claude CLI has no flag for it, so claudeEffort() mapped the
 * unknown value to `medium` — a round 3 weaker than round 2. Clamp here, where
 * the strategy meets the config, rather than at each CLI.
 */
export function strategyVendor<T extends { effort?: string }>(
  vendor: T,
  strategy: ResolvedStrategy | null,
  accepted: readonly string[],
): T {
  if (!strategy?.effort) return vendor
  const effort = clampToLevels(strategy.effort, accepted)
  if (effort === null) return vendor
  return { ...vendor, effort }
}
// NOTE on the asymmetry with `model`: an explicit vendors.*.model is honored
// over the strategy, but vendors.*.effort is not. That is deliberate rather than
// an oversight — `effort` carries a schema default, so a parsed config cannot
// distinguish "the user chose medium" from "nobody set it", and treating the
// default as a user choice would disable effort escalation for everyone. The
// override is documented in crosscheck.config.example.yml next to the model
// note; set `quality.mode: fixed` to keep a hand-set effort on every call.

/**
 * True when the strategy actually determined the model that ran.
 *
 * Judged from the resolved model rather than from config shape, because two
 * different configs defeat the tier map:
 *   - an explicit `vendors.*.model` outranks it, and
 *   - codex under subscription auth with no `model`/`model_tiers` resolves every
 *     tier to the CLI's own `default`, so fast/balanced/thorough are the same run.
 * In both cases the strategy's tier is not what happened, and citing it would
 * assert a routing decision that never took place — the exact auditability
 * property this feature exists to provide.
 */
export function strategyDeterminedModel(
  vendor: { model?: string | null },
  strategy: ResolvedStrategy | null,
  resolvedModel?: string,
): boolean {
  if (strategy === null || vendor.model) return false
  // 'default' means the vendor CLI chose, not us.
  return resolvedModel !== 'default'
}

/**
 * The strategy fields a review comment may cite, or undefined when citing them
 * would name a tier the run did not use. One function so run/watch and
 * `crosscheck review` cannot disagree about when a tier is named.
 *
 * Takes the class as matched and the class as run this round, because
 * resolveRoundExecution fills a null class tier from `quality.tier`. A class
 * that names no tier only runs when an explicit request overrides its skip, and
 * then the configured tier ran, not one the class chose — so the class and its
 * reason are cited with a null tier, which the comment renders without one.
 */
export function strategyCitation(
  vendor: { model?: string | null },
  classStrategy: ResolvedStrategy | null,
  roundStrategy: ResolvedStrategy | null,
  resolvedModel: string,
): { version: string; classId: string; tier: string | null; reason: string } | undefined {
  if (!roundStrategy || !strategyDeterminedModel(vendor, roundStrategy, resolvedModel)) return undefined
  const tier = classStrategy?.tier === null ? null : roundStrategy.tier
  return { version: roundStrategy.version, classId: roundStrategy.classId, tier, reason: roundStrategy.reason }
}

/**
 * Classifies the PR and resolves the strategy, or returns null under
 * `quality.mode: fixed` so the single configured tier applies unchanged.
 */
export function resolveStrategyForPR(ctx: PRContextSource & { config: Pick<Config, 'quality'> }): ResolvedStrategy | null {
  if (ctx.config.quality.mode !== 'smart') return null
  const prContext = buildPRContext(ctx)
  if (!prContext) return null
  return resolveReviewStrategy(prContext)
}

/**
 * Records how classification resolved for one PR. Shared by run/watch and
 * `crosscheck review` so both write the same events with the same fields.
 */
export function logStrategyResolution(
  quality: Config['quality'],
  strategy: ResolvedStrategy | null,
  repo: string,
  prNumber: number,
): void {
  if (quality.mode === 'smart' && !strategy) {
    // A smart-mode install quietly behaving as fixed is otherwise invisible.
    fileLog({ level: 'warn', event: 'strategy_unresolved', repo, pr: prNumber, reason: 'pr_context_unavailable', fallback_tier: quality.tier })
  } else if (strategy) {
    // A config written before `mode` existed parses as smart on upgrade, so a
    // hand-set `quality.tier` can be silently overridden. onboard preserves the
    // old tier by reading raw yaml, but that only helps users who re-run it —
    // so record it here for everyone else.
    //
    // info, not warn: `config.quality.tier` carries a schema default of
    // `balanced` on every install, so the parsed config cannot tell a hand-set
    // tier from an unset one. Five of the eight classes resolve to something
    // other than balanced, which made this fire on the majority of PRs — and
    // recommend a `mode: fixed` opt-out to users who never chose a tier at all.
    // Only the raw yaml can draw that distinction (thoroughnessDefaults), and it
    // is not available on this path.
    if (strategy.tier && strategy.tier !== quality.tier) {
      fileLog({ level: 'info', event: 'strategy_overrode_configured_tier', repo, pr: prNumber, configured_tier: quality.tier, applied_tier: strategy.tier, pr_class: strategy.classId })
    }
    fileLog({ level: 'info', event: 'strategy_resolved', repo, pr: prNumber, strategy_version: strategy.version, pr_class: strategy.classId, tier: strategy.tier, effort: strategy.effort, steps: strategy.steps, domain: strategy.domain })
  }
}

export interface RoundExecution {
  /** The class as escalated for this round; null under fixed mode. */
  strategy: ResolvedStrategy | null
  quality: Config['quality']
  claudeVendor: Config['vendors']['claude']
  codexVendor: Config['vendors']['codex']
  opencodeVendor: Config['vendors']['opencode']
  /** `config` with the above folded in, for callees that take the whole config. */
  roundConfig: Config
  escalated: boolean
  /** A later round has no stronger permitted model/effort than its predecessor. */
  atCeiling: boolean
}

/**
 * The tier, effort, and vendor configs every step of one round runs under.
 *
 * One function rather than a fold at each use site: the review step ran the
 * escalated strategy while the fix step re-folded the base class, so a promoted
 * round reviewed with the stronger model and then fixed with the weaker one —
 * and took the weaker tier's subprocess timeout with it.
 *
 * Rounds beyond the first escalate: the class tier was already tried and did not
 * resolve the PR, so difficulty is now measured rather than predicted. escalate()
 * uses the same model pool and effort ceiling as the reviewer. When neither
 * effort nor a tier promotion changes the wire request, it reports the ceiling
 * instead of claiming another escalation. Fix/recheck and round limits still run.
 */
export function resolveRoundExecution(
  config: Config,
  strategy: ResolvedStrategy | null,
  round: number,
): RoundExecution {
  if (!strategy) {
    return {
      strategy: null,
      quality: config.quality,
      claudeVendor: config.vendors.claude,
      codexVendor: config.vendors.codex,
      opencodeVendor: config.vendors.opencode,
      roundConfig: config,
      escalated: false,
      atCeiling: false,
    }
  }

  const selections = (current: ResolvedStrategy): { vendor: Vendor; model: string; effort?: string; efforts: string[] }[] => {
    const quality = strategyQuality(config.quality, current)
    const eligible = eligibleReviewConfig({ ...config, quality })
    return (['claude', 'codex', 'opencode'] as const).flatMap(vendor => {
      if (!eligible.vendors[vendor].enabled) return []
      try {
        const selection = selectReviewModel(vendor, quality, strategyVendor(config.vendors[vendor], current,
          vendor === 'claude' ? CLAUDE_EFFORT_LEVELS : vendor === 'codex' ? CODEX_EFFORT_LEVELS : OPENCODE_EFFORT_LEVELS))
        return [{ vendor, ...selection, efforts: reviewEffortLevels(vendor, quality, selection.model) }]
      } catch {
        // This is planning, not execution: a legacy pin may be valid for a
        // fix-only workflow but excluded from review. The reviewer still throws
        // the original selection error if that vendor is actually dispatched.
        return []
      }
    })
  }
  const plan = (throughRound: number): ResolvedStrategy => {
    let current = { ...strategy, tier: strategy.tier ?? config.quality.tier }
    // Two escalation steps; later rounds hold the ceiling and keep their bounds.
    for (let step = 2; step <= Math.min(throughRound, 3); step++) {
      const next = escalate({ tier: current.tier, effort: current.effort }, step, selections(current))
      current = { ...current, ...next }
    }
    return current
  }
  const roundStrategy = plan(round)
  const previous = selections(plan(Math.max(1, round - 1)))
  const current = selections(roundStrategy)
  const escalated = round > 1 && current.some(selection => {
    const prior = previous.find(entry => entry.vendor === selection.vendor)
    return prior !== undefined && (prior.model !== selection.model || prior.effort !== selection.effort)
  })
  const quality = strategyQuality(config.quality, roundStrategy)
  const claudeVendor = strategyVendor(config.vendors.claude, roundStrategy, CLAUDE_EFFORT_LEVELS)
  const codexVendor = strategyVendor(config.vendors.codex, roundStrategy, CODEX_EFFORT_LEVELS)
  const opencodeVendor = strategyVendor(config.vendors.opencode, roundStrategy, OPENCODE_EFFORT_LEVELS)

  return {
    strategy: roundStrategy,
    quality,
    claudeVendor,
    codexVendor,
    opencodeVendor,
    roundConfig: { ...config, quality, vendors: { ...config.vendors, claude: claudeVendor, codex: codexVendor, opencode: opencodeVendor } },
    escalated,
    atCeiling: round > 1 && current.length > 0 && !escalated,
  }
}

function emitPRComplexity(ctx: WorkflowContext, triggerField: Record<string, unknown>, effectiveTierForRun: Config['quality']['tier']): void {
  const { owner, repoName, prNumber, tmpDir, pr } = ctx
  try {
    const raw = execSync(
      `git diff --stat origin/${pr.base.ref}...HEAD`,
      { cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim()
    if (!raw) return

    const lines = raw.split('\n')
    const summary = lines[lines.length - 1]
    const filesChanged = parseInt(summary.match(/(\d+) files? changed/)?.[1] ?? '0')
    const insertions = parseInt(summary.match(/(\d+) insertion/)?.[1] ?? '0')
    const deletions = parseInt(summary.match(/(\d+) deletion/)?.[1] ?? '0')

    const filePaths = lines.slice(0, -1).map(l => l.trim().split('|')[0]?.trim()).filter(Boolean) as string[]
    const mix: Record<string, number> = { backend: 0, frontend: 0, test: 0, infra: 0, docs: 0, config: 0, other: 0 }
    const langSet = new Set<string>()
    for (const fp of filePaths) {
      const ext = fp.split('.').pop()?.toLowerCase() ?? ''
      if (EXT_LANG[ext]) langSet.add(EXT_LANG[ext])
      const cat = classifyFile(fp)
      mix[cat] = (mix[cat] ?? 0) + 1
    }

    fileLog({
      level: 'info',
      event: 'pr_complexity',
      repo: `${owner}/${repoName}`,
      pr: prNumber,
      files_changed: filesChanged,
      insertions,
      deletions,
      diff_bucket: diffBucket(insertions + deletions),
      file_mix: mix,
      languages: [...langSet],
      quality_tier: effectiveTierForRun,
      ...triggerField,
    })
  } catch { /* best-effort — never fail the workflow for a logging event */ }
}

// ─────────────────────────────────────────────────────────────────────────────

// Detect non-fast-forward git push errors that indicate upstream commits
function isNonFastForwardError(message: string): boolean {
  return /rejected.*fetch first|updates were rejected.*remote contains work|non-fast-forward/i.test(message)
}

// Push with handling for non-fast-forward rejection. When the remote has new
// commits, we fetch + rebase onto the PR branch and retry the push once.
// Exported for the regression test that reproduces the shallow-clone case where
// `origin/<branch>` does not exist as a tracking ref.
export async function pushWithNonFastForwardHandling(params: {
  tmpDir: string
  branch: string
  token: string
  log: (msg: string) => void
  // LogEntry, not Record<string, unknown>: callers decorate the entry with a
  // `phase` before forwarding it to the real fileLog, and a bare Record loses the
  // guarantee that `level`/`event` survive that spread — which is why all three
  // call sites had to cast the result to `any`.
  fileLog: (entry: LogEntry) => void
  owner: string
  repoName: string
  prNumber: number
}): Promise<string> {
  const { tmpDir, branch, token, log, fileLog, owner, repoName, prNumber } = params
  const env = { ...process.env, GITHUB_TOKEN: token, GH_TOKEN: token, ...gitCredentialEnv(token) }
  // A successful rebase rewrites the commit. Return the SHA of the successful
  // attempt so statuses, deduplication and the fix card refer to the same head.
  const head = (): string => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpDir, env, encoding: 'utf8' }).trim()
  const fixCommitSha = head()

  try {
    runGitWithoutHooks(tmpDir, ['push', 'origin', `HEAD:${branch}`], env)
    return fixCommitSha
  } catch (pushErr: unknown) {
    const pushMsg = pushErr instanceof Error ? pushErr.message : String(pushErr)
    
    if (isNonFastForwardError(pushMsg)) {
      // Non-fast-forward rejection — fetch latest and rebase
      fileLog({
        level: 'warn',
        event: 'push_non_fast_forward',
        repo: `${owner}/${repoName}`,
        pr: prNumber,
        branch,
      })
      log(chalk.yellow(`⚠  push rejected (non-fast-forward) — fetching latest and rebasing...`))
      
      try {
        // Fetch the latest state of the branch
        runGitWithoutHooks(tmpDir, ['fetch', 'origin', branch], env)
        
        try {
          // Rebase our changes onto the latest branch state. Rebase onto FETCH_HEAD,
          // NOT `origin/${branch}`: crosscheck's clone fetches the PR head without a
          // fetch refspec, so no `refs/remotes/origin/<branch>` tracking ref exists —
          // `git rebase origin/<branch>` fails with `invalid upstream` and the whole
          // land-on-branch push falls back to opening a separate fix PR. The fetch on
          // the line above sets FETCH_HEAD to exactly the tip we just pulled, so that
          // is the correct (and always-present) rebase target.
          runGitWithoutHooks(tmpDir, ['rebase', 'FETCH_HEAD'], env)
        } catch (rebaseConflictErr: unknown) {
          // If rebase fails (e.g., due to conflicts), abort it and restore the fix commit.
          // Otherwise the outer catch's fallback logic sees a repo in in-progress-rebase
          // state and incorrectly treats HEAD~1 as the fix commit.
          runGitWithoutHooks(tmpDir, ['rebase', '--abort'], env)
          runGitWithoutHooks(tmpDir, ['reset', '--hard', fixCommitSha], env)
          throw rebaseConflictErr
        }
        
        const rebasedSha = head()
        runGitWithoutHooks(tmpDir, ['push', 'origin', `HEAD:${branch}`], env)
        fileLog({
          level: 'info',
          event: 'push_rebase_succeeded',
          repo: `${owner}/${repoName}`,
          pr: prNumber,
          branch,
        })
        return rebasedSha
      } catch (rebaseErr: unknown) {
        // Rebase failed — log and re-throw the original error
        const rebaseMsg = rebaseErr instanceof Error ? rebaseErr.message : String(rebaseErr)
        fileLog({
          level: 'error',
          event: 'push_rebase_failed',
          repo: `${owner}/${repoName}`,
          pr: prNumber,
          branch,
          error: rebaseMsg.slice(0, 500),
        })
        log(chalk.red(`✗  rebase failed: ${rebaseMsg.slice(0, 100)}`))
      }
    }
    
    // Re-throw original error
    throw pushErr
  }
}

// ─────────────────────────────────────────────────────────────────────────────

export async function runWorkflow(ctx: WorkflowContext): Promise<WorkflowResult> {
  const { owner, repoName, prNumber, pr, tmpDir, token, config, origin, log, onPhaseChange, trigger } = ctx
  const triggerField = trigger !== undefined ? { trigger } : {}
  const repoUrl = `https://github.com/${owner}/${repoName}`
  const prUrl = `${repoUrl}/pull/${prNumber}`
  const commentLink = (id: number): string => `${prUrl}#issuecomment-${id}`
  const reportPush = (sha: string, label: string): void => {
    log(`Pushed ${label} · ${repoUrl}/commit/${sha}`)
  }
  // Review output is posted by the reviewer identity — the app installation when
  // github.app is configured, the user token otherwise. Everything that acts on
  // the repo (clone, push, locks, statuses) keeps the actor token, so a bot can
  // never mutate a branch just because it can comment. Only resolve a second
  // credential when an app is actually configured.
  const reviewerToken = ctx.reviewerToken
    ?? (config.github.app.app_id === null || ctx.dryRun ? token : (await resolveReviewerToken(config, { owner, repo: repoName })).token)
  const reviewOctokit = async (): Promise<Octokit> => createGithubClient(
    config.github.app.app_id === null || ctx.dryRun
      ? reviewerToken
      : (await resolveReviewerToken(config, { owner, repo: repoName })).token,
  )
  const postCommitSummary = async (
    octokit: Octokit, body: string, sha: string, event: 'fix_applied_comment_posted' | 'conflict_resolved_comment_posted',
  ): Promise<void> => {
    const { data } = await octokit.rest.issues.createComment({ owner, repo: repoName, issue_number: prNumber, body })
    const url = commentLink(data.id)
    log(`Commit comment · ${url}`)
    fileLog({ level: 'info', event, repo: `${owner}/${repoName}`, pr: prNumber, sha, url })
  }
  // The author's declaration lives in the PR body. Parsing it once here means
  // every card this run posts names the same author, model and effort.
  const authorAttribution = parseAuthorAttribution(pr.body ?? '')
  const configuredSteps = (ctx.steps ?? loadWorkflow(process.cwd())).map(step => {
    if (!step.harness || step.instructions) return step
    const resolved = loadHarnessSection(step.harness, process.cwd())
    return resolved ? { ...step, instructions: resolved } : step
  })
  // Resolved once per runWorkflow call: the fix step pushes commits, so
  // re-classifying per step could yield a different class and make the review
  // and recheck comments cite different tiers for the same PR.
  //
  // Not once per PR: --crazy/--halfcrazy re-enter runWorkflow per round, and by
  // then the diff includes crosscheck's own fix commits, so a later round can
  // legitimately classify differently. Each comment cites the class that
  // produced it, so the record stays accurate either way.
  const strategy = resolveStrategyForPR(ctx)
  // Read from the diff rather than the resolved class: `docs` matches a *fraction*
  // of doc churn and exists only in smart mode, whereas the verdict cap needs the
  // all-or-nothing answer on every install. Independent of `strategy` for that
  // reason, and cheap — buildPRContext is one `git diff --numstat`.
  const docOnlyChange = isDocOnlyChange(buildPRContext(ctx)?.files ?? [])
  logStrategyResolution(config.quality, strategy, `${owner}/${repoName}`, prNumber)

  // The class's step set NARROWS the configured pipeline; it never widens it.
  // A repo set to review-only stays review-only whatever the class says, which
  // matches how per-repo `crosscheck alter` overrides compose.
  const stepPlan = planStepsForClass({
    configuredSteps,
    classSteps: strategy?.steps,
    stepsExplicitlyScoped: ctx.stepsExplicitlyScoped === true,
  })
  if (stepPlan.outcome === 'bypassed') {
    log(chalk.dim(`  strategy v${strategy!.version}: ${strategy!.classId} would drop ${stepPlan.wouldDrop} step${stepPlan.wouldDrop === 1 ? '' : 's'} — honouring --steps as given`))
    fileLog({ level: 'info', event: 'strategy_narrowing_bypassed', repo: `${owner}/${repoName}`, pr: prNumber, pr_class: strategy!.classId, requested: configuredSteps.map((x: { type: string }) => x.type), class_steps: stepPlan.classTypes, strategy_version: strategy!.version })
  } else if (stepPlan.outcome === 'narrowed') {
    log(chalk.dim(`  strategy v${strategy!.version}: ${strategy!.classId} → ${stepPlan.classTypes.join(', ')} (${stepPlan.dropped} step${stepPlan.dropped === 1 ? '' : 's'} dropped)`))
    fileLog({ level: 'info', event: 'strategy_steps_narrowed', repo: `${owner}/${repoName}`, pr: prNumber, pr_class: strategy!.classId, configured: configuredSteps.map((x: { type: string }) => x.type), applied: stepPlan.steps.map((x: { type: string }) => x.type), strategy_version: strategy!.version })
  }
  const steps = stepPlan.steps

  // A null tier means the class skips this PR outright. An explicit `--steps`
  // overrides that for the same reason it overrides narrowing — but say so, or the
  // run looks like the class simply did not match.
  if (strategy && strategy.tier === null && ctx.stepsExplicitlyScoped) {
    log(chalk.dim(`  strategy v${strategy.version}: ${strategy.classId} would skip this PR (${strategy.reason}) — honouring --steps as given`))
    fileLog({ level: 'info', event: 'strategy_class_skip_bypassed', repo: `${owner}/${repoName}`, pr: prNumber, pr_class: strategy.classId, strategy_version: strategy.version })
  }
  if (strategy && strategy.tier === null && !ctx.stepsExplicitlyScoped) {
    log(chalk.dim(`  strategy v${strategy.version}: ${strategy.classId} → skipped (${strategy.reason})`))
    fileLog({ level: 'info', event: 'pr_skipped', repo: `${owner}/${repoName}`, pr: prNumber, reason: 'strategy_class_skip', pr_class: strategy.classId, strategy_version: strategy.version })
    return { verdict: null, strategySkipped: strategy.classId }
  }

  const results: Record<string, StepResult> = {}
  // SHAs the workflow pushed AND set a `crosscheck/review` pending status on.
  // Each one must be released in the finally below — otherwise the pending
  // status would stay forever on GitHub (the 15-min staleness check is
  // internal to crosscheck's lock detection and does not clear the status,
  // which can block PRs in repos where `crosscheck/review` is required).
  //
  // Use the caller's array if provided so the command-layer signal handler
  // can iterate the same list and release these shas if SIGINT/SIGTERM fires
  // mid-workflow (process.exit there bypasses our finally below).
  const pushedShasNeedingRelease: string[] = ctx.pushedShas ?? []
  const skillCatalog = config.skills.enabled.length > 0 ? loadSkillCatalog() : []
  const skillSessions = new Map<string, SkillActivationSession>()
  const skillSessionFor = (stepName: string, stepType: string): SkillActivationSession | undefined => {
    if (skillCatalog.length === 0) return undefined
    const existing = skillSessions.get(stepName)
    if (existing) return existing
    const session = createSkillActivationSession(stepType, config.skills.enabled, skillCatalog)
    skillSessions.set(stepName, session)
    return session
  }
  // Skills were offered and the agent took none. Silent before, which is how a
  // prompt that never triggered activation ran unnoticed for 336 steps.
  // `skills_activated: []` on the *_complete events says something similar but
  // quietly; what is new here is `enabled` (what was actually on offer) and the
  // warn level, which makes a step that activates nothing greppable on its own.
  const logSkillsNoneActivated = (
    session: SkillActivationSession,
    identity: StepIdentityFields | { step_type: 'fix' | 'conflict-resolve'; step_name: string },
  ): void => {
    // skillSessionFor hands back a session whenever the catalog is non-empty,
    // but createSkillActivationSession filters that catalog down to
    // config.skills.enabled — so a configured name that never resolved (typo,
    // skill not installed) leaves enabledSkills empty, and then
    // renderSkillBrokerInstructions renders nothing at all. Nothing was offered,
    // so nothing was refused: that is broken config, not agent non-compliance,
    // and logging it here would conflate the two causes the event exists to
    // tell apart.
    if (session.enabledSkills.length === 0) return
    fileLog({ level: 'warn', event: 'skills_none_activated', repo: `${owner}/${repoName}`, pr: prNumber, ...identity, enabled: session.enabledSkills.map(skill => skill.name) })
  }

  // Linear write-back identity. Resolved up front — before any expensive step —
  // and allowed to throw. The contract is that a configured-but-failing
  // client_credentials mint ABORTS rather than degrading, because silently
  // continuing would either drop the write or re-attribute it to a human. This
  // matches commands/review.ts; the two paths must not disagree.
  // The contract is one token per command run. runWorkflow is re-entered for every
  // fix/recheck round under --crazy and max_rounds, so minting here would mint per
  // round and let a late transient failure abort work already done. The caller
  // resolves once and passes it in; resolving here is the single-round fallback.
  // A dry run posts nothing, so it never mints.
  let linearAuth: ResolvedLinearAuth | null = ctx.linearAuth ?? null

  let workflowFailed = false
  let workflowError: unknown = undefined
  let failedStep: string | undefined = undefined
  // When a fix commits and a structural review/recheck step follows, we acquire
  // the remote lock on the pushed SHA. Track it here so the finally can detect
  // whether the recheck was actually skipped (by `when`, no_reviewer, etc.) and
  // release the SHA as `failure` rather than `success` in that case.
  let fixPushedShaRequiresRecheck: string | null = null
  let lastFixSkipReason: string | undefined
  let fixSuggested = false
  // A `recheck` step re-evaluates code that changed since the review it follows.
  // Running one in the same session as that review, with no fix in between, just
  // re-reviews the identical SHA and posts a duplicate verdict.
  //
  // The step's usual `when: "fix.applied_count > 0"` guard is not enough on its
  // own: in a fix-less depth (e.g. the per-repo `review,recheck` override) it
  // references a step that isn't in the workflow, and evaluateWhen fails open on
  // missing results, so the guard passes and the recheck runs. Recheck-as-resume
  // is unaffected — those sessions start at the recheck step, with no review
  // before it in the same run.
  let reviewRanThisSession = false

  // workflow_complete event accumulators. Each step the runner dispatches is
  // recorded in stepsRun (including ones that get logged as step_skipped —
  // the event records the workflow's declared shape, the per-step skip
  // reasons live in their own step_skipped log entries).
  const workflowId = randomUUID()
  const workflowStart = Date.now()
  const stepsRun: string[] = []
  let currentStepName: string | undefined

  // Class picks tier AND effort under smart; untouched config under fixed.
  // Every step of this round reads from here — review, fix, and recheck alike —
  // so a promoted round cannot review with one model and fix with another.
  //
  // Above the try, and above emitPRComplexity, because both the complexity event
  // and workflow_complete report the tier that ran: an escalated round reporting
  // the base class tier is the same defect as a comment citing one.
  const { strategy: roundStrategy, quality, claudeVendor, codexVendor, opencodeVendor, roundConfig, escalated, atCeiling } =
    resolveRoundExecution(config, strategy, ctx.round ?? 1)

  emitPRComplexity(ctx, triggerField, quality.tier)

  try {
  // Inside the try so a preflight failure still reaches the completion handler in
  // the finally — resolving above it meant a failed mint skipped workflow_complete
  // entirely and left no record of the run.
  // canWriteVerdict here too: the caller passes null deliberately when the selected
  // steps cannot write a verdict, and this fallback previously read that as
  // "unresolved" and resolved anyway — defeating the gate one line upstream.
  if (!ctx.dryRun && !linearAuth && linearWritePossible(config.linear, steps)) {
    linearAuth = await resolveLinearAuth(config.linear, getLinearCredentials(config.linear.auth))
    fileLog({ level: 'info', event: 'linear_auth_resolved', repo: `${owner}/${repoName}`, pr: prNumber, mode: linearAuth.mode, actor: linearAuth.actor })
  }

  // Logged once per run, not per step: nothing here depends on `step`, and
  // recomputing inside the loop printed the same line for review and recheck.
  if (strategy && roundStrategy) {
    // This is the round request; the reviewer reports its selected wire effort.
    const appliedEffort = [...new Set([
      ...(config.vendors.claude.enabled ? [claudeVendor.effort] : []),
      ...(config.vendors.codex.enabled ? [codexVendor.effort] : []),
      ...(config.vendors.opencode.enabled ? [opencodeVendor.effort] : []),
    ])].join('/')
    const escalatedNote = escalated ? ` · round ${ctx.round} escalated`
      : atCeiling ? ` · round ${ctx.round} at review ceiling; holding permitted model/effort` : ''
    log(chalk.dim(`  strategy v${strategy.version}: ${strategy.classId} → ${roundStrategy.tier ?? 'skip'} tier${appliedEffort ? ` (requested ${appliedEffort})` : ''}${escalatedNote}`))
    if (escalated) {
      fileLog({ level: 'info', event: 'strategy_escalated', repo: `${owner}/${repoName}`, pr: prNumber, round: ctx.round, from_tier: strategy.tier, to_tier: roundStrategy.tier, from_effort: strategy.effort, to_effort: roundStrategy.effort, requested_effort_claude: config.vendors.claude.enabled ? claudeVendor.effort : null, requested_effort_codex: config.vendors.codex.enabled ? codexVendor.effort : null, requested_effort_opencode: config.vendors.opencode.enabled ? opencodeVendor.effort : null, strategy_version: strategy.version })
    } else if (atCeiling) {
      fileLog({ level: 'info', event: 'strategy_ceiling_reached', repo: `${owner}/${repoName}`, pr: prNumber, round: ctx.round, tier: roundStrategy.tier, strategy_version: strategy.version })
    }
  }

  for (const step of steps) {
    // Even an unconditional custom recheck must never review a local suggestion.
    if (fixSuggested) break
    currentStepName = step.name
    stepsRun.push(step.name)
    const effectiveType = getEffectiveStepType(step.type, ctx.isRecheckRun === true)

    if (exceedsMaxRounds(effectiveType, step.type, ctx.overrideMaxRounds ?? step.max_rounds, ctx.round)) {
      fileLog({ level: 'info', event: 'step_skipped', repo: `${owner}/${repoName}`, pr: prNumber, step: step.name, reason: 'max_rounds' })
      results[step.name] = { skipped: true, skipReason: 'max_rounds' }
      if (effectiveType === 'fix') onPhaseChange('', { phase: 'fixed', fixCount: 0 })
      else if (effectiveType === 'recheck') onPhaseChange('', { phase: 'rechecked' })
      else if (effectiveType === 'conflict-resolve') onPhaseChange('', { phase: 'fixed', fixCount: 0 })
      continue
    }

    // Evaluate when condition — skip step if false
    if (step.when && !evaluateWhen(step.when, results)) {
      fileLog({ level: 'info', event: 'step_skipped', repo: `${owner}/${repoName}`, pr: prNumber, step: step.name, reason: 'when_condition' })
      results[step.name] = { skipped: true, skipReason: 'when_condition' }
      if (effectiveType === 'fix') onPhaseChange('', { phase: 'fixed', fixCount: 0 })
      else if (effectiveType === 'recheck') onPhaseChange('', { phase: 'rechecked' })
      else if (effectiveType === 'conflict-resolve') onPhaseChange('', { phase: 'fixed', fixCount: 0 })
      continue
    }

    // Nothing has changed since the review earlier in this same session, so there
    // is nothing to recheck. Checks the declared type, not effectiveType, so a
    // review coerced to a recheck (isRecheckRun) is never blocked here.
    if (step.type === 'recheck' && reviewRanThisSession && !anyFixApplied(results)) {
      fileLog({ level: 'info', event: 'step_skipped', repo: `${owner}/${repoName}`, pr: prNumber, step: step.name, reason: 'no_change_since_review' })
      results[step.name] = { skipped: true, skipReason: 'no_change_since_review' }
      onPhaseChange('', { phase: 'rechecked' })
      continue
    }

    if (effectiveType === 'review' || effectiveType === 'recheck') {
      const isRecheck = effectiveType === 'recheck'
      let reviewer = resolveReviewVendor(step.reviewer, origin, roundConfig, ctx.smartSwitchFallback)
      if (!reviewer) {
        fileLog({ level: 'info', event: 'step_skipped', repo: `${owner}/${repoName}`, pr: prNumber, step: step.name, reason: 'no_reviewer' })
        results[step.name] = { skipped: true, skipReason: 'no_reviewer' }
        continue
      }

      // The recheck step is confirmed to run — clear the pending-recheck guard
      // so the finally doesn't release the fix-pushed SHA as failure.
      fixPushedShaRequiresRecheck = null
      reviewRanThisSession = true
      const stepIdentity = buildStepIdentityFields(effectiveType, step.name)
      fileLog({ level: 'info', event: 'review_started', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity, ...(ctx.round !== undefined && { round: ctx.round }), ...(ctx.roundMode && { mode: ctx.roundMode }) })

      const startPhase: PRPhase = isRecheck ? 'rechecking' : 'reviewing'
      const donePhase: PRPhase = isRecheck ? 'rechecked' : 'reviewed'
      onPhaseChange(`${reviewer} ${isRecheck ? 'rechecking' : 'reviewing'}...`, { phase: startPhase })
      // Per-step start timestamp. The shared ctx.reviewStart is set once at
      // workflow start and never reset, so a recheck's duration_ms would
      // otherwise include the prior review and fix wall time.
      const stepStart = Date.now()
      let rawReview = ''
      let tokensUsed: number | undefined
      let inputTokens: number | undefined
      let outputTokens: number | undefined
      let model = 'default'
      let effort: string | undefined
      let retried: { timeoutMs: number; delayMs: number } | undefined
      const skillSession = skillSessionFor(step.name, effectiveType)

      // Hoisted up from the post-review linking code below (which still reuses
      // this value): a recheck needs to know which review it is rechecking
      // before it runs, not just when linking the posted comment afterward, so
      // it can pull in anything the PR author (or their agent) said in reply.
      let priorReviewId: number | undefined
      if (isRecheck) {
        priorReviewId = Object.values(results).reverse().find(r => r.commentId !== undefined)?.commentId
        if (priorReviewId === undefined) {
          priorReviewId = await getLastCrossCheckCommentId(owner, repoName, prNumber, token)
        }
      }
      let humanFeedbackBlock = ''
      if (priorReviewId !== undefined) {
        try {
          const commentsAfter = await fetchCommentsAfter(owner, repoName, prNumber, token, priorReviewId)
          humanFeedbackBlock = formatHumanFeedback(selectHumanFeedback(commentsAfter, pr.user.login))
        } catch (err) {
          fileLog({ level: 'warn', event: 'human_feedback_fetch_failed', repo: `${owner}/${repoName}`, pr: prNumber, error: err instanceof Error ? err.message : String(err) })
        }
      }
      const reviewContext = [ctx.issueContext, humanFeedbackBlock].filter(Boolean).join('\n\n') || undefined

      // Under `quality.mode: smart` the PR's class picks the tier; under fixed
      // this is config.quality untouched.
      const memoryPlan = config.quality.review_memory ? prepareReviewPlan({
        repoDir: tmpDir, subject: `${owner}/${repoName}#${prNumber}`, baseBranch: pr.base.ref,
        instructions: step.instructions ?? DEFAULT_REVIEW_INSTRUCTIONS, policy: JSON.stringify(config.quality),
      }) : undefined
      if (memoryPlan) fileLog({ level: 'info', event: 'review_memory_plan', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity, mode: memoryPlan.mode, reason: memoryPlan.reason })
      const runReviewWithVendor = async (candidate: Vendor): Promise<void> => {
        if (candidate === 'codex') {
          ;({ review: rawReview, tokensUsed, model, effort, retried } = await runCodexReview(tmpDir, pr.base.ref, pr.title, quality, codexVendor, memoryPlan?.instructions ?? step.instructions, undefined, ctx.overrideTimeoutMs ?? vendorTimeoutMs(config.vendors.codex.timeout_sec), log, reviewContext, skillSession, config.skills.codex_full_access))
          inputTokens = undefined
          outputTokens = undefined
        } else if (candidate === 'opencode') {
          ;({ review: rawReview, tokensUsed, model, effort, retried } = await runOpenCodeReview(tmpDir, pr.base.ref, pr.title, quality, opencodeVendor, memoryPlan?.instructions ?? step.instructions, undefined, ctx.overrideTimeoutMs ?? vendorTimeoutMs(config.vendors.opencode.timeout_sec), log, reviewContext, skillSession))
          inputTokens = undefined
          outputTokens = undefined
        } else {
          ;({ review: rawReview, tokensUsed, inputTokens, outputTokens, model, effort, retried } = await runClaudeReview(tmpDir, pr.base.ref, pr.title, quality, claudeVendor, config.budget.per_review_usd, memoryPlan?.instructions ?? step.instructions, undefined, ctx.overrideTimeoutMs ?? vendorTimeoutMs(config.vendors.claude.timeout_sec), !!ctx.roundMode, log, reviewContext, skillSession))
        }
      }

      try {
        await runReviewWithVendor(reviewer)
      } catch (err: unknown) {
        const isReconnect = err instanceof Error && /reconnect/i.test(err.message)
        if (isReconnect) {
          fileLog({ level: 'warn', event: 'review_reconnect_retry', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity })
          log(chalk.yellow(`⚠  codex connection dropped — retrying in 30s...`))
          await new Promise<void>(r => setTimeout(r, 30_000))
          await runReviewWithVendor(reviewer)
        } else {
          let fallbackErr: unknown = err
          if (isTransientApiError(err)) {
            fileLog({ level: 'warn', event: 'review_transient_retry', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity })
            log(chalk.yellow(`⚠  transient API error — retrying ${effectiveType} step in 2 min...`))
            onPhaseChange('retry in 2 min...', { phase: startPhase })
            await new Promise<void>(resolve => setTimeout(resolve, REVIEW_RETRY_DELAY_MS))
            onPhaseChange(`${reviewer} ${isRecheck ? 'rechecking' : 'reviewing'} (retry)...`, { phase: startPhase })
            try {
              await runReviewWithVendor(reviewer)
              fallbackErr = null
            } catch (retryErr: unknown) {
              fallbackErr = retryErr
            }
          }

          if (fallbackErr !== null) {
            if (!isVendorFailoverError(fallbackErr)) throw fallbackErr

            const failedVendor = reviewer
            const fallbackVendor = resolveLimitFallbackVendor(failedVendor, effectiveType, config)
            const reason = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
            notifyVendorFailure(ctx, failedVendor, fallbackVendor, reason, step.name)

            if (!fallbackVendor) throw fallbackErr

            fileLog({
              level: 'warn',
              event: 'vendor_fallback',
              repo: `${owner}/${repoName}`,
              pr: prNumber,
              step: step.name,
              step_type: effectiveType,
              failed_vendor: failedVendor,
              fallback_vendor: fallbackVendor,
              reason: reason.slice(0, 300),
            })
            log(chalk.yellow(`⚠  ${failedVendor} ${isSubscriptionLimitError(fallbackErr) ? 'hit a usage limit' : 'is unavailable'} — switching ${effectiveType} step to ${fallbackVendor}`))
            reviewer = fallbackVendor
            onPhaseChange(`${reviewer} ${isRecheck ? 'rechecking' : 'reviewing'}...`, { phase: startPhase })
            await runReviewWithVendor(reviewer)
          }
        }
      }

      const activatedSkills = skillSession?.activations() ?? []
      if (activatedSkills.length > 0) log(chalk.dim(`  skills: ${formatSkillAttribution(activatedSkills)}`))
      else if (skillSession) logSkillsNoneActivated(skillSession, stepIdentity)

      // First attempt timed out but the delayed retry succeeded — surface a
      // soft notice on the review comment so the author knows it was a transient blip.
      if (retried) {
        fileLog({ level: 'info', event: 'review_retried', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity, retry_timeout_sec: Math.round(retried.timeoutMs / 1000), retry_delay_sec: Math.round(retried.delayMs / 1000), ...(ctx.round !== undefined && { round: ctx.round }), ...triggerField })
      }

      const structured = memoryPlan ? finishReviewOrFallback(memoryPlan, rawReview) : undefined
      if (structured) rawReview = structured.text
      if (structured?.adjustments?.length) {
        fileLog({ level: 'info', event: 'structured_review_reconciled', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity, adjustments: structured.adjustments })
      }
      if (structured?.fallbackReason) {
        fileLog({ level: 'warn', event: 'structured_review_fallback', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity, reason: structured.fallbackReason })
        log(chalk.yellow(`  structured review unusable (${structured.fallbackReason}) — no valid verdict`))
      }
      const parsed = parseVerdict(rawReview)
      const { clean } = parsed
      if (parsed.verdict === null) {
        fileLog({ level: 'warn', event: 'verdict_parse_failed', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity, output_length: rawReview.length })
      }
      // Inconclusive gate — must run BEFORE the severity gate. A reviewer that
      // reports it could not review produces a findings-free body, which the
      // severity gate reads as "nits only" and upgrades to APPROVE: a PR cleared
      // to merge on the strength of a review that never ran. Refuse to post at
      // all instead, the same way an unverifiable sha is refused below. A
      // structured review states this outright, in its `coverage` field.
      const inconclusive = structured?.notRun
        ? { inconclusive: true, reason: structured.notRun }
        : detectInconclusiveReview(clean)
      if (inconclusive.inconclusive) {
        fileLog({ level: 'error', event: 'review_inconclusive', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, model, ...stepIdentity, reason: inconclusive.reason, raw_verdict: parsed.verdict, output_length: rawReview.length, ...(ctx.round !== undefined && { round: ctx.round }), ...triggerField })
        log(chalk.red(`✗ ${reviewer} did not review PR #${prNumber} — ${inconclusive.reason}`))
        // The review cost vendor tokens — surface it rather than lose it silently.
        log(chalk.dim(`\n--- unposted review ---\n${clean}\n--- end ---`))
        throw new Error(`${reviewer} review inconclusive — ${inconclusive.reason}`)
      }

      // Severity gate: NEEDS WORK with only P3 nits is downgraded to APPROVE so
      // suggestion-only reviews don't drive the fix/recheck loop. P2 (correctness)
      // and above keep NEEDS WORK and require human attention before merge.
      const gate = applySeverityGate(parsed.verdict, clean, { docOnly: docOnlyChange })
      const verdict = gate.verdict
      if (gate.downgraded) {
        fileLog({ level: 'info', event: 'verdict_severity_gated', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity, raw_verdict: parsed.verdict, gated_verdict: verdict, reason: gate.reason })
      }
      const gateNote = gate.reason === 'doc_only' ? DOC_ONLY_GATE_NOTE : SEVERITY_GATE_NOTE
      const baseBody = verdict === null
        ? `${NULL_VERDICT_WARNING}\n\n${clean}`
        : prependVerdictToComment(gate.downgraded ? `${gateNote}\n\n${clean}` : clean, verdict)
      // Skills are not folded into the body — postReviewComment renders the
      // receipt beneath the attribution footer.
      const commentBody = retried
        ? `${buildRetriedReviewBanner(retried.timeoutMs, retried.delayMs)}\n\n${baseBody}`
        : baseBody
      const commentCount = countComments(rawReview)
      // How long the PR waited for a verdict, measured from when its author opened
      // it — the number a team feels, as distinct from duration_ms (how long the
      // reviewer ran). Omitted rather than guessed when the PR event carried no
      // created_at, so the metric never mixes real latencies with invented ones.
      const openToVerdictMs = prOpenToVerdictMs(pr.created_at, verdict)
      fileLog({ level: 'info', event: 'review_complete', dry_run: !!ctx.dryRun, repo: `${owner}/${repoName}`, pr: prNumber, reviewer, model, ...stepIdentity, verdict, duration_ms: Date.now() - stepStart, ...(openToVerdictMs !== undefined && { open_to_verdict_ms: openToVerdictMs }), tokens_used: tokensUsed, skills_activated: activatedSkills.map(skill => skill.name), ...(inputTokens !== undefined && { input_tokens: inputTokens }), ...(outputTokens !== undefined && { output_tokens: outputTokens }), ...(ctx.round !== undefined && { round: ctx.round }), ...(ctx.roundMode && { mode: ctx.roundMode }), ...triggerField })

      // Recheck verdict is stored separately to preserve the original review's commentCount on the board
      const phaseUpdate: PRPhaseData = isRecheck
        ? { recheckVerdict: verdict, phase: donePhase, recheckTokens: tokensUsed, recheckReviewer: reviewer, qualityTier: quality.tier }
        : { verdict, commentCount, phase: donePhase, crTokens: tokensUsed, crReviewer: reviewer, qualityTier: quality.tier }

      if (ctx.dryRun) {
        log(`Dry run · ${pr.head.sha.slice(0, 12)} · ${verdict ?? 'no valid verdict in reviewer output'} · local only`)
        onPhaseChange('dry-run — comment not posted', phaseUpdate)
        log(chalk.dim(`\n--- dry-run: comment that would be posted ---\n${commentBody}\n--- end ---`))
        results[step.name] = { verdict, commentBody, tokens_used: tokensUsed, input_tokens: inputTokens, output_tokens: outputTokens, vendor: reviewer, model }
      } else {
        onPhaseChange(isRecheck ? 'posting recheck...' : 'posting comment...', phaseUpdate)
        const octokit = createGithubClient(token)
        // priorReviewId (for rechecks: the original review comment to link back
        // to) is already resolved above, before the review ran — reused here
        // rather than looked up a second time.
        // Pre-compute next_step for the annotation so readers can skip full
        // comment scans: find the first remaining step whose when-condition holds.
        const currentStepIdx = steps.indexOf(step)
        const syntheticResultsForNext: Record<string, import('./workflow.js').StepResult> = {
          review: { verdict }, [step.name]: { verdict },
        }
        const nextWorkflowStep = steps.slice(currentStepIdx + 1).find(s =>
          !s.when || evaluateWhen(s.when, syntheticResultsForNext),
        )
        const nextStepAnnotation = verdict === 'APPROVE' ? 'none' : nextWorkflowStep?.type ?? 'none'

        // Read the actual HEAD from the checkout: after an in-run fix step pushes a
        // new commit, pr.head.sha is still the pre-fix SHA and would make the recheck
        // annotation look stale to the step detector on the next run.
        let annotationSha = pr.head.sha
        try {
          annotationSha = execSync('git rev-parse HEAD', { cwd: tmpDir, encoding: 'utf8' }).trim()
        } catch { /* fall back to pr.head.sha if git is unavailable */ }

        // ...but the clone's HEAD is only trustworthy once it is in the repo. A fix
        // commit whose push failed leaves HEAD one commit ahead of the remote, and
        // stamping it attributes this verdict to code that does not exist — an APPROVE
        // on a phantom sha clears the previous BLOCK and reads as routine on the PR
        // page. Refuse to post rather than post an unattributable verdict: a missing
        // review is recoverable (the run fails, the pending status releases as
        // failure, the PR stays blocked), a phantom approval is not.
        const shaVerification = await verifyReviewedSha(octokit, owner, repoName, prNumber, annotationSha)
        if (!isVerifiedReviewedSha(shaVerification.status)) {
          const rejection = reviewedShaRejection(shaVerification, annotationSha, verdict)
          fileLog({ level: 'error', event: 'verdict_sha_unverified', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity, verdict, sha: annotationSha, head_sha: shaVerification.headSha, verification: shaVerification.status, ...(ctx.round !== undefined && { round: ctx.round }), ...triggerField })
          log(chalk.red(`✗ ${rejection}`))
          // The review itself cost vendor tokens — surface it rather than lose it.
          log(chalk.dim(`\n--- unposted review ---\n${commentBody}\n--- end ---`))
          throw new Error(rejection)
        }
        if (shaVerification.status === 'descendant') {
          // The reviewed commit is real but ahead of the PR head — the fix landed on a
          // separate auto-fix branch. Recorded so a verdict that does not cover HEAD is
          // explicable from the log rather than looking like the head-matching case.
          fileLog({ level: 'warn', event: 'verdict_sha_off_head', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, ...stepIdentity, verdict, sha: annotationSha, head_sha: shaVerification.headSha, ...(ctx.round !== undefined && { round: ctx.round }), ...triggerField })
        }

        if (memoryPlan) {
          const { data: current } = await octokit.rest.pulls.get({ owner, repo: repoName, pull_number: prNumber })
          assertReviewFresh(memoryPlan, current, annotationSha, shaVerification.headSha)
        }
        const commentId = await postReviewComment(
          await reviewOctokit(), owner, repoName, prNumber, commentBody, reviewer, config.brand,
          origin, verdict ?? undefined, priorReviewId, isRecheck, model, effectiveType, ctx.round ?? 1, annotationSha,
          nextStepAnnotation,
          ctx.trigger === 'kickass' ? 'kickass' : undefined,
          activatedSkills,
          effort,
          // Withheld when an explicit vendors.*.model overrode the tier map:
          // citing a tier the run did not use would assert a routing decision
          // that never happened.
          strategyCitation(reviewer === 'codex' ? config.vendors.codex : reviewer === 'opencode' ? config.vendors.opencode : config.vendors.claude, strategy, roundStrategy, model),
          authorAttribution ?? undefined,
        )
        if (memoryPlan && structured?.snapshot) {
          // The review is already posted; a memory write failure only costs the next review its delta.
          try {
            if (!await savePublishedReview(memoryPlan, structured.snapshot)) fileLog({ level: 'info', event: 'review_memory_superseded', repo: `${owner}/${repoName}`, pr: prNumber })
          } catch (err) {
            fileLog({ level: 'warn', event: 'review_memory_save_failed', repo: `${owner}/${repoName}`, pr: prNumber, error: err instanceof Error ? err.message : String(err) })
          }
        }
        const commentUrl = commentLink(commentId)
        log(reviewReceipt(annotationSha, commentUrl, verdict, isRecheck))
        fileLog({ level: 'info', event: 'comment_posted', repo: `${owner}/${repoName}`, pr: prNumber, sha: annotationSha, url: commentUrl })

        // A posted verdict that blocks the merge is the product's whole reason to
        // exist, so it gets its own event rather than being re-derived downstream.
        // BLOCK blocks by definition; a NEEDS WORK that reached here survived the
        // severity gate, which only lets it through when a Critical/High/Medium
        // finding backs it — a nit-only review was already downgraded to APPROVE.
        // Logged only here, after the comment actually posted, so dry runs and
        // failed postReviewComment calls are never counted as posted findings.
        if (verdict === 'BLOCK' || verdict === 'NEEDS WORK') {
          fileLog({ level: 'info', event: 'blocking_finding_posted', repo: `${owner}/${repoName}`, pr: prNumber, reviewer, model, ...stepIdentity, verdict, ...(ctx.round !== undefined && { round: ctx.round }), ...triggerField })
        }

        // Mirror the verdict onto the PR's Linear issue. `run` and `watch` both
        // land here, so this is the path that matters — reviews posted from
        // commands/review.ts are the exception, not the rule.
        if (linearAuth && shouldPostToLinear(verdict ?? null, config.linear.comment_on)) {
          {
            // Attribute to crosscheck/review, /fix, /recheck rather than a flat actor.
            const stepAuth = config.linear.identity.per_step_actor ? withWorker(linearAuth, effectiveType) : linearAuth
            const linearResult = await notifyLinear({
              auth: stepAuth,
              config: config.linear,
              pr: { branch: pr.head.ref, title: pr.title, body: pr.body ?? '', url: prUrl, sha: annotationSha },
              verdict: verdict ?? null,
              reviewer,
              origin,
              model,
              stepType: effectiveType,
              round: ctx.round ?? 1,
              service: config.brand.service_name,
            })
            fileLog({
              level: linearResult.status === 'failed' ? 'warn' : 'info',
              event: 'linear_comment', repo: `${owner}/${repoName}`, pr: prNumber,
              status: linearResult.status, reason: linearResult.reason, issue: linearResult.identifier,
            })
            if (linearResult.status === 'posted') {
              log(chalk.dim(`  linear: commented on ${linearResult.identifier}`))
            } else if (linearResult.status === 'failed') {
              log(chalk.yellow(`  linear: write failed — ${linearResult.reason}`))
            }
          }
        }
        results[step.name] = { verdict, commentBody, commentUrl, commentId, tokens_used: tokensUsed, input_tokens: inputTokens, output_tokens: outputTokens, vendor: reviewer, model }
      }
      if (verdict === 'APPROVE') break

    } else if (effectiveType === 'fix') {
      const skipFix = (reason: string) => {
        lastFixSkipReason = reason
        onPhaseChange('', { phase: 'fixed', fixCount: 0 })
        results[step.name] = { skipped: true, skipReason: reason }
        fileLog({ level: 'info', event: 'step_skipped', repo: `${owner}/${repoName}`, pr: prNumber, step: step.name, reason })
      }

      if (ctx.dryRun) { skipFix('dry_run'); continue }
      if (pr.head.repo?.full_name !== pr.base.repo.full_name) { skipFix('fork_pr'); continue }

      // Migration gate: honor legacy opt-out fields while users migrate to workflow.yml.
      const legacyDisabled = config.post_review.auto_fix.enabled === false
        || config.post_review.auto_fix.trigger === 'never'
      if (legacyDisabled) {
        log(chalk.yellow(`⚠  auto_fix.enabled/trigger are deprecated — remove them from config and add a "when:" condition to the fix step in workflow.yml instead`))
        skipFix('legacy_auto_fix_disabled')
        continue
      }

      // Find the most recent review result that has a comment body. A fix-only
      // invocation (used by kickass) has no in-memory review result, so seed it
      // from the latest fresh crosscheck review comment on GitHub.
      const reviewResult = Object.values(results).reverse().find(r => r.commentBody)
      let reviewCommentBody = reviewResult?.commentBody
      let reviewCommentId = reviewResult?.commentId
      if (!reviewCommentBody) {
        reviewCommentBody = ctx.initialReviewComment?.body
        reviewCommentId = ctx.initialReviewComment?.id
      }
      if (!reviewCommentBody) {
        try {
          const latestReviewComment = await getLastCrossCheckReviewComment(owner, repoName, prNumber, token)
          reviewCommentBody = latestReviewComment?.body
          reviewCommentId = latestReviewComment?.id
        } catch (fetchErr) {
          fileLog({ level: 'warn', event: 'review_comment_fetch_failed', repo: `${owner}/${repoName}`, pr: prNumber, error: fetchErr instanceof Error ? fetchErr.message : String(fetchErr) })
          throw fetchErr
        }
      }
      if (!reviewCommentBody) { skipFix('no_review_comment'); continue }

      // A review with nothing actionable in it cannot produce a fix. Dispatching one
      // anyway spends a full vendor call to be told NO_CHANGES — the outcome that
      // made `ck fix` look like it had worked when its review was a non-review.
      if (reviewHasNoFindings(reviewCommentBody)) {
        log(chalk.dim(`  review has no actionable findings — nothing for the fix step to apply`))
        skipFix('review_has_no_findings')
        continue
      }

      // Findings raised against a different commit still usually apply, so this
      // warns rather than skips — but silently fixing against a stale review is how
      // a round gets spent re-fixing something the author already pushed.
      // shaCovers, not ===: annotations carry the short or full form interchangeably,
      // and a raw compare would call every short-form annotation stale.
      const reviewSha = parseAnnotation(reviewCommentBody)?.sha
      if (reviewSha && !shaCovers(reviewSha, pr.head.sha)) {
        log(chalk.yellow(`⚠  review was written against ${reviewSha.slice(0, 7)}, PR head is ${pr.head.sha.slice(0, 7)} — fixing against a stale review`))
        fileLog({ level: 'warn', event: 'fix_review_stale', repo: `${owner}/${repoName}`, pr: prNumber, review_sha: reviewSha, head_sha: pr.head.sha, ...triggerField })
      }

      // Replies the PR author (or their agent) posted since that review — e.g.
      // "already fixed in the last commit" or "not applicable here" — so the
      // fixer doesn't blindly redo work the thread already settled.
      let fixHumanFeedback = ''
      if (reviewCommentId !== undefined) {
        try {
          const commentsAfter = await fetchCommentsAfter(owner, repoName, prNumber, token, reviewCommentId)
          fixHumanFeedback = formatHumanFeedback(selectHumanFeedback(commentsAfter, pr.user.login))
        } catch (err) {
          fileLog({ level: 'warn', event: 'human_feedback_fetch_failed', repo: `${owner}/${repoName}`, pr: prNumber, error: err instanceof Error ? err.message : String(err) })
        }
      }

      // Vendor is resolved from the workflow step's reviewer field, same as review/recheck steps.
      // Use 'origin' to fix with the same vendor that authored the PR (recommended default).
      // resolveFixVendor extends resolveReviewer with a human-origin fallback so human-authored
      // PRs don't silently skip when no explicit vendor is configured.
      const { vendor, usedHumanFallback } = resolveFixVendor(step.reviewer, origin, config, ctx.smartSwitchFallback)
      if (usedHumanFallback && vendor) {
        fileLog({ level: 'info', event: 'fix_vendor_fallback', repo: `${owner}/${repoName}`, pr: prNumber, from: 'none', to: vendor, reason: 'human_origin' })
      }
      if (!vendor) { skipFix('no_vendor'); continue }

      // The fix step holds the review's tier — this round's, escalation
      // included: it is generation against an explicit findings list, which
      // models handle well, but a cheap fixer that introduces a regression costs
      // a whole extra round. Recheck does not step down either — it decides
      // whether to spend another round, and a weak judge there is how loops run
      // away.
      const claudeFixModel = resolveClaudeModel(quality, claudeVendor)
      const codexFixModel = resolveCodexModel(quality, codexVendor)
      const opencodeFixModel = resolveOpenCodeModel(quality, opencodeVendor)

      // Guard: don't push more than MAX_CROSSCHECK_COMMITS per PR.
      // Scope to commits ahead of base so long-lived branches (e.g. staging)
      // don't count [crosscheck] commits from previously merged PRs.
      // Crazy/halfcrazy mode doubles the cap since it deliberately loops.
      const commitCount = countCrosscheckCommitsForPRDetailed(tmpDir, pr.base.ref)
      const effectiveCommitLimit = ctx.roundMode ? MAX_CROSSCHECK_COMMITS * 2 : MAX_CROSSCHECK_COMMITS

      if (commitCount.count >= effectiveCommitLimit) {
        // Report the count, not the limit. An unscoped count means origin/<base>
        // was missing, so this is an over-count from whole-repo history rather
        // than a real cap hit — say so, or the next person debugs the wrong thing.
        log(commitCount.scoped
          ? chalk.yellow(`⚠  PR #${prNumber}: ${commitCount.count}/${effectiveCommitLimit} [crosscheck] commits already — stopping auto-fix`)
          : chalk.yellow(`⚠  PR #${prNumber}: cannot scope [crosscheck] commit count (origin/${pr.base.ref} missing; ${commitCount.count} across all history) — stopping auto-fix`))
        skipFix(commitCount.scoped ? 'commit_limit_reached' : 'commit_count_unscoped')
        continue
      }

      onPhaseChange(`${vendor} fixing...`, { phase: 'fixing' })
      const fixStepStart = Date.now()
      let appliedCount = 0
      let fixChangedFiles: string[] = []
      let fixTokensUsed: number | undefined
      let fixEffort: string | undefined
      let fixErr: unknown = undefined
      let activeVendor = vendor

      // The strategy tier, not the configured one: a risky PR runs the thorough
      // model here, and the balanced 600s budget would cut it off.
      const tierMs = tierTimeoutMs(quality.tier)
      const skillSession = skillSessionFor(step.name, effectiveType)
      // An interrupted vendor can leave staged or untracked edits. Never let
      // another vendor or a later recheck inherit that partial patch.
      const assertNoPartialFix = (): void => {
        const status = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'], {
          cwd: tmpDir, encoding: 'utf8',
        })
        if (status.trim()) throw new Error('Fixer left uncommitted changes without a completed fix. Retry in a fresh clone.')
      }
      const runFix = async (v: Vendor) => {
        if (v === 'codex') {
          return runCodexFixStep(
            tmpDir, pr.base.ref, pr.title, reviewCommentBody, step.instructions ?? '',
            codexFixModel, ctx.overrideTimeoutMs ?? vendorTimeoutMs(config.vendors.codex.timeout_sec) ?? tierMs, skillSession,
            codexVendor.effort, config.skills.codex_full_access, fixHumanFeedback,
          )
        }
        if (v === 'opencode') {
          return runOpenCodeFixStep(
            tmpDir, pr.base.ref, pr.title, reviewCommentBody, step.instructions ?? '',
            opencodeFixModel, ctx.overrideTimeoutMs ?? vendorTimeoutMs(config.vendors.opencode.timeout_sec) ?? tierMs, skillSession,
            opencodeVendor.effort, fixHumanFeedback,
          )
        }
        // roundConfig, not config: runFixStep reads vendors.claude.effort and
        // quality.tier out of it, and both must be this round's values.
        return runFixStep(
          tmpDir, pr.base.ref, pr.title, reviewCommentBody, step.instructions ?? '',
          roundConfig, claudeFixModel, ctx.overrideTimeoutMs ?? vendorTimeoutMs(config.vendors.claude.timeout_sec) ?? tierMs, skillSession,
          fixHumanFeedback,
        )
      }

      try {
        ;({ appliedCount, changedFiles: fixChangedFiles, tokensUsed: fixTokensUsed, effort: fixEffort } = await runFix(vendor))
      } catch (err) {
        if (err instanceof CompromisedCloneError) throw err
        assertNoPartialFix()
        logError({ repo: `${owner}/${repoName}`, pr: prNumber, phase: 'fix', attempt: 1, vendor }, err)
        const fallbackVendor = resolveLimitFallbackVendor(vendor, effectiveType, config)
        if (isVendorFailoverError(err)) {
          const reason = err instanceof Error ? err.message : String(err)
          notifyVendorFailure(ctx, vendor, fallbackVendor, reason, step.name)
        }
        if (fallbackVendor !== null && (isRetryableFixError(err) || isVendorFailoverError(err))) {
          log(chalk.yellow(`⚠  ${vendor} fix failed — falling back to ${fallbackVendor}...`))
          fileLog({ level: 'warn', event: 'fix_vendor_fallback', repo: `${owner}/${repoName}`, pr: prNumber, from: vendor, to: fallbackVendor, ...(isVendorFailoverError(err) && { reason: 'vendor_unavailable' }) })
          try {
            ;({ appliedCount, changedFiles: fixChangedFiles, tokensUsed: fixTokensUsed, effort: fixEffort } = await runFix(fallbackVendor))
            activeVendor = fallbackVendor
          } catch (fallbackErr) {
            if (fallbackErr instanceof CompromisedCloneError) throw fallbackErr
            assertNoPartialFix()
            logError({ repo: `${owner}/${repoName}`, pr: prNumber, phase: 'fix', attempt: 1, vendor: fallbackVendor }, fallbackErr)
            activeVendor = fallbackVendor  // retry uses the fallback vendor since primary already failed
            fixErr = fallbackErr
          }
        } else {
          fixErr = err
        }
      }

      if (fixErr !== undefined && isRetryableFixError(fixErr)) {
        log(chalk.yellow(`⚠  fix step failed — retrying in 2 min...`))
        onPhaseChange('fix retry in 2 min...', { phase: 'fixing' })
        fileLog({ level: 'info', event: 'fix_retry_scheduled', repo: `${owner}/${repoName}`, pr: prNumber })
        await new Promise<void>(resolve => setTimeout(resolve, FIX_RETRY_DELAY_MS))
        onPhaseChange(`${activeVendor} fixing (retry)...`, { phase: 'fixing' })
        try {
          ;({ appliedCount, changedFiles: fixChangedFiles, tokensUsed: fixTokensUsed, effort: fixEffort } = await runFix(activeVendor))
          fileLog({ level: 'info', event: 'fix_retry_succeeded', repo: `${owner}/${repoName}`, pr: prNumber })
          fixErr = undefined
        } catch (retryErr) {
          if (retryErr instanceof CompromisedCloneError) throw retryErr
          assertNoPartialFix()
          logError({ repo: `${owner}/${repoName}`, pr: prNumber, phase: 'fix', attempt: 2 }, retryErr)
          fixErr = retryErr
        }
      }

      const activatedSkills = skillSession?.activations() ?? []
      if (activatedSkills.length > 0) log(chalk.dim(`  skills: ${formatSkillAttribution(activatedSkills)}`))
      else if (skillSession) logSkillsNoneActivated(skillSession, { step_type: 'fix', step_name: step.name })

      // Every delivery mode (commit card, fix PR, suggested-diff comment) closes
      // with the same footer as a review comment.
      const fixAttributionFooter = (action = 'Fixed'): string => buildAttributionFooter({
        action,
        vendor: activeVendor,
        model: activeVendor === 'codex' ? codexFixModel : activeVendor === 'opencode' ? opencodeFixModel : claudeFixModel,
        effort: fixEffort,
        skills: activatedSkills,
      })

      if (fixErr !== undefined) {
        skipFix(isSubscriptionLimitError(fixErr) ? 'vendor_limit' : 'fix_error')
        // Only notify for transient failures — auth errors are operator issues, not PR author issues
        if (isRetryableFixError(fixErr)) {
          try {
            const octokit = await reviewOctokit()
            const { data } = await octokit.rest.issues.createComment({
              owner, repo: repoName, issue_number: prNumber,
              body: buildFixFailedCommentBody({
                prUrl: pr.html_url,
                vendor: activeVendor,
                model: activeVendor === 'codex' ? codexFixModel : activeVendor === 'opencode' ? opencodeFixModel : claudeFixModel,
                effort: fixEffort,
                author: authorAttribution ?? undefined,
                skills: activatedSkills,
              }),
            })
            const url = commentLink(data.id)
            log(chalk.yellow(`⚠  Fix failed · ${url}`))
            fileLog({ level: 'info', event: 'fix_failed_comment_posted', repo: `${owner}/${repoName}`, pr: prNumber, url })
          } catch { /* best-effort notification */ }
        }
        // The review was already posted — treat fix failure as a skipped step so the
        // workflow completes with the review's verdict rather than exiting non-zero and
        // releasing the remote lock as a workflow failure.
        continue
      }

      if (appliedCount === 0) {
        assertNoPartialFix()
        onPhaseChange('', { phase: 'fixed', fixCount: 0, fixTokens: fixTokensUsed })
        // Log the zero-change outcome explicitly: without this, a fix that ran but
        // applied nothing leaves no event at all, so the log/`diagnose` can't tell
        // "fix ran, changed nothing" from "fix never ran". Use a distinct `fix_noop`
        // event — NOT `fix_complete` — so status consumers (WORKFLOW_ACTIVITY_EVENTS,
        // the legacy status fold) don't misread a no-op as real workflow progress and
        // mark the PR NEEDS_RECHECK or hide it from `scan --tidy` with no fix applied.
        fileLog({ level: 'info', event: 'fix_noop', repo: `${owner}/${repoName}`, pr: prNumber, vendor: activeVendor, applied_count: 0, no_changes: true, tokens_used: fixTokensUsed, skills_activated: activatedSkills.map(skill => skill.name), duration_ms: Date.now() - fixStepStart, ...triggerField })
        results[step.name] = { applied_count: 0, ...(fixTokensUsed !== undefined && { tokens_used: fixTokensUsed }), vendor }
        continue
      }

      const deliveryMode = config.post_review.auto_fix.delivery.mode
      const landing = resolveFixLanding(deliveryMode)

      const postSuggestion = async (base: 'HEAD' | 'HEAD~1', explanation?: string): Promise<void> => {
        const baseSha = execFileSync('git', ['rev-parse', base], { cwd: tmpDir, encoding: 'utf8' }).trim()
        const diffArgs = base === 'HEAD' ? ['--cached', baseSha] : [baseSha, 'HEAD']
        const patch = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', ...diffArgs], {
          cwd: tmpDir, encoding: 'utf8',
        })
        if (!patch.trim()) throw new Error('Cannot suggest fixes: the fixer produced an empty patch.')
        const limit = 16_000
        const body = [
          '### Suggested fixes (crosscheck auto-fix)',
          '',
          ...(explanation ? [explanation, ''] : []),
          '```diff',
          patch.slice(0, limit),
          '```',
          ...(patch.length > limit ? ['', '_Patch truncated. Only the first 16,000 characters are shown._'] : []),
          '',
          fixAttributionFooter('Suggested'),
        ].join('\n')
        const { data } = await (await reviewOctokit()).rest.issues.createComment({ owner, repo: repoName, issue_number: prNumber, body })
        const url = commentLink(data.id)
        fixSuggested = true
        log(`Suggested patch · ${baseSha.slice(0, 12)} · PR branch unchanged · ${url}`)
        onPhaseChange('fix suggested', { fixCount: 0, phase: 'fixed', fixTokens: fixTokensUsed })
        fileLog({
          level: 'info', event: 'fix_suggested', sha: baseSha, url, repo: `${owner}/${repoName}`, pr: prNumber,
          vendor: activeVendor, suggested_count: appliedCount, delivery: 'comment', tokens_used: fixTokensUsed,
          skills_activated: activatedSkills.map(skill => skill.name), duration_ms: Date.now() - fixStepStart, ...triggerField,
        })
        results[step.name] = { tokens_used: fixTokensUsed, vendor: activeVendor, commentUrl: url }
      }

      if (landing === 'branch') {
        const fixModel = activeVendor === 'codex' ? codexFixModel : activeVendor === 'opencode' ? (opencodeFixModel ?? 'default') : claudeFixModel
        runGitWithoutHooks(tmpDir, ['add', '-A'])
        runGitWithoutHooks(tmpDir, [
          'commit',
          '-m',
          fixCommitSubject(appliedCount, activeVendor),
          '-m',
          buildCommitTrailers({ reviewer: activeVendor, model: fixModel, step: 'fix', service: 'crosscheck' }),
        ])
        const newSha = await pushWithNonFastForwardHandling({
          tmpDir,
          branch: pr.head.ref,
          token,
          log,
          fileLog: (entry) => fileLog({ ...entry, phase: 'fix' }),
          owner,
          repoName,
          prNumber,
        })
        ctx.crosscheckShas.add(newSha)
        // Set a pending status on the pushed commit only when a review/recheck
        // step follows in THIS workflow invocation — that step will release it.
        // Fix-only runs (kickass `--steps fix`) must NOT acquire the lock here:
        // doing so leaves a PENDING status that the separately-dispatched recheck
        // (`--steps recheck`) sees as "in-progress" via checkRemoteLock and skips,
        // permanently orphaning the PENDING status.
        const currentStepIdx = steps.indexOf(step)
        const hasRecheckAfterFix = steps.slice(currentStepIdx + 1).some(s => s.type === 'review' || s.type === 'recheck')
        if (hasRecheckAfterFix) {
          try {
            const lockOctokit = createGithubClient(token)
            await acquireRemoteLock(lockOctokit, owner, repoName, newSha)
            pushedShasNeedingRelease.push(newSha)
            fixPushedShaRequiresRecheck = newSha
          } catch (err) {
            fileLog({ level: 'warn', event: 'remote_lock_refresh_failed', repo: `${owner}/${repoName}`, pr: prNumber, sha: newSha, error: err instanceof Error ? err.message : String(err) })
          }
        }
        reportPush(newSha, 'fix')
        onPhaseChange('fix pushed', { fixCount: appliedCount, phase: 'fixed', fixTokens: fixTokensUsed })
        fileLog({ level: 'info', event: 'fix_complete', repo: `${owner}/${repoName}`, pr: prNumber, vendor: activeVendor, applied_count: appliedCount, sha: newSha, delivery: 'commit', tokens_used: fixTokensUsed, skills_activated: activatedSkills.map(skill => skill.name), duration_ms: Date.now() - fixStepStart, ...triggerField })

        // Post a summary comment so the silent commit push is visible on the timeline
        // as a comment card. Best-effort — a failure here must not fail the run.
        try {
          const octokit = await reviewOctokit()
          const body = buildFixAppliedCommentBody({
            owner, repo: repoName, sha: newSha, appliedCount,
            reviewCommentId,
            changedFiles: fixChangedFiles,
            vendor: activeVendor,
            reviewCommentBody,
            model: activeVendor === 'codex' ? codexFixModel : activeVendor === 'opencode' ? opencodeFixModel : claudeFixModel,
            effort: fixEffort,
            author: authorAttribution ?? undefined,
            skills: activatedSkills,
          })
          await postCommitSummary(octokit, body, newSha, 'fix_applied_comment_posted')
        } catch (err) {
          log(chalk.yellow('⚠  Commit pushed, but the summary comment could not be posted.'))
          fileLog({ level: 'warn', event: 'fix_applied_comment_failed', repo: `${owner}/${repoName}`, pr: prNumber, error: err instanceof Error ? err.message : String(err) })
        }

        results[step.name] = { applied_count: appliedCount, tokens_used: fixTokensUsed, vendor: activeVendor }

      } else if (landing === 'branch-then-separate-pr') {
        const fixModel = activeVendor === 'codex' ? codexFixModel : activeVendor === 'opencode' ? (opencodeFixModel ?? 'default') : claudeFixModel
        // Commit the fix on the PR's own branch (already checked out in tmpDir) and
        // try to push it there, so the fix, recheck, and approval all stay on the
        // original PR. Only when that push can't land — e.g. the PR was merged and
        // its branch deleted, or the branch is protected — do we fall back to opening
        // a separate follow-up PR that carries the very same commit.
        runGitWithoutHooks(tmpDir, ['add', '-A'])
        runGitWithoutHooks(tmpDir, [
          'commit',
          '-m',
          fixPRCommitSubject(prNumber, activeVendor),
          '-m',
          buildCommitTrailers({ reviewer: activeVendor, model: fixModel, step: 'fix', service: 'crosscheck' }),
        ])
        let newSha: string
        let landedOnBranch = false
        try {
          newSha = await pushWithNonFastForwardHandling({
            tmpDir,
            branch: pr.head.ref,
            token,
            log,
            fileLog: (entry) => fileLog({ ...entry, phase: 'fix' }),
            owner,
            repoName,
            prNumber,
          })
          landedOnBranch = true
        } catch (pushErr: unknown) {
          newSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpDir, encoding: 'utf8' }).trim()
          fileLog({ level: 'warn', event: 'fix_branch_push_fell_back', repo: `${owner}/${repoName}`, pr: prNumber, sha: newSha, branch: pr.head.ref, error: pushErr instanceof Error ? pushErr.message.slice(0, 500) : String(pushErr), fallback: 'pull_request' })
        }

        if (landedOnBranch) {
          ctx.crosscheckShas.add(newSha)
          // Fix landed on the PR branch — mirror `commit` delivery exactly: set the
          // pending status the following recheck releases, and post the fix-applied
          // comment so the push is visible on the PR timeline.
          const currentStepIdx = steps.indexOf(step)
          const hasRecheckAfterFix = steps.slice(currentStepIdx + 1).some(s => s.type === 'review' || s.type === 'recheck')
          if (hasRecheckAfterFix) {
            try {
              const lockOctokit = createGithubClient(token)
              await acquireRemoteLock(lockOctokit, owner, repoName, newSha)
              pushedShasNeedingRelease.push(newSha)
              fixPushedShaRequiresRecheck = newSha
            } catch (err) {
              fileLog({ level: 'warn', event: 'remote_lock_refresh_failed', repo: `${owner}/${repoName}`, pr: prNumber, sha: newSha, error: err instanceof Error ? err.message : String(err) })
            }
          }
          reportPush(newSha, 'fix')
          onPhaseChange('fix pushed', { fixCount: appliedCount, phase: 'fixed', fixTokens: fixTokensUsed })
          fileLog({ level: 'info', event: 'fix_complete', repo: `${owner}/${repoName}`, pr: prNumber, vendor: activeVendor, applied_count: appliedCount, sha: newSha, delivery: 'commit', tokens_used: fixTokensUsed, skills_activated: activatedSkills.map(skill => skill.name), duration_ms: Date.now() - fixStepStart, ...triggerField })
          try {
            const octokit = await reviewOctokit()
            const body = buildFixAppliedCommentBody({
              owner, repo: repoName, sha: newSha, appliedCount,
              reviewCommentId,
              changedFiles: fixChangedFiles,
              vendor: activeVendor,
              reviewCommentBody,
              model: activeVendor === 'codex' ? codexFixModel : activeVendor === 'opencode' ? opencodeFixModel : claudeFixModel,
              effort: fixEffort,
              author: authorAttribution ?? undefined,
              skills: activatedSkills,
            })
            await postCommitSummary(octokit, body, newSha, 'fix_applied_comment_posted')
          } catch (err) {
            log(chalk.yellow('⚠  Commit pushed, but the summary comment could not be posted.'))
            fileLog({ level: 'warn', event: 'fix_applied_comment_failed', repo: `${owner}/${repoName}`, pr: prNumber, error: err instanceof Error ? err.message : String(err) })
          }
          results[step.name] = { applied_count: appliedCount, tokens_used: fixTokensUsed, vendor: activeVendor }
        } else {
          // Fallback: the fix could not land on the PR branch. Push the same commit to a
          // dedicated branch and open a follow-up PR targeting the original branch.
          const fixBranch = autoFixBranchName(prNumber)
          const gitEnv = { ...process.env, GITHUB_TOKEN: token, GH_TOKEN: token, ...gitCredentialEnv(token) }
          const octokit = createGithubClient(token)

          // The fallback commit exists only in this clone until something pushes it, so
          // every path that ends without delivering it as a PR has to put HEAD back on the
          // PR head. Otherwise a later recheck reviews that commit and stamps its verdict
          // either with a sha the repository cannot resolve — which verifyReviewedSha
          // refuses to post (#290) — or with one no open PR carries.
          const restorePRHeadInClone = () => {
            runGitWithoutHooks(tmpDir, ['reset', '--hard', 'HEAD~1'])
          }

          // Deliver the fix as a diff on the original PR. Used wherever opening the
          // follow-up PR would either create a stale artifact or overwrite a branch that
          // is not ours: the work still reaches a human, just not as a branch.
          const deliverFixAsComment = async (outcome: { event: string; reason: string; branch: string; notice: string; explanation: string }) => {
            fileLog({ level: 'warn', event: outcome.event, repo: `${owner}/${repoName}`, pr: prNumber, branch: outcome.branch, reason: outcome.reason })
            log(chalk.yellow(`⚠  ${outcome.notice}`))
            await postSuggestion('HEAD~1', outcome.explanation)
            restorePRHeadInClone()
          }

          // Ask whether the intended base still exists BEFORE pushing anything. The most
          // common reason the PR-branch push failed is that the PR merged and GitHub
          // deleted its branch — and `pulls.create` rejects a missing base with
          // `field: base, code: invalid`. That used to throw after the branch was already
          // pushed, losing the fix and orphaning the branch (19 times in logged runs).
          let baseBranchExists = true
          try {
            await octokit.rest.repos.getBranch({ owner, repo: repoName, branch: pr.head.ref })
          } catch (err: unknown) {
            if ((err as { status?: number })?.status === 404) baseBranchExists = false
            else throw err
          }
          const delivery = planAutoFixDelivery(baseBranchExists, pr.head.ref)

          if (delivery.kind === 'comment') {
            // A PR cut from this snapshot would be stale the moment it opened — it is
            // exactly the artifact the superseded-auto-fix cleanup exists to close. Post
            // the fix as a diff instead, so the work is still delivered and reviewable.
            await deliverFixAsComment({
              event: 'fix_pr_skipped',
              reason: delivery.reason,
              branch: pr.head.ref,
              notice: `${pr.head.ref} no longer exists — posting the fix as a diff instead of opening a stale follow-up PR`,
              explanation: `\`${pr.head.ref}\` no longer exists, so this PR has merged and there is no branch to land on. The fix is below rather than in a follow-up PR — a PR cut from the pre-merge state would reintroduce whatever the merged version changed.`,
            })
            continue
          }

          // A fix branch left behind by an earlier round of this PR made a plain push
          // non-fast-forward and lost the fix (12 times in logged runs). Replace it under
          // a lease: this round's fix is built on the newer PR head and supersedes it,
          // and the lease still refuses if anything other than us moved the branch.
          let remoteOid: string | null = null
          try {
            remoteOid = parseLsRemoteOid(execFileSync('git', ['ls-remote', '--heads', 'origin', fixBranch], { cwd: tmpDir, env: gitEnv, encoding: 'utf8' }))
          } catch { /* treat an unreadable remote as "branch absent"; the lease catches a wrong guess */ }

          // `--force-with-lease` only protects against changes made *after* this lookup —
          // it happily accepts a branch a human just created or moved as the lease value
          // and overwrites it. So establish that the branch is crosscheck's own artifact
          // before replacing it, from GitHub's record of who opened the PR from it rather
          // than from anything the pusher can write into a commit.
          if (remoteOid !== null) {
            let crosscheckLogin: string | null = null
            let candidates: FixBranchPR[] = []
            try {
              const [{ data: viewer }, { data: branchPrs }] = await Promise.all([
                octokit.rest.users.getAuthenticated(),
                octokit.rest.pulls.list({ owner, repo: repoName, state: 'all', head: `${owner}:${fixBranch}` }),
              ])
              crosscheckLogin = viewer.login
              candidates = branchPrs
            } catch { /* unreadable identity or PR list — treated as not ours, never overwrite */ }
            const ownership = assessFixBranchOwnership({ sourcePrNumber: prNumber, crosscheckLogin, candidates })
            if (!ownership.owned) {
              await deliverFixAsComment({
                event: 'fix_branch_push_skipped',
                reason: ownership.reason,
                branch: fixBranch,
                notice: `${fixBranch} exists but crosscheck has no PR of its own from it — leaving it in place and posting the fix as a diff instead`,
                explanation: `\`${fixBranch}\` already exists and crosscheck cannot show it opened a pull request from it, so the branch was left untouched rather than force-replaced. The fix is posted here instead.`,
              })
              continue
            }
          }

          // From #296: the merged-PR handler sweeps for auto-fix PRs once, so a PR opened
          // after that sweep is never seen by it and stays open and mergeable against a
          // tree that no longer exists. The base-exists check above already covers a merge
          // that deleted the branch; this catches a merge in a repo that keeps its
          // branches. It sits immediately before the push — every lookup above widens the
          // window it has to close, and nothing has been written to the remote yet, so a
          // skip here cannot orphan a branch.
          if (await sourcePRHasMerged(octokit, owner, repoName, prNumber)) {
            restorePRHeadInClone()
            skipFix('source_pr_merged')
            continue
          }

          try {
            runGitWithoutHooks(tmpDir, forceWithLeaseArgs(fixBranch, remoteOid), gitEnv)
          } catch (pushErr: unknown) {
            const pushMsg = pushErr instanceof Error ? pushErr.message : String(pushErr)
            fileLog({
              level: 'error', event: 'fix_branch_push_failed', repo: `${owner}/${repoName}`, pr: prNumber,
              branch: fixBranch, lease: remoteOid ?? 'absent',
              reason: isLeaseRejection(pushMsg) ? 'lease_rejected' : 'push_failed',
              error: pushMsg.slice(0, 500),
            })
            throw pushErr
          }
          if (remoteOid !== null) {
            fileLog({ level: 'info', event: 'fix_branch_replaced', repo: `${owner}/${repoName}`, pr: prNumber, branch: fixBranch, previous_sha: remoteOid, sha: newSha })
          }

          // Undo this run's push when the follow-up PR turns out not to be creatable after
          // all. Only a branch this run brought into existence is removed — one that was
          // already crosscheck's is left at the newer commit rather than deleted out from
          // under whatever else references it.
          const rollBackPushedFixBranch = () => {
            if (remoteOid !== null) return
            try {
              runGitWithoutHooks(tmpDir, ['push', 'origin', '--delete', fixBranch], gitEnv)
              fileLog({ level: 'info', event: 'fix_branch_rolled_back', repo: `${owner}/${repoName}`, pr: prNumber, branch: fixBranch, sha: newSha })
            } catch (deleteErr: unknown) {
              fileLog({ level: 'warn', event: 'fix_branch_rollback_failed', repo: `${owner}/${repoName}`, pr: prNumber, branch: fixBranch, error: deleteErr instanceof Error ? deleteErr.message.slice(0, 500) : String(deleteErr) })
            }
          }

          // The source PR can still merge in the window between the check above and this
          // point. Asking again here is what keeps the push from becoming a stale fix PR:
          // the branch is already on the remote, so the answer decides whether it stays.
          if (await sourcePRHasMerged(octokit, owner, repoName, prNumber)) {
            rollBackPushedFixBranch()
            restorePRHeadInClone()
            skipFix('source_pr_merged')
            continue
          }

          const fixPrTitle = config.post_review.auto_fix.delivery.pr_title.replace('#{original_pr_title}', pr.title)
          // An earlier round may already have an open PR from this branch; the force-push
          // above updated it, so opening a second one would be rejected as a duplicate.
          const { data: existingFixPrs } = await octokit.rest.pulls.list({
            owner, repo: repoName, state: 'open', head: `${owner}:${fixBranch}`,
          })
          let fixPrNumber: number
          if (existingFixPrs.length > 0) {
            fixPrNumber = existingFixPrs[0].number
            fileLog({ level: 'info', event: 'fix_pr_updated', repo: `${owner}/${repoName}`, pr: prNumber, fix_pr: fixPrNumber, sha: newSha })
          } else {
            let fixPr: { number: number }
            try {
              const created = await octokit.rest.pulls.create({
                owner,
                repo: repoName,
                head: fixBranch,
                base: delivery.base,
                title: fixPrTitle,
                body: [
                  autoFixPRIntro(prNumber),
                  '',
                  `Review: https://github.com/${owner}/${repoName}/pull/${prNumber}`,
                  '',
                  fixAttributionFooter(),
                ].join('\n'),
              })
              fixPr = created.data
            } catch (createErr: unknown) {
              // A merge landing in a repo that deletes its branches takes the base away
              // between the checks above and this call, and `pulls.create` reports that as
              // `field: base, code: invalid` — the original failure this fallback exists to
              // stop, just in a narrower window. Take the branch back out and deliver the
              // fix as a diff rather than leaving it orphaned.
              if (!isInvalidBaseError(createErr)) throw createErr
              rollBackPushedFixBranch()
              await deliverFixAsComment({
                event: 'fix_pr_create_failed',
                reason: 'base_branch_gone_after_push',
                branch: delivery.base,
                notice: `${delivery.base} disappeared while the fix branch was being pushed — posting the fix as a diff instead of opening a stale follow-up PR`,
                explanation: `\`${delivery.base}\` existed when this fix started and was gone by the time the follow-up PR was opened, so this PR merged mid-run. The fix is below rather than in a follow-up PR — a PR cut from the pre-merge state would reintroduce whatever the merged version changed.`,
              })
              continue
            }
            fixPrNumber = fixPr.number
          }
          ctx.crosscheckShas.add(newSha)
          if (config.post_review.auto_fix.delivery.label) {
            try {
              await octokit.rest.issues.addLabels({
                owner, repo: repoName, issue_number: fixPrNumber, labels: [config.post_review.auto_fix.delivery.label],
              })
            } catch { /* label may not exist in this repo — skip */ }
          }
          reportPush(newSha, 'fix to a separate branch')
          log(`Fix PR · ${repoUrl}/pull/${fixPrNumber} · original PR branch unchanged`)
          onPhaseChange('fix PR updated', { fixCount: appliedCount, phase: 'fixed', fixTokens: fixTokensUsed })
          fileLog({ level: 'info', event: 'fix_complete', repo: `${owner}/${repoName}`, pr: prNumber, vendor: activeVendor, applied_count: appliedCount, sha: newSha, delivery: 'pull_request', fix_pr: fixPrNumber, tokens_used: fixTokensUsed, skills_activated: activatedSkills.map(skill => skill.name), duration_ms: Date.now() - fixStepStart, ...triggerField })
          results[step.name] = { applied_count: appliedCount, tokens_used: fixTokensUsed, vendor: activeVendor }
        }

      } else {
        // Stage in the disposable clone so the patch includes added files too.
        runGitWithoutHooks(tmpDir, ['add', '-A'])
        await postSuggestion('HEAD')
      }

    } else if (effectiveType === 'conflict-resolve') {
      const skipConflictResolve = (reason: string) => {
        onPhaseChange('', { phase: 'fixed', fixCount: 0 })
        results[step.name] = { skipped: true, skipReason: reason }
        fileLog({ level: 'info', event: 'step_skipped', repo: `${owner}/${repoName}`, pr: prNumber, step: step.name, reason })
      }

      if (ctx.dryRun) { skipConflictResolve('dry_run'); continue }

      // Fast pre-check: GitHub's mergeable field tells us if the PR has conflicts without
      // cloning. true = no conflicts (skip immediately); false = conflicts confirmed (proceed);
      // null = GitHub is still computing — fall through to the git merge probe.
      {
        const octokit = createGithubClient(token)
        const { data: prInfo } = await octokit.rest.pulls.get({ owner, repo: repoName, pull_number: prNumber })
        if (prInfo.mergeable === true) {
          skipConflictResolve('no_conflicts')
          continue
        }
      }

      // P1: The clone only has the PR head checked out — no unmerged index entries exist
      // until we actually attempt the merge. Attempt the merge first; if it succeeds
      // cleanly (no conflicts) abort it and skip. If it fails, the working tree now has
      // real conflict markers and UU entries that findConflictedFiles can detect.
      let hasMergeConflicts = false
      try {
        runGitWithoutHooks(tmpDir, ['merge', '--no-commit', `origin/${pr.base.ref}`])
        // Clean merge — undo the staged merge state and skip this step
        try { runGitWithoutHooks(tmpDir, ['merge', '--abort']) } catch { /* ignore */ }
      } catch {
        hasMergeConflicts = true
      }

      if (!hasMergeConflicts) {
        skipConflictResolve('no_conflicts')
        continue
      }

      const conflictedFiles = findConflictedFiles(tmpDir)
      if (conflictedFiles.length === 0) {
        try { runGitWithoutHooks(tmpDir, ['merge', '--abort']) } catch { /* ignore */ }
        skipConflictResolve('no_conflicts')
        continue
      }

      // resolveConflictResolveVendor extends resolveReviewer with the same human-origin
      // fallback the fix step uses, so a PR crosscheck cannot attribute still gets its
      // conflicts resolved instead of skipping with 'no_vendor'.
      const { vendor, usedHumanFallback, substitutedOriginVendor } = resolveConflictResolveVendor(step.reviewer, origin, config, ctx.smartSwitchFallback)
      if (usedHumanFallback && vendor) {
        fileLog({ level: 'info', event: 'conflict_resolve_vendor_fallback', repo: `${owner}/${repoName}`, pr: prNumber, from: 'none', to: vendor, reason: 'human_origin' })
      } else if (substitutedOriginVendor && vendor) {
        fileLog({ level: 'info', event: 'conflict_resolve_vendor_fallback', repo: `${owner}/${repoName}`, pr: prNumber, from: substitutedOriginVendor, to: vendor, reason: 'unsupported_vendor' })
      }
      if (!vendor) { try { runGitWithoutHooks(tmpDir, ['merge', '--abort']) } catch { /* ignore */ }; skipConflictResolve('no_vendor'); continue }
      // Conflict-resolve is mechanical text surgery bounded by the markers —
      // measured at 37s against ~643s for a review — so it always runs fast.
      const conflictResolveQuality = { ...config.quality, tier: config.quality.mode === 'smart' ? 'fast' as const : config.quality.tier }
      const conflictResolveModel = vendor === 'claude'
        ? resolveClaudeModel(conflictResolveQuality, config.vendors.claude)
        : vendor === 'codex'
          ? resolveCodexModel(conflictResolveQuality, config.vendors.codex)
          : resolveOpenCodeModel(conflictResolveQuality, config.vendors.opencode)

      const isFork = pr.head.repo?.full_name !== pr.base.repo.full_name
      if (isFork) { try { runGitWithoutHooks(tmpDir, ['merge', '--abort']) } catch { /* ignore */ }; skipConflictResolve('fork_pr'); continue }

      const crCommitCount = countCrosscheckCommitsForPRDetailed(tmpDir, pr.base.ref)
      if (crCommitCount.count >= MAX_CROSSCHECK_COMMITS) {
        try { runGitWithoutHooks(tmpDir, ['merge', '--abort']) } catch { /* ignore */ }
        log(crCommitCount.scoped
          ? chalk.yellow(`⚠  PR #${prNumber}: ${crCommitCount.count}/${MAX_CROSSCHECK_COMMITS} [crosscheck] commits already — stopping conflict-resolve`)
          : chalk.yellow(`⚠  PR #${prNumber}: cannot scope [crosscheck] commit count (origin/${pr.base.ref} missing) — stopping conflict-resolve`))
        skipConflictResolve('commit_limit_reached')
        continue
      }

      onPhaseChange(`${vendor} resolving conflicts...`, { phase: 'fixing' })
      // Per-step start timestamp for conflict-resolve wall time.
      const conflictResolveStepStart = Date.now()
      let appliedCount = 0
      let resolvedPaths: string[] = []
      let resolveTokensUsed: number | undefined
      let resolveEffort: string | undefined
      const skillSession = skillSessionFor(step.name, effectiveType)

      try {
        ;({ appliedCount, resolvedPaths, tokensUsed: resolveTokensUsed, effort: resolveEffort } = await runConflictResolveForVendor(
          vendor, tmpDir, pr.title, step.instructions ?? '', conflictResolveModel, ctx.overrideTimeoutMs ?? vendorTimeoutMs(config.vendors[vendor].timeout_sec), skillSession,
          config.vendors[vendor].effort, config.skills.codex_full_access,
        ))
      } catch (err) {
        logError({ repo: `${owner}/${repoName}`, pr: prNumber, phase: 'conflict-resolve', attempt: 1 }, err)
        try { runGitWithoutHooks(tmpDir, ['merge', '--abort']) } catch { /* ignore */ }
        skipConflictResolve(isSubscriptionLimitError(err) ? 'vendor_limit' : 'resolve_error')
        continue
      }

      const activatedSkills = skillSession?.activations() ?? []
      if (activatedSkills.length > 0) log(chalk.dim(`  skills: ${formatSkillAttribution(activatedSkills)}`))
      else if (skillSession) logSkillsNoneActivated(skillSession, { step_type: 'conflict-resolve', step_name: step.name })

      if (appliedCount === 0) {
        try { runGitWithoutHooks(tmpDir, ['merge', '--abort']) } catch { /* ignore */ }
        onPhaseChange('', { phase: 'fixed', fixCount: 0, fixTokens: resolveTokensUsed })
        results[step.name] = { applied_count: 0, ...(resolveTokensUsed !== undefined && { tokens_used: resolveTokensUsed }), vendor }
        continue
      }

      // P2: Verify every conflict region was resolved before committing. Scope the
      // check to the union of (originally-conflicted files) ∪ (files the resolver
      // actually rewrote) — a repo-wide grep would false-positive on legitimate
      // "=======" lines in docs (e.g. Markdown setext headings) and abort valid
      // resolutions, but we still need to cover any path the resolver touched in
      // case it ever edits outside the original conflict set. Read working-tree
      // content directly so untrusted PR-controlled paths never reach a shell.
      const MARKER_RE = /^(<<<<<<<|=======|>>>>>>>)( |$)/m
      const pathsToScan = Array.from(new Set([...conflictedFiles, ...resolvedPaths]))
      const filesWithMarkers: string[] = []
      for (const f of pathsToScan) {
        try {
          const content = readFileSync(join(tmpDir, f), 'utf8')
          if (MARKER_RE.test(content)) filesWithMarkers.push(f)
        } catch { /* unreadable (deleted side of modify/delete) — caught by U-filter below */ }
      }
      if (filesWithMarkers.length > 0) {
        try { runGitWithoutHooks(tmpDir, ['merge', '--abort']) } catch { /* ignore */ }
        log(chalk.yellow(`⚠  PR #${prNumber}: ${filesWithMarkers.length} file(s) still contain conflict markers — skipping commit`))
        fileLog({ level: 'warn', event: 'conflict_resolve_incomplete', repo: `${owner}/${repoName}`, pr: prNumber, paths: filesWithMarkers })
        skipConflictResolve('incomplete_resolution')
        continue
      }

      // Stage only files the resolver actually rewrote — `git add -A` would
      // otherwise silently stage non-text conflicts (binary, modify/delete) using
      // the worktree side as an un-reviewed resolution. Staging also has to come
      // BEFORE the unmerged-path check below: git keeps a path in the unmerged
      // index until it is explicitly added, so checking earlier would always fail
      // on the resolved files themselves. Use execFileSync (no shell) because
      // resolvedPaths is derived from model output and PR-controlled filenames.
      for (const p of resolvedPaths) {
        try {
          runGitWithoutHooks(tmpDir, ['add', '--', p])
        } catch { /* skip */ }
      }

      // After staging the resolved files, anything still in U state is a conflict
      // the resolver did not handle (binary, modify/delete, or a failed edit).
      // Abort rather than commit a partial merge.
      let unmergedPaths: string[] = []
      try {
        const out = execSync('git diff --name-only --diff-filter=U', { cwd: tmpDir, encoding: 'utf8' })
        unmergedPaths = out.trim().split('\n').filter(Boolean)
      } catch { /* ignore */ }
      if (unmergedPaths.length > 0) {
        try { runGitWithoutHooks(tmpDir, ['merge', '--abort']) } catch { /* ignore */ }
        log(chalk.yellow(`⚠  PR #${prNumber}: ${unmergedPaths.length} unmerged path(s) remain after resolve — skipping commit`))
        fileLog({ level: 'warn', event: 'conflict_resolve_unmerged_paths', repo: `${owner}/${repoName}`, pr: prNumber, paths: unmergedPaths })
        skipConflictResolve('unmerged_paths')
        continue
      }

      runGitWithoutHooks(tmpDir, [
        'commit',
        '-m',
        conflictResolveCommitSubject(conflictedFiles.length, vendor),
        '-m',
        buildCommitTrailers({ reviewer: vendor, model: conflictResolveModel ?? 'default', step: 'conflict-resolve', service: 'crosscheck' }),
      ])
      const newSha = await pushWithNonFastForwardHandling({
        tmpDir,
        branch: pr.head.ref,
        token,
        log,
        fileLog: (entry) => fileLog({ ...entry, phase: 'conflict-resolve' }),
        owner,
        repoName,
        prNumber,
      })
      ctx.crosscheckShas.add(newSha)
      // Move the in-flight pending status to newSha so watchers on other
      // machines (which don't share crosscheckShas) see the PR as locked when
      // they receive the synchronize event and skip duplicate review.
      // Track the sha so the finally below releases the pending status —
      // without that release the status would stay pending forever on GitHub.
      try {
        const lockOctokit = createGithubClient(token)
        await acquireRemoteLock(lockOctokit, owner, repoName, newSha)
        pushedShasNeedingRelease.push(newSha)
      } catch (err) {
        fileLog({ level: 'warn', event: 'remote_lock_refresh_failed', repo: `${owner}/${repoName}`, pr: prNumber, sha: newSha, error: err instanceof Error ? err.message : String(err) })
      }
      reportPush(newSha, 'conflict resolution')
      onPhaseChange('conflict resolution pushed', { fixCount: appliedCount, phase: 'fixed', fixTokens: resolveTokensUsed })
      fileLog({ level: 'info', event: 'conflict_resolve_complete', repo: `${owner}/${repoName}`, pr: prNumber, vendor, conflicts_resolved: conflictedFiles.length, sha: newSha, tokens_used: resolveTokensUsed, skills_activated: activatedSkills.map(skill => skill.name), duration_ms: Date.now() - conflictResolveStepStart, ...triggerField })

      // Post a summary comment so the silent merge-commit push is visible on the
      // timeline as a comment card. Best-effort — a failure here must not fail the run.
      // Prefer the resolver's actual rewrite set; fall back to the originally-conflicted
      // list if the resolver didn't surface paths.
      try {
        const octokit = await reviewOctokit()
        const body = buildConflictResolvedCommentBody({
          owner, repo: repoName, sha: newSha,
          conflictCount: conflictedFiles.length,
          files: resolvedPaths.length > 0 ? resolvedPaths : conflictedFiles,
          model: conflictResolveModel,
          effort: resolveEffort,
          author: authorAttribution ?? undefined,
          skills: activatedSkills,
          vendor,
        })
        await postCommitSummary(octokit, body, newSha, 'conflict_resolved_comment_posted')
      } catch (err) {
        log(chalk.yellow('⚠  Commit pushed, but the summary comment could not be posted.'))
        fileLog({ level: 'warn', event: 'conflict_resolved_comment_failed', repo: `${owner}/${repoName}`, pr: prNumber, error: err instanceof Error ? err.message : String(err) })
      }

      results[step.name] = { applied_count: appliedCount, ...(resolveTokensUsed !== undefined && { tokens_used: resolveTokensUsed }), vendor }
    }
  }

  const verdict = Object.values(results).reverse().find(r => r.verdict !== undefined)?.verdict ?? null
  const fixAppliedCount = Object.values(results).reduce<number | undefined>((acc, r) => {
    if (r.applied_count === undefined) return acc
    return (acc ?? 0) + r.applied_count
  }, undefined)
  const latestReviewResult = Object.values(results).reverse().find(r => r.commentBody !== undefined)
  return {
    verdict: verdict ?? null,
    fixAppliedCount,
    ...(fixSuggested ? { fixSuggested: true } : {}),
    stepOutcomes: summariseStepOutcomes(stepsRun, results),
    ...(fixAppliedCount === undefined && lastFixSkipReason !== undefined && { fixSkipReason: lastFixSkipReason }),
    ...(latestReviewResult?.commentBody && {
      latestReviewComment: {
        body: latestReviewResult.commentBody,
        ...(latestReviewResult.commentId !== undefined && { id: latestReviewResult.commentId }),
      },
    }),
  }
  } catch (err) {
    workflowFailed = true
    workflowError = err
    failedStep = currentStepName
    throw err
  } finally {
    for (const session of skillSessions.values()) session.close()
    skillSessions.clear()
    if (pushedShasNeedingRelease.length > 0 || fixPushedShaRequiresRecheck !== null) {
      const lockOctokit = createGithubClient(token)
      const outcome: 'success' | 'failure' = workflowFailed ? 'failure' : 'success'

      // A recheck step was expected after the fix but was skipped (by `when`,
      // no_reviewer, max_rounds, etc.). The fix-pushed SHA is in
      // pushedShasNeedingRelease but no recheck ran to confirm the commit, so
      // releasing it as `success` would mislead branch protection. Release it
      // as `failure` instead so the commit remains unreviewed until the recheck
      // runs in a subsequent invocation (e.g. via `crosscheck run --steps recheck`).
      if (fixPushedShaRequiresRecheck !== null) {
        const unrecheckedSha = fixPushedShaRequiresRecheck
        fixPushedShaRequiresRecheck = null
        const idx = pushedShasNeedingRelease.indexOf(unrecheckedSha)
        if (idx !== -1) pushedShasNeedingRelease.splice(idx, 1)
        try {
          await releaseRemoteLock(lockOctokit, owner, repoName, unrecheckedSha, 'failure')
        } catch (err) {
          fileLog({ level: 'warn', event: 'pushed_sha_release_failed', repo: `${owner}/${repoName}`, pr: prNumber, sha: unrecheckedSha, error: err instanceof Error ? err.message : String(err) })
        }
      }

      // Drain via shift() so each released sha is synchronously removed from
      // the shared array. The command-layer SIGINT/SIGTERM handler iterates
      // the same array — if a late signal arrives after this finally has
      // already released a sha, the handler won't see it and won't overwrite
      // the released status with 'failure'. Atomic shift gives clean per-sha
      // ownership transfer even when both loops are draining concurrently.
      while (pushedShasNeedingRelease.length > 0) {
        const s = pushedShasNeedingRelease.shift()!
        try {
          await releaseRemoteLock(lockOctokit, owner, repoName, s, outcome)
        } catch (err) {
          fileLog({ level: 'warn', event: 'pushed_sha_release_failed', repo: `${owner}/${repoName}`, pr: prNumber, sha: s, error: err instanceof Error ? err.message : String(err) })
        }
      }
    }

    // workflow_complete fires exactly once per runWorkflow invocation, in the
    // finally so it lands on both happy-path returns AND on caught exceptions.
    // Closes the "no_followup vs crash" log ambiguity called out in
    // prd.md:1145 §B (the analysis of 411 review_complete events on
    // 2026-05-28 found 17.2% of initial reviews with no follow-up event —
    // indistinguishable from a session crash without this event).
    fileLog(buildWorkflowCompleteEvent({
      owner, repoName, prNumber,
      workflowId, workflowStart, stepsRun, results, workflowFailed,
      workflowError,
      failedStep,
      round: ctx.round,
      trigger: ctx.trigger,
      // The tier that actually ran, not the configured one and not the base
      // class tier — under smart mode all three differ, and telemetry naming the
      // wrong one is the same class of problem as a comment citing a tier that
      // never reached the vendor.
      qualityTier: quality.tier,
    }) as Parameters<typeof fileLog>[0])
  }
}
