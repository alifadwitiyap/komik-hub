import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import Toast, { showToast as pushToast, showToastWithAction } from '../components/Toast'
import '../styles/reader.css'
import AutoScrollPill from '../components/AutoScrollPill'
import HeartButton from '../components/HeartButton'
import QueueDrawer from '../components/QueueDrawer'
import QueueNextCard from '../components/QueueNextCard'
import ChapterPickerSheet from '../components/ChapterPickerSheet'
import ComicImage from '../components/ComicImage'
import ReaderDownloadActions from '../components/ReaderDownloadActions'
import ReaderFooter from '../components/ReaderFooter'
import ReaderMarathonActions from '../components/ReaderMarathonActions'
import ReaderMenu from '../components/ReaderMenu'
import ReaderSettingsSheet from '../components/ReaderSettingsSheet'
import ReaderToolbar from '../components/ReaderToolbar'
import SourceBadge, { sourceLabel } from '../components/SourceBadge'
import { unifiedApi } from '../api'
import {
  downloadChapterImages,
  markChapterPagesPersisted,
  startActiveChapterBuffer,
  type ActiveChapterBufferHandle,
} from '../chapterOffline'
import { saveGeneratedPdf } from '../downloadBatch'
import { resetImageQueue } from '../imgQueue'
import { isAutoHematActive, subscribeNetworkMode } from '../networkMode'
import { streamChapterDrafts, toMicroDataUrl, type DraftPreviewFrame } from '../draftStream'
import { imgUrl, isDirectCdnEnabled, canDirectCdn, mountAheadPx, readerSizesForWidth, seedDirectCdnEnabled, slowLink } from '../imgUrl'
import { tapHitsReaderControl } from '../readerControls'
import { createTapTracker } from '../tapTracker'
import { useReaderSettings } from '../hooks/useReaderSettings'
import { PAGE_WIDTH_CLASS } from '../readerSettings'
import { useChromeOnScroll } from '../hooks/useChromeOnScroll'
import { useAutoFullscreen } from '../hooks/useAutoFullscreen'
import { useMarathonMemory } from '../hooks/useMarathonMemory'
import { useModeSwitch } from '../hooks/useModeSwitch'
import { anchorFrom, aspectOf } from '../pageMemory'
import { measurePages, setScrollToAnchor } from '../readingPosition'
import {
  isPageInBlockWindows,
  marathonWindowsHysteretic,
  pageDisplayRatio,
  readerPagePriority,
  shouldWarmNextChapter,
  resetReaderWindowHysteresis,
  resolveReaderShortcut,
  warmChapterPanels,
} from '../readerWindow'
import { handleOf } from '../marathonMemory'
import type { ChapterResponse } from '../types'
import { Empty } from '../App'
import { useProgress } from '../hooks/useProgress'
import { useReaderOverlayHistory } from '../hooks/useReaderOverlayHistory'
import { useReaderSourceSwap } from '../hooks/useReaderSourceSwap'
import { didOpenChapter, rakMangaOf } from '../readingEvents'
import { chapterNumberOf } from '../readMarks'
import {
  advanceReadingQueue,
  loadReadingQueue,
  markQueueItemRead,
  queueReaderHref,
  saveReadingQueue,
  type ReadingQueueState,
} from '../readingQueue'
import {
  chapterKeyOf,
  getSourceOverride,
  isSilentAutoRoute,
  loadChapter,
  marathonHref,
  normalizeSourceOverride,
  parseUnifiedKey,
  readerHref,
  seriesHref,
  toChapterId,
  unifiedKey,
} from '../readerSource'
import { computeScrollRatio, scrollYForRatio } from '../progressResume'

/** Satu blok chapter di dalam rantai maraton. */
interface Block {
  chapterId: string
  /** Nomor chapter ternormalisasi — dipakai dedup lintas handle sumber. */
  chapterNumber: string
  chapterName: string
  seriesId: number | string | null
  seriesTitle: string | null
  /** sumber manga (hanya unified, null untuk komiku lama) */
  source?: string
  images: string[]
  /** Dimensi asli (width,height) tiap gambar, sejajar dengan `images`. */
  imageSizes?: [number, number][] | null
  /** Micro-preview WebP base64 inline dari respons chapter (0-RTT). */
  microPreviews?: (string | null)[] | null
  nextId: string | null
  nextName: string | null
  prevId: string | null
  prevName: string | null
  /** title_key series (untuk mark "sudah dibaca") */
  titleKey?: string | null
  /** nomor chapter (untuk mark "sudah dibaca") */
  number?: string | null
  /** snapshot rak: judul + sampul + handle/sumber (supaya sesi maraton
   *  benar-benar masuk "Lanjut membaca" & Rak, tidak hanya progress). */
  /** sederhana: blok diambil dari sumber cadangan (fallback otomatis). */
  switchedFrom?: string | null
  /** catatan ramah dari server mengapa sumber diganti. */
  note?: string | null
  /** Auto route senyap dari server (tercepat / tie / cache). */
  routedBySpeed?: boolean
  /** Alasan routing dari server: 'fallback' vs rute otomatis senyap. */
  routingReason?: string | null
  title: string
  coverUrl: string | null
  handle: string
}

const DEFAULT_MAX_BLOCKS = 40 // batas aman: makin dari ini = sudah ~seribu halaman
/** Perangkat dengan RAM ≤2 GB memakai rantai lebih pendek (separuhnya). */
const lowMemoryDevice = () => {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as Navigator & { deviceMemory?: number }
  return typeof nav.deviceMemory === 'number' && nav.deviceMemory <= 2
}
const MAX_BLOCKS = lowMemoryDevice() ? 20 : DEFAULT_MAX_BLOCKS
/** Batas entri micro-preview — evik yang paling jauh dari blok baca aktif. */
const MAX_MICRO_PREVIEWS = 96

/** Kunci identitas posisi: chapterKey|activeKey|pageId|offsetRatio(2dp)+blocks. */
function positionKey(
  chapterKey: string,
  activeKey: string,
  pageId: string,
  offsetRatio: number,
  blocks: number,
): string {
  return `${chapterKey}|${activeKey}|${pageId}|${Math.round(offsetRatio * 100) / 100}+${blocks}`
}

/**
 * Nomor chapter ternormalisasi adalah IDENTITAS blok maraton lintas sumber.
 * `next` bisa mengembalikan handle lain untuk nomor yang sama
 * (komiku:688:85 vs shinigami:xyz:85) — dedup oleh chapterId saja membuat
 * chapter yang sama tampil dua kali dalam rantai. Nomor kosong sengaja jadi
 * '' supaya dua entri tanpa nomor TIDAK otomatis dianggap sama.
 */
export function blockKey(_chapterId: string, number: string | null | undefined): string {
  return `${toChapterId(number)}`
}

/** Kunci blok berikutnya (rendah = chapter lebih awal). */
function nextChapterId(d: ChapterResponse): string | null {
  return d.chapter.next ? String(d.chapter.next.id) : null
}

type AlternateSourceLink = { label: string; href: string }

/** A2 — hanya tautan alternatif yang NYATA ada di data; tidak ada URL rekaan. */
function alternateSourceLinks(data: unknown): AlternateSourceLink[] {
  const raw = data as Record<string, unknown>
  const out: AlternateSourceLink[] = []
  const seen = new Set<string>()
  for (const bucket of [raw.alternate_sources, raw.alternates, raw.sources]) {
    const rows = Array.isArray(bucket)
      ? bucket
      : bucket && typeof bucket === 'object'
        ? Object.values(bucket)
        : []
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, unknown>
      const href =
        typeof r.href === 'string' ? r.href : typeof r.url === 'string' ? r.url : null
      if (!href || seen.has(href)) continue
      if (!href.startsWith('/') && !/^https?:\/\//i.test(href)) continue
      const label = [r.label, r.name, r.source, r.title].find(
        (v): v is string => typeof v === 'string' && v.length > 0,
      ) ?? 'Sumber lain'
      seen.add(href)
      out.push({ label, href })
      if (out.length >= 3) return out
    }
  }
  return out
}

function SourceFallback({
  source,
  links,
}: {
  source: string
  links: AlternateSourceLink[]
}) {
  if (links.length === 0) return null
  return (
    <div
      role="status"
      aria-live="polite"
      className="mx-auto mt-4 max-w-3xl rounded-2xl border border-brand-amber-dim/60 bg-black/70 px-4 py-3 text-center"
    >
      <p className="text-[12.5px] font-semibold text-white">
        Gambar bermasalah di {source} · Coba sumber lain
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
        {links.map((link) => (
          <a
            key={link.href}
            href={link.href}
            className="inline-flex min-h-11 items-center rounded-xl bg-brand-amber px-4 py-2.5 text-[12.5px] font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            {link.label}
          </a>
        ))}
      </div>
    </div>
  )
}

/**
 * Kartu error inline di dalam alur baca — chapter kosong / gagal memuat.
 * Tombol selalu punya target sentuh 44px dan tidak meng-unmount reader.
 */
function InlineChapterError({
  title,
  body,
  onRetry,
  onSwapSource,
  onSkip,
  skipLabel,
}: {
  title: string
  body: string
  onRetry: () => void
  onSwapSource: () => void
  onSkip?: { href: string; label: string }
  skipLabel?: string
}) {
  const btn =
    'inline-flex min-h-11 items-center justify-center rounded-xl border border-white/25 bg-black/70 px-4 py-2.5 text-[12.5px] font-bold text-white active:bg-black/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber'
  return (
    <div
      role="alert"
      className="mx-4 my-6 flex flex-col items-center gap-3 rounded-2xl border border-brand-amber-dim/60 bg-black/70 px-4 py-5 text-center"
    >
      <p className="text-[14px] font-semibold text-white">{title}</p>
      <p className="text-[12.5px] leading-relaxed text-white/75">{body}</p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <button type="button" onClick={onRetry} className={`${btn} bg-brand-amber border-brand-amber`}>
          Coba lagi
        </button>
        <button type="button" onClick={onSwapSource} className={btn}>
          Ganti sumber
        </button>
        {onSkip && (
          <Link to={onSkip.href} replace className={btn}>
            {skipLabel ?? onSkip.label}
          </Link>
        )}
      </div>
    </div>
  )
}

/**
 * MODE MARATON — pengalaman seperti aplikasi.
 *
 * Bedanya dengan reader biasa: saat scroll mencapai halaman terakhir chapter,
 * chapter BERIKUTNYA langsung dimuat dan ditempel di bawahnya. Tidak ada tombol,
 * tidak ada jeda, tidak ada halaman akhir. Scroll terus sampai puasa.
 *
 * Batas sengaja ada (MAX_BLOCKS) dan progres dihitung berdasarkan halaman
 * terbawah yang sudah ter-render, supaya riwayat tetap masuk akal.
 *
 * Route: /maraton/:chapterId (komiku lama) DAN /maraton/:handle/:number
 * (unified). Chaining memakai kunci chapter (lihat readerSource.ts) supaya
 * urutan "next" tetap benar di kedua flow.
 */
/** Prev/Next navigation: preserve an explicit manual `?source=` lock. */
function lockedMarathonHref(key: string, source: string | null): string {
  const href = marathonHref(key)
  return source ? `${href}?source=${encodeURIComponent(source)}` : href
}

export default function ReaderMarathon() {
  const params = useParams<{
    chapterId?: string
    handle?: string
    number?: string
  }>()
  const chapterId = chapterKeyOf(params.chapterId, params.handle, params.number)
  const [searchParams, setSearchParams] = useSearchParams()
  const inQueue = searchParams.get('queue') === '1'
  // URL lock (dari CTA halaman seri) lebih kuat dari localStorage override.
  const urlLockedSource = normalizeSourceOverride(searchParams.get('source'))
  const [queueState, setQueueState] = useState<ReadingQueueState | null>(() =>
    inQueue ? loadReadingQueue() : null,
  )
  const [queueEnd, setQueueEnd] = useState(false)
  const [queueDrawerOpen, setQueueDrawerOpen] = useState(false)
  const queueMarkedRef = useRef<string | null>(null)
  const [blocks, setBlocks] = useState<Block[]>([])
  const [error, setError] = useState<string | null>(null)
  const [tailIdx, setTailIdx] = useState(-1) // index gambar terakhir yang ter-render
  void tailIdx // dipertahankan untuk status/kompatibilitas; progres memakai readBlock/readInBlock
  /**
   * PEMULIHAN POSISI — dulu maraton SELALU mulai dari puncak channel (tidak ada
   * restore), jadi meninggalkan halaman = kehilangan seluruh sesi. Sekarang:
   *
   *   `pendingRef` = posisi tersimpan yang sedang dipulihkan (null = selesai).
   *   `wantBlocks` = berapa blok yang harus dibangun ulang sebelum restore
   *                  dijalankan (0 = tidak ada restore, rantai jalan normal).
   *   `restoreKey` = kunci chapter blok aktif yang dituju.
   *
   * Selama `pendingRef` belum null, penulisan posisi DILEWATI supaya scroll
   * programatik tidak menimpa posisi yang sedang dipulihkan (pola sama dengan
   * Reader.tsx).
   */
  const pendingRef = useRef<{ pageId: string; offsetRatio: number } | null>(null)
  // Scroll-write guard harus hidup lintas `blocks` update: preload blok 5
  // tidak boleh menghapus proteksi exit/upward-scroll untuk blok 4.
  const lastWriteYRef = useRef(-1)
  type WrittenPos = {
    owner: Block
    ownerIdx: number
    localIdx: number
    anchor: { pageId: string; offsetRatio: number }
    seriesKey: string
    scrollY: number
  }
  const lastWrittenPosRef = useRef<WrittenPos | null>(null)
  /** Identitas posisi yang SUDAH ditulis — commit jadi idempotent. */
  const lastCommittedKeyRef = useRef<string | null>(null)
  /** Flush terakhir saat pagehide / visibilitychange dijamin sinkron. */
  const flushRef = useRef<() => void>(() => {})
  const flowRef = useRef<HTMLDivElement | null>(null)
  const [wantBlocks, setWantBlocks] = useState(0)
  const [restoreKey, setRestoreKey] = useState<string | null>(null)
  // chrome tidak boleh bereaksi pada scroll programatik saat restore
  const chrome = useChromeOnScroll(() => pendingRef.current !== null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [chapterPickerOpen, setChapterPickerOpen] = useState(false)
  const { dismiss: dismissOverlay, dismissForNavigation } = useReaderOverlayHistory(
    chapterPickerOpen ? 'chapter' : sheetOpen ? 'settings' : menuOpen ? 'menu' : null,
    () => {
      setChapterPickerOpen(false)
      setSheetOpen(false)
      setMenuOpen(false)
    },
  )
  const [restartConfirm, setRestartConfirm] = useState(false)
  // setToast dipertahankan untuk ReaderSettingsSheet; notifikasi lewat store.
  const setToast = (m: string | null) => {
    if (m) pushToast(m)
  }
  const hairlineRef = useRef<HTMLDivElement | null>(null)
  const [nextLoadFailed, setNextLoadFailed] = useState(false)
  /** sedang mengambil chapter berikutnya — untuk status "memuat" di dasar */
  const [loadingNext, setLoadingNext] = useState(false)
  /** cold-load belum selesai setelah 4 detik → tawarkan "Segarkan". */
  const [slowLoading, setSlowLoading] = useState(false)
  /** restore rantai gagal → banner pemulihan (bukan deadlock). */
  const [restoreFailed, setRestoreFailed] = useState<string | null>(null)
  /** attempt counter untuk retry chapter pertama (cache-buster lewat SW). */
  const [attempt, setAttempt] = useState(0)
  /** Ekspor PDF / unduh offline (paritas dengan reader biasa). */
  const [exportingPdf, setExportingPdf] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [pdfResult, setPdfResult] = useState<{ id: string; filename: string } | null>(null)
  /** target scroll seekPage — distabilkan sebentar, dibatalkan interaksi user. */
  const seekTargetRef = useRef<{ y: number; until: number } | null>(null)
  // Persisten: tracker harus hidup lintas render supaya double-tap terdeteksi.
  const tap = useRef(createTapTracker(tapHitsReaderControl)).current
  const bottomRef = useRef<HTMLDivElement | null>(null)
  /** chapterId yang sudah/sedang di-fetch — cegah fetch ganda & loop abort */
  const fetchedRef = useRef<Set<string>>(new Set())
  const warmedNext = useRef(new Set<string>())
  const nextLoad = useRef<AbortController | null>(null)
  /**
   * Generation guard: setiap chapterId baru menaikkan nomor generasi. Hasil
   * load lama (cache lokal / early-fetch yang tidak menghiraukan abort) yang
   * selesai terlambat TIDAK boleh pushBlock ke rantai komik yang baru.
   */
  const genRef = useRef(0)
  const { save, recent } = useProgress()
  const marathon = useMarathonMemory()
  // Dipakai jaring pengaman restore: progres terbaru dibaca sekali saat mount
  // tanpa menambah `recent` ke dependensi efek (array baru tiap save).
  const recentRef = useRef(recent)
  recentRef.current = recent
  // posisi maraton dibaca SEKALI saat mount (bukan tiap kali store menulis),
  // lalu disimpan di ref supaya efek lain tidak perlu bergantung padanya
  const savedPosRef = useRef<ReturnType<typeof marathon.forChapter>>(null)
  const navigate = useNavigate()
  const {
    settings,
    onChange,
    onReset,
    filterStyle,
    dimOpacity,
    warmOpacity,
  } = useReaderSettings()
  /**
   * `sizes` srcset mengikuti lebar kanvas pilihan user — sama seperti Reader.
   * Tanpa ini ComicImage memakai default 768 px: mode Penuh di layar besar
   * meminta 900 px lalu di-upscale, mode Kompak meminta 768 px padahal
   * kotaknya cuma 576 px (byte terbuang di koneksi jelek).
   */
  const imageSizes = useMemo(
    () => readerSizesForWidth(settings.pageWidth),
    [settings.pageWidth],
  )
  const [hematBannerDismissed, setHematBannerDismissed] = useState(false)
  const [forceHdChapter, setForceHdChapter] = useState(false)
  const [hematActive, setHematActive] = useState(() => isAutoHematActive())
  useEffect(() => subscribeNetworkMode(() => setHematActive(isAutoHematActive())), [])
  /**
   * Layar penuh di maraton: HANYA jalur manual (tombol). Auto-fullscreen
   * dihapus — scroll adalah cara membaca, tap cuma toggle chrome.
   */
  const autoFS = useAutoFullscreen()
  const fsActive = autoFS.active || autoFS.nativeActive
  // Toggle layar penuh SATU definisi — dipakai shortcut 'F' dan menu reader.
  const toggleFullscreen = useCallback(() => {
    if (fsActive) {
      autoFS.reset()
      chrome.show()
    } else {
      autoFS.requestEnter()
    }
  }, [fsActive, autoFS, chrome])

  // Shortcut keyboard desktop: 'C' toggle chrome (toolbar/footer), 'F' toggle
  // layar penuh. Gate modifier + input/dialog ada di readerWindow (diuji di
  // readerWindow.test.ts). 'H' tetap hidup lewat useChromeOnScroll.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const shortcut = resolveReaderShortcut(e)
      if (shortcut === 'chrome') chrome.toggle()
      else if (shortcut === 'fullscreen') toggleFullscreen()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [chrome, toggleFullscreen])

  /**
   * Windowing DOM: rasio w/h hasil decode per index halaman GLOBAL, disimpan
   * di ref supaya tetap ada SETELAH <ComicImage> keluar jendela — spacer
   * penggantinya memesan tinggi yang sama (0px scroll jump).
   */
  const pageRatios = useRef<Map<string, number>>(new Map())
  /**
   * Halaman GLOBAL (0-based) tujuan restore. Restore mencari
   * `img[data-b][data-page]` — halaman itu belum tentu di dalam jendela
   * ±10 di sekitar posisi scroll saat ini (mis. restore ke blok 30), jadi
   * ia DIKELUARankan dari windowing: ikut jendela union hingga restore
   * selesai, lalu dikosongkan.
   */
  const [restoreTargetIdx, setRestoreTargetIdx] = useState<number | null>(null)

  // B1: zoom transform saja — tidak menyentuh layout/scroll.
  const [zoom, setZoom] = useState(1)
  const [zoomOrigin, setZoomOrigin] = useState('50% 50%')
  const hudTimer = useRef<number | null>(null)
  const restoreToastShown = useRef(false)
  const [failedPanels, setFailedPanels] = useState<Set<string>>(() => new Set())
  /** Layer 1 micro-preview silhouette per "block:page" key. */
  const [microPreviews, setMicroPreviews] = useState<Record<string, string>>({})
  /** Indeks per blok yang sudah di-seed dari respons chapter (0-RTT). */
  const seededMicroRefs = useRef<Map<string, number[]>>(new Map())
  /** AbortController per block untuk stream micro-draft. */
  const draftStreamRefs = useRef<Map<string, AbortController>>(new Map())

  useEffect(
    () => () => {
      if (hudTimer.current !== null) window.clearTimeout(hudTimer.current)
    },
    [],
  )
  useLayoutEffect(() => () => {
    for (const controller of draftStreamRefs.current.values()) controller.abort()
    draftStreamRefs.current.clear()
  }, [])
  useEffect(() => () => resetImageQueue(), [chapterId])

  const announceRestore = (pageId: string) => {
    if (restoreToastShown.current) return
    let base = 0
    for (let bi = 0; bi < blocks.length; bi += 1) {
      const idx = blocks[bi].images.findIndex((img) => imgUrl(img) === pageId)
      if (idx >= 0) {
        restoreToastShown.current = true
        let chapterName = ''
        for (const b of blocks) {
          const idx = b.images.findIndex((img) => imgUrl(img) === pageId)
          if (idx >= 0) {
            chapterName = b.chapterName
            break
          }
        }
        const label = chapterName ? `${chapterName} · Hal. ${base + idx + 1}` : `Hal. ${base + idx + 1}`
        showToastWithAction(`Melanjutkan dari ${label}`, 'Ke awal', () =>
          window.scrollTo({
            top: 0,
            behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
              ? 'instant'
              : 'smooth',
          }),
        )
        return
      }
      base += blocks[bi].images.length
    }
  }

  const onTapUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    tap.up(e.pointerId)
    const action = tap.resolve(
      e.clientX,
      e.clientY,
      performance.now(),
      window.innerWidth,
      settings.tapScroll,
    )
    if (!action) return
    if (action.type === 'scroll') {
      window.scrollBy({
        top: action.direction * window.innerHeight * 0.75,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth',
      })
      return
    }
    if (action.type === 'zoom') {
      const rect = flowRef.current?.getBoundingClientRect()
      setZoomOrigin(
        rect
          ? `${action.x - rect.left}px ${action.y - rect.top}px`
          : `${action.x}px ${action.y}px`,
      )
      setZoom((z) => (z > 1 ? 1 : 1.8))
      return
    }
    if (hudTimer.current !== null) window.clearTimeout(hudTimer.current)
    hudTimer.current = window.setTimeout(() => chrome.toggle(), 140)
  }

  // seberapa jauh di luar layar halaman boleh mulai diminta (lihat ComicImage)
  const mountAhead = useMemo(
    () => mountAheadPx(typeof window !== 'undefined' ? window.innerHeight : 800),
    [],
  )

  // sumber dari blok yang sedang dibaca (hanya unified) — dipakai badge toolbar
  const [readBlock, setReadBlock] = useState(0)
  const [readInBlock, setReadInBlock] = useState(1)
  const curSource = blocks[readBlock]?.source ?? null

  const pushBlock = useCallback((b: Block) => {
    const key = blockKey(b.chapterId, b.chapterNumber)
    setBlocks((prev) =>
      prev.some(
        (x) =>
          x.chapterId === b.chapterId ||
          (x.chapterNumber !== '' && blockKey(x.chapterId, x.chapterNumber) === key),
      )
        ? prev
        : [...prev, b],
    )
  }, [])
  const skipResetForKeyRef = useRef<string | null>(null)
  /** Chapter yang dipilih eksplisit via sheet: jangan disetel ulang ke posisi lama. */
  const explicitChapterRef = useRef<string | null>(null)
  /** Callback penutup (tanpa navigasi) — Tutup/backdrop/Escape, masih history.back. */
  const handlePickerDismiss = useCallback(() => {
    dismissOverlay()
  }, [dismissOverlay])
  /** Klik link chapter: tutup tanpa history.back & tandai pilihan eksplisit. */
  const handlePickerLink = useCallback(
    (key: string) => {
      explicitChapterRef.current = key
      dismissForNavigation()
    },
    [dismissForNavigation],
  )
  const pendingBlockSwapRef = useRef<{ blockIndex: number; chapterId: string; ratio: number } | null>(null)
  const [swappingSource, setSwappingSource] = useState(false)

  // chapter pertama — sekaligus MERENCANAKAN pemulihan posisi.
  //
  // Rencana dibuat di sini (bukan di efek terpisah) karena hanya di titik ini
  // `chapterId` sudah pasti dan rantai masih kosong. `wantBlocks` = jumlah blok
  // yang harus dibangun ulang; `restoreKey` = blok yang dituju. Rantai dibangun
  // ulang penuh (0..target) supaya pembaca bisa menggulir ke ATAS seperti sesi
  // aslinya — bukan hanya satu blok yang menggantung.
  useEffect(() => {
    const gen = ++genRef.current
    if (!chapterId) return
    if (skipResetForKeyRef.current === chapterId) {
      skipResetForKeyRef.current = null
      return
    }
    setBlocks([])
    setTailIdx(-1)
    lastWriteYRef.current = -1
    lastWrittenPosRef.current = null
    lastCommittedKeyRef.current = null
    resetReaderWindowHysteresis()
    setError(null)
    setNextLoadFailed(false)
    setLoadingNext(false)
    setFailedPanels(new Set())
    setSettledPages(new Map())
    setRestoreFailed(null)
    setPdfResult(null)
    setAttempt(0)
    // Chapter baru dari ChapterPickerSheet: jangan warisi daftar chapter yang
    // sudah di-fetch di rantai sesi sebelumnya (kalau tidak, blok lanjutan
    // tidak pernah dimuat ulang setelah lompat chapter).
    fetchedRef.current = new Set()
    warmedNext.current.clear()
    restoreToastShown.current = false
    pageRatios.current = new Map()
    // Abort semua stream micro-draft sesi sebelumnya, lalu buang seed inline &
    // preview-nya: key blok tidak boleh bocor ke rantai komik yang baru.
    for (const ctrl of draftStreamRefs.current.values()) ctrl.abort()
    draftStreamRefs.current.clear()
    seededMicroRefs.current.clear()
    setMicroPreviews({})
    setRestoreTargetIdx(null)
    setZoom(1)
    setQueueEnd(false)
    setQueueDrawerOpen(false)
    queueMarkedRef.current = null
    if (inQueue) setQueueState(loadReadingQueue())
    // channel baru: chrome tampil lagi (jangan warisi keadaan tersembunyi)
    chrome.show()

    // ---- rencana restore ------------------------------------------------
    // `forChapter` mencocokkan activeKey ATAU chapterKey. Bila rute dibuka
    // tepat di chapter yang sedang dibaca, langsung lanjut (rantai 1 blok).
    // Bila rute adalah blok awal sesi lama, bangun ulang rantai sampai
    // `activeKey` (task read Ch1→Ch4 must reopen at Ch4).
    const explicitPick = explicitChapterRef.current === chapterId
    explicitChapterRef.current = null
    const savedBase = marathon.forChapter(chapterId)
    // Pilihan eksplisit via sheet: jangan disetel ulang ke posisi chapter lama.
    // Kecuali targetnya memang chapter baca aktif (klik ulang chapter yang sama)
    // → tetap pulihkan posisi biasa.
    const saved = explicitPick && savedBase && savedBase.activeKey !== chapterId ? null : savedBase
    savedPosRef.current = saved
    if (saved && saved.activeKey === chapterId) {
      setWantBlocks(0)
      setRestoreKey(saved.activeKey)
      pendingRef.current = { pageId: saved.pageId, offsetRatio: saved.offsetRatio }
    } else if (saved) {
      setWantBlocks(Math.max(1, Math.min(saved.chapterIdx + 1, saved.blocks || 1)))
      setRestoreKey(saved.activeKey)
      pendingRef.current = { pageId: saved.pageId, offsetRatio: saved.offsetRatio }
    } else {
      // Jaring pengaman: sesi maraton hilang tapi riwayat progres masih punya
      // chapter ini → pulihkan halaman/offset dari sana.
      const r = recentRef.current.find((p) => toChapterId(p.chapterId) === chapterId && p.pageId)
      if (r) {
        setWantBlocks(0)
        setRestoreKey(chapterId)
        pendingRef.current = { pageId: imgUrl(r.pageId!), offsetRatio: r.offsetRatio ?? 0 }
      } else {
        setWantBlocks(0)
        setRestoreKey(null)
        pendingRef.current = null
        // Lompat ke chapter pilihan tanpa target restore → mulai dari atas,
        // jangan bawa posisi gulir chapter sebelumnya.
        window.scrollTo({ top: 0 })
      }
    }

    const ctrl = new AbortController()
    // Head belum ada saat cold load; lock dari handle route cukup (title_key
    // menyusul dari respons chapter / backgroundSeriesLite).
    const initialHandle = params.handle ?? parseUnifiedKey(chapterId)?.handle
    const lockedSource =
      urlLockedSource ?? (initialHandle ? getSourceOverride(initialHandle) : null)
    loadChapter(chapterId, ctrl.signal, { source: lockedSource })
      .then((d) => {
        if (genRef.current !== gen) return
        seedDirectCdnEnabled(d.direct_cdn_enabled !== false)
        pushBlock(toBlock(d, params.handle))
      })
      .catch((e: Error) => {
        if (genRef.current !== gen) return
        if (e.name !== 'AbortError') setError(e.message)
      })
    return () => ctrl.abort()
    // `marathon` sengaja tidak jadi dependensi: posisi dibaca sekali saat
    // rute dibuka, bukan tiap kali store menulis (lihat savedPosRef).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapterId, pushBlock, params.handle, urlLockedSource])

  // ---- BANGUN ULANG RANTAI untuk pemulihan -------------------------------
  // Dijalankan berurutan (satu per render) sampai jumlah blok mencapai
  // `wantBlocks`. Berurutan, bukan paralel: urutan blok menentukan posisi
  // piksel, dan chaining normal juga menambah satu per satu.
  useEffect(() => {
    if (wantBlocks <= 0) return
    if (blocks.length === 0) return
    if (blocks.length >= wantBlocks) return
    const nextId = blocks[blocks.length - 1]?.nextId
    if (!nextId || fetchedRef.current.has(nextId)) return
    fetchedRef.current.add(nextId)
    // Generasi yang sama dengan chapterId saat ini: kalau rute berganti saat
    // request rantai masih jalan, hasilnya tidak boleh masuk ke komik baru.
    const gen = genRef.current
    const ctrl = new AbortController()
    const chainHandle = handleOf(nextId) ?? params.handle ?? null
    const lockedSource =
      urlLockedSource ?? (chainHandle ? getSourceOverride(chainHandle, blocks[blocks.length - 1]?.titleKey) : null)
    loadChapter(nextId, ctrl.signal, { source: lockedSource })
      .then((d) => {
        if (genRef.current !== gen) return
        seedDirectCdnEnabled(d.direct_cdn_enabled !== false)
        pushBlock(toBlock(d))
      })
      .catch(() => {
        if (genRef.current !== gen) return
        // gagal: hentikan pembangunan rantai, jangan loop. Restore tetap
        // dicoba pada blok yang berhasil dimuat — tapi lepaskan kunci restore
        // supaya tidak deadlock, dan tawarkan lompat langsung ke chapter tujuan.
        fetchedRef.current.delete(nextId)
        setWantBlocks(blocks.length)
        const target = restoreKey
        pendingRef.current = null
        setRestoreKey(null)
        setRestoreTargetIdx(null)
        setRestoreFailed(target ?? nextId)
        showToastWithAction(
          `Gagal memulihkan rantai — lompat ke chapter tersimpan?`,
          'Lompat',
          () => {
            if (target) {
              pendingRef.current = null
              setWantBlocks(0)
              setRestoreFailed(null)
              navigate(lockedMarathonHref(target, urlLockedSource), { replace: true })
            } else {
              setRestoreFailed(null)
            }
          },
        )
      })
    return () => ctrl.abort()
  }, [blocks, wantBlocks, pushBlock, params.handle, urlLockedSource, restoreKey, navigate])

  // Layer 1 — stream micro-draft tiap blok yang baru dimuat (data-url tipis).
  useEffect(() => {
    if (blocks.length === 0) return
    // bersihkan abort stale
    for (const [id, ctrl] of draftStreamRefs.current) {
      if (!blocks.some((b) => b.chapterId === id)) {
        ctrl.abort()
        draftStreamRefs.current.delete(id)
        seededMicroRefs.current.delete(id)
      }
    }
    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi]
      if (b.images.length === 0) continue
      if (draftStreamRefs.current.has(b.chapterId)) continue
      // 0-RTT: tanam micro-preview inline SEBELUM stream SSE dimulai.
      const seeded: number[] = []
      const inline: Record<string, string> = {}
      ;(b.microPreviews ?? []).forEach((b64, i) => {
        if (typeof b64 === 'string' && b64.length > 0) {
          seeded.push(i)
          inline[`${b.chapterId}:${i}`] = `data:image/webp;base64,${b64}`
        }
      })
      if (inline) setMicroPreviews((prev) => ({ ...inline, ...prev }))
      seededMicroRefs.current.set(b.chapterId, seeded)
      const ctrl = new AbortController()
      draftStreamRefs.current.set(b.chapterId, ctrl)
      const onFrame = (f: DraftPreviewFrame) => {
        if (ctrl.signal.aborted) return
        const key = `${b.chapterId}:${f.i}`
        const url = toMicroDataUrl(f.b64)
        if (url) setMicroPreviews((prev) => (prev[key] ? prev : { ...prev, [key]: url }))
      }
      const saved = savedPosRef.current
      let startIdx = bi === readBlock ? Math.max(0, readInBlock - 1) : 0
      if (saved && saved.activeKey === b.chapterId && saved.pageId) {
        const idx = b.images.findIndex((img) => imgUrl(img) === saved.pageId)
        if (idx >= 0) startIdx = idx
      }
      // Direct CDN serves the original pixels; competing SSE draft requests
      // waste the channel and can slow the very source we just routed to.
      const skipDraft =
        isDirectCdnEnabled() &&
        canDirectCdn(b.images[0]) &&
        !slowLink() &&
        settings.prefetchMode !== 'hemat'
      if (!skipDraft) {
        void streamChapterDrafts(
          b.images,
          startIdx,
          onFrame,
          ctrl.signal,
          seededMicroRefs.current.get(b.chapterId) ?? [],
        )
      }
    }
  }, [blocks])

  /**
   * ---- PULIHKAN POSISI ---------------------------------------------------
   * Berjalan setelah blok tujuan benar-benar ada di DOM. Tinggi halaman
   * dipesan lewat rasio aspek (ComicImage + pageMemory), jadi posisi bisa
   * dihitung sebelum gambar decode — tapi retry di bawah tetap mengejar
   * sampai posisinya final, karena gambar di ATAS anchor bisa menyusul dan
   * menggeser layout.
   *
   * PENTING: halaman dicari lewat INDEKS (blok + halaman), BUKAN atribut
   * `src`. `ComicImage` sengaja TIDAK memasang `src` sampai gambar dekat
   * layar (hemat byte), jadi halaman tujuan belum punya `src` saat restore
   * berjalan — mencari lewat `src` tak pernah ketemu dan posisi selalu
   * kembali ke atas.
   */
  const applyRestore = useCallback((pageId: string, offsetRatio: number): boolean => {
    const root = flowRef.current
    if (!root) return false
    // cari (blok, halaman) pemilik `pageId` dari DATA, bukan dari DOM
    let bi = -1
    let pi = -1
    for (let i = 0; i < blocks.length && bi < 0; i++) {
      const idx = blocks[i].images.findIndex((s) => imgUrl(s) === pageId)
      if (idx >= 0) {
        bi = i
        pi = idx
      }
    }
    if (bi < 0) return false
    const el = root.querySelector<HTMLElement>(`[data-reader-page][data-b="${bi}"][data-page="${pi}"]`)
    if (!el) return false
    const positioned = setScrollToAnchor(el, { offsetRatio })
    const panel = el.querySelector<HTMLImageElement>('img[data-page]')
    const ok = positioned && !!panel?.complete && panel.naturalWidth > 0
    if (ok) {
      // Jangan biarkan progres transient (0, 1) menimpa posisi restore
      // setelah `pendingRef.current` dibersihkan.
      setReadBlock(bi)
      setReadInBlock(pi + 1)
    }
    return ok
  }, [blocks])

  // Windowing: halaman tujuan restore harus HIDUP walau di luar jendela ±10
  // di sekitar posisi scroll saat ini — kalau tidak, img[data-b][data-page]
  // tujuan tidak pernah ada di DOM dan restore gagal selamanya.
  useEffect(() => {
    const p = pendingRef.current
    if (!p) return
    let acc = 0
    for (let bi = 0; bi < blocks.length; bi += 1) {
      const idx = blocks[bi].images.findIndex((s) => imgUrl(s) === p.pageId)
      if (idx >= 0) {
        setRestoreTargetIdx((prev) => (prev === acc + idx ? prev : acc + idx))
        return
      }
      acc += blocks[bi].images.length
    }
  }, [blocks])

  useEffect(() => {
    const p = pendingRef.current
    if (!p) return
    if (blocks.length === 0) return
    // blok tujuan harus sudah ada; kalau belum, tunggu (efek jalan lagi
    // setiap `blocks` bertambah)
    if (restoreKey && !blocks.some((b) => b.chapterId === restoreKey)) return
    let raf = 0
    let tries = 0
    const attempt = () => {
      raf = 0
      const cur = pendingRef.current
      if (!cur) return
      if (applyRestore(cur.pageId, cur.offsetRatio)) {
        pendingRef.current = null
        setRestoreTargetIdx(null)
        announceRestore(cur.pageId)
        return
      }
      // ~3 detik: berhenti memaksa, jangan rebut kendali scroll dari pembaca
      if (++tries > 180) {
        pendingRef.current = null
        setRestoreTargetIdx(null)
        return
      }
      raf = requestAnimationFrame(attempt)
    }
    raf = requestAnimationFrame(attempt)
    return () => {
      if (raf) cancelAnimationFrame(raf)
    }
  }, [blocks, restoreKey, applyRestore])

  const totalPages = blocks.reduce((n, b) => n + b.images.length, 0)
  const head = blocks[0]
  const tail = blocks[blocks.length - 1]

  // chapter TERAKHIR — dipakai gerbang chaining DAN (di bawah) jaring
  // pengaman scroll, jadi dideklarasikan sebelum keduanya.
  const lastBlock = blocks[blocks.length - 1]

  /**
   * GERBANG CHAINING — indeks global gambar yang SUDAH beres (termuat ATAU
   * gagal). Gagal ikut dihitung supaya satu gambar rusak tidak menahan rantai
   * selamanya; pembaca tetap melihat chip "Coba lagi" di tempatnya.
   */
  // `settled` dihapus: gate chaining tidak lagi menunggu semua gambar blok
  // terakhir beres (perfC H1) — progres baca (`readBlock`+`readInBlock`)
  // yang menentukan kapan chaining nyala, jadi set ini tak diperlukan.

  const lastBlockReady = !!lastBlock?.images.length
  /** true saat rantai pemulihan masih dibangun — penulisan posisi DIJEDA. */
  const restoringChain = wantBlocks > 0 && blocks.length < wantBlocks

  // progres: chapter + halaman yang SEDANG dibaca (readBlock/readInBlock),
  // bukan tailIdx (= halaman terakhir yang termuat). Chaining sering memuat
  // chapter berikutnya lebih awal; memakai tailIdx membuat resume lompat ke
  // Chapter 1/awal rantai saat pembaca keluar dari chapter tengah.
  // Micro-preview map difilter tiap blok berubah: entri dari block yang
  // sudah jauh di belakang dibuang dan total entri dibatasi. Tanpa ini,
  // rantai 40 chapter × ratusan halaman menyimpan ribuan data-url base64.
  useEffect(() => {
    const liveBlocks = new Set(blocks.map((b) => b.chapterId))
    const behind = new Set(
      blocks.slice(0, Math.max(0, readBlock - 4)).map((b) => b.chapterId),
    )
    setMicroPreviews((prev) => {
      const entries = Object.entries(prev).filter(([key]) => {
        const sep = key.lastIndexOf(':')
        const blockId = sep >= 0 ? key.slice(0, sep) : key
        return liveBlocks.has(blockId) && !behind.has(blockId)
      })
      entries.sort((a, b) => blocks.findIndex((x) => x.chapterId === a[0].slice(0, a[0].lastIndexOf(':')))
        - blocks.findIndex((x) => x.chapterId === b[0].slice(0, b[0].lastIndexOf(':'))))
      const capped = entries.slice(-MAX_MICRO_PREVIEWS)
      if (capped.length === Object.keys(prev).length &&
          capped.every(([k, v], i) => Object.entries(prev)[i][0] === k && Object.entries(prev)[i][1] === v)) {
        return prev
      }
      return Object.fromEntries(capped)
    })
  }, [blocks, readBlock])

  useEffect(() => {
    if (blocks.length === 0) return
    if (pendingRef.current || restoringChain) return
    const owner = blocks[readBlock] ?? blocks[0]
    if (!owner) return
    const ownerKey = lastWrittenPosRef.current
      ? positionKey(
          blocks[0].chapterId,
          lastWrittenPosRef.current.owner.chapterId,
          lastWrittenPosRef.current.anchor.pageId,
          lastWrittenPosRef.current.anchor.offsetRatio,
          blocks.length,
        )
      : null
    if (ownerKey && ownerKey === lastCommittedKeyRef.current) return
    const local = Math.max(0, readInBlock - 1)
    const head = blocks[0]
    const anchor = lastWrittenPosRef.current?.anchor ?? {
      pageId: owner.images[local] ? imgUrl(owner.images[local]) : '',
      offsetRatio: 0,
    }
    lastCommittedKeyRef.current = ownerKey ?? positionKey(
      head.chapterId, owner.chapterId, anchor.pageId, anchor.offsetRatio, blocks.length,
    )
    // Riwayat rak: Reader memanggil recordRead di :153; maraton sebelumnya
    // tidak pernah — jadi sesi maraton tidak muncul di "Lanjut membaca"
    // maupun Rak. Ini yang membuat mode unggulan produk itu "tidak ada"
    // di riwayat.
    didOpenChapter(
      {
        titleKey: owner.titleKey,
        number: owner.number ?? String(owner.chapterId),
        title: owner.title,
        coverUrl: owner.coverUrl,
        source: owner.source ?? '',
        handle: owner.handle,
      },
      { rakOnly: true },
    )
    // TERAKHIR — pageId = gambar halaman yang sedang dibaca. Posisi presisi
    // (offsetRatio) ditulis marathonMemory di bawah, jangan ditimpa 0 di sini.
    save({
      seriesId: head?.seriesId ?? owner.seriesId ?? owner.chapterId,
      seriesTitle: owner.seriesTitle ?? head?.seriesTitle ?? null,
      chapterId: owner.chapterId,
      chapterName: owner.chapterName,
      page: local,
      progress: (local + 1) / Math.max(1, owner.images.length),
      pageId: owner.images[local] ? imgUrl(owner.images[local]) : undefined,
      offsetRatio: lastWrittenPosRef.current?.anchor.offsetRatio ?? 0,
      source: owner.source ?? null,
      handle: owner.handle || head?.handle || null,
      titleKey: owner.titleKey ?? head?.titleKey ?? null,
      mode: 'marathon',
    })
  }, [readBlock, readInBlock, blocks, save, restoringChain])

  /**
   * ---- SIMPAN POSISI MARATON (presisi) -----------------------------------
   * Ditulis saat scroll (throttle rAF), saat halaman berganti, dan saat
   * halaman ditinggalkan. Dilewati selama restore berjalan (`pending`) supaya
   * scroll programatik tidak menimpa posisi yang sedang dipulihkan.
   *
   * Yang disimpan: halaman yang sedang ditatap (`pageId`) + kedalaman posisi
   * mata di halaman itu (`offsetRatio`), blok aktif, dan jumlah blok yang
   * sudah termuat. Itu yang membuat "Buka Maraton" bisa kembali TEPAT ke
   * tempat pembaca berhenti, bukan ke awal rantai.
   */
  useEffect(() => {
    if (blocks.length === 0) return
    if (!head) return
    let raf = 0
    let lastPage = ''
    let lastAt = 0
    let pendingPos: WrittenPos | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    const commit = (pos: WrittenPos, force: boolean) => {
      const { owner, ownerIdx, localIdx, anchor, seriesKey } = pos
      // Idempotent: identitas posisi (2 desimal) + chapter aktif + jumlah blok
      // sama → jangan menulis localStorage lagi. Force boundary/pagehide boleh
      // menimpa Timer yang masih menggantung, tapi tetap skip bila identik.
      const key = positionKey(
        head.chapterId, owner.chapterId, anchor.pageId, anchor.offsetRatio, blocks.length,
      )
      if (!force && key === lastCommittedKeyRef.current) return
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      lastCommittedKeyRef.current = key
      marathon.save({
        chapterKey: head.chapterId,
        seriesKey,
        activeKey: owner.chapterId,
        pageId: anchor.pageId,
        offsetRatio: anchor.offsetRatio,
        blocks: blocks.length,
        chapterIdx: ownerIdx,
      })
      // Sinkron tiga sumber: marathonMemory (posisi rantai presisi),
      // useProgress (riwayat "Lanjut membaca") dan rakStore (rak/riwayat).
      save({
        seriesId: head?.seriesId ?? owner.seriesId ?? owner.chapterId,
        seriesTitle: owner.seriesTitle ?? head?.seriesTitle ?? null,
        chapterId: owner.chapterId,
        chapterName: owner.chapterName,
        page: localIdx,
        progress: (localIdx + 1) / Math.max(1, owner.images.length),
        pageId: anchor.pageId,
        offsetRatio: anchor.offsetRatio,
        source: owner.source ?? null,
        handle: owner.handle || head?.handle || null,
        titleKey: owner.titleKey ?? head?.titleKey ?? null,
        mode: 'marathon',
      })
      didOpenChapter(
        {
          titleKey: owner.titleKey ?? head?.titleKey,
          number: owner.number ?? String(owner.chapterId),
          title: owner.title,
          coverUrl: owner.coverUrl,
          source: owner.source ?? '',
          handle: owner.handle,
        },
        { rakOnly: true },
      )
    }

    const flushLast = () => {
      const pos = pendingPos ?? lastWrittenPosRef.current
      if (pos) commit(pos, true)
    }
    flushRef.current = flushLast

    const write = (force: boolean) => {
      // restore / pembangunan rantai sedang berjalan → jangan tulis posisi
      // hasil scroll programatik.
      if (pendingRef.current || restoringChain) return
      const root = flowRef.current
      if (!root) return
      // Scroll ke atas saat pagehide TIDAK boleh menimpa posisi terakhir.
      // Guard lama `lastWriteYRef.current > 240 && window.scrollY < lastWriteYRef.current - 120`
      // kini HANYA dipakai saat force (pagehide/unmount) — non-force (user
      // settle / seekPage) boleh menulis ulang saat gulir ke atas.
      if (
        force &&
        window.scrollY === 0 &&
        lastWriteYRef.current > 240 &&
        lastWriteYRef.current - window.scrollY > 120
      ) {
        flushLast()
        return
      }
      // Identitas halaman dari DATA (blok+halaman → URL), bukan `src`:
      // ComicImage belum memasang src untuk halaman di luar jendela ±10.
      // Semua pembungkus `[data-reader-page][data-b]` (termasuk spacer)
      // ikut diukur sehingga anchor tidak pernah snap kembali ke 0.
      const geometry = measurePages(
        root,
        (el) => {
          const bi = Number((el as HTMLElement).dataset.b ?? '-1')
          const pi = Number((el as HTMLElement).dataset.page ?? '-1')
          const url = blocks[bi]?.images[pi]
          return url ? imgUrl(url) : null
        },
        '[data-reader-page][data-b]',
      )
      const pageIds = geometry.map((g) => g.pageId)
      const pageTops = geometry.map((g) => g.top)
      const pageHeights = geometry.map((g) => g.height)
      if (pageIds.length === 0) return
      const anchor = anchorFrom(
        head.chapterId,
        pageIds,
        window.scrollY,
        window.innerHeight,
        pageTops,
        pageHeights,
      )
      if (!anchor) return
      const now = Date.now()
      if (!force && anchor.pageId === lastPage && now - lastAt < 400) return
      // Scroll sengaja ke ATAS (setelah user settle atau seekPage) = bacaan
      // ulang yang sah → perbarui anchor ke halaman sebelumnya. Guard hanya
      // untuk glitch scrollY===0 saat force (pagehide / unmount) yang
      // dulu menimpa posisi dengan Chapter 1.
      void lastWriteYRef.current
      lastPage = anchor.pageId
      lastAt = now
      lastWriteYRef.current = window.scrollY
      // blok pemilik halaman ini → `activeKey` + indeksnya
      let owner = head
      let ownerIdx = 0
      let localIdx = 0
      for (let i = 0; i < blocks.length; i++) {
        const li = blocks[i].images.findIndex((s) => imgUrl(s) === anchor.pageId)
        if (li >= 0) {
          owner = blocks[i]
          ownerIdx = i
          localIdx = li
          break
        }
      }
      const seriesKey =
        head.handle && head.handle !== ''
          ? head.handle
          : String(head.seriesId ?? head.chapterId)
      const pos: WrittenPos = {
        owner,
        ownerIdx,
        localIdx,
        anchor: { pageId: anchor.pageId, offsetRatio: anchor.offsetRatio },
        seriesKey,
        scrollY: window.scrollY,
      }
      const boundary = !force && ownerIdx !== lastWrittenPosRef.current?.ownerIdx
      if (boundary || force) {
        commit(pos, force)
        return
      }
      // Non-boundary: debounce penulisan localStorage. Posisi tetap disimpan
      // di ref supaya flush (pagehide/visibilitychange) memakai anchor terbaru.
      lastWrittenPosRef.current = pos
      pendingPos = pos
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        commit(pos, false)
      }, 220)
    }

    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(() => {
        raf = 0
        write(false)
      })
    }
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushRef.current()
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    window.addEventListener('pagehide', onHide)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('pagehide', onHide)
      document.removeEventListener('visibilitychange', onHide)
      if (raf) cancelAnimationFrame(raf)
      if (timer) clearTimeout(timer)
      // keluar dari maraton → simpan posisi terakhir
      flushRef.current()
    }
    // `blocks` di dependensi: blok baru mengubah pemilik halaman/indeks blok.
    // `marathon` sengaja tidak (save stabil per render store).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocks, head?.chapterId, marathon.save])

  // maraton = chaining selalu aktif (tanpa hambatan).
  const chainExhausted = blocks.length >= MAX_BLOCKS || (tail && !tail.nextId)

  // ---- ANTREAN UPDATE (client-side) --------------------------------------
  const queueItem = queueState?.items[queueState.currentIndex]
  const nextQueueItem = queueState?.items[queueState.currentIndex + 1]
  const activeQueueChapter =
    blocks[readBlock]?.number ?? blocks[readBlock]?.chapterNumber ?? blocks[0]?.number ?? blocks[0]?.chapterNumber
  useEffect(() => {
    if (!inQueue || !queueState?.active || !queueItem) return
    const markKey = `${queueState.currentIndex}:${queueItem.titleKey}:${activeQueueChapter ?? queueItem.targetChapter}`
    if (queueMarkedRef.current === markKey) return
    queueMarkedRef.current = markKey
    markQueueItemRead(queueState, activeQueueChapter)
  }, [inQueue, queueState, queueItem, activeQueueChapter])

  // Observer khusus untuk akhir antrean. Jangan sentuh observer chaining yang
  // ada di bawah: itu punya kerja sendiri (menambah blok chapter berikutnya).
  useEffect(() => {
    if (!inQueue || !queueState?.active || !chainExhausted || restoringChain) {
      setQueueEnd(false)
      return
    }
    const el = bottomRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setQueueEnd(true)
          io.disconnect()
        }
      },
      { rootMargin: '0px 0px 120px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [inQueue, queueState?.active, chainExhausted, restoringChain, blocks.length])

  const exitQueue = () => {
    if (!queueState) return
    if (queueItem) markQueueItemRead(queueState, activeQueueChapter)
    const next = { ...queueState, active: false }
    saveReadingQueue(next)
    setQueueState(next)
    setQueueDrawerOpen(false)
  }
  const goQueueIndex = (index: number) => {
    if (!queueState?.items[index]) return
    if (queueItem) markQueueItemRead(queueState, activeQueueChapter)
    const next = { ...queueState, currentIndex: index, active: true }
    saveReadingQueue(next)
    navigate(queueReaderHref(next.items[index]))
  }
  const goQueueNext = () => {
    if (!queueState || !nextQueueItem) return
    if (queueItem) markQueueItemRead(queueState, activeQueueChapter)
    const next = advanceReadingQueue(queueState)
    saveReadingQueue(next)
    navigate(queueReaderHref(nextQueueItem))
  }

  // Progres baca SEBENARNYA (= posisi scroll), bukan posisi muat: chaining
  // sudah memuat chapter berikutnya lebih dulu, jadi progres harus mengikuti
  // chapter yang sedang dilihat pembaca. Dihitung dari DOM (midpoint setiap
  // gambar vs tengah viewport), di-throttle rAF agar halus.
  useEffect(() => {
    let raf = 0
    const compute = () => {
      raf = 0
      const total = document.documentElement.scrollHeight - window.innerHeight
      if (hairlineRef.current) {
        const p = total > 0 ? Math.min(1, window.scrollY / total) : 0
        hairlineRef.current.style.transform = `scaleX(${p})`
      }
      const root = flowRef.current
      if (!root) return
      // Selama restore / pembangunan rantai, jangan biarkan scroll programatik
      // menggeser readBlock/readInBlock ke 0.
      if (pendingRef.current || restoringChain) return
      const mid = window.scrollY + window.innerHeight * 0.5
      const pages = Array.from(root.querySelectorAll<HTMLElement>('[data-reader-page][data-b]'))
      // Biner: wrappers berurutan menaik menurut top dokumen.
      // Cari wrapper terakhir yang midpoint-nya < mid → O(log N), bukan O(N)
      // untuk ratusan panel dalam rantai maraton.
      let lo = 0
      let hi = pages.length - 1
      let found = -1
      const midpointOf = (el: HTMLElement) => {
        const r = el.getBoundingClientRect()
        return r.top + window.scrollY + r.height / 2
      }
      while (lo <= hi) {
        const m = (lo + hi) >> 1
        if (midpointOf(pages[m]) < mid) {
          found = m
          lo = m + 1
        } else {
          hi = m - 1
        }
      }
      let bi = 0
      let pageInBlock = 1
      if (found >= 0) {
        const el = pages[found]
        bi = Number(el.dataset.b ?? '0')
        // Windowing mengganti halaman lama dengan spacer (tanpa <img>),
        // jadi hitung dari pembungkus + data-page, bukan <img> yang hanya
        // ada di jendela ±10. readBlock TIDAK boleh snap ke 0.
        const p = Number(el.dataset.page ?? '0')
        pageInBlock = Number.isFinite(p) ? p + 1 : found + 1
      }
      setReadBlock(bi)
      setReadInBlock(Math.max(1, pageInBlock))
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(compute)
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    compute()
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [blocks, restoringChain])

  const curBlock = blocks[readBlock] ?? blocks[0]
  // Crossfade HANYA saat blok aktif berganti chapter (reader melintasi
  // boundary), bukan saat `pushBlock` menambah chapter di latar belakang.
  const activeChapterId = curBlock?.chapterId ?? null
  const prevActiveChapterRef = useRef(activeChapterId)
  const [crossedChapter, setCrossedChapter] = useState(false)
  useEffect(() => {
    if (prevActiveChapterRef.current === activeChapterId) return
    prevActiveChapterRef.current = activeChapterId
    setCrossedChapter(true)
    const t = setTimeout(() => setCrossedChapter(false), 120)
    return () => clearTimeout(t)
  }, [activeChapterId])
  const curLen = curBlock?.images.length ?? 0
  const activeBlockStart = blocks.slice(0, readBlock).reduce((n, b) => n + b.images.length, 0)
  const activePage = activeBlockStart + readInBlock
  const seekPage = (page: number) => {
    const el = flowRef.current?.querySelector<HTMLElement>(`[data-reader-page="${page - 1}"]`)
    if (!el) return
    const y = el.getBoundingClientRect().top + window.scrollY - 72
    const currentY = window.scrollY
    // Panel sudah di posisi tepat → jangan scrollTo sama sekali (per-frame
    // jitter). Beda < 2px dianggap settle.
    if (Math.abs(currentY - y) <= 2) {
      seekTargetRef.current = null
      return
    }
    // Stabilkan target ~600ms: Gambar yang decode di atas target bisa
    // menggeser layout, jadi paksa posisi sekali lagi sampai settle.
    seekTargetRef.current = { y, until: Date.now() + 600 }
    window.scrollTo({
      top: y,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
    })
  }
  useEffect(() => {
    const cancel = () => { seekTargetRef.current = null }
    window.addEventListener('wheel', cancel, { passive: true, once: true })
    window.addEventListener('touchstart', cancel, { passive: true, once: true })
    let raf = 0
    const stabilize = () => {
      raf = 0
      const target = seekTargetRef.current
      if (!target) return
      if (Date.now() > target.until) {
        seekTargetRef.current = null
        return
      }
      // Hanya koreksi bila benar-benar meleset >4px — hindari scrollTo
      // per-frame saat posisi sudah stabil (jitter).
      if (Math.abs(window.scrollY - target.y) > 4) {
        window.scrollTo({ top: target.y })
      }
      raf = requestAnimationFrame(stabilize)
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(stabilize)
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('wheel', cancel)
      window.removeEventListener('touchstart', cancel)
      window.removeEventListener('scroll', onScroll)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [])
  const { gotoReader } = useModeSwitch(chapterId, curBlock)
  // Keluar maraton dari menu/sheet: balik ke reader biasa di chapter yang SEDANG
  // dibaca (blok aktif, bukan blok pertama rantai), dengan posisi baca maraton
  // dari sesi tersimpan. Dulunya ada di tombol apung.
  const exitMarathon = useCallback(() => {
    const saved = marathon.forChapter(head?.chapterId ?? chapterId)
    // Blok aktif sebenarnya dari sesi tersimpan (saved.activeKey) — bukan
    // curBlock yang bisa stale karena scroll ke atas untuk memunculkan chrome.
    const activeBlock =
      blocks.find((b) => b.chapterId === saved?.activeKey) ?? curBlock ?? head
    const activeChapterId =
      activeBlock?.chapterId ?? saved?.activeKey ?? head?.chapterId ?? chapterId
    // Posisi baca: anchor DOM HIDUP dari blok aktif sekarang (bukan state
    // tersimpan yang bisa basi), dengan marathon store sebagai fallback offset.
    const root = flowRef.current
    let liveAnchor: { pageId: string; offsetRatio: number } | null = null
    if (root && activeBlock && activeBlock.images.length > 0) {
      const geometry = measurePages(
        root,
        (el) => {
          const bi = Number((el as HTMLElement).dataset.b ?? '-1')
          const pi = Number((el as HTMLElement).dataset.page ?? '-1')
          const url = blocks[bi]?.images[pi]
          return url ? imgUrl(url) : null
        },
        '[data-reader-page][data-b]',
      )
      const a = anchorFrom(
        head?.chapterId ?? chapterId,
        geometry.map((g) => g.pageId),
        window.scrollY,
        window.innerHeight,
        geometry.map((g) => g.top),
        geometry.map((g) => g.height),
      )
      if (a) liveAnchor = a
    }
    const pageId =
      liveAnchor?.pageId ??
      saved?.pageId ??
      activeBlock?.images[readInBlock - 1] ??
      activeBlock?.images[0]
    if (pageId) {
      gotoReader(
        {
          seriesId: activeBlock?.seriesId ?? head?.seriesId ?? chapterId,
          seriesTitle: activeBlock?.seriesTitle ?? head?.seriesTitle ?? null,
          chapterId: activeChapterId,
          chapterName: activeBlock?.chapterName ?? head?.chapterName ?? '',
          page: Math.max(0, readInBlock - 1),
          progress: readInBlock / Math.max(1, activeBlock?.images.length ?? 1),
          pageId,
          offsetRatio: saved?.offsetRatio ?? 0,
          // anchor DOM live dipakai saat saved basi (lihat liveAnchor di atas).
          source: activeBlock?.source ?? head?.source ?? null,
          handle: activeBlock?.handle ?? head?.handle ?? null,
          titleKey: activeBlock?.titleKey ?? head?.titleKey ?? null,
          mode: 'normal',
        },
        activeChapterId,
      )
    } else {
      gotoReader()
    }
  }, [marathon, head, chapterId, blocks, curBlock, readInBlock, gotoReader])

  // Track completed panels even if their block becomes active after they load.
  const [settledPages, setSettledPages] = useState<Map<string, Set<number>>>(() => new Map())
  const settledInBlock = curBlock ? settledPages.get(curBlock.chapterId) : undefined
  const settledCount = settledInBlock?.size ?? 0

  // Cold-load lambat: setelah 4 detik tanpa blok / error, tawarkan "Segarkan".
  useEffect(() => {
    if (blocks.length > 0 || error) {
      setSlowLoading(false)
      return
    }
    const timer = setTimeout(() => setSlowLoading(true), 4000)
    return () => clearTimeout(timer)
  }, [blocks.length, error, chapterId, attempt])

  /** Retry cold load: purge URL di service worker lalu fetch ulang. */
  const retryColdLoad = useCallback(() => {
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
      const u = parseUnifiedKey(chapterId)
      const url = u
        ? `/api/unified/chapter/${encodeURIComponent(u.handle)}/${encodeURIComponent(u.number)}`
        : `/api/chapter/${encodeURIComponent(chapterId)}`
      navigator.serviceWorker.controller.postMessage({ type: 'PURGE_URL', url })
    }
    setError(null)
    setSlowLoading(false)
    setAttempt((a) => a + 1)
  }, [chapterId])

  /** Retry blok kosong / gagal di tengah rantai, tanpa me-reset seluruh chain. */
  const retryBlock = useCallback(
    (bi: number) => {
      const b = blocks[bi]
      if (!b) return
      fetchedRef.current.delete(b.chapterId)
      const ctrl = new AbortController()
      const lockedSource =
        urlLockedSource ?? (b.handle ? getSourceOverride(b.handle, b.titleKey) : null)
      loadChapter(b.chapterId, ctrl.signal, { source: lockedSource })
        .then((d) => {
          seedDirectCdnEnabled(d.direct_cdn_enabled !== false)
          const fresh = toBlock(d, b.handle)
          if (!fresh.images.length) {
            pushToast('Chapter masih kosong dari sumber ini — coba ganti sumber.')
            return
          }
          setBlocks((prev) => prev.map((x, i) => (i === bi ? fresh : x)))
          pushToast('Chapter berhasil dimuat ulang.')
        })
        .catch(() => pushToast('Gagal memuat ulang chapter — coba lagi nanti.'))
    },
    [blocks, urlLockedSource],
  )

  /** Buka Sheet Preferensi langsung dari kartu error (sourceSwap). */
  const openSourceSwap = useCallback(() => {
    setMenuOpen(false)
    setSheetOpen(true)
  }, [])

  // Ekspor PDF (unified-only) + unduh offline (paritas reader biasa).
  useEffect(() => {
    setPdfResult(null)
  }, [chapterId])
  const onExportPdf = useCallback(async () => {
    const u = parseUnifiedKey(curBlock?.chapterId ?? chapterId)
    if (!u || exportingPdf) return
    setExportingPdf(true)
    setToast('Membuat PDF…')
    try {
      const res = await unifiedApi.downloadPdf(u.handle, u.number)
      const delivered = await saveGeneratedPdf(res.id, res.filename)
      if (delivered) {
        setPdfResult(null)
        setToast(`PDF siap: ${res.filename} — unduhan dimulai`)
      } else {
        setPdfResult({ id: res.id, filename: res.filename })
        setToast('PDF sudah dibuat, tapi unduhan otomatis gagal — ambil lewat tombol di bawah.')
      }
    } catch {
      setToast('Gagal membuat PDF — coba lagi nanti.')
    } finally {
      setExportingPdf(false)
    }
  }, [curBlock?.chapterId, chapterId, exportingPdf])
  const onOfflineDownload = useCallback(async () => {
    const imgs = curBlock?.images ?? []
    if (downloading || imgs.length === 0) return
    setDownloading(true)
    setToast('Mengunduh offline…')
    let last = 0
    const persistedIndices: number[] = []
    const { ok, fail } = await downloadChapterImages(
      imgs,
      (done) => {
        if (done !== last) {
          last = done
          setToast(`Mengunduh offline… ${done}/${imgs.length}`)
        }
      },
      undefined,
      {
        requireCacheAck: true,
        onPageResult: (idx, saved) => {
          if (saved) persistedIndices.push(idx)
        },
      },
    )
    const blockChapterId = curBlock?.chapterId ?? chapterId
    const h = parseUnifiedKey(blockChapterId)?.handle
    const src =
      urlLockedSource ??
      (h ? getSourceOverride(h, curBlock?.titleKey) : null) ??
      curBlock?.source ??
      null
    if (persistedIndices.length > 0 && blockChapterId) {
      markChapterPagesPersisted(blockChapterId, src, persistedIndices)
    }
    try {
      await loadChapter(blockChapterId, undefined, { source: src })
    } catch {
      /* metadata already in memory */
    }
    setDownloading(false)
    setToast(
      fail === 0
        ? `Chapter tersimpan offline (${ok} halaman).`
        : `Tersimpan ${ok}, ${fail} gagal — coba lagi nanti.`,
    )
  }, [downloading, curBlock, chapterId, urlLockedSource])

  const activeBufferRef = useRef<ActiveChapterBufferHandle | null>(null)
  const readInBlockRef = useRef(0)
  readInBlockRef.current = Math.max(0, readInBlock - 1)
  const settledPagesRef = useRef(settledPages)
  settledPagesRef.current = settledPages
  const curBlockKey = curBlock?.chapterId ?? ''
  const curBlockSource = urlLockedSource ?? curBlock?.source ?? null
  const curBlockSettledCount = curBlockKey ? (settledPages.get(curBlockKey)?.size ?? 0) : 0

  // Opportunistically buffer the active marathon block after visible and
  // predicted pages settle; aborts immediately on block/source switch or unmount.
  useEffect(() => {
    const imgs = curBlock?.images ?? []
    if (!curBlockKey || imgs.length === 0) return
    const ctrl = new AbortController()
    const handle = startActiveChapterBuffer({
      chapterKey: curBlockKey,
      source: curBlockSource,
      images: imgs,
      getActiveIndex: () => readInBlockRef.current,
      isPriorityWindowSettled: (startIdx, endIdx) => {
        const settled = settledPagesRef.current.get(curBlockKey)
        if (!settled) return false
        for (let idx = startIdx; idx <= endIdx; idx++) {
          if (!settled.has(idx)) return false
        }
        return true
      },
      prefetchMode: settings.prefetchMode,
      networkQuality: settings.networkQuality,
      forceHd: forceHdChapter,
      signal: ctrl.signal,
    })
    activeBufferRef.current = handle
    return () => {
      ctrl.abort()
      handle.stop()
      if (activeBufferRef.current === handle) activeBufferRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curBlockKey, curBlockSource, curLen, settings.prefetchMode, settings.networkQuality, forceHdChapter])

  useEffect(() => {
    activeBufferRef.current?.kick()
  }, [readInBlock, curBlockSettledCount])

  // Putar otomatis: hook useReaderSettings sudah menjalankan useAutoScroll;
  // di sini hanya menyediakan kendali pill (pause/speed/stop) & jeda saat
  // sheet/menu terbuka.
  const autoPaused = menuOpen || sheetOpen || chapterPickerOpen || restartConfirm

  const unifiedParts = parseUnifiedKey(curBlock?.chapterId ?? chapterId)
  const swapHandle = curBlock?.handle || unifiedParts?.handle || handleOf(chapterId) || null
  const currentChapterNumber = curBlock?.number ?? unifiedParts?.number ?? null
  const sourceSwap = useReaderSourceSwap({
    handle: swapHandle,
    titleKey: curBlock?.titleKey ?? head?.titleKey,
    currentNumber: currentChapterNumber,
    enabled: Boolean(unifiedParts),
    sheetOpen,
  })

  const handleSelectSource = useCallback(
    async (nextSource: string | null) => {
      const bi = Math.max(0, Math.min(readBlock, Math.max(0, blocks.length - 1)))
      const activeBlock = blocks[bi]
      const targetHandle = sourceSwap.resolveTargetHandle(nextSource)
      const sourceName = sourceLabel(nextSource) ?? nextSource ?? 'Otomatis'
      const dismissAndSwap = (swap: () => void) => {
        // Tutup sheet lebih dulu: toast dipancarkan SETELAH overlay hilang
        // supaya tidak langsung tertimpa/terhapus oleh transisi sheet.
        dismissForNavigation()
        swap()
      }
      // Validasi dulu — jangan sekali-kali menimpa badge/blok aktif sebelum
      // chapter target terbukti tersedia. Sheet sudah menonaktifkan sumber
      // yang ketahuan kosong; loadChapter di bawah adalah jaring pengaman
      // untuk data yang berubah (atau gagal dimuat).
      if (
        !activeBlock ||
        !targetHandle ||
        !currentChapterNumber ||
        (nextSource && sourceSwap.unavailableSources.has(nextSource))
      ) {
        dismissForNavigation()
        pushToast(
          `Chapter ${currentChapterNumber ?? 'ini'} tidak tersedia di sumber ${sourceName}.`,
        )
        return
      }
      const startGlobal = blocks.slice(0, bi).reduce((n, b) => n + b.images.length, 0)
      const endGlobal = startGlobal + Math.max(0, activeBlock.images.length - 1)
      const firstEl = flowRef.current?.querySelector<HTMLElement>(`[data-reader-page="${startGlobal}"]`)
      const lastEl = flowRef.current?.querySelector<HTMLElement>(`[data-reader-page="${endGlobal}"]`)
      const blockTop = firstEl ? firstEl.getBoundingClientRect().top + window.scrollY : 0
      const blockBottom = lastEl
        ? lastEl.getBoundingClientRect().bottom + window.scrollY
        : document.documentElement.scrollHeight
      const ratio = computeScrollRatio(
        window.scrollY,
        blockTop,
        Math.max(1, blockBottom - blockTop),
        window.innerHeight,
      )
      const nextKey = unifiedKey(targetHandle, currentChapterNumber)
      setSwappingSource(true)
      // Use the source chosen in this sheet directly: `sourceSwap.selectedSource`
      // is captured before `saveOverride` runs and would lag one selection
      // behind. Auto (null) keeps backend fastest-source routing silent.
      const swapSource = normalizeSourceOverride(nextSource)
      let message: string
      try {
        // Memuat dulu: kalau chapter target gagal/empty, badge & blok aktif
        // tidak diubah sama sekali (atomic swap).
        const d = await loadChapter(nextKey, undefined, { source: swapSource })
        seedDirectCdnEnabled(d.direct_cdn_enabled !== false)
        if (!d.images?.length) throw new Error('chapter kosong')
        const newBlock = toBlock(d, targetHandle)
        dismissAndSwap(() => {
          sourceSwap.saveOverride(nextSource, targetHandle)
          // URL lock lama harus ikut berubah supaya restore/chaining berikutnya
          // tidak memakai sumber yang sudah ditinggalkan.
          const nextParams = new URLSearchParams(searchParams)
          if (swapSource === null) nextParams.delete('source')
          else nextParams.set('source', swapSource)
          setSearchParams(nextParams, { replace: true })
          pendingRef.current = null
          setWantBlocks(0)
          setRestoreKey(null)
          const replaced = blocks.slice(bi)
          for (const old of replaced) {
            fetchedRef.current.delete(old.chapterId)
            if (old.nextId) fetchedRef.current.delete(old.nextId)
            draftStreamRefs.current.get(old.chapterId)?.abort()
            draftStreamRefs.current.delete(old.chapterId)
            seededMicroRefs.current.delete(old.chapterId)
          }
          setMicroPreviews((prev) => Object.fromEntries(
            Object.entries(prev).filter(([key]) => !replaced.some((old) => key.startsWith(`${old.chapterId}:`))),
          ))
          setSettledPages((prev) => {
            const next = new Map(prev)
            next.delete(newBlock.chapterId)
            return next
          })
          pendingBlockSwapRef.current = { blockIndex: bi, chapterId: newBlock.chapterId, ratio }
          setBlocks((prev) => [...prev.slice(0, bi), newBlock])
          if (bi === 0 && nextKey !== chapterId) {
            skipResetForKeyRef.current = nextKey
            navigate(lockedMarathonHref(nextKey, swapSource), { replace: true })
          }
        })
        message = nextSource
          ? `Sumber diganti ke ${sourceName}`
          : 'Sumber diatur ke Otomatis'
      } catch {
        dismissForNavigation()
        message = `Chapter ${currentChapterNumber ?? 'ini'} tidak tersedia di sumber ${sourceName}.`
      }
      // Toast terakhir, setelah state swap/overlay selesai.
      pushToast(message)
      setSwappingSource(false)
    },
    [
      readBlock,
      blocks,
      sourceSwap,
      dismissForNavigation,
      currentChapterNumber,
      chapterId,
      navigate,
      searchParams,
      setSearchParams,
    ],
  )

  useEffect(() => {
    const swap = pendingBlockSwapRef.current
    if (!swap) return
    const targetBlock = blocks[swap.blockIndex]
    if (!targetBlock || targetBlock.chapterId !== swap.chapterId || targetBlock.images.length === 0) {
      return
    }
    const startGlobal = blocks.slice(0, swap.blockIndex).reduce((n, b) => n + b.images.length, 0)
    const endGlobal = startGlobal + targetBlock.images.length - 1
    const hasAllSizes =
      Array.isArray(targetBlock.imageSizes) &&
      targetBlock.imageSizes.length === targetBlock.images.length &&
      targetBlock.imageSizes.every((s) => s && s[0] > 0 && s[1] > 0)
    let raf = 0
    let tries = 0
    const cancelOnUserScroll = () => {
      pendingBlockSwapRef.current = null
      if (raf) cancelAnimationFrame(raf)
    }
    window.addEventListener('wheel', cancelOnUserScroll, { passive: true, once: true })
    window.addEventListener('touchstart', cancelOnUserScroll, { passive: true, once: true })
    const applyRatio = () => {
      raf = 0
      const cur = pendingBlockSwapRef.current
      if (!cur || cur.chapterId !== targetBlock.chapterId) return
      const firstEl = flowRef.current?.querySelector<HTMLElement>(`[data-reader-page="${startGlobal}"]`)
      const lastEl = flowRef.current?.querySelector<HTMLElement>(`[data-reader-page="${endGlobal}"]`)
      if (firstEl && lastEl) {
        const blockTop = firstEl.getBoundingClientRect().top + window.scrollY
        const blockBottom = lastEl.getBoundingClientRect().bottom + window.scrollY
        const blockHeight = Math.max(1, blockBottom - blockTop)
        const targetY = scrollYForRatio(cur.ratio, blockTop, blockHeight, window.innerHeight)
        window.scrollTo({ top: targetY })
      }
      if (hasAllSizes || ++tries > 120) {
        pendingBlockSwapRef.current = null
        return
      }
      raf = requestAnimationFrame(applyRatio)
    }
    raf = requestAnimationFrame(applyRatio)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      window.removeEventListener('wheel', cancelOnUserScroll)
      window.removeEventListener('touchstart', cancelOnUserScroll)
    }
  }, [blocks, settledCount])
  // Windowing: "memuat" = halaman yang SEDANG DIBACA (lokal blok aktif) belum
  // beres. Halaman di luar jendela tidak pernah diminta — menghitung semua
  // halaman blok membuat label ini menyala selamanya.
  const loadingImages =
    curLen > 0 && !settledInBlock?.has(Math.max(0, Math.min(readInBlock, curLen) - 1))
  // Subjudul toolbar memakai skala GLOBAL yang sama dengan scrubber footer
  // (pageCount = totalPages, activePage global): "Hal. X dari Y · Ch. z/w".
  // Status muat PER BLOK tetap terpisah di label "Memuat gambar…" supaya
  // pembaca tahu berapa panel blok aktif yang masih di jalan.
  const pageStatus = curLen
    ? `Hal. ${Math.min(Math.max(1, activePage), totalPages)} dari ${totalPages} · Ch. ${readBlock + 1}/${blocks.length}`
    : 'Hal. 0 dari 0'

  // Chapter yang SEDANG dibaca → tandai "sudah dibaca" (per akun).
  // Yang ditandai cuma blok yang jadi blok baca aktif — chapter berikutnya
  // yang sudah di-preload (chaining 80%) belum tentu dibaca user, jadi
  // jangan ditandai saat block masuk antrean.
  useEffect(() => {
    const b = blocks[readBlock]
    if (!b) return
    // Blok baca aktif terbuka → tandai "sudah dibaca" (per akun). Riwayat
    // rak dicatat terpisah di efek progress bawah (mengikuti perilaku asli).
    didOpenChapter(
      { titleKey: b.titleKey, number: b.number, handle: b.handle },
      { markOnly: true },
    )
  }, [blocks, readBlock])

  useLayoutEffect(() => {
    setLoadingNext(false)
    return () => {
      nextLoad.current?.abort()
      nextLoad.current = null
    }
  }, [chapterId, urlLockedSource, activeChapterId, curBlock?.source, swappingSource])

  const loadNext = useCallback((warm = false) => {
    const nextId = lastBlock?.nextId
    const fetched = fetchedRef.current
    if (!nextId || fetched.has(nextId)) return
    const currentHandle = lastBlock.handle ?? params.handle
    const lockedSource = urlLockedSource ??
      (currentHandle ? getSourceOverride(currentHandle, lastBlock.titleKey) : null)
    const warmKey = JSON.stringify([lastBlock.chapterId, nextId, lockedSource])
    if (warm && warmedNext.current.has(warmKey)) return
    if (warm) warmedNext.current.add(warmKey)

    fetched.add(nextId)
    const controller = new AbortController()
    const { signal } = controller
    nextLoad.current?.abort()
    nextLoad.current = controller
    const releasePending = () => { fetched.delete(nextId) }
    signal.addEventListener('abort', releasePending, { once: true })
    setLoadingNext(true)

    void loadChapter(nextId, signal, { source: lockedSource })
      .then((next) => {
        if (signal.aborted) return
        if (!next.images?.length) throw new Error('Empty next chapter')
        signal.removeEventListener('abort', releasePending)
        setNextLoadFailed(false)
        setLoadingNext(false)
        seedDirectCdnEnabled(next.direct_cdn_enabled !== false)
        pushBlock(toBlock(next))
        if (warm) return warmChapterPanels(next.images, signal, forceHdChapter)
      })
      .catch(() => {
        if (signal.aborted) return
        releasePending()
        setNextLoadFailed(true)
      })
      .finally(() => {
        if (nextLoad.current !== controller) return
        nextLoad.current = null
        setLoadingNext(false)
      })
  }, [lastBlock, params.handle, pushBlock, urlLockedSource, forceHdChapter])

  useEffect(() => {
    if (chainExhausted || restoringChain || swappingSource || !lastBlockReady) return
    if (readBlock !== blocks.length - 1) return
    let frame = 0
    const check = () => {
      frame = 0
      if (pendingRef.current) return
      const flow = flowRef.current
      const first = flow?.querySelector<HTMLElement>(`[data-reader-page="${activeBlockStart}"]`)
      const last = flow?.querySelector<HTMLElement>(`[data-reader-page="${activeBlockStart + curLen - 1}"]`)
      if (!first || !last) return
      if (shouldWarmNextChapter(first.getBoundingClientRect().top, last.getBoundingClientRect().bottom, window.innerHeight)) {
        loadNext(true)
      }
    }
    const scheduleCheck = () => {
      if (!frame) frame = requestAnimationFrame(check)
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleCheck)
    if (flowRef.current) observer?.observe(flowRef.current)
    scheduleCheck()
    window.addEventListener('scroll', scheduleCheck, { passive: true })
    window.addEventListener('resize', scheduleCheck)
    return () => {
      observer?.disconnect()
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', scheduleCheck)
      window.removeEventListener('resize', scheduleCheck)
    }
  }, [chainExhausted, restoringChain, swappingSource, lastBlockReady, readBlock, blocks.length, activeBlockStart, curLen, loadNext])

  useEffect(() => {
    if (chainExhausted || restoringChain || swappingSource || !lastBlockReady) return
    if (readBlock !== blocks.length - 1) return
    const el = bottomRef.current
    if (!el) return
    // Recover at the actual end even if progress tracking missed a jump.
    const io = new IntersectionObserver((entries) => {
      if (!pendingRef.current && entries.some((entry) => entry.isIntersecting)) loadNext()
    })
    io.observe(el)
    return () => io.disconnect()
  }, [chainExhausted, restoringChain, swappingSource, lastBlockReady, readBlock, blocks.length, loadNext])

  // Layar loading mengikuti tema kanvas reader — BUKAN selalu bg-night.
  // Permukaan memakai kelas kanvas yang SAMA dengan permukaan baca; kanvas
  // terang/kertas → teks gelap yang terbaca.
  const lightCanvas = settings.paperLight || settings.canvasTheme === 'terang'
  const darkCanvas = !lightCanvas
  const loadingSurface = lightCanvas
    ? 'reader-canvas-terang reader-canvas-paper'
    : settings.canvasTheme === 'sepia'
      ? 'reader-canvas-sepia'
      : settings.canvasTheme === 'oled'
        ? 'reader-canvas-oled'
        : settings.nightShift
          ? 'bg-night-dark'
          : 'reader-canvas'
  if (error) return (
    <>
      <Empty title="Gagal memuat mode maraton" body={error} />
      <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-center gap-2 px-4 py-4">
        <button
          type="button"
          onClick={retryColdLoad}
          className="min-h-11 rounded-xl bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white active:bg-brand-amber-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
        >
          Coba lagi
        </button>
        <Link
          to={readerHref(chapterId)}
          replace
          className="inline-flex min-h-11 items-center rounded-xl border border-white/25 bg-black/70 px-5 py-2.5 text-[13px] font-semibold text-white active:bg-black/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
        >
          Buka di reader biasa
        </Link>
      </div>
    </>
  )
  // Chapter KOSONG di cold load (blok pertama) — tetap tampilkan jalan keluar.
  if (blocks.length === 1 && blocks[0].images.length === 0) {
    return (
      <>
        <Empty
          title="Halaman tidak tersedia"
          body="Sumber belum mengirim halaman chapter ini. Coba lagi atau ganti sumber."
        />
        <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-center gap-2 px-4 py-4">
          <button
            type="button"
            onClick={() => retryBlock(0)}
            className="min-h-11 rounded-xl bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            Coba lagi
          </button>
          <button
            type="button"
            onClick={openSourceSwap}
            className="min-h-11 rounded-xl border border-white/25 bg-black/70 px-5 py-2.5 text-[13px] font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            Ganti sumber
          </button>
          <Link
            to={readerHref(chapterId)}
            replace
            className="inline-flex min-h-11 items-center rounded-xl border border-white/25 bg-black/70 px-5 py-2.5 text-[13px] font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            Buka di reader biasa
          </Link>
        </div>
        <SourceFallback
          source={blocks[0].source ?? 'sumber ini'}
          links={alternateSourceLinks(blocks[0])}
        />
      </>
    )
  }
  if (blocks.length === 0) {
    return (
      <div className={`flex min-h-dvh flex-col items-center justify-center gap-8 px-6 ${loadingSurface}`}>
        <div role="status" aria-live="polite" className="flex flex-col items-center gap-3">
          <span
            aria-hidden="true"
            className={`size-6 animate-spin rounded-full border-2 motion-reduce:animate-none ${
              lightCanvas ? 'border-black/15 border-t-brand-amber' : 'border-white/20 border-t-brand-red'
            }`}
          />
          <p className={`text-[14px] font-medium ${lightCanvas ? 'text-zinc-700' : 'text-white/85'}`}>
            Menyiapkan maraton…
          </p>
          <div className={`h-0.5 w-44 overflow-hidden rounded-full ${lightCanvas ? 'bg-black/10' : 'bg-white/15'}`}>
            <div
              className={`h-full w-1/3 animate-[loadbar_1.2s_ease-in-out_infinite] motion-reduce:animate-none rounded-full ${
                lightCanvas ? 'bg-brand-amber' : 'bg-brand-red'
              }`}
            />
          </div>
        </div>
        {slowLoading && (
          <button
            type="button"
            onClick={retryColdLoad}
            className={`min-h-11 rounded-xl border px-5 text-[13px] font-semibold focus-visible:outline-none focus-visible:ring-2 ${
              lightCanvas
                ? 'border-black/25 text-zinc-700 active:bg-black/5'
                : 'border-white/25 text-white/85 active:bg-white/10 focus-visible:ring-white/70'
            }`}
          >
            Segarkan
          </button>
        )}
        <button
          type="button"
          onClick={() => navigate(-1)}
          className={`min-h-11 rounded-xl border px-5 text-[13px] font-semibold focus-visible:outline-none focus-visible:ring-2 ${
            lightCanvas
              ? 'border-black/25 text-zinc-700 active:bg-black/5 focus-visible:ring-black/40'
              : 'border-white/25 text-white/85 active:bg-white/10 focus-visible:ring-white/70'
          }`}
        >
          Kembali
        </button>
        <style>{`@keyframes loadbar{0%{transform:translateX(-100%)}100%{transform:translateX(320%)}}`}</style>
      </div>
    )
  }

  const rawSeriesTitle = (curBlock?.seriesTitle ?? head?.seriesTitle ?? '').trim()
  const seriesTitle =
    rawSeriesTitle &&
    rawSeriesTitle !== curBlock?.handle &&
    rawSeriesTitle !== head?.handle &&
    rawSeriesTitle !== String(curBlock?.seriesId ?? '')
      ? rawSeriesTitle
      : null
  const chapterTitle = curBlock?.chapterName?.trim() || 'Maraton'
  const toolbarTitle =
    seriesTitle && !chapterTitle.toLowerCase().startsWith(seriesTitle.toLowerCase())
      ? `${seriesTitle} · ${chapterTitle}`
      : seriesTitle ?? chapterTitle
  // A11y: satu heading dokumen untuk pembaca layar ("<Seri> — <Chapter>").
  const readerHeading = [seriesTitle, chapterTitle].filter(Boolean).join(' — ') || 'Mode maraton'
  // Windowing DOM maraton: node hidup hanya di sekitar halaman GLOBAL aktif
  // (±10), digabung dengan halaman tujuan restore selagi restore berjalan —
  // jendela terikat posisi baca, bukan muat. Lihat readerWindow.ts.
  const pageWin = marathonWindowsHysteretic(
    blocks.map((b) => b.images.length),
    [Math.max(0, activePage - 1)],
    restoreTargetIdx == null ? [] : [restoreTargetIdx],
  )

  // Fullscreen menyembunyikan semua chrome (toolbar/footer/hairline) —
  // pembaca layar diberi tahu lewat status sr-only.
  const chromeHidden = !chrome.visible || fsActive
  const formatPagePreview = (page: number) => {
    let acc = 0
    for (let bi = 0; bi < blocks.length; bi += 1) {
      const len = blocks[bi].images.length
      if (page <= acc + len) {
        return `Ch. ${blocks[bi].number ?? bi + 1} · Hal. ${Math.max(1, page - acc)}`
      }
      acc += len
    }
    return `Hal. ${page}`
  }
  /** Navigasi footer in-stream ke blok bersebelahan yang SUDAH termuat. */
  const inStreamPrev = readBlock > 0 ? blocks[readBlock - 1] : null
  const inStreamNext = readBlock < blocks.length - 1 ? blocks[readBlock + 1] : null
  const scrollToBlock = (bi: number) => {
    const first = flowRef.current?.querySelector<HTMLElement>(
      `[data-reader-page][data-b="${bi}"]`,
    )
    if (!first) return
    window.scrollTo({
      top: first.getBoundingClientRect().top + window.scrollY - 72,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
    })
  }

  const handleShare = () => {
    // URL AKTIF dari blok yang sedang dibaca (bukan window.location.href yang
    // beku di blok 0 saat rantai bertambah lewat in-stream navigation).
    const url =
      typeof window !== 'undefined'
        ? new URL(curBlock ? marathonHref(curBlock.chapterId) : window.location.pathname, window.location.origin).href
        : marathonHref(chapterId)
    if (navigator.share) {
      navigator.share({ title: toolbarTitle, url }).catch(() => {})
      return
    }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(url)
        .then(() => setToast('Tautan halaman disalin'))
        .catch(() => setToast('Bagikan: salin URL halaman ini'))
      return
    }
    setToast('Bagikan: salin URL halaman ini')
  }

  return (
    <div
      className={`relative min-h-dvh overflow-x-clip ${
        lightCanvas
          ? 'reader-canvas-terang reader-canvas-paper'
          : settings.canvasTheme === 'oled'
            ? 'reader-canvas-oled'
            : settings.canvasTheme === 'sepia'
              ? 'reader-canvas-sepia'
              : settings.nightShift
                ? 'bg-night-dark'
                : 'reader-canvas'
      }`}
    >
      {/* A11y: heading dokumen tunggal — chrome reader sengaja tanpa heading,
          jadi pembaca layar punya titik orientasi "ini halaman apa". */}
      <h1 className="sr-only">{readerHeading}</h1>
      <div ref={hairlineRef} aria-hidden="true" className="reader-progress-hairline" />
      {!chromeHidden && (
        <p role="status" aria-live="polite" className="sr-only">
          {fsActive ? 'Layar penuh aktif.' : ''}
        </p>
      )}
      {settings.nightShift && (
        <div aria-hidden="true" className="reader-night-overlay-sepia" />
      )}
      {dimOpacity > 0 && (
        <div
          aria-hidden="true"
          className="reader-night-overlay"
          style={{ backgroundColor: `rgba(0,0,0,${dimOpacity})` }}
        />
      )}
      {warmOpacity > 0 && (
        <div
          aria-hidden="true"
          className="reader-night-overlay"
          style={{ backgroundColor: `rgba(255,160,70,${warmOpacity})` }}
        />
      )}
      {/* Tap area baca — div (bukan button) supaya tidak jadi satu tombol
          raksasa di pohon aksesibilitas. Guard tap-vs-drag mencegah toggle
          saat jari hanya menggulir. Tap pada kontrol halaman (lingkaran
          "Muat ulang"/"Coba lagi") tidak boleh ikut men-toggle chrome. */}
      <div
        aria-hidden="true"
        data-testid="marathon-tap-layer"
        className="reader-tap-layer fixed inset-0 z-10 touch-manipulation select-none [-webkit-touch-callout:none]"
        onPointerDown={(e) => {
          tap.down(e.pointerId, e.pointerType, e.clientX, e.clientY, performance.now())
        }}
        onPointerUp={onTapUp}
        onPointerCancel={(e) => tap.cancel(e.pointerId)}
      />

      <ReaderToolbar
        title={toolbarTitle}
        titleHref={seriesHref(head?.seriesId)}
        subtitle={pageStatus}
        // Status muat PER BLOK (bukan pengganti nomor halaman global di atas):
        // pembaca melihat berapa panel blok aktif yang sudah beres.
        loadingLabel={
          loadingImages
            ? `Memuat gambar ${Math.min(settledCount, curLen)} dari ${curLen}…`
            : null
        }
        onBack={() => navigate(seriesHref(head?.seriesId) ?? '/')}
        onHome={() => navigate('/')}
        onShare={handleShare}
        onMore={() => setMenuOpen(true)}
        badge={curSource && curSource !== 'komiku' ? <SourceBadge source={curSource} /> : null}
        heart={
          curBlock?.titleKey && (curBlock?.handle || head?.handle)
            ? <HeartButton manga={rakMangaOf({
                chapter: { id: curBlock.chapterId, name: curBlock.chapterName },
                series: {
                  id: curBlock.seriesId ?? head?.seriesId ?? 0,
                  title: curBlock.seriesTitle ?? head?.seriesTitle ?? curBlock.title,
                },
                images: curBlock.images,
                title_key: curBlock.titleKey,
                series_handle: curBlock.handle || head?.handle || '',
                source: curBlock.source ?? head?.source ?? undefined,
              } as import('../types').ChapterResponse, curBlock.titleKey)} />
            : null
        }
        visible={!chromeHidden}
        progress={curLen ? Math.min(readInBlock / Math.max(1, curLen), 1) : 0}
      />

      <ReaderFooter
        prevName={curBlock?.prevName ?? null}
        prevHref={curBlock?.prevId ? lockedMarathonHref(curBlock.prevId, urlLockedSource) : null}
        nextName={curBlock?.nextName ?? null}
        nextHref={curBlock?.nextId ? lockedMarathonHref(curBlock.nextId, urlLockedSource) : null}
        onPrev={inStreamPrev ? () => scrollToBlock(readBlock - 1) : undefined}
        onNext={inStreamNext ? () => scrollToBlock(readBlock + 1) : undefined}
        onPickChapter={() => setChapterPickerOpen(true)}
        visible={!chromeHidden}
        pageCount={totalPages}
        activePage={activePage}
        onSeek={seekPage}
        formatPagePreview={formatPagePreview}
      />

      <ChapterPickerSheet
        open={chapterPickerOpen}
        onClose={handlePickerDismiss}
        onNavigateToChapter={handlePickerLink}
        chapterKey={head?.chapterId ?? null}
        currentKey={curBlock?.chapterId ?? null}
        legacySeriesId={typeof head?.seriesId === 'number' ? head.seriesId : null}
        seriesTitle={head?.seriesTitle ?? null}
        titleKey={head?.titleKey ?? null}
        mode="marathon"
      />

      {/* Non-blocking pill saat rantai restore sedang dibangun. */}
      {restoringChain && (
        <div className="pointer-events-none fixed left-1/2 top-[calc(env(safe-area-inset-top)+3.75rem)] z-30 -translate-x-1/2 rounded-full border border-white/20 bg-black/75 px-3 py-1.5 text-[11.5px] font-semibold text-white shadow backdrop-blur-sm">
          Memulihkan posisi baca…
        </div>
      )}
      {restoreFailed && (
        <div
          role="status"
          className="relative z-20 mx-auto mt-3 flex max-w-3xl flex-wrap items-center justify-center gap-3 rounded-2xl border border-brand-amber-dim/60 bg-black/75 px-4 py-3 text-center"
        >
          <p className="text-[12.5px] font-semibold text-white">
            Gagal memulihkan rantai ke chapter tersimpan.
          </p>
          <button
            type="button"
            onClick={() => {
              const target = restoreFailed
              pendingRef.current = null
              setWantBlocks(0)
              setRestoreFailed(null)
              navigate(marathonHref(target), { replace: true })
            }}
            className="min-h-11 rounded-xl bg-brand-amber px-4 py-2.5 text-[12.5px] font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            Lompat ke chapter tersimpan
          </button>
        </div>
      )}
      <Toast />

      {hematActive && !forceHdChapter && !hematBannerDismissed && (
        <div className="reader-page-controls pointer-events-auto fixed bottom-24 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border border-white/25 bg-black/80 px-3 py-2 text-[12px] text-white shadow-lg backdrop-blur-md">
          <span>Koneksi lambat · Mode Hemat aktif</span>
          <button
            type="button"
            data-reader-control="network-hd"
            onClick={() => setForceHdChapter(true)}
            className="min-h-8 rounded-full bg-brand-amber px-3 font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
          >
            Pakai HD
          </button>
          <button
            type="button"
            aria-label="Tutup notifikasi hemat"
            onClick={() => setHematBannerDismissed(true)}
            className="grid size-8 place-items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
          >
            ×
          </button>
        </div>
      )}

      {/* banner maraton inline — muncul di dalam alur baca, bukan di chrome.
          Teks 12px + warna reader-muted: kontras aman di tema terang & gelap.
          pt = tinggi toolbar + safe-area supaya tidak tertutup toolbar fixed.
          Chip "Maraton" di toolbar DIHAPUS: judul sudah menyebut mode ini, dan
          Judul di 390 px menyisakan ~120 px untuk teks + ikon kembali. */}
      <div className="mx-auto max-w-3xl px-5 pr-16 pt-[calc(env(safe-area-inset-top)+3.5rem)] lg:pr-5">
        <p
          className={`rounded-lg border border-brand-amber-dim/60 bg-brand-amber-dim/10 px-3 py-2 text-center text-[12px] font-medium leading-snug ${
            settings.paperLight ? 'text-reader-muted' : 'text-reader-muted-night'
          }`}
        >
          Chapter berikutnya terbuka otomatis.
        </p>
      </div>

      {/* Rantai halaman: semua chapter disambung jadi satu alur.
          Catatan pindah sumber (fallback otomatis) tampil inline, non-blocking. */}
      {curBlock?.switchedFrom &&
      curBlock.note &&
      !isSilentAutoRoute({
        routed_by_speed: curBlock.routedBySpeed,
        routing_reason: curBlock.routingReason ?? undefined,
      }) && (
        <p
          role="status"
          aria-live="polite"
          className={`mx-auto max-w-3xl px-5 pr-16 pt-[calc(env(safe-area-inset-top)+3.5rem)] text-[12px] leading-relaxed ${
            lightCanvas ? 'text-reader-muted' : 'text-reader-muted-night'
          }`}
        >
          {curBlock.note}
        </p>
      )}
      <div
        ref={flowRef}
        className={`reader-zoom-flow reader-flow mx-auto flex flex-col ${PAGE_WIDTH_CLASS[settings.pageWidth ?? 'standar']}`}
        style={{
          // GPU diet: lihat Reader.tsx — tanpa nightShift, flow 40–80 ribu px
          // TIDAK boleh punya properti `filter` / `will-change`. Kecerahan
          // redup sudah ditangani overlay `dimOpacity` fixed inset-0.
          ...(settings.nightShift ? filterStyle : undefined),
          transformOrigin: zoomOrigin,
          transform: zoom > 1 ? `scale(${zoom})` : undefined,
        }}
      >
        {blocks.map((b, bi) => {
          const start = blocks.slice(0, bi).reduce((n, x) => n + x.images.length, 0)
          const prevSource = bi > 0 ? blocks[bi - 1].source : null
          const sourceChanged = bi > 0 && b.source !== prevSource && Boolean(b.source)
          return (
            <div key={b.chapterId}>
              {b.images.length === 0 && bi > 0 ? (
                <InlineChapterError
                  title={`Chapter kosong: ${b.chapterName}`}
                  body="Sumber belum mengirim halaman chapter ini. Lanjut membaca chapter berikutnya atau coba lagi."
                  onRetry={() => retryBlock(bi)}
                  onSwapSource={openSourceSwap}
                  onSkip={b.nextId ? { href: marathonHref(b.nextId), label: 'Lewati ke chapter berikutnya' } : undefined}
                />
              ) : null}
              {bi > 0 && (
                <div
                  role="separator"
                  aria-label={`Lanjut ke ${b.chapterName}`}
                  data-marathon-chapter-label={b.chapterId}
                  className="my-5 flex w-full flex-wrap items-center justify-center gap-2 px-4"
                >
                  <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-current opacity-25" />
                  <span
                    className={`shrink-0 rounded-full border border-current/30 px-3 py-1 text-center text-[12px] font-semibold leading-snug ${
                      crossedChapter && bi === readBlock ? 'marathon-chapter-label-switch ' : ''
                    }${lightCanvas ? 'text-reader-muted' : 'text-reader-muted-night'}`}
                  >
                    {b.chapterName}
                    <span className="ml-1 font-normal opacity-70">{b.images.length} hal.</span>
                    {sourceChanged && (
                      <span className="ml-1 rounded bg-brand-amber/20 px-1.5 py-0.5 text-[10px] font-bold text-brand-amber">
                        {sourceLabel(b.source ?? null) ?? b.source}
                      </span>
                    )}
                  </span>
                  <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-current opacity-25" />
                </div>
              )}
              {b.images.map((src, i) => {
                const globalIdx = start + i
                // Rasio spacer = rantai yang SAMA dengan ComicImage
                // (measured ?? aspect tersimpan ?? knownRatio ?? default) →
                // tinggi spacer persis menggantikan tinggi gambar → 0px
                // scroll jump saat halaman keluar jendela.
                const known =
                  b.imageSizes?.[i] && b.imageSizes[i][0] > 0 && b.imageSizes[i][1] > 0
                    ? b.imageSizes[i][0] / b.imageSizes[i][1]
                    : undefined
                const ratio = pageDisplayRatio(
                  pageRatios.current.get(imgUrl(src)) ?? aspectOf(imgUrl(src)),
                  known,
                )
                // Jangan pakai blockWindowOf: ia mengembalikan HANYA jendela
                // pertama, sehingga halaman kedua (>21) dari jendela disjoint
                // (aktif + target restore) jadi spacer dan restore deadlock.
                const live = isPageInBlockWindows(pageWin, bi, i)
                // contain/content-visibility HANYA pada wrapper spacer —
                // ComicImage live tidak boleh terkenan containment (layout
                // gambar & intersection observer bergantung padanya).
                const wrapperStyle: CSSProperties | undefined = live
                  ? undefined
                  : {
                      aspectRatio: String(ratio),
                      contentVisibility: 'auto',
                      contain: 'layout paint',
                    }
                return (
                  <div
                    key={`${b.chapterId}-${i}`}
                    data-reader-page={globalIdx} data-b={bi} data-page={i}
                    className="w-full"
                    style={wrapperStyle}
                  >
                    {live ? (
                      <ComicImage
                        key={src}
                        networkQuality={settings.networkQuality}
                        forceHdChapter={forceHdChapter}
                        src={src}
                        alt={`${b.chapterName} halaman ${i + 1}`}
                        // srcset memakai kandidat 480/640/900/1280w; `sizes`
                        // memberi petunjuk lebar kanvas agar browser memilih
                        // kandidat yang pas (lihat imageSizes di atas).
                        sizes={imageSizes}
                        blockIndex={bi}
                        // index halaman dalam blok → atribut `data-page`, dipakai
                        // pengukuran posisi baca (sama seperti Reader). Tanpa ini
                        // restore maraton tak bisa menemukan halamannya.
                        pageIndex={i}
                        // reserve tinggi sebelum decode: dimensi asli dari server
                        knownRatio={pageRatios.current.get(imgUrl(src)) ?? known}
                        microPreview={microPreviews[`${b.chapterId}:${i}`]}
                        activePage={activePage - start}
                        // 3 panel pertama chapter pertama pasti high priority.
                        eager={bi === 0 && i < 3}
                        queuePriority={bi === readBlock ? readerPagePriority(i, readInBlock - 1, curLen) : 1}
                        mountAhead={mountAhead}
                        onLoad={(el) => {
                          // Windowing: catat rasio hasil decode SEBELUM gambar
                          // bisa keluar jendela (kunci = index GLOBAL).
                          if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                            pageRatios.current.set(imgUrl(src), el.naturalWidth / el.naturalHeight)
                          }
                          setTailIdx((n) => (globalIdx === n ? n + 1 : Math.max(n, globalIdx)))
                        }}
                        onSettled={() => {
                          setSettledPages((prev) => {
                            const key = b.chapterId
                            const pages = prev.get(key)
                            if (pages?.has(i)) return prev
                            return new Map(prev).set(key, new Set(pages).add(i))
                          })
                        }}
                        onFailed={() => {
                          const key = `${b.chapterId}:${i}`
                          setFailedPanels((prev) =>
                            prev.has(key) ? prev : new Set(prev).add(key),
                          )
                        }}
                        className="manga-img w-full"
                      />
                    ) : (
                      // Spacer di luar jendela: tinggi terpesan lewat rasio,
                      // tanpa byte dan tanpa node <img>. Pembungkus
                      // data-reader-page tetap ada untuk SEMUA halaman supaya
                      // restore posisi & scrubber global tetap menemukan
                      // halamannya.
                      <div
                        data-reader-spacer=""
                        aria-hidden="true"
                        style={{
                          aspectRatio: String(ratio),
                          contentVisibility: 'auto',
                          contain: 'layout paint',
                        }}
                        className="manga-img w-full"
                      />
                    )}
                  </div>
                )
              })}
            </div>
          )
        })}

        {/* penanda bawah untuk IntersectionObserver chaining */}
        <div ref={bottomRef} className="h-36" />
      </div>

      {failedPanels.size > 3 &&
        (sourceSwap.availableSources.length > 1 ? (
          <div
            role="status"
            className="relative z-20 mx-auto mt-4 flex max-w-3xl flex-wrap items-center justify-center gap-3 rounded-2xl border border-brand-amber-dim/60 bg-black/70 px-4 py-3 text-center"
          >
            <p className="text-[12.5px] font-semibold text-white">
              {failedPanels.size} panel gagal dimuat dari {curBlock?.source ?? 'sumber ini'}
            </p>
            <button
              type="button"
              onClick={openSourceSwap}
              className="min-h-11 rounded-xl bg-brand-amber px-4 py-2.5 text-[12.5px] font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
            >
              Ganti sumber
            </button>
          </div>
        ) : (
          <SourceFallback
            source={curBlock?.source ?? 'sumber ini'}
            links={alternateSourceLinks(curBlock)}
          />
        ))}

      {/**
       * Status + jalan keluar chaining DI LUAR kontainer ber-`filter`.
       *
       * Kontainer flow memakai `filter` (kecerahan/night shift) → itu membuat
       * stacking-context baru, sehingga apa pun di dalamnya berada DI BAWAH
       * overlay tap-tengah `fixed inset-0 z-10`. Link "Baca Chapter Berikutnya"
       * yang dulu dirender di dalam flow jadi tidak pernah bisa diklik — tap-nya
       * hanya men-toggle chrome. Dengan dipindah ke sini + `relative z-20`,
       * link benar-benar menerima klik.
       */}
      <div className="relative z-20 mx-auto max-w-3xl">
        {loadingNext && !nextLoadFailed && (
          <div
            role="status"
            aria-live="polite"
            className={`pointer-events-none mx-4 mb-24 flex items-center justify-center gap-2 text-[12px] font-medium ${
              lightCanvas ? 'text-reader-muted' : 'text-reader-muted-night'
            }`}
          >
            <span
              aria-hidden="true"
              className="size-4 animate-spin rounded-full border-2 border-ink-600 border-t-brand-amber motion-reduce:animate-none"
            />
            Memuat chapter berikutnya…
          </div>
        )}
        {nextLoadFailed && tail?.nextId && (
          <div className="mx-4 mb-24">
            <InlineChapterError
              title={`Gagal memuat ${tail.nextName ?? 'chapter berikutnya'}`}
              body="Chapter berikutnya tidak bisa dimuat. Coba lagi, ganti sumber, atau buka di reader biasa."
              onRetry={() => { setNextLoadFailed(false); loadNext() }}
              onSwapSource={openSourceSwap}
              skipLabel="Buka di reader biasa"
              onSkip={{ href: readerHref(tail.nextId), label: 'Buka di reader biasa' }}
            />
          </div>
        )}
        {chainExhausted && (blocks.length >= MAX_BLOCKS || (tail && !tail.nextId)) && (
          <div className={`mx-4 mt-6 flex flex-col items-center gap-3 pb-28 text-center`}>
            <p className={`text-[12px] ${lightCanvas ? 'text-reader-muted' : 'text-reader-muted-night'}`}>
              {blocks.length >= MAX_BLOCKS
                ? `Berhenti di ${MAX_BLOCKS} chapter — mulai maraton lagi dari sini.`
                : 'Semua chapter sudah terbaca.'}
            </p>
            {tail?.nextId && (
              <Link
                to={marathonHref(tail.nextId)}
                replace
                className="flex min-h-11 items-center justify-center rounded-xl bg-brand-amber px-5 py-3 text-center text-[13px] font-bold text-white active:bg-brand-amber-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2"
              >
                Lanjutkan ke {tail.nextName ?? 'chapter berikutnya'}
              </Link>
            )}
          </div>
        )}
      </div>

      {/* Antrean update — section khusus, tidak menggantikan tombol chapter
          berikutnya di atas. Map tap-overlay z-10 → relative z-20. */}
      {queueEnd && queueItem && nextQueueItem && (
        <QueueNextCard
          item={nextQueueItem}
          index={(queueState?.currentIndex ?? 0) + 1}
          total={queueState?.items.length ?? 0}
          onNext={goQueueNext}
          onOpenDrawer={() => setQueueDrawerOpen(true)}
          onFinish={exitQueue}
        />
      )}
      {queueEnd && queueItem && !nextQueueItem && (
        <section className="relative z-20 mx-auto w-full max-w-3xl px-4 pt-5 text-center" aria-label="Antrean selesai">
          <p className="text-[13px] font-semibold text-ink-100">Semua update favorit sudah terbaca</p>
          <Link
            to="/rak?tab=favorit"
            className="kh-tap mt-2 inline-flex min-h-11 items-center rounded-xl border border-ink-700 px-5 text-[13px] font-bold text-ink-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            Kembali ke Rak
          </Link>
        </section>
      )}
      <QueueDrawer
        open={queueDrawerOpen}
        items={queueState?.items ?? []}
        currentIndex={queueState?.currentIndex ?? 0}
        onClose={() => setQueueDrawerOpen(false)}
        onPick={goQueueIndex}
        onExit={exitQueue}
      />

      {/* Menu + preferensi reader (sama seperti reader biasa) */}
      <AutoScrollPill
        active={settings.autoScroll && !autoPaused}
        paused={settings.autoScroll && autoPaused}
        speed={settings.speed}
        onTogglePause={() => onChange({ autoScroll: !settings.autoScroll })}
        onCycleSpeed={() => onChange({ speed: settings.speed === 1 ? 2 : 1 })}
        onStop={() => onChange({ autoScroll: false })}
        chromeVisible={!chromeHidden}
      />
      <ReaderMenu
        open={menuOpen}
        settings={{ ...settings, marathon: true }}
        fullscreenActive={fsActive}
        onClose={() => dismissOverlay()}
        onChange={(patch) => {
          // matikan marathon dari sini -> balik ke reader biasa chapter ini
          if (patch.marathon === false) {
            setMenuOpen(false)
            exitMarathon()
            return
          }
          onChange(patch)
        }}
        onOpenSettings={() => {
          setMenuOpen(false)
          setSheetOpen(true)
        }}
        onToggleFullscreen={toggleFullscreen}
        onShare={handleShare}
        onHome={() => navigate('/')}
      />

      <ReaderSettingsSheet
        open={sheetOpen}
        settings={{ ...settings, marathon: true }}
        onClose={() => dismissOverlay()}
        onChange={(patch) => {
          if (patch.marathon === false) {
            setSheetOpen(false)
            exitMarathon()
            return
          }
          onChange(patch)
        }}
        onReset={onReset}
        setToast={setToast}
        sourceSwap={
          unifiedParts
            ? {
                selectedSource: sourceSwap.selectedSource,
                activeSource: curSource,
                currentChapterNumber,
                availableSources: sourceSwap.availableSources,
                unavailableSources: sourceSwap.unavailableSources,
                loading: sourceSwap.loading,
                swapping: swappingSource,
                onSelectSource: handleSelectSource,
              }
            : undefined
        }
        fullscreenActive={fsActive}
        onToggleFullscreen={toggleFullscreen}
        downloadActions={
          <ReaderDownloadActions
            dark={darkCanvas}
            exportingPdf={exportingPdf}
            downloading={downloading}
            onExportPdf={parseUnifiedKey(curBlock?.chapterId ?? chapterId) ? onExportPdf : undefined}
            pdfUnavailableReason={
              parseUnifiedKey(curBlock?.chapterId ?? chapterId)
                ? undefined
                : 'Buka lewat halaman judul untuk PDF'
            }
            onOfflineDownload={onOfflineDownload}
            pdfResult={pdfResult}
            onPdfResultDismiss={() => setPdfResult(null)}
          />
        }
        marathonActions={
          <ReaderMarathonActions
            restartConfirm={restartConfirm}
            onRestartMarathon={() => {
              // Destruktif: hapus sesi maraton series ini. konfirmasi dulu di baris bawah.
              if (!restartConfirm) {
                setRestartConfirm(true)
                return
              }
              setRestartConfirm(false)
              setSheetOpen(false)
              marathon.clearSeries(head?.handle || String(head?.seriesId ?? '') || handleOf(chapterId) || null)
              marathon.clear(chapterId)
              pendingRef.current = null
              lastWriteYRef.current = -1
              lastWrittenPosRef.current = null
              setWantBlocks(0)
              setRestoreKey(null)
              setReadBlock(0)
              setReadInBlock(1)
              setNextLoadFailed(false)
              setFailedPanels(new Set())
              setSettledPages(new Map())
              pageRatios.current = new Map()
              window.scrollTo({ top: 0 })
              setBlocks([])
              setTailIdx(-1)
              fetchedRef.current = new Set()
              const ctrl = new AbortController()
              const retryHandle = params.handle ?? parseUnifiedKey(chapterId)?.handle
              const retrySource =
                urlLockedSource ?? (retryHandle ? getSourceOverride(retryHandle, blocks[0]?.titleKey) : null)
              loadChapter(chapterId, ctrl.signal, { source: retrySource })
                .then((d) => pushBlock(toBlock(d, params.handle)))
                .catch((e: Error) => e.name !== 'AbortError' && setError(e.message))
            }}
          />
        }
      />
    </div>
  )
}

function toBlock(d: ChapterResponse, handleFromRoute?: string): Block {
  return {
    chapterId: String(d.chapter.id),
    chapterName: d.chapter.name,
    seriesId: d.series?.id ?? null,
    seriesTitle: d.series?.title ?? null,
    source: d.source ?? d.series?.source ?? undefined,
    images: d.images ?? [],
    imageSizes: d.image_sizes ?? null,
    microPreviews: d.micro_previews ?? null,
    nextId: nextChapterId(d),
    nextName: d.chapter.next?.name ?? null,
    prevId: d.chapter.previous ? String(d.chapter.previous.id) : null,
    prevName: d.chapter.previous?.name ?? null,
    titleKey: d.title_key ?? null,
    switchedFrom: d.switched_from ?? null,
    note: d.note ?? null,
    routedBySpeed: d.routed_by_speed,
    routingReason: d.routing_reason ?? null,
    chapterNumber: chapterNumberOf(d.chapter) ?? '',
    number: chapterNumberOf(d.chapter),
    title: d.series?.title ?? d.chapter.name,
    coverUrl: d.series_cover ?? d.series?.cover ?? null,
    // server tidak selalu mengirim series_handle (verifikasi: null di respons
    // unified chapter) — pakai handle dari route (blok pertama) lebih dulu,
    // baru data. Tanpa ini recordRead tidak pernah jalan karena `== ''.
    handle: handleFromRoute ?? d.series_handle ?? d.chapter.handle ?? '',
  }
}


