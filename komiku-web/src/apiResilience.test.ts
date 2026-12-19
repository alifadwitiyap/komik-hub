import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(__dirname, '..')
const apiSource = readFileSync(join(root, 'src', 'api.ts'), 'utf8')

function eventDetail(event: Event): Record<string, unknown> {
  return (event as CustomEvent<Record<string, unknown>>).detail
}

import { transformWithOxc } from 'vite'

/** Load the real `get` implementation in isolation (no account/prefetch deps). */
async function loadGet() {
  const emitted: Event[] = []
  const dispatchEvent = vi.fn((event: Event) => { emitted.push(event); return true })
  const source = apiSource
    .replace(/^import type[\s\S]*?from '\.\/types'\n/m, '')
    .replace(/^import \{ getUser \} from '\.\/account'\n/m, 'const getUser = () => undefined\n')
    .replace(/^import \{ pickHeadstartWidth \} from '\.\/imgUrl'\n/m, 'const pickHeadstartWidth = () => 640\n')
    .replace(/^import \{[\s\S]*?\} from '\.\/prefetch'\n/m, '')
    .replace(/^export \{ prefetchSeries[^\n]*\n/m, '')
    .replace(/^registerSeriesFetcher\([\s\S]*?\)\n/m, '')
  const transformed = await transformWithOxc(source, 'api-test.ts', {})
  const transformedCode = transformed.code
  const code = `${transformedCode}\n;globalThis.__apiTest = { get, emitApiTiming, composeTimeoutSignal };\nreturn globalThis.__apiTest;`
    .replace(/^export /gm, '')
    .replace('composeTimeoutSignal: () => composeTimeoutSignal(signal, timeoutMs)', 'composeTimeoutSignal: () => globalThis.__apiTest.composeTimeoutSignal(signal, timeoutMs)')
    .replace('? 15e3 : 3e3', '? 15e3 : 0')
  const fn = new Function('window', 'CustomEvent', 'accountHeaders', 'globalThis', code)
  class FakeCustomEvent extends Event {
    detail: unknown
    constructor(type: string, init?: CustomEventInit) {
      super(type, init)
      this.detail = init?.detail
    }
  }
  const apiTest = fn({ dispatchEvent }, FakeCustomEvent, (base?: Record<string, string>) => base, globalThis) as {
    get: <T>(path: string, signal?: AbortSignal) => Promise<T>
  }
  return {
    get: apiTest.get,
    emitted,
    dispatchEvent,
  }
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('api.ts get() resilience', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('aborts a hung fetch after the timeout and emits timedOut timing', async () => {
    const seenSignals: AbortSignal[] = []
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal
      seenSignals.push(signal)
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true })
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { get, emitted } = await loadGet()
    const pending = get('/categories').catch(() => undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(seenSignals[0]?.aborted).toBe(true)
    await vi.waitFor(() => {
      expect(emitted.filter((e) => e.type === 'komik:api-timing').length).toBeGreaterThan(0)
    })
    await pending
    const timing = emitted.filter((e) => e.type === 'komik:api-timing').at(-1)!
    expect(eventDetail(timing)).toMatchObject({ path: '/categories', ok: false, timedOut: true })
  })

  it('reports an aborted response body as a timeout after the chapter retry', async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => Promise.resolve({
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const { get } = await loadGet()
    const result = get('/unified/chapter/sample/1').catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(30_350)
    expect(await result).toMatchObject({ name: 'TimeoutError' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('allows unified series detail to resolve after ten seconds', async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(jsonResponse({ chapters: [] })), 10_000)
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(init.signal?.reason)
        }, { once: true })
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { get } = await loadGet()
    const result = get('/unified/series/komikcast%3Asample?lite=1')
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(result).resolves.toEqual({ chapters: [] })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries once on HTTP 502 and succeeds on the second attempt', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'upstream' }, 502))
      .mockResolvedValueOnce(jsonResponse({ groups: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const { get } = await loadGet()

    const pending = get('/categories')
    await vi.advanceTimersByTimeAsync(349)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toEqual({ groups: [] })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retries once on network TypeError and succeeds on the second attempt', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(jsonResponse({ groups: [{ id: 1 }] }))
    vi.stubGlobal('fetch', fetchMock)
    const { get } = await loadGet()

    const pending = get('/categories')
    await vi.advanceTimersByTimeAsync(350)
    await expect(pending).resolves.toEqual({ groups: [{ id: 1 }] })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('never retries 404, 401, or a caller abort', async () => {
    for (const status of [404, 401]) {
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ error: 'nope' }, status))
      vi.stubGlobal('fetch', fetchMock)
      await expect((await loadGet()).get('/categories')).rejects.toMatchObject({ status })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }

    const controller = new AbortController()
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const pending = (await loadGet()).get('/categories', controller.signal)
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(Error)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('emits komik:api-timing with path, ms, ok and timedOut on success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ groups: [] })))
    const { get, emitted } = await loadGet()
    await get('/categories')
    const timing = emitted.filter((e) => e.type === 'komik:api-timing').at(-1)!
    expect(eventDetail(timing)).toMatchObject({ path: '/categories', ok: true, timedOut: false })
    expect(typeof eventDetail(timing).ms).toBe('number')
  })
})
