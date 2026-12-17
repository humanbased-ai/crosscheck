import type { Config } from '../config/schema.js'
import type { WorkflowStep } from './workflow.js'

interface PlanInput {
  owner: string
  repo: string
  prNumber: number
  sha: string
  config: Pick<Config, 'github' | 'post_review'>
  /** The path selected when loading this config, or null for built-in defaults. */
  configPath: string | null
  explicitConfig?: boolean
  actorIsApp?: boolean
  reviewerLogin?: string | null
  steps: readonly Pick<WorkflowStep, 'name' | 'type' | 'when'>[]
  dryRun?: boolean
  isFork?: boolean
  /** The caller can schedule a fix even when the first round has none. */
  allowFixLoop?: boolean
}

interface ExecutionPlan {
  repo: string
  pr: number
  sha: string
  config_source: 'explicit' | 'discovered' | 'defaults'
  config_path: string | null
  reviewer_identity: string
  steps: string[]
  dry_run: boolean
  fork: boolean
  fix_loop: boolean
  comment: 'planned' | 'possible' | 'no'
  push: 'possible' | 'no'
  new_pr: 'fallback' | 'no'
}

function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
}

/** Describe the selected workflow's possible writes before any verdict is known.
 * Build a fresh record so neither credentials nor step instructions reach the log. */
export function buildExecutionPlan(input: PlanInput): ExecutionPlan {
  const { config, configPath, steps, dryRun = false, isFork = false } = input
  const appId = config.github.app.app_id
  const userIdentity = input.reviewerLogin ? `@${oneLine(input.reviewerLogin)}` : 'user token'
  const autoFix = config.post_review.auto_fix
  const mode = autoFix.delivery.mode
  const canModify = !dryRun && !isFork
  const fixEnabled = canModify && autoFix.enabled !== false && autoFix.trigger !== 'never'
  const loop = fixEnabled && !!input.allowFixLoop
  const fix = loop || (fixEnabled && steps.some(s => s.type === 'fix'))
  // Conflict resolution pushes directly even when fixes are comment-only.
  const resolve = canModify && steps.some(s => s.type === 'conflict-resolve')
  const reviews = steps.filter(s => s.type === 'review' || s.type === 'recheck')
  const canComment = !dryRun && (reviews.length > 0 || fix || resolve)

  return {
    repo: oneLine(`${input.owner}/${input.repo}`),
    pr: input.prNumber,
    sha: oneLine(input.sha),
    config_source: configPath === null ? 'defaults' : input.explicitConfig ? 'explicit' : 'discovered',
    config_path: configPath === null ? null : oneLine(configPath),
    reviewer_identity: appId !== null ? `GitHub App #${appId}` : input.actorIsApp ? 'GitHub App token' : userIdentity,
    steps: steps.map(s => oneLine(s.name)),
    dry_run: dryRun,
    fork: isFork,
    fix_loop: loop,
    comment: !canComment ? 'no' : reviews.some(s => !s.when) ? 'planned' : 'possible',
    push: resolve || (fix && mode !== 'comment') ? 'possible' : 'no',
    new_pr: fix && mode === 'pull_request' ? 'fallback' : 'no',
  }
}

export function formatExecutionPlan(plan: ExecutionPlan): string {
  const config = plan.config_path === null ? 'built-in defaults' : `${plan.config_path} (${plan.config_source})`
  const steps = plan.steps.join(' → ') || 'none'
  return [
    `Plan ${plan.repo}#${plan.pr}@${plan.sha.slice(0, 12)}${plan.dry_run ? ' (dry-run)' : ''}${plan.fork ? ' (fork)' : ''}`,
    `config ${config}`,
    `reviewer ${plan.reviewer_identity}`,
    `steps ${steps}${plan.fix_loop ? ' (+ possible fix loop)' : ''}`,
    `comment=${plan.comment} push=${plan.push} new PR=${plan.new_pr === 'fallback' ? 'only if push fails' : 'no'}`,
  ].join(' · ')
}
