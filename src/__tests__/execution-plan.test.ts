import { describe, expect, it } from 'vitest'
import { ConfigSchema } from '../config/schema.js'
import { buildExecutionPlan, formatExecutionPlan } from '../lib/execution-plan.js'
import { DEFAULT_WORKFLOW } from '../lib/workflow.js'

const review = { name: 'inspect', type: 'review' } as const
const fix = { name: 'repair', type: 'fix' } as const
const resolve = { name: 'resolve', type: 'conflict-resolve' } as const
const base = {
  owner: 'acme', repo: 'web', prNumber: 7, sha: 'abcdef0123456789',
  config: ConfigSchema.parse({}), configPath: null, steps: [review],
}

describe('execution plan', () => {
  it('identifies a review and its actual config source without exposing credentials or prompts', () => {
    const config = ConfigSchema.parse({ github: { app: { app_id: 42, private_key_path: 'hidden-key' } } })
    const plan = buildExecutionPlan({
      ...base, config, configPath: 'custom config.yml', explicitConfig: true, reviewerLogin: 'operator',
      steps: [{ ...review, name: 'inspect\r\nnext\u2028line' }, fix],
    })
    expect(plan).toMatchObject({
      repo: 'acme/web', pr: 7, sha: base.sha, config_source: 'explicit',
      config_path: 'custom config.yml', reviewer_identity: 'GitHub App #42',
    })
    const line = formatExecutionPlan(plan)
    expect(line).toMatch(/acme\/web#7.*abcdef01.*custom config\.yml.*GitHub App #42.*inspect.*repair/)
    expect(line).not.toMatch(/[\r\n\u2028]/)
    expect(JSON.stringify(plan)).not.toContain('hidden-key')
    expect(JSON.stringify(buildExecutionPlan({ ...base, steps: DEFAULT_WORKFLOW }))).not.toContain('## Constraints')
  })

  it('distinguishes automatic config discovery, built-in defaults and App actor credentials', () => {
    expect(buildExecutionPlan(base)).toMatchObject({
      config_source: 'defaults', config_path: null, reviewer_identity: 'user token',
      steps: ['inspect'], comment: 'planned', push: 'no', new_pr: 'no',
    })
    expect(buildExecutionPlan({ ...base, configPath: '/repo/.crosscheck.yml', actorIsApp: true }))
      .toMatchObject({ config_source: 'discovered', config_path: '/repo/.crosscheck.yml', reviewer_identity: 'GitHub App token' })
    expect(buildExecutionPlan({ ...base, reviewerLogin: 'operator' }).reviewer_identity).toBe('@operator')
    expect(buildExecutionPlan({ ...base, reviewerLogin: null }).reviewer_identity).toBe('user token')
  })

  it('shows no writes for dry runs, and only review comments on a fork', () => {
    const input = { ...base, steps: [resolve, ...DEFAULT_WORKFLOW], allowFixLoop: true }
    expect(buildExecutionPlan({ ...input, dryRun: true }))
      .toMatchObject({ dry_run: true, comment: 'no', push: 'no', new_pr: 'no', fix_loop: false })
    expect(buildExecutionPlan({ ...input, isFork: true }))
      .toMatchObject({ fork: true, comment: 'planned', push: 'no', new_pr: 'no', fix_loop: false })
  })

  it('allows a fix in a later round and labels conditional comments as possible', () => {
    const steps = [{ ...review, when: 'fix.applied_count > 0' }]
    expect(buildExecutionPlan({ ...base, steps, allowFixLoop: true }))
      .toMatchObject({ fix_loop: true, comment: 'possible', push: 'possible', new_pr: 'fallback' })
  })

  it.each([
    ['comment', 'no', 'no'],
    ['commit', 'possible', 'no'],
    ['pull_request', 'possible', 'fallback'],
  ])('reflects %s fix delivery separately from conflict resolution', (mode, push, newPR) => {
    const config = ConfigSchema.parse({ post_review: { auto_fix: { delivery: { mode } } } })
    expect(buildExecutionPlan({ ...base, config, steps: [fix] }))
      .toMatchObject({ comment: 'possible', push, new_pr: newPR })
    expect(buildExecutionPlan({ ...base, config, steps: [resolve] }))
      .toMatchObject({ comment: 'possible', push: 'possible', new_pr: 'no' })
  })

  it.each([{ enabled: false }, { trigger: 'never' }])('honours auto-fix opt-outs in later rounds', autoFix => {
    const config = ConfigSchema.parse({ post_review: { auto_fix: autoFix } })
    expect(buildExecutionPlan({ ...base, config, steps: DEFAULT_WORKFLOW, allowFixLoop: true }))
      .toMatchObject({ comment: 'planned', push: 'no', new_pr: 'no', fix_loop: false })
  })
})
