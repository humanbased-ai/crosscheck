import { execa } from 'execa'
import { accessSync, constants as fsConstants } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { QualityConfig, VendorConfig } from '../config/schema.js'
import { DEFAULT_REVIEW_INSTRUCTIONS } from '../lib/workflow.js'
import { selectReviewModel, reviewModelExcluded } from '../lib/review-selection.js'
import { primaryModelFromUsage } from '../lib/review-models.js'
import { ReviewBudget, withTimeoutRetry } from '../lib/with-timeout-retry.js'
import { vendorFailureSummary } from '../lib/vendor-error-summary.js'
import { tierTimeoutMs } from './tier-timeouts.js'
import { claudeSkillBrokerArgs, renderSkillBrokerInstructions, type SkillActivationSession } from '../skills/broker.js'
import { loadRepositoryReviewGuidance } from '../lib/repository-guidance.js'

const EFFORT_MAP: Record<string, string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  max: 'max',
}

// Whitelist rather than translation — anything outside the schema's vocabulary
// falls back to medium instead of reaching the CLI as an arbitrary string.
// Shared with the fix and conflict-resolve steps so every Claude call in a run
// uses the same effort, and the comment can report it.
export function claudeEffort(effort?: string): string {
  return (effort && EFFORT_MAP[effort]) ?? 'medium'
}

function isClaudeExecutableMissing(code: string | undefined): boolean {
  if (code !== 'ENOENT') return false
  const pathEnv = process.env.PATH
  if (!pathEnv) return false
  const suffixes = process.platform === 'win32'
    ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')]
    : ['']
  return !pathEnv.split(delimiter).some(dir => suffixes.some(suffix => {
    try { accessSync(join(dir || '.', `claude${suffix}`), fsConstants.X_OK); return true } catch { return false }
  }))
}

export interface ReviewResult {
  review: string
  tokensUsed?: number
  inputTokens?: number
  outputTokens?: number
  model: string
  // Reasoning effort actually handed to the CLI (post-whitelist), so the posted
  // comment reports what ran rather than what the config asked for.
  effort?: string
  // Set only when the first attempt timed out and the delayed retry succeeded —
  // signals a transient blip that resolved on its own. The runner surfaces this
  // as a soft banner on the posted review comment.
  retried?: { timeoutMs: number; delayMs: number }
}

interface ClaudeJsonOutput {
  result?: unknown
  usage?: {
    input_tokens?: unknown
    output_tokens?: unknown
  }
  modelUsage?: unknown
}

export async function runClaudeReview(
  repoDir: string,
  baseBranch: string,
  prTitle: string,
  quality: QualityConfig,
  vendor: VendorConfig,
  perReviewBudget: number,
  stepInstructions?: string,
  onLog?: (msg: string) => void,
  timeoutMs?: number,
  noBudgetCap?: boolean,
  // Reports retries without requiring routine subprocess logs.
  // Split from onLog so callers (e.g. runner) can stay silent on routine
  // `running: ...` chatter while still surfacing the retry signal live.
  onRetry?: (msg: string) => void,
  // Linked tracker issue rendered as a prompt block (issues/enrich.ts) — anchors
  // the review to the stated goal. Omitted when enrichment is off / unresolved.
  issueContext?: string,
  skillSession?: SkillActivationSession,
  sharedBudget?: ReviewBudget,
): Promise<ReviewResult> {
  const budget = ReviewBudget.forReviewer(timeoutMs ?? tierTimeoutMs(quality.tier), sharedBudget)
  const selected = selectReviewModel('claude', quality, vendor)
  const model = selected.model
  const effort = selected.effort ? claudeEffort(selected.effort) : undefined
  const focusLine = quality.focus.length > 0
    ? `Focus areas: ${quality.focus.join(', ')}.`
    : ''
  const customLine = quality.custom_prompt ?? ''

  const behaviorInstructions = stepInstructions ?? DEFAULT_REVIEW_INSTRUCTIONS
  const repositoryGuidance = loadRepositoryReviewGuidance(repoDir, baseBranch)

  const prompt = [
    `You are reviewing a pull request titled: "${prTitle}".`,
    `The branch \`${baseBranch}\` is the base. Review only the changes introduced in this PR.`,
    issueContext ?? '',
    focusLine,
    customLine,
    // Ahead of behaviorInstructions: that block ends with "the very last line of
    // your response MUST be VERDICT: …", and activation has to happen before the
    // review starts, so arriving after that terminal instruction buries it.
    // repositoryGuidance stays where it is — reference material to consult while
    // reviewing, not an action to take first.
    skillSession ? renderSkillBrokerInstructions(skillSession) : '',
    behaviorInstructions,
    repositoryGuidance,
    // Blank line between blocks (codex.ts already does this): the skill block
    // ends in a bullet list, which would otherwise run straight into
    // behaviorInstructions' first heading with no separator.
  ].filter(Boolean).join('\n\n')

  // Omit --max-budget-usd when:
  // 1. No ANTHROPIC_API_KEY → subscription mode (claude.ai plan, budget limits don't apply)
  // 2. noBudgetCap → crazy/halfcrazy mode (explicitly uncapped run; NOT set by --no-timeout alone)
  const applyBudgetCap = !!process.env.ANTHROPIC_API_KEY && !noBudgetCap

  const args = [
    '--print',
    '--output-format', 'json',
    '--model', model,
    ...(effort ? ['--effort', effort] : []),
    ...(applyBudgetCap ? ['--max-budget-usd', String(perReviewBudget)] : []),
    '--allowedTools', [
      'Bash(git diff)', 'Bash(git log)',
      ...(skillSession ? [
        'mcp__crosscheck__list_enabled_skills',
        'mcp__crosscheck__activate_skill',
        'mcp__crosscheck__read_skill_file',
      ] : []),
    ].join(','),
  ]

  onLog?.(`  running: claude --print --model ${model}${effort ? ` --effort ${effort}` : ''}`)

  const run = async (): Promise<ReviewResult> => {
    try {
      const { result: { stdout }, retried } = await withTimeoutRetry(
        budget,
        (t) => execa('claude', [...args, ...claudeSkillBrokerArgs(skillSession)], {
          cwd: repoDir,
          timeout: t,
          input: prompt,
          env: { ...process.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_EFFORT_LEVEL: effort },
        }),
        {
          onRetry: (elapsedMs, delayMs) =>
            (onRetry ?? onLog)?.(`  ⏱ claude timed out after ${elapsedMs / 1000}s — retrying in ${delayMs / 1000}s (${budget.describe()})`),
        },
      )
      const raw = stdout.trim()
      try {
        const parsed: ClaudeJsonOutput = JSON.parse(raw)
        const review = typeof parsed.result === 'string' ? parsed.result.trim() : raw
        const inputTokens = typeof parsed.usage?.input_tokens === 'number' ? parsed.usage.input_tokens : undefined
        const outputTokens = typeof parsed.usage?.output_tokens === 'number' ? parsed.usage.output_tokens : undefined
        const tokensUsed = inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined
        // Report the model that actually served the review, not the requested
        // string: `model` may be an alias ("opus") and the CLI resolves or
        // substitutes it. Fall back to the requested value when absent.
        const actualModel = primaryModelFromUsage(parsed.modelUsage)
        if (actualModel && reviewModelExcluded(actualModel)) throw new Error('claude: provider substituted an excluded flagship model; review discarded')
        return { review, tokensUsed, inputTokens, outputTokens, model: actualModel ?? model, effort, retried }
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err
        return { review: raw, model, effort, retried }
      }
    } catch (err: unknown) {
      const execa = err as { stdout?: string; stderr?: string; message?: string; code?: string; exitCode?: number; timedOut?: boolean; retryDelayMs?: number }
      const rawStderr = execa.stderr?.trim() ?? ''
      const summary = execa.timedOut
        ? budget.timeoutSummary()
        : vendorFailureSummary(execa)
      if (!execa.timedOut && await budget.retryTransient('claude', summary, onRetry ?? onLog)) return run()
      const thrown = Object.assign(new Error(`claude: ${summary}`), {
        exitCode: execa.exitCode,
        code: execa.code,
        vendorExecutableMissing: isClaudeExecutableMissing(execa.code),
        timedOut: execa.timedOut,
        stderr: rawStderr,
        effectiveTimeoutMs: budget.timeoutMs,
        retryDelayMs: execa.retryDelayMs,
      })
      throw thrown
    }
  }
  return run()
}

export async function checkClaudeAuth(): Promise<{ ok: boolean; detail: string }> {
  try {
    const { stdout } = await execa('claude', ['--version'], { timeout: 10_000 })
    return { ok: true, detail: stdout.trim() }
  } catch (err: unknown) {
    const error = err as { stderr?: string; message?: string }
    return { ok: false, detail: error.stderr ?? error.message ?? 'not found' }
  }
}
