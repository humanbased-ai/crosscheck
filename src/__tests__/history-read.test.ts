import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchStepHistory, fetchStepHistoryWithRetry } from '../lib/pr-workflow-state.js'

const target = ['acme', 'quota', 42, 'fixture'] as const
const approval = {
  id: 101,
  body: '<!-- crosscheck: origin=human reviewer=codex type=review verdict=APPROVE sha=abcdef1 next_step=none -->',
  created_at: '2026-08-01T00:00:00Z',
}
const discussion = Array.from({ length: 100 }, (_, id) => ({ ...approval, id, body: 'Thanks!' }))

function page(data: unknown, lastPage?: number): Response {
  return new Response(JSON.stringify(data), {
    headers: lastPage ? { link: `<https://api.github.com/repos/acme/quota/issues/42/comments?per_page=100&page=${lastPage}>; rel="last"` } : {},
  })
}

function unavailable(): Response {
  return new Response('{}', { status: 503 })
}

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network request'))
})
afterEach(() => { vi.restoreAllMocks() })

describe('history used for automatic workflow selection', () => {
  it('retries an HTTP error before it can trigger a fresh review', async () => {
    const request = vi.mocked(fetch)
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(page([approval]))
      .mockResolvedValueOnce(page([]))
    expect(await fetchStepHistoryWithRetry(...target, 0)).toMatchObject([{ verdict: 'APPROVE' }])
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('refuses to route if the retry also fails', async () => {
    const request = vi.mocked(fetch).mockImplementation(async () => unavailable())
    await expect(fetchStepHistoryWithRetry(...target, 0)).rejects.toThrow(/comments/)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it.each([undefined, 2])('rejects an unreadable second page with lastPage=%s', async lastPage => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(page(discussion, lastPage))
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(unavailable())
    await expect(fetchStepHistory(...target)).rejects.toThrow(/page 2/)
  })

  it('stops on missing commit history instead of losing a possible fix trailer', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(page([])).mockResolvedValueOnce(unavailable())
    await expect(fetchStepHistory(...target)).rejects.toThrow(/commits/)
  })

  it('includes a same-second fix after the anchor on the last page', async () => {
    const fix = { ...approval, id: 102, body: '<!-- crosscheck: fix_applied -->' }
    const request = vi.mocked(fetch)
      .mockResolvedValueOnce(page(discussion, 2))
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([approval, fix]))
    expect(await fetchStepHistory(...target)).toMatchObject([{ type: 'review' }, { type: 'fix' }])
    expect(request).toHaveBeenCalledTimes(3)
  })
})
