import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getSourceOverride,
  loadChapter,
  normalizeSourceOverride,
  persistChapterToApiCache,
  setSourceOverride,
} from './readerSource'
import {
  computeScrollRatio,
  estimatePageIndexForRatio,
  scrollYForRatio,
} from './progressResume'
import {
  isSourceMissingChapter,
  resolveSwapHandle,
} from './hooks/useReaderSourceSwap'
import type { SeriesSourceOption } from './types'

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

const makeOpt = (overrides: Partial<SeriesSourceOption>): SeriesSourceOption => ({
  source: 'komiku',
  label: 'Komiku',
  handle: 'komiku:100',
  chapters_count: 50,
  last_chapter: '50',
  updated_at: null,
  ...overrides,
})

describe('readerSource override persistence', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memStorage())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('normalizes auto/semua/empty to null', () => {
    expect(normalizeSourceOverride(null)).toBeNull()
    expect(normalizeSourceOverride('')).toBeNull()
    expect(normalizeSourceOverride('auto')).toBeNull()
    expect(normalizeSourceOverride('Semua')).toBeNull()
    expect(normalizeSourceOverride(' kiryuu ')).toBe('kiryuu')
  })

  it('saves and syncs override across handles and titleKey', () => {
    setSourceOverride('kiryuu', ['komiku:100', 'kiryuu:200'], 'one-piece')
    expect(getSourceOverride('komiku:100', 'one-piece')).toBe('kiryuu')
    expect(getSourceOverride('kiryuu:200')).toBe('kiryuu')
    expect(getSourceOverride('komiku:100')).toBe('kiryuu')

    setSourceOverride(null, ['komiku:100', 'kiryuu:200'], 'one-piece')
    expect(getSourceOverride('komiku:100', 'one-piece')).toBeNull()
    expect(getSourceOverride('kiryuu:200')).toBeNull()
  })
})

describe('scroll ratio helpers for source swap', () => {
  it('computes and restores scroll ratio accurately', () => {
    const ratio = computeScrollRatio(1500, 100, 2900, 800)
    // scrollable = 2900 - 800 = 2100; (1500 - 100) / 2100 = 1400 / 2100 = 2/3
    expect(ratio).toBeCloseTo(2 / 3, 5)
    expect(scrollYForRatio(ratio, 200, 3800, 800)).toBeCloseTo(200 + (2 / 3) * 3000, 5)
  })

  it('clamps ratio and handles non-scrollable containers', () => {
    expect(computeScrollRatio(0, 0, 600, 800)).toBe(0)
    expect(computeScrollRatio(9999, 0, 2000, 800)).toBe(1)
    expect(scrollYForRatio(-0.5, 50, 2000, 800)).toBe(50)
    expect(estimatePageIndexForRatio(0.5, 21)).toBe(10)
    expect(estimatePageIndexForRatio(0.5, 1)).toBe(0)
  })
})

describe('source availability and handle resolution', () => {
  const sources: SeriesSourceOption[] = [
    makeOpt({ source: 'komiku', handle: 'komiku:1', last_chapter: '120', chapters_count: 120 }),
    makeOpt({ source: 'kiryuu', handle: 'kiryuu:2', last_chapter: '118', chapters_count: 118 }),
    makeOpt({ source: 'mgkomik', handle: 'mgkomik:3', last_chapter: null, chapters_count: 0 }),
  ]

  it('marks sources behind current chapter or empty as missing', () => {
    expect(isSourceMissingChapter(sources[0], '120')).toBe(false)
    expect(isSourceMissingChapter(sources[1], '120')).toBe(true)
    expect(isSourceMissingChapter(sources[1], '118')).toBe(false)
    expect(isSourceMissingChapter(sources[2], '10')).toBe(true)
    expect(isSourceMissingChapter(sources[0], '120', new Set(['komiku']))).toBe(true)
  })

  it('resolves target handle for manual and automatic selection', () => {
    expect(resolveSwapHandle('kiryuu', sources, '115', 'komiku', 'komiku:1')).toBe('kiryuu:2')
    expect(resolveSwapHandle(null, sources, '120', 'kiryuu', 'kiryuu:2')).toBe('komiku:1')
  })
})

describe('ReaderSettingsSheet Sumber Komik UI contract', () => {
  it('contains Bahasa Indonesia labels and accessible radio roles', () => {
    const src = readFileSync(
      fileURLToPath(new URL('./components/ReaderSettingsSheet.tsx', import.meta.url)),
      'utf8',
    )
    expect(src).toContain('Sumber Komik')
    expect(src).toContain('Otomatis')
    expect(src).toContain('Belum ada Ch.')
    expect(src).toContain('role="radiogroup"')
    expect(src).toContain('role="radio"')
    expect(src).toContain('Memuat daftar sumber…')
  })
})

function createMockCaches(options?: {
  throwOnOpen?: Error
  throwOnPut?: Error
}) {
  const stores = new Map<string, Map<string, Response>>()
  const putCalls: Array<{ cacheName: string; key: string }> = []

  const getStore = (name: string) => {
    let store = stores.get(name)
    if (!store) {
      store = new Map<string, Response>()
      stores.set(name, store)
    }
    return store
  }

  const cachesMock = {
    open: vi.fn(async (name: string) => {
      if (options?.throwOnOpen) throw options.throwOnOpen
      const store = getStore(name)
      return {
        match: vi.fn(async (req: RequestInfo | URL) => {
          const key = typeof req === 'string' ? req : String(req)
          return store.get(key)
        }),
        put: vi.fn(async (req: RequestInfo | URL, res: Response) => {
          if (options?.throwOnPut) throw options.throwOnPut
          const key = typeof req === 'string' ? req : String(req)
          putCalls.push({ cacheName: name, key })
          store.set(key, res)
        }),
      } as unknown as Cache
    }),
  } as unknown as CacheStorage

  return { cachesMock, stores, putCalls }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
}

describe('first-visit chapter JSON persistence in komiku-api-v6', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memStorage())
    vi.stubGlobal('navigator', { serviceWorker: { controller: null } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('persists early-fetch chapter JSON on first visit without SW controller and with zero extra fetch calls', async () => {
    const { cachesMock, stores } = createMockCaches()
    vi.stubGlobal('caches', cachesMock)
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const key = 'komiku:100:57'
    const earlyPayload = {
      title: 'Chapter 57',
      number: '57',
      images: ['https://cdn.example.com/p1.webp', 'https://cdn.example.com/p2.webp'],
      prev: null,
      next: null,
      source: 'komiku',
      title_key: 'one-piece',
      series_title: 'One Piece',
    }
    vi.stubGlobal('window', {
      __KOMIK_EARLY_CHAPTER__: {
        key,
        url: '/api/unified/chapter/komiku%3A100/57',
        startedAt: Date.now(),
        promise: Promise.resolve(earlyPayload),
        source: null,
      },
    })

    const res = await loadChapter(key)
    await flushMicrotasks()

    expect(res.images).toEqual(earlyPayload.images)
    expect(fetchSpy).not.toHaveBeenCalled()

    const cached = stores.get('komiku-api-v6')?.get('/api/unified/chapter/komiku%3A100/57')
    expect(cached).toBeDefined()
    expect(cached?.headers.get('Content-Type')).toContain('application/json')
    await expect(cached?.clone().json()).resolves.toEqual(earlyPayload)
  })

  it('scopes manual source lock writes to ?source= without overwriting Auto canonical key', async () => {
    const { cachesMock, stores } = createMockCaches()
    vi.stubGlobal('caches', cachesMock)

    const autoPayload = {
      title: 'Chapter 12',
      number: '12',
      images: ['https://cdn.example.com/auto-1.webp'],
      source: 'komiku',
    }
    const manualPayload = {
      title: 'Chapter 12',
      number: '12',
      images: ['https://cdn.example.com/kiryuu-1.webp'],
      source: 'kiryuu',
    }

    await persistChapterToApiCache('komiku:100:12', autoPayload, null)
    const written = await persistChapterToApiCache('komiku:100:12', manualPayload, 'kiryuu')

    expect(written).toBe(true)
    const apiStore = stores.get('komiku-api-v6')
    const autoEntry = apiStore?.get('/api/unified/chapter/komiku%3A100/12')
    const manualEntry = apiStore?.get('/api/unified/chapter/komiku%3A100/12?source=kiryuu')
    expect(autoEntry).toBeDefined()
    expect(manualEntry).toBeDefined()
    await expect(autoEntry?.clone().json()).resolves.toEqual(autoPayload)
    await expect(manualEntry?.clone().json()).resolves.toEqual(manualPayload)
  })

  it('persists legacy numeric chapter under /api/chapter/<id>', async () => {
    const { cachesMock, stores } = createMockCaches()
    vi.stubGlobal('caches', cachesMock)

    const legacyPayload = {
      chapter: { id: '123', name: 'Chapter 123', number: '123' },
      images: ['https://cdn.example.com/legacy-1.webp'],
      series: { id: '99', title: 'Legacy Manga' },
    }

    const written = await persistChapterToApiCache('123', legacyPayload)
    expect(written).toBe(true)
    const entry = stores.get('komiku-api-v6')?.get('/api/chapter/123')
    expect(entry).toBeDefined()
    await expect(entry?.clone().json()).resolves.toEqual(legacyPayload)
  })

  it('rejects invalid or empty chapter payloads without writing to komiku-api-v6', async () => {
    const { cachesMock, putCalls } = createMockCaches()
    vi.stubGlobal('caches', cachesMock)

    expect(await persistChapterToApiCache('komiku:100:1', { images: [] })).toBe(false)
    expect(await persistChapterToApiCache('komiku:100:2', { images: ['https://ok.jpg', ''] })).toBe(false)
    expect(await persistChapterToApiCache('komiku:100:3', { images: [123, null] })).toBe(false)
    expect(await persistChapterToApiCache('komiku:100:4', null)).toBe(false)
    expect(putCalls).toHaveLength(0)
  })

  it('resolves loadChapter normally when Cache Storage throws QuotaExceededError', async () => {
    const quotaErr = new Error('QuotaExceededError')
    quotaErr.name = 'QuotaExceededError'
    const { cachesMock } = createMockCaches({ throwOnPut: quotaErr })
    vi.stubGlobal('caches', cachesMock)

    const key = 'komiku:100:88'
    const earlyPayload = {
      title: 'Chapter 88',
      number: '88',
      images: ['https://cdn.example.com/q1.webp'],
      prev: null,
      next: null,
      source: 'komiku',
      title_key: 'quota-test',
      series_title: 'Quota Test',
    }
    vi.stubGlobal('window', {
      __KOMIK_EARLY_CHAPTER__: {
        key,
        url: '/api/unified/chapter/komiku%3A100/88',
        startedAt: Date.now(),
        promise: Promise.resolve(earlyPayload),
        source: null,
      },
    })

    const res = await loadChapter(key)
    await flushMicrotasks()
    expect(res.images).toEqual(['https://cdn.example.com/q1.webp'])
    expect(await persistChapterToApiCache(key, earlyPayload)).toBe(false)
  })

  it('skips redundant overwrite when SW controller is active and valid entry already exists', async () => {
    const { cachesMock, stores, putCalls } = createMockCaches()
    vi.stubGlobal('caches', cachesMock)

    const existingPayload = {
      title: 'Chapter 5',
      number: '5',
      images: ['https://cdn.example.com/existing.webp'],
      source: 'komiku',
    }
    const newerPayload = {
      title: 'Chapter 5',
      number: '5',
      images: ['https://cdn.example.com/newer.webp'],
      source: 'komiku',
    }

    // Seed initial valid cache entry before SW controls the client.
    await persistChapterToApiCache('komiku:100:5', existingPayload)
    expect(putCalls).toHaveLength(1)

    // Subsequent visit with active SW controller should not overwrite.
    vi.stubGlobal('navigator', { serviceWorker: { controller: { state: 'activated' } } })
    const written = await persistChapterToApiCache('komiku:100:5', newerPayload)

    expect(written).toBe(false)
    expect(putCalls).toHaveLength(1)
    const entry = stores.get('komiku-api-v6')?.get('/api/unified/chapter/komiku%3A100/5')
    await expect(entry?.clone().json()).resolves.toEqual(existingPayload)
  })
})
