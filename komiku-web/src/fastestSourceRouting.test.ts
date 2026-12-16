import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  clearEarlyChapter,
  isSilentAutoRoute,
  loadChapter,
  rememberSeriesLite,
  setSourceOverride,
} from './readerSource'
import {
  clearChapterPrefetchCache,
  getCachedChapter,
  setCachedChapter,
  type CachedChapter,
} from './prefetch'
import { findAutoOfflineChapter } from './autoOffline'
import { unifiedApi } from './api'
import type { UnifiedChapter } from './types'
import { blockKey } from './pages/ReaderMarathon'

const here = join(fileURLToPath(new URL('.', import.meta.url)))
const root = join(here, '..')
const readerSourceSrc = readFileSync(join(root, 'src/readerSource.ts'), 'utf8')

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** Fresh, unique key per test so module-level caches cannot leak between cases. */
let caseNo = 0
function freshKey(): string {
  caseNo += 1
  return `komiku:${900000 + caseNo}:${caseNo}`
}

function chapterPayload(
  number: string,
  source = 'komiku',
  image = 'https://img.example/1.webp',
): CachedChapter {
  return {
    title: `Chapter ${number}`,
    number,
    source,
    series_title: 'Route Contract Series',
    title_key: 'route-contract-series',
    handle: 'komiku:900000',
    cover_url: null,
    images: [image],
    prev: null,
    next: null,
    direct_cdn_enabled: true,
  } as UnifiedChapter
}

function memStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => Array.from(map.keys())[i] ?? null,
    removeItem: (k) => {
      map.delete(k)
    },
    setItem: (k, v) => {
      map.set(k, v)
    },
  }
}

describe('silent fastest-source routing — auto-offline quota & progress contracts', () => {
  const here = join(fileURLToPath(new URL('.', import.meta.url)))
  const root = join(here, '..')

  it('opts.widths auto-offline meminta 1 lebar; gate slow/hemat/offline & progress diekspor', () => {
    const chapter = readFileSync(join(root, 'src/chapterOffline.ts'), 'utf8')
    const auto = readFileSync(join(root, 'src/autoOffline.ts'), 'utf8')
    const ui = readFileSync(join(root, 'src/components/FavoritePrefsControl.tsx'), 'utf8')

    // Single-width path: auto-offline passes ONE optimal width to the downloader.
    expect(auto).toMatch(/const widths = opts\?\.widths \?\? \[autoOfflineWidth\(\)\]/)
    expect(auto).toMatch(/downloadChapterImages\(chData\.images, undefined, opts\?\.signal, \{ widths \}\)/)
    expect(chapter).toMatch(/export interface DownloadChapterOptions[\s\S]*widths\?: readonly number\[\]/)
    expect(chapter).toMatch(/opts\?: DownloadChapterOptions/)
    expect(chapter).toMatch(/pickOfflineImageUrl/)
    expect(chapter).not.toMatch(/\? READER_WIDTHS\.map\(\(w\) => imgSrc\(raw, w\)\)/)

    // Network & data-saver gate.
    expect(auto).toMatch(/navigator\.onLine === false\) return 'offline'/)
    expect(auto).toMatch(/if \(slowLink\(\)\) return 'slow'/)
    expect(auto).toMatch(/if \(isEffectiveHemat\(\)\) return 'hemat'/)
    expect(auto).toMatch(/void runAutoOfflineSync\(\{ signal: controller\.signal \}\)/)

    // Progress contract + UI subtitle.
    expect(auto).toMatch(/getAutoOfflineProgress\(\): AutoOfflineProgress/)
    expect(ui).toMatch(/getAutoOfflineProgress/)
    expect(ui).toMatch(/AUTO_OFFLINE_PROGRESS_EVENT/)
    expect(ui).toMatch(/autoOfflineSubtitle\(progress, autoOff\)/)
  })

  it('getAutoOfflineProgress: live snapshot has active/queued/completed/status', async () => {
    const m = await import('./autoOffline')
    const p = m.getAutoOfflineProgress()
    expect(p).toHaveProperty('active')
    expect(p).toHaveProperty('queued')
    expect(p).toHaveProperty('completed')
    expect(p).toHaveProperty('status')
    expect(['idle', 'running', 'blocked', 'completed', 'partial', 'failed']).toContain(p.status)
  })

  it('autoOfflineBlockReason: slow / hemat / offline gates match the network state', async () => {
    const fallback = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => fallback.get(k) ?? null,
      setItem: (k: string, v: string) => void fallback.set(k, v),
      removeItem: (k: string) => void fallback.delete(k),
    })
    vi.stubGlobal('navigator', { onLine: true, connection: { saveData: true, effectiveType: '4g' } })
    const m = await import('./autoOffline')
    expect(m.autoOfflineBlockReason()).toBe('slow')
    vi.stubGlobal('navigator', { onLine: true, connection: { saveData: false, effectiveType: '4g' } })
    fallback.set('komiku.web.reader.settings.v1', JSON.stringify({ networkQuality: 'hemat' }))
    expect(m.autoOfflineBlockReason()).toBe('hemat')
    fallback.delete('komiku.web.reader.settings.v1')
    vi.stubGlobal('navigator', { onLine: false, connection: { saveData: false, effectiveType: '4g' } })
    expect(m.autoOfflineBlockReason()).toBe('offline')
    vi.stubGlobal('navigator', { onLine: true, connection: { saveData: false, effectiveType: '4g' } })
    expect(m.autoOfflineBlockReason()).toBeNull()
  })
})

describe('silent fastest-source routing', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal('window', {})
    vi.stubGlobal('localStorage', memStorage())
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('unexpected network fetch'))),
    )
    clearChapterPrefetchCache()
    clearEarlyChapter()
  })

  afterEach(() => {
    clearChapterPrefetchCache()
    clearEarlyChapter()
    vi.unstubAllGlobals()
  })

  it('suppresses the toast and fallback banner via isSilentAutoRoute', () => {
    const reader = readFileSync(join(root, 'src/pages/Reader.tsx'), 'utf8')

    // Both call sites use the shared contract, not a raw routed_by_speed check.
    expect(reader).toMatch(
      /if \(d\.switched_from && !isSilentAutoRoute\(d\)\) pushToast\('Sumber bacaan diganti otomatis'\)/,
    )
    expect(reader).toMatch(
      /\{data\.switched_from && data\.note && !isSilentAutoRoute\(data\) \? \(/,
    )
    expect(reader).toMatch(/^  isSilentAutoRoute,$/m)
    expect(reader).not.toMatch(/!d\.routed_by_speed/)
    expect(reader).not.toMatch(/!data\.routed_by_speed/)
    expect(reader.match(/isSilentAutoRoute\(/g)?.length).toBeGreaterThanOrEqual(2)

    // Shared contract: speed/tie/cache routes are silent; genuine fallback is not.
    expect(isSilentAutoRoute({ routed_by_speed: true })).toBe(true)
    expect(isSilentAutoRoute({ routing_reason: 'fastest' })).toBe(true)
    expect(isSilentAutoRoute({ routing_reason: 'tie' })).toBe(true)
    expect(isSilentAutoRoute({ routing_reason: 'cache' })).toBe(true)
    expect(isSilentAutoRoute({ routing_reason: 'fallback' })).toBe(false)
    expect(isSilentAutoRoute({})).toBe(false)
  })

  it('ReaderMarathon has silent-route parity for routedBySpeed / routingReason', () => {
    const marathon = readFileSync(join(root, 'src/pages/ReaderMarathon.tsx'), 'utf8')

    // ChapterResponse fields survive the block adapter.
    expect(marathon).toMatch(/routedBySpeed\?: boolean/)
    expect(marathon).toMatch(/routingReason\?: string \| null/)
    expect(marathon).toMatch(/routedBySpeed: d\.routed_by_speed,/)
    expect(marathon).toMatch(/routingReason: d\.routing_reason \?\? null,/)

    // The banner applies the same shared guard as Reader.tsx.
    expect(marathon).toMatch(/^  isSilentAutoRoute,$/m)
    expect(marathon).toMatch(
      /!isSilentAutoRoute\(\{\s*routed_by_speed: curBlock\.routedBySpeed,\s*routing_reason: curBlock\.routingReason \?\? undefined,\s*\}\)/,
    )
    expect(marathon).toMatch(/\{curBlock\?\.switchedFrom &&\s*curBlock\.note &&/)
    expect(marathon).toMatch(/\{curBlock\.note\}/)

    // Contract stays centralized: no stale inline routed_by_speed guard.
    expect(readerSourceSrc).toMatch(
      /export function isSilentAutoRoute\(ch: \{\s*routed_by_speed\?: boolean\s*routing_reason\?: string\s*\}\): boolean \{/,
    )
    expect(readerSourceSrc).toMatch(
      /return Boolean\(ch\.routed_by_speed \|\| \(ch\.routing_reason && ch\.routing_reason !== 'fallback'\)\)/,
    )
  })

  it('Priority 1 Auto: in-memory prefetch cache serves before network fetch', async () => {
    const key = freshKey()
    const u = key.split(':')
    const handle = `${u[0]}:${u[1]}`
    const number = u[2]
    const cached = chapterPayload(number)
    const mockFetch = vi.fn(() => Promise.reject(new Error('network must not be called')))
    vi.stubGlobal('fetch', mockFetch)

    setCachedChapter(cached, handle, number, null, 'route-contract-series')
    expect(getCachedChapter(handle, number)).toBe(cached)

    const res = await loadChapter(key)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(res.chapter.number).toBe(number)
    expect(res.from_cache).toBe(true)
    expect(res.images).toEqual(cached.images)
  })

  it('Priority 1 Auto: autoOffline lookup serves before network fetch', async () => {
    const key = freshKey()
    const u = key.split(':')
    const handle = `${u[0]}:${u[1]}`
    const number = u[2]
    const titleKey = `route-contract-${number}`
    const image = `https://img.example/offline-${number}.webp`
    // JSON cache harus mewakili seri yang SAMA dengan record auto-offline;
    // title_key berbeda = chapter komik lain (ditolak oleh guard integritas).
    const payload = { ...chapterPayload(number, 'kiryuu', image), title_key: titleKey }
    const apiCache = new Map<string, Response>([
      [
        `/api/unified/chapter/${encodeURIComponent(handle)}/${encodeURIComponent(number)}`,
        jsonResponse(payload),
      ],
    ])
    vi.stubGlobal('caches', {
      open: vi.fn(async () => ({
        match: async (path: string) => apiCache.get(path) ?? undefined,
      })),
    })
    const mockFetch = vi.fn(() => Promise.reject(new Error('network must not be called')))
    vi.stubGlobal('fetch', mockFetch)

    localStorage.setItem(
      'komik-auto-offline-v1',
      JSON.stringify({
        enabled: {},
        cached: {
          [titleKey]: [
            {
              number,
              // Auto route may have moved to another source: lookup must be
              // by titleKey, not by this stale handle.
              handle: 'shinigami:old',
              images: [image],
              cachedAt: Date.now(),
            },
          ],
        },
      }),
    )
    const offline = findAutoOfflineChapter('komiku:any', number, titleKey)
    expect(offline?.images).toEqual([image])

    rememberSeriesLite(handle, {
      title: 'Route Contract Series',
      title_key: titleKey,
      cover_url: null,
    })
    const res = await loadChapter(key)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(res.chapter.source).toBe('kiryuu')
    expect(res.from_cache).toBe(true)
    expect(res.images).toEqual([image])
  })

  it('Auto cache miss omits ?source= so backend runs Cached -> Ceiling -> Fastest', async () => {
    const key = freshKey()
    const number = key.split(':')[2]
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        calls.push(String(input))
        return Promise.resolve(jsonResponse(chapterPayload(number)))
      }),
    )

    const res = await loadChapter(key)
    expect(res.from_cache).toBeFalsy()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('/api/unified/chapter/')
    expect(calls[0]).not.toContain('source=')
    expect(calls[0]).not.toContain('refresh=1')
    expect(getCachedChapter(key.split(':').slice(0, 2).join(':'), number)).toBeDefined()
  })

  it('manual ?source= / setSourceOverride isolates cache keys and sends ?source=X', async () => {
    const key = freshKey()
    const u = key.split(':')
    const handle = `${u[0]}:${u[1]}`
    const number = u[2]
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        calls.push(String(input))
        return Promise.resolve(jsonResponse(chapterPayload(number, 'kiryuu')))
      }),
    )

    setSourceOverride('kiryuu', [handle], 'route-contract-series')
    const locked = localStorage.getItem('komik:source-override:tk:route-contract-series')
    expect(locked).toBe('kiryuu')
    expect(localStorage.getItem(`komik:source-override:h:${handle}`)).toBe('kiryuu')

    // Seed an Auto cache entry plus an Early Auto entry: a manual lock must
    // not consume either one.
    const autoCached = chapterPayload(number, 'komiku', 'https://img.example/auto.webp')
    setCachedChapter(autoCached, handle, number, null, 'route-contract-series')
    ;(window as unknown as { __KOMIK_EARLY_CHAPTER__?: unknown }).__KOMIK_EARLY_CHAPTER__ = {
      key,
      url: `/api/unified/chapter/${encodeURIComponent(handle)}/${number}`,
      source: null,
      startedAt: Date.now(),
      promise: Promise.resolve(chapterPayload(number, 'early-auto')),
    }
    expect(getCachedChapter(handle, number)).toBe(autoCached)
    expect(getCachedChapter(handle, number, 'kiryuu')).toBeUndefined()
    expect(getCachedChapter(handle, number, 'komiku')).toBeUndefined()

    const res = await loadChapter(key, undefined, { source: locked })
    expect(calls).toHaveLength(1) // manual never consumes the Auto cache
    expect(calls[0]).toContain('?source=kiryuu')
    expect(calls[0]).not.toContain('refresh=1')
    expect(res.source).toBe('kiryuu')
    expect(res.from_cache).toBeFalsy()
    expect(getCachedChapter(handle, number)).toBe(autoCached) // Auto entry intact
    expect(
      (window as unknown as { __KOMIK_EARLY_CHAPTER__?: unknown }).__KOMIK_EARLY_CHAPTER__,
    ).toBeDefined() // early Auto entry intact
    // Successful manual fetch is stored ONLY under the isolated src=X key.
    const manualCached = getCachedChapter(handle, number, 'kiryuu')
    expect(manualCached).toBeDefined()
    expect(manualCached).not.toBe(autoCached)
    expect((manualCached as { images: string[] }).images[0]).toBe('https://img.example/1.webp')
    expect(getCachedChapter(handle, number, 'komiku')).toBeUndefined()
  })

  it('takeEarly() rejects early.source mismatches symmetrically', async () => {
    const key = freshKey()
    const number = key.split(':')[2]
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        calls.push(String(input))
        return Promise.resolve(jsonResponse(chapterPayload(number)))
      }),
    )

    // Guard shape pins the symmetric contract (Auto vs Manual, Manual A vs B).
    expect(readerSourceSrc).toMatch(/const lock = source\?\.trim\(\) \|\| null/)
    expect(readerSourceSrc).toMatch(/if \(lock !== \(early\.source \|\| null\)\) return null/)
    function seedEarly(source: string | null, marker: string): void {
      ;(window as unknown as Record<string, unknown>).__KOMIK_EARLY_CHAPTER__ = {
        key,
        url: `/api/unified/chapter/${encodeURIComponent(key.slice(0, -number.length - 1))}/${number}`,
        source,
        startedAt: Date.now(),
        promise: Promise.resolve(chapterPayload(number, marker)),
      }
    }
    const earlySourceOf = (): string | null => {
      const early = (
        window as unknown as {
          __KOMIK_EARLY_CHAPTER__?: { source?: string | null } | null
        }
      ).__KOMIK_EARLY_CHAPTER__
      return early?.source ?? null
    }

    // Early Auto must not serve a manual lock.
    seedEarly(null, 'early-auto')
    await loadChapter(key, undefined, { source: 'kiryuu' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('?source=kiryuu')
    expect(earlySourceOf()).toBeNull() // mismatch leaves the early entry intact

    // Early Manual A must not serve Auto (or a different manual lock).
    seedEarly('komiku', 'early-komiku')
    await loadChapter(key)
    expect(calls).toHaveLength(2)
    expect(calls[1]).not.toContain('source=')
    expect(earlySourceOf()).toBe('komiku')

    await loadChapter(key, undefined, { source: 'shinigami' })
    expect(calls).toHaveLength(3)
    expect(calls[2]).toContain('?source=shinigami')
    expect(earlySourceOf()).toBe('komiku')

    // Exact source match still consumes the early promise.
    await loadChapter(key, undefined, { source: 'komiku' })
    expect(calls).toHaveLength(3)
    expect(earlySourceOf()).toBeNull()
  })

  it('loadChapter omits ?source= in Auto and sends ?source=<id> for a manual lock', async () => {
    const key = freshKey()
    const calls: string[] = []
    const mockFetch = vi.fn((input: string | URL | Request) => {
      calls.push(String(input))
      return Promise.resolve(jsonResponse(chapterPayload(key.split(':')[2])))
    })
    vi.stubGlobal('fetch', mockFetch)

    // Auto: no override at all -> no source parameter on the wire.
    await loadChapter(key)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('/api/unified/chapter/')
    expect(calls[0]).not.toContain('source=')

    // Manual lock: trimmed source is passed explicitly.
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

  it('loadChapter rejects a local cache entry whose title_key is another comic and refetches', async () => {
    const key = freshKey()
    const u = key.split(':')
    const handle = `${u[0]}:${u[1]}`
    const number = u[2]
    // Bug lama: chapter Comic A tersimpan di bawah alias handle Comic B.
    const poisoned = {
      ...chapterPayload(number, 'komiku', 'https://img.example/poison.webp'),
      title_key: 'comic-a',
    }
    setCachedChapter(poisoned, handle, number, null, 'comic-a')
    rememberSeriesLite(handle, { title: 'Comic B', title_key: 'comic-b', cover_url: null })
    const fresh = {
      ...chapterPayload(number, 'komiku', 'https://img.example/fresh.webp'),
      title_key: 'comic-b',
    }
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        calls.push(String(input))
        return Promise.resolve(jsonResponse(fresh))
      }),
    )

    const res = await loadChapter(key)
    // Poisoned local hit discarded, fresh network fetch forced (Auto, no source).
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('refresh=1')
    expect(calls[0]).not.toContain('source=')
    expect(res.from_cache).toBeFalsy()
    expect(res.images).toEqual(['https://img.example/fresh.webp'])
  })

  it('setCachedChapter never aliases Comic A chapter under Comic B title_key', async () => {
    const key = freshKey()
    const u = key.split(':')
    const handle = `${u[0]}:${u[1]}`
    const number = u[2]
    rememberSeriesLite(handle, { title: 'Comic B', title_key: 'comic-b', cover_url: null })
    const fromServer = {
      ...chapterPayload(number, 'komiku', 'https://img.example/comic-a.webp'),
      title_key: 'comic-a',
    }
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(fromServer))))

    await loadChapter(key)
    // Stored under its OWN title_key, never under the expected Comic B alias.
    expect(getCachedChapter('komiku:0', number, null, 'comic-a')).toBeDefined()
    expect(getCachedChapter('komiku:0', number, null, 'comic-b')).toBeUndefined()
  })

  it('ReaderMarathon guards late loads by generation and clears draft state on chapter change', () => {
    const marathon = readFileSync(join(root, 'src/pages/ReaderMarathon.tsx'), 'utf8')

    expect(marathon).toMatch(/const genRef = useRef\(0\)/)
    expect(marathon).toMatch(/const gen = \+\+genRef\.current/)
    expect(marathon).toContain('const active = () => !ctrl.signal.aborted && genRef.current === gen')
    expect(marathon).toMatch(/const lockedSource = urlLockedSource \?\? \(initialHandle \? getSourceOverride\(initialHandle\) : null\)/)
    expect(marathon).toMatch(/loadChapter\(target, targetCtrl.signal, \{ source: lockedSource, warmHint \}\)[\s\S]*?\]\)\s*if \(!active\(\)\) return/)
    expect(marathon).toMatch(/await loadChapter\(chapterId, ctrl.signal, \{\s*source: lockedSource,\s*warmHint: target === chapterId \? warmHint : false,\s*\}\)\s*if \(!active\(\)\) return/)
    expect(marathon).toMatch(/void load\(\).catch\(\(e: Error\) => \{\s*if \(!active\(\)\) return/)
    expect(marathon).toContain("ctrl.signal.addEventListener('abort', cancelTarget, { once: true })")
    expect(marathon).toContain('return () => ctrl.abort()')
    expect(marathon).toMatch(
      /for \(const ctrl of draftStreamRefs\.current\.values\(\)\) ctrl\.abort\(\)/,
    )
    expect(marathon).toMatch(/draftStreamRefs\.current\.clear\(\)/)
    expect(marathon).toMatch(/seededMicroRefs\.current\.clear\(\)/)
    expect(marathon).toMatch(/setMicroPreviews\(\{\}\)/)
  })

  it('unifiedApi.chapter sends X-Komik-Width header without altering the canonical URL', async () => {
    vi.stubGlobal('window', { innerWidth: 390, devicePixelRatio: 3 })
    vi.stubGlobal('navigator', { connection: { saveData: false, effectiveType: '4g' } })
    const calls: { url: string; init?: RequestInit }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init })
        return Promise.resolve(jsonResponse(chapterPayload('5')))
      }),
    )

    await unifiedApi.chapter('komiku:4242', '5')
    expect(calls).toHaveLength(1)
    // Canonical cache key: path + encoded segments only, no width/refresh params.
    expect(calls[0].url).toBe('/api/unified/chapter/komiku%3A4242/5')
    const headers = calls[0].init?.headers as Record<string, string>
    // Mobile DPR=3 is capped at 640 (not 1280) — same srcset candidate.
    expect(headers['X-Komik-Width']).toBe('640')
  })

  it('unifiedApi.chapter emits X-Komik-Width: 1280 on wide desktop, URL stays canonical', async () => {
    vi.stubGlobal('window', { innerWidth: 1440, devicePixelRatio: 1 })
    vi.stubGlobal('navigator', { connection: { saveData: false, effectiveType: '4g' } })
    vi.stubGlobal('localStorage', {
      getItem: (k: string) =>
        k === 'komiku.web.reader.settings.v1'
          ? JSON.stringify({ pageWidth: 'lebar', prefetchMode: 'seimbang' })
          : null,
    })
    const calls: { url: string; init?: RequestInit }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init })
        return Promise.resolve(jsonResponse(chapterPayload('12')))
      }),
    )

    await unifiedApi.chapter('komiku:777', '12')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('/api/unified/chapter/komiku%3A777/12')
    const headers = calls[0].init?.headers as Record<string, string>
    // 1024px canvas @ DPR 1 → need 1024 → 1280 candidate.
    expect(headers['X-Komik-Width']).toBe('1280')
  })
})
