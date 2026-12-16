import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { imgLiteSrc, coverWidth, pickOfflineImageUrl, imgSrc } from './imgUrl'
import { acquireImageSlot, isQueueIdle, onQueueIdle, resetImageQueue } from './imgQueue'
import { isEffectiveHemat, resetNetworkModeForTest } from './networkMode'
import { observeChapterLookahead, readerPagePriority, schedulePanelRetry, warmChapterPanels } from './readerWindow'
import { READER_SETTINGS_KEY } from './readerSettings'
import comicSrc from './components/ComicImage.tsx?raw'
import readerSrc from './pages/Reader.tsx?raw'
import marathonSrc from './pages/ReaderMarathon.tsx?raw'
import sheetSrc from './components/ReaderSettingsSheet.tsx?raw'
import networkSrc from './networkMode.ts?raw'

const RAW = 'https://img.komiku.org/pages/1.jpg?x=1'
const STORE = new Map<string, string>()
const storage: Storage = {
  get length() { return STORE.size },
  clear: () => STORE.clear(),
  getItem: (k: string) => STORE.get(k) ?? null,
  key: (i: number) => [...STORE.keys()][i] ?? null,
  removeItem: (k: string) => { STORE.delete(k) },
  setItem: (k: string, v: string) => { STORE.set(k, v) },
}
const setPref = (networkQuality: 'auto' | 'hemat' | 'hd') =>
  STORE.set(READER_SETTINGS_KEY, JSON.stringify({ networkQuality }))

beforeEach(() => {
  STORE.clear()
  setPref('hd')
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('navigator', { connection: undefined, onLine: true, addEventListener() {} })
  resetNetworkModeForTest()
  resetImageQueue()
})
afterEach(() => {
  vi.unstubAllGlobals()
  resetNetworkModeForTest()
  resetImageQueue()
})

describe('imgUrl — tier=lite', () => {
  it('imgLiteSrc memakai satu URL proxy dengan tier=lite + buster', () => {
    expect(imgLiteSrc(RAW, 480, 7)).toBe(
      `/img/p.webp?u=${encodeURIComponent(RAW)}&w=480&tier=lite&t=7`,
    )
    expect(imgLiteSrc('https://evil.example/x.jpg')).toBe('https://evil.example/x.jpg')
    expect(imgLiteSrc(null)).toBe('')
  })
  it('coverWidth mengecilkan sampul pada mode hemat', () => {
    setPref('hd'); expect(coverWidth(640)).toBe(640)
    setPref('hemat'); expect(coverWidth(640)).toBe(320)
    expect(coverWidth(320)).toBe(200)
    expect(coverWidth(160)).toBe(160)
  })
  it('pickOfflineImageUrl memilih tier=lite saat hemat, proxy normal saat HD', () => {
    setPref('hemat'); expect(pickOfflineImageUrl(RAW, 390)).toBe(imgLiteSrc(RAW, 480))
    setPref('hd'); expect(pickOfflineImageUrl(RAW, 390)).toBe(imgSrc(RAW, 640))
    expect(pickOfflineImageUrl(RAW, 900)).toBe(imgSrc(RAW, 900))
  })
})

describe('imgQueue — idle transition', () => {
  it('isQueueIdle + onQueueIdle dipanggil sekali per transisi idle', () => {
    expect(isQueueIdle()).toBe(true)
    const fn = vi.fn()
    const off = onQueueIdle(fn)
    const rel = acquireImageSlot(0, () => {})
    expect(isQueueIdle()).toBe(false)
    // Slot aktif ditandai idle lebih dulu supaya transisi berikutnya terhitung.
    rel()
    const waiterRel = acquireImageSlot(1, () => {})
    waiterRel()
    expect(isQueueIdle()).toBe(true)
    expect(fn).toHaveBeenCalledTimes(1)
    off()
    const rel2 = acquireImageSlot(0, () => {})
    rel2()
    expect(fn).toHaveBeenCalledTimes(1)
  })
})

it('queues the visible page before predictions and background work on a slow link', () => {
  vi.stubGlobal('navigator', { connection: { effectiveType: '2g' }, onLine: true })
  const granted: number[] = []
  const acquire = (index: number) => acquireImageSlot(
    readerPagePriority(index, 20, 120),
    () => { granted.push(index) },
  )
  const visible = acquire(20)
  const background = acquire(26)
  const next = acquire(21)
  const lastPrediction = acquire(25)
  expect(granted).toEqual([20])
  visible()
  expect(granted).toEqual([20, 21])
  next()
  expect(granted).toEqual([20, 21, 25])
  lastPrediction()
  expect(granted).toEqual([20, 21, 25, 26])
  background()
})

describe('next-chapter lookahead', () => {
  it('stages metadata before the append threshold and primes only when the visible viewport and queue are clear', async () => {
    let now = 0
    let frame: FrameRequestCallback | undefined
    let gap = false
    const win = Object.assign(new EventTarget(), { scrollY: 1000, innerHeight: 800, innerWidth: 390 })
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }))
    vi.stubGlobal('performance', { now: () => now })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => { frame = undefined })
    const request = vi.fn(async () => [RAW, RAW + '2', RAW + '3'])
    const fetch = vi.fn(async () => new Response('panel'))
    vi.stubGlobal('fetch', fetch)
    const append = vi.fn()
    const runAt = (y: number, time: number) => {
      win.scrollY = y
      now = time
      win.dispatchEvent(new Event('scroll'))
      const callback = frame
      frame = undefined
      callback?.(time)
    }
    const runner = observeChapterLookahead({
      flow: {} as HTMLElement,
      bounds: () => ({ top: -win.scrollY, bottom: 4800 - win.scrollY }),
      paused: () => false,
      hasGap: () => gap,
      request,
      forceHd: false,
      onBoundary: append,
    })
    const release = acquireImageSlot(0, () => {})
    try {
      runAt(1000, 300)
      runAt(1300, 400)
      runAt(1600, 500)
      expect(request).toHaveBeenCalledOnce()
      await vi.waitFor(() => expect(frame).toBeDefined())
      gap = true
      runAt(2000, 600)
      expect(fetch).not.toHaveBeenCalled()
      expect(append).not.toHaveBeenCalled()
      gap = false
      runAt(2350, 700)
      expect(fetch).not.toHaveBeenCalled()
      release()
      runAt(2600, 800)
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
      expect(append).not.toHaveBeenCalled()
      runAt(3000, 900)
      expect(append).toHaveBeenCalledOnce()
      expect(fetch).toHaveBeenCalledOnce()
    } finally {
      release()
      runner.stop()
    }
  })

  it('aborts hidden-tab metadata and ignores a late response before retrying on return', async () => {
    let frame: FrameRequestCallback | undefined
    const doc = Object.assign(new EventTarget(), { hidden: false })
    vi.stubGlobal('window', Object.assign(new EventTarget(), { scrollY: 3200, innerHeight: 800, innerWidth: 390 }))
    vi.stubGlobal('document', doc)
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => { frame = undefined })
    const results: ((urls: string[]) => void)[] = []
    const request = vi.fn((_signal: AbortSignal) => new Promise<string[]>((resolve) => results.push(resolve)))
    const append = vi.fn()
    const runner = observeChapterLookahead({
      flow: {} as HTMLElement,
      bounds: () => ({ top: -3200, bottom: 1600 }),
      paused: () => false,
      hasGap: () => false,
      request,
      forceHd: false,
      onBoundary: append,
    })
    const render = () => {
      const callback = frame
      frame = undefined
      callback?.(0)
    }
    try {
      render()
      expect(request).toHaveBeenCalledOnce()
      doc.hidden = true
      doc.dispatchEvent(new Event('visibilitychange'))
      expect(request.mock.calls[0][0].aborted).toBe(true)
      results[0]([RAW])
      await Promise.resolve()
      render()
      expect(append).not.toHaveBeenCalled()
      doc.hidden = false
      doc.dispatchEvent(new Event('visibilitychange'))
      render()
      expect(request).toHaveBeenCalledTimes(2)
      results[1]([RAW])
      await vi.waitFor(() => expect(frame).toBeDefined())
      render()
      expect(append).toHaveBeenCalledOnce()
    } finally {
      runner.stop()
    }
  })

  it('primes no proxy bytes on Save-Data or for a non-proxyable entry panel', async () => {
    vi.stubGlobal('window', { innerWidth: 390 })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    await warmChapterPanels(['https://unregistered.example/page', RAW], signal, false)
    vi.stubGlobal('navigator', { onLine: true, connection: { saveData: true } })
    await warmChapterPanels([RAW], signal, false)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('kontrak source reader jaringan jelek', () => {
  it('ComicImage: tier=lite satu request, HD otomatis pada panel aktif, dan online auto-recover', () => {
    expect(comicSrc).toContain('width: window.innerWidth <= 520 ? 480 : 640')
    expect(comicSrc).toContain('imgLiteSrc(src, panelLite.width, buster || undefined)')
    expect(comicSrc).toContain("panelLite.local && !buster ? '&local=1' : ''")
    expect(comicSrc).toContain(`data-lite={effectiveLite ? 'true' : undefined}`)
    expect(comicSrc).not.toContain('data-reader-control="panel-hd"')
    expect(comicSrc).toContain("effectiveLite && shown && panelNetworkQuality === 'auto'")
    expect(comicSrc).toContain('active={slotPriority === 0}')
    expect(comicSrc).toContain("window.addEventListener('online', onOnline)")
    expect(comicSrc).toContain('subscribeNetworkMode(() => retry())')
    expect(comicSrc).toContain('forceHdChapter = false')
  })
  it('keeps adaptive quality and gates CDN fallback behind both silent proxy retries', () => {
    for (const src of [readerSrc, marathonSrc]) {
      expect(src).toContain('networkQuality={settings.networkQuality}')
      expect(src).toContain('forceHdChapter={forceHdChapter}')
      expect(src).toContain('data-reader-control="network-hd"')
      expect(src).toContain('setHematBannerDismissed(true)')
      expect(src).toContain('Koneksi lambat · Mode Hemat aktif')
    }
    const failure = comicSrc.slice(comicSrc.indexOf("if (autoRetry < 2)"))
    expect(failure).toMatch(/schedulePanelRetry[\s\S]*return[\s\S]*setDirectFallback\(true\)/)
    expect(comicSrc).toContain('hdFailed && draftShown && !shown && !retryPending')
    expect(comicSrc).toContain('requestActive && panelLite')
    expect(comicSrc).toContain("if (navigator.onLine === false)")
  })

  it('backs off exponentially with jitter and schedules earlier recovery on reconnect', () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const first = vi.fn(), second = vi.fn(), online = vi.fn()
    try {
      schedulePanelRetry(first, 0)
      schedulePanelRetry(second, 1)
      const events = new EventTarget()
      events.addEventListener('online', () => schedulePanelRetry(online, 'online'))
      events.dispatchEvent(new Event('online'))
      vi.advanceTimersByTime(399)
      expect(online).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(online).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(349)
      expect(first).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(first).toHaveBeenCalledOnce()
      expect(second).not.toHaveBeenCalled()
      vi.advanceTimersByTime(750)
      expect(second).toHaveBeenCalledOnce()
    } finally {
      random.mockRestore()
      vi.useRealTimers()
    }
    expect(comicSrc).toContain('const onOnline = () => retry(true)')
    expect(comicSrc).toContain("}, 'online')")
    expect(comicSrc).toContain('setWaitingForOnline(false)')
  })

  it('cancels next-chapter warm work before a queued request starts', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.stubGlobal('window', { innerWidth: 390 })
    const active = acquireImageSlot(0, () => {})
    const controller = new AbortController()
    const warm = warmChapterPanels([RAW], controller.signal, false)
    controller.abort()
    active()
    await warm
    expect(fetch).not.toHaveBeenCalled()
  })

  it('warms a canonical lite URL and cancels its in-flight request on navigation', async () => {
    setPref('hemat')
    resetNetworkModeForTest()
    expect(isEffectiveHemat()).toBe(true)
    vi.stubGlobal('window', { innerWidth: 390 })
    const fetch = vi.fn((_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    }))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    const warm = warmChapterPanels([RAW, RAW], controller.signal, false)
    await Promise.resolve()
    expect(fetch).toHaveBeenCalledExactlyOnceWith(imgLiteSrc(RAW, 480), {
      signal: controller.signal, priority: 'low',
    })
    controller.abort()
    await warm
    expect(fetch).toHaveBeenCalledOnce()
    expect(isQueueIdle()).toBe(true)
  })

  it('sheet menyediakan kontrol Kualitas Jaringan', () => {
    expect(sheetSrc).toContain('aria-label="Kualitas Jaringan"')
    expect(sheetSrc).toContain("onChange({ networkQuality: quality })")
    expect(sheetSrc).toContain("['auto', 'Otomatis']")
    expect(sheetSrc).toContain("['hemat', 'Hemat']")
    expect(sheetSrc).toContain("['hd', 'HD']")
  })
  it('detector memakai ambang yang ditentukan', () => {
    expect(networkSrc).toContain('const API_HEMAT_MS = 2000')
    expect(networkSrc).toContain('const STALL_HEMAT_COUNT = 2')
    expect(networkSrc).toContain('export const AUTO_HEMAT_HOLD_MS = 60_000')
    expect(networkSrc).toContain('const FAST_SAMPLES_TO_RECOVER = 3')
    expect(networkSrc).toContain('const FAST_SAMPLE_MS = 400')
  })
})
