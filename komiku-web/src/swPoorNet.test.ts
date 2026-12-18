import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const API = 'komiku-api-v6'
const IMG = 'komiku-img-v5'
const SHELL = 'komiku-shell-test'
const origin = 'https://example.test'
const root = join(__dirname, '..')
const swSource = readFileSync(join(root, 'public', 'sw.js'), 'utf8')
  .replace('__SHELL_VERSION__', JSON.stringify(SHELL))
  .replace('__PRECACHE_LIST__', '[]')

type Stored = { url: string; response: Response }
type CacheStub = {
  keys: () => Promise<Request[]>
  match: (input: RequestInfo | URL | string) => Promise<Response | undefined>
  put: (input: RequestInfo | URL | string, res: Response) => Promise<void>
  delete: (input: RequestInfo | URL | string) => Promise<boolean>
  add: (input: RequestInfo | URL | string) => Promise<void>
}

function makeCache(entries: Stored[] = []): CacheStub {
  const store = new Map<string, Stored>(entries.map((e) => [e.url, e]))
  const keyOf = (input: RequestInfo | URL | string) =>
    typeof input === 'string' ? new URL(input, 'https://example.test').href : input instanceof Request ? input.url : input.href
  return {
    keys: async () => Array.from(store.keys()).map((url) => new Request(url)),
    match: async (input) => store.get(keyOf(input))?.response.clone(),
    put: async (input, res) => { store.set(keyOf(input), { url: keyOf(input), response: res.clone() }) },
    delete: async (input) => store.delete(keyOf(input)),
    add: async () => {},
  }
}

function imageBytes() {
  const bytes = new Uint8Array(40)
  bytes.set(Buffer.from('RIFF'), 0)
  bytes.set(Buffer.from('WEBPVP8L'), 8)
  const view = new DataView(bytes.buffer)
  view.setUint32(4, 32, true)
  view.setUint32(16, 20, true)
  return bytes
}

function image(_url: string, width: number) {
  return new Response(imageBytes(), {
    headers: { 'content-type': 'image/webp', 'x-test-width': String(width) },
  })
}

function imgUrl(page: string, width = 640) {
  return origin + '/img?u=' + encodeURIComponent('https://cdn.example.test/' + page) + '&w=' + width
}

function json(data: unknown, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(data), {
    headers: { 'content-type': 'application/json', ...headers },
  })
}
/** Evaluate the actual SW source with mocked self/caches/fetch. */
async function loadSw(
  caches: Record<string, CacheStub>,
  fetchImpl: (request: Request, init?: RequestInit) => Promise<Response>,
  imgByteLimit?: number,
) {
  const listeners: Record<string, ((event: unknown) => void)[]> = {}
  const selfStub = {
    location: { origin: 'https://example.test' },
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      (listeners[type] ||= []).push(fn)
    },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(), matchAll: vi.fn() },
    registration: {},
  }
  const cachesStub = {
    open: async (name: string) => caches[name] || (caches[name] = makeCache()),
    match: async (input: RequestInfo | URL | string) => {
      for (const cache of Object.values(caches)) {
        const hit = await cache.match(input)
        if (hit) return hit
      }
      return undefined
    },
    keys: async () => Object.keys(caches),
    delete: async (name: string) => delete caches[name],
  }
  const source = imgByteLimit === undefined
    ? swSource
    : swSource.replace('300 * 1024 * 1024', String(imgByteLimit))
  const fn = new Function('self', 'caches', 'fetch', 'setTimeout', 'clearTimeout', source)
  fn(selfStub, cachesStub, fetchImpl, setTimeout, clearTimeout)
  const dispatch = async (type: string, event: Record<string, unknown>) => {
    for (const listener of listeners[type] || []) await listener(event)
  }
  return { dispatch, self: selfStub }
}

function respondWithCapture() {
  let promise: Promise<Response> | undefined
  const lifetime: Promise<unknown>[] = []
  const event = {
    respondWith: (p: Promise<Response>) => { promise = p },
    waitUntil: (p: Promise<unknown>) => { lifetime.push(p) },
  }
  return {
    event,
    result: async (): Promise<Response> => promise!,
    settled: () => Promise.all(lifetime),
    hasResponse: () => promise !== undefined,
  }
}

describe('sw.js poor-network resilience', () => {
  beforeEach(() => { vi.useRealTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('navigation serves cached index.html immediately without waiting for hung fetch', async () => {
    const shell = makeCache([
      { url: 'https://example.test/index.html', response: new Response('shell', { headers: { 'content-type': 'text/html' } }) },
    ])
    let fetchCalled = false
    const { dispatch } = await loadSw({ [SHELL]: shell }, () => {
      fetchCalled = true
      return new Promise(() => {})
    })
    const { event, result } = respondWithCapture()
    const navRequest = new Request('https://example.test/baca/series/1')
    Object.defineProperty(navRequest, 'mode', { value: 'navigate' })
    await dispatch('fetch', {
      request: navRequest,
      ...event,
    })
    const started = Date.now()
    const res = await result()
    expect(Date.now() - started).toBeLessThan(100)
    expect(await res.text()).toBe('shell')
    expect(fetchCalled).toBe(false)
  })

  it('cross-width fallback serves cached w=640 when w=900 fetch fails offline', async () => {
    const u = 'https://cdn.example.test/page1.webp'
    const img = makeCache([
      { url: `https://example.test/img?u=${encodeURIComponent(u)}&w=640`, response: image(u, 640) },
    ])
    const { dispatch } = await loadSw({ [IMG]: img }, () => Promise.reject(new Error('offline')))
    const { event, result } = respondWithCapture()
    await dispatch('fetch', {
      request: new Request(`https://example.test/img?u=${encodeURIComponent(u)}&w=900`),
      ...event,
    })
    const res = await result()
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Komiku-Cached')).toBe('0')
    expect(res.headers.get('x-test-width')).toBe('640')
  })

  it('cross-width fallback can use a tier=lite cached entry', async () => {
    const u = 'https://cdn.example.test/page2.webp'
    const img = makeCache([
      { url: `https://example.test/img?u=${encodeURIComponent(u)}&w=480&tier=lite`, response: image(u, 480) },
    ])
    const { dispatch } = await loadSw({ [IMG]: img }, () => Promise.resolve(new Response('', { status: 503 })))
    const { event, result } = respondWithCapture()
    await dispatch('fetch', {
      request: new Request(`https://example.test/img/p.webp?u=${encodeURIComponent(u)}&w=900`),
      ...event,
    })
    const res = await result()
    expect(res.status).toBe(200)
    expect(res.headers.get('x-test-width')).toBe('480')
  })

  it('serves a known local reader variant without waiting for a hanging network or writing the requested key', async () => {
    const raw = 'signed.webp?token=page%2B1&expires=123'
    const requested = imgUrl(raw, 900) + '&v=2'
    const saved = imgUrl(raw, 640) + '&v=2&tier=lite'
    const img = makeCache([{ url: saved, response: image(saved, 640) }])
    const put = vi.spyOn(img, 'put')
    const network = new Promise<Response>(() => {})
    const fetcher = vi.fn(() => network)
    const { dispatch } = await loadSw({ [IMG]: img }, fetcher)
    const capture = respondWithCapture()
    await dispatch('fetch', { ...capture.event, request: new Request(requested + '&local=1') })
    const response = await capture.result()
    expect(response.headers.get('x-test-width')).toBe('640')
    expect(response.headers.get('X-Komiku-Cached')).toBe('0')
    expect(fetcher).not.toHaveBeenCalled()
    await capture.settled()
    expect(put).not.toHaveBeenCalled()
    expect(await img.match(requested)).toBeUndefined()

    // A later unmarked higher-quality request still fetches its exact URL.
    fetcher.mockResolvedValueOnce(image(requested, 900))
    const later = respondWithCapture()
    await dispatch('fetch', { ...later.event, request: new Request(requested) })
    expect((await later.result()).headers.get('x-test-width')).toBe('900')
    await later.settled()
    expect((await img.match(requested))?.headers.get('x-test-width')).toBe('900')
  })

  it('keeps versions separate and strips the local marker on a network miss', async () => {
    const requested = imgUrl('versioned.webp', 900) + '&v=2'
    const otherVersion = imgUrl('versioned.webp', 640) + '&v=1'
    const img = makeCache([{ url: otherVersion, response: image(otherVersion, 640) }])
    const fetcher = vi.fn(async (_request: Request) => new Response('', { status: 503 }))
    const { dispatch } = await loadSw({ [IMG]: img }, fetcher)
    const capture = respondWithCapture()
    await dispatch('fetch', { ...capture.event, request: new Request(requested + '&local=1') })
    expect((await capture.result()).status).toBe(503)
    expect(fetcher.mock.calls[0][0].url).toBe(requested)
  })

  it('reuses a valid local variant when the worker detects an offline image request', async () => {
    const requested = imgUrl('detected-offline.webp', 900)
    const corrupt = imgUrl('detected-offline.webp', 1280)
    const saved = imgUrl('detected-offline.webp', 480)
    const img = makeCache([
      { url: corrupt, response: new Response('', { headers: { 'content-type': 'image/webp' } }) },
      { url: saved, response: image(saved, 480) },
    ])
    const fetcher = vi.fn(() => new Promise<Response>(() => {}))
    const { dispatch, self } = await loadSw({ [IMG]: img }, fetcher)
    Object.defineProperty(self, 'navigator', { value: { onLine: false } })
    const request = new Request(requested)
    Object.defineProperty(request, 'destination', { value: 'image' })
    const capture = respondWithCapture()
    await dispatch('fetch', { ...capture.event, request })
    expect((await capture.result()).headers.get('x-test-width')).toBe('480')
    expect(fetcher).not.toHaveBeenCalled()
    expect(await img.match(corrupt)).toBeUndefined()
    await capture.settled()
  })

  it.each(['offline save', 'buster'])('bypasses local reuse for a marked %s', async (kind) => {
    const requested = imgUrl('exact.webp', 900)
    const saved = imgUrl('exact.webp', 640)
    const img = makeCache([{ url: saved, response: image(saved, 640) }])
    const fetcher = vi.fn(async (_request: Request, _init?: RequestInit) => image(requested, 900))
    const { dispatch } = await loadSw({ [IMG]: img }, fetcher)
    const capture = respondWithCapture()
    const buster = kind === 'buster' ? '&t=123' : ''
    const headers = kind === 'offline save' ? { 'X-Komik-Offline-Save': '1' } : undefined
    const request = new Request(requested + '&local=1' + buster, { headers })
    await dispatch('fetch', { ...capture.event, request })
    const response = await capture.result()
    expect(response.headers.get('x-test-width')).toBe('900')
    expect(fetcher.mock.calls[0][0].url).toBe(requested + buster)
    if (buster) expect(fetcher.mock.calls[0][1]).toEqual({ cache: 'no-store' })
    else expect(response.headers.get('X-Komiku-Cached')).toBe('1')
    await capture.settled()
  })

  it('hasCachedImage recognizes tier=lite keys on both proxy paths', async () => {
    const raw = 'https://cdn.example.test/cover.webp'
    const script = `${swSource}\n;self.__hasCachedImage = (cache, raw) => hasCachedImage(cache, raw);`
    const selfStub = {
      location: { origin: 'https://example.test' },
      addEventListener: () => {},
      skipWaiting: () => {},
      clients: {},
      registration: {},
    }
    const cachesStub = {
      open: async () => makeCache(),
      keys: async () => [],
      match: async () => undefined,
      delete: async () => true,
    }
    new Function('self', 'caches', 'fetch', 'setTimeout', 'clearTimeout', script)(
      selfStub, cachesStub, () => Promise.reject(new Error('unused')), setTimeout, clearTimeout,
    )
    const cached = makeCache([
      { url: `https://example.test/img?u=${encodeURIComponent(raw)}&w=480&tier=lite`, response: image(raw, 480) },
    ])
    await expect((selfStub as unknown as { __hasCachedImage: (c: CacheStub, r: string) => Promise<boolean> })
      .__hasCachedImage(cached, raw)).resolves.toBe(true)

    const webp = makeCache([
      { url: `https://example.test/img/p.webp?u=${encodeURIComponent(raw)}&w=640&tier=lite`, response: image(raw, 640) },
    ])
    await expect((selfStub as unknown as { __hasCachedImage: (c: CacheStub, r: string) => Promise<boolean> })
      .__hasCachedImage(webp, raw)).resolves.toBe(true)
  })
})

describe('Cache Storage repair', () => {
  it('only removes obsolete Komiku caches on activation', async () => {
    const names = [SHELL, API, IMG, 'other-app-v1', 'komiku-other-v1']
    const obsolete = ['komiku-shell-v1', 'komiku-api-v5', 'komiku-img-v4']
    const buckets = Object.fromEntries([...names, ...obsolete].map((name) => [name, makeCache()]))
    const { dispatch, self } = await loadSw(buckets, () => Promise.reject(new Error('unexpected fetch')))
    const capture = respondWithCapture()
    await dispatch('activate', capture.event)
    await capture.settled()
    expect(Object.keys(buckets)).toEqual(names)
    expect(self.clients.claim).toHaveBeenCalledOnce()
  })

  const badImages = [
    ['403 response', () => new Response(imageBytes(), { status: 403, headers: { 'content-type': 'image/webp' } })],
    ['503 response', () => new Response(imageBytes(), { status: 503, headers: { 'content-type': 'image/webp' } })],
    ['HTML MIME', () => new Response(imageBytes(), { headers: { 'content-type': 'text/html' } })],
    ['HTML as WebP', () => new Response('<html>502 Bad Gateway</html>', { headers: { 'content-type': 'image/webp' } })],
    ['empty WebP', () => new Response('', { headers: { 'content-type': 'image/webp' } })],
    ['bad magic', () => new Response('definitely not an image', { headers: { 'content-type': 'image/webp' } })],
    ['truncated WebP with a valid header', () => new Response(imageBytes().slice(0, 32), { headers: { 'content-type': 'image/webp' } })],
  ] as const

  it.each(badImages)('skips %s in display fetches, explicit saves, and message prefetches', async (_name, badImage) => {
    const img = makeCache()
    const url = imgUrl('bad.webp')
    const put = vi.spyOn(img, 'put')
    const { dispatch } = await loadSw({ [IMG]: img }, async () => badImage())

    for (const strict of [false, true]) {
      const capture = respondWithCapture()
      const headers = strict ? { 'X-Komik-Offline-Save': '1' } : undefined
      await dispatch('fetch', { ...capture.event, request: new Request(url, { headers }) })
      const response = await capture.result()
      await response.arrayBuffer()
      if (strict) expect(response.headers.get('X-Komiku-Cached')).toBe('0')
      await capture.settled()
    }

    const capture = respondWithCapture()
    await dispatch('message', { ...capture.event, data: { type: 'PREFETCH', images: [new URL(url).pathname + new URL(url).search] } })
    await capture.settled()
    expect(put).not.toHaveBeenCalled()
  })

  it('cleans corrupt exact and cross-width hits and tries the next usable width', async () => {
    const corrupt = imgUrl('page.webp', 640)
    const empty = imgUrl('page.webp', 900)
    const usable = imgUrl('page.webp', 480)
    const img = makeCache([
      { url: empty, response: badImages[4][1]() },
      { url: corrupt, response: badImages[6][1]() },
      { url: usable, response: image(usable, 480) },
    ])
    const fetcher = vi.fn(async () => { throw new Error('offline') })
    const { dispatch } = await loadSw({ [IMG]: img }, fetcher)
    const capture = respondWithCapture()
    await dispatch('fetch', { ...capture.event, request: new Request(corrupt) })
    const response = await capture.result()
    expect(response.headers.get('x-test-width')).toBe('480')
    await capture.settled()
    expect(fetcher).toHaveBeenCalledOnce()
    expect(await img.match(corrupt)).toBeUndefined()
    expect(await img.match(empty)).toBeUndefined()
  })

  it('preserves a valid image when a cache-busting retry returns corrupt bytes', async () => {
    const url = imgUrl('page.webp')
    const img = makeCache([{ url, response: image(url, 640) }])
    const { dispatch } = await loadSw({ [IMG]: img }, async () => badImages[6][1]())
    const capture = respondWithCapture()
    const request = new Request(url + '&t=100', { headers: { 'X-Komik-Offline-Save': '1' } })
    await dispatch('fetch', { ...capture.event, request })
    expect((await capture.result()).headers.get('X-Komiku-Cached')).toBe('0')
    await capture.settled()
    expect((await img.match(url))?.headers.get('x-test-width')).toBe('640')
  })

  it('evicts the least recently accessed image under the real byte budget', async () => {
    const [first, second, third] = ['first', 'second', 'third'].map((page) => imgUrl(page))
    const img = makeCache([
      { url: first, response: image(first, 640) },
      { url: second, response: image(second, 640) },
    ])
    const { dispatch } = await loadSw({ [IMG]: img }, async () =>
      new Response(imageBytes(), { headers: { 'content-type': 'image/webp', 'content-length': '1' } }),
    80)
    const hit = respondWithCapture()
    await dispatch('fetch', { ...hit.event, request: new Request(first) })
    expect((await hit.result()).headers.get('X-Komiku-Cached')).toBe('1')
    await hit.settled()

    const miss = respondWithCapture()
    await dispatch('fetch', { ...miss.event, request: new Request(third) })
    expect((await miss.result()).status).toBe(200)
    await miss.settled()
    expect((await img.keys()).map((key) => key.url)).toEqual([first, third])
  })

  it.each([false, true])('retries quota errors once and reports persistence honestly (retry fails: %s)', async (retryFails) => {
    const [first, second, third] = ['first', 'second', 'third'].map((page) => imgUrl(page))
    const img = makeCache([
      { url: first, response: image(first, 640) },
      { url: second, response: image(second, 640) },
    ])
    const hit = respondWithCapture()
    const { dispatch } = await loadSw({ [IMG]: img }, async () => image(third, 640))
    await dispatch('fetch', { ...hit.event, request: new Request(first) })
    await hit.result()
    await hit.settled()

    const originalPut = img.put
    const put = vi.spyOn(img, 'put').mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'))
    if (retryFails) put.mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'))
    put.mockImplementation(originalPut)

    const capture = respondWithCapture()
    const request = new Request(third, { headers: { 'X-Komik-Offline-Save': '1' } })
    await dispatch('fetch', { ...capture.event, request })
    const res = await capture.result()
    expect(res.status).toBe(200)
    expect(await res.arrayBuffer()).toEqual(imageBytes().buffer)
    expect(res.headers.get('X-Komiku-Cached')).toBe(retryFails ? '0' : '1')
    expect(put).toHaveBeenCalledTimes(2)
    expect(await img.match(first)).toBeDefined()
    expect(await img.match(second)).toBeUndefined()
    expect(Boolean(await img.match(third))).toBe(!retryFails)
  })

  it('serves display bytes before storage finishes, even if both quota attempts fail', async () => {
    const url = imgUrl('page.webp')
    const img = makeCache()
    const quota = new DOMException('full', 'QuotaExceededError')
    let rejectPut!: (err: Error) => void
    const put = vi.spyOn(img, 'put')
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPut = reject }))
      .mockRejectedValueOnce(quota)
    const { dispatch } = await loadSw({ [IMG]: img }, async () => image(url, 640))
    const capture = respondWithCapture()
    await dispatch('fetch', { ...capture.event, request: new Request(url) })
    const response = await capture.result()
    expect(response.status).toBe(200)
    expect(await response.arrayBuffer()).toEqual(imageBytes().buffer)
    await vi.waitFor(() => expect(put).toHaveBeenCalledOnce())
    rejectPut(quota)
    await capture.settled()
    expect(put).toHaveBeenCalledTimes(2)
    expect(await img.match(url)).toBeUndefined()
  })

  const badApi = [
    ['upstream 500', () => new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } })],
    ['HTML MIME', () => new Response('{"images":["/panel"]}', { headers: { 'content-type': 'text/html' } })],
    ['malformed JSON', () => new Response('<html>502</html>', { headers: { 'content-type': 'application/json' } })],
    ['missing image list', () => json({ series: 'test' })],
    ['empty image list', () => json({ images: [] })],
    ['invalid image list', () => json({ images: [null, ''] })],
  ] as const

  it.each(badApi)('keeps a good chapter through %s on SWR, forced refresh and message prefetch', async (_name, failure) => {
    const path = '/api/unified/chapter/manga/1'
    const url = origin + path
    const data = { images: ['https://cdn.example.test/panel'], source: 'komiku' }
    const api = makeCache([{ url, response: json(data) }])
    const put = vi.spyOn(api, 'put')
    const { dispatch } = await loadSw({ [API]: api }, async () => failure())

    const warm = respondWithCapture()
    await dispatch('fetch', { ...warm.event, request: new Request(url) })
    expect((await warm.result()).headers.get('X-Komiku-SW-Cache')).toBe('hit')
    await warm.settled()

    const forced = respondWithCapture()
    await dispatch('fetch', { ...forced.event, request: new Request(url + '?refresh=1') })
    await forced.result()
    await forced.settled()

    const message = respondWithCapture()
    await dispatch('message', { ...message.event, data: { type: 'PREFETCH', chapter_url: path } })
    await message.settled()
    expect(put).not.toHaveBeenCalled()
    expect(await (await api.match(url))?.json()).toEqual(data)
  })

  it('returns warm metadata within 50ms and keeps it when the background fetch fails', async () => {
    const url = origin + '/api/unified/catalog'
    const api = makeCache([{ url, response: json({ titles: ['warm'] }) }])
    let rejectFetch!: (err: Error) => void
    const fetcher = vi.fn(() => new Promise<Response>((_resolve, reject) => { rejectFetch = reject }))
    const { dispatch } = await loadSw({ [API]: api }, fetcher)
    const capture = respondWithCapture()
    const started = performance.now()
    await dispatch('fetch', { ...capture.event, request: new Request(url) })
    expect((await capture.result()).headers.get('X-Komiku-SW-Cache')).toBe('hit')
    expect(performance.now() - started).toBeLessThan(50)
    expect(fetcher).toHaveBeenCalledOnce()
    rejectFetch(new Error('offline'))
    await capture.settled()
    expect(await (await api.match(url))?.json()).toEqual({ titles: ['warm'] })
  })

  it.each(['no-store', 'no-cache', 'reload'] as const)(
    'serves an offline chapter with browser cache mode %s and honors explicit refresh',
    async (cache) => {
      const url = origin + '/api/unified/chapter/manga/1?source=kiryuu'
      const chapter = { images: ['/panel'], source: 'kiryuu' }
      const api = makeCache([{ url, response: json(chapter) }])
      const { dispatch } = await loadSw({ [API]: api }, () => Promise.reject(new Error('offline')))

      const reload = respondWithCapture()
      await dispatch('fetch', { ...reload.event, request: new Request(url, { cache }) })
      const response = await reload.result()
      expect(response.headers.get('X-Komiku-SW-Cache')).toBe('hit')
      expect(await response.json()).toEqual(chapter)

      const refresh = respondWithCapture()
      const request = new Request(url, { cache, headers: { 'X-Komik-Bypass-Cache': '1' } })
      await dispatch('fetch', { ...refresh.event, request })
      expect((await refresh.result()).status).toBe(504)
    },
  )

  it.each(['no-store', 'no-cache', 'private'])('skips metadata tagged %s', async (policy) => {
    const url = origin + '/api/unified/catalog'
    const api = makeCache()
    const { dispatch } = await loadSw({ [API]: api }, async () => json({ items: [] }, { 'cache-control': policy }))
    const capture = respondWithCapture()
    await dispatch('fetch', { ...capture.event, request: new Request(url) })
    expect((await capture.result()).status).toBe(200)
    await capture.settled()
    expect(await api.match(url)).toBeUndefined()
  })

  it('stores successful refreshes and prefetches under their source-scoped chapter keys', async () => {
    const path = '/api/unified/chapter/manga/1'
    const url = origin + path
    const a = { images: ['/panel-a'], source: 'komiku' }
    const b = { images: ['/panel-b'], source: 'kiryuu' }
    const api = makeCache([{ url, response: json(a) }])
    const { dispatch } = await loadSw({ [API]: api }, async (req) =>
      json(new URL(req.url).searchParams.get('source') === a.source ? a : b),
    )

    const forced = respondWithCapture()
    await dispatch('fetch', {
      ...forced.event,
      request: new Request(url + '?source=kiryuu&refresh=1'),
    })
    expect(await (await forced.result()).json()).toEqual(b)
    await forced.settled()

    const message = respondWithCapture()
    await dispatch('message', {
      ...message.event,
      data: { type: 'PREFETCH', chapter_url: path + '?source=komiku' },
    })
    await message.settled()

    expect(await (await api.match(url))?.json()).toEqual(a)
    expect(await (await api.match(url + '?source=kiryuu'))?.json()).toEqual(b)
    expect(await (await api.match(url + '?source=komiku'))?.json()).toEqual(a)
  })

  it('stores a valid prefetch under the same canonical image key as offline saves', async () => {
    const canonical = new URL(imgUrl('prefetch.webp'))
    const alias = '/img/p.webp' + canonical.search + '&t=123'
    const img = makeCache()
    const fetcher = vi.fn(async () => image(canonical.href, 640))
    const { dispatch } = await loadSw({ [IMG]: img }, fetcher)
    const message = respondWithCapture()
    await dispatch('message', { ...message.event, data: { type: 'PREFETCH', images: [alias] } })
    await message.settled()

    const capture = respondWithCapture()
    const request = new Request(canonical.href, { headers: { 'X-Komik-Offline-Save': '1' } })
    await dispatch('fetch', { ...capture.event, request })
    expect((await capture.result()).headers.get('X-Komiku-Cached')).toBe('1')
    expect(fetcher).toHaveBeenCalledOnce()
    await capture.settled()
  })

  it('keeps an offline-backed Auto chapter when SWR finds another source', async () => {
    const url = origin + '/api/unified/chapter/manga/1'
    const old = { images: ['https://cdn.example.test/panel-a'], source: 'komiku' }
    const fresh = { images: ['https://cdn.example.test/panel-b'], source: 'kiryuu' }
    const savedImage = imgUrl('panel-a')
    const img = makeCache([{ url: savedImage, response: image(savedImage, 640) }])
    const api = makeCache([{ url, response: json(old) }])
    const { dispatch } = await loadSw({ [IMG]: img, [API]: api }, async () => json(fresh))

    const auto = respondWithCapture()
    await dispatch('fetch', { ...auto.event, request: new Request(url) })
    expect(await (await auto.result()).json()).toEqual(old)
    await auto.settled()
    expect(await (await api.match(url))?.json()).toEqual(old)
    expect(await (await api.match(url + '?source=kiryuu'))?.json()).toEqual(fresh)
  })
  it('skips private requests, cross-origin prefetches, and non-GET requests', async () => {
    const paths = ['user', 'progress', 'read', 'notif', 'push', 'downloads', 'unified/downloads']
      .map((name) => '/api/' + name + '/list')
    const api = makeCache()
    const fetcher = vi.fn(async () => json({ private: true }))
    const { dispatch } = await loadSw({ [API]: api }, fetcher)
    for (const path of paths) {
      const capture = respondWithCapture()
      await dispatch('fetch', { ...capture.event, request: new Request(origin + path) })
      expect(capture.hasResponse()).toBe(false)
    }
    const request = respondWithCapture()
    await dispatch('fetch', {
      ...request.event,
      request: new Request(origin + '/api/unified/catalog', { method: 'POST' }),
    })
    expect(request.hasResponse()).toBe(false)

    const message = respondWithCapture()
    await dispatch('message', {
      ...message.event,
      data: { type: 'PREFETCH', prefetch_urls: [...paths, '//other.test/api/catalog'] },
    })
    await message.settled()
    expect(fetcher).not.toHaveBeenCalled()
    expect(await api.keys()).toEqual([])
  })

  it('skips HTML masquerading as JavaScript in route warming', async () => {
    const shell = makeCache()
    const { dispatch } = await loadSw({ [SHELL]: shell }, async () =>
      new Response('<html>502</html>', { headers: { 'content-type': 'text/javascript' } }),
    )
    const capture = respondWithCapture()
    await dispatch('message', { ...capture.event, data: { type: 'WARM_ROUTES', routes: [origin + '/assets/reader.js'] } })
    await capture.settled()
    expect(await shell.keys()).toEqual([])
  })
})
