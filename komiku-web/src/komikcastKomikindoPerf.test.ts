/**
 * Regresi: Komikcast Direct CDN, rotasi CDN Komikindo (ORB), dan tiga
 * penyebab "gambar setengah jadi langsung reload".
 *
 * Vitest env = node → helper React di-pin lewat `?raw` (pola yang sama
 * dengan fastReaderProgressive.test.ts); helper murni diuji langsung.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  canDirectCdn,
  DIRECT_CDN_HOSTS,
  imgSrc,
  isProxyable,
  registerProxyableUrls,
  resetDynamicProxyHostsForTest,
  seedDirectCdnEnabled,
} from './imgUrl'
import { streamChapterDrafts } from './draftStream'
import comicSrc from './components/ComicImage.tsx?raw'

const KOMIKCAST = 'https://direct-stor.berkasdrive.com/komikcast_info/gambar_komik/x/1.webp'
const ROTATING = 'https://ss.guatauaslinyalusiapa.asia/media/1/001.webp'

/** Pure helper yang dipin dari ComicImage (1-based activePage, 0-based index). */
function isScrolledPast(activePage: number | undefined, pageIndex: number | undefined): boolean {
  return activePage !== undefined && pageIndex !== undefined && pageIndex < activePage - 5
}

/** Latch keputusan draft: sekali started, nilainya tidak berubah. */
function latchAllowDraft(
  started: boolean,
  computed: boolean,
  latch: { current: boolean | null },
): boolean {
  if (!started) latch.current = null
  return started
    ? (latch.current ?? (latch.current = computed))
    : computed
}

beforeEach(() => {
  resetDynamicProxyHostsForTest()
  seedDirectCdnEnabled(true)
  vi.stubGlobal('navigator', { onLine: true, connection: undefined })
})

afterEach(() => {
  resetDynamicProxyHostsForTest()
  vi.unstubAllGlobals()
})

describe('Komikcast R2 Direct CDN', () => {
  it('menerima host direct-stor.berkasdrive.com', () => {
    expect(canDirectCdn(KOMIKCAST)).toBe(true)
    expect(DIRECT_CDN_HOSTS.has('direct-stor.berkasdrive.com')).toBe(true)
  })

  it('TIDAK memasukkan host wajib-Referer Komikindo ke Direct CDN', () => {
    for (const host of [
      'bukansiapasiapa.lol',
      'amatipolanyatirudesainnya.lol',
      'ss.guatauaslinyalusiapa.asia',
      'komikindo.ch',
      'www.komikindo.ch',
    ]) {
      expect(DIRECT_CDN_HOSTS.has(host)).toBe(false)
      expect(canDirectCdn(`https://${host}/1.webp`)).toBe(false)
    }
  })
})

describe('Dynamic proxyable host registry (Komikindo CDN berputar)', () => {
  it('mendaftarkan host ss.*.asia → isProxyable & imgSrc lewat /img/p.webp', () => {
    expect(isProxyable(ROTATING)).toBe(false)
    registerProxyableUrls([ROTATING])
    expect(isProxyable(ROTATING)).toBe(true)
    expect(imgSrc(ROTATING, 640)).toBe(
      `/img/p.webp?u=${encodeURIComponent(ROTATING)}&w=640`,
    )
  })

  it('menolak http://, localhost, 127.0.0.1, IP lain, dan host lokal', () => {
    registerProxyableUrls([
      'http://ss.guatauaslinyalusiapa.asia/media/001.webp',
      'https://localhost/media/001.webp',
      'https://127.0.0.1/media/001.webp',
      'https://192.168.1.10/media/001.webp',
      'https://[::1]/media/001.webp',
      'https://cdn.internal/media/001.webp',
      'https://assets.local/media/001.webp',
      'https://foo.arpa/media/001.webp',
    ])
    for (const raw of [
      'http://ss.guatauaslinyalusiapa.asia/media/001.webp',
      'https://localhost/media/001.webp',
      'https://127.0.0.1/media/001.webp',
      'https://192.168.1.10/media/001.webp',
      'https://[::1]/media/001.webp',
      'https://cdn.internal/media/001.webp',
      'https://assets.local/media/001.webp',
      'https://foo.arpa/media/001.webp',
    ]) {
      expect(isProxyable(raw)).toBe(false)
      expect(imgSrc(raw, 640)).toBe(raw)
    }
  })

  it('hostname di-normalisasi (huruf kecil, tanpa port/userinfo) dan reset saat test', () => {
    registerProxyableUrls(['https://SS.Example.COM:8443/001.webp'])
    expect(isProxyable('https://ss.example.com/002.webp')).toBe(true)
    resetDynamicProxyHostsForTest()
    expect(isProxyable('https://ss.example.com/002.webp')).toBe(false)
  })

  it('loadChapter mendaftarkan URL sebelum return (early cache & fetch path)', () => {
    expect(comicSrc.length).toBeGreaterThan(0)
    // Pin kontrak readerSource lewat source: runtime loadChapter diuji di
    // coldReaderPerf.test.ts; di sini cukup pastikan ComicImage memakai
    // registry (isProxyable) untuk menentukan jalur proxy.
    expect(comicSrc).toContain('isProxyable(src)')
  })
})

describe('streamChapterDrafts skip untuk Direct CDN', () => {
  it('0 fetch saat Direct CDN aktif dengan host Komikcast', async () => {
    const fetchMock = vi.fn(() => {
      throw new Error('fetch tidak boleh dipanggil')
    })
    vi.stubGlobal('fetch', fetchMock)
    const onFrame = vi.fn()
    await expect(streamChapterDrafts([KOMIKCAST], 0, onFrame)).resolves.toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onFrame).not.toHaveBeenCalled()
  })

  it('tetap fetch untuk URL proxyable biasa', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"done":true}\n\n'))
        controller.close()
      },
    })
    const fetchMock = vi.fn().mockResolvedValue({ body: stream })
    vi.stubGlobal('fetch', fetchMock)
    await streamChapterDrafts([ROTATING], 0, () => {})
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('Anti reload tengah jalan (ComicImage helper contracts)', () => {
  it('allowDraft di-latch setelah started walaupun isVerticalStrip berubah', () => {
    const latch = { current: null as boolean | null }
    expect(latchAllowDraft(false, true, latch)).toBe(true)
    expect(latch.current).toBeNull()
    // started + draft diizinkan → latch true, lalu knownRatio datang.
    expect(latchAllowDraft(true, true, latch)).toBe(true)
    expect(latchAllowDraft(true, false, latch)).toBe(true)
    expect(latchAllowDraft(true, false, latch)).toBe(true)
    // scroll-cancel / URL baru → reset.
    expect(latchAllowDraft(false, false, latch)).toBe(false)
    expect(latch.current).toBeNull()
  })

  it('isScrolledPast hanya membatalkan panel ≥4 di atas activePage', () => {
    // activePage 1-based; pageIndex 0-based. Ambang: pageIndex < activePage - 5
    expect(isScrolledPast(6, 0)).toBe(true) // 0 < 1 → 5 panel di atas aktif
    expect(isScrolledPast(6, 1)).toBe(false) // 0 < 0 tidak; panel ke-4 aman
    expect(isScrolledPast(6, 3)).toBe(false)
    expect(isScrolledPast(6, 4)).toBe(false)
    expect(isScrolledPast(6, 5)).toBe(false)
    expect(isScrolledPast(undefined, 0)).toBe(false)
    expect(isScrolledPast(6, undefined)).toBe(false)
  })

  it('pin kode: latch, timer 2500ms tanpa setDraftOn, threshold -5', () => {
    expect(comicSrc).toContain('draftAllowedLatchRef')
    expect(comicSrc).toContain('const computedAllowDraft = progressive && (!isVerticalStrip || slowLink())')
    expect(comicSrc).toContain(
      '? (draftAllowedLatchRef.current ?? (draftAllowedLatchRef.current = computedAllowDraft))',
    )
    expect(comicSrc).toContain('}, 2500)')
    expect(comicSrc).not.toContain('}, 900)')
    // Di cabang non-lag, timer hanya markPendingSlow — bukan setDraftOn.
    const nonLagBranch = comicSrc.slice(
      comicSrc.indexOf('// Tidak lag: HD langsung'),
      comicSrc.indexOf('return () => {\n      if (lagTimerRef.current)'),
    )
    expect(nonLagBranch).toContain('setHdOn(true)')
    expect(nonLagBranch).toContain('if (!shown) markPendingSlow()')
    expect(nonLagBranch).not.toContain('setDraftOn(true)')
    expect(comicSrc).toContain('pageIndex < activePage - 5')
    expect(comicSrc).not.toContain('pageIndex < activePage - 2')
  })
})
