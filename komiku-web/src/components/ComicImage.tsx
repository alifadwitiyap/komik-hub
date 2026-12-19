import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  canDirectCdn,
  effectiveSrcSetWidths,
  imgDraftSrc,
  imgLiteSrc,
  imgSrc,
  imgSrcSet,
  imgDirect,
  imgUrl,
  isDirectCdnEnabled,
  isProxyable,
  pickEffectiveWidth,
  pickHeadstartWidth,
  READER_SIZES,
  slowLink,
} from '../imgUrl'
import { getReaderSettings } from '../readerSettings'
import type { NetworkQuality } from './ReaderMenu'
import { subscribeNetworkMode } from '../networkMode'
import { isConstrainedAuto } from '../draftStream'
import {
  acquireHdUpgradeSlot,
  acquireImageSlot,
  isLagMode,
  markPendingSlow,
  recordImageError,
  recordImageSettle,
} from '../imgQueue'
import { aspectOf, rememberAspect } from '../pageMemory'
import { schedulePanelRetry } from '../readerWindow'

/**
 * Gambar dianggap "stuck" (dan layak tombol refresh manual) kalau byte sudah
 * mulai diminta (`started`) tapi belum settle setelah ini. Proses normal di
 * koneksi lambat bebas dicoba ulang dari kontrol di atas panel.
 */
const STUCK_MS = 20000

/**
 * Batas tunggu `img.decode()` saat reveal. WebView lama bisa tidak pernah
 * me-resolve `decode()` walaupun `onLoad` sudah dipanggil; sesudah ini gambar
 * tetap ditampilkan supaya tidak menggantung selamanya.
 */
const DECODE_REVEAL_TIMEOUT_MS = 150

/**
 * Lapisan kontrol halaman DI ATAS overlay tap-tengah reader.
 *
 * Kontrol reader (tombol "Coba lagi", tombol muat ulang melingkar) HARUS
 * dirender lewat portal ke document.body dengan posisi fixed mengikuti kotak
 * halaman. Alasannya stacking-context: kontainer flow reader selalu punya
 * `filter` (kecerahan/perisai malam, lihat useReaderSettings.filterStyle),
 * dan `filter` membentuk stacking-context baru. z-index apa pun di dalamnya
 * (termasuk z-40) tetap DI BAWAH overlay tap-tengah `fixed inset-0 z-10` milik
 * Reader — akibatnya klik pada tombol melingkar jatuh ke overlay dan malah
 * memicu fullscreen (laporan user). Dengan portal, kontrol ikut stacking
 * context akar: z-40 > z-10, jadi kliknya benar-benar mengenai tombol.
 *
 * `pointer-events-none` di lapisan + `pointer-events-auto` di tombol: area
 * halaman selain tombol tetap bisa men-toggle chrome seperti biasa.
 */
/**
 * Cadangan tinggi area chrome reader kalau elemennya belum ada di DOM:
 * toolbar atas ±48px dan footer bawah ±108px.
 */
const CHROME_TOP_PX = 56
const CHROME_BOTTOM_PX = 120

/**
 * Satu listener scroll/resize GLOBAL tingkat modul (passive) yang menyalurkan
 * ke subscriber dalam satu requestAnimationFrame. Sebelumnya tiap
 * `PageControlLayer` memasang `window.addEventListener('scroll'|'resize')`
 * sendiri — dengan banyak kontrol aktif (retry + reload + …) itu berarti banyak
 * listener per halaman. Registry ini menjamin selalu tepat 1 listener global
 * untuk semua instance, apa pun jumlahnya.
 */
type ScrollSubscriber = () => void
const scrollSubscribers = new Set<ScrollSubscriber>()
let globalScrollRaf = 0
let globalScrollInstalled = false

function globalScrollHandler() {
  if (globalScrollRaf) return
  globalScrollRaf = requestAnimationFrame(() => {
    globalScrollRaf = 0
    scrollSubscribers.forEach((cb) => cb())
  })
}

function subscribeScroll(cb: ScrollSubscriber) {
  scrollSubscribers.add(cb)
  if (globalScrollInstalled) return
  globalScrollInstalled = true
  window.addEventListener('scroll', globalScrollHandler, { passive: true })
  window.addEventListener('resize', globalScrollHandler)
}

function unsubscribeScroll(cb: ScrollSubscriber) {
  scrollSubscribers.delete(cb)
  if (scrollSubscribers.size !== 0 || !globalScrollInstalled) return
  globalScrollInstalled = false
  window.removeEventListener('scroll', globalScrollHandler)
  window.removeEventListener('resize', globalScrollHandler)
}

function PageControlLayer({
  targetRef,
  minVisible = 120,
  className,
  children,
}: {
  targetRef: React.RefObject<HTMLDivElement | null>
  /** tinggi area halaman yang harus terlihat agar kontrol ditampilkan */
  minVisible?: number
  className?: string
  children: React.ReactNode
}) {
  // Kotak halaman DIPOTONG ke area baca (viewport minus chrome): kontrol harus
  // selalu berada di bagian halaman yang benar-benar terlihat. Kalau memakai
  // tinggi halaman penuh, tombol di tengah halaman panjang bisa berada di luar
  // layar (tak bisa dipencet) — atau tampak "melayang" di halaman lain.
  const [rect, setRect] = useState<{
    left: number
    top: number
    width: number
    height: number
  } | null>(null)

  // Hitung ulang posisi kontrol. Dipanggil sekali saat mount dan oleh registry
  // scroll/resize global (satu rAF untuk semua subscriber).
  const update = useCallback(() => {
    const el = targetRef.current
    if (!el) {
      setRect((prev) => (prev === null ? prev : null))
      return
    }
    // tinggi chrome dibaca dari DOM supaya safe-area iPhone ikut terhitung
    const toolbar = document.querySelector<HTMLElement>('[data-reader-chrome="toolbar"]')
    const footer = document.querySelector<HTMLElement>('[data-reader-chrome="footer"]')
    // Chrome yang disembunyikan reader (hidden chrome / fullscreen) tidak boleh
    // memotong area kontrol: kalau toolbar/footer masih menyumbang inset,
    // tombol retry bisa terdorong keluar panel (clipping) padahal area itu
    // sebenarnya sudah kosong.
    const topInset = toolbar?.dataset.hidden === 'true' ? 0 : (toolbar?.offsetHeight ?? CHROME_TOP_PX)
    const bottomInset = footer?.dataset.hidden === 'true' ? 0 : (footer?.offsetHeight ?? CHROME_BOTTOM_PX)

    const r = el.getBoundingClientRect()
    const left = Math.max(r.left, 0)
    const top = Math.max(r.top, topInset)
    const right = Math.min(r.right, window.innerWidth)
    const bottom = Math.min(r.bottom, window.innerHeight - bottomInset)
    if (right <= left || bottom - top < Math.min(minVisible, Math.max(44, r.height))) {
      setRect((prev) => (prev === null ? prev : null)) // halaman (hampir) di luar area baca → jangan tampilkan
      return
    }
    const width = right - left
    const height = bottom - top
    setRect((prev) =>
      prev &&
      prev.left === left &&
      prev.top === top &&
      prev.width === width &&
      prev.height === height
        ? prev
        : { left, top, width, height },
    )
  }, [targetRef, minVisible])

  useEffect(() => {
    subscribeScroll(update)
    update()
    return () => unsubscribeScroll(update)
  }, [update])

  if (!rect) return null

  return (
    <div
      className={`pointer-events-none fixed z-40 flex items-center justify-center ${className ?? ''}`}
      style={{
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      }}
    >
      {children}
    </div>
  )
}

function FixedRetry({
  targetRef,
  pageNumber,
  onRetry,
}: {
  targetRef: React.RefObject<HTMLDivElement | null>
  pageNumber: number | undefined
  onRetry: () => void
}) {
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false
  const label = pageNumber
    ? offline
      ? `Offline · Panel ${pageNumber} belum tersimpan`
      : `Panel ${pageNumber} gagal dimuat`
    : offline
      ? 'Offline · Panel belum tersimpan'
      : 'Panel gagal dimuat'
  const inlineLabel = `${label} · Muat ulang`
  return (
    <PageControlLayer
      targetRef={targetRef}
      minVisible={120}
      className="flex-col gap-3 px-4 text-center"
    >
      <div
        role="status"
        aria-label={inlineLabel}
        className="flex flex-wrap items-center justify-center gap-1"
      >
        <p className="rounded-lg bg-black/70 px-3 py-1.5 text-[13px] font-medium text-white">
          {label}
        </p>
        <span aria-hidden="true">{' · '}</span>
        <button
          type="button"
          data-reader-control="page-retry"
          onClick={onRetry}
          className="pointer-events-auto inline-flex min-h-11 items-center justify-center rounded-xl border border-brand-amber/40 bg-zinc-900/90 px-4 text-[13px] font-bold text-brand-amber shadow-md transition-colors hover:bg-zinc-800 active:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
        >
          Muat ulang
        </button>
      </div>
    </PageControlLayer>
  )
}



function HdRetryPill({
  targetRef,
  onRetry,
}: {
  targetRef: React.RefObject<HTMLDivElement | null>
  onRetry: () => void
}) {
  return (
    <PageControlLayer
      targetRef={targetRef}
      minVisible={80}
      className="items-end justify-end px-3 pb-3"
    >
      <button
        type="button"
        data-reader-control="hd-retry"
        aria-label="HD gagal · Coba lagi"
        onClick={onRetry}
        className="pointer-events-auto inline-flex min-h-9 items-center justify-center rounded-full border border-brand-amber/40 bg-zinc-900/90 px-3 text-[12px] font-semibold text-brand-amber shadow-md transition-colors hover:bg-zinc-800 active:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
      >
        HD gagal · Coba lagi
      </button>
    </PageControlLayer>
  )
}

function AutoHdUpgrade({ src, active }: { src: string; active: boolean }) {
  const imageRef = useRef<HTMLImageElement>(null)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const image = imageRef.current
    if (!image || !active || ready) return
    const connection = (navigator as Navigator & { connection?: EventTarget }).connection
    let release: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let finished = false
    let cancelled = false

    const stop = () => {
      clearTimeout(timer)
      release?.()
      release = undefined
      if (!finished) image.removeAttribute('src')
    }
    const canUpgrade = () => navigator.onLine !== false && !isConstrainedAuto('auto')
    const update = () => {
      if (!canUpgrade()) {
        stop()
        return
      }
      if (release || finished) return
      const slot = acquireHdUpgradeSlot(() => {
        // A slot can be granted synchronously, before acquire returns its release function.
        queueMicrotask(() => {
          if (cancelled || release !== slot) return
          if (!canUpgrade()) {
            stop()
            return
          }
          timer = setTimeout(stop, STUCK_MS)
          image.src = imgSrc(src, pickHeadstartWidth())
        })
      })
      release = slot
    }
    const reveal = () => {
      const slot = release
      const show = () => {
        if (cancelled || !slot || release !== slot || !image.naturalWidth) return
        finished = true
        stop()
        setReady(true)
      }
      if (typeof image.decode === 'function') {
        void image.decode().then(show, () => {
          if (release === slot) stop()
        })
      } else {
        show()
      }
    }
    image.addEventListener('load', reveal)
    image.addEventListener('error', stop)
    connection?.addEventListener('change', update)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    const unsubscribe = subscribeNetworkMode(update)
    update()
    return () => {
      cancelled = true
      stop()
      unsubscribe()
      image.removeEventListener('load', reveal)
      image.removeEventListener('error', stop)
      connection?.removeEventListener('change', update)
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [active, ready, src])

  // Overlay the decoded HD image so the readable lite panel stays visible during the upgrade.
  return (
    <img
      ref={imageRef}
      aria-hidden="true"
      alt=""
      decoding="async"
      fetchPriority="low"
      draggable={false}
      data-auto-hd={ready ? 'ready' : ''}
      className={`comic-image-fade pointer-events-none absolute inset-0 z-[2] h-full w-full select-none object-contain ${ready ? 'opacity-100' : 'opacity-0'}`}
    />
  )
}

interface ComicImageProps {
  src: string
  alt: string
  /**
   * true = langsung minta gambar tanpa menunggu jarak scroll (halaman pertama).
   * Selain itu gambar BARU diminta ketika sudah dekat layar (`mountAhead`).
   */
  eager?: boolean
  /** Active (0), predicted (2), or ordinary viewport loading (1). */
  queuePriority?: 0 | 1 | 2
  /**
   * Jarak (px) di luar viewport untuk mulai memuat gambar ini. Ditentukan
   * pemanggil dari preferensi reader (hemat/seimbang/siapkan) + Save-Data.
   */
  mountAhead?: number
  /**
   * Rasio w/h cadangan sebelum rasio asli diketahui (kunjungan pertama).
   * 0,685 = halaman manga khas 900×1314. Dipakai untuk memesan tinggi kotak
   * supaya isi halaman tidak melompat.
   */
  fallbackRatio?: number
  /**
   * Rasio w/h yang sudah Diketahui server (dibaca dari header gambar sebelum
   * decode). Lebih akurat daripada `fallbackRatio`, jadi mengalahkannya saat
   * rasio asli belum terukur. null/undefined = tidak diketahui.
   */
  knownRatio?: number | null
  /** `sizes` untuk srcset; default mengikuti lebar kontainer reader. */
  sizes?: string
  /** index chapter dalam rantai marathon — dipakai hitung progres baca. */
  blockIndex?: number
  /** index halaman dalam chapter — jadi atribut `data-page` untuk pengukuran posisi. */
  pageIndex?: number
  /** Keep adjacent panels below the viewport while the opening panel is unmeasured. */
  reserveViewport?: boolean
  className?: string
  onLoad?: (el: HTMLImageElement, pageIndex?: number) => void
  /**
   * Dipanggil sekali setiap kali gambar BERES diselesaikan — baik termuat
   * (ok=true) maupun gagal (ok=false, chip "Coba lagi" muncul). Beda dari
   * `onLoad` yang hanya menang sisi sukses: pemanggil yang perlu tahu
   * "halaman ini sudah ambil bagian" (mis. gerbang chaining marathon) memakai
   * ini supaya satu gambar rusak tidak menahan rantai selamanya.
   */
  onSettled?: (ok: boolean, pageIndex?: number) => void
  /** Dipanggil saat decode/error menandakan panel gagal (untuk fallback sumber). */
  onFailed?: () => void
  /**
   * Micro-preview silhouette (layer 1): data-url draft kecil, ditampilkan
   * sebagai placeholder siluet blur sebelum gambar asli decode. `undefined`
   * = nonaktif.
   */
  microPreview?: string
  /** Halaman aktif (1-based) di chapter — dipakai scroll-cancel panel yang
   *  sudah terlewati jauh. `undefined` = nonaktif. */
  activePage?: number
  /** Paksa jalur HD penuh untuk seluruh chapter (mis. user pilih "Pakai HD"). */
  forceHdChapter?: boolean
  /** Preferensi kualitas jaringan (opsional; default dibaca dari storage). */
  networkQuality?: NetworkQuality
}

/**
 * Satu halaman manga.
 *
 * TIGA hal yang menentukan "user tidak sadar sedang membaca di koneksi jelek":
 *
 * 1. GAMBAR HANYA DIMINTA SAAT DEKAT LAYAR (IntersectionObserver + rootMargin
 *    `mountAhead`), bukan `loading="lazy"` bawaan. Lazy bawaan Chrome memakai
 *    margin besar (≈1250 px, dan membesar di koneksi lambat), sehingga satu
 *    kunjungan reader langsung meminta 9 gambar / 1,7 MB — halaman yang sedang
 *    dilihat pun ikut antre. Terukur di 400 kbps: halaman 1 tampil 53 detik
 *    dengan lazy bawaan vs 12 detik kalau hanya dia yang diminta.
 *
 *    Dekat layar belum cukup: beberapa halaman bisa "dekat" bersamaan. Karena
 *    itu pemasangan `src` lewat `imgQueue` — halaman pertama langsung jalan,
 *    sisanya menunggu sampai halaman pertama selesai.
 *
 * 2. BYTE DIPOTONG lewat proxy `/img` + `srcset` 480/640/900 (WebP lossy):
 *    −74% / −59% / −14% per halaman. Browser memilih lebar sendiri dari
 *    `sizes`, jadi HP 1x tidak pernah mengunduh 900 px penuh.
 *
 * 3. TINGGI KOTAK DIPESAN sebelum gambar decode (`width`/`height` dari rasio),
 *    termasuk saat rasio asli belum diketahui (kunjungan pertama) → tidak ada
 *    lompatan saat gambar di atas menyusul, posisi baca tidak bergeser.
 *
 * Skeleton tetap `bg-ink-800` + fade-in 200 ms: kotak kosong harus terbaca
 * "sedang memuat", bukan "gagal".
 */
const ComicImage = memo(function ComicImage({
  src,
  alt,
  eager,
  queuePriority,
  mountAhead = 1200,
  fallbackRatio = 0.685,
  knownRatio,
  sizes = READER_SIZES,
  blockIndex,
  pageIndex,
  reserveViewport,
  className,
  onLoad,
  onSettled,
  onFailed,
  microPreview,
  activePage,
  forceHdChapter = false,
  networkQuality,
}: ComicImageProps) {
  // `url` = IDENTITAS halaman (URL CDN asli) — dipakai pageMemory/anchor.
  const url = useMemo(() => imgUrl(src), [src])
  const [failed, setFailed] = useState(false)
  const [shown, setShown] = useState(false)
  /** Draf readable (layer 2) sudah termuat & terpasang. */
  const [draftShown, setDraftShown] = useState(false)
  /** Draf readable sedang diputar (src dipasang). */
  const [draftOn, setDraftOn] = useState(false)
  /** HD (layer 3) sedang diminta (slot upgrade / langsung). */
  const [hdOn, setHdOn] = useState(false)
  /** HD gagal saat draft masih tampil → tawarkan retry ringan tanpa kehilangan draft. */
  const [hdFailed, setHdFailed] = useState(false)
  /** cached decode → tampil instan (tanpa fade 120ms). */
  const [instant, setInstant] = useState(false)
  const [attempt, setAttempt] = useState(0)
  /** 0..3 — jumlah retry otomatis silent sebelum panel dinyatakan gagal. */
  const [autoRetry, setAutoRetry] = useState(0)
  /** true = jalur terakhir mencoba CDN langsung (tanpa proxy `/img`). */
  const [directFallback, setDirectFallback] = useState(false)
  const [waitingForOnline, setWaitingForOnline] = useState(false)
  const [retryPending, setRetryPending] = useState(false)
  /** Timer backoff retry; dibersihkan saat unmount / retry manual. */
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // `stuck` = gambar belum settle dalam `STUCK_MS` sejak byte mulai diminta,
  // padahal bukan gagal. Tombol refresh manual + pelepasan slot antrean
  // mencegah panel lain menunggu panel yang macet selamanya.
  const [stuck, setStuck] = useState(false)
  // `buster` = penanda unik untuk refresh manual; dilekatkan ke src/srcset
  // supaya browser tidak melayani cache rusak (URL berubah).
  const [buster, setBuster] = useState(0)
  // `mounted` = boleh minta byte sekarang. false = skeleton (0 byte).
  const [mounted, setMounted] = useState(false)
  // `started` = slot antrean sudah didapat → `src` dipasang. Beda dari
  // `mounted` (dekat layar): dekat ≠ boleh langsung minta byte.
  const [started, setStarted] = useState(false)
  /** Mode panel DIKUNCI saat `started` berubah true — tidak pernah restart. */
  const [panelLite, setPanelLite] = useState<{ width: 480 | 640; local: boolean } | null>(null)
  const releaseRef = useRef<(() => void) | null>(null)
  const queuedPriorityRef = useRef<0 | 1 | 2 | null>(null)
  const decodeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const decodedLoadRef = useRef<{ image: HTMLImageElement; src: string } | null>(null)
  const hdReleaseRef = useRef<(() => void) | null>(null)
  /** Timer 900ms non-lag → lonjakan lag → aktifkan draft paralel. */
  const lagTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const startedAtRef = useRef(0)
  const [measured, setMeasured] = useState<{ url: string; ratio: number } | null>(null)
  const ref = useRef<HTMLImageElement | null>(null)
  const slotRef = useRef<HTMLDivElement | null>(null)
  // onLoad terbaru tanpa memicu efek ulang tiap render induk
  const onLoadRef = useRef(onLoad)
  onLoadRef.current = onLoad
  const settledRef = useRef(onSettled)
  settledRef.current = onSettled
  const failedCallbackRef = useRef(onFailed)
  failedCallbackRef.current = onFailed

  const measuredRatio = measured?.url === url ? measured.ratio : null
  const rememberedRatio = useMemo(() => aspectOf(url), [url])
  const logRatio = useMemo(
    () => ({ url, ratio: rememberedRatio ?? knownRatio ?? fallbackRatio }),
    [url, rememberedRatio, knownRatio, fallbackRatio],
  )
  // rasio w/h: hasil decode terbaru → memori kunjungan lalu → dimensi yang
  // dibaca server (header, sebelum decode) → cadangan. Semakin kiri, semakin
  // akurat; halaman yang sudah pernah dibaca selalu menang.
  const ratio = measuredRatio ?? logRatio.ratio
  const ratioKnown = measuredRatio !== null || rememberedRatio != null || knownRatio != null
  const initialMinHeight = reserveViewport && !ratioKnown ? '100dvh' : undefined
  const isVerticalStrip = ratioKnown && ratio < 0.45
  const isScrolledPast =
    activePage !== undefined &&
    pageIndex !== undefined &&
    pageIndex < activePage - 5
  const slotPriority = queuePriority ?? (eager ? (pageIndex ? 2 : 0) : 1)
  const nearViewport = slotPriority !== 1
  const panelNumber = pageIndex === undefined ? undefined : pageIndex + 1
  const loadingLabel = panelNumber ? `Memuat panel ${panelNumber}...` : 'Memuat panel...'
  // Reader ambil gambar lewat proxy `/img` (same-origin). Ini membuat r
  // display = URL cache offline (`downloadChapterImages` juga menyimpan via
  // `imgSrc`), jadi byte yang di-unduh offline benar-benar dipakai saat baca
  // offline. Tradeoff vs CDN-langsung: server decode/encode gambar (beban CPU
  // VPS naik, kuota data user naik ~3-4×) — pilihan desain Q21 sekarang
  // dibalik demi fitur offline berfungsi.
  /** Mode progresif aktif hanya saat online + host proxyable + belum fallback. */
  const offline =
    typeof navigator !== 'undefined' && navigator.onLine === false
  const readerSettings = useMemo(() => getReaderSettings(), [])
  const progressive = !offline && !directFallback && isProxyable(src)
  const panelNetworkQuality: NetworkQuality =
    networkQuality ?? readerSettings.networkQuality ?? 'auto'
  const forceHd = forceHdChapter || panelNetworkQuality === 'hd'
  const litePolicyRef = useRef({ forceHd, quality: panelNetworkQuality })
  litePolicyRef.current = { forceHd, quality: panelNetworkQuality }
  const effectiveLite = started && panelLite !== null
  const requestActive = started && !stuck && !failed && !retryPending && !waitingForOnline
  // Payload SSE bisa berupa base64 mentah (server lama) ATAU data-url.
  // Normalisasi di sini = pertahanan terakhir: tanpa prefix `data:` browser
  // mengira `UklGR...` sebagai path relatif dan membanjiri GET /baca/... .
  const safeMicroSrc = microPreview
    ? microPreview.startsWith('data:')
      ? microPreview
      : `data:image/webp;base64,${microPreview}`
    : ''
  /**
   * Latch lagMode SEKALI saat HD menyala. Tanpa ini, `recordImageSettle`
   * dari panel lain bisa mengubah isLagMode() di tengah unduhan dan React
   * mengganti `srcSet` 1280w → 640w = dua unduhan untuk satu panel.
   */
  const hdLagLatchRef = useRef<boolean | null>(null)
  useEffect(() => {
    if (hdOn) {
      if (hdLagLatchRef.current === null) hdLagLatchRef.current = isLagMode()
    } else {
      hdLagLatchRef.current = null
    }
  }, [hdOn])
  // Selama draft dipakai, srcset HD dibatasi 480/640 agar HP DPR=3 tidak
  // menarik 1280w saat lag; setelah HD tiba kandidat normal kembali.
  const lagMode = hdOn
    ? (hdLagLatchRef.current ?? (hdLagLatchRef.current = isLagMode()))
    : isLagMode()
  const rawSrcSetWidths = effectiveSrcSetWidths(lagMode)
  const srcSetWidths = useMemo(() => {
    // HP (≤520px CSS) DPR=3 sudah tajam di 640w (~1,6–1,8× CSS, WebP Lanczos3)
    // tapi 1280w ~2,5× lebih berat di server & kuota. Tablet/desktop tak berubah.
    return typeof window !== 'undefined' && window.innerWidth <= 520
      ? rawSrcSetWidths.filter((w) => w <= 640)
      : rawSrcSetWidths
  }, [rawSrcSetWidths])
  const srcSet = useMemo(
    () =>
      started && !effectiveLite && !directFallback
        ? imgSrcSet(src, srcSetWidths, buster || undefined)
        : undefined,
    [started, effectiveLite, directFallback, src, srcSetWidths, buster],
  )
  // LQIP dinonaktifkan: kotak mengunci `aspectRatio` (0 CLS) dan memakai satu
  // shimmer ringan berbasis transform/opacity. Meminta `/img?...w=96`
  // bersamaan gambar utama menggandakan request HTTP + tulisan cache SW, dan
  // memaksa blur(12px)+pulse+shimmer bekerja sekaligus di tiap halaman.

  // chapter berganti → reset state gambar
  useEffect(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    if (lagTimerRef.current) {
      clearTimeout(lagTimerRef.current)
      lagTimerRef.current = null
    }
    hdReleaseRef.current?.()
    hdReleaseRef.current = null
    hdLagLatchRef.current = null
    // Latch draft_url baru ikut reset saat chapter/URL berganti.
    draftAllowedLatchRef.current = null
    setFailed(false)
    setShown(false)
    setDraftShown(false)
    setDraftOn(false)
    setHdOn(false)
    setHdFailed(false)
    setInstant(false)
    setStuck(false)
    setBuster(0)
    setAutoRetry(0)
    setDirectFallback(false)
    setWaitingForOnline(false)
    setRetryPending(false)
    setPanelLite(null)
    setMounted(false)
    setStarted(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])

  useLayoutEffect(() => () => {
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
    retryTimerRef.current = null
    if (decodeTimerRef.current) clearTimeout(decodeTimerRef.current)
    decodeTimerRef.current = null
    decodedLoadRef.current = null
    if (lagTimerRef.current) clearTimeout(lagTimerRef.current)
    hdReleaseRef.current?.()
  }, [url, attempt])

  const restart = useCallback(() => {
    setStarted(false)
    setStuck(false)
    setRetryPending(false)
    setAttempt((value) => value + 1)
  }, [])

  // --- kapan boleh mulai meminta byte? -----------------------------------
  // Eager: langsung. Selain itu: begitu masuk jendela `mountAhead` px.
  // Tanpa IntersectionObserver (browser tua) → langsung, jangan sampai kosong.
  useEffect(() => {
    if (mounted) return
    if (typeof IntersectionObserver === 'undefined') {
      setMounted(true)
      return
    }
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setMounted(true)
          io.disconnect()
        }
      },
      { rootMargin: `${mountAhead}px 0px` },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [mounted, mountAhead, attempt])

  // --- timer "stuck": byte sudah diminta tapi belum settle → refresh manual --
  // Menandai panel hung SEKALIGUS melepas slot baca/HD. Tanpa pelepasan ini,
  // panel yang macet bisa menahan konkurensi antrean tanpa batas waktu.
  // Setiap kali `attempt` naik timer restart, jadi refresh manual memberi
  // jendela penuh lagi.
  useEffect(() => {
    if (!started || shown || (draftShown && !hdOn) || failed || retryPending || waitingForOnline) {
      setStuck(false)
      return
    }
    const t = setTimeout(() => {
      releaseRef.current?.()
      hdReleaseRef.current?.()
      recordImageError()
      if (draftShown) {
        setHdOn(false)
        setHdFailed(true)
      } else {
        setStuck(true)
        failedCallbackRef.current?.()
        settledRef.current?.(false, pageIndex)
      }
    }, STUCK_MS)
    return () => clearTimeout(t)
  }, [started, shown, draftShown, hdOn, failed, retryPending, waitingForOnline, attempt, pageIndex])

  useLayoutEffect(() => () => {
    releaseRef.current?.()
    releaseRef.current = null
    queuedPriorityRef.current = null
  }, [url, attempt, isScrolledPast])

  useEffect(() => {
    if (started || shown || isScrolledPast || failed || waitingForOnline) return
    if ((!mounted && !nearViewport) || queuedPriorityRef.current !== slotPriority) {
      releaseRef.current?.()
      releaseRef.current = null
      queuedPriorityRef.current = null
    }
    if ((!mounted && !nearViewport) || releaseRef.current) return
    queuedPriorityRef.current = slotPriority
    releaseRef.current = acquireImageSlot(slotPriority, () => {
      startedAtRef.current = performance.now()
      const { forceHd, quality } = litePolicyRef.current
      const constrainedAuto = isConstrainedAuto(quality)
      // Read live network hints at slot grant, then keep tier, width and the
      // SW opt-in stable for this request through decode and display.
      const useLite = navigator.onLine !== false && !forceHd && !directFallback &&
        isProxyable(src) && (quality === 'hemat' || constrainedAuto)
      setPanelLite(useLite ? { width: window.innerWidth <= 520 ? 480 : 640, local: constrainedAuto } : null)
      setStarted(true)
    }, { directCdn: directFallback })
  }, [mounted, nearViewport, started, shown, isScrolledPast, failed, waitingForOnline, slotPriority, attempt, url, directFallback])

  /**
   * Layer 2 URL: draf readable ~10 KB dari proxy `/img?...tier=draft`.
   * Strip vertikal (webtoon) non-2G melewatkan draft agar tidak ada beban ganda.
   *
   * LATCH: sekali `started` (byte mulai diminta), keputusan draft dikunci.
   * `knownRatio` bisa datang di tengah unduhan (header SSE/dimensi) dan
   * mengubah `isVerticalStrip` false→true; tanpa latch, `draftUrl` berubah
   * dari `...&tier=draft` menjadi '' → <img> draft di-unmount dan useEffect
   * progresif `[started, progressive, draftUrl, attempt]` jalan lagi = HD
   * di-restart ("gambar setengah jadi malah langsung ke reload").
   */
  const draftAllowedLatchRef = useRef<boolean | null>(null)
  const computedAllowDraft = progressive && (!isVerticalStrip || slowLink()) && !forceHd
  if (!started) draftAllowedLatchRef.current = null
  const allowDraft = started
    ? (draftAllowedLatchRef.current ?? (draftAllowedLatchRef.current = computedAllowDraft))
    : computedAllowDraft
  const draftUrl = useMemo(
    () => (allowDraft || draftShown ? imgDraftSrc(src, 380) : ''),
    [allowDraft, draftShown, src],
  )

  // --- Layer 2 → Layer 3: progressive flow -------------------------------
  // `started` (slot baca sudah didapat) → mulai draft dulu kalau lag, HD via
  // slot khusus; kalau tidak lag, HD langsung + timer 900ms jaga lonjakan lag.
  useEffect(() => {
    if (!started) return
    // Lite dipasang lebih dulu. AutoHdUpgrade menangani pemulihan koneksi
    // secara terpisah setelah gambar ini tampil.
    if (effectiveLite) {
      setDraftOn(false)
      setHdOn(false)
      return
    }
    // Non-progressive (offline / non-allowlist / directFallback): lewati
    // draft, muat HD langsung (kontrak SW offline utuh).
    if (!progressive || !draftUrl) {
      setHdOn(true)
      return
    }
    if (shown) {
      setHdOn(true)
      setHdFailed(false)
      return
    }

    if (isLagMode()) {
      // Lag sejak awal: pasang draft SEKARANG.
      setDraftOn(true)
      // eslint-disable-next-line react-hooks/exhaustive-deps
    } else {
      // Tidak lag: HD langsung dipasang (slot sudah didapat). Timer lama
      // 900ms dulu menyalakan draft saat HD masih in-flight, sehingga
      // <img> bertukar dan unduhan HD ikut restart. Sekarang timer hanya
      // menandai pendingSlow untuk PANEL BERIKUTNYA (draft-first), tanpa
      // mengubah panel yang sedang mengunduh.
      setHdOn(true)
      if (lagTimerRef.current) clearTimeout(lagTimerRef.current)
      lagTimerRef.current = setTimeout(() => {
        lagTimerRef.current = null
        if (!shown) markPendingSlow()
      }, 2500)
    }
    return () => {
      if (lagTimerRef.current) {
        clearTimeout(lagTimerRef.current)
        lagTimerRef.current = null
      }
    }
    // `shown` sengaja tidak jadi dependensi (timer membacanya dari closure)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, progressive, draftUrl, attempt, effectiveLite])

  useEffect(() => {
    const retry = (online = false) => {
      if (isScrolledPast || navigator.onLine === false) return
      // Network quality changes should only recover a gap after a failure.
      if (!online && !failed && !waitingForOnline) return
      const interrupted = online && started && !shown && (!draftShown || hdOn)
      if (!interrupted && !failed && !stuck && !hdFailed && !waitingForOnline && !retryTimerRef.current) return
      if (retryTimerRef.current) {
        if (!online) return
        clearTimeout(retryTimerRef.current)
      }
      setRetryPending(true)
      retryTimerRef.current = schedulePanelRetry(() => {
        retryTimerRef.current = null
        setFailed(false)
        setHdFailed(false)
        setWaitingForOnline(false)
        setAutoRetry(0)
        setDirectFallback(false)
        restart()
      }, 'online')
    }
    const onOnline = () => retry(true)
    window.addEventListener('online', onOnline)
    const unsubscribe = subscribeNetworkMode(() => retry())
    if (waitingForOnline) retry()
    return () => {
      window.removeEventListener('online', onOnline)
      unsubscribe()
    }
  }, [failed, stuck, hdFailed, waitingForOnline, isScrolledPast, started, shown, draftShown, hdOn, restart])

  useEffect(() => {
    if (!started || !progressive || !draftOn || !isLagMode() || effectiveLite) return
    if (hdOn && hdReleaseRef.current) return
    const release = nearViewport
      ? acquireHdUpgradeSlot(() => setHdOn(true), true)
      : acquireHdUpgradeSlot(() => setHdOn(true))
    hdReleaseRef.current = release
    return () => {
      release()
      if (hdReleaseRef.current === release) hdReleaseRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, progressive, draftOn, attempt])

  // --- Scroll-cancel: panel terlewat jauh & belum decode → lepas slot ------
  useEffect(() => {
    if (!isScrolledPast || shown || draftShown) return
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
      setRetryPending(false)
    }
    if (started) {
      setStarted(false)
    }
  }, [isScrolledPast, started, shown, draftShown])

  // HD sudah crossfade di atas draft → lepas draft setelah transisi (150ms).
  useEffect(() => {
    if (!shown || !draftOn) return
    const t = setTimeout(() => setDraftOn(false), 150)
    return () => clearTimeout(t)
  }, [shown, draftOn])

  /**
   * Selesai (sukses ATAU gagal) → lepas slot, halaman berikutnya jalan.
   * `ok=false` (error 403/502) TIDAK boleh dilaporkan sebagai "settle cepat":
   * kalau tidak, error instan disangka jaringan cepat dan antrean membuka
   * 6 slot sekaligus saat CDN sedang bermasalah.
   */
  function settle(ok = true) {
    if (lagTimerRef.current) {
      clearTimeout(lagTimerRef.current)
      lagTimerRef.current = null
    }
    hdReleaseRef.current?.()
    hdReleaseRef.current = null
    if (startedAtRef.current) {
      if (ok) recordImageSettle(performance.now() - startedAtRef.current)
      startedAtRef.current = 0
    }
    releaseRef.current?.()
  }

  function finishLoad(el: HTMLImageElement, cached = false) {
    if (!el.naturalWidth || !el.naturalHeight) return
    if (decodedLoadRef.current?.image === el && decodedLoadRef.current.src === el.currentSrc) return
    const load = { image: el, src: el.currentSrc }
    decodedLoadRef.current = load
    settle()
    if (cached) setInstant(true)
    rememberAspect(url, el.naturalWidth, el.naturalHeight)
    setMeasured({ url, ratio: el.naturalWidth / el.naturalHeight })
    const reveal = () => {
      if (decodedLoadRef.current !== load || ref.current !== el) return
      if (decodeTimerRef.current) clearTimeout(decodeTimerRef.current)
      decodeTimerRef.current = null
      setShown(true)
    }
    if (decodeTimerRef.current) clearTimeout(decodeTimerRef.current)
    if (typeof el.decode === 'function') {
      decodeTimerRef.current = setTimeout(reveal, DECODE_REVEAL_TIMEOUT_MS)
      void el.decode().then(reveal, reveal)
    } else {
      reveal()
    }
    onLoadRef.current?.(el, pageIndex)
    settledRef.current?.(true, pageIndex)
  }

  // A cached image can complete before its load event reaches React.
  useEffect(() => {
    if (!requestActive || (!effectiveLite && !hdOn)) return
    const el = ref.current
    if (el && el.complete && el.naturalWidth > 0) finishLoad(el, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, attempt, requestActive, hdOn, effectiveLite])

  if (failed && !retryPending) {
    // P2: jangan biarkan permukaan putih polos meski gambar gagal dimuat.
    // Latar zinc yang sama dengan skeleton normal (holder non-failed), plus
    // aspectRatio agar tinggi halaman tetap terjaga. Badge/tombol retry tetap
    // dirender lewat portal seperti sebelumnya.
    return (
      <div
        ref={slotRef}
        className="reader-panel-failed relative w-full overflow-hidden bg-zinc-200/60 dark:bg-zinc-800/40"
        style={{ aspectRatio: String(ratio), minHeight: initialMinHeight ?? (ratioKnown ? 0 : 180) }}
      >
        {createPortal(
          <FixedRetry
            targetRef={slotRef}
            pageNumber={pageIndex === undefined ? undefined : pageIndex + 1}
            onRetry={() => {
              // Retry HANYA gambar ini: keluar dari tampilan gagal, ganti
              // kunci <img> + buster cache, dan minta slot baru. Tidak
              // menyentuh state chapter/scroll/pages.
              if (retryTimerRef.current) {
                clearTimeout(retryTimerRef.current)
                retryTimerRef.current = null
              }
              setFailed(false)
              setBuster(Date.now())
              setAutoRetry(0)
              setDirectFallback(false)
              restart()
            }}
          />,
          document.body,
        )}
      </div>
    )
  }

  return (
    // Holder saat `!shown` diberi latar subtle (zinc) + pulse shimmer CSS
    // murni supaya kotak terbaca "sedang memuat", bukan layar putih kosong.
    // Begitu gambar decode (`shown`), bg/pulse lepas dan <img> crossfade
    // masuk. Kotak tetap memesan tinggi lewat atribut width/height <img>,
    // jadi tidak ada layout shift.
    <div
      ref={slotRef}
      // P2 a11y: kunci rasio sejak awal (walaupun gambar belum `shown`)
      // supaya kotak skeleton memesan tinggi yang sama dengan gambar final
      // — tidak ada layout-shift saat decode maupun saat retry.
      style={{ aspectRatio: String(ratio), minHeight: initialMinHeight }}
      className={`relative w-full overflow-hidden ${
        !shown && !ratioKnown && !safeMicroSrc && !draftShown ? 'reader-panel-skeleton' : ''
      } ${
        shown || safeMicroSrc || draftShown
          ? ''
          : 'motion-reduce:animate-none bg-zinc-200/60 dark:bg-zinc-800/40'
      }`}
    >
      {/** Layer 1 — Micro-Preview silhouette: blur-2px data-url dari server.
          Ditampilkan SEGERA saat `microPreview` tiba, sebelum byte draft/HD. */}
      {safeMicroSrc && !shown && (
        <img
          aria-hidden="true"
          src={safeMicroSrc}
          alt=""
          className="pointer-events-none absolute inset-0 h-full w-full object-cover blur-[2px] scale-[1.01] select-none"
          draggable={false}
        />
      )}
      {/** Skeleton anti-CLS: satu indikator ringan ber-GPU (transform/opacity)
          dari `.skeleton-shimmer`. Tidak ada `animate-pulse` + `blur-md`
          bersamaan lagi — shimmer saja, dan CSS mematikannya saat
          prefers-reduced-motion. `comic-image-fade` transisi opacity 120ms
          dari index.css (0ms saat reduced-motion). */}
      <div
        aria-hidden="true"
        data-reader-skeleton=""
        className={`skeleton-shimmer comic-image-fade pointer-events-none absolute inset-0 ${
          shown || safeMicroSrc || draftShown ? 'opacity-0' : 'opacity-100'
        }`}
      />
      {!shown && !ratioKnown && !safeMicroSrc && !draftShown && (
        <span className="reader-panel-skeleton-label" role="status">
          {loadingLabel}
        </span>
      )}
      {/** Layer 2 — Readable Draft: ~10 KB WebP `tier=draft`, dipasang lebih
          dulu saat lag. `settle()` dilepas segera supaya panel berikutnya bisa
          lanjut mengambil draftnya. */}
      {draftOn && !shown && (draftShown || (requestActive && progressive && !isScrolledPast)) && draftUrl && (
        <img
          aria-hidden="true"
          src={draftUrl}
          alt=""
          referrerPolicy="no-referrer"
          decoding="async"
          className="comic-image-fade pointer-events-none absolute inset-0 h-full w-full object-cover select-none"
          style={{ opacity: draftShown ? 1 : 0 }}
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget
            if (!ratioKnown && naturalWidth > 0 && naturalHeight > 0) {
              setMeasured({ url, ratio: naturalWidth / naturalHeight })
            }
            // Draft 12 KB readable sudah di layar: TIDAK memanggil settle()
            // — kalau dipanggil, recordImageSettle(150ms) menempel bendera
            // pendingSlow=false dan imgQueue membuka 6 slot untuk 1280w HD.
            setDraftShown(true)
            releaseRef.current?.()
            settledRef.current?.(true, pageIndex)
          }}
          onError={() => {
            // Draft layer-2 gagal (403/502/expired URL): jangan tunggu STUCK_MS
            // (20 detik) — langsung nyalakan HD supaya panel tetap bisa tampil.
            setDraftOn(false)
            setHdOn(true)
          }}
          draggable={false}
        />
      )}
      {/** LQIP sudah dinonaktifkan (lihat `const lqip`): satu permintaan
          `/img` per halaman, shimmer ringan sebagai ganti thumbnail blur. */}
      {/**
       * Tombol "muat ulang" melingkar — sengaja LEWAT PORTAL (bukan absolute
       * di dalam halaman) supaya tidak tertimpa overlay tap-tengah reader.
       * Lihat PageControlLayer di atas. Tombol ini HANYA me-refresh gambar;
       * tidak pernah menyentuh fullscreen.
       */}
      {stuck && !retryPending &&
        createPortal(
          <PageControlLayer targetRef={slotRef}>
            <button
              type="button"
              data-reader-control="page-reload"
              aria-label="Muat ulang halaman ini"
              title="Muat ulang halaman ini"
              onClick={() => {
                if (retryTimerRef.current) {
                  clearTimeout(retryTimerRef.current)
                  retryTimerRef.current = null
                }
                setStuck(false)
                setBuster(Date.now())
                setAutoRetry(0)
                setDirectFallback(false)
                restart()
              }}
              className="pointer-events-auto flex size-20 touch-manipulation flex-col items-center justify-center gap-0.5 rounded-full border border-white/30 bg-black/70 text-white shadow-xl backdrop-blur-sm transition-colors active:bg-black/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
            >
              <svg
                width="28"
                height="28"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <polyline points="21 3 21 9 15 9" />
              </svg>
              <span className="text-[11px] font-semibold leading-none">Muat ulang</span>
            </button>
          </PageControlLayer>,
          document.body,
        )}
      {hdFailed && draftShown && !shown && !retryPending &&
        createPortal(
          <HdRetryPill
            targetRef={slotRef}
            onRetry={() => {
              setHdFailed(false)
              setAutoRetry(0)
              setDirectFallback(false)
              setHdOn(true)
              setBuster(Date.now())
              restart()
            }}
          />,
          document.body,
        )}
      <img
      key={attempt}
      ref={ref}
      // Tier=lite: satu src ringan, tanpa srcset atau draft.
      src={
        requestActive && panelLite
          ? imgLiteSrc(src, panelLite.width, buster || undefined) + (panelLite.local && !buster ? '&local=1' : '')
          : requestActive && hdOn
            ? directFallback
              ? imgDirect(url, buster || undefined)
              : imgSrc(src, pickEffectiveWidth(window.innerWidth, lagMode), buster || undefined)
            : undefined
      }
      srcSet={requestActive && !effectiveLite && hdOn ? srcSet : undefined}
      sizes={requestActive && !effectiveLite && hdOn && srcSet ? sizes : undefined}
      alt={alt}
      // Hotlink protection: CDN (mis. v7.kiryuu.to via Cloudflare) menolak
      // request yang membawa Referer origin kita -> 403 text/plain ->
      // ERR_BLOCKED_BY_ORB, gambar tampil broken. Terukur: 10/10 request
      // dengan Referer = 403, 10/10 tanpa Referer = 200.
      referrerPolicy="no-referrer"
      // width/height = petunjuk rasio untuk layout pre-decode; setelah gambar
      // termuat, rasio intrinsik asli yang berlaku (height: auto)
      width={1000}
      height={Math.round(1000 / Math.max(0.1, ratio))}
      loading={started ? 'eager' : 'lazy'}
      // Give the visible panel the highest browser fetch priority.
      fetchPriority={slotPriority === 0 ? 'high' : 'auto'}
      decoding="async"
      data-b={blockIndex}
      data-page={pageIndex}
      data-mounted={started ? '1' : '0'}
      onLoad={(event) => finishLoad(event.currentTarget)}
      onError={() => {
        if (!requestActive || retryTimerRef.current) return
        setStuck(false)
        settle(false)
        recordImageError()
        if (navigator.onLine === false) {
          setWaitingForOnline(true)
          return
        }
        if (autoRetry < 2) {
          setRetryPending(true)
          retryTimerRef.current = schedulePanelRetry(() => {
            retryTimerRef.current = null
            if (navigator.onLine === false) {
              setWaitingForOnline(true)
              setRetryPending(false)
              return
            }
            setAutoRetry(autoRetry + 1)
            restart()
          }, autoRetry)
          return
        }
        // Preserve the proxy/cache path through both silent retries.
        if (!directFallback && !draftShown && !effectiveLite && !lagMode &&
          isDirectCdnEnabled() && canDirectCdn(url)) {
          setDirectFallback(true)
          restart()
          return
        }
        if (draftShown) {
          setHdOn(false)
          setHdFailed(true)
          settledRef.current?.(true, pageIndex)
        } else {
          setFailed(true)
          failedCallbackRef.current?.()
          settledRef.current?.(false, pageIndex)
        }
      }}
      // Fade 120ms (`comic-image-fade`) HANYA untuk decode jaringan; cache
      // (instant state) lewat transisi. Rasio di-kunci holder → tanpa layout shift.
      // z-[1] + pointer-events-none: di atas placeholder blur/skeleton (z-0),
      // tapi DI BAWAH reader-tap-layer (z-10) supaya tap tengah di HP menembus.
      data-instant={instant ? 'true' : undefined}
      data-lite={effectiveLite ? 'true' : undefined}
      className={`comic-image-fade pointer-events-none relative z-[1] select-none ${shown ? 'opacity-100' : 'opacity-0'} ${className ?? ''}`}
      draggable={false}
    />
    {effectiveLite && shown && panelNetworkQuality === 'auto' && (
      <AutoHdUpgrade key={url} src={src} active={slotPriority === 0} />
    )}
    </div>
  )
})

export default ComicImage
