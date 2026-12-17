import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfigSchema } from '../config/schema.js'
import { runWorkflow, type WorkflowContext } from '../lib/runner.js'
import { postReviewComment } from '../github/client.js'
import { runCodexFixStep } from '../reviewers/fix.js'
import { runCodexReview } from '../reviewers/codex.js'

const createComment = vi.hoisted(() => vi.fn())
vi.mock('../github/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../github/client.js')>(),
  getLastCrossCheckCommentId: vi.fn(),
  postReviewComment: vi.fn().mockResolvedValue(100),
  createGithubClient: () => ({
    rest: {
      issues: { createComment },
      repos: { getBranch: vi.fn().mockRejectedValue({ status: 404 }) },
    },
  }),
}))
vi.mock('../lib/human-feedback.js', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/human-feedback.js')>(),
  fetchCommentsAfter: vi.fn().mockResolvedValue([]),
}))
vi.mock('../github/reviewed-sha.js', async importOriginal => ({
  ...await importOriginal<typeof import('../github/reviewed-sha.js')>(),
  verifyReviewedSha: vi.fn().mockResolvedValue({ status: 'head' }),
}))
vi.mock('../reviewers/fix.js', () => ({ runCodexFixStep: vi.fn() }))
vi.mock('../reviewers/codex.js', async importOriginal => ({
  ...await importOriginal<typeof import('../reviewers/codex.js')>(),
  runCodexReview: vi.fn(),
}))

describe('suggested fixes', () => {
  let tmpDir: string
  const git = (...args: string[]) => execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8' }).trim()
  beforeEach(() => {
    vi.clearAllMocks()
    createComment.mockResolvedValue({ data: { id: 101 } })
    tmpDir = mkdtempSync(join(tmpdir(), 'ck-suggest-'))
    git('init', '-b', 'feature')
    git('config', 'user.name', 'Reviewer')
    git('config', 'user.email', 'reviewer@example.org')
    git('commit', '--allow-empty', '-m', 'base')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  })
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }))

  function context(mode: 'comment' | 'pull_request' | 'commit'): WorkflowContext {
    const repo = { full_name: 'acme/widget' }
    return {
      owner: 'acme', repoName: 'widget', prNumber: 7,
      pr: {
        title: 'Add helper', body: '', user: { login: 'author' },
        head: { ref: 'feature', sha: git('rev-parse', 'HEAD'), repo },
        base: { ref: 'main', repo }, html_url: 'https://github.com/acme/widget/pull/7',
      },
      config: ConfigSchema.parse({
        quality: { mode: 'fixed', review_memory: false }, skills: { enabled: [] },
        post_review: { auto_fix: { delivery: { mode } } },
      }),
      origin: 'codex', tmpDir, token: 'unused', reviewStart: Date.now(),
      log: vi.fn(), onPhaseChange: vi.fn(), crosscheckShas: new Set(),
      initialReviewComment: { body: '[P1] Add missing helper.ts\n\nVERDICT: BLOCK' },
      steps: [
        { name: 'fix', type: 'fix', reviewer: 'codex', max_rounds: 1 },
        // An unconditional recheck would approve the unpushed file.
        { name: 'recheck', type: 'recheck', reviewer: 'codex', max_rounds: 1 },
      ],
    }
  }

  // No origin remote. A pull_request delivery must fall back to a comment
  // when the initial push fails and the base branch is gone.
  it.each(['comment', 'pull_request'] as const)('keeps %s suggestions separate from applied fixes', async mode => {
    const ctx = context(mode)
    vi.mocked(runCodexFixStep).mockImplementationOnce(async () => {
      writeFileSync(join(tmpDir, 'helper.ts'), 'export const helper = true\n')
      return { appliedCount: 1, effort: 'medium', changedFiles: ['helper.ts'] }
    })
    const result = await runWorkflow(ctx)
    expect(createComment).toHaveBeenCalledTimes(1)
    expect(createComment).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringMatching(/new file mode[\s\S]*b\/helper\.ts[\s\S]*\+export const helper = true/),
    }))
    expect(result.fixSuggested).toBe(true)
    expect(ctx.log).toHaveBeenCalledWith(expect.stringMatching(/Suggested patch.*branch unchanged.*pull\/7#issuecomment-101/))
    expect(ctx.log).not.toHaveBeenCalledWith(expect.stringMatching(/Pushed fix/))
    expect(result.fixAppliedCount).toBeUndefined()
    expect(result.verdict).toBeNull()
    expect(runCodexReview).not.toHaveBeenCalled()
    expect(ctx.crosscheckShas.size).toBe(0)
    expect(git('rev-parse', 'HEAD')).toBe(ctx.pr.head.sha)
  })

  it('preserves the original BLOCK when only the disposable clone contains the fix', async () => {
    const ctx = context('comment')
    ctx.steps?.unshift({ name: 'review', type: 'review', reviewer: 'codex', max_rounds: 1 })
    vi.mocked(runCodexReview).mockResolvedValueOnce({
      review: '[P1] Missing helper.ts\n\nVERDICT: BLOCK', model: 'default',
    })
    vi.mocked(runCodexFixStep).mockImplementationOnce(async () => {
      writeFileSync(join(tmpDir, 'helper.ts'), 'export const helper = true\n')
      git('add', 'helper.ts')
      return { appliedCount: 1, effort: 'medium', changedFiles: ['helper.ts'] }
    })
    const result = await runWorkflow(ctx)
    expect(result.verdict).toBe('BLOCK')
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining(`Review posted · ${ctx.pr.head.sha.slice(0, 12)} · BLOCK · ${ctx.pr.html_url}#issuecomment-100`))
    expect(result.fixSuggested).toBe(true)
    expect(postReviewComment).toHaveBeenCalledTimes(1)
    expect(runCodexReview).toHaveBeenCalledTimes(1)
    expect(createComment).toHaveBeenCalledTimes(1)
    expect(git('rev-parse', 'HEAD')).toBe(ctx.pr.head.sha)
  })

  it('keeps a dry-run approval local and identifies the commit', async () => {
    const ctx = context('comment')
    ctx.dryRun = true
    ctx.steps = [{ name: 'review', type: 'review', reviewer: 'codex', max_rounds: 1 }]
    vi.mocked(runCodexReview).mockResolvedValueOnce({ review: 'Looks good.\nVERDICT: APPROVE', model: 'default' })
    await runWorkflow(ctx)
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining(`Dry run · ${ctx.pr.head.sha.slice(0, 12)} · APPROVE · local only`))
    expect(postReviewComment).not.toHaveBeenCalled()
    expect(createComment).not.toHaveBeenCalled()
  })

  it('links the pushed commit and the published card separately', async () => {
    const ctx = context('commit')
    ctx.steps = ctx.steps?.slice(0, 1)
    const remote = join(tmpDir, '.git', 'fixture.git')
    git('init', '--bare', remote)
    git('remote', 'add', 'origin', remote)
    vi.mocked(runCodexFixStep).mockImplementationOnce(async () => {
      writeFileSync(join(tmpDir, 'helper.ts'), 'export const helper = true\n')
      return { appliedCount: 1, effort: 'medium', changedFiles: ['helper.ts'] }
    })
    const result = await runWorkflow(ctx)
    const sha = git('--git-dir', remote, 'rev-parse', 'feature')
    expect(result.fixAppliedCount).toBe(1)
    expect(ctx.log).toHaveBeenCalledWith(`Pushed fix · https://github.com/acme/widget/commit/${sha}`)
    expect(ctx.log).toHaveBeenCalledWith(`Commit comment · ${ctx.pr.html_url}#issuecomment-101`)
  })

  it.each(['error', 'noop'])('refuses to review partial edits after a fixer %s', async outcome => {
    vi.mocked(runCodexFixStep).mockImplementationOnce(async () => {
      writeFileSync(join(tmpDir, 'partial.ts'), 'partial edit')
      if (outcome === 'error') throw new Error('fixer stopped')
      return { appliedCount: 0, effort: 'medium', changedFiles: [] }
    })
    await expect(runWorkflow(context('comment'))).rejects.toThrow(/uncommitted changes/i)
    expect(runCodexReview).not.toHaveBeenCalled()
    expect(postReviewComment).not.toHaveBeenCalled()
  })

  it('fails without reporting success if the fixer leaves an empty patch', async () => {
    vi.mocked(runCodexFixStep).mockResolvedValueOnce({ appliedCount: 1, effort: 'medium', changedFiles: ['absent.ts'] })
    await expect(runWorkflow(context('comment'))).rejects.toThrow(/empty patch/i)
    expect(createComment).not.toHaveBeenCalled()
    expect(runCodexReview).not.toHaveBeenCalled()
  })
})
