/**
 * offlineFeedPoorNet.test.ts — regresi jaringan jelek / hemat data:
 *  1. chapterOffline: tepat SATU request per halaman, dengan URL optimal
 *     (640w di HP normal, 900w di desktop normal, `w=480&tier=lite` di hemat).
 *  2. autoOffline.purgeChapterImagesFromCache: menghapus lebar standar DAN
 *     kunci `tier=lite` supaya tidak ada entri yatim di Cache Storage.
 *  3. Home.tsx: mode hemat melewati fetch legacy `/api/homepage` dan
 *     menampilkan banner non-blocking saat feed tersimpan dipakai ulang
 *     (diverifikasi lewat source contract — render DOM butuh environment jsdom).
 *
 * Run: npx vitest run src/offlineFeedPoorNet.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6]
const RAW = 'https://img.komiku.org/p/01.png'
const ENC = encodeURIComponent(RAW)

function pngResponse() {
  return {
    ok: true,
    headers: { get: () => null },
    arrayBuffer: async () => new Uint8Array(PNG).buffer,
  } as unknown as Response
}

function memStorage() {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  }
}

/** Pasang navigator/window sebelum modul di-import (helper baca settle-time). */
function stubEnv(opts: { hemat?: boolean; mobile?: boolean; saveData?: boolean }) {
  localStorage.clear()
  if (opts.hemat) {
    localStorage.setItem('komiku.web.reader.settings.v1', JSON.stringify({ networkQuality: 'hemat' }))
  }
  vi.stubGlobal('navigator', {
    onLine: true,
    connection: { saveData: !!opts.saveData, effectiveType: opts.saveData ? '2g' : '4g' },
  })
  vi.stubGlobal('window', {
    innerWidth: opts.mobile ? 390 : 1280,
    dispatchEvent: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memStorage())
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('chapterOffline — 1-width download di poor net', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => pngResponse()))
  })

  it('normal desktop: tepat 1 request per halaman memakai w=900', async () => {
    stubEnv({})
    const { downloadChapterImages } = await import('./chapterOffline')
    const res = await downloadChapterImages([RAW, 'https://img.komiku.org/p/02.png'])
    expect(res).toEqual({ ok: 2, fail: 0 })
    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledTimes(2) // 1 per halaman, bukan 4
    expect(String(fetchMock.mock.calls[0][0])).toContain('&w=900')
  })

  it('normal mobile (≤520px): 1 request per halaman memakai w=640', async () => {
    stubEnv({ mobile: true })
    const { downloadChapterImages } = await import('./chapterOffline')
    await downloadChapterImages([RAW])
    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`/img/p.webp?u=${ENC}&w=640`)
  })

  it('hemat (prefetchMode=hemat): 1 request memakai w=480&tier=lite', async () => {
    stubEnv({ hemat: true })
    const { downloadChapterImages } = await import('./chapterOffline')
    await downloadChapterImages([RAW])
    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`/img/p.webp?u=${ENC}&w=480&tier=lite`)
  })

  it('slow link (Save-Data) juga memakai tier=lite walaupun prefetch normal', async () => {
    stubEnv({ saveData: true, mobile: true })
    const { downloadChapterImages } = await import('./chapterOffline')
    await downloadChapterImages([RAW])
    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toContain('tier=lite')
  })

  it('networkQuality=hd mengalahkan prefetchMode=hemat (tetap normal)', async () => {
    localStorage.setItem(
      'komiku.web.reader.settings.v1',
      JSON.stringify({ networkQuality: 'hd', prefetchMode: 'hemat' }),
    )
    stubEnv({ mobile: true })
    // stubEnv membersihkan storage: set ulang setelah stubEnv.
    localStorage.setItem(
      'komiku.web.reader.settings.v1',
      JSON.stringify({ networkQuality: 'hd', prefetchMode: 'hemat' }),
    )
    const { downloadChapterImages } = await import('./chapterOffline')
    await downloadChapterImages([RAW])
    const fetchMock = vi.mocked(fetch)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`/img/p.webp?u=${ENC}&w=640`)
  })

  it('host non-proxyable: fallback ke 1 URL asli', async () => {
    stubEnv({})
    const outside = 'https://example.com/page.png'
    const { downloadChapterImages } = await import('./chapterOffline')
    await downloadChapterImages([outside])
    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(outside)
  })

  it('x-komiku-cached=0 tetap gagal walaupun byte gambar valid', async () => {
    stubEnv({})
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      headers: { get: (k: string) => (k.toLowerCase() === 'x-komiku-cached' ? '0' : null) },
      arrayBuffer: async () => new Uint8Array(PNG).buffer,
    } as unknown as Response)))
    const { downloadChapterImages } = await import('./chapterOffline')
    expect(await downloadChapterImages([RAW])).toEqual({ ok: 0, fail: 1 })
  })
})

describe('autoOffline.purgeChapterImagesFromCache — bersihkan tier=lite', () => {
  it('menghapus 4 lebar standar DAN kunci 480/640 tier=lite', async () => {
    stubEnv({})
    const deleted: string[] = []
    const fakeCache = {
      delete: async (u: string) => {
        deleted.push(u)
        return true
      },
    }
    vi.stubGlobal('caches', {
      open: async () => fakeCache,
    })
    const { purgeChapterImagesFromCache } = await import('./autoOffline')
    await purgeChapterImagesFromCache([RAW])
    for (const w of [480, 640, 900, 1280]) {
      expect(deleted).toContain(`/img/p.webp?u=${ENC}&w=${w}`)
    }
    expect(deleted).toContain(`/img/p.webp?u=${ENC}&w=480&tier=lite`)
    expect(deleted).toContain(`/img/p.webp?u=${ENC}&w=640&tier=lite`)
  })

  it('array kosong → tidak menyentuh Cache Storage', async () => {
    stubEnv({})
    const open = vi.fn()
    vi.stubGlobal('caches', { open })
    const { purgeChapterImagesFromCache } = await import('./autoOffline')
    await purgeChapterImagesFromCache([])
    expect(open).not.toHaveBeenCalled()
  })
})

describe('Home.tsx — lean feed kontrak source', () => {
  const here = join(fileURLToPath(new URL('.', import.meta.url)))
  const root = join(here, '..')
  const homeSrc = readFileSync(join(root, 'src/pages/Home.tsx'), 'utf8')

  it('mode hemat melewati /api/homepage (legacy fetch di-gate)', () => {
    expect(homeSrc).toMatch(/const hemat = useEffectiveHemat\(\)/)
    expect(homeSrc).toMatch(/if \(!hemat && !ctrl\.signal\.aborted\) \{\s*void load\(ctrl\.signal\)\.finally/)
    expect(homeSrc).toMatch(/if \(!hemat\) legacyTimer = setTimeout\(startLegacy, 120\)/)
    // unified home tetap dijalankan (satu-satunya jalur feed saat hemat).
    expect(homeSrc).toMatch(/\.home\(ctrl\.signal\)/)
  })

  it('menggunakan isEffectiveHemat + subscribeNetworkMode + coverWidth (tanpa helper lokal)', async () => {
    // Set preferensi lewat readerSettings: coverWidth membaca networkMode.
    const { READER_SETTINGS_KEY } = await import('./readerSettings')
    localStorage.setItem(READER_SETTINGS_KEY, JSON.stringify({ networkQuality: 'hemat' }))
    const { resetNetworkModeForTest } = await import('./networkMode')
    resetNetworkModeForTest()
    expect(homeSrc).toContain("import { isEffectiveHemat, subscribeNetworkMode } from '../networkMode'")
    expect(homeSrc).toContain("import { coverWidth, imgSrc, imgUrl } from '../imgUrl'")
    expect(homeSrc).not.toContain('function isHematNetwork')
    expect(homeSrc).not.toContain('function effectiveCoverWidth')
    const { coverWidth } = await import('./imgUrl')
    expect(coverWidth(640)).toBe(320)
    expect(coverWidth(400)).toBe(200)
    expect(coverWidth(200)).toBe(160)
  })

  it('banner cached non-blocking hadir, bukan layar error penuh', () => {
    expect(homeSrc).toContain('Menampilkan data tersimpan · Coba lagi')
    expect(homeSrc).toMatch(/showCachedBanner/)
    expect(homeSrc).toContain('const feedsFailed = !hasFeed && !feedsPending && (Boolean(error) || unifiedFailed || !online)')
    expect(homeSrc).toContain('{feedsFailed && (')
  })
})

function stubInteractiveEnv(opts: {
  hemat?: boolean
  mobile?: boolean
  saveData?: boolean
  onLine?: boolean
  swControlled?: boolean
}) {
  const listeners = new Map<string, Set<() => void>>()
  localStorage.clear()
  if (opts.hemat) {
    localStorage.setItem('komiku.web.reader.settings.v1', JSON.stringify({ networkQuality: 'hemat' }))
  }
  const nav: {
    onLine: boolean
    connection: { saveData: boolean; effectiveType: string }
    serviceWorker?: { controller: object }
  } = {
    onLine: opts.onLine ?? true,
    connection: { saveData: !!opts.saveData, effectiveType: opts.saveData ? '2g' : '4g' },
  }
  if (opts.swControlled) nav.serviceWorker = { controller: {} }
  vi.stubGlobal('navigator', nav)
  vi.stubGlobal('window', {
    innerWidth: opts.mobile ? 390 : 1280,
    dispatchEvent: vi.fn((ev: Event) => {
      listeners.get(ev.type)?.forEach((fn) => fn())
      return true
    }),
    addEventListener: vi.fn((type: string, fn: () => void) => {
      const set = listeners.get(type) ?? new Set<() => void>()
      set.add(fn)
      listeners.set(type, set)
    }),
    removeEventListener: vi.fn((type: string, fn: () => void) => {
      listeners.get(type)?.delete(fn)
    }),
  })
  return {
    setOnline(online: boolean) {
      nav.onLine = online
      listeners.get(online ? 'online' : 'offline')?.forEach((fn) => fn())
    },
  }
}

function ackPngResponse(cachedHeader: '1' | '0' | null = '1') {
  return {
    ok: true,
    headers: {
      get: (k: string) => (k.toLowerCase() === 'x-komiku-cached' ? cachedHeader : null),
    },
    arrayBuffer: async () => new Uint8Array(PNG).buffer,
  } as unknown as Response
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

describe('active chapter opportunistic offline buffer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(async () => {
    vi.useRealTimers()
    const { resetActiveChapterBufferLedgerForTest } = await import('./chapterOffline')
    resetActiveChapterBufferLedgerForTest()
  })

  it('waits for visible + predicted pages (N..N+5) and queue idle, and avoids duplicate downloads on scroll', async () => {
    stubInteractiveEnv({ mobile: true, swControlled: true })
    const fetchedUrls: string[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      expect(headers['X-Komik-Offline-Save']).toBe('1')
      fetchedUrls.push(String(url))
      return ackPngResponse('1')
    })
    vi.stubGlobal('fetch', fetchMock)

    const { startActiveChapterBuffer, getBufferedPages } = await import('./chapterOffline')
    const images = Array.from({ length: 10 }, (_, i) => `https://img.komiku.org/p/${String(i).padStart(2, '0')}.png`)
    let activeIndex = 0
    let queueIdle = false
    let prioritySettled = false
    let idleCb: (() => void) | null = null
    const triggerQueueIdle = () => {
      idleCb?.()
    }

    const handle = startActiveChapterBuffer({
      chapterKey: 'komiku:1:10',
      source: 'komiku',
      images,
      getActiveIndex: () => activeIndex,
      isPriorityWindowSettled: () => prioritySettled,
      idleDelayMs: 50,
      isQueueIdleFn: () => queueIdle,
      onQueueIdleFn: (cb) => {
        idleCb = cb
        return () => {
          idleCb = null
        }
      },
    })

    // Still busy & unsettled -> zero background fetches.
    await vi.advanceTimersByTimeAsync(200)
    expect(fetchMock).not.toHaveBeenCalled()

    // Priority window settles, but queue still busy -> still zero fetches.
    prioritySettled = true
    handle.kick()
    await vi.advanceTimersByTimeAsync(200)
    expect(fetchMock).not.toHaveBeenCalled()

    // Queue drains to idle -> starts buffering ahead of predictive window first (pages 6..9), then 0..5.
    queueIdle = true
    triggerQueueIdle()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(10)
    expect(fetchedUrls[0]).toContain(encodeURIComponent(images[6]))
    expect(fetchedUrls[1]).toContain(encodeURIComponent(images[7]))
    expect(getBufferedPages('komiku:1:10', 'komiku').size).toBe(10)

    // Scroll back and forth within the same (chapterKey, source) -> zero duplicate fetches.
    activeIndex = 7
    handle.kick()
    activeIndex = 2
    handle.kick()
    await vi.advanceTimersByTimeAsync(500)
    expect(fetchMock).toHaveBeenCalledTimes(10)
    handle.stop()

    // Switching source for the same chapterKey uses a distinct persistence scope.
    const altHandle = startActiveChapterBuffer({
      chapterKey: 'komiku:1:10',
      source: 'kiryuu',
      images: images.slice(0, 2),
      getActiveIndex: () => 0,
      isPriorityWindowSettled: () => true,
      idleDelayMs: 10,
      isQueueIdleFn: () => true,
      onQueueIdleFn: () => () => {},
    })
    await vi.advanceTimersByTimeAsync(200)
    expect(fetchMock).toHaveBeenCalledTimes(12)
    expect(getBufferedPages('komiku:1:10', 'kiryuu').size).toBe(2)
    altHandle.stop()
  })

  it('requires truthful X-Komiku-Cached: 1 (rejects 0 and missing) and retries with backoff until recovery', async () => {
    stubInteractiveEnv({ mobile: true, swControlled: true })
    let attempt = 0
    const fetchMock = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) return ackPngResponse('0') // quota exceeded
      if (attempt === 2) return ackPngResponse(null) // missing SW ack
      return ackPngResponse('1') // recovered
    })
    vi.stubGlobal('fetch', fetchMock)

    const { startActiveChapterBuffer, getBufferedPages, computeBufferBackoffMs } = await import('./chapterOffline')
    // Verify exponential backoff with jitter & cap.
    expect(computeBufferBackoffMs(0, () => 0)).toBe(750)
    expect(computeBufferBackoffMs(0, () => 1)).toBe(1250)
    expect(computeBufferBackoffMs(1, () => 0.5)).toBe(2000)
    expect(computeBufferBackoffMs(10, () => 0.5)).toBe(30_000)

    const backoffs: number[] = []
    const handle = startActiveChapterBuffer({
      chapterKey: 'komiku:2:1',
      source: 'komiku',
      images: [RAW],
      getActiveIndex: () => 0,
      isPriorityWindowSettled: () => true,
      idleDelayMs: 10,
      backoffFn: (n) => {
        const ms = 100 * 2 ** n
        backoffs.push(ms)
        return ms
      },
      isQueueIdleFn: () => true,
      onQueueIdleFn: () => () => {},
    })

    // Attempt 1 returns X-Komiku-Cached: 0 -> NOT marked persisted.
    await vi.advanceTimersByTimeAsync(15)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getBufferedPages('komiku:2:1', 'komiku').has(0)).toBe(false)
    expect(backoffs).toEqual([100])

    // Attempt 2 returns missing header -> still NOT marked persisted, backoff doubles.
    await vi.advanceTimersByTimeAsync(115)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(getBufferedPages('komiku:2:1', 'komiku').has(0)).toBe(false)
    expect(backoffs).toEqual([100, 200])

    // Attempt 3 returns X-Komiku-Cached: 1 -> marked persisted and stops retrying.
    await vi.advanceTimersByTimeAsync(215)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(getBufferedPages('komiku:2:1', 'komiku').has(0)).toBe(true)

    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    handle.stop()
  })

  it('halts immediately on offline and resumes automatically from remaining pages on online', async () => {
    const env = stubInteractiveEnv({ mobile: true, swControlled: true, onLine: true })
    const savedUrls: string[] = []
    let fetchCount = 0
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      fetchCount += 1
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      savedUrls.push(String(url))
      return ackPngResponse('1')
    })
    vi.stubGlobal('fetch', fetchMock)

    const { startActiveChapterBuffer, getBufferedPages } = await import('./chapterOffline')
    const images = Array.from({ length: 4 }, (_, i) => `https://img.komiku.org/ch/${i}.png`)
    const handle = startActiveChapterBuffer({
      chapterKey: 'komiku:3:1',
      source: 'komiku',
      images,
      getActiveIndex: () => 0,
      isPriorityWindowSettled: () => true,
      idleDelayMs: 50,
      isQueueIdleFn: () => true,
      onQueueIdleFn: () => () => {},
    })

    // Buffer first 2 pages.
    await vi.advanceTimersByTimeAsync(110)
    expect(getBufferedPages('komiku:3:1', 'komiku').size).toBe(2)
    const countBeforeOffline = fetchCount

    // Disconnect mid-chapter -> halts immediately with zero further fetches while offline.
    env.setOnline(false)
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchCount).toBe(countBeforeOffline)

    // Reconnect -> automatically resumes and buffers remaining 2 pages without duplicates.
    env.setOnline(true)
    await vi.advanceTimersByTimeAsync(300)
    expect(getBufferedPages('komiku:3:1', 'komiku').size).toBe(4)
    expect(savedUrls.length).toBe(4)
    expect(new Set(savedUrls).size).toBe(4)
    handle.stop()
  })

  it('respects Save-Data (skips background buffer) and hemat mode (uses tier=lite)', async () => {
    stubInteractiveEnv({ mobile: true, saveData: true, swControlled: true })
    const fetchMock = vi.fn(async (_url?: string) => ackPngResponse('1'))
    vi.stubGlobal('fetch', fetchMock)

    const { startActiveChapterBuffer } = await import('./chapterOffline')
    const saveDataHandle = startActiveChapterBuffer({
      chapterKey: 'komiku:4:1',
      source: 'komiku',
      images: [RAW],
      getActiveIndex: () => 0,
      isPriorityWindowSettled: () => true,
      idleDelayMs: 10,
      isQueueIdleFn: () => true,
      onQueueIdleFn: () => () => {},
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(fetchMock).not.toHaveBeenCalled()
    saveDataHandle.stop()

    // Without Save-Data, prefetchMode='hemat' uses lite 480w variant.
    stubInteractiveEnv({ mobile: true, saveData: false, swControlled: true })
    const hematHandle = startActiveChapterBuffer({
      chapterKey: 'komiku:4:2',
      source: 'komiku',
      images: [RAW],
      getActiveIndex: () => 0,
      isPriorityWindowSettled: () => true,
      prefetchMode: 'hemat',
      idleDelayMs: 10,
      isQueueIdleFn: () => true,
      onQueueIdleFn: () => () => {},
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`/img/p.webp?u=${ENC}&w=480&tier=lite`)
    hematHandle.stop()
  })

  it('aborts in-flight fetch immediately on chapter/source switch and starts zero stale fetches', async () => {
    stubInteractiveEnv({ mobile: true, swControlled: true })
    let capturedSignal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { startActiveChapterBuffer, getBufferedPages } = await import('./chapterOffline')
    const ctrl = new AbortController()
    startActiveChapterBuffer({
      chapterKey: 'komiku:5:1',
      source: 'komiku',
      images: [RAW, 'https://img.komiku.org/p/02.png'],
      getActiveIndex: () => 0,
      isPriorityWindowSettled: () => true,
      idleDelayMs: 10,
      signal: ctrl.signal,
      isQueueIdleFn: () => true,
      onQueueIdleFn: () => () => {},
    })

    await vi.advanceTimersByTimeAsync(20)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(capturedSignal?.aborted).toBe(false)

    // Chapter/source changes -> abort controller fires immediately.
    ctrl.abort()
    await flushMicrotasks()
    expect(capturedSignal?.aborted).toBe(true)
    expect(getBufferedPages('komiku:5:1', 'komiku').size).toBe(0)

    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('offline read compatibility across widths (chapterOffline + real sw.js)', () => {
  it('page buffered at mobile w=640 is served offline by sw.js when requested at desktop w=900', async () => {
    const here = join(fileURLToPath(new URL('.', import.meta.url)))
    const root = join(here, '..')
    const swSource = readFileSync(join(root, 'public', 'sw.js'), 'utf8')
      .replace('__SHELL_VERSION__', JSON.stringify('komiku-shell-test'))
      .replace('__PRECACHE_LIST__', '[]')

    const origin = 'https://example.test'
    const store = new Map<string, Response>()
    const keyOf = (input: RequestInfo | URL | string) =>
      typeof input === 'string'
        ? new URL(input, origin).href
        : input instanceof Request
          ? input.url
          : input.href
    const cacheStub = {
      keys: async () => Array.from(store.keys()).map((u) => new Request(u)),
      match: async (input: RequestInfo | URL | string) => store.get(keyOf(input))?.clone(),
      put: async (input: RequestInfo | URL | string, res: Response) => {
        store.set(keyOf(input), res.clone())
      },
      delete: async (input: RequestInfo | URL | string) => store.delete(keyOf(input)),
      add: async () => {},
    }
    const cachesStub = {
      open: async () => cacheStub,
      match: async (input: RequestInfo | URL | string) => cacheStub.match(input),
      keys: async () => ['komiku-img-v5'],
      delete: async () => true,
    }

    let networkOnline = true
    const swListeners: Record<string, ((event: unknown) => void)[]> = {}
    const selfStub = {
      location: { origin },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        ;(swListeners[type] ||= []).push(fn)
      },
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn(), matchAll: vi.fn() },
      registration: {},
    }
    const validWebp = () => {
      const bytes = new Uint8Array(40)
      bytes.set(Buffer.from('RIFF'), 0)
      bytes.set(Buffer.from('WEBPVP8L'), 8)
      const view = new DataView(bytes.buffer)
      view.setUint32(4, 32, true)
      view.setUint32(16, 20, true)
      return bytes
    }
    const upstreamFetch = vi.fn(async () => {
      if (!networkOnline) throw new TypeError('offline')
      return new Response(validWebp(), {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      })
    })
    new Function('self', 'caches', 'fetch', swSource)(selfStub, cachesStub, upstreamFetch)

    const swFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const req = new Request(new URL(input, origin).href, init)
      let responded: Promise<Response> | undefined
      const waiters: Promise<unknown>[] = []
      const event = {
        request: req,
        respondWith: (p: Promise<Response> | Response) => {
          responded = Promise.resolve(p)
        },
        waitUntil: (p: Promise<unknown>) => {
          waiters.push(Promise.resolve(p))
        },
      }
      swListeners.fetch?.[0](event)
      const res = await responded!
      await Promise.allSettled(waiters)
      return res
    }

    // 1. Buffer page at mobile width (640w) through SW using chapterOffline.downloadChapterImages.
    stubInteractiveEnv({ mobile: true, swControlled: true, onLine: true })
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => swFetch(String(url), init)))
    const { downloadChapterImages } = await import('./chapterOffline')
    const result = await downloadChapterImages([RAW], undefined, undefined, { requireCacheAck: true })
    expect(result).toEqual({ ok: 1, fail: 0 })
    expect(upstreamFetch).toHaveBeenCalledTimes(1)

    // 2. Go offline and request the same image at a different width (900w) via SW.
    networkOnline = false
    const offlineRes = await swFetch(`/img/p.webp?u=${ENC}&w=900`)
    expect(offlineRes.ok).toBe(true)
    const bytes = await offlineRes.arrayBuffer()
    const { isImageBytes } = await import('./chapterOffline')
    expect(isImageBytes(bytes)).toBe(true)
  })
})
