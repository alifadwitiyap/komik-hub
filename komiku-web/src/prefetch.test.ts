import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  clearPrefetchCache,
  createPrefetchHandlers,
  getPrefetchedSeries,
  PREFETCH_MAX_ENTRIES,
  PREFETCH_TTL_MS,
  prefetchSeries,
  registerSeriesFetcher,
} from './prefetch'

beforeEach(() => {
  vi.resetModules()
  clearPrefetchCache()
  registerSeriesFetcher((handle: string) =>
    Promise.resolve({ manga: { handle } as never, chapters: [] } as never),
  )
  vi.stubGlobal('navigator', { connection: undefined })
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearPrefetchCache()
})

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('prefetch', () => {
  it('prefetchSeries mengisi cache; getPrefetchedSeries mengembalikannya tanpa fetch baru', async () => {
    const p = prefetchSeries('komiku:1')
    expect(p).toBeDefined()
    await p
    const hit = getPrefetchedSeries('komiku:1')
    expect(hit).toBeDefined()
    await expect(hit).resolves.toMatchObject({ manga: { handle: 'komiku:1' } })
  })

  it('dedup in-flight: dua panggilan memakai Promise yang sama', () => {
    const { promise, resolve } = deferred<never>()
    let calls = 0
    registerSeriesFetcher(() => {
      calls++
      return promise
    })
    const a = prefetchSeries('x:1')
    const b = prefetchSeries('x:1')
    expect(a).toBe(b)
    expect(calls).toBe(1)
    resolve({} as never)
  })

  it('shares pending requests without caching partial results', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ pending: ['kiryuu'] })
      .mockResolvedValueOnce({ pending: [] })
    registerSeriesFetcher(fetcher)

    const first = prefetchSeries('komiku:1')
    expect(getPrefetchedSeries('komiku:1')).toBe(first)
    await expect(first).resolves.toEqual({ pending: ['kiryuu'] })
    expect(getPrefetchedSeries('komiku:1')).toBeUndefined()

    await prefetchSeries('komiku:1')
    await expect(getPrefetchedSeries('komiku:1')).resolves.toEqual({ pending: [] })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('kadaluarsa setelah TTL; nilai lama tidak dipakai', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    await prefetchSeries('a:1')
    // Lewati TTL.
    vi.setSystemTime(1_000_000 + PREFETCH_TTL_MS + 1)
    expect(getPrefetchedSeries('a:1')).toBeUndefined()
    vi.useRealTimers()
  })

  it('slowLink aktif → no-op (tidak fetch, tidak cache)', async () => {
    vi.stubGlobal('navigator', { connection: { saveData: true } })
    let calls = 0
    registerSeriesFetcher(() => {
      calls++
      return Promise.resolve({} as never)
    })
    expect(prefetchSeries('a:1')).toBeUndefined()
    expect(calls).toBe(0)
    expect(getPrefetchedSeries('a:1')).toBeUndefined()
  })

  it('cache dibatasi PREFETCH_MAX_ENTRIES (LRU)', async () => {
    for (let i = 0; i < PREFETCH_MAX_ENTRIES + 5; i++) {
      await prefetchSeries(`h:${i}`)
    }
    // 5 paling lama ter-evict; yang baru masih segar.
    expect(getPrefetchedSeries('h:0')).toBeUndefined()
    expect(getPrefetchedSeries(`h:${PREFETCH_MAX_ENTRIES + 4}`)).toBeDefined()
  })

  it('prefetch yang gagal dibuang dari cache', async () => {
    const { promise, reject } = deferred<never>()
    registerSeriesFetcher(() => promise)
    const p = prefetchSeries('b:1')
    reject(new Error('network'))
    await expect(p).rejects.toThrow('network')
    expect(getPrefetchedSeries('b:1')).toBeUndefined()
  })

  it('createPrefetchHandlers: touch langsung prefetch; mouse debounce 80ms', () => {
    vi.useFakeTimers()
    let calls = 0
    registerSeriesFetcher(() => {
      calls++
      return Promise.resolve({} as never)
    })
    const { handlers, dispose } = createPrefetchHandlers('c:1')
    handlers.onTouchStart()
    expect(calls).toBe(1)
    // Handle berbeda supaya cache tidak menekan fetch kedua (dedup).
    const h2 = createPrefetchHandlers('c:2')
    h2.handlers.onPointerEnter({ pointerType: 'mouse' })
    expect(calls).toBe(1) // belum 80ms
    vi.advanceTimersByTime(80)
    expect(calls).toBe(2)
    dispose(); h2.dispose()
    vi.useRealTimers()
  })

  it('pointerLeave membatalkan scheduler mouse sebelum 80ms', () => {
    vi.useFakeTimers()
    let calls = 0
    registerSeriesFetcher(() => {
      calls++
      return Promise.resolve({} as never)
    })
    const h = createPrefetchHandlers('d:1')
    h.handlers.onPointerEnter({ pointerType: 'mouse' })
    h.handlers.onPointerLeave()
    vi.advanceTimersByTime(200)
    expect(calls).toBe(0)
    h.dispose()
    vi.useRealTimers()
  })
})
