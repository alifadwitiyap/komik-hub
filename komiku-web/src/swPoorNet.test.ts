import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const root = join(__dirname, '..')
const swSource = readFileSync(join(root, 'public', 'sw.js'), 'utf8')
  .replace('__SHELL_VERSION__', JSON.stringify('komiku-shell-test'))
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
    match: async (input) => store.get(keyOf(input))?.response,
    put: async (input, res) => { store.set(keyOf(input), { url: keyOf(input), response: res }) },
    delete: async (input) => store.delete(keyOf(input)),
    add: async () => {},
  }
}

function image(_url: string, width: number) {
  return new Response(`image-${width}`, {
    status: 200,
    headers: { 'content-type': 'image/webp', 'x-test-width': String(width) },
  })
}

/** Evaluate the actual SW source with mocked self/caches/fetch. */
async function loadSw(caches: Record<string, CacheStub>, fetchImpl: (...args: any[]) => unknown) {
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
    delete: async () => true,
  }
  const fn = new Function('self', 'caches', 'fetch', 'setTimeout', 'clearTimeout', swSource)
  fn(selfStub, cachesStub, fetchImpl, setTimeout, clearTimeout)
  const dispatch = async (type: string, event: Record<string, unknown>) => {
    for (const listener of listeners[type] || []) await listener(event)
  }
  return { dispatch, self: selfStub }
}

function respondWithCapture() {
  let promise: Promise<Response> | undefined
  const event = {
    respondWith: (p: Promise<Response>) => { promise = p },
    waitUntil: () => {},
  }
  return { event, result: async (): Promise<Response> => promise! }
}

describe('sw.js poor-network resilience', () => {
  beforeEach(() => { vi.useRealTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('navigation serves cached index.html immediately without waiting for hung fetch', async () => {
    const shell = makeCache([
      { url: 'https://example.test/index.html', response: new Response('shell', { headers: { 'content-type': 'text/html' } }) },
    ])
    let fetchCalled = false
    const { dispatch } = await loadSw({ 'komiku-shell-test': shell }, () => {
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

  it('networkFirst falls back to cache after the 3.5s timeout', async () => {
    vi.useFakeTimers()
    const api = makeCache([
      {
        url: 'https://example.test/api/notif/list',
        response: new Response(JSON.stringify({ unread: 3 }), { headers: { 'content-type': 'application/json' } }),
      },
    ])
    let signal: AbortSignal | undefined
    const { dispatch } = await loadSw({ 'komiku-api-v5': api }, (_req: unknown, init: RequestInit) => {
      signal = init?.signal as AbortSignal
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    })
    const { event, result } = respondWithCapture()
    await dispatch('fetch', {
      request: new Request('https://example.test/api/notif/list'),
      ...event,
    })
    const pending = result()!
    await vi.advanceTimersByTimeAsync(3499)
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const res = await pending
    expect(signal?.aborted).toBe(true)
    expect(await res.json()).toEqual({ unread: 3 })
  })

  it('cross-width fallback serves cached w=640 when w=900 fetch fails offline', async () => {
    const u = 'https://cdn.example.test/page1.webp'
    const img = makeCache([
      { url: `https://example.test/img?u=${encodeURIComponent(u)}&w=640`, response: image(u, 640) },
    ])
    const { dispatch } = await loadSw({ 'komiku-img-v4': img }, () => Promise.reject(new Error('offline')))
    const { event, result } = respondWithCapture()
    await dispatch('fetch', {
      request: new Request(`https://example.test/img?u=${encodeURIComponent(u)}&w=900`),
      ...event,
    })
    const res = await result()
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Komiku-Cached')).toBe('1')
    expect(res.headers.get('x-test-width')).toBe('640')
  })

  it('cross-width fallback can use a tier=lite cached entry', async () => {
    const u = 'https://cdn.example.test/page2.webp'
    const img = makeCache([
      { url: `https://example.test/img?u=${encodeURIComponent(u)}&w=480&tier=lite`, response: image(u, 480) },
    ])
    const { dispatch } = await loadSw({ 'komiku-img-v4': img }, () => Promise.resolve(new Response('', { status: 503 })))
    const { event, result } = respondWithCapture()
    await dispatch('fetch', {
      request: new Request(`https://example.test/img/p.webp?u=${encodeURIComponent(u)}&w=900`),
      ...event,
    })
    const res = await result()
    expect(res.status).toBe(200)
    expect(res.headers.get('x-test-width')).toBe('480')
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
