import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadChapter } from './readerSource'
import { blockKey } from './pages/ReaderMarathon'

const here = join(fileURLToPath(new URL('.', import.meta.url)))
const root = join(here, '..')

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** Fresh, unique key per test so the module-level early-fetch cache cannot leak. */
let caseNo = 0
function freshKey(): string {
  caseNo += 1
  return `komiku:${900000 + caseNo}:${caseNo}`
}

describe('silent fastest-source routing', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal('window', {})
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('suppresses the toast and fallback banner when routed_by_speed is true', () => {
    const reader = readFileSync(join(root, 'src/pages/Reader.tsx'), 'utf8')

    // Toast path: only a genuine failed-source fallback may announce a switch.
    expect(reader).toMatch(
      /if \(d\.switched_from && !d\.routed_by_speed\) pushToast\('Sumber bacaan diganti otomatis'\)/,
    )
    // Banner path: same guard gates the note supplied by the server.
    expect(reader).toMatch(
      /\{data\.switched_from && data\.note && !data\.routed_by_speed \? \(/,
    )
    // The guard must live on both call sites, not just one of them.
    expect(reader.match(/!d\.routed_by_speed/g)?.length).toBeGreaterThanOrEqual(1)
    expect(reader.match(/!data\.routed_by_speed/g)?.length).toBeGreaterThanOrEqual(1)
  })

  it('loadChapter omits ?source= in Auto and sends ?source=<id> for a manual lock', async () => {
    const key = freshKey()
    const calls: string[] = []
    const mockFetch = vi.fn((input: string | URL | Request) => {
      calls.push(String(input))
      return Promise.resolve(
        jsonResponse({
          title: `Chapter ${key}`,
          number: key.split(':')[2],
          source: 'komiku',
          images: ['https://img.example/1.webp'],
          prev: null,
          next: null,
          direct_cdn_enabled: true,
        }),
      )
    })
    vi.stubGlobal('fetch', mockFetch)

    // Auto: no override at all -> no source parameter on the wire.
    await loadChapter(key)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('/api/unified/chapter/')
    expect(calls[0]).not.toContain('source=')

    // Manual lock: the chosen source is passed explicitly.
    calls.length = 0
    await loadChapter(key, undefined, { source: ' kiryuu ' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('?source=kiryuu')
    expect(calls[0]).not.toContain('refresh=1')
  })

  it('marathon blockKey / dedup by normalized chapter number prevents cross-source duplicates', () => {
    const src = readFileSync(join(root, 'src/pages/ReaderMarathon.tsx'), 'utf8')

    // Different source IDs for the same number -> same dedup identity.
    expect(blockKey('komiku:688:85', '85')).toBe(blockKey('shinigami:xyz:85', '85'))
    // Different chapters stay distinct, and missing numbers must not collide
    // with a real chapter number.
    expect(blockKey('komiku:688:85', '85')).not.toBe(blockKey('komiku:688:86', '86'))
    expect(blockKey('komiku:688:85', '')).not.toBe(blockKey('komiku:688:85', '85'))

    // The pushBlock reducer actually uses that normalized number, not only id.
    expect(src).toMatch(/chapterNumber: string/)
    expect(src).toMatch(/x\.chapterNumber !== '' && blockKey\(x\.chapterId, x\.chapterNumber\) === key/)
    expect(src).toMatch(/number: chapterNumberOf\(d\.chapter\)/)
    expect(src).toMatch(/blockKey\(x\.chapterId, x\.chapterNumber\) === key/)
  })

  it('parses ?source= in the early bootstrap, Reader, and ReaderMarathon', () => {
    const boot = readFileSync(join(root, 'index.html'), 'utf8')
    const reader = readFileSync(join(root, 'src/pages/Reader.tsx'), 'utf8')
    const marathon = readFileSync(join(root, 'src/pages/ReaderMarathon.tsx'), 'utf8')

    // index.html: URL lock wins, auto/semua normalize to no lock, ?source=
    // is appended only for a manual lock, and early-fetch records its source.
    expect(boot).toMatch(/new URLSearchParams\(location\.search\)\.get\('source'\)/)
    expect(boot).toMatch(/if \(urlSource\) url \+= '\?source=' \+ encodeURIComponent\(urlSource\)/)
    expect(boot).toMatch(/source: urlSource \|\| null/)

    // Both readers parse the URL lock and send it with chapter loads.
    for (const src of [reader, marathon]) {
      expect(src).toMatch(/normalizeSourceOverride\(searchParams\.get\('source'\)\)/)
      expect(src).toMatch(/urlLockedSource \?\?/)
      expect(src).toMatch(/source: lockedSource/)
      // In-reader source pickers keep the URL lock in sync (Auto deletes it).
      expect(src).toMatch(/nextParams\.delete\('source'\)/)
      expect(src).toMatch(/nextParams\.set\('source',/)
    }
  })

  it('saves manual override for every source handle and propagates ?source= only when manual', () => {
    const series = readFileSync(join(root, 'src/pages/SeriesUnified.tsx'), 'utf8')

    expect(series).toMatch(
      /setSourceOverride\(cleaned, allHandles, data\?\.manga\.title_key\)/,
    )
    expect(series).toMatch(
      /const allHandles = \[handle, \.\.\.availableSources\.map\(\(s\) => s\.handle\)\]/,
    )
    expect(series).toMatch(/if \(cleaned === null\) next\.delete\('source'\)/)
    expect(series).toMatch(/else next\.set\('source', cleaned\)/)

    // Every CTA and chapter link is wrapped; withManualSource adds the query
    // only for a truthy manual source and leaves Auto untouched.
    const wrapped = series.match(/withManualSource\(/g)?.length ?? 0
    expect(wrapped).toBeGreaterThanOrEqual(5)
    expect(series).toMatch(
      /function withManualSource\(href: string, source: string \| null\): string \{\s*const clean = source\?\.trim\(\)\s*if \(!clean\) return href\s*return `\$\{href\}\$\{href\.includes\('\?'\) \? '&' : '\?'\}source=\$\{encodeURIComponent\(clean\)\}`/,
    )
  })
})
