import { useEffect, useMemo, useRef, useState, useDeferredValue, type PointerEvent as ReactPointerEvent } from 'react'
import { SourceStatus } from '../components/SourceStatus'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { preconnectImageOrigin, slowLink, warmPanelUrl } from '../imgUrl'
import { decodeEntities, usableCoverUrl, unifiedApi } from '../api'
import { getUser } from '../account'
import type {
  MangaOut,
  ReleaseEstimates as ReleaseEstimatesData,
  SeriesSourceOption,
  UnifiedChapterOut,
} from '../types'
import { Empty, Spinner } from '../App'
import SourceBadge from '../components/SourceBadge'
import SimilarSeriesAccordion from '../components/SimilarSeriesAccordion'
import HeartButton from '../components/HeartButton'
import FavoritePrefsControl from '../components/FavoritePrefsControl'
import { isFavorite } from '../rakStore'
import { useProgress } from '../hooks/useProgress'
import { useDownloadRun, useOffline, retryRun } from '../hooks/useDownloadRun'
import { useSeriesResume } from '../hooks/useSeriesResume'
import { resumeCta } from '../seriesDetail'
import { sortByChapterNumber } from '../chapterOrder'
import { useReadMarks } from '../hooks/useReadMarks'
import {
  getSourceOverride,
  getSeriesLite,
  loadChapter,
  rememberSeriesLite,
  readerHref,
  setSourceOverride,
  SOURCE_OVERRIDE_EVENT,
  unifiedKey,
} from '../readerSource'
import { getReaderSettings } from '../readerSettings'
import {
  cancelRun,
  startRun,
  startRunCache,
  runProgress,
  progressPct,
  type DlRun,
} from '../downloadStore'
import {
  RangeSelectBar,
  useRangeSelection,
  outOfRangeCount,
  isOutsideTapGesture,
} from '../components/DownloadRangePicker'
import { showToast } from '../components/Toast'
import { doneNumbers } from '../downloadHistory'
import { friendlyError } from '../downloadBatch'
import { ensureDownloadReturn } from '../downloadReturn'
import {
  canGoBack,
  ChapterJumpSheet,
  filterChapterIndices,
  resolveBackTarget,
} from '../components/ChapterJumpSearch'
import DetailHero from '../components/detail/DetailHero'
import DetailCtaBar from '../components/detail/DetailCtaBar'
import ChapterListHeader from '../components/detail/ChapterListHeader'
import DownloadDock, { OfflineDownloadAlert } from '../components/detail/DownloadDock'
import ReleaseEstimates from '../components/detail/ReleaseEstimates'
import SourcePickerSheet from '../components/detail/SourcePickerSheet'

/**
 * Detail manga unified (route /manga/:handle, handle 'sumber:native_id').
 * UI sengaja mengikuti Series.tsx lama supaya user tidak merasa "pindah
 * aplikasi"; sumber hanya tampil sebagai badge halus. Header/CTA/list-header/
 * dock unduhan sekarang komponen bersama di components/detail/*.
 */
export default function SeriesUnified() {
  const { handle = '' } = useParams<{ handle: string }>()
  /**
   * Snapshot series dari cache lokal (diisi reader / kunjungan sebelumnya).
   * Dipakai untuk menggambar shell lokal seketika walau /unified/series
   * belum selesai — CTA "Lanjut baca" tidak boleh menunggu jaringan.
   */
  const cachedLite = getSeriesLite(handle)
  const [params, setParams] = useSearchParams()
  /**
   * null = Otomatis (union ceiling chapter tertinggi). Id sumber = proyeksi
   * manual; nilainya hidup di URL atau localStorage override per seri.
   */
  const [overrideTick, setOverrideTick] = useState(0)
  useEffect(() => {
    const onOverride = () => setOverrideTick((t) => t + 1)
    window.addEventListener(SOURCE_OVERRIDE_EVENT, onOverride)
    return () => window.removeEventListener(SOURCE_OVERRIDE_EVENT, onOverride)
  }, [])
  const hasUrlSource = params.has('source')
  const urlSource = normalizeSourceParam(params.get('source'))
  /** Pick-list progresif: Fase-1 minimal 1, Fase-2 bertambah. */
  const [availableSources, setAvailableSources] = useState<SeriesSourceOption[]>([])
  /** Daftar sumber hanya di-reset saat pindah series, bukan saat ganti sumber. */
  const loadedHandleRef = useRef<string | null>(null)
  /** Fade daftar chapter saat sumber berubah (opacity saja, 140ms). */
  const [chapterOpacity, setChapterOpacity] = useState(1)
  const [data, setData] = useState<{
    manga: MangaOut
    chapters: UnifiedChapterOut[]
    representative_source: string | null
    /** Estimasi rilis per sumber (field aditif server) — absen → null, kartu disembunyikan. */
    release_estimates: ReleaseEstimatesData | null
  } | null>(
    null,
  )
  /**
   * Sumber yang gagal dilaporkan server untuk halaman ini. Server sudah lama
   * mengirimnya; sebelumnya dibuang sehingga user tidak tahu daftar chapter
   * yang ia lihat lebih tipis dari seharusnya.
   */
  const [failedSources, setFailedSources] = useState<string[]>([])
  /** Sumber yang masih di-merge server saat respons parsial dikirim. */
  const [pendingSources, setPendingSources] = useState<string[]>([])
  /** Naikkan untuk memicu muat ulang (tombol "Coba lagi" di SourceStatus). */
  const [reloadKey, setReloadKey] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const selectedSource = useMemo(
    () => (hasUrlSource ? urlSource : getSourceOverride(handle, data?.manga.title_key)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hasUrlSource, urlSource, handle, data?.manga.title_key, overrideTick],
  )
  const [showAll, setShowAll] = useState(false)
  // Render progresif untuk ekspansi penuh (3.800+ chapter): mulai dari
  // chunk kecil, lalu tambah per idle frame sampai semua baris tampil.
  // Mencegah long-task sinkron saat "Tampilkan semua" diklik.
  // (Efek penambah chunk hidup di bawah, setelah displayChapters terdefinisi.)
  const [renderLimit, setRenderLimit] = useState(EXPAND_FIRST_CHUNK)
  const prevShowAllRef = useRef(false)
  const prevQueryRef = useRef('')
  const [chapterQuery, setChapterQuery] = useState('')
  // Dewarkan query untuk FILTER baris: React tetap menerima input cepat tanpa
  // memblok render, sehingga mengetik "1" pada seri 3.800+ chapter tidak
  // pernah meny mounting 1.500+ baris secara sinkron.
  const deferredChapterQuery = useDeferredValue(chapterQuery)
  const [chapterOrder, setChapterOrder] = useState<'terbaru' | 'terlama'>('terbaru')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [jumpOpen, setJumpOpen] = useState(false)
  const [synopsisOpen, setSynopsisOpen] = useState(false)
  const { recent } = useProgress()
  // --- unduh PDF mode range (2-tap rentang) --------------------------------
  const [pickMode, setPickMode] = useState(false)
  const [dlSummary, setDlSummary] = useState<DlSummary | null>(null)
  const [activeRunHandle, setActiveRunHandle] = useState<string | null>(null)
  /** Catatan unduhan yang tidak bisa jalan (mis. offline) — tampil di atas daftar chapter. */
  const [dlNote, setDlNote] = useState<string | null>(null)
  const offline = useOffline()
  /**
   * Run unduhan milik halaman ini (dari store module-level — hidup lintas
   * halaman). `dlBusy` masih dipakai UI (mode seleksi, tombol Batal) walau
   * state jobs tidak lagi tinggal di komponen.
   */
  // Wiring unduhan batch (dari store module-level, hidup lintas halaman) —
  // hook bersama. `dlRun`/`dlBusy` dipakai UI (mode seleksi, kartu progres,
  // tombol Batal); saat batch yang disaksikan instance ini selesai, hasilnya
  // diumumkan sekali lewat `onFinish`.
  const extraRunHandles = useMemo(
    () => (activeRunHandle && activeRunHandle !== handle ? [activeRunHandle] : undefined),
    [activeRunHandle, handle],
  )
  const { run: dlRun, busy: dlBusy, slow: dlSlow, stale: dlStale } = useDownloadRun(
    handle,
    (finishedRun) => {
      const summary = announceFinish(finishedRun, { current: true })
      if (summary) {
        setDlSummary(summary)
        showToast(dlSummaryHeadline(summary))
      }
    },
    extraRunHandles,
  )
  const navigate = useNavigate()
  const location = useLocation()
  /** Ganti sumber tanpa history stack: tiap pilihan = satu state URL bersih + simpan override seri. */
  const handleSelectSource = (source: string | null) => {
    const cleaned = normalizeSourceParam(source)
    // Kunci manual harus dikenal oleh SETIAP handle seri ini: chapter/CTA bisa
    // memakai handle sumber lain, dan Reader/Marathon membaca override dari
    // handle rute mereka (lihat getSourceOverride di readerSource.ts).
    const allHandles = [handle, ...availableSources.map((s) => s.handle)]
    setSourceOverride(cleaned, allHandles, data?.manga.title_key)
    const next = new URLSearchParams(params)
    if (cleaned === null) next.delete('source')
    else next.set('source', cleaned)
    setParams(next, { replace: true })
  }
  /** Kembali ke asal (state.from / history), bukan selalu Beranda. */
  const goBack = () => {
    const target = resolveBackTarget(
      (location.state as { from?: unknown } | null)?.from,
      canGoBack(window.history.state),
    )
    if (target.back) navigate(-1)
    else navigate(target.to)
  }
  const downloadTriggerRef = useRef<HTMLButtonElement>(null)
  const downloadDockRef = useRef<HTMLDivElement>(null)
  const [unduhOffscreen, setUnduhOffscreen] = useState(false)
  const [dockOffscreen, setDockOffscreen] = useState(false)
  const wasPickingRef = useRef(false)
  const selectionKey = `komik:download-selection:${handle}`
  const returnKey = `komik:download-return:${handle}`

  // Listener modul aktif meski halaman series unmount saat /akun tampil.
  ensureDownloadReturn()

  useEffect(() => {
    if (wasPickingRef.current && !pickMode) {
      downloadTriggerRef.current?.focus({ preventScroll: true })
    }
    wasPickingRef.current = pickMode
  }, [pickMode])

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return
    const el = downloadTriggerRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (entry) setUnduhOffscreen(!entry.isIntersecting)
      },
      { threshold: 0 },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [data, handle])

  useEffect(() => {
    if (!dlBusy) {
      setDockOffscreen(false)
      return
    }
    if (typeof IntersectionObserver === 'undefined') return
    const el = downloadDockRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (entry) setDockOffscreen(!entry.isIntersecting)
      },
      { threshold: 0 },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [dlBusy])

  useEffect(() => {
    setChapterQuery('')
    setChapterOrder('terbaru')
    setUnreadOnly(false)
    setSynopsisOpen(false)
  }, [handle])

  const [, setFavVersion] = useState(0)
  useEffect(() => {
    const onFav = () => setFavVersion((v) => v + 1)
    window.addEventListener('rak-change', onFav)
    return () => window.removeEventListener('rak-change', onFav)
  }, [])

  // Fade halus saat sumber berubah: 0 → 1 dalam 140ms, opacity saja.
  useEffect(() => {
    setChapterOpacity(0)
    const id = window.setTimeout(() => setChapterOpacity(1), 0)
    return () => window.clearTimeout(id)
  }, [selectedSource])

  // Sticky B+C — server coba sumber terakhir-dibaca untuk judul ini dulu
  // (kalau ada di riwayat), baru fallback primary. Ref supaya effect tidak
  // re-fetch setiap kali riwayat bertambah.
  const lastSourceRef = useRef<string | undefined>(undefined)
  lastSourceRef.current = recent.find((r) => String(r.seriesId) === handle)?.source ?? undefined

  useEffect(() => {
    if (!handle) return
    const PHASE2_DELAY_MS = 3500
    const MAX_PHASE2_ATTEMPTS = 2
    let cancelled = false
    const timers: ReturnType<typeof setTimeout>[] = []
    const ctrls: AbortController[] = []

    const run = (attempt: number, waiting: string[] = []) => {
      const ctrl = new AbortController()
      ctrls.push(ctrl)
      // API membatasi waktu per percobaan. Timer kedua di sini memotong retry.
      unifiedApi
        .series(handle, {
          signal: ctrl.signal,
          lastSource: lastSourceRef.current,
          source: selectedSource,
        })
        .then((r) => {
          if (cancelled) return
          const cover = usableCoverUrl(r.manga.cover_url)
          setData({
            manga: { ...r.manga, cover_url: cover },
            chapters: r.chapters ?? [],
            representative_source: r.representative_source ?? null,
            release_estimates: r.release_estimates ?? null,
          })
          const nextPending = r.pending ?? []
          const exhausted = attempt >= MAX_PHASE2_ATTEMPTS && nextPending.length > 0
          setFailedSources(exhausted ? [...new Set([...(r.failed_sources ?? []), ...nextPending])] : r.failed_sources ?? [])
          setPendingSources(exhausted ? [] : nextPending)
          // Pick-list: Fase-1 → Fase-2 hanya menambah entri. Reset daftar
          // sekali saat pindah series; ganti sumber tidak mengosongkan picker.
          if (loadedHandleRef.current !== handle) {
            loadedHandleRef.current = handle
            setAvailableSources([])
          }
          // Server lama tanpa `available_sources` tetap dapat 1 entri fallback
          // dari sumber pelayan (`r.source`) + chapter yang dikirim.
          setAvailableSources((prev) =>
            mergeAvailableSources(prev, r.available_sources, r.source, r.chapters ?? []),
          )
          if (nextPending.length > 0 && !exhausted) {
            timers.push(
              setTimeout(() => {
                if (!cancelled) run(attempt + 1, nextPending)
              }, PHASE2_DELAY_MS),
            )
          }
        })
        .catch((e: Error) => {
          if (cancelled || e.name === 'AbortError') return
          if (attempt === 0) {
            setError(e.name === 'TimeoutError' ? 'Server tidak merespons — coba lagi.' : friendlyError(e))
          } else {
            setFailedSources((prev) => [...new Set([...prev, ...waiting])])
            setPendingSources([])
          }
        })
    }

    setData(null)
    setError(null)
    setFailedSources([])
    setPendingSources([])
    setShowAll(false)
    setPickMode(false)
    run(0)

    return () => {
      cancelled = true
      timers.forEach(clearTimeout)
      ctrls.forEach((c) => c.abort())
    }
  }, [handle, reloadKey, selectedSource])

  // Mark "sudah dibaca" per akun: chapter yang pernah dibuka user jadi abu.
  // Kunci = title_key series + nomor chapter (lihat readMarks.ts).
  const titleKey = data?.manga.title_key ?? null
  const { isRead, count: readTotal } = useReadMarks(titleKey)
  const effectiveUnreadOnly = unreadOnly && readTotal > 0

  // Satu aturan urutan kanonik (terbaru → terlama) untuk CTA atas & metadata.
  const chapters = useMemo(
    () => sortByChapterNumber(data?.chapters ?? [], (c) => c.number, 'terbaru'),
    [data],
  )
  // Daftar yang benar-benar dirender (ikut toggle urutan & filter belum dibaca).
  const displayChapters = useMemo(() => {
    const ordered =
      chapterOrder === 'terbaru'
        ? chapters
        : sortByChapterNumber(data?.chapters ?? [], (c) => c.number, 'lama')
    return effectiveUnreadOnly ? ordered.filter((c) => !isRead(c.number)) : ordered
  }, [chapters, data, chapterOrder, effectiveUnreadOnly, isRead])

  const range = useRangeSelection(displayChapters.length)
  const resetRange = range.reset
  const selectRange = range.select

  // Reset chunk render saat "Tampilkan semua" baru saja aktif (transisi
  // false→true) — mulai dari chunk kecil, bukan langsung seluruh daftar.
  useEffect(() => {
    if (showAll && !prevShowAllRef.current) setRenderLimit(EXPAND_FIRST_CHUNK)
    prevShowAllRef.current = showAll
  }, [showAll])

  // Query pencarian juga mulai dari chunk kecil. Tanpa ini, mengetik "1"
  // pada seri 3.800+ chapter langsung me-mount 1.500+ baris dengan sinkron.
  useEffect(() => {
    const q = chapterQuery.trim()
    if (q && prevQueryRef.current !== q) setRenderLimit(EXPAND_FIRST_CHUNK)
    prevQueryRef.current = q
  }, [chapterQuery])

  // Penambah chunk: ekspansi penuh ATAU pencarian aktif, tambah
  // `EXPAND_CHUNK_STEP` baris per idle frame sampai habis. `total` untuk
  // query = jumlah hasil filter (bukan seluruh displayChapters).
  useEffect(() => {
    const searching = Boolean(chapterQuery.trim())
    if (!showAll && !searching) return
    // Jumlah hasil filter bisa dihitung langsung dari displayChapters tanpa
    // menunggu `chapterRows` (yang didefinisikan setelah early-return shell).
    const total = searching
      ? filterChapterIndices(displayChapters, chapterQuery.trim()).length
      : displayChapters.length
    if (total <= renderLimit) return
    let cancelled = false
    const step = () => {
      if (cancelled) return
      setRenderLimit((n) => Math.min(n + EXPAND_CHUNK_STEP, total))
    }
    const ric =
      typeof window.requestIdleCallback === 'function'
        ? window.requestIdleCallback(step, { timeout: 120 })
        : null
    const id = ric === null ? window.setTimeout(step, 16) : null
    return () => {
      cancelled = true
      if (ric !== null && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(ric)
      else if (id !== null) window.clearTimeout(id)
    }
  }, [showAll, chapterQuery, renderLimit, displayChapters.length, deferredChapterQuery])

  // Simpan nomor chapter, bukan indeks: chapter baru dapat muncul selama login.
  useEffect(() => {
    if (!data) return
    try {
      const stored = sessionStorage.getItem(selectionKey)
      if (!stored) return
      sessionStorage.removeItem(selectionKey)
      const saved: unknown = JSON.parse(stored)
      if (!saved || typeof saved !== 'object' ||
          !('start' in saved) || !(saved.start === null || typeof saved.start === 'string') ||
          !('end' in saved) || !(saved.end === null || typeof saved.end === 'string') ||
          !('showAll' in saved) || typeof saved.showAll !== 'boolean' ||
          (saved.start === null && saved.end !== null)) {
        throw new Error('Seleksi tidak valid')
      }
      const start = displayChapters.findIndex((c) => c.number === saved.start)
      const end = displayChapters.findIndex((c) => c.number === saved.end)
      resetRange()
      setPickMode(true)
      setShowAll(saved.showAll || start >= 40 || end >= 40)
      if ((saved.start !== null && start < 0) || (saved.end !== null && end < 0)) {
        setDlNote('Daftar chapter berubah — pilih ulang rentang unduhan.')
        return
      }
      if (start >= 0) selectRange(start)
      if (end >= 0) selectRange(end)
    } catch {
      setDlNote('Seleksi sebelumnya tidak bisa dipulihkan — pilih ulang chapter.')
    }
  }, [data, displayChapters, selectionKey, resetRange, selectRange])

  const oldest = chapters.length > 0 ? chapters[chapters.length - 1] : null
  // Chapter terbaru = elemen pertama sesudah urutan "terbaru" (dipakai CTA
  // "Lanjut ke terbaru" untuk fresh user, bukan asumsi Chapter 01).
  const newest = chapters.length > 0 ? chapters[0] : null
  // Resume baca + sesi maraton untuk series ini — hook bersama. Progres
  // mengikuti identitas series dengan kunci chapter persis; bila sumber halaman
  // berbeda dari sumber progres, label menjelaskannya tanpa jatuh ke chapter
  // lokal paling awal.
  const {
    resume,
    target,
    resumeKey,
    marathonPos,
    resumeHref,
    marathonHref: marathonLink,
    label,
    sourceNotice,
  } = useSeriesResume(
    handle,
    undefined,
    data?.representative_source ?? handle.split(':')[0] ?? null,
    data?.manga?.title_key ?? null,
  )
  const lanjut =
    resume && resumeHref
      ? resumeCta(
          {
            ...resume,
            chapterId: target?.chapterId ?? resume.chapterId,
            chapterName: target?.chapterId === resume.chapterId ? resume.chapterName : undefined,
          },
          target?.page,
        )
      : null

  /**
   * CTA chapter prewarm — klik "Baca Chapter …" baru memulai fetch setelah
   * pindah halaman. Begitu data seri tiba (dan koneksi tidak lambat), jadwalkan
   * idle prefetch metadata + halaman pertama chapter target CTA supaya cache
   * HTTP/SW sudah hangat saat user menekan tombol. `AbortController` dibatalkan
   * saat unmount / ganti target.
   */
  const primaryPrefetchRef = useRef<{
    key: string
    ctrl: AbortController
  } | null>(null)
  const primaryHrefTarget = useMemo(() => {
    const href = resumeHref ?? (oldest ? `/baca/${chapterHandle(oldest, handle)}/${oldest.number}` : null)
    if (!href) return null
    // Kunci CTA prewarm WAJIB bentuk unified `handle:nomor`, bukan path href
    // mentah: cache chapter memakai kunci itu. `resumeKey` tersedia lebih
    // awal dari `data`, jadi prewarm CTA tidak menunggu daftar chapter.
    const match = /^\/(?:baca|maraton)\/([^/]+)\/([^/?#]+)/.exec(href)
    if (match) {
      const h = decodeURIComponent(match[1])
      const num = decodeURIComponent(match[2])
      return { chapterKey: unifiedKey(h, num), h, num }
    }
    // Fallback bila href bukan pola standar (handle mengandung '/' encoded).
    const key = resumeKey ? String(resumeKey) : null
    return key ? { chapterKey: key, h: handle, num: key.split(':').pop() || '' } : null
  }, [resumeHref, resumeKey, oldest, handle])

  useEffect(() => {
    primaryPrefetchRef.current?.ctrl.abort()
    primaryPrefetchRef.current = null
    const target = primaryHrefTarget
    if (!target || !data || slowLink()) return

    const ctrl = new AbortController()
    primaryPrefetchRef.current = { key: target.chapterKey, ctrl }

    const warm = () => {
      if (ctrl.signal.aborted) return
      // Memakai loadChapter (bukan unifiedApi.chapter langsung) supaya hasil
      // prewarm masuk cache chapter in-memory milik W2 dan dipakai ulang saat
      // user menekan CTA. Manual lock ikut dikirim; Auto sengaja tanpa source.
      loadChapter(target.chapterKey, ctrl.signal, { source: selectedSource })
        .then((chapter) => {
          if (ctrl.signal.aborted) return
          const imgs = chapter?.images ?? []
          if (imgs.length === 0) return
          // Panels 0..2 (slice 0,3) + preconnect origin panel pertama: byte
          // pertama sudah di cache SW/HTTP DAN handshake TLS sudah hangat.
          for (const u of imgs.slice(0, 3)) {
            const im = new Image()
            im.src = warmPanelUrl(u, window.innerWidth)
            im.referrerPolicy = 'no-referrer'
            im.decoding = 'async'
            void im.decode?.().catch(() => {})
          }
          preconnectImageOrigin(imgs[0])
        })
        .catch(() => {
          /* prewarm gagal — user tetap bisa buka manual */
        })
    }

    const ric = (
      window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
        cancelIdleCallback?: (id: number) => void
      }
    ).requestIdleCallback
    let idleId: number | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    if (ric) {
      idleId = ric(warm, { timeout: 1500 })
    } else {
      timer = setTimeout(warm, 150)
    }
    return () => {
      ctrl.abort()
      if (idleId !== undefined) {
        ;(window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(idleId)
      }
      if (timer !== undefined) clearTimeout(timer)
      if (primaryPrefetchRef.current?.ctrl === ctrl) primaryPrefetchRef.current = null
    }
  }, [primaryHrefTarget, data, selectedSource])

  useEffect(() => () => primaryPrefetchRef.current?.ctrl.abort(), [])

  /**
   * Intent prewarm per baris chapter: hover mouse 80ms ATAU sentuh 80ms
   * dengan jari diam (bukan lagi fetch sinkron pada touchstart). Geser
   * >10px / pointercancel / scroll membatalkan — mencegah request boros
   * saat pengguna hanya menggulir daftar. Dilewati di koneksi lambat/hemat.
   */
  const rowPrewarmRef = useRef<{
    key: string
    ctrl: AbortController
    timer: ReturnType<typeof setTimeout> | null
    /** Posisi awal pointer untuk deteksi slop geser. */
    x: number
    y: number
  } | null>(null)
  const cancelRowPrewarm = () => {
    const p = rowPrewarmRef.current
    if (!p) return
    rowPrewarmRef.current = null
    if (p.timer) clearTimeout(p.timer)
    p.ctrl.abort()
  }
  const beginRowPrewarm = (
    c: UnifiedChapterOut,
    origin?: { x: number; y: number },
  ) => {
    if (slowLink() || getReaderSettings().prefetchMode === 'hemat') return
    const key = unifiedKey(chapterHandle(c, handle), c.number)
    const prev = rowPrewarmRef.current
    if (prev && prev.key === key && !prev.ctrl.signal.aborted) return
    cancelRowPrewarm()
    const ctrl = new AbortController()
    const entry: {
      key: string
      ctrl: AbortController
      timer: ReturnType<typeof setTimeout> | null
      x: number
      y: number
    } = {
      key,
      ctrl,
      timer: null,
      x: origin?.x ?? 0,
      y: origin?.y ?? 0,
    }
    rowPrewarmRef.current = entry
    // Selalu delay 80ms — tidak ada fetch sinkron pada finger-down.
    entry.timer = setTimeout(() => {
      entry.timer = null
      if (ctrl.signal.aborted) return
      loadChapter(key, ctrl.signal, { source: selectedSource })
        .then((chapter) => {
          if (ctrl.signal.aborted) return
          const first = chapter?.images?.[0]
          if (!first) return
          const im = new Image()
          im.src = warmPanelUrl(first, window.innerWidth)
          im.referrerPolicy = 'no-referrer'
          im.decoding = 'async'
          void im.decode?.().catch(() => {})
        })
        .catch(() => {
          /* prewarm baris gagal — klik manual tetap jalan */
        })
    }, 80)
  }
  /** Geser lebih dari 10px dari titik awal → batalkan niat prewarm. */
  const onRowPointerMove = (e: ReactPointerEvent<HTMLLIElement>) => {
    const p = rowPrewarmRef.current
    if (!p || p.timer === null) return
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) cancelRowPrewarm()
  }
  // Gulir daftar juga membatalkan: jari diam di atas baris yang ikut bergerak
  // bukan niat baca.
  useEffect(() => {
    window.addEventListener('scroll', cancelRowPrewarm, { passive: true })
    return () => window.removeEventListener('scroll', cancelRowPrewarm)
  }, [])
  useEffect(
    () => () => {
      const p = rowPrewarmRef.current
      if (!p) return
      rowPrewarmRef.current = null
      if (p.timer) clearTimeout(p.timer)
      p.ctrl.abort()
    },
    [],
  )

  // Range mengikuti URUTAN TAMPIL. Pencarian nomor menyaring daftar yang SAMA
  // sambil mempertahankan index asli → index baris aman dipakai walau daftar
  // dipotong 40 atau sebagian chapter disembunyikan query.
  /**
   * URL baca/MARATON/unduh memakai `c.handle` dari server (sudah 'sumber:
   * native_id' milik sumber terpilih saat proyeksi aktif). `handle` halaman
   * dipakai hanya sebagai fallback untuk chapter lama yang belum membawa
   * handle — persis seperti perilaku existing mode Otomatis.
   */
  const selectedRefs = useMemo(
    () =>
      range.indices
        .map((i) => displayChapters[i])
        .filter((c): c is UnifiedChapterOut => c !== undefined)
        .map((c) => ({ handle: chapterHandle(c, handle), number: c.number })),
    [range.indices, handle, displayChapters],
  )
  // Chapter terpilih yang sudah tidak ada di daftar (daftar menyusut /
  // indeks basi) — diperingatkan, bukan diam-diam dibuang.
  const outOfRange = outOfRangeCount(range.indices, displayChapters.length)
  // Chapter terpilih yang sudah tersimpan sebelumnya (ledger tahan tab
  // ditutup) — diberi tahu supaya user tidak mengunduh ulang tanpa sadar.
  const alreadyDone = useMemo(() => {
    if (!pickMode) return 0
    const done = new Set(doneNumbers(handle))
    return selectedRefs.filter((r) => done.has(r.number)).length
  }, [pickMode, handle, selectedRefs])

  /** Tap (bukan scroll/drag) di luar daftar chapter & kontrol unduh → tutup mode seleksi. */
  useEffect(() => {
    // Saat mengunduh, mode dibiarkan terbuka supaya progres per chapter terlihat.
    if (!pickMode || dlBusy) return
    const INSIDE_SEL =
      '[data-range-toggle], [data-range-dock], section[data-series-list], [data-source-picker], [data-source-picker-panel], [data-source-picker-backdrop]'
    let down: { x: number; y: number; pointerId: number; outside: boolean } | null = null
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null
      down = {
        x: e.clientX,
        y: e.clientY,
        pointerId: e.pointerId,
        outside: !t?.closest(INSIDE_SEL),
      }
    }
    const onUp = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null
      const up = {
        x: e.clientX,
        y: e.clientY,
        pointerId: e.pointerId,
        outside: !t?.closest(INSIDE_SEL),
      }
      const dismiss = isOutsideTapGesture(down, up)
      down = null
      if (!dismiss) return
      setPickMode(false)
      resetRange()
    }
    const onCancel = () => {
      down = null
    }
    document.addEventListener('pointerdown', onDown as EventListener)
    document.addEventListener('pointerup', onUp as EventListener)
    document.addEventListener('pointercancel', onCancel as EventListener)
    return () => {
      document.removeEventListener('pointerdown', onDown as EventListener)
      document.removeEventListener('pointerup', onUp as EventListener)
      document.removeEventListener('pointercancel', onCancel as EventListener)
    }
  }, [pickMode, dlBusy, resetRange])

  /** Escape keluar dari mode pilih. */
  useEffect(() => {
    if (!pickMode) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setPickMode(false); resetRange() }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [pickMode, resetRange])

  const signInForDownload = () => {
    try {
      sessionStorage.setItem(selectionKey, JSON.stringify({
        start: range.state.start === null ? null : displayChapters[range.state.start]?.number ?? null,
        end: range.state.end === null ? null : displayChapters[range.state.end]?.number ?? null,
        showAll,
      }))
      sessionStorage.setItem(returnKey, location.pathname + location.search + location.hash)
    } catch {
      setDlNote('Seleksi belum bisa disimpan. Izinkan penyimpanan browser sebelum masuk agar seleksi tidak hilang.')
      return
    }
    navigate('/akun', { state: { from: location.pathname + location.search + location.hash } })
  }

  const runDownload = (cache: boolean) => {
    downloadTriggerRef.current?.focus({ preventScroll: true })
    if (dlBusy || selectedRefs.length === 0) return
    // Tidak ada koneksi → jangan kirim request yang pasti gagal; beri tahu
    // user lewat catatan inline (bukan alert).
    if (offline) {
      setDlNote('Tidak ada koneksi internet — tidak bisa mengunduh.')
      return
    }
    setDlNote(null)
    // Unduhan wajib akun (server menolak 401 tanpa X-Komik-User). Kalau
    // belum login, arahkan ke halaman akun — jangan kirim request yang
    // pasti 401.
    if (getUser() === null) {
      signInForDownload()
      return
    }
    // LANGSUNG keluar dari mode pilih: baris chapter kembali jadi Link ke
    // reader dan tombol Unduh tak lagi tertekan. Unduhan jalan di store
    // (lintas halaman) — hanya tombol Batal yang membatalkan, jadi user
    // bebas navigasi.
    setPickMode(false)
    setDlSummary(null)
    range.reset()
    const numbers = selectedRefs.map((r) => r.number)
    // Jalankan unduhan dengan handle sumber terpilih (c.handle dari server),
    // bukan handle halaman — supaya chapter proyeksi diunduh dari sumber yang
    // sedang dilihat user.
    const runHandle = selectedRefs[0]?.handle || handle
    setActiveRunHandle(runHandle)
    if (cache) startRunCache(runHandle, data?.manga.title ?? '', numbers)
    else startRun(runHandle, data?.manga.title ?? '', numbers)
  }
  const downloadSelectedOffline = () => runDownload(true)
  const downloadSelectedPdf = () => runDownload(false)

  // Catatan: TIDAK ada abort saat unmount — store yang memegang run
  // (lihat downloadStore), navigasi ke chapter lain / halaman lain bukan
  // pembatalan. Yang membatalkan hanya tombol "Batal" (cancelRun).

  // ... cache untuk halaman baca (toolbar/rak) — di-effect supaya tidak
  // double-invoke saat StrictMode (side-effect tidak boleh di badan render).
  const manga = data?.manga
  useEffect(() => {
    if (!manga) return
    rememberSeriesLite(handle, {
      title: manga.title,
      title_key: manga.title_key,
      cover_url: manga.cover_url ?? null,
    })
  }, [manga, handle])

  const showLocalShell = !data && (Boolean(resumeHref) || cachedLite !== null)
  const awaitingChapters = chapters.length === 0 && (pendingSources.length > 0 || failedSources.length > 0)
  const retryButton = (
      <button
        type="button"
        onClick={() => setReloadKey((k) => k + 1)}
        className="mt-4 min-h-11 rounded-xl bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-amber-soft"
      >
        Muat ulang
      </button>
  )
  if (error && !showLocalShell) return (
    <div className="mx-auto max-w-3xl px-4 py-16 text-center">
      <Empty title="Gagal memuat manga" body={error} icon="📡" />
      {retryButton}
    </div>
  )
  // Shell lokal: jangan sembunyikan seluruh halaman saat data server belum
  // tiba bila ada snapshot cache ATAU target resume. CTA langsung tampil;
  // kolom server-only (skor/status/sinopsis/chapter) memakai placeholder
  // netral sampai `data` tiba.
  if (!data && !resumeHref && !cachedLite) return <Spinner label="Memuat manga…" />

  // `m` = data server bila sudah ada, kalau tidak snapshot lokal. Field yang
  // hanya ada di server dibiarkan null/kosong — jangan mengarang nilai.
  const m: MangaOut = data?.manga ?? {
    title: cachedLite?.title || handle,
    title_key: cachedLite?.title_key ?? '',
    cover_url: cachedLite?.cover_url ?? null,
    native_id: handle.split(':').pop() || handle,
    handle,
    author: null,
    status: null,
    manga_type: null,
    rating: null,
    last_chapter: null,
    synopsis: null,
    updated_at: null,
    source: handle.split(':')[0] || '',
    url: null,
  }
  // MangaOut belum punya field genre di kontrak API unified. Tampilkan chip
  // HANYA kalau server suatu hari mengirimnya — jangan mengarang genre.
  const unifiedGenres = (m as MangaOut & { genre?: { id?: string; name: string }[] }).genre
  // Satu daftar chapter saja; query menyaringnya tanpa mengubah index asli
  // (dipakai range.isAnchor/inRange/select dan resume lintas sumber).
  // Query di-defer supaya mengetik pada seri ribuan chapter tidak pernah
  // melakukan mount sinkron 1.500+ baris dalam satu frame.
  const chapterRows = filterChapterIndices(displayChapters, deferredChapterQuery.trim() ? deferredChapterQuery : '')
  const expanded = showAll && !deferredChapterQuery.trim()
  const baseRows = expanded || deferredChapterQuery.trim()
    ? chapterRows.slice(0, renderLimit)
    : chapterRows.slice(0, 40)
  // Caption hitungan hasil pencarian (ditampilkan di status cue di bawah).
  const searchMatchCount = deferredChapterQuery.trim() ? chapterRows.length : null
  // Saat ekspansi penuh ATAU pencarian aktif, hanya render chunk `renderLimit`
  // — seluruh daftar tetap utuh untuk seleksi unduh.
  const visibleRows = expanded || searchMatchCount !== null ? baseRows.slice(0, renderLimit) : baseRows
  // Diproses = semua hasil terminal (tersimpan + gagal), bukan hanya sukses.
  const dlProg = dlRun ? runProgress(dlRun) : null
  const dlDone = dlProg?.selesai ?? 0
  const dlFail = dlProg?.fail ?? 0
  // Hitungan per-status untuk legenda kartu progres.
  const dlWait = dlRun ? dlRun.jobs.filter((j) => j.state === 'wait').length : 0
  const dlRunCount = dlRun ? dlRun.jobs.filter((j) => j.state === 'run').length : 0
  // Pesan kegagalan pertama — dirender supaya user tahu KENAPA gagal, bukan
  // cuma angka. (`job.error` sebelumnya tidak pernah tampil di UI.)
  const dlError = dlRun?.jobs.find((j) => j.state === 'fail' && j.error)?.error ?? null

  const chapterLabel = (c: UnifiedChapterOut) => c.title || `Chapter ${c.number}`

  return (
    <div className="mx-auto max-w-3xl lg:max-w-5xl">
      {/* Hero sampul — komponen bersama kedua halaman detail. Pill pasif
          "Terbaru dari …" diganti pemilih sumber di halaman unified. */}
      <DetailHero
        onBack={goBack}
        title={m.title}
        cover={m.cover_url}
        thumbnail={m.cover_url}
        source={selectedSource ?? m.source}
        sourceNote={showLocalShell ? null : (data?.representative_source ? `Terbaru dari ${data.representative_source}` : null)}
        sourcePicker={
          <SourcePickerSheet
            selectedSource={selectedSource}
            representativeSource={data?.representative_source ?? m.source}
            availableSources={showLocalShell ? [] : availableSources}
            pendingSources={showLocalShell ? [] : pendingSources}
            failedSources={showLocalShell ? [] : failedSources}
            onSelect={handleSelectSource}
          />
        }
        updatedAt={showLocalShell ? null : m.updated_at}
        meta={[
          { label: 'Penulis', value: m.author },
          { label: 'Status', value: m.status },
          { label: 'Tipe', value: m.manga_type },
          { label: 'Skor', value: hasScore(m.rating) ? `★ ${m.rating}` : null },
        ]}
        genres={unifiedGenres ?? null}
      />

      {/* Perkiraan chapter berikutnya — kartu statis di bawah hero. Field
          aditif server: absent/null → komponen return null (tanpa kartu);
          series tamat/hiatus/drop juga tanpa kartu (status diteruskan). */}
      {showLocalShell ? null : (
        <ReleaseEstimates estimates={data?.release_estimates ?? null} status={m.status} pending={pendingSources} className="mx-4 mb-3" />
      )}

      {/* Sinopsis — server-only: disembunyikan saat shell lokal, tidak
          dikarang dari cache. */}
      {!showLocalShell && m.synopsis?.trim() && (
        <section className="px-4 pb-3 pt-1">
          <p
            className={`text-[12.5px] leading-relaxed text-ink-300 ${
              synopsisOpen ? 'whitespace-pre-line' : 'line-clamp-3'
            }`}
          >
            {decodeEntities(m.synopsis.trim())}
          </p>
          <button
            type="button"
            aria-expanded={synopsisOpen}
            onClick={() => setSynopsisOpen((open) => !open)}
            className="-my-2 mt-0.5 inline-flex min-h-11 items-center text-[12px] font-semibold text-brand-amber focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            {synopsisOpen ? 'Ringkas' : 'Selengkapnya'}
          </button>
        </section>
      )}

      {/* Tombol baca utama (sticky hanya 1 baris agar daftar chapter langsung terlihat di HP)
          + aksi sekunder non-sticky — komponen bersama kedua halaman detail.
          CTA resume tampil SEKETIKA begitu resumeHref ada — TIDAK menunggu
          `data` atau `oldest` (chapter 1). `oldest` hanya dipakai fallback
          "Baca Chapter 1" untuk pembaca baru. */}
      {(oldest || resumeHref) && (
        <DetailCtaBar
          primaryHref={withManualSource(
            resumeHref ?? (oldest ? `/baca/${chapterHandle(oldest, handle)}/${oldest.number}` : ''),
            selectedSource,
          )}
          primaryLabel={
            lanjut
              ? lanjut.label
              : resumeKey
                ? `Lanjut · ${label}${sourceNotice ? ` ${sourceNotice}` : ''}`
                : oldest
                  ? `Baca ${chapterLabel(oldest)}`
                  : label || 'Baca Chapter 1'
          }
          primarySub={lanjut?.sub ?? null}
          sourceNotice={lanjut ? sourceNotice : null}
          secondaryHref={
            !lanjut && !resumeKey && newest
              ? /* chapterHandle(newest, handle) menggantikan bentuk lama
                   `/baca/${handle}/${newest.number}` — proyeksi sumber
                   menang, handle halaman hanya fallback (lihat chapterHandle). */
                withManualSource(`/baca/${chapterHandle(newest, handle)}/${newest.number}`, selectedSource)
              : marathonLink
                ? withManualSource(marathonLink, selectedSource)
                : withManualSource(marathonLink ?? `/maraton/${handle}/${oldest?.number ?? '1'}`, selectedSource)
          }
          secondaryLabel={
            !lanjut && !resumeKey && newest && oldest && newest.number !== oldest.number
              ? `Terbaru · ${chapterLabel(newest)}`
              : 'Maraton'
          }
          secondaryTitle={
            !lanjut && !resumeKey && newest
              ? `Baca chapter terbaru ${chapterLabel(newest)}`
              : marathonPos
                ? 'Lanjutkan maraton dari posisi terakhir'
                : oldest
                  ? `Mulai maraton dari ${chapterLabel(oldest)}`
                  : 'Mulai maraton dari awal'
          }
          hasSecondary={chapters.length > 0 || Boolean(m.title_key)}
          secondaryActions={
            showLocalShell ? null : (
              <>
              {chapters.length > 0 && (
                <button
                  type="button"
                  data-range-toggle
                  ref={downloadTriggerRef}
                  aria-pressed={pickMode}
                  aria-label={pickMode ? 'Tutup mode pilih chapter' : 'Unduh chapter'}
                  onClick={() => {
                    if (pickMode) range.reset()
                    setPickMode(!pickMode)
                  }}
                  className={`flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-center text-[13px] font-semibold transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 ${
                    !m.title_key ? 'col-span-2 ' : ''
                  }${
                    pickMode
                      ? 'border-brand-amber bg-brand-amber/15 text-brand-amber'
                      : 'border-ink-700 text-ink-300 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-850'
                  }`}
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    aria-hidden="true"
                    className="size-4"
                  >
                    <path d="M12 4v11m0 0 4-4m-4 4-4-4" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M5 20h14" strokeLinecap="round" />
                  </svg>
                  Unduh
                </button>
              )}
              {m.title_key && (
                <HeartButton
                  labeled
                  className={chapters.length === 0 ? 'col-span-2' : ''}
                  manga={{
                    title_key: m.title_key,
                    title: m.title,
                    cover_url: m.cover_url ?? null,
                    handle,
                    source: m.source,
                  }}
                />
              )}
              {oldest && !lanjut && !resumeKey && newest && (
                <Link
                  to={withManualSource(marathonLink ?? `/maraton/${chapterHandle(oldest, handle)}/${oldest.number}`, selectedSource)}
                  title={
                    marathonPos
                      ? 'Lanjutkan maraton dari posisi terakhir'
                      : `Mulai maraton dari ${chapterLabel(oldest)}`
                  }
                  className="col-span-2 flex min-h-11 items-center justify-center rounded-xl border border-ink-700 px-3.5 py-2 text-center text-[13px] font-medium text-ink-200 transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-850"
                >
                  {Number(oldest.number) > 1 ? `Maraton dari Ch. ${oldest.number}` : 'Maraton dari awal'}
                </Link>
              )}
              </>
            )
          }
          showSourcePill={Boolean(sourceNotice)}
          originalUrl={m.url ?? null}
        />
      )}

      {/* Kontrol Nabung Chapter + Auto-Offline: server-only, tunggu data. */}
      {!showLocalShell && m.title_key && isFavorite(m.title_key) && (
        <FavoritePrefsControl titleKey={m.title_key} className="mx-4 mt-2 mb-1" />
      )}

      {/* Daftar chapter — fade 140ms (opacity saja) saat sumber berubah. */}
      <section
        className={`series-chapter-fade px-4 pt-3 ${pickMode ? 'pb-72' : 'pb-6'}`}
        data-series-list
        style={{ opacity: chapterOpacity }}
      >
        <ChapterListHeader
          total={chapters.length}
          readTotal={readTotal}
          newestNumber={newest?.number ?? null}
          query={chapterQuery}
          onQueryChange={setChapterQuery}
          matchCount={searchMatchCount}
          order={chapterOrder}
          onToggleOrder={() => {
            range.flip()
            setChapterOrder((o) => (o === 'terbaru' ? 'terlama' : 'terbaru'))
          }}
          unreadOnly={effectiveUnreadOnly}
          showUnreadOnly={readTotal > 0}
          onToggleUnread={() => {
            resetRange()
            setUnreadOnly((v) => !v)
          }}
          onJump={() => setJumpOpen(true)}
        />

        {/* Server belum selesai: spinner HANYA di dalam section daftar
            chapter. Hero + CTA resume sudah terlihat dari cache/progres. */}
        {showLocalShell && (error ? (
          <div className="text-center">
            <Empty title="Gagal memuat daftar chapter" body={error} />
            {retryButton}
          </div>
        ) : <Spinner label="Memuat daftar chapter…" />)}

        {/* Kalau ada sumber yang gagal, katakan SEBELUM daftar chapter:
            user harus tahu daftar ini lebih tipis dari seharusnya, bukan
            menyimpulkan series-nya memang cuma segini. */}
        <SourceStatus
          failed={showLocalShell ? [] : failedSources}
          pending={showLocalShell ? [] : pendingSources}
          compact={chapters.length > 0}
          onRetry={() => setReloadKey((k) => k + 1)}
          className="mb-2.5"
        />

        {/* Mode seleksi range (2-tap rentang) → POST /unified/download-pdf.
            Info seleksi + baris progres mengisi ulang tempat UI centang lama. */}
        {!pickMode && dlSummary && (
          <div
            role="status"
            aria-live="polite"
            className={`relative mb-3 rounded-xl border px-3 py-2 pr-11 text-[11.5px] ${
              dlSummary.fail > 0 || dlSummary.errors.length > 0
                ? 'border-danger/40 bg-danger/10 text-danger'
                : 'border-healthy/40 bg-healthy/10 text-healthy'
            }`}
          >
            <button
              type="button"
              aria-label="Tutup ringkasan unduhan"
              onClick={() => { setDlSummary(null); downloadTriggerRef.current?.focus({ preventScroll: true }) }}
              className="absolute right-1 top-1 grid size-11 place-items-center rounded-full text-current opacity-60 transition-opacity [@media(hover:hover)_and_(pointer:fine)]:hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
            >
              <span aria-hidden className="text-base leading-none">×</span>
            </button>
            <p className="flex items-center gap-1.5 font-semibold">
              {dlSummary.fail === 0 && dlSummary.errors.length === 0 && (
                <svg aria-hidden viewBox="0 0 20 20" fill="none" className="animate-heart-pop size-4 shrink-0" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 10.5l4 4L16 5.5" /></svg>
              )}
              {dlSummaryHeadline(dlSummary)}
            </p>
            {dlSummary.ok > 0 && (
              <Link
                to="/rak?tab=unduhan"
                className="mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-full border border-healthy/50 bg-healthy/15 px-3 text-[11.5px] font-semibold text-healthy transition-[transform,background-color,border-color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
              >
                Buka Rak → Unduhan
              </Link>
            )}
            <p className="mt-0.5 text-[11px] text-ink-400">
              Chapter {dlSummary.range} · {dlSummary.mode === 'cache' ? 'Offline di perangkat ini' : dlSummary.ok > 0 ? 'PDF siap diambil' : 'Belum ada PDF siap diambil'}
              {dlSummary.ok < dlSummary.total ? ' · sebagian' : ''}
            </p>
            {dlSummary.cancelled && dlSummary.fail > 0 && (
              <p className="mt-0.5 text-[11px]">{dlSummary.fail} gagal</p>
            )}
            {dlSummary.mode === 'pdf' && dlSummary.ok > 0 && (
              <p className="mt-0.5 text-[11px] text-ink-400">
                {dlSummary.saved} dari {dlSummary.ok} file PDF terkirim ke perangkat
              </p>
            )}
            {dlSummary.mode === 'pdf' && dlSummary.saveFailed > 0 && (
              <p className="mt-0.5 text-[11px] text-ink-400">
                {dlSummary.saveFailed} PDF gagal disimpan ke perangkat (sudah tersimpan di server)
              </p>
            )}
            {dlSummary.errors.length > 0 && (
              <p className="mt-1 text-[11px]">{dlSummary.errors[0].error}</p>
            )}
            {dlSummary.fail > 0 && (
              <button
                type="button"
                onClick={() => { setDlSummary(null); retryRun(dlRun?.handle ?? handle) }}
                className="mt-2 min-h-11 w-full rounded-lg border border-ink-700 py-1.5 text-[11.5px] font-semibold text-ink-300 transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:border-brand-amber/60 [@media(hover:hover)_and_(pointer:fine)]:hover:text-brand-amber"
              >
                Coba lagi chapter gagal
              </button>
            )}
          </div>
        )}
        {offline && <OfflineDownloadAlert className="mb-3" />}
        {dlNote && (
          <div
            role="status"
            className="mb-3 flex items-start gap-1.5 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-[11.5px] text-warn"
          >
            <span aria-hidden>⚠</span>
            <span>{dlNote}</span>
          </div>
        )}
        {/* Ringkasan compact: judul, rentang chapter, n/M, bar progres,
            tombol Batal. SENGAJA di LUAR blok pickMode — setelah "Unduh"
            diklik mode pilih keluar (baris kembali Link), tapi kartu progres
            + tombol Batal harus tetap terlihat sampai batch selesai.
            Tanpa daftar per chapter (server generate PDF bisa 30+ baris →
            user tak bisa lihat apa-apa). */}
        <div ref={downloadDockRef}>
        <DownloadDock show={Boolean(dlBusy && dlRun && dlProg)}>
          {dlRun && dlProg && (
            <div className="rounded-xl border border-ink-800/60 bg-ink-950/60 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-[12px] font-semibold text-ink-100">
                  <span className="inline-block size-2 animate-pulse rounded-full bg-brand-amber" />
                  Mengunduh chapter…
                </p>
                <p className="text-[11px] tabular-nums text-ink-400">
                  {progressPct(dlRun)}%
                </p>
              </div>
              <p className="mt-0.5 truncate text-[11.5px] text-ink-300">
                Chapter {rangeLabel(dlRun.jobs)} · {dlRun.mode === 'cache' ? 'Offline di perangkat ini' : 'Menyiapkan PDF'}
              </p>
              <p className="mt-1 text-[11px] tabular-nums text-ink-400">
                {dlDone}/{dlRun.jobs.length} diproses · {dlProg.ok} tersimpan · {dlProg.fail} gagal
              </p>
              {/* Indikator per chapter: satu segmen per job, warna = status
                  (menunggu/berjalan/selesai/gagal) */}
              <div
                className="mt-2 flex h-1.5 w-full gap-[2px]"
                role="progressbar"
                aria-label={`Progres unduhan ${m.title}`}
                aria-valuemin={0}
                aria-valuemax={dlRun.jobs.length}
                aria-valuenow={dlDone}
                aria-valuetext={`${dlDone}/${dlRun.jobs.length} diproses · ${dlProg.ok} tersimpan · ${dlProg.fail} gagal`}
              >
                {dlRun.jobs.map((j, i) => (
                  <div
                    key={i}
                    title={`Chapter ${j.number} — ${j.state === 'wait' ? 'menunggu' : j.state === 'run' ? 'berjalan' : j.state === 'ok' ? 'selesai' : 'gagal'}`}
                    className={`h-full flex-1 rounded-full transition-colors ${
                      j.state === 'ok'
                        ? 'bg-healthy'
                        : j.state === 'fail'
                          ? 'bg-danger'
                          : j.state === 'run'
                            ? 'bar-shimmer bg-brand-amber'
                            : 'bg-ink-700/60'
                    }`}
                  />
                ))}
              </div>
              {/* Legenda tally — setiap status punya label + jumlah */}
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10.5px] tabular-nums">
                {dlWait > 0 && (
                  <span className="flex items-center gap-1 text-ink-400">
                    <span className="inline-block size-1.5 rounded-full bg-ink-600" />
                    Menunggu {dlWait}
                  </span>
                )}
                {dlRunCount > 0 && (
                  <span className="flex items-center gap-1 text-brand-amber-soft">
                    <span className="inline-block size-1.5 animate-pulse rounded-full bg-brand-amber" />
                    Berjalan {dlRunCount}
                  </span>
                )}
                <span className="flex items-center gap-1 text-healthy">
                  <span className="inline-block size-1.5 rounded-full bg-healthy" />
                  Tersimpan {dlProg?.ok ?? 0}
                </span>
                {dlFail > 0 && (
                  <span className="flex items-center gap-1 text-danger">
                    <span className="inline-block size-1.5 rounded-full bg-danger" />
                    Gagal {dlFail}
                  </span>
                )}
              </div>
              <p className="mt-1.5 text-[11px] text-ink-500">
                Berjalan di latar belakang — boleh buka chapter lain.
              </p>
              {dlFail > 0 && (
                <p className="mt-1 truncate text-[11px] text-danger">
                  {dlFail} gagal{dlError ? ` · ${dlError}` : ''}
                </p>
              )}
              {dlSlow && !dlStale && (
                <p className="mt-1 text-[11px] font-semibold text-warn">
                  Koneksi lambat — sedang mencoba, harap tunggu…
                </p>
              )}
              {dlStale && (
                <p className="mt-1 text-[11px] font-semibold text-danger">
                  Unduhan tampak macet (≥15 menit tanpa hasil). Periksa koneksi, atau Batal lalu coba lagi.
                </p>
              )}
              <button
                type="button"
                onClick={() => cancelRun(dlRun.handle)}
                className="mt-2 min-h-11 w-full rounded-lg border border-ink-700 py-1.5 text-[11.5px] font-semibold text-ink-300 transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:border-danger/60 [@media(hover:hover)_and_(pointer:fine)]:hover:text-danger"
              >
                Batalkan sisa unduhan
              </button>
              <p className="mt-1 text-[11px] text-ink-500">Yang sudah tersimpan tetap tersedia.</p>
            </div>
          )}
        </DownloadDock>
        </div>
        {/* Pill melayang mobile saat user sudah scroll melewati tombol Unduh di atas */}
        {!pickMode && !dlBusy && unduhOffscreen && chapters.length > 0 && !showLocalShell && (
          <button
            type="button"
            data-range-toggle
            data-floating-download-cta
            onClick={() => setPickMode(true)}
            aria-label="Unduh chapter"
            className="fixed right-4 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-30 inline-flex min-h-11 items-center gap-1.5 rounded-full border border-brand-amber/60 bg-ink-900/95 px-4 py-2 text-[12.5px] font-bold text-brand-amber shadow-lg shadow-black/40 backdrop-blur transition-transform active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber sm:hidden"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true" className="size-4">
              <path d="M12 4v11m0 0 4-4m-4 4-4-4" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M5 20h14" strokeLinecap="round" />
            </svg>
            Unduh
          </button>
        )}
        {/* Pill progres melayang saat unduhan aktif & DownloadDock sudah ter-scroll ke atas */}
        {dlBusy && dlRun && dlProg && dockOffscreen && (
          <div
            role="status"
            aria-live="polite"
            data-floating-download-progress
            className="fixed inset-x-3 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-30 mx-auto flex max-w-3xl items-center justify-between gap-2 rounded-xl border border-ink-700 bg-ink-900/95 px-3 py-2 shadow-lg shadow-black/40 backdrop-blur sm:inset-x-4"
          >
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-1.5 truncate text-[12px] font-semibold text-ink-100">
                <span className="inline-block size-2 shrink-0 animate-pulse rounded-full bg-brand-amber" />
                <span>Mengunduh {dlDone}/{dlRun.jobs.length} · {progressPct(dlRun)}%</span>
              </p>
              <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-ink-800">
                <div className="h-full rounded-full bg-brand-amber" style={{ width: `${progressPct(dlRun)}%` }} />
              </div>
            </div>
            <button
              type="button"
              onClick={() => cancelRun(dlRun.handle)}
              aria-label="Batalkan sisa unduhan"
              className="min-h-11 shrink-0 rounded-lg border border-ink-600 bg-ink-850 px-3 text-[11.5px] font-semibold text-ink-200 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
            >
              Batal
            </button>
          </div>
        )}
        {pickMode && chapters.length > 0 && (
          <RangeSelectBar
            count={selectedRefs.length}
            clamped={range.clamped}
            needEnd={range.needEnd}
            busy={dlBusy}
            onCancel={() => { setPickMode(false); range.reset() }}
            guestBanner={
              getUser() === null ? (
                <div className="text-[11px] text-ink-500">
                  <button
                    type="button"
                    onClick={signInForDownload}
                    className="min-h-11 rounded-lg font-semibold text-brand-amber focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
                  >
                    Masuk untuk mengunduh
                  </button>
                  <p>Perlu akun untuk mengunduh. Setelah masuk, kembali ke halaman ini; seleksi chapter dipertahankan.</p>
                </div>
              ) : undefined
            }
            onDownloadOffline={downloadSelectedOffline}
            onDownloadPdf={downloadSelectedPdf}
          >
              {outOfRange > 0 && (
                <p className="mt-1 text-[11px] font-semibold text-warn">
                  {outOfRange} chapter di luar daftar — akan dilewati saat mengunduh.
                </p>
              )}
              {alreadyDone > 0 && (
                <p className="mt-1 text-[11px] font-semibold text-ink-400">
                  {alreadyDone} chapter yang dipilih sudah terunduh sebelumnya — akan diunduh ulang.
                </p>
              )}
            </RangeSelectBar>
        )}

        {showLocalShell || awaitingChapters ? null : chapters.length === 0 ? (
          <div className="text-center">
            <p className="text-3xl" aria-hidden>📕</p>
            <p className="mt-2 text-[13px] font-semibold text-ink-200">Belum ada chapter</p>
            <p className="mt-1 text-[11.5px] text-ink-500">
              Seri ini belum punya chapter yang bisa dibaca atau diunduh. Coba judul lain dari sumber yang sama.
            </p>
            <Link
              to="/cari"
              className="mt-3 inline-flex min-h-11 items-center rounded-xl bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-amber-soft"
            >
              Cari judul lain
            </Link>
          </div>
        ) : visibleRows.length === 0 ? (
          <p className="py-6 text-center text-[12.5px] text-ink-500">
            {effectiveUnreadOnly && !deferredChapterQuery.trim()
              ? 'Semua chapter sudah dibaca.'
              : searchMatchCount !== null
                ? `${searchMatchCount} cocok · menampilkan ${visibleRows.length} pertama`
                : 'Tidak ada chapter yang cocok.'}
          </p>
        ) : (
          <ul className="grid grid-cols-1 gap-1.5 lg:grid-cols-2 xl:grid-cols-3">
            {visibleRows.map(({ chapter: c, index: i }) => {
              // Mode seleksi: tap dua baris menandai ujung rentang — tanpa centang 1-1.
              const anchor = pickMode && range.isAnchor(i)
              const selectedForRow = range.inRange(i) || (range.needEnd && anchor)
              // Chapter yang sudah pernah dibuka user → judul jadi abu (redup),
              // penanda tak hilang lewat aria-label "sudah dibaca".
              const read = isRead(c.number)
              const titleCls = read
                ? 'min-w-0 flex-1 truncate text-[13px] font-medium text-ink-500'
                : 'min-w-0 flex-1 truncate text-[13px] font-semibold text-ink-100'
              return (
                <li
                  key={c.native_id}
                  onPointerEnter={(e) => { if (!pickMode && e.pointerType === 'mouse') beginRowPrewarm(c) }}
                  onPointerLeave={(e) => { if (e.pointerType === 'mouse') cancelRowPrewarm() }}
                  onPointerDown={(e) => {
                    if (!pickMode && e.pointerType === 'touch') {
                      beginRowPrewarm(c, { x: e.clientX, y: e.clientY })
                    }
                  }}
                  onPointerMove={onRowPointerMove}
                  onPointerCancel={cancelRowPrewarm}
                  className={`reader-chapter-row relative flex items-center overflow-hidden rounded-lg border border-ink-800 bg-ink-900 ${
                    anchor
                      ? 'bg-brand-amber/10 ring-1 ring-inset ring-brand-amber/50'
                      : pickMode && selectedForRow
                        ? 'bg-brand-amber/5'
                        : ''
                  }`}
                >
                  {pickMode && selectedForRow && (
                    <span aria-hidden className="range-rail absolute left-0 top-0 h-full w-[3px] bg-brand-amber" />
                  )}
                  {pickMode ? (
                    <button
                      type="button"
                      aria-pressed={selectedForRow}
                      aria-label={
                        anchor
                          ? `Ujung rentang — chapter ${c.number}`
                          : selectedForRow
                            ? `Dalam rentang terpilih — chapter ${c.number}`
                            : `Pilih chapter ${c.number}${read ? ' — sudah dibaca' : ''}`
                      }
                      onClick={() => range.select(i)}
                      className="flex min-h-11 w-full items-center gap-3 px-3.5 py-3 text-left transition-colors [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-850 active:bg-ink-850"
                    >
                      <span
                        aria-hidden
                        className={`grid size-5 shrink-0 place-items-center rounded-full border text-[11px] leading-none transition-[transform,background-color,border-color,opacity] duration-150 ease-[var(--ease-out)] ${
                          selectedForRow ? 'scale-100 border-brand-amber bg-brand-amber text-white opacity-100' : 'scale-95 border-ink-600 text-transparent opacity-60'
                        }`}
                      >
                        ✓
                      </span>
                      <span className={titleCls}>{chapterLabel(c)}</span>
                      <span className="shrink-0 text-[10.5px] font-medium text-ink-500">
                        {chapterDate(c)}
                      </span>
                    </button>
                  ) : (
                    <Link
                      to={withManualSource(readerHref(`${chapterHandle(c, handle)}:${c.number}`), selectedSource)}
                      aria-label={
                        read
                          ? `${chapterLabel(c)} — sudah dibaca`
                          : `${chapterLabel(c)} — belum dibaca`
                      }
                      className="flex min-h-11 min-w-0 flex-1 scroll-mb-28 items-center justify-between gap-3 px-3.5 py-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-amber [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-850 active:bg-ink-850"
                    >
                      <span className={titleCls}>{chapterLabel(c)}</span>
                      {c.source !== m.source && (
                        <SourceBadge source={c.source} className="shrink-0" />
                      )}
                      <span className="shrink-0 text-[10.5px] font-medium text-ink-500">
                        {chapterDate(c)}
                      </span>
                    </Link>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {pickMode && <div aria-hidden className="h-24" />}
        {!deferredChapterQuery.trim() && displayChapters.length > 40 && (
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            className="mt-3 min-h-11 w-full rounded-xl border border-ink-700 py-2.5 text-[13px] font-medium text-ink-300 transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2"
          >
            {showAll ? 'Tampilkan lebih sedikit' : `Tampilkan semua ${displayChapters.length} chapter`}
          </button>
        )}
      </section>
      <SimilarSeriesAccordion key={handle} handle={handle} />

      {/* Sheet lompat chapter: cari "00.1" → cocok eksak "00.1" dulu.
          Server-only: tidak dipasang saat shell lokal. */}
      {!showLocalShell && jumpOpen && (
        <ChapterJumpSheet
          chapters={chapters}
          titleKey={titleKey}
          source={selectedSource}
          onClose={() => setJumpOpen(false)}
        />
      )}
    </div>
  )
}


/**
 * Manual lock ikut ke URL chapter/CTA supaya Reader & Maraton memakai sumber
 * pilihan user walau handle rutenya berasal dari sumber lain. Mode Otomatis
 * sengaja tidak menambah `?source=` agar server bebas memilih sumber tercepat.
 */
function withManualSource(href: string, source: string | null): string {
  const clean = source?.trim()
  if (!clean) return href
  return `${href}${href.includes('?') ? '&' : '?'}source=${encodeURIComponent(clean)}`
}

/** `?source=` URL → id bersih; ''/auto/semua = null (mode Otomatis). */
function normalizeSourceParam(value: string | null | undefined): string | null {
  const s = value?.trim()
  if (!s || /^(auto|semua)$/i.test(s)) return null
  return s
}

/** Handle chapter untuk URL baca/unduh: c.handle (proyeksi sumber) > fallback. */
function chapterHandle(c: UnifiedChapterOut, fallback: string): string {
  return c.handle || fallback
}

/**
 * Gabungkan pick-list secara progresif tanpa menimpa pilihan manual.
 * Fase-1 bisa absen → fallback 1 entri dari sumber pelayan + chapter.
 * Entri server selalu menang dari entri turunan; urutan pertama kali tampil
 * dipertahankan (server Fase-2 menambah di belakang).
 */
function mergeAvailableSources(
  prev: SeriesSourceOption[],
  incoming: SeriesSourceOption[] | undefined,
  fallbackSource: string,
  chapters: UnifiedChapterOut[],
): SeriesSourceOption[] {
  const out: SeriesSourceOption[] = []
  const seen = new Set<string>()
  const add = (opt: SeriesSourceOption) => {
    const key = opt.source || fallbackSource
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push({ ...opt, source: key })
  }

  if (Array.isArray(incoming) && incoming.length > 0) {
    incoming.forEach(add)
    return out
  }
  // Server lama / Fase-1 tanpa pick-list: bangun entri dari respons saat ini.
  const source = fallbackSource || chapters[0]?.source || ''
  if (!source) return prev
  const rows = chapters.filter((c) => (c.source || fallbackSource) === source)
  const stamp = rows.reduce<number | null>((max, c) => {
    const t = c.updated_at
    return t != null && (max == null || t > max) ? t : max
  }, null)
  add({
    source,
    label: source,
    handle: rows[0]?.handle || chapters[0]?.handle || '',
    chapters_count: rows.length || chapters.length,
    last_chapter: rows[0]?.number ?? chapters[0]?.number ?? null,
    updated_at: stamp,
  })
  // Fase-2 berikutnya bisa membawa daftar lengkap — jangan buang entri lama
  // yang belum dilaporkan server (progresif = union monotonik).
  for (const opt of prev) add(opt)
  return out
}

/**
 * Ringkasan hasil run yang baru selesai. Hanya dipanggil saat instance ini
 * MENYAKSIKAN transisi busy → selesai; kalau user sudah pindah halaman
 * (unmounted), Rak yang menampilkan progresnya.
 *
 * `errors` membawa `job.error` apa adanya supaya UI bisa menjelaskan
 * kegagalan (mis. "3 dari 40 halaman gagal disimpan"), bukan sekadar
 * menghitung chapter lalu menyebut semuanya "tersimpan".
 */
interface DlSummary {
  total: number
  range: string
  ok: number
  fail: number
  saved: number
  saveFailed: number
  mode: 'pdf' | 'cache'
  cancelled: boolean
  errors: { number: string; error: string }[]
}

function announceFinish(run: DlRun, mountedRef: { current: boolean }): DlSummary | null {
  if (!mountedRef.current) return null
  const ok = run.jobs.filter((j) => j.state === 'ok').length
  const failed = run.jobs.filter((j) => j.state === 'fail')
  const cancelled = failed.some((j) => j.error === 'Dibatalkan')
  // 'Dibatalkan' = penanda abort store, bukan kegagalan unduhan. Chapter yang
  // benar-benar gagal (error lain) tetap dilaporkan.
  const realFails = failed.filter((j) => j.error !== 'Dibatalkan')
  return {
    total: run.jobs.length,
    range: rangeLabel(run.jobs),
    ok,
    fail: realFails.length,
    saved: run.saved,
    saveFailed: run.saveFailed,
    mode: run.mode,
    cancelled,
    errors: realFails.map((j) => ({
      number: j.number,
      error: j.error || 'gagal diunduh',
    })),
  }
}

function dlSummaryHeadline(s: DlSummary): string {
  if (s.cancelled) {
    const saved = s.ok > 0 ? ` · ${s.ok} tersimpan` : ''
    return `Unduhan dibatalkan${saved}${s.fail > 0 ? ` · ${s.fail} gagal` : ''}`
  }
  return `${s.ok + s.fail}/${s.total} diproses · ${s.ok} tersimpan${s.fail > 0 ? ` · ${s.fail} gagal` : ''}`
}

/**
 * Label rentang untuk kartu ringkasan: "3–12" (1 chapter: "3").
 * Urutan tampil DESC (terbaru dulu), jadi angka diurutkan naik secara
 * numerik kalau bisa; nomor non-numerik jatuh ke urutan list apa adanya.
 */
function rangeLabel(list: readonly { number: string }[]): string {
  const first = list[0]?.number ?? ''
  const last = list[list.length - 1]?.number ?? ''
  if (list.length <= 1) return first
  const na = Number(first)
  const nb = Number(last)
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) {
    return na < nb ? `${first}–${last}` : `${last}–${first}`
  }
  return `${first}–${last}`
}

/** Placeholder tanggal kalau sumber tidak mengirim tanggal chapter. */
export const DATE_PLACEHOLDER = '—'

/**
 * Skor layak tampil? Server memakai "-" untuk "tanpa skor" (lihat api.ts),
 * dan sebagian sumber mengirim "0"/kosong — semuanya disembunyikan supaya
 * baris "Skor ★ 0" tidak muncul.
 */
export function hasScore(rating: string | null | undefined): boolean {
  if (rating == null) return false
  const s = String(rating).trim()
  if (!/\d/.test(s)) return false // '', '-', 'N/A' → tanpa skor
  const n = Number(s.replace(',', '.'))
  return !(Number.isFinite(n) && n === 0)
}

const DATE_ID = new Intl.DateTimeFormat('id-ID')

/**
 * Tanggal chapter untuk daftar: "12 Okt 2026" — atau placeholder "—" kalau
 * `updated_at` null/kosong/tidak valid, supaya baris tidak tampak pincang.
 */
export function chapterDate(c: { updated_at: number | null }): string {
  const t = c.updated_at
  if (t == null || !Number.isFinite(t)) return DATE_PLACEHOLDER
  const d = new Date(t)
  if (Number.isNaN(d.getTime())) return DATE_PLACEHOLDER
  return DATE_ID.format(d)
}

/**
 * Render progresif daftar chapter ekspansi penuh. `EXPAND_FIRST_CHUNK`
 * baris dirender seketika saat "Tampilkan semua" aktif; sisanya ditambah
 * per idle frame (`EXPAND_CHUNK_STEP`) — menghindari long-task sinkron
 * pada seri 3.800+ chapter.
 */
const EXPAND_FIRST_CHUNK = 240
const EXPAND_CHUNK_STEP = 300
