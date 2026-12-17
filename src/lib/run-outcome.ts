/** The process exit status describes execution. Only a published verdict
 * describes the reviewed commit. Keep the two separate in terminal output. */
export function completionLine(input: {
  prUrl: string
  verdict: string | null
  dryRun?: boolean
  fixSuggested?: boolean
}): string {
  if (input.dryRun) {
    return `Dry run complete · local result ${input.verdict ?? 'unavailable'} · nothing published · ${input.prUrl}`
  }
  if (input.fixSuggested) return `Suggestion delivered · waiting for a new commit before recheck · ${input.prUrl}`
  if (!input.verdict) return `Workflow complete · no new verdict · ${input.prUrl}`
  return `Workflow complete · ${input.prUrl}`
}

export function reviewReceipt(
  sha: string, url: string, verdict: string | null, recheck = false,
): string {
  return `${recheck ? 'Recheck' : 'Review'} posted · ${sha.slice(0, 12)} · ${verdict ?? 'no valid verdict in reviewer output'} · ${url}`
}
