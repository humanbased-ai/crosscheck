import { describe, expect, it } from 'vitest'
import { completionLine, reviewReceipt } from '../lib/run-outcome.js'
import { isNoticeLine } from '../lib/board.js'

const prUrl = 'https://github.com/acme/widget/pull/7'

describe('workflow completion', () => {
  it('reserves approvals for a verdict and explains when none was produced', () => {
    for (const verdict of ['BLOCK', 'NEEDS WORK', null]) {
      expect(completionLine({ prUrl, verdict })).not.toMatch(/APPROVE|✓/)
    }
    expect(completionLine({ prUrl, verdict: null })).toContain('no new verdict')
    const link = `${prUrl}#issuecomment-123`
    const line = reviewReceipt('abcdef0123456789', link, null, true)
    expect(line).toContain('Recheck posted · abcdef012345 · no valid verdict')
    expect(line).toContain(link)
    expect(isNoticeLine(line)).toBe(true)
  })

  it('labels suggested fixes and local dry runs explicitly', () => {
    expect(completionLine({ prUrl, verdict: null, fixSuggested: true })).toContain('waiting for a new commit')
    expect(completionLine({ prUrl, verdict: 'APPROVE', dryRun: true }))
      .toContain('Dry run complete · local result APPROVE · nothing published')
  })
})
