import { describe, expect, it } from 'vitest'
import { parsePRSpec } from '../lib/pr-spec.js'

const sig = (refs: ReturnType<typeof parsePRSpec>) => refs.map(r => `${r.owner}/${r.repo}#${r.number}`)

describe('parsePRSpec', () => {
  it('parses a single full URL', () => {
    const refs = parsePRSpec('https://github.com/acme/web/pull/245')
    expect(sig(refs)).toEqual(['acme/web#245'])
    expect(refs[0].url).toBe('https://github.com/acme/web/pull/245')
  })

  it('expands a URL followed by bare numbers under the same repo', () => {
    const refs = parsePRSpec('https://github.com/Motivation-Labs/monorepo/pull/245,255')
    expect(sig(refs)).toEqual(['Motivation-Labs/monorepo#245', 'Motivation-Labs/monorepo#255'])
  })

  it('expands an inclusive range in the URL tail', () => {
    const refs = parsePRSpec('https://github.com/Motivation-Labs/monorepo/pull/245-248')
    expect(sig(refs)).toEqual([
      'Motivation-Labs/monorepo#245',
      'Motivation-Labs/monorepo#246',
      'Motivation-Labs/monorepo#247',
      'Motivation-Labs/monorepo#248',
    ])
  })

  it('parses multiple full URLs across different repos', () => {
    const refs = parsePRSpec('https://github.com/Motivation-Labs/monorepo/pull/245,https://github.com/Humanbased-ai/monorepo/pull/210')
    expect(sig(refs)).toEqual(['Motivation-Labs/monorepo#245', 'Humanbased-ai/monorepo#210'])
  })

  it('mixes URL, ranges, bare numbers, and a second repo', () => {
    const refs = parsePRSpec('https://github.com/acme/web/pull/245-247,250,https://github.com/other/api/pull/3-4')
    expect(sig(refs)).toEqual([
      'acme/web#245', 'acme/web#246', 'acme/web#247', 'acme/web#250',
      'other/api#3', 'other/api#4',
    ])
  })

  it('inherits the repo from the most recent URL token', () => {
    const refs = parsePRSpec('https://github.com/a/x/pull/1,https://github.com/b/y/pull/2,3')
    expect(sig(refs)).toEqual(['a/x#1', 'b/y#2', 'b/y#3'])
  })

  it('tolerates whitespace around tokens', () => {
    const refs = parsePRSpec(' https://github.com/acme/web/pull/245 , 255 ')
    expect(sig(refs)).toEqual(['acme/web#245', 'acme/web#255'])
  })

  it('accepts a scheme-less URL', () => {
    const refs = parsePRSpec('github.com/acme/web/pull/9')
    expect(sig(refs)).toEqual(['acme/web#9'])
    expect(refs[0].url).toBe('https://github.com/acme/web/pull/9')
  })

  it('ignores trailing URL path segments like /files', () => {
    const refs = parsePRSpec('https://github.com/acme/web/pull/12/files')
    expect(sig(refs)).toEqual(['acme/web#12'])
  })

  it('deduplicates the same PR appearing twice', () => {
    const refs = parsePRSpec('https://github.com/acme/web/pull/5,5,5')
    expect(sig(refs)).toEqual(['acme/web#5'])
  })

  it('deduplicates mixed-case ranges, preserving the first spelling of each PR', () => {
    const refs = parsePRSpec('github.com/Acme/Web/pull/5-6,github.com/acme/web/pull/6,7', { maxPRs: 3 })
    expect(sig(refs)).toEqual(['Acme/Web#5', 'Acme/Web#6', 'acme/web#7'])
  })

  it('deduplicates overlapping ranges and bare numbers', () => {
    const refs = parsePRSpec('https://github.com/acme/web/pull/5-7,6')
    expect(sig(refs)).toEqual(['acme/web#5', 'acme/web#6', 'acme/web#7'])
  })

  it('throws when a bare number appears before any URL', () => {
    expect(() => parsePRSpec('245,255')).toThrow(/no repository is known/i)
  })

  it.each(['0', '0-1', '9007199254740993', '9007199254740992-9007199254740993', '7#issuecomment-9007199254740993'])(
    'rejects invalid IDs before expanding or rounding %s', tail => {
      expect(() => parsePRSpec('https://github.com/acme/web/pull/' + tail)).toThrow(/positive safe integer/i)
    },
  )

  it('throws on a descending range', () => {
    expect(() => parsePRSpec('https://github.com/acme/web/pull/10-5')).toThrow(/before start/i)
  })

  it('throws on a non-PR token', () => {
    expect(() => parsePRSpec('https://github.com/acme/web/issues/5')).toThrow(/Invalid PR reference/i)
  })

  it('throws on an empty spec', () => {
    expect(() => parsePRSpec('   ')).toThrow(/No PR reference/i)
  })

  it('throws when a single range exceeds the cap', () => {
    expect(() => parsePRSpec('https://github.com/acme/web/pull/1-500', { maxPRs: 100 })).toThrow(/>100/)
  })

  it('throws when the cumulative count exceeds the cap', () => {
    expect(() => parsePRSpec('https://github.com/acme/web/pull/1-60,200-260', { maxPRs: 100 })).toThrow(/Too many PRs/i)
  })

  it('respects a custom maxPRs that allows the spec', () => {
    const refs = parsePRSpec('https://github.com/acme/web/pull/1-5', { maxPRs: 5 })
    expect(refs).toHaveLength(5)
  })
})

describe('#issuecomment anchors', () => {
  it('carries the comment id from a PR URL fragment', () => {
    // Previously dropped on the floor: `ck fix <url>#issuecomment-N` acted on
    // whatever the latest review was, not the comment the user pasted.
    const refs = parsePRSpec('https://github.com/humanbased-ai/monorepo/pull/3649#issuecomment-5557885314')
    expect(refs).toHaveLength(1)
    expect(refs[0].commentId).toBe(5557885314)
    expect(refs[0].number).toBe(3649)
  })

  it('leaves commentId unset when there is no anchor', () => {
    expect(parsePRSpec('https://github.com/o/r/pull/7')[0].commentId).toBeUndefined()
  })

  it('keeps the canonical URL free of the fragment', () => {
    const refs = parsePRSpec('https://github.com/o/r/pull/7#issuecomment-42')
    expect(refs[0].url).toBe('https://github.com/o/r/pull/7')
  })

  it('drops the anchor on a range — one comment cannot belong to several PRs', () => {
    const refs = parsePRSpec('https://github.com/o/r/pull/7-9#issuecomment-42')
    expect(refs).toHaveLength(3)
    expect(refs.every(r => r.commentId === undefined)).toBe(true)
  })

  it('applies the anchor only to the token that carried it', () => {
    const refs = parsePRSpec('https://github.com/o/r/pull/7#issuecomment-42,8')
    expect(refs[0].commentId).toBe(42)
    expect(refs[1].commentId).toBeUndefined()
  })
})

describe('anchor casing', () => {
  it('parses an anchor from a URL typed with non-canonical repo casing', () => {
    // The ownership check in run.ts compares the anchor's issue_url against one
    // built from these fields, so a case difference must not survive to there as a
    // mismatch — see the case-insensitive compare at the call site.
    const refs = parsePRSpec('https://github.com/HumanBased-AI/Monorepo/pull/3649#issuecomment-42')
    expect(refs[0].commentId).toBe(42)
    expect(refs[0].owner).toBe('HumanBased-AI')
  })
})
