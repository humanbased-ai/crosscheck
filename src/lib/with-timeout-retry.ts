import { isTransientVendorError } from './smart-switch.js'

// Review/recheck only. A fix has its own retry policy.
export const DEFAULT_RETRY_DELAY_MS = 5000

export function isTimeoutError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { timedOut?: boolean }).timedOut === true
}

export function isTransientReviewError(err: unknown): boolean {
  if (isTimeoutError(err)) return false
  const message = err instanceof Error ? err.message : String(err)
  // A 429 can mean a short rate limit or a hard account limit. The latter
  // needs another account/model or an operator, not a same-vendor retry.
  if (/\b(?:401|402|403)\b|quota|credit|(?:usage|plan|subscription|session|spending|budget)[ _-]?limit|invalid api key|not logged in|unauthori[sz]ed|auth(?:entication)? (?:failure|failed|required|expired)|bad credentials/i.test(message)) return false
  return isTransientVendorError(message) || /\breconnect/i.test(message)
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>(resolve => setTimeout(resolve, ms))

// One monotonic deadline per review step, shared across vendor/model fallbacks.
// A configured zero is unlimited. An exhausted deadline must never turn into
// execa's timeout: 0, which would accidentally disable its timer.
export class ReviewBudget {
  readonly timeoutMs: number | undefined
  private readonly deadline: number
  private readonly retryState: { used: boolean }

  constructor(timeoutMs: number | undefined, parent?: ReviewBudget) {
    this.timeoutMs = timeoutMs || undefined
    this.deadline = Math.min(parent?.deadline ?? Infinity, performance.now() + (this.timeoutMs ?? Infinity))
    this.retryState = parent?.retryState ?? { used: false }
  }

  static forReviewer(timeoutMs: number, shared?: ReviewBudget): ReviewBudget {
    // A fallback vendor can have a shorter configured cap, never a later deadline.
    if (shared && (!timeoutMs || shared.remainingMs() <= timeoutMs)) return shared
    return new ReviewBudget(timeoutMs, shared)
  }

  remainingMs(): number {
    return Math.max(0, Math.floor(this.deadline - performance.now()))
  }

  describe(): string {
    return this.timeoutMs === undefined ? 'no timeout' : `${Math.ceil(this.remainingMs() / 1000)}s remaining`
  }

  canWait(delayMs: number): boolean {
    return this.remainingMs() > delayMs
  }

  timeoutSummary(): string {
    if (this.timeoutMs === undefined) return 'timed out'
    const status = this.remainingMs() === 0 ? ' exhausted' : `, ${this.describe()}`
    return `timed out (${this.timeoutMs / 1000}s total review budget${status})`
  }

  // At most one automatic retry. A timeout followed by a socket error (or
  // vice versa) must not open a second, nested retry loop.
  claimRetry(delayMs: number): boolean {
    if (this.retryState.used || !this.canWait(delayMs)) return false
    this.retryState.used = true
    return true
  }

  async retryTransient(vendor: string, message: string, log?: (msg: string) => void): Promise<boolean> {
    if (!isTransientReviewError(message) || !this.claimRetry(DEFAULT_RETRY_DELAY_MS)) return false
    log?.(`  ${vendor}: transient error — retrying in ${DEFAULT_RETRY_DELAY_MS / 1000}s (${this.describe()})`)
    await defaultSleep(DEFAULT_RETRY_DELAY_MS)
    return this.canWait(0)
  }
}

export interface TimeoutRetryOutcome<T> {
  result: T
  // Actual time spent on the first attempt, not the configured total budget.
  retried?: { timeoutMs: number; delayMs: number }
}

export interface WithTimeoutRetryOptions {
  retryDelayMs?: number
  onRetry?: (elapsedMs: number, delayMs: number) => void
  sleep?: (ms: number) => Promise<void>
}

export async function withTimeoutRetry<T>(
  timeout: ReviewBudget | number | undefined,
  run: (timeoutMs: number | undefined) => Promise<T>,
  opts: WithTimeoutRetryOptions = {},
): Promise<TimeoutRetryOutcome<T>> {
  const budget = timeout instanceof ReviewBudget ? timeout : new ReviewBudget(timeout)
  if (budget.timeoutMs === undefined) return { result: await run(undefined) }

  // Give long, healthy reviews the entire budget. Only an early timeout (for
  // example from the provider) leaves room for a second attempt.
  const available = budget.remainingMs()
  if (!available) {
    throw Object.assign(new Error(budget.timeoutSummary()), { timedOut: true, effectiveTimeoutMs: budget.timeoutMs })
  }
  try {
    return { result: await run(available) }
  } catch (err: unknown) {
    if (!isTimeoutError(err)) throw err
    Object.assign(err as object, { effectiveTimeoutMs: budget.timeoutMs })
    const remaining = budget.remainingMs()
    const delayMs = opts.retryDelayMs ?? Math.min(DEFAULT_RETRY_DELAY_MS, Math.floor(remaining / 4))
    if (remaining < 1000 || !budget.claimRetry(delayMs)) throw err

    const timeoutMs = available - remaining
    opts.onRetry?.(timeoutMs, delayMs)
    await (opts.sleep ?? defaultSleep)(delayMs)
    const retryTimeout = budget.remainingMs()
    if (!retryTimeout) throw err
    try {
      const result = await run(retryTimeout)
      return { result, retried: { timeoutMs, delayMs } }
    } catch (retryErr: unknown) {
      if (isTimeoutError(retryErr)) {
        Object.assign(retryErr as object, { effectiveTimeoutMs: budget.timeoutMs, retryDelayMs: delayMs })
      }
      throw retryErr
    }
  }
}
