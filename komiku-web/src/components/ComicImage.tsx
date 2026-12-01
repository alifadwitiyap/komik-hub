import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { imgSrc, imgSrcSet, imgUrl, pickWidth, READER_SIZES, READER_WIDTHS } from '../imgUrl'
import { acquireImageSlot, recordImageError, recordImageSettle } from '../imgQueue'
import { aspectOf, rememberAspect } from '../pageMemory'

/**
 * Gambar dianggap "stuck" (dan layak tombol refresh manual) kalau byte sudah
 * mulai diminta (`started`) tapi belum settle setelah ini. Proses normal di
 * koneksi lambat bisa lebih lama — timer ini hanya menandai, tidak memblokir
 * apa pun; tombol refresh murni opsional.
 */
const STUCK_MS = 20000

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
    const topInset = toolbar?.offsetHeight ?? CHROME_TOP_PX
    const bottomInset = footer?.offsetHeight ?? CHROME_BOTTOM_PX

    const r = el.getBoundingClientRect()
    const left = Math.max(r.left, 0)
    const top = Math.max(r.top, topInset)
    const right = Math.min(r.right, window.innerWidth)
    const bottom = Math.min(r.bottom, window.innerHeight - bottomInset)
    if (right <= left || bottom - top < minVisible) {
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
  const label = pageNumber ? `Panel ${pageNumber} gagal dimuat` : 'Panel gagal dimuat'
  const inlineLabel = `${label} · Muat ulang`
  return (
    <PageControlLayer
      targetRef={targetRef}
      minVisible={190}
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
          className="pointer-events-auto inline-flex min-h-11 items-center justify-center rounded-xl border border-brand-amber-dim bg-white/90 px-4 text-[13px] font-bold text-brand-amber shadow-md transition-colors active:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
        >
          Muat ulang
        </button>
      </div>
    </PageControlLayer>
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
  /**
   * true = halaman ini dekat viewport → naikkan prioritas unduhan ke tinggi
   * (fetchPriority='high'). Hook untuk lane FE-B memanggilnya dari Reader.tsx;
   * default false = prioritas normal ('auto').
   */
  nearViewport?: boolean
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
  nearViewport = false,
  mountAhead = 1200,
  fallbackRatio = 0.685,
  knownRatio,
  sizes = READER_SIZES,
  blockIndex,
  pageIndex,
  className,
  onLoad,
  onSettled,
  onFailed,
}: ComicImageProps) {
  // `url` = IDENTITAS halaman (URL CDN asli) — dipakai pageMemory/anchor.
  const url = imgUrl(src)
  const [failed, setFailed] = useState(false)
  const [shown, setShown] = useState(false)
  /** cached decode → tampil instan (tanpa fade 120ms). */
  const instantRef = useRef(false)
  const [attempt, setAttempt] = useState(0)
  /** 0..3 — jumlah retry otomatis silent sebelum panel dinyatakan gagal. */
  const [autoRetry, setAutoRetry] = useState(0)
  /** true = jalur terakhir mencoba CDN langsung (tanpa proxy `/img`). */
  const [directFallback, setDirectFallback] = useState(false)
  /** Timer backoff retry; dibersihkan saat unmount / retry manual. */
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // `stuck` = gambar belum settle dalam `STUCK_MS` sejak byte mulai diminta,
  // padahal bukan gagal. Memunculkan tombol refresh manual per-halaman.
  const [stuck, setStuck] = useState(false)
  // `buster` = penanda unik untuk refresh manual; dilekatkan ke src/srcset
  // supaya browser tidak melayani cache rusak (URL berubah).
  const [buster, setBuster] = useState(0)
  // `mounted` = boleh minta byte sekarang. false = skeleton (0 byte).
  const [mounted, setMounted] = useState(!!eager)
  // `started` = slot antrean sudah didapat → `src` dipasang. Beda dari
  // `mounted` (dekat layar): dekat ≠ boleh langsung minta byte.
  const [started, setStarted] = useState(false)
  const releaseRef = useRef<(() => void) | null>(null)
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

  // rasio w/h: hasil decode terbaru → memori kunjungan lalu → dimensi yang
  // dibaca server (header, sebelum decode) → cadangan. Semakin kiri, semakin
  // akurat; halaman yang sudah pernah dibaca selalu menang.
  const ratio =
    (measured?.url === url ? measured.ratio : null) ??
    aspectOf(url) ??
    knownRatio ??
    fallbackRatio
  const ratioKnown = measured?.url === url || aspectOf(url) != null || knownRatio != null
  const panelNumber = pageIndex === undefined ? undefined : pageIndex + 1
  const loadingLabel = panelNumber ? `Memuat panel ${panelNumber}...` : 'Memuat panel...'
  // Reader ambil gambar lewat proxy `/img` (same-origin). Ini membuat r
  // display = URL cache offline (`downloadChapterImages` juga menyimpan via
  // `imgSrc`), jadi byte yang di-unduh offline benar-benar dipakai saat baca
  // offline. Tradeoff vs CDN-langsung: server decode/encode gambar (beban CPU
  // VPS naik, kuota data user naik ~3-4×) — pilihan desain Q21 sekarang
  // dibalik demi fitur offline berfungsi.
  const useProxy = true
  const srcSet =
    started && useProxy && !directFallback
      ? imgSrcSet(src, READER_WIDTHS, buster || undefined)
      : undefined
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
    setFailed(false)
    setShown(false)
    instantRef.current = false
    setStuck(false)
    setBuster(0)
    setAutoRetry(0)
    setDirectFallback(false)
    setMounted(!!eager)
    setStarted(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])

  useEffect(
    () => () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
    },
    [],
  )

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
  // Hanya menandai; tidak memblokir apa pun. Setiap kali `attempt` naik
  // (bukan cuma retry error) timer restart, jadi refresh manual memberi
  // jendela penuh lagi.
  useEffect(() => {
    if (!started || shown || failed) {
      setStuck(false)
      return
    }
    const t = setTimeout(() => setStuck(true), STUCK_MS)
    return () => clearTimeout(t)
  }, [started, shown, failed, attempt])

  // --- antrean byte: dekat layar ≠ boleh langsung minta -------------------
  // Halaman pertama (eager) langsung dapat slot; sisanya mengantre sampai
  // halaman yang sedang dibaca selesai. Lihat `imgQueue.ts` untuk angkanya.
  useEffect(() => {
    if (!mounted) return
    const release = acquireImageSlot(eager ? 0 : nearViewport ? 2 : 1, () => {
      startedAtRef.current = performance.now()
      setStarted(true)
    })
    releaseRef.current = release
    return () => {
      releaseRef.current = null
      release()
    }
    // `started` sengaja BUKAN dependensi: kalau ikut, cleanup-nya akan
    // melepas slot tepat setelah slot itu diberikan. `nearViewport` juga sengaja
    // tidak ikut: prioritas dinilai saat slot diminta (scroll berikutnya sudah
    // punya anchor halaman sendiri).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted, eager, attempt])

  /** Selesai (sukses ATAU gagal) → lepas slot, halaman berikutnya jalan. */
  function settle() {
    if (startedAtRef.current) {
      recordImageSettle(performance.now() - startedAtRef.current)
      startedAtRef.current = 0
    }
    releaseRef.current?.()
  }

  // Gambar bisa selesai SEBELUM React memasang onLoad (cache SW / HTTP cache
  // → elemen langsung `complete`). Tanpa cek ini, gambar tak pernah muncul dan
  // gerbang chaining marathon tak pernah terbuka.
  useEffect(() => {
    if (failed || !started) return
    const el = ref.current
    if (el && el.complete && el.naturalWidth > 0) {
      instantRef.current = true // sudah ter-decode dari cache → cepat, tanpa fade
      rememberAspect(url, el.naturalWidth, el.naturalHeight)
      setMeasured({ url, ratio: el.naturalWidth / el.naturalHeight })
      setShown(true)
      onLoadRef.current?.(el, pageIndex)
      settledRef.current?.(true, pageIndex)
      settle()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, attempt, failed, started])

  if (failed) {
    // P2: jangan biarkan permukaan putih polos meski gambar gagal dimuat.
    // Latar zinc yang sama dengan skeleton normal (holder non-failed), plus
    // aspectRatio agar tinggi halaman tetap terjaga. Badge/tombol retry tetap
    // dirender lewat portal seperti sebelumnya.
    return (
      <div
        ref={slotRef}
        className="reader-panel-failed relative overflow-hidden bg-zinc-200/60 dark:bg-zinc-800/40"
        style={ratio ? { aspectRatio: String(ratio) } : undefined}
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
              setAttempt((a) => a + 1)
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
      style={ratio ? { aspectRatio: String(ratio) } : undefined}
      className={`relative overflow-hidden ${
        !shown && !ratioKnown ? 'reader-panel-skeleton' : ''
      } ${shown ? '' : 'motion-reduce:animate-none bg-zinc-200/60 dark:bg-zinc-800/40'}`}
    >
      {/** Skeleton anti-CLS: satu indikator ringan ber-GPU (transform/opacity)
          dari `.skeleton-shimmer`. Tidak ada `animate-pulse` + `blur-md`
          bersamaan lagi — shimmer saja, dan CSS mematikannya saat
          prefers-reduced-motion. `comic-image-fade` transisi opacity 120ms
          dari index.css (0ms saat reduced-motion). */}
      <div
        aria-hidden="true"
        data-reader-skeleton=""
        className={`skeleton-shimmer comic-image-fade pointer-events-none absolute inset-0 ${
          shown ? 'opacity-0' : 'opacity-100'
        }`}
      />
      {!shown && !ratioKnown && (
        <span className="reader-panel-skeleton-label" role="status">
          {loadingLabel}
        </span>
      )}
      {/** LQIP sudah dinonaktifkan (lihat `const lqip`): satu permintaan
          `/img` per halaman, shimmer ringan sebagai ganti thumbnail blur. */}
      {/**
       * Tombol "muat ulang" melingkar — sengaja LEWAT PORTAL (bukan absolute
       * di dalam halaman) supaya tidak tertimpa overlay tap-tengah reader.
       * Lihat PageControlLayer di atas. Tombol ini HANYA me-refresh gambar;
       * tidak pernah menyentuh fullscreen.
       */}
      {stuck &&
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
                setAttempt((a) => a + 1)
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
      <img
      key={attempt}
      ref={ref}
      // Tanpa `started`: TIDAK ada src sama sekali = 0 byte terunduh.
      src={
        started
          ? directFallback
            ? url
            : imgSrc(src, pickWidth(window.innerWidth), buster || undefined)
          : undefined
      }
      srcSet={started ? srcSet : undefined}
      sizes={started && srcSet ? sizes : undefined}
      alt={alt}
      // Hotlink protection: CDN (mis. v7.kiryuu.to via Cloudflare) menolak
      // request yang membawa Referer origin kita -> 403 text/plain ->
      // ERR_BLOCKED_BY_ORB, gambar tampil broken. Terukur: 10/10 request
      // dengan Referer = 403, 10/10 tanpa Referer = 200.
      referrerPolicy="no-referrer"
      // width/height = petunjuk rasio untuk layout pre-decode; setelah gambar
      // termuat, rasio intrinsik asli yang berlaku (height: auto)
      width={1000}
      height={Math.round(1000 / ratio)}
      loading={started ? 'eager' : 'lazy'}
      // LCP: halaman pertama diminta prioritas tinggi. Halaman dekat viewport
      // (nearViewport) juga naik ke high supaya tidak kalah rebutan di
      // koneksi mobile; sisanya 'auto' (dibolehkan browser mengatur sendiri).
      fetchPriority={eager || nearViewport ? 'high' : 'auto'}
      decoding="async"
      data-b={blockIndex}
      data-page={pageIndex}
      data-mounted={started ? '1' : '0'}
      onLoad={(e) => {
        const el = e.currentTarget
        if (el.naturalWidth > 0 && el.naturalHeight > 0) {
          rememberAspect(url, el.naturalWidth, el.naturalHeight)
          setMeasured({ url, ratio: el.naturalWidth / el.naturalHeight })
        }
        setShown(true)
        onLoadRef.current?.(el, pageIndex)
        settledRef.current?.(true, pageIndex)
        settle()
      }}
      onError={() => {
        setStuck(false)
        recordImageError()
        if (autoRetry === 0 || autoRetry === 1) {
          const base = autoRetry === 0 ? 600 : 1600
          const jitter = Math.random() * (autoRetry === 0 ? 250 : 400)
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null
            setAutoRetry(autoRetry + 1)
            setBuster(Date.now())
            setAttempt((a) => a + 1)
          }, base + jitter)
          return
        }
        if (autoRetry === 2 && !directFallback && /^https?:\/\//i.test(url)) {
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null
            setAutoRetry(3)
            setDirectFallback(true)
            setAttempt((a) => a + 1)
          }, 0)
          return
        }
        setFailed(true)
        failedCallbackRef.current?.()
        settledRef.current?.(false, pageIndex)
        settle()
      }}
      // Fade 120ms (`comic-image-fade`) HANYA untuk decode jaringan; cache
      // (instantRef) lewat transisi. Rasio di-kunci holder → tanpa layout shift.
      data-instant={instantRef.current ? 'true' : undefined}
      className={`comic-image-fade select-none ${shown ? 'opacity-100' : 'opacity-0'} ${className ?? ''}`}
      draggable={false}
    />
    </div>
  )
})

export default ComicImage
