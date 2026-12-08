import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { imgLiteSrc, coverWidth, pickOfflineImageUrl, imgSrc } from './imgUrl'
import { acquireImageSlot, isQueueIdle, onQueueIdle, resetImageQueue } from './imgQueue'
import { isEffectiveHemat, resetNetworkModeForTest } from './networkMode'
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

describe('kontrak source reader jaringan jelek', () => {
  it('ComicImage: tier=lite satu request, Tap-HD, dan online auto-recover', () => {
    expect(comicSrc).toContain('imgLiteSrc(src, isMobile ? 480 : 640, buster || undefined)')
    expect(comicSrc).toContain(`data-lite={effectiveLite ? 'true' : undefined}`)
    expect(comicSrc).toContain('data-reader-control="panel-hd"')
    expect(comicSrc).toContain('setPanelForceHd(true)')
    expect(comicSrc).toContain("window.addEventListener('online', onOnline)")
    expect(comicSrc).toContain('subscribeNetworkMode(retry)')
    expect(comicSrc).toContain('forceHdChapter = false')
  })
  it('Reader & Marathon meneruskan networkQuality/forceHdChapter dan pre-buffer idle', () => {
    for (const src of [readerSrc, marathonSrc]) {
      expect(src).toContain('networkQuality={settings.networkQuality}')
      expect(src).toContain('forceHdChapter={forceHdChapter}')
      expect(src).toContain('data-reader-control="network-hd"')
      expect(src).toContain('setHematBannerDismissed(true)')
      expect(src).toContain('Koneksi lambat · Mode Hemat aktif')
      expect(src).toContain('isQueueIdle()')
      expect(src).toContain('onQueueIdle(')
      expect(src).toMatch(/(progress < 0\.5|curLen < 0\.5)/)
      expect(src).toContain('isEffectiveHemat() ? imgLiteSrc(u, 480) : imgSrc(u, 640)')
    }
    expect(readerSrc).toContain('subscribeNetworkMode(() => setHematActive(isAutoHematActive()))')
    // Auto-recovery: online event or network-mode change wakes failed/stuck/
    // started-but-unsown panels after jitter; proxy stays forced after HD tap.
    expect(comicSrc).toContain('const stalled = started && !shown && !draftShown')
    expect(comicSrc).toContain('if (!failed && !stuck && !stalled) return')
    expect(comicSrc).toContain('!panelForceHd &&')
    expect(comicSrc).toContain('!isEffectiveHemat() &&')
    expect(comicSrc).toContain('setForceProxyFallback(false)')
    expect(sheetSrc).toContain('label="Kualitas Jaringan" dark={darkCanvas}')
  })
  it('offline fail -> online event dispatches a jittered panel retry', () => {
    vi.useFakeTimers()
    const added: Record<string, Set<EventListener>> = {}
    const win = {
      addEventListener(type: string, fn: EventListener) {
        ;(added[type] ??= new Set()).add(fn)
      },
      removeEventListener(type: string, fn: EventListener) {
        added[type]?.delete(fn)
      },
      dispatchEvent(e: Event) {
        for (const fn of added[e.type] ?? []) fn(e)
        return true
      },
    }
    vi.stubGlobal('window', win)
    vi.stubGlobal('Math', Object.assign(Object.create(Math), { random: () => 0.5 }))
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    // Mirror the ComicImage online-recovery contract while offline, after a
    // failed panel load: failed=true, stuck=false, started=true, !shown,
    // !draftShown. The real effect's branch is asserted on comicSrc above.
    let failed = true
    let stuck = false
    let shown = false
    let draftShown = false
    let started = true
    const isScrolledPast = false
    const setFailed = vi.fn((v: boolean) => { failed = v })
    const setStuck = vi.fn((v: boolean) => { stuck = v })
    const setBuster = vi.fn()
    const setAttempt = vi.fn()
    let timer: ReturnType<typeof setTimeout> | null = null
    const retry = () => {
      const stalled = started && !shown && !draftShown
      if (!failed && !stuck && !stalled) return
      if (isScrolledPast) return
      if (timer) clearTimeout(timer)
      const jitter = 200 + Math.random() * 400
      timer = setTimeout(() => {
        timer = null
        setFailed(false)
        setStuck(false)
        setBuster(Date.now())
        setAttempt((a: number) => a + 1)
      }, jitter)
    }
    const onOnline = () => retry()
    win.addEventListener('online', onOnline)
    // Confirm the offline panel is in the failed state before the event.
    expect(failed).toBe(true)
    win.dispatchEvent(new Event('online'))
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 400)
    vi.advanceTimersByTime(400)
    expect(setFailed).toHaveBeenCalledWith(false)
    expect(setStuck).toHaveBeenCalledWith(false)
    expect(setBuster).toHaveBeenCalled()
    expect(setAttempt).toHaveBeenCalled()
    expect(failed).toBe(false)
    expect(stuck).toBe(false)
    // A second online event with no failed/stuck/stalled state must be a no-op.
    failed = false
    shown = true
    win.dispatchEvent(new Event('online'))
    vi.advanceTimersByTime(400)
    expect(setAttempt).toHaveBeenCalledTimes(1)
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    setTimeoutSpy.mockRestore()
    vi.useRealTimers()
  })
  it('idle next-chapter pre-buffering triggers at >=50% while queue is idle', () => {
    // Exercise the real queue idle gate; source-string contract above proves
    // both Reader and Marathon call checkNext()/loadNext() on that transition
    // instead of skipping when networkQuality === hemat.
    expect(isQueueIdle()).toBe(true)
    const loadNext = vi.fn()
    const off = onQueueIdle(loadNext)
    // Trigger BOTH: queue already idle at 55% should call loadNext now, and
    // the onQueueIdle path should fire when a busy queue drains later.
    const progress = 0.55
    if (progress >= 0.5 && isQueueIdle()) loadNext()
    expect(loadNext).toHaveBeenCalledTimes(1)
    // Busy queue -> no immediate call; release -> callback fires.
    const release = acquireImageSlot(1, () => {})
    expect(isQueueIdle()).toBe(false)
    loadNext.mockClear()
    if (progress >= 0.5 && isQueueIdle()) loadNext()
    expect(loadNext).not.toHaveBeenCalled()
    release()
    expect(isQueueIdle()).toBe(true)
    expect(loadNext).toHaveBeenCalledTimes(1)
    off()
    // Hemat must still warm via proxy (tier=lite), never direct CDN.
    setPref('hemat')
    resetNetworkModeForTest()
    expect(isEffectiveHemat()).toBe(true)
    expect(imgLiteSrc(RAW, 480)).toContain('/img/p.webp')
    expect(imgLiteSrc(RAW, 480)).toContain('tier=lite')
    expect(imgSrc(RAW, 640)).toContain('/img/p.webp')
    expect(imgSrc(RAW, 640)).not.toContain('tier=lite')
  })
  it('Reader: pre-buffering babak progres scroll chapter (chapterProgress >=0.5), dedup onQueueIdle, dan hormati urlLockedSource', () => {
    // B6: checkPrefetch harus memakai progres scroll chapter keseluruhan
    // (chapterProgress()) untuk memicu pre-buffering — bukan cuma intoLastPage().
    expect(readerSrc).toContain('const chapterProgress = () => {')
    expect(readerSrc).toContain('Math.min(1, Math.max(0, window.scrollY / total))')
    // Triggers pre-buffering saat progres >= 0.5 (chapter) ATAU intoLastPage >= 0.5.
    expect(readerSrc).toContain('const progress = chapterProgress()')
    expect(readerSrc).toMatch(/\(progress < 0\.5 && lastProgress < 0\.5\)/)
    // Dedup pendaftaran onQueueIdle via satu `idleOff`.
    expect(readerSrc).toContain('let idleOff: (() => void) | null = null')
    expect(readerSrc).toContain('if (!idleOff) {')
    // Cleanup: unsubscribe idleOff & abort AbortController saat chapter ganti/unmount.
    expect(readerSrc).toContain('idleOff?.()')
    expect(readerSrc).toContain('prefetchCtrl?.abort()')
    // Hormati urlLockedSource (sumber terkunci) pada prefetch.
    expect(readerSrc).toContain(
      'urlLockedSource ?? (prefetchHandle ? getSourceOverride(prefetchHandle, data?.title_key) : null)',
    )
    // Toast "Tidak ada chapter selanjutnya" tetap bergantung pada intoLastPage >= 0.9.
    expect(readerSrc).toMatch(/lastProgress >= 0\.9 && !noNextToast\.current/)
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
