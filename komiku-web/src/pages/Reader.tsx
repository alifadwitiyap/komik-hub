import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import Toast, { showToast as pushToast, showToastWithAction } from '../components/Toast'
import '../styles/reader.css'
import AutoScrollPill from '../components/AutoScrollPill'
import QueueDrawer from '../components/QueueDrawer'
import QueueNextCard from '../components/QueueNextCard'
import ChapterPickerSheet from '../components/ChapterPickerSheet'
import ComicImage from '../components/ComicImage'
import HeartButton from '../components/HeartButton'
import ReaderFooter from '../components/ReaderFooter'
import ReaderDownloadActions from '../components/ReaderDownloadActions'
import ReaderMenu from '../components/ReaderMenu'
import ReaderSettingsSheet from '../components/ReaderSettingsSheet'
import ReaderToolbar from '../components/ReaderToolbar'
import SourceBadge, { sourceLabel } from '../components/SourceBadge'
import { isLagMode, isQueueIdle, onQueueIdle, resetImageQueue } from '../imgQueue'
import { isAutoHematActive, isEffectiveHemat, subscribeNetworkMode } from '../networkMode'
import {
  imgLiteSrc,
  imgSrc,
  imgUrl,
  isDirectCdnEnabled,
  canDirectCdn,
  mountAheadPx,
  preconnectImageOrigin,
  readerSizesForWidth,
  seedDirectCdnEnabled,
  slowLink,
} from '../imgUrl'
import { streamChapterDrafts, toMicroDataUrl, type DraftPreviewFrame } from '../draftStream'
import { nextFillFrontier } from '../fillAhead'
import { tapHitsReaderControl } from '../readerControls'
import { createTapTracker } from '../tapTracker'

/** Sinkron dengan DOUBLE_TAP_MS di tapTracker.ts (220ms). Tap HUD kini
 *  toggle chrome SEGERA (0ms); kalau tap kedua datang dalam jendela ini dan
 *  memicu zoom, toggle itu dibatalkan dengan satu toggle balik. */
const DOUBLE_TAP_MS = 220
import { downloadChapterImages } from '../chapterOffline'
import { saveGeneratedPdf } from '../downloadBatch'
import { unifiedApi } from '../api'
import { getReaderSettings, PAGE_WIDTH_CLASS } from '../readerSettings'
import { useReaderSettings } from '../hooks/useReaderSettings'
import { useChromeOnScroll } from '../hooks/useChromeOnScroll'
import { useAutoFullscreen } from '../hooks/useAutoFullscreen'
import { useAutoScroll } from '../hooks/useAutoScroll'
import type { ChapterResponse } from '../types'
import { Empty } from '../App'
import { useProgress, type ProgressEntry } from '../hooks/useProgress'
import { useReaderOverlayHistory } from '../hooks/useReaderOverlayHistory'
import { useReaderSourceSwap } from '../hooks/useReaderSourceSwap'
import { useModeSwitch } from '../hooks/useModeSwitch'
import { didOpenChapter, rakMangaOf } from '../readingEvents'
import { isFavorite } from '../rakStore'
import { readingStatusForPage, visiblePageProgress, type ReadingStatus } from '../readingStatus'
import {
  advanceReadingQueue,
  loadReadingQueue,
  markQueueItemRead,
  queueReaderHref,
  saveReadingQueue,
  type ReadingQueueState,
} from '../readingQueue'
export { rakMangaOf }
import { anchorFrom, aspectOf, usableAnchor } from '../pageMemory'
import type { ReadingAnchor } from '../pageMemory'
import { measurePages, setScrollToAnchor } from '../readingPosition'
import {
  computeScrollRatio,
  estimatePageIndexForRatio,
  scrollYForRatio,
} from '../progressResume'
import {
  isInWindow,
  pageDisplayRatio,
  readerWindow,
  resolveReaderShortcut,
} from '../readerWindow'
import {
  backgroundSeriesLite,
  chapterKeyOf,
  clearEarlyChapter,
  getSourceOverride,
  isSilentAutoRoute,
  loadChapter,
  normalizeSourceOverride,
  parseUnifiedKey,
  readerHref,
  seriesHref,
  unifiedKey,
} from '../readerSource'
import { pulihkanDariChunkGagal } from '../chunkRecovery'

/**
 * Reader satu chapter — UI replika Komiku+ v2.3.0 (activity_reader +
 * item_reader_header/footer + sheet_reader_settings):
 * toolbar transparan di atas gambar, tap tengah toggle chrome, footer reaksi
 * + komentar + "Baca Chapter Berikutnya", menu melayang + sheet preferensi.
 *
 * DUA ROUTE, SATU KOMPONEN:
 *   /baca/:chapterId            → flow Komiku lama (id numerik)
 *   /baca/:handle/:number       → flow unified (handle 'sumber:native_id')
 * Kunci chapter memakai bentuk "id" atau "sumber:id:n" (lihat readerSource.ts)
 * supaya anchor posisi, riwayat, dan cache offline jalan untuk keduanya.
 *
 * POSISI BACA PRESISI (Lane A): yang disimpan bukan "scroll ke-N" tapi anchor
 * {chapterId, pageId, offsetRatio} — halaman yang sedang ditatap (pageId =
 * URL gambar seperti di atribut src) + kedalaman posisi mata di halaman itu.
 * Saat chapter dibuka lagi, scroll dipulihkan tepat ke posisi itu, dan
 * karena rasio aspek tiap halaman diingat (ComicImage), tinggi halaman sudah
 * terpesan sebelum gambar decode — posisi tidak bergeser oleh layout-shift.
 */
type AlternateSourceLink = { label: string; href: string }

/**
 * A2 — fallback sumber: HANYA memakai tautan eksplisit yang memang sudah ada
 * di data chapter yang termuat. Tidak pernah merakit URL, menebak source, atau
 * mengarahkan ke endpoint baru. `ChapterResponse` hari ini tidak punya field
 * alternatif, jadi pill otomatis tersembunyi bila datanya tidak menyediakannya.
 */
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
        typeof r.href === 'string'
          ? r.href
          : typeof r.url === 'string'
            ? r.url
            : null
      if (!href || seen.has(href)) continue
      // tolak skema non-http dan jangan pernah mengarang path relatif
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

/** Prev/Next & swap navigation: preserve an explicit manual `?source=` lock
 *  and an active `?queue=1` session. */
function lockedReaderHref(key: string, source: string | null, inQueue = false): string {
  const href = readerHref(key)
  const params = new URLSearchParams()
  if (source) params.set('source', source)
  if (inQueue) params.set('queue', '1')
  const qs = params.toString()
  return qs ? `${href}?${qs}` : href
}

export default function Reader() {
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
  const [queueDrawerOpen, setQueueDrawerOpen] = useState(false)
  const queueMarkedRef = useRef<string | null>(null)
  const [data, setData] = useState<ChapterResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  /** true kalau attempt berikutnya HARUS memakai refresh=1 + bypass cache SW. */
  const forceRefreshRef = useRef(false)
  /** Panel 0 sudah settle (sukses atau error) — sinyal buat sync & SSE. */
  const panel0Ref = useRef(false)
  const markPanel0 = useCallback(() => {
    if (panel0Ref.current) return
    panel0Ref.current = true
    window.dispatchEvent(new Event('komik:reader-ready'))
  }, [])
  // jumlah halaman yang BENAR-BENAR selesai dimuat (bukan prefix berurutan:
  // gambar bisa selesai decode bersilang, jadi yang dihitung himpunan
  // halaman complete — lihat onLoad ComicImage di flow bawah)
  const [loadedPages, setLoadedPages] = useState<Set<number>>(() => new Set())
  /** Panel yang gagal dimuat — dipakai pill fallback sumber (ambang >3). */
  const [failedPages, setFailedPages] = useState<Set<number>>(() => new Set())
  const loadedCount = loadedPages.size
  /** Halaman aktif untuk label "Hal. X dari N" — diisi dari efek anchor yang
   *  sama dengan penulisan progres (sumber tunggal, bukan hitungan baru). */
  const [activePage, setActivePage] = useState(1)
  /** Status baca eksplisit — tidak pernah ditebak dari gambar termuat. */
  const [readingStatus, setReadingStatus] = useState<ReadingStatus>('Sedang dibaca')
  /** true kalau viewport sudah menyentuh bawah halaman terakhir. */
  const atChapterEnd = useRef(false)
  // Selama restore anchor ATAU programmatic seek, scroll TIDAK boleh menyembunyikan chrome.
  const seekingRef = useRef(false)
  const navigate = useNavigate()
  const chrome = useChromeOnScroll(() => pending.current !== null || seekingRef.current)
  const rs = useReaderSettings()
  // useReaderSettings pasang useAutoScroll internal tanpa opsi pause/onReachEnd.
  // Kita ambil alih: simpan niat user di state lokal, dan netralisasi flag
  // internal supaya hanya SATU loop scroll yang jalan (dengan opsi lengkap).
  const [autoScrollActive, setAutoScrollActive] = useState(rs.settings.autoScroll)
  const onChange = useCallback(
    (patch: Partial<typeof rs.settings>) => {
      if ('autoScroll' in patch) {
        setAutoScrollActive(patch.autoScroll ?? false)
        rs.onChange({ ...patch, autoScroll: false })
      } else {
        rs.onChange(patch)
      }
    },
    [rs.onChange],
  )
  const onReset = useCallback(() => {
    setAutoScrollActive(false)
    rs.onReset()
  }, [rs.onReset])
  const settings = useMemo(
    () => ({ ...rs.settings, autoScroll: autoScrollActive }),
    [rs.settings, autoScrollActive],
  )
  const { dimOpacity, warmOpacity } = rs
  // filterStyle sengaja tidak dipakai: nightShift kini memakai overlay tetap
  // `.reader-night-overlay-sepia`, bukan filter di flow raksasa (GPU-heavy).
  // Matikan sekali flag internal kalau tersimpan aktif dari sesi sebelumnya.
  useEffect(() => {
    if (rs.settings.autoScroll) rs.onChange({ autoScroll: false })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const autoFS = useAutoFullscreen()
  // Toggle layar penuh SATU definisi — dipakai shortcut 'F' dan menu reader.
  const toggleFullscreen = useCallback(() => {
    if (autoFS.active || autoFS.nativeActive) {
      autoFS.reset()
      chrome.show()
    } else {
      autoFS.requestEnter()
    }
  }, [autoFS, chrome])

  // Shortcut keyboard desktop (readerWindow.ts):
  //   'C' toggle chrome, 'F' fullscreen, ←/[ chapter sebelumnya, →/] chapter
  //   berikutnya (keduanya replace), Escape = reset zoom ke 1.
  /** Bersihkan SW/API cache chapter aktif, lalu paksa refresh dari upstream. */
  const [slowLoading, setSlowLoading] = useState(false)
  useEffect(() => {
    if (data || error) {
      setSlowLoading(false)
      return
    }
    const timer = setTimeout(() => setSlowLoading(true), 4000)
    return () => clearTimeout(timer)
  }, [data, error, chapterId])

  const forceReloadChapter = useCallback(() => {
    clearEarlyChapter()
    forceRefreshRef.current = true
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
      const u = parseUnifiedKey(chapterId)
      const url = u
        ? `/api/unified/chapter/${encodeURIComponent(u.handle)}/${encodeURIComponent(u.number)}`
        : `/api/chapter/${encodeURIComponent(chapterId)}`
      navigator.serviceWorker.controller.postMessage({ type: 'PURGE_URL', url })
    }
    setError(null)
    setAttempt((a) => a + 1)
  }, [chapterId])

  // Data dinamis untuk shortcut dipegang lewat ref supaya effect keyboard
  // tidak di-rebind setiap kali chapter/gambar berubah.
  const shortcutDataRef = useRef<{ prevKey: string | null; nextKey: string | null }>({
    prevKey: null,
    nextKey: null,
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const shortcut = resolveReaderShortcut(e)
      if (shortcut === 'chrome') chrome.toggle()
      else if (shortcut === 'fullscreen') toggleFullscreen()
      else if (shortcut === 'prevChapter') {
        const key = shortcutDataRef.current.prevKey
        if (key) {
          e.preventDefault()
          navigate(lockedReaderHref(key, urlLockedSource, inQueue), { replace: true })
        }
      } else if (shortcut === 'nextChapter') {
        const key = shortcutDataRef.current.nextKey
        if (key) {
          e.preventDefault()
          navigate(lockedReaderHref(key, urlLockedSource, inQueue), { replace: true })
        }
      } else if (shortcut === 'resetZoom') {
        setZoom((z) => (z > 1 ? 1 : z))
        setZoomPan(0)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [chrome, toggleFullscreen, navigate, urlLockedSource, inQueue])
  const [menuOpen, setMenuOpen] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [chapterPickerOpen, setChapterPickerOpen] = useState(false)
  /** Jeda putar otomatis dari Pill (user menekan tombol pause). */
  const [userPaused, setUserPaused] = useState(false)
  /** Putar otomatis berhenti sendiri saat gulir mencapai dasar chapter. */
  const onAutoScrollReachEnd = useCallback(() => {
    setAutoScrollActive(false)
    pushToast('Putar otomatis berhenti — akhir chapter')
  }, [])
  useAutoScroll(autoScrollActive, settings.speed, {
    paused: menuOpen || sheetOpen || chapterPickerOpen || userPaused,
    onReachEnd: onAutoScrollReachEnd,
  })
  const {
    dismiss: dismissOverlay,
    dismissForNavigation,
  } = useReaderOverlayHistory(
    chapterPickerOpen ? 'chapter' : sheetOpen ? 'settings' : menuOpen ? 'menu' : null,
    () => {
      setChapterPickerOpen(false)
      setSheetOpen(false)
      setMenuOpen(false)
    },
  )
  /** Callback penutup (tanpa navigasi) — Tutup/backdrop/Escape, masih history.back. */
  const handlePickerDismiss = useCallback(() => {
    dismissOverlay()
  }, [dismissOverlay])
  /** Klik link chapter: tutup tanpa history.back (source lock dijaga hrefFor). */
  const handlePickerLink = useCallback(() => {
    dismissForNavigation()
  }, [dismissForNavigation])
  // setToast dipertahankan karena ReaderSettingsSheet menerima prop ini;
  // sekarang semua notifikasi lewat store Toast (satu pesan, replace).
  const setToast = (m: string | null) => {
    if (m) pushToast(m)
  }
  const hairlineRef = useRef<HTMLDivElement | null>(null)
  const tap = useRef(createTapTracker(tapHitsReaderControl)).current
  const [zoom, setZoom] = useState(1)
  const [zoomOrigin, setZoomOrigin] = useState('50% 50%')
  const [zoomPan, setZoomPan] = useState(0)
  const zoomDragRef = useRef<{ x: number; pan: number } | null>(null)
  const hudTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Tap HUD terakhir: dipakai untuk MEMBATALKAN toggle saat tap kedua
   *  ternyata adalah double-tap zoom (zoom menang, chrome kembali ke
   *  keadaan semula). Null = tidak ada toggle yang perlu dibatalkan. */
  const pendingHudToggle = useRef(false)
  const restoreToastShown = useRef(false)
  const announceRestore = useCallback((pageIndex: number) => {
    if (restoreToastShown.current) return
    restoreToastShown.current = true
    showToastWithAction(`Melanjutkan dari Hal. ${pageIndex + 1}`, 'Ke awal', () => {
      window.scrollTo({
        top: 0,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth',
      })
    })
  }, [])
  useEffect(() => {
    restoreToastShown.current = false
  }, [chapterId])
  useEffect(() => () => resetImageQueue(), [chapterId])
  useEffect(() => () => {
    if (hudTimer.current) clearTimeout(hudTimer.current)
  }, [])
  const onTapUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    tap.up(e.pointerId)
    const action = tap.resolve(
      e.clientX,
      e.clientY,
      performance.now(),
      window.innerWidth,
      settings.tapScroll,
    )
    if (hudTimer.current) clearTimeout(hudTimer.current)
    if (action.type === 'hud') {
      // 0ms: toggle chrome LANGSUNG, tanpa menunggu jendela double-tap.
      chrome.toggle()
      pendingHudToggle.current = true
      // Setelah jendela double-tap tutup, lupa toggle ini (double-tap tidak
      // jadi terjadi) — timer murah, tidak ada render/state update.
      hudTimer.current = setTimeout(() => {
        pendingHudToggle.current = false
      }, DOUBLE_TAP_MS)
    } else if (action.type === 'zoom') {
      // Double-tap menang: batalkan toggle dari tap pertama supaya zoom
      // tidak ikut menyembunyikan/menampilkan chrome.
      if (pendingHudToggle.current) {
        chrome.toggle()
        pendingHudToggle.current = false
      }
      const rect = flowRef.current?.getBoundingClientRect()
      setZoomOrigin(
        rect ? `${action.x - rect.left}px ${action.y - rect.top}px` : `${action.x}px ${action.y}px`,
      )
      setZoom((z) => (z > 1 ? 1 : 1.8))
      setZoomPan(0)
    } else if (action.type === 'scroll') {
      pendingHudToggle.current = false
      window.scrollBy({
        top: action.direction * window.innerHeight * 0.75,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth',
      })
    }
  }
  const { save, recent } = useProgress()
  const { gotoMarathon } = useModeSwitch(chapterId)

  // ---- antrean update (aktif hanya dengan ?queue=1) ------------------------
  const queueEnd = inQueue && data !== null && !!queueState?.active && readingStatus === 'Selesai'
  const queueItem = queueState?.items[queueState.currentIndex]
  const nextQueueItem = queueState?.items[queueState.currentIndex + 1]

  useEffect(() => {
    if (!queueEnd || !queueState || !queueItem) return
    const finishedChapter = data?.chapter.number
    const key = `${queueState.currentIndex}:${queueItem.titleKey}:${finishedChapter ?? queueItem.targetChapter}`
    if (queueMarkedRef.current === key) return
    queueMarkedRef.current = key
    markQueueItemRead(queueState, finishedChapter)
  }, [queueEnd, queueState, queueItem, data?.chapter.number])

  const exitQueue = () => {
    if (!queueState) return
    markQueueItemRead(queueState, data?.chapter.number)
    const exited = { ...queueState, active: false }
    saveReadingQueue(exited)
    setQueueState(exited)
    setQueueDrawerOpen(false)
  }

  const goQueueIndex = (index: number) => {
    if (!queueState) return
    markQueueItemRead(queueState, data?.chapter.number)
    const picked = { ...queueState, currentIndex: index, active: true }
    saveReadingQueue(picked)
    setQueueState(picked)
    setQueueDrawerOpen(false)
    const item = picked.items[index]
    if (item) navigate(queueReaderHref(item))
  }

  const goQueueNext = () => {
    if (!queueState || !nextQueueItem) return
    markQueueItemRead(queueState, data?.chapter.number)
    const advanced = advanceReadingQueue(queueState)
    saveReadingQueue(advanced)
    setQueueState(advanced)
    navigate(queueReaderHref(nextQueueItem))
  }

  // URL sumber asli halaman ini (hanya flow unified) — dipakai badge toolbar.
  // Kontrak v2: `source` = sumber yang MELAYANI halaman ini (bisa beda dari
  // handle di URL kalau terjadi fallback lintas-sumber).
  const source = data?.source ?? data?.series?.source ?? null

  const flowRef = useRef<HTMLDivElement | null>(null)
  /**
   * Windowing DOM: rasio w/h hasil decode per index halaman, disimpan di ref
   * (bukan state) supaya tetap ada SETELAH <ComicImage> di-unmount dari
   * jendela — spacer penggantinya memakai nilai ini untuk memesan tinggi yang
   * sama (0px scroll jump). Sinkron juga ke pageMemory (localStorage) lewat
   * ComicImage, jadi kunjungan berikutnya langsung punya rasio.
   */
  const pageRatios = useRef<Map<number, number>>(new Map())
  const activePageRef = useRef(1)
  activePageRef.current = activePage
  /** anchor tersimpan chapter ini yang sedang dipulihkan (null = selesai) */
  const pending = useRef<ReadingAnchor | null>(null)
  /** rasio scroll chapter yang dipertahankan saat ganti sumber di dalam reader */
  const pendingSwapRef = useRef<{ chapterKey: string; ratio: number } | null>(null)
  /** penulis anchor aktif (dipasang efek; dipanggil juga saat gambar memuat) */
  const writeRef = useRef<(force: boolean) => void>(() => {})
  /** Banner auto-hemat: user bisa dismiss atau paksa HD untuk chapter ini. */
  const [hematBannerDismissed, setHematBannerDismissed] = useState(false)
  const [forceHdChapter, setForceHdChapter] = useState(false)
  const [hematActive, setHematActive] = useState(() => isAutoHematActive())
  useEffect(() => subscribeNetworkMode(() => setHematActive(isAutoHematActive())), [])
  /** prefetch chapter berikutnya sudah dipicu (sekali per chapter) */
  const prefetchedNext = useRef(false)
  /** toast "tidak ada chapter berikutnya" cukup sekali per chapter */
  const noNextToast = useRef(false)
  /** frontier fill-ahead background: index halaman berikut yang dipanaskan */
  const [bgFillIdx, setBgFillIdx] = useState(0)
  /** Layer 1: micro-preview silhouette (data-url) per index halaman. */
  const [microPreviews, setMicroPreviews] = useState<Record<number, string>>({})
  /** Indeks yang sudah di-seed dari respons chapter (0-RTT) → dilewati SSE. */
  const seededMicroRef = useRef<Record<number, string>>({})
  /** AbortController untuk stream micro-draft chapter aktif. */
  const draftStreamRef = useRef<AbortController | null>(null)

  // reset saat chapter berganti
  useEffect(() => {
    if (!chapterId) return
    setData(null)
    setError(null)
    setLoadedPages(new Set())
    setFailedPages(new Set())
    setImagesReady(false)
    pending.current = null
    prefetchedNext.current = false
    noNextToast.current = false
    setBgFillIdx(0)
    pageRatios.current = new Map()
    setMicroPreviews({})
    seededMicroRef.current = {}
    draftStreamRef.current?.abort()
    draftStreamRef.current = null
    setActivePage(1)
    setReadingStatus('Sedang dibaca')
    setZoom(1)
    setZoomPan(0)
    atChapterEnd.current = false
    setQueueDrawerOpen(false)
    queueMarkedRef.current = null
    if (inQueue) {
      const saved = loadReadingQueue()
      if (saved) setQueueState(saved)
    }
    // React Router v7 TIDAK reset scroll saat rute berubah → chapter baru
    // akan tampil di posisi scroll chapter lama (bawah). Scroll ke atas
    // SEBELUM fetch; kalau chapter ini punya anchor tersimpan atau sedang
    // ganti sumber, efek restore di bawah yang memindahkannya.
    if (pendingSwapRef.current?.chapterKey !== chapterId) {
      window.scrollTo({ top: 0 })
    }
    // chapter baru = konteks baru: chrome tampil lagi, jangan warisi
    // keadaan tersembunyi dari chapter sebelumnya
    chrome.show()
    autoFS.reset()
    // Force-refresh sekali pakai: attempt naik karena tombol manual → chapter
    // diambil ulang dari upstream dengan Cache-Control no-store (SW di-bypass).
    const doRefresh = forceRefreshRef.current
    forceRefreshRef.current = false
    // URL ?source= (manual lock dari CTA seri) menang atas localStorage.
    // Auto mode tetap tanpa `?source=` supaya server routing tercepat senyap.
    // Chapter baru: `data` masih chapter SEBELUMNYA saat efek ini jalan — jangan
    // pakai `data?.title_key` di sini (stale). Override sumber cukup di-handle
    // lewat handle rute + URL ?source=; title_key dipakai di tempat lain setelah
    // chapter baru termuat.
    const routeHandle = parseUnifiedKey(chapterId)?.handle
    const lockedSource =
      urlLockedSource ?? (routeHandle ? getSourceOverride(routeHandle) : null)
    const ctrl = new AbortController()
    // A1 — naikkan generasi SEBELUM fetch; respons yang kembali membawa
    // nomor generasi ini. Kalau user sudah pindah chapter, nomor basi.
    const gen = ++genRef.current
    loadChapter(chapterId, ctrl.signal, { forceRefresh: doRefresh, source: lockedSource })
      .then((d) => {
        // A1 — respons basi: abaikan total (gambar/badge/riwayat tidak disentuh)
        if (genRef.current !== gen) return
        // Seed status Direct CDN dari chapter → isDirectCdnEnabled() tidak
        // menembak GET /api/health (menghemat 1 RTT saat cold).
        seedDirectCdnEnabled((d as ChapterResponse & { direct_cdn_enabled?: boolean }).direct_cdn_enabled !== false)
        setData(d)
        // 0-RTT: micro-preview inline ikut respons chapter — tanam SEBELUM
        // frame berikutnya supaya panel 0-2 langsung punya siluet tanpa RTT SSE.
        const seeded: Record<number, string> = {}
        ;(d.micro_previews ?? []).forEach((b64, i) => {
          if (typeof b64 === 'string' && b64.length > 0) {
            seeded[i] = `data:image/webp;base64,${b64}`
          }
        })
        seededMicroRef.current = seeded
        setMicroPreviews(seeded)
        if (d.switched_from && !isSilentAutoRoute(d)) pushToast('Sumber bacaan diganti otomatis')
        // CHAPTER DIBUKA → tandai "sudah dibaca" + catat riwayat rak (satu
        // definisi di readingEvents.ts). Reader: penuh (mark + rak).
        //
        // Field WAJIB dipetakan eksplisit: `ChapterResponse` memakai
        // snake_case (`title_key`, `series_handle`), sedangkan `ChapterOpen`
        // memakai camelCase (`titleKey`, `handle`). Meneruskan `d` mentah
        // membuat `d.titleKey` undefined -> `markChapterRead` early-return
        // -> mark "sudah dibaca" tak pernah dibuat (bug senyap: semua field
        // ChapterOpen opsional, jadi TS tak menangkapnya).
        didOpenChapter({
          titleKey: d.title_key ?? null,
          number: d.chapter.number == null ? null : String(d.chapter.number),
          historyNumber: d.chapter.number == null ? null : String(d.chapter.number),
          title: d.series?.title ?? d.chapter.name,
          coverUrl: d.series_cover ?? d.series?.cover ?? null,
          source: d.source ?? d.series?.source ?? '',
          handle: d.series_handle ?? '',
        })
        const handle = parseUnifiedKey(chapterId)?.handle
        // Cold boot: /api/unified/series (union 8 sumber) TIDAK boleh berebut
        // channel dengan chapter + Panel 0. Mulai setelah Panel 0 settle atau
        // fallback 2000ms.
        const startLite = () => {
          if (handle) void backgroundSeriesLite(handle)
        }
        window.addEventListener('komik:reader-ready', startLite, { once: true })
        const liteTimer = setTimeout(startLite, 2000)
        return () => {
          window.removeEventListener('komik:reader-ready', startLite)
          clearTimeout(liteTimer)
        }
      })
      .catch((e: Error) => {
        if (genRef.current !== gen) return
        if (e.name === 'AbortError') return
        markPanel0()
        const handle = parseUnifiedKey(chapterId)?.handle
        if (handle) void backgroundSeriesLite(handle)
        console.error('[reader] load chapter failed', e)
        // Teruskan pesan spesifik dari server (mis. "chapter 99999999 tidak ditemukan...")
        // bila aman dibaca user; fallback ke pesan umum untuk error jaringan/TypeError mentah.
        const msg = e.message?.trim() ?? ''
        const friendly =
          msg && !/^(TypeError|SyntaxError|ReferenceError|Failed to fetch|NetworkError)/i.test(msg)
            ? msg
            : 'Terjadi kendala saat memuat chapter. Coba lagi.'
        setError(friendly)
      })
    return () => ctrl.abort()
  }, [chapterId, attempt])

  const images = data?.images ?? []
  // Preconnect ke origin Direct-CDN panel pertama: TLS/HTTP-2 handshake sudah
  // hangat sebelum <img> pertama minta byte (dedup per origin di imgUrl).
  const firstImage = data?.images?.[0]
  useEffect(() => {
    if (firstImage) preconnectImageOrigin(firstImage)
  }, [firstImage])
  /**
   * `sizes` untuk srcset — IKUT lebar kanvas pilihan user, bukan satu nilai
   * 768 px untuk semua mode. Tanpa ini mode Penuh di layar lebar meminta
   * kandidat 900 px lalu di-upscale (buram), dan mode Kompak tetap meminta
   * 768 px padahal kotaknya cuma 576 px (byte terbuang di koneksi jelek).
   * Mode webtoon selalu selebar viewport → `100vw`.
   */
  const imageSizes = useMemo(
    () =>
      settings.readMode === 'webtoon' || settings.readMode === 'paged'
        ? '100vw'
        : readerSizesForWidth(settings.pageWidth),
    [settings.readMode, settings.pageWidth],
  )

  // HeartButton punya feedback inline; reader mengumumkan hasilnya lewat
  // toast tanpa mengubah komponen bersama itu (event 'rak-change').
  useEffect(() => {
    const key = data?.title_key
    if (!key) return
    const onRak = () =>
      pushToast(isFavorite(key) ? 'Ditambahkan ke favorit' : 'Dihapus dari favorit')
    window.addEventListener('rak-change', onRak)
    return () => window.removeEventListener('rak-change', onRak)
  }, [data?.title_key])

  // Dimensi asli dari server (baca header, belum decode) → rasio w/h tiap
  // halaman. Dipakai ComicImage untuk reserve tinggi SEBELUM gambar selesai
  // di-decode — ini sumber utama perbaikan CLS.
  const knownRatios = useMemo(
    () =>
      (data?.image_sizes ?? []).map((s) =>
        s && s[0] > 0 && s[1] > 0 ? s[0] / s[1] : undefined,
      ),
    [data],
  )

  // Layer 1 — stream micro-preview silhouette dari server (data-url tipis).
  // Dibatalkan saat chapter berganti/unmount; frame mengisi microPreviews dan
  // rasio halaman yang belum diketahui (fallback knownRatios).
  useEffect(() => {
    if (images.length === 0) return
    // Direct CDN: panel datang langsung dari CDN eksternal, SSE draft proxy
    // HANYA membuang bandwidth/permit server → lewati sama sekali.
    const first = images[0] || ''
    const directReader =
      isDirectCdnEnabled() &&
      canDirectCdn(first) &&
      !slowLink() &&
      settings.prefetchMode !== 'hemat'
    if (directReader) return
    // Proxy-served: beri Panel 0 headstart 350ms (atau sampai onLoad Panel 0)
    // sebelum SSE menyalip Tunnel. Stream dibatalkan saat chapter berganti.
    let cancelled = false
    let sseTimer: ReturnType<typeof setTimeout> | undefined
    const startSse = () => {
      if (cancelled || draftStreamRef.current) return
      const ctrl = new AbortController()
      draftStreamRef.current = ctrl
      const onFrame = (f: DraftPreviewFrame) => {
        const url = toMicroDataUrl(f.b64)
        if (url) setMicroPreviews((prev) => (prev[f.i] ? prev : { ...prev, [f.i]: url }))
        if (f.w > 0 && f.h > 0 && !knownRatios[f.i]) {
          pageRatios.current.set(f.i, f.w / f.h)
        }
      }
      const skip = Object.keys(seededMicroRef.current).map(Number)
      void streamChapterDrafts(
        images,
        Math.max(0, activePage - 1),
        onFrame,
        ctrl.signal,
        skip,
      )
    }
    const onReady = () => {
      window.removeEventListener('komik:reader-ready', onReady)
      if (sseTimer !== undefined) clearTimeout(sseTimer)
      startSse()
    }
    window.addEventListener('komik:reader-ready', onReady, { once: true })
    sseTimer = setTimeout(onReady, 350)
    return () => {
      cancelled = true
      window.removeEventListener('komik:reader-ready', onReady)
      if (sseTimer !== undefined) clearTimeout(sseTimer)
      draftStreamRef.current?.abort()
      draftStreamRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, chapterId, images.length])

  // "Unduh offline": simpan byte chapter ini ke cache (via service worker)
  // agar kebaca saat internet/server mati. Terpisah dari ekspor PDF (Series).
  const [downloading, setDownloading] = useState(false)
  const onOfflineDownload = useCallback(async () => {
    if (downloading || images.length === 0) return
    setDownloading(true)
    setToast('Mengunduh offline…')
    let last = 0
    const { ok, fail } = await downloadChapterImages(images, (done) => {
      if (done !== last) {
        last = done
        setToast(`Mengunduh offline… ${done}/${images.length}`)
      }
    })
    // Hangatkan cache API chapter: request pertama saat load bisa balapan dengan
    // aktivasi service worker (belum masuk cache). Re-request lewat SW sekarang
    // memastikan metadata chapter tersimpan → reload offline tidak kena 504.
    try {
      const offlineHandle = parseUnifiedKey(chapterId)?.handle
      const offlineSource =
        urlLockedSource ?? (offlineHandle ? getSourceOverride(offlineHandle, data?.title_key) : null)
      await loadChapter(chapterId, undefined, { source: offlineSource })
    } catch {
      /* metadata sudah di memori; cache API tetap hangat kalau SW menangkap */
    }
    setDownloading(false)
    setToast(
      fail === 0
        ? `Chapter tersimpan offline (${ok} halaman).`
        : `Tersimpan ${ok}, ${fail} gagal — coba lagi nanti.`,
    )
  }, [downloading, images, chapterId, urlLockedSource, data?.title_key])

  // B2 — Seberapa jauh di luar layar gambar boleh mulai diminta. Dasar skala
  // mengikuti preferensi reader (hemat/seimbang/siapkan) & Save-Data, lalu
  // naik lembut seiring pembaca maju (max ~2x dasar). Dihitung ulang saat
  // scroll (rAF ringan) — bukan sekali per mount.
  const [mountAhead, setMountAhead] = useState<number>(() =>
    mountAheadPx(typeof window !== 'undefined' ? window.innerHeight : 800),
  )
  useEffect(() => {
    let raf = 0
    let base = 0
    const update = () => {
      raf = 0
      const vh = window.innerHeight
      if (base === 0) base = mountAheadPx(vh)
      const total = document.documentElement.scrollHeight - vh
      const p = total > 0 ? Math.min(1, window.scrollY / total) : 0
      const next = Math.round(base * (1 + p)) // horizon: base → 2x base
      // Hairline progres: tulis langsung ke style, TANPA setState per frame.
      if (hairlineRef.current) {
        hairlineRef.current.style.transform = `scaleX(${p})`
      }
      setMountAhead((prev) => (Math.abs(prev - next) > 24 ? next : prev))
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update)
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [])

  // B4 — Fill-ahead kontinu: jadwalkan pemuatan halaman di BELAKANG frontier
  // `bgFillIdx` lewat imgQueue (tanpa menunggu IntersectionObserver sempit).
  // Frontier naik MONOTON seiring tick (waktu), bukan cuma posisi scroll.
  // Scroll boleh mempercepat saat pembaca melompat, tapi tidak boleh menjadi
  // satu-satunya pemicu — kalau tidak, chapter mandek setelah burst awal.
  // Rantai setTimeout (pengganti requestIdleCallback yang jarang menembak di
  // headless) + interval 250ms supaya tidak mencuri frame utama. Fetch
  // sungguhan tetap dibatasi imgQueue; ini cuma target MOUNT.
  useEffect(() => {
    if (!data || images.length === 0) return
    const mode = getReaderSettings().prefetchMode
    const slow = slowLink() || mode === 'hemat' || isLagMode()
    const n = images.length
    let timer: ReturnType<typeof setTimeout>
    let ticks = 0
    const tick = () => {
      ticks += 1
      const vh = window.innerHeight
      const total = document.documentElement.scrollHeight - vh
      const p = total > 0 ? Math.min(1, Math.max(0, window.scrollY / total)) : 0
      setBgFillIdx((prev) => {
        const next = nextFillFrontier({ prev, ticks, pageCount: n, slow, scrollProgress: p })
        // Saat lag, fill-ahead di luar activePage+2 dijeda — off-screen byte
        // tidak boleh mencuri bandwidth panel yang sedang dibaca.
        if (isLagMode()) return Math.min(next, activePageRef.current + 2)
        return next
      })
      timer = setTimeout(tick, 250)
    }
    timer = setTimeout(tick, 50)
    return () => clearTimeout(timer)
  }, [data, images.length])

  // A1 — guard navigasi basi: setiap load chapter (ganti chapterId) menaikkan
  // counter; kalau respons lama kembali setelah user sudah pindah, respons itu
  // DIBUANG — tidak setState gambar/badge/riwayat.
  const genRef = useRef(0)

  // A2 — riwayat atomik: hanya ditulis setelah gambar BENAR-BENAR dimuat,
  // bukan saat fetch resolve. `imagesReady` menyala sekali per chapter.
  const [imagesReady, setImagesReady] = useState(false)
  // ref dipakai write() yang selalu membaca nilai terbaru tanpa re-bind
  const readyRef = useRef(false)
  readyRef.current = imagesReady
  /**
   * A2 — sumber saat ini dibuka. Chapter saat ini melayani `source`
   * (bisa beda dari handle asal karena fallback lintas-sumber).
   */
  const activeSource = data?.source ?? data?.series?.source ?? null
  const unifiedParts = parseUnifiedKey(chapterId)
  const activeHandle =
    unifiedParts?.handle ??
    (typeof data?.series?.id === 'string' ? data.series.id : null)
  const currentChapterNumber =
    data?.chapter?.number != null ? String(data.chapter.number) : (unifiedParts?.number ?? null)
  const sourceSwap = useReaderSourceSwap({
    handle: activeHandle,
    titleKey: data?.title_key,
    currentNumber: currentChapterNumber,
    enabled: Boolean(unifiedParts),
    sheetOpen,
  })

  const handleSelectSource = useCallback(
    (nextSource: string | null) => {
      const flow = flowRef.current
      const flowTop = flow ? flow.getBoundingClientRect().top + window.scrollY : 0
      const flowHeight = flow ? flow.offsetHeight : document.documentElement.scrollHeight
      const ratio = computeScrollRatio(window.scrollY, flowTop, flowHeight, window.innerHeight)
      const targetHandle = sourceSwap.resolveTargetHandle(nextSource)
      sourceSwap.saveOverride(nextSource, targetHandle)
      // URL lock lama harus ikut berubah: kalau dibiarkan, fetch chapter
      // berikutnya (dan early-fetch) memakai sumber lama lagi.
      // Manual lock (termasuk Auto yang dipilih eksplisit) menandai URL;
      // Auto murni tetap tanpa ?source= supaya routing tercepat senyap.
      const swapSource = normalizeSourceOverride(nextSource)
      const nextParams = new URLSearchParams(searchParams)
      if (swapSource === null) nextParams.delete('source')
      else nextParams.set('source', swapSource)
      setSearchParams(nextParams, { replace: true })
      dismissForNavigation()
      if (targetHandle && currentChapterNumber) {
        const nextKey = unifiedKey(targetHandle, currentChapterNumber)
        if (nextKey !== chapterId) {
          pendingSwapRef.current = { chapterKey: nextKey, ratio }
          navigate(lockedReaderHref(nextKey, swapSource), { replace: true })
        } else if (sourceSwap.selectedSource !== nextSource) {
          // Handle yang SAMA tapi sumber berbeda: URL tidak berubah → efek
          // fetch chapter tidak jalan. Naikkan attempt untuk paksa reload dari
          // sumber baru, dan pertahankan rasio scroll lintas fetch.
          pendingSwapRef.current = { chapterKey: chapterId, ratio }
          setAttempt((a) => a + 1)
        }
      }
      pushToast(
        nextSource
          ? `Sumber diganti ke ${sourceLabel(nextSource) ?? nextSource}`
          : 'Sumber diatur ke Otomatis',
      )
    },
    [sourceSwap, dismissForNavigation, currentChapterNumber, chapterId, navigate, searchParams, setSearchParams],
  )

  // Masuk maraton dari menu/sheet: wariskan posisi baca reader (halaman +
  // offset) supaya tidak balik ke awal rantai. Dulunya ada di tombol apung.
  const enterMarathon = useCallback(() => {
    const seriesKey = activeHandle ?? String(data?.series?.id ?? chapterId)
    const flow = flowRef.current
    // Ukur anchor LANGSUNG dari DOM supaya handoff tidak ketinggalan posisi
    // ketika progres belum sempat ditulis (misal user langsung menekan Maraton
    // setelah menggulir). `recent` dipakai hanya kalau DOM belum siap.
    let live: { pageId: string; offsetRatio: number } | null = null
    if (flow && images.length > 0) {
      const geometry = measurePages(flow, (el) => {
        const pi = Number((el as HTMLElement).dataset.page ?? '-1')
        const url = images[pi]
        return url ? imgUrl(url) : null
      }, 'img[data-page]')
      const anchor = anchorFrom(
        chapterId,
        geometry.map((g) => g.pageId),
        window.scrollY,
        window.innerHeight,
        geometry.map((g) => g.top),
        geometry.map((g) => g.height),
      )
      if (anchor) live = { pageId: anchor.pageId, offsetRatio: anchor.offsetRatio ?? 0 }
    }
    const prog =
      live ??
      recent.find(
        (r: ProgressEntry) =>
          String(r.chapterId) === chapterId &&
          String(r.seriesId) === seriesKey,
      )
    gotoMarathon(
      prog?.pageId
        ? {
            chapterKey: chapterId,
            seriesKey,
            activeKey: chapterId,
            pageId: prog.pageId,
            offsetRatio: prog.offsetRatio ?? 0,
            blocks: 1,
            chapterIdx: 0,
          }
        : undefined,
    )
  }, [activeHandle, data?.series?.id, chapterId, recent, gotoMarathon, images])

  // Ekspor PDF (unified-only): generate server-side, masuk tab Unduhan di Rak.
  const [exportingPdf, setExportingPdf] = useState(false)
  // Hasil ekspor yang gagal diserahkan ke perangkat — tampilkan blok persisten
  // di ReaderDownloadActions (tombol Ambil PDF / tautan Rak).
  const [pdfResult, setPdfResult] = useState<{ id: string; filename: string } | null>(null)
  // Reset blok PDF persisten saat ganti chapter (Reader tidak remount karena route tanpa key).
  useEffect(() => {
    setPdfResult(null)
  }, [chapterId])
  const onExportPdf = useCallback(async () => {
    const u = parseUnifiedKey(chapterId)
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
        setToast('PDF sudah dibuat, tapi unduhan otomatis gagal — ambil lewat tombol di bawah atau di Rak → Unduhan')
      }
    } catch {
      setToast('Gagal membuat PDF — coba lagi nanti.')
    } finally {
      setExportingPdf(false)
    }
  }, [chapterId, exportingPdf])

  /** setel scroll ke anchor; return true kalau posisi sudah final */
  const apply = (idx: number, anchor: ReadingAnchor): boolean => {
    // Label halaman ikut posisi yang dipulihkan, bukan menunggu scroll event
    // (scroll programatik sengaja tidak menulis progres saat restore).
    // Set SEBELUM mencari elemen: dengan windowing DOM, halaman di luar
    // jendela belum punya <img> — setState dulu membuat render berikutnya
    // memasang jendela di sekitar halaman tujuan, lalu loop retry di bawah
    // menemukan elemennya.
    setActivePage(idx + 1)
    const el = flowRef.current?.querySelector<HTMLElement>(`[data-page="${idx}"]`)
    if (!el) return false
    return setScrollToAnchor(el, anchor)
  }

  // ---- pulihkan posisi baca ------------------------------------------------
  // Anchor dipulihkan setelah data chapter tiba. Kalau tinggi halaman pemilik
  // anchor belum final (gambar belum decode), efek retry di bawah mengulang
  // saat `loadedCount` bertambah sampai posisi benar-benar pas.
  useEffect(() => {
    if (!data || images.length === 0 || !chapterId) return
    if (pendingSwapRef.current?.chapterKey === chapterId) return
    const seriesKey = String(data.series?.id ?? chapterId)
    const entry = recent.find(
      (r) => String(r.chapterId) === String(chapterId) && String(r.seriesId) === seriesKey,
    )
    // A2 — PINDAH SUMBER: kalau chapter ini dilayani sumber berbeda dari
    // kunjungan lalu (fallback), riwayat posisi halaman sengaja TIDAK
    // dipulihkan — anchor lama milik gambar sumber sebelumnya, nomor halaman
    // bisa beda urutan. Mulai dari halaman 1.
    if (entry?.source != null && activeSource != null && entry.source !== activeSource) return
    const anchor = usableAnchor(
      entry?.pageId
        ? {
            chapterId: entry.chapterId,
            pageId: entry.pageId,
            offsetRatio: entry.offsetRatio ?? 0,
            at: entry.at,
          }
        : null,
    )
    if (!anchor) return
    // pageId memakai hasil imgUrl() = persis nilai atribut src <img>
    const idx = images.findIndex((s) => imgUrl(s) === anchor.pageId)
    if (idx < 0) return // daftar gambar berubah sejak kunjungan lalu → abaikan
    pending.current = anchor
    const raf = requestAnimationFrame(() => {
      if (apply(idx, anchor)) {
        pending.current = null
        announceRestore(idx)
      }
    })
    return () => cancelAnimationFrame(raf)
    // `recent` sengaja tidak jadi dependensi: posisi dibaca sekali saat
    // chapter terbuka, bukan tiap kali penyimpanan menulis.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, chapterId, images.length])

  // retry restore: layout bergerak saat gambar (termasuk yang di atas anchor)
  // selesai decode — kejar sampai posisi final, lalu berhenti.
  useEffect(() => {
    if (!pending.current) return
    let raf = 0
    let tries = 0
    const attempt = () => {
      raf = 0
      const p = pending.current
      if (!p) return
      const idx = images.findIndex((s) => imgUrl(s) === p.pageId)
      if (idx >= 0 && apply(idx, p)) {
        pending.current = null
        announceRestore(idx)
        return
      }
      if (++tries > 180) {
        // ~3 detik: berhenti memaksa, jangan rebut kendali scroll dari pembaca
        pending.current = null
        return
      }
      raf = requestAnimationFrame(attempt)
    }
    raf = requestAnimationFrame(attempt)
    return () => {
      if (raf) cancelAnimationFrame(raf)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, loadedCount, images.length])

  // Pulihkan rasio scroll chapter setelah ganti sumber di dalam reader
  // (menunggu dimensi gambar tersedia atau gambar sekitar selesai decode).
  useEffect(() => {
    const swap = pendingSwapRef.current
    if (!swap || swap.chapterKey !== chapterId || !data || images.length === 0) return
    const estIdx = estimatePageIndexForRatio(swap.ratio, images.length)
    setActivePage(estIdx + 1)
    const hasAllSizes =
      Array.isArray(data.image_sizes) &&
      data.image_sizes.length === images.length &&
      data.image_sizes.every((s) => s && s[0] > 0 && s[1] > 0)
    let raf = 0
    let tries = 0
    const cancelOnUserScroll = () => {
      pendingSwapRef.current = null
      if (raf) cancelAnimationFrame(raf)
    }
    window.addEventListener('wheel', cancelOnUserScroll, { passive: true, once: true })
    window.addEventListener('touchstart', cancelOnUserScroll, { passive: true, once: true })
    const applyRatio = () => {
      raf = 0
      const cur = pendingSwapRef.current
      if (!cur || cur.chapterKey !== chapterId) return
      const flow = flowRef.current
      if (!flow) return
      const flowTop = flow.getBoundingClientRect().top + window.scrollY
      const flowHeight = flow.offsetHeight
      if (flowHeight > 0) {
        const targetY = scrollYForRatio(cur.ratio, flowTop, flowHeight, window.innerHeight)
        window.scrollTo({ top: targetY })
      }
      if (hasAllSizes || ++tries > 120) {
        pendingSwapRef.current = null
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
  }, [data, chapterId, loadedCount, images.length])

  // ---- prefetch chapter berikutnya (UX) ----
  // Saat pembaca masuk 80% halaman TERAKHIR chapter, hangatkan data +
  // halaman pertama chapter berikutnya supaya "Baca Berikutnya" instan.
  // Dilewati kalau mode hemat / saveData / koneksi lambat. Kalau chapter ini
  // yang terakhir, beri tahu sekali dari scroll yang sama (bukan tombol mati).
  useEffect(() => {
    if (!data || images.length === 0 || !chapterId) return
    const nextId = data.chapter?.next ? String(data.chapter.next.id) : null
    const lastSelector = `[data-page="${images.length - 1}"]`
    // Fraksi masuk ke halaman terakhir = sejauh mana viewport menutupi
    // halaman itu (0 = belum terlihat, 1 = halaman penuh terlewat).
    const intoLastPage = () => {
      const el = document.querySelector<HTMLElement>(lastSelector)
      if (!el) {
        const total = document.documentElement.scrollHeight - window.innerHeight
        return total > 0 ? Math.min(1, window.scrollY / total) : 0
      }
      const r = el.getBoundingClientRect()
      if (r.height <= 0) return 0
      return Math.max(0, Math.min(1, (window.innerHeight - r.top) / r.height))
    }
    // Progres scroll keseluruhan chapter (0..1) — dipakai untuk
    // pre-buffering, bukan cuma fraksi masuk ke halaman terakhir.
    const chapterProgress = () => {
      const total = document.documentElement.scrollHeight - window.innerHeight
      return total > 0 ? Math.min(1, Math.max(0, window.scrollY / total)) : 0
    }
    let prefetchRaf = 0
    let idleOff: (() => void) | null = null
    let prefetchCtrl: AbortController | null = null
    const checkPrefetch = () => {
      if (pending.current) return
      if (nextId ? prefetchedNext.current : noNextToast.current) return
      const lastProgress = intoLastPage()
      if (!nextId) {
        // Toast "Tidak ada chapter selanjutnya" tetap bergantung pada halaman
        // TERAKHIR nyaris penuh dilewati (bukan progres scroll keseluruhan).
        if (lastProgress >= 0.9 && !noNextToast.current) {
          noNextToast.current = true
          pushToast('Tidak ada chapter selanjutnya')
        }
        return
      }
      // Pre-buffering chapter berikutnya: progres scroll chapter >= 50%
      // ATAU halaman terakhir sudah separuh masuk.
      const progress = chapterProgress()
      if (prefetchedNext.current || (progress < 0.5 && lastProgress < 0.5)) return
      // JANGAN menunda pre-buffering sampai antrean idle: hemat (atau mode
      // lambat) adalah alasan TAMBAHAN untuk menyiapkan chapter berikutnya,
      // bukan untuk menghindarinya. Kalau antrean sedang idle, langsung
      // jalankan; kalau tidak, daftar ulang via onQueueIdle (dedup).
      if (isQueueIdle()) {
        checkNext(nextId)
        return
      }
      if (!idleOff) {
        idleOff = onQueueIdle(() => {
          idleOff?.()
          idleOff = null
          checkPrefetch()
        })
      }
      return
    }
    const checkNext = (key: string) => {
      if (prefetchedNext.current || pending.current) return
      prefetchedNext.current = true
      prefetchCtrl?.abort()
      prefetchCtrl = new AbortController()
      const ctrl = prefetchCtrl
      const prefetchHandle = parseUnifiedKey(key)?.handle
      const prefetchSource =
        urlLockedSource ?? (prefetchHandle ? getSourceOverride(prefetchHandle, data?.title_key) : null) ?? undefined
      loadChapter(key, ctrl.signal, { source: prefetchSource })
        .then((d) => {
          // Warm 2–3 panel pertama via proxy yang SAMA dengan yang nanti
          // dipasang reader — TIDAK pernah langsung CDN. Hemat → tier=lite
          // 480; selain itu proxy 640.
          for (const u of (d.images ?? []).slice(0, 3)) {
            const im = new window.Image()
            im.src = isEffectiveHemat() ? imgLiteSrc(u, 480) : imgSrc(u, 640)
            im.referrerPolicy = 'no-referrer'
            im.decoding = 'async'
            void im.decode?.().catch(() => {})
          }
        })
        .catch(() => {
          /* gagal prefetch — bukan error fatal; user tetap bisa buka manual */
        })
    }
    const onScroll = () => {
      if (prefetchRaf) return
      prefetchRaf = requestAnimationFrame(() => {
        prefetchRaf = 0
        checkPrefetch()
      })
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (prefetchRaf) cancelAnimationFrame(prefetchRaf)
      idleOff?.()
      idleOff = null
      prefetchCtrl?.abort()
      prefetchCtrl = null
      window.removeEventListener('scroll', onScroll)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, images.length, chapterId])

  // ---- simpan anchor posisi baca ------------------------------------------
  // Ditulis saat scroll (throttle), saat halaman gambar selesai muat, saat tab
  // disembunyikan/ditutup, dan saat keluar dari reader. Selama restore masih
  // berjalan penulisan dilewati supaya posisi pemulihan tidak menimpa anchor.
  useEffect(() => {
    if (!data || images.length === 0 || !chapterId) return
    const last = { pageId: '', t: 0 }
    let lastMeasureAt = 0
    let scrollRaf = 0
    const write = (force: boolean) => {
      // A2 — belum ada gambar yang benar-benar termuat → jangan tulis riwayat
      if (pending.current || !readyRef.current) return
      const flow = flowRef.current
      if (!flow) return
      const nowMs = performance.now()
      if (!force && nowMs - lastMeasureAt < 120) return
      lastMeasureAt = nowMs
      // Identitas halaman diambil dari DATA via `data-page`, bukan atribut
      // `src`: src sudah lewat proxy `/img?u=…`, sementara `pageId`/`images`
      // memakai URL CDN asli. Memakai src membuat findIndex() selalu -1 →
      // progres 0 dan restore halaman selalu kembali ke halaman 1.
      const geometry = measurePages(flow, (el) => {
        const pi = Number((el as HTMLElement).dataset.page ?? '-1')
        const url = images[pi]
        return url ? imgUrl(url) : null
      }, 'img[data-page]')
      const pageIds = geometry.map((g) => g.pageId)
      const pageTops = geometry.map((g) => g.top)
      const pageHeights = geometry.map((g) => g.height)
      // Bawah halaman terakhir = chapter benar-benar habis (bukan sekadar
      // gambar terakhir termuat / halaman terakhir terlihat).
      const lastBottom = pageTops.length
        ? pageTops[pageTops.length - 1] + pageHeights[pageHeights.length - 1]
        : Number.POSITIVE_INFINITY
      atChapterEnd.current =
        pageIds.length > 0 &&
        window.scrollY + window.innerHeight >= lastBottom - 2
      const anchor = anchorFrom(
        chapterId,
        pageIds,
        window.scrollY,
        window.innerHeight,
        pageTops,
        pageHeights,
      )
      if (!anchor) return
      const now = Date.now()
      // tulis segera saat halaman aktif berubah; sisanya throttle 400 ms
      if (!force && anchor.pageId === last.pageId && now - last.t < 400) return
      last.pageId = anchor.pageId
      last.t = now
      const idx = images.findIndex((s) => imgUrl(s) === anchor.pageId)
      // Satu anchor → satu sumber kebenaran untuk progres DAN label halaman.
      setActivePage(idx >= 0 ? idx + 1 : 1)
      setReadingStatus(readingStatusForPage(idx + 1, images.length, atChapterEnd.current))
      save({
        seriesId: data.series?.id ?? chapterId,
        seriesTitle: data.series?.title ?? null,
        chapterId,
        chapterName: data.chapter.name,
        page: idx >= 0 ? idx : 0,
        progress: visiblePageProgress(idx + 1, images.length),
        pageId: anchor.pageId,
        offsetRatio: anchor.offsetRatio,
        // A2 — sumber & handle pelayan supaya series page bisa kirim
        // last_source, dan reader tahu kalau sumber pindah.
        source: activeSource,
        handle: activeHandle,
        // Status baca eksplisit: dibuka = "Sedang dibaca"; hanya "Selesai"
        // kalau halaman terakhir benar-benar habis digulir.
        status: readingStatusForPage(idx + 1, images.length, atChapterEnd.current),
        // Mode baca ikut disimpan supaya Beranda/Rak membuka kembali reader
        // yang sama (normal vs maraton) dengan posisi halaman yang sama.
        mode: 'normal',
      })
    }
    writeRef.current = write
    const onScroll = () => {
      if (scrollRaf) return
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0
        write(false)
      })
    }
    const onHide = () => {
      if (document.visibilityState === 'hidden') write(true)
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    window.addEventListener('pagehide', onHide)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      if (scrollRaf) cancelAnimationFrame(scrollRaf)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('pagehide', onHide)
      document.removeEventListener('visibilitychange', onHide)
      write(true)
    }
    // `images` selalu identitas baru per render; panjang daftar cukup untuk
    // mengikat efek ke chapter yang benar
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, images.length, save, chapterId])

  // A2 — RIWAYAT ATOMIK: satu penulisan penuh (seriesKey, number, source,
  // handle, pageIndex) tepat setelah gambar pertama chapter selesai dimuat.
  // Catatan: write() di atas sudah ter-gate ready, jadi ini aman dipanggil
  // segera setelah imagesReady menyala.
  useEffect(() => {
    if (imagesReady && data && images.length > 0 && chapterId) {
      writeRef.current(true)
    }
  }, [imagesReady, data, images.length, chapterId])

  // gambar memuat → tinggi halaman berubah → perbarui anchor (dan simpan
  // pertama kali begitu halaman awal terukur, walau pembaca belum scroll)
  useEffect(() => {
    if (loadedCount > 0) {
      // A2 — gambar pertama benar-benar termuat: riwayat boleh ditulis.
      setImagesReady(true)
      writeRef.current(false)
    }
  }, [loadedCount])
  // Layar loading mengikuti tema kanvas reader — BUKAN selalu bg-night.
  // Permukaan memakai kelas kanvas yang SAMA dengan permukaan baca (tanpa
  // jolt saat data tiba); kanvas terang/kertas → teks gelap yang terbaca.
  const lightCanvas = settings.paperLight || settings.canvasTheme === 'terang'
  const loadingSurface = lightCanvas
    ? 'reader-canvas-terang reader-canvas-paper'
    : settings.canvasTheme === 'sepia'
      ? 'reader-canvas-sepia'
      : settings.canvasTheme === 'oled'
        ? 'reader-canvas-oled'
        : settings.nightShift
          ? 'bg-night-dark'
          : 'reader-canvas'
  if (error) {
    const errorSeriesHref = params.handle ? `/manga/${params.handle}` : null
    return (
      <div className={`flex min-h-dvh flex-col items-center justify-center px-4 py-16 text-center ${loadingSurface}`}>
        <Empty title="Gagal memuat chapter" body={error} />
        <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={forceReloadChapter}
            className="min-h-11 rounded-full bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-amber-soft"
          >
            Coba lagi
          </button>
          {attempt >= 2 && (
            <button
              type="button"
              onClick={() => void pulihkanDariChunkGagal()}
              className="min-h-11 rounded-full border border-brand-red bg-ink-900 px-5 py-2.5 text-[13px] font-semibold text-brand-red focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-red"
            >
              Reset cache &amp; muat ulang
            </button>
          )}
          {errorSeriesHref ? (
            <Link
              to={errorSeriesHref}
              className="inline-flex min-h-11 items-center rounded-full border border-ink-700 bg-ink-900 px-5 py-2.5 text-[13px] font-semibold text-ink-100 transition-colors active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
            >
              Kembali ke seri
            </Link>
          ) : (
            <button
              type="button"
              onClick={() => navigate(-1)}
              className="min-h-11 rounded-full border border-ink-700 bg-ink-900 px-5 py-2.5 text-[13px] font-semibold text-ink-100 transition-colors active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
            >
              Kembali
            </button>
          )}
        </div>
      </div>
    )
  }
  // chapter sukses tapi sumber tak kirim gambar: pesan jelas, jangan halaman kosong (QA gap D)
  if (data && images.length === 0) {
    const alternates = alternateSourceLinks(data)
    const sourceName = data.source ?? data.series?.source ?? 'sumber ini'
    return (
      <div className={`flex min-h-dvh flex-col items-center justify-center px-4 py-16 text-center ${loadingSurface}`}>
        <Empty
          title="Halaman tidak tersedia"
          body="Sumber belum mengirim gambar untuk chapter ini. Coba chapter lain atau kembali nanti."
        />
        <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={forceReloadChapter}
            className="min-h-11 rounded-full bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            Muat ulang paksa
          </button>
          {attempt >= 2 && (
            <button
              type="button"
              onClick={() => void pulihkanDariChunkGagal()}
              className="min-h-11 rounded-full border border-brand-red px-5 py-2.5 text-[13px] font-semibold text-brand-red"
            >
              Reset cache &amp; muat ulang
            </button>
          )}
          {sourceSwap.availableSources.length > 1 && (
            <button
              type="button"
              onClick={() => setSheetOpen(true)}
              className="min-h-11 rounded-full border border-white/25 px-5 py-2.5 text-[13px] font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
            >
              Ganti Sumber
            </button>
          )}
          <button
            type="button"
            onClick={() => setChapterPickerOpen(true)}
            className="min-h-11 rounded-full border border-white/25 px-5 py-2.5 text-[13px] font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            Pilih Chapter
          </button>
          <Link
            to={seriesHref(data.series?.id ?? params.handle) ?? '/'}
            className="min-h-11 rounded-full border border-white/25 px-5 py-2.5 text-[13px] font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            Kembali ke seri
          </Link>
        </div>
        <SourceFallback source={sourceName} links={alternates} />
      </div>
    )
  }
  if (!data) {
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
            Memuat…
          </p>
          <div className={`h-0.5 w-44 overflow-hidden rounded-full ${lightCanvas ? 'bg-black/10' : 'bg-white/15'}`}>
            <div
              className={`h-full w-1/3 animate-[loadbar_1.2s_ease-in-out_infinite] motion-reduce:animate-none rounded-full ${
                lightCanvas ? 'bg-brand-amber' : 'bg-brand-red'
              }`}
            />
          </div>
        </div>
        {/* jalan keluar saat jaringan lambat / request menggantung */}
        {slowLoading && (
          <button
            type="button"
            onClick={forceReloadChapter}
            className={`min-h-11 rounded-xl border px-5 text-[13px] font-semibold focus-visible:outline-none focus-visible:ring-2 ${
              lightCanvas
                ? 'border-black/25 text-zinc-700 active:bg-black/5'
                : 'border-white/25 text-white/85 active:bg-white/10'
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

  const { chapter, series } = data
  const seriesId = series?.id
  // Status MEMUAT dipisah dari posisi baca — "Hal. X dari N" tetap akurat
  // walau sebagian gambar belum dimuat. Pembaca layar mendengar status ini
  // lewat role=status milik ReaderToolbar.
  // Windowing: "memuat" = halaman yang SEDANG DIBACA belum beres. Halaman di
  // luar jendela tidak pernah diminta — menghitung semua halaman membuat
  // label ini menyala selamanya.
  const loadingImages = images.length > 0 && !loadedPages.has(activePage - 1)
  const pageStatus = images.length ? `Hal. ${activePage} dari ${images.length}` : 'Hal. 0 dari 0'
  // Footer satu baris + scrubber 44px (±6.5rem termasuk safe-area).
  const footerSpacer = 'h-[calc(6.5rem+env(safe-area-inset-bottom))]'
  const nextKey = chapter.next ? String(chapter.next.id) : null
  const prevKey = chapter.previous ? String(chapter.previous.id) : null
  // Shortcut ←/→ membaca pasangan terbaru dari ref (effect keyboard tidak
  // perlu di-rebind tiap kali chapter berganti).
  shortcutDataRef.current = { prevKey, nextKey }
  // id manga legacy (angka) — cuma ada di flow komiku lama. Flow unified
  // menyimpan handle 'sumber:native_id' di `series.id` (string), jadi angka
  // di sini selalu null untuk unified.
  const legacySeriesId = typeof seriesId === 'number' ? seriesId : null

  const chromeHidden = !chrome.visible || autoFS.active || autoFS.nativeActive
  const fsActive = autoFS.active || autoFS.nativeActive

  // Scrubber footer: lepas slider → gulir ke panel itu. `instant` (bukan
  // `smooth`) supaya deretan event input saat menggeser scrubber tidak
  // menghasilkan scroll turun bertahap yang menyembunyikan footer di tengah
  // seek. Chrome tidak ikut tersembunyi saat seek berkat guard `seekingRef`. */
  const seekPage = (page: number) => {
    const el = flowRef.current?.querySelector<HTMLElement>(`[data-reader-page="${page - 1}"]`)
    if (!el) return
    seekingRef.current = true
    window.scrollTo({
      top: el.getBoundingClientRect().top + window.scrollY - 72,
      behavior: 'instant',
    })
    // Lepas guard setelah frame berikutnya: scroll event dari `scrollTo`
    // terkirim sinkron, jadi satu frame cukup untuk menyerapnya.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        seekingRef.current = false
      })
    })
  }

  const rawSeriesTitle = series?.title?.trim() ?? ''
  const seriesTitle =
    rawSeriesTitle && rawSeriesTitle !== activeHandle && rawSeriesTitle !== String(series?.id ?? '')
      ? rawSeriesTitle
      : null
  const chapterTitle = chapter.name
  const toolbarTitle =
    seriesTitle && !chapterTitle.toLowerCase().startsWith(seriesTitle.toLowerCase())
      ? `${seriesTitle} · ${chapterTitle}`
      : chapterTitle
  // A11y: satu heading dokumen untuk pembaca layar ("<Seri> — <Chapter>").
  const readerHeading = [seriesTitle, chapterTitle].filter(Boolean).join(' — ') || 'Membaca komik'
  // Windowing DOM: node hidup hanya di sekitar posisi baca — terikat KETAT
  // ke `activePage`, bukan frontier fill-ahead (bgFillIdx). Lihat readerWindow.ts.
  const pageWin = readerWindow(activePage - 1, images.length)

  const handleShare = () => {
    const url = window.location.href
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
    // overflow-x-clip: jaring pengaman. Kalau satu gambar (mis. spread halaman
    // ganda) meluber ke samping, Chrome mobile menganggap halaman lebih lebar
    // dari viewport lalu melakukan shrink-to-fit — seluruh UI mengecil dan
    // "bergaris". Clip mencegahnya tanpa membuat scroll container (beda dari
    // overflow-hidden) dan tanpa memengaruhi elemen fixed.
    <div
        className={`relative min-h-dvh overflow-x-clip ${
        settings.paperLight || settings.canvasTheme === 'terang'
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
      {/* Perisai malam: overlay tetap, bukan filter di setiap panel (GPU-heavy).
          nightShift pakai multiply hangat terpisah dari overlay gelap/hangat. */}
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
      {/* Progres baca 2px di pinggir atas. Transform ditulis rAF dari efek
          mountAhead — tidak ada setState per frame. Saat chrome terlihat,
          hairline di-fade supaya tidak menduplikasi progress bar toolbar. */}
      <div
        ref={hairlineRef}
        aria-hidden="true"
        className={`reader-progress-hairline transition-opacity duration-200 ${
          chrome.visible && !chromeHidden ? 'opacity-0' : 'opacity-100'
        }`}
      />
      {/**
       * Tap area baca: toggle chrome / eksekusi fullscreen saat ada niat.
       *
       * BUKAN <button> penuh layar: elemen ini sengaja `aria-hidden` supaya
       * pembaca layar tidak melihat "satu tombol raksasa" yang menelan seluruh
       * konten. Kontrol yang butuh fokus keyboard ada di toolbar + tombol
       * layar penuh.
       *
       * Guard tap-vs-drag: sentuhan yang bergeser >12px atau ditahan >900ms
       * (biasanya scroll/menahan halaman) TIDAK dianggap tap, jadi tidak
       * memicu fullscreen tak sengaja. Kontrol melingkar (muat ulang halaman)
       * dirender lewat portal di atas lapisan ini — lihat ComicImage.
       */}
      <div
        aria-hidden="true"
        data-testid="reader-tap-layer"
        className="reader-tap-layer fixed inset-0 z-10 touch-manipulation select-none [-webkit-touch-callout:none]"
        onPointerDown={(e) => {
          tap.down(e.pointerId, e.pointerType, e.clientX, e.clientY, performance.now(), e.button)
        }}
        onPointerUp={onTapUp}
        onPointerCancel={(e) => tap.cancel(e.pointerId)}
      />
      {/* Pengumuman untuk pembaca layar: status fullscreen adalah perilaku yang
          tidak terlihat, jadi keadaannya harus bisa didengar. */}
      <p role="status" aria-live="polite" className="sr-only">
        {fsActive ? 'Layar penuh aktif.' : ''}
      </p>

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

      <ReaderToolbar
        title={toolbarTitle}
        subtitle={pageStatus}
        loadingLabel={loadingImages ? 'Memuat gambar…' : null}
        progress={visiblePageProgress(activePage, images.length)}
        status={readingStatus}
        onBack={() => navigate(seriesHref(seriesId) ?? '/')}
        titleHref={seriesHref(seriesId)}
        onHome={() => navigate('/')}
        onShare={handleShare}
        onMore={() => setMenuOpen(true)}
        chip={null}
        badge={source && source !== 'komiku' ? <SourceBadge source={source} /> : null}
        visible={!chromeHidden}
        heart={
          data.title_key && data.series_handle ? (
            <HeartButton manga={rakMangaOf(data, data.title_key)} />
          ) : null
        }
      />
      <ReaderFooter
        prevName={chapter.previous?.name ?? null}
        prevHref={prevKey ? lockedReaderHref(prevKey, urlLockedSource, inQueue) : null}
        nextName={chapter.next?.name ?? null}
        nextHref={nextKey ? lockedReaderHref(nextKey, urlLockedSource, inQueue) : null}
        onPickChapter={() => setChapterPickerOpen(true)}
        visible={!chromeHidden}
        pageCount={images.length}
        activePage={activePage}
        onSeek={seekPage}
      />

      <ChapterPickerSheet
        open={chapterPickerOpen}
        onClose={handlePickerDismiss}
        onNavigateToChapter={handlePickerLink}
        chapterKey={chapterId}
        legacySeriesId={legacySeriesId}
        seriesTitle={series?.title ?? null}
        titleKey={data?.title_key ?? null}
      />

      <Toast />

      {/* Halaman manga — filter kecerahan/perisai malam diterapkan di sini */}
      {/* 2b — sumber pindah (fallback): SATU baris kecil berisi catatan
          persis dari server. User tetap tenang, tanpa dialog. */}
      {data.switched_from && data.note && !isSilentAutoRoute(data) ? (
        // Warna teks memakai token PERMUKAAN BACA (bukan ink-* yang berubah
        // mengikuti tema app): latar reader selalu putih atau #131313, jadi
        // ink-500 versi tema gelap (#9aa0a8) hanya 2,5:1 di atas putih.
        <p
          role="status"
          aria-live="polite"
          className={`mx-auto max-w-3xl px-4 pr-16 pt-[calc(env(safe-area-inset-top)+3.5rem)] text-[12px] leading-relaxed max-sm:text-[12.5px] max-sm:leading-[1.7] ${
            settings.paperLight ? 'text-reader-muted' : 'text-reader-muted-night'
          }`}
        >
          {data.note}
        </p>
      ) : null}
      {/*
        FLOW RAPAT — satu kolom tanpa jarak antar halaman.

        Webtoon: lebar penuh (edge-to-edge), halaman menempel seperti strip
        manhwa. Gulir Halaman: lebar kolom baca (max-w-3xl) di tengah.

        DULU mode webtoon membungkus tiap halaman dengan
        `flex h-dvh items-center justify-center` + gambar `max-h-dvh
        object-contain`. Dua akibatnya, dua-duanya terlihat sebagai "garis":
          1. object-contain memaksa gambar masuk kotak 100dvh → sisa ruang di
             kiri/kanan (atau atas/bawah) terisi warna holder = pita abu-abu
             vertikal di tiap halaman.
          2. Holder adalah flex item dengan lebar content-based, jadi
             `max-w-full` pada <img> tidak punya acuan (persentase terhadap
             lebar tak tentu = none) → gambar selebar atribut `width` (1000px)
             untuk satu frame. Chrome mobile lalu melakukan shrink-to-fit:
             layout viewport melebar (375 → 688) dan SELURUH halaman
             diperkecil. Itu sumber tampilan "menyempit + bergaris" di HP.

        Sekarang tidak ada tinggi paksa dan tidak ada object-contain: setiap
        halaman mengalir setinggi rasio aslinya, menempel persis halaman
        berikutnya.
      */}
      <div
        ref={flowRef}
        className={`reader-zoom-flow reader-flow mx-auto flex w-full flex-col ${
          zoom > 1 ? 'relative z-20 ' : ''
        }${
          settings.readMode === 'webtoon' || settings.readMode === 'paged'
            ? ''
            : PAGE_WIDTH_CLASS[settings.pageWidth ?? 'standar']
        } ${settings.readMode === 'paged' && zoom === 1 ? 'reader-paged-flow' : ''}`}
        style={{
          // GPU diet: TIDAK PERNAH pasang `filter` di flow raksasa — nightShift
          // sekarang memakai fixed overlay `.reader-night-overlay-sepia`.
          transformOrigin: zoomOrigin,
          // Pan dan zoom keduanya di compositor: satu transform, tanpa layout
          // shift / margin-left yang memicu reflow tiap frame drag.
          transform: zoom > 1
            ? `translateX(calc(${(1 - zoom) * 50}% + ${zoomPan}px)) scale(${zoom})`
            : undefined,
        }}
        onPointerDown={zoom > 1 ? (e) => {
          if (e.pointerType === 'mouse' && e.button !== 0) return
          zoomDragRef.current = { x: e.clientX, pan: zoomPan }
        } : undefined}
        onPointerMove={zoom > 1 ? (e) => {
          const drag = zoomDragRef.current
          if (!drag) return
          setZoomPan(drag.pan + (e.clientX - drag.x))
        } : undefined}
        onPointerUp={() => { zoomDragRef.current = null }}
        onPointerCancel={() => { zoomDragRef.current = null }}
      >
        {images.map((src, i) => {
          // Rasio spacer = rantai yang SAMA dengan ComicImage
          // (measured ?? aspect tersimpan ?? knownRatio ?? default) → tinggi
          // spacer persis menggantikan tinggi gambar → 0px scroll jump saat
          // halaman keluar jendela.
          const ratio = pageDisplayRatio(
            pageRatios.current.get(i) ?? aspectOf(imgUrl(src)),
            knownRatios[i],
          )
          return (
            <div key={`${chapter.id}-${i}`} data-reader-page={i} className={`reader-page w-full ${settings.readMode === 'paged' && zoom === 1 ? 'reader-paged-page' : ''}`}>
              {isInWindow(i, pageWin) ? (
                <ComicImage
                  networkQuality={settings.networkQuality}
                  forceHdChapter={forceHdChapter}
                  src={src}
                  alt={`${chapter.name} halaman ${i + 1}`}
                  pageIndex={i}
                  knownRatio={knownRatios[i] ?? pageRatios.current.get(i)}
                  microPreview={microPreviews[i]}
                  activePage={activePage}
                  // B2: 3 panel pertama eager + fetchPriority high (LCP + antrean
                  // mobile); sisanya lazy/async lewat IntersectionObserver.
                  eager={i < 3}
                  // Halaman aktif (anchor progres) adalah halaman yang sedang
                  // dibaca. Tandai ±2 halaman sebagai dekat viewport supaya
                  // imgQueue mendahulukannya dari halaman fill-ahead (B4).
                  nearViewport={Math.abs(i + 1 - activePage) <= 2}
                  // B2: horizon adaptif saat scroll (mountAhead tumbuh 3x).
                  // B4: halaman di belakang frontier fill-ahead dipaksa mount dengan
                  // mountAhead raksasa → antre di imgQueue (satu-satu) hingga memuat.
                  // (Jendela DOM tetap terikat activePage — fill-ahead hanya
                  // memanaskan byte, tidak memperluas DOM.)
                  mountAhead={i <= bgFillIdx ? 500000 : mountAhead}
                  // `sizes` mengikuti lebar kanvas (kompak/standar/lebar/penuh)
                  // supaya browser memilih kandidat srcset yang tepat: tidak
                  // upscale di mode Penuh, tidak buang byte di mode Kompak.
                  sizes={imageSizes}
                  onLoad={(el) => {
                    // Panel 0 settle → lepas sync non-kritis & SSE proxy.
                    if (i === 0) markPanel0()
                    // Windowing: catat rasio hasil decode SEBELUM gambar bisa
                    // keluar jendela — spacer penggantinya memesan tinggi sama.
                    if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                      pageRatios.current.set(i, el.naturalWidth / el.naturalHeight)
                    }
                    setLoadedPages((s) => (s.has(i) ? s : new Set(s).add(i)))
                  }}
                  onSettled={(ok) => {
                    if (i === 0) markPanel0()
                    if (ok) return
                    setFailedPages((s) => (s.has(i) ? s : new Set(s).add(i)))
                  }}
                  // block + w-full: tidak ada baseline gap inline, tidak ada
                  // letterbox — lebar gambar selalu = lebar kolom baca.
                  className="manga-img block w-full"
                />
              ) : (
                // Spacer di luar jendela: tinggi terpesan lewat rasio, tanpa
                // byte dan tanpa node <img>. Pembungkus data-reader-page tetap
                // ada untuk SEMUA halaman supaya restore posisi, scrubber, dan
                // IntersectionObserver progres tetap menemukan halamannya.
                <div
                  data-reader-spacer=""
                  aria-hidden="true"
                  style={{ aspectRatio: String(ratio) }}
                  className="manga-img w-full"
                />
              )}
            </div>
          )
        })}
      </div>

      {/* Zoom > 1: ringkas, ketuk untuk reset. Drag horizontal di flow untuk
          menggeser ke tepi yang terpotong. */}
      {zoom > 1 && (
        <button
          type="button"
          onClick={() => { setZoom(1); setZoomPan(0) }}
          aria-label="Reset zoom"
          className="pointer-events-auto fixed right-[max(0.75rem,env(safe-area-inset-right))] top-[calc(env(safe-area-inset-top)+4.5rem)] z-30 rounded-full border border-white/20 bg-black/80 px-3 py-2 text-[12px] font-semibold text-white shadow-lg backdrop-blur-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
        >
          {zoom.toFixed(1)}× · Ketuk 2× untuk reset
        </button>
      )}

      {failedPages.size > 3 && (
        <div className="reader-page-controls">
          <SourceFallback
            source={data.source ?? data.series?.source ?? 'sumber ini'}
            links={alternateSourceLinks(data)}
          />
          <div className="mx-auto mt-3 flex max-w-3xl flex-wrap items-center justify-center gap-2 px-4">
            {sourceSwap.availableSources.length > 1 && (
              <button
                type="button"
                onClick={() => { setMenuOpen(false); setSheetOpen(true) }}
                className="inline-flex min-h-11 items-center rounded-full border border-white/25 bg-white/5 px-4 py-2.5 text-[13px] font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
              >
                Ganti Sumber
              </button>
            )}
            <button
              type="button"
              onClick={() => setChapterPickerOpen(true)}
              className="inline-flex min-h-11 items-center rounded-full border border-white/25 bg-white/5 px-4 py-2.5 text-[13px] font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
            >
              Pilih Chapter
            </button>
            <Link
              to={seriesHref(seriesId) ?? '/'}
              className="inline-flex min-h-11 items-center rounded-full border border-white/25 bg-white/5 px-4 py-2.5 text-[13px] font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
            >
              Kembali ke seri
            </Link>
          </div>
        </div>
      )}

      {/* Kartu akhir chapter: DI LUAR flow (flow punya transform/filter →
          stacking context) supaya tidak tertimpa tap layer z-10. */}
      {nextKey && (
        <div className="reader-page-controls relative z-20 mx-auto w-full max-w-3xl px-4 pt-4">
          <Link
            to={lockedReaderHref(nextKey, urlLockedSource, inQueue)}
            replace
            onClick={(e) => {
              if (urlLockedSource || inQueue) {
                e.preventDefault()
                navigate(lockedReaderHref(nextKey, urlLockedSource, inQueue), { replace: true })
              }
            }}
            className="tactile-press flex min-h-14 w-full flex-col items-center justify-center rounded-2xl bg-brand-amber px-4 py-3 text-center text-[15px] font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            <span>Lanjut ke Chapter Berikutnya →</span>
            {chapter.next?.name ? (
              <span className="mt-0.5 max-w-full truncate text-[12px] font-semibold text-white/80">
                {chapter.next.name}
              </span>
            ) : null}
          </Link>
        </div>
      )}
      {!nextKey && (
        <section
          className="reader-page-controls relative z-20 mx-auto w-full max-w-3xl px-4 pt-5 text-center"
          aria-label="Akhir chapter"
        >
          <p className="text-[14px] font-bold text-white">Sudah di chapter terbaru</p>
          <p className="mt-1 text-[12px] text-white/70">{chapter.name}</p>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            <Link
              to={seriesHref(seriesId) ?? '/'}
              replace
              className="inline-flex min-h-11 items-center rounded-xl bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
            >
              Kembali ke detail komik
            </Link>
            <button
              type="button"
              onClick={() => setChapterPickerOpen(true)}
              className="inline-flex min-h-11 items-center rounded-xl border border-white/25 bg-white/5 px-5 py-2.5 text-[13px] font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
            >
              Pilih Chapter
            </button>
          </div>
        </section>
      )}

      {/* Antrean update: section khusus di bawah tombol chapter berikutnya,
          supaya dua jalur tidak saling menimpa. */}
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

      {/* Ruang bawah untuk footer satu baris (+ safe-area). */}
      <div className={footerSpacer} />

      <ReaderMenu
        open={menuOpen}
        settings={{ ...settings, marathon: false, readMode: settings.marathon ? 'marathon' : settings.readMode }}
        fullscreenActive={fsActive}
        onClose={() => dismissOverlay()}
        onChange={(patch) => {
          // Pilih 'marathon' dari 2x2 → masuk mode marathon chapter ini.
          // Toggle maraton lama juga tetap didukung.
          if ((patch.marathon === true || patch.readMode === 'marathon') && !settings.marathon) {
            setMenuOpen(false)
            enterMarathon()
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
        settings={{ ...settings, marathon: false, readMode: settings.marathon ? 'marathon' : settings.readMode }}
        onClose={() => dismissOverlay()}
        onChange={(patch) => {
          // Guard maraton dihapus: localStorage basi tidak boleh memblokir
          // masuk ke mode Maraton dari sheet.
          if (patch.marathon === true || patch.readMode === 'marathon') {
            setSheetOpen(false)
            enterMarathon()
            return
          }
          onChange(patch)
        }}
        onReset={onReset}
        setToast={setToast}
        fullscreenActive={fsActive}
        onToggleFullscreen={toggleFullscreen}
        sourceSwap={
          unifiedParts
            ? {
                selectedSource: sourceSwap.selectedSource,
                activeSource,
                currentChapterNumber,
                availableSources: sourceSwap.availableSources,
                unavailableSources: sourceSwap.unavailableSources,
                loading: sourceSwap.loading,
                onSelectSource: handleSelectSource,
              }
            : undefined
        }
        downloadActions={
          <ReaderDownloadActions
            dark={!settings.paperLight && settings.canvasTheme !== 'terang'}
            exportingPdf={exportingPdf}
            downloading={downloading}
            onExportPdf={parseUnifiedKey(chapterId) ? onExportPdf : undefined}
            pdfUnavailableReason={
              parseUnifiedKey(chapterId) ? undefined : 'Buka lewat halaman judul untuk PDF'
            }
            onOfflineDownload={onOfflineDownload}
            pdfResult={pdfResult}
            onPdfResultDismiss={() => setPdfResult(null)}
          />
        }
      />

      {/* Putar Otomatis — pill mengambang; jeda otomatis saat sheet/menu/
          chapter picker terbuka, berhenti sendiri di akhir chapter. */}
      <AutoScrollPill
        active={autoScrollActive}
        paused={menuOpen || sheetOpen || chapterPickerOpen || userPaused}
        speed={settings.speed}
        onTogglePause={() => setUserPaused((p) => !p)}
        onCycleSpeed={() =>
          onChange({ speed: (settings.speed >= 5 ? 1 : settings.speed + 1) as typeof settings.speed })
        }
        onStop={() => { setAutoScrollActive(false); setUserPaused(false) }}
        chromeVisible={chrome.visible && !chromeHidden}
      />
    </div>
  )
}