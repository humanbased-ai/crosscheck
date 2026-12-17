import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { withTimeoutRetry, isTimeoutError, isTransientReviewError, ReviewBudget } from '../lib/with-timeout-retry.js'

function timeoutError(): Error & { timedOut: true } {
  return Object.assign(new Error('Command timed out'), { timedOut: true as const })
}

describe('isTimeoutError', () => {
  it('is true only when timedOut === true', () => {
    expect(isTimeoutError(timeoutError())).toBe(true)
    expect(isTimeoutError(Object.assign(new Error('x'), { timedOut: false }))).toBe(false)
    expect(isTimeoutError(new Error('plain'))).toBe(false)
    expect(isTimeoutError(null)).toBe(false)
    expect(isTimeoutError('timed out')).toBe(false)
  })
})

describe('isTransientReviewError', () => {
  it.each(['API error 429', 'HTTP 503', 'socket closed', 'ECONNRESET', 'failed to reconnect'])('accepts a temporary failure: %s', message => {
    expect(isTransientReviewError(new Error(message))).toBe(true)
  })

  it.each(['429: quota exhausted', '429: usage limit reached', '429: out of credits', '401: invalid API key, socket closed', 'session limit', 'bad input'])(
    'avoids retrying a permanent failure: %s', message => {
      expect(isTransientReviewError(new Error(message))).toBe(false)
    },
  )

  it('does not turn an annotated timeout into a transient failure based on incidental output', () => {
    expect(isTransientReviewError(Object.assign(new Error('socket closed'), { timedOut: true }))).toBe(false)
  })
})

describe('withTimeoutRetry', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it.each([undefined, 0])('runs uncapped once for %s, even on timeout', async timeout => {
    const run = vi.fn().mockRejectedValue(timeoutError())
    await expect(withTimeoutRetry(timeout, run)).rejects.toMatchObject({ timedOut: true })
    expect(run.mock.calls).toEqual([[undefined]])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('allows the first request to use the entire budget', async () => {
    const run = vi.fn(async () => {
      vi.advanceTimersByTime(500_000)
      return 'ok'
    })
    const out = await withTimeoutRetry(600_000, run)
    expect(out.result).toBe('ok')
    expect(out.retried).toBeUndefined()
    expect(run.mock.calls).toEqual([[600_000]])
  })

  it('does not wait or restart after a real full-length timeout', async () => {
    const budget = new ReviewBudget(600_000)
    const run = vi.fn(async () => {
      vi.advanceTimersByTime(600_000)
      throw timeoutError()
    })
    const onRetry = vi.fn()
    await expect(withTimeoutRetry(budget, run, { onRetry })).rejects.toMatchObject({
      timedOut: true, effectiveTimeoutMs: 600_000,
    })
    expect(run.mock.calls).toEqual([[600_000]])
    expect(onRetry).not.toHaveBeenCalled()
    expect(budget.remainingMs()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('charges an early timeout and the retry delay against the original deadline', async () => {
    const budget = new ReviewBudget(600_000)
    const run = vi.fn().mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 40_000))
      throw timeoutError()
    }).mockResolvedValueOnce('ok')
    const onRetry = vi.fn()
    const outcome = withTimeoutRetry(budget, run, { onRetry })
    await vi.advanceTimersByTimeAsync(40_000)
    expect(onRetry.mock.calls).toEqual([[40_000, 5000]])
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(run).toHaveBeenNthCalledWith(2, 555_000)
    expect(await outcome).toEqual({ result: 'ok', retried: { timeoutMs: 40_000, delayMs: 5000 } })
    expect(budget.describe()).toBe('555s remaining')
  })

  it('shortens the wait on a short budget and never retries a timeout twice', async () => {
    const run = vi.fn().mockRejectedValue(timeoutError())
    const assertion = expect(withTimeoutRetry(4000, run)).rejects.toMatchObject({
      timedOut: true, effectiveTimeoutMs: 4000, retryDelayMs: 1000,
    })
    await vi.advanceTimersByTimeAsync(1000)
    await assertion
    expect(run.mock.calls).toEqual([[4000], [3000]])
  })

  it('recomputes the remaining time after a delayed wakeup without passing 0 to execa', async () => {
    const run = vi.fn().mockRejectedValue(timeoutError())
    const sleep = async (): Promise<void> => { vi.advanceTimersByTime(10_000) }
    await expect(withTimeoutRetry(10_000, run, { sleep })).rejects.toMatchObject({
      timedOut: true, effectiveTimeoutMs: 10_000,
    })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('never retries a generic failure', async () => {
    const run = vi.fn().mockRejectedValue(new Error('boom'))
    await expect(withTimeoutRetry(1000, run)).rejects.toThrow('boom')
    expect(run.mock.calls).toEqual([[1000]])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('carries a deadline through a vendor switch and refuses to launch when expired', async () => {
    const budget = new ReviewBudget(30_000)
    vi.advanceTimersByTime(25_000)
    expect(budget.canWait(5000)).toBe(false)
    const run = vi.fn().mockResolvedValue('ok')
    await withTimeoutRetry(budget, run)
    expect(run.mock.calls).toEqual([[5000]])
    vi.advanceTimersByTime(5000)
    await expect(withTimeoutRetry(budget, run)).rejects.toMatchObject({ timedOut: true, effectiveTimeoutMs: 30_000 })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('honors a shorter fallback cap without granting a fresh retry', async () => {
    const step = new ReviewBudget(60_000)
    const retry = step.retryTransient('codex', 'socket closed')
    await vi.advanceTimersByTimeAsync(5000)
    expect(await retry).toBe(true)
    const fallback = ReviewBudget.forReviewer(25_000, step)
    vi.advanceTimersByTime(5000)
    const run = vi.fn().mockRejectedValue(timeoutError())
    await expect(withTimeoutRetry(fallback, run)).rejects.toMatchObject({ timedOut: true })
    expect(run.mock.calls).toEqual([[20_000]])
    expect(step.remainingMs()).toBe(50_000)
    expect(vi.getTimerCount()).toBe(0)
  })
})
