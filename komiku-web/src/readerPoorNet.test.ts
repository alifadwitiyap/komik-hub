import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { imgLiteSrc, coverWidth, pickOfflineImageUrl, imgSrc } from './imgUrl'
import { acquireImageSlot, isQueueIdle, onQueueIdle, resetImageQueue } from './imgQueue'
import { isEffectiveHemat, resetNetworkModeForTest } from './networkMode'
import { readerPagePriority, schedulePanelRetry, warmChapterPanels } from './readerWindow'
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

describe('kontrak source reader jaringan jelek', () => {
  it('ComicImage: tier=lite satu request, Tap-HD, dan online auto-recover', () => {
    expect(comicSrc).toContain('imgLiteSrc(src, isMobile ? 480 : 640, buster || undefined)')
    expect(comicSrc).toContain(`data-lite={effectiveLite ? 'true' : undefined}`)
    expect(comicSrc).toContain('data-reader-control="panel-hd"')
    expect(comicSrc).toContain('setPanelForceHd(true)')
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
    expect(comicSrc).toContain('requestActive && effectiveLite')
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
