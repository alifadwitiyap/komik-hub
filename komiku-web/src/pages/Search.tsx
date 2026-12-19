import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { api, normSort, toMangaCard, unifiedApi } from '../api'
import type { Manga, UnifiedGenre } from '../types'
import { Empty } from '../App'
import { MangaCard } from './Home'
import { clearRecent, forgetRecent, listRecent, rememberSearch } from '../recentSearches'
import { useUnifiedSearch } from '../hooks/useUnifiedSearch'
import { useSourceHealth } from '../hooks/useSourceHealth'
import { useSheetDrag } from '../hooks/useSheetDrag'
import { useSheetPresence } from '../hooks/useSheetPresence'
import { SOURCES, SORTS, useSortFilter, useSourceFilter } from '../components/SourceSortBar'
import { deadSources } from '../components/sourceHealth'
import '../styles/sheets.css'
import { IconMagnifyingGlass, IconSliders, IconXmark } from '../icons'
import {
  clearSearchReturn,
  deleteExploreCache,
  exploreCacheKey,
  readExploreCache,
  readSearchReturn,
  restoreSearchFocus,
  writeExploreCache,
  writeSearchReturn,
  type SearchReturnState,
} from '../searchReturn'

/**
 * Cari — satu halaman berisi DUA mode (pengganti Search + Explore):
 *
 *   1. mode CARI (query `q` di URL): hasil dari unifiedApi.search (fallback
 *      legacy kalau unified mati) + tombol halaman.
 *   2. mode EKSPLORASI (tanpa query): feed `popular`, bertambah lewat tombol
 *      "Muat lebih".
 *
 * Kontrak URL: ?q=, ?tipe=, ?status=, ?genre=, ?source=, ?sort=.
 *
 * Interaksi (P1 search-ux):
 * - DI HP: kolom "Cari komik" → SATU tombol Filter → chip filter aktif →
 *   jumlah hasil → kartu. Panel filter (sumber/urutan/tipe/status/genre)
 *   dibuka tombol itu, dengan Terapkan + Reset.
 * - Pencarian judul HANYA jalan saat submit (Enter / tombol Cari). Tidak ada
 *   debounce: tiap ketikan tidak memicu request.
 * - SEMUA filter dijalankan SERVER-SIDE supaya jumlah hasil jujur sama dengan
 *   yang server kembalikan.
 * - Feed hibrida mode eksplorasi: tanpa filter → `popular` (feed lama yang
 *   terbukti); ada filter → `catalogue` (katalog menyaring di server).
 * - Saat kartu dibuka, query+filter+scroll disimpan; tombol "Kembali" di
 *   detail memulihkannya lewat state navigasi (lihat src/searchReturn.ts).
 */

/** Chip tipe (manga_type di MangaOut). */
const TIPE = ['Manga', 'Manhwa', 'Manhua']

/** Chip status (status di MangaOut, case-insensitive). */
const STATUS = ['Ongoing', 'Completed']
/** Nilai canonical "Tamat" — chip cepat memakai nilai yang sama dengan panel. */
const COMPLETED_STATUS = STATUS[1]

/** URL min_ch → number; nilai cacat/≤ 0 jadi null (tidak dikirim ke server). */
function parseMinCh(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null
  const n = Number(raw)
  return n > 0 && n <= 5000 ? n : null
}

/** URL page → number (>= 1); nilai cacat/<= 1 kembali ke 1. */
function parsePage(raw: string | null): number {
  if (!raw || !/^\d+$/.test(raw)) return 1
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 1 ? n : 1
}

/**
 * Kunci dedup lintas halaman/lintas sumber: judul dinormalkan (huruf kecil,
 * hanya a-z0-9).
 *
 * Ini HANYA fallback. Server sudah mengirim `title_key` per item — normalisasi
 * kanonik yang sama dipakai Rak Buku/notifikasi untuk identitas lintas sumber
 * (`rakStore.ts`: "JANGAN reimplement normalisasi di JS"), jadi `dedupeItems`
 * memakai `title_key` lebih dulu supaya item yang di-dedup di sini persis item
 * yang dianggap sama oleh rak & favorit. Fallback ini menutup respons server
 * lama yang belum punya field tersebut.
 */
function titleKey(m: Manga): string {
  return (m.title ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Kunci identitas satu kartu: `title_key` server, atau judul ternormalisasi. */
function identityKey(m: Manga): string {
  const fromServer = m.title_key?.trim().toLowerCase()
  return fromServer || titleKey(m)
}

/** Buang item yang id ATAU identitas judulnya sudah pernah tampil. */
function dedupeItems(items: Manga[], seenIds: Set<string>, seenTitles: Set<string>): Manga[] {
  const out: Manga[] = []
  for (const m of items) {
    const id = String(m.id)
    const key = identityKey(m)
    if (seenIds.has(id)) continue
    if (key && seenTitles.has(key)) continue
    seenIds.add(id)
    if (key) seenTitles.add(key)
    out.push(m)
  }
  return out
}

/** Preset "Minimal Chapter" di sheet: '' = Semua (param dihapus). */
const MIN_CH_OPTIONS = [
  { label: 'Semua', value: '' },
  { label: '20+', value: '20' },
  { label: '50+', value: '50' },
  { label: '100+', value: '100' },
]

/** Maksimal chip genre populer terkurasi di bawah kolom cari. */
const QUICK_KEYWORDS = 6
const POPULAR_GENRE_ORDER = [
  'action',
  'fantasy',
  'romance',
  'isekai',
  'comedy',
  'martial arts',
  'adventure',
  'drama',
  'slice of life',
  'sci-fi',
]
const EXCLUDED_POPULAR_GENRES = new Set(['adult', 'hentai', 'ecchi', 'advanture'])

/** text-base + min-h-11: cegah auto-zoom iOS saat fokus dan jaga target sentuh 44px. */
const selectBase =
  'min-w-0 flex-1 appearance-none rounded-full border border-ink-300 bg-ink-900 min-h-11 pl-3.5 pr-8 text-base font-medium text-ink-100 focus:border-brand-amber focus:outline-none'

/** Chevron kecil di kanan tiap dropdown (native select tak bisa di-style). */
function SelectChevron() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      fill="currentColor"
      className="pointer-events-none absolute right-3 top-1/2 size-3.5 -translate-y-1/2 text-ink-500"
    >
      <path
        fillRule="evenodd"
        d="M5.23 7.21a.75.75 0 011.06.02L10 11.17l3.71-3.94a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
        clipRule="evenodd"
      />
    </svg>
  )
}

/** Filter yang ada di dalam bottom sheet (default tidak dihitung aktif). */
type FilterValues = {
  tipe: string
  status: string
  genre: string
  /** Minimal chapter dari URL; '' = Semua. */
  min_ch: string
}

export default function Search() {
  // ---- URL = sumber tunggal mode + filter -------------------------------
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const query = params.get('q') ?? ''
  const genreSlug = params.get('genre')
  const tipe = params.get('tipe')
  const status = params.get('status')
  const minChRaw = params.get('min_ch')
  const minCh = parseMinCh(minChRaw)
  const searching = query.trim().length > 0

  // sumber & urutan aktif (dari URL); nilai default dipetakan ke null supaya
  // tidak dikirim server (server memakai default yang sama).
  const srcRaw = useSourceFilter()
  const srtRaw = useSortFilter()
  const src = srcRaw === 'semua' ? null : srcRaw
  // `normSort` = nilai yang BENAR-BENAR dikirim api.ts (whitelist + lowercase),
  // jadi UI tidak pernah menampilkan "Rating tertinggi" untuk `?sort=Rating`
  // yang di server jatuh ke `latest`.
  const srt = normSort(srtRaw)

  const [input, setInput] = useState(query)
  const inputRef = useRef<HTMLInputElement>(null)
  const page = parsePage(params.get('page'))
  const setPage = (nextPage: number | ((p: number) => number)) => {
    pendingScrollRef.current = null
    setParams((prev) => {
      const current = parsePage(prev.get('page'))
      const resolved = typeof nextPage === 'function' ? nextPage(current) : nextPage
      const clamped = Number.isSafeInteger(resolved) && resolved > 1 ? resolved : 1
      const next = new URLSearchParams(prev)
      if (clamped <= 1) next.delete('page')
      else next.set('page', String(clamped))
      return next
    })
  }
  const [recent, setRecent] = useState<string[]>(() => listRecent())
  const [filterOpen, setFilterOpen] = useState(false)
  // Filter bukan panel inline: bottom sheet fixed, tetap digeser (drag) dan
  // bisa ditutup dengan geser/pill, Escape, atau klik backdrop.
  const filterMounted = useSheetPresence(filterOpen)
  const filterPanelRef = useRef<HTMLDivElement>(null)
  const filterCloseRef = useRef<HTMLButtonElement>(null)
  const filterOpenerRef = useRef<HTMLElement | null>(null)
  const drag = useSheetDrag({
    panelRef: filterPanelRef,
    onClose: () => setFilterOpen(false),
    enabled: filterOpen,
  })
  useEffect(() => {
    if (!filterOpen) return
    const active = document.activeElement
    const opener = active instanceof HTMLElement && active !== document.body ? active : null
    filterOpenerRef.current = opener
    let raf = 0
    raf = requestAnimationFrame(() => {
      // Panel baru mount (useSheetPresence), jadi fokus tombol tutup harus
      // setelah frame mounted — bukan saat ref masih null.
      filterCloseRef.current?.focus({ preventScroll: true })
    })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFilterOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('keydown', onKey)
      filterOpenerRef.current?.focus({ preventScroll: true })
    }
  }, [filterOpen])
  // Riwayat hanya muncul saat kolom benar-benar aktif dan belum ada submit.
  const [inputActive, setInputActive] = useState(false)
  const [riwayatDimatikan, setRiwayatDimatikan] = useState(false)

  // input mengikuti URL (termasuk navigasi back/forward)
  useEffect(() => setInput(query), [query])

  // Target scroll dari state navigasi/hash, dieksekusi sekali setelah hasil siap.
  const scrollCheckedRef = useRef(false)
  const pendingScrollRef = useRef<number | null>(null)
  // href kartu asal dari state navigasi — dipulihkan fokusnya setelah scroll.
  const savedHrefRef = useRef('')

  useEffect(() => {
    if (scrollCheckedRef.current) return
    scrollCheckedRef.current = true
    const fromHash = /^#p1-scroll-(\d+)$/.exec(location.hash)
    // Hash dipakai HANYA kalau state navigasi tidak ada — kalau tidak, state
    // lama (dari kunjungan detail sebelumnya) kalah prioritas dari hash.
    const fromState = fromHash ? null : readSearchReturn(location.state)
    let scroll: number | null = null
    if (fromState && fromState.query === query && filtersEqual(fromState.filter, cloneFilters(params))) {
      scroll = fromState.scrollY
      savedHrefRef.current = fromState.href
      clearSearchReturn()
    } else if (fromHash) {
      scroll = Number(fromHash[1])
    }
    if (scroll == null) {
      // Masuk Cari lewat navigasi (bukan Kembali dari detail) → selalu dari atas.
      window.scrollTo(0, 0)
      return
    }
    pendingScrollRef.current = scroll
    // Hanya saat mount: filter/query di sini dipakai untuk validasi state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /**
   * Tulis q ke URL dengan REPLACE (bukan push) supaya history tidak dibanjiri.
   * Form fungsional setSearchParams dipakai supaya param tipe/status/genre
   * yang sudah ada tidak hilang.
   *
   * Dipanggil HANYA oleh submit form (Enter / tombol Cari) dan riwayat — tidak
   * ada efek debounce yang menulis URL saat mengetik.
   */
  const commitQuery = (v: string) => {
    pendingScrollRef.current = null
    setRiwayatDimatikan(true)
    setInputActive(false)
    setParams((prev) => {
      const next = new URLSearchParams(prev)
      next.delete('page')
      if (v) next.set('q', v)
      else next.delete('q')
      return next
    }, { replace: true })
    if (v) setRecent(rememberSearch(v))
  }

  // ---- mode cari ---------------------------------------------------------
  /**
   * Seluruh protokol pencarian (termasuk fase 2 dan fallback legacy) tinggal
   * di hook. Halaman tidak perlu tahu ada dua fase.
   */
  const search = useUnifiedSearch(
    query,
    page,
    { tipe, status, genre: genreSlug, source: src, sort: srt, min_ch: minCh },
    searching,
    // Fallback hanya saat TIDAK ada filter: /api/search lama tidak menerima
    // tipe/status/genre/sumber/urutan/min_ch, jadi memakainya dengan filter
    // aktif akan memalsukan jumlah hasil.
    tipe || status || genreSlug || src || srt || minCh
      ? undefined
      : (signal) => api.search(query, page, signal).then((r) => r.manga),
  )
  const results = search.items
  const loading = search.loading
  const error = search.error
  /** total sumber dari server (untuk cakupan genre + chip) */
  const sourcesTotal = search.sourcesTotal
  /** sumber yang gagal pada request terakhir (hanya mode unified). */
  const failedSources = search.failedSources

  // ---- mode eksplorasi ---------------------------------------------------
  const exploreKey = exploreCacheKey({ tipe, status, genre: genreSlug, src, srt, minCh })
  const activeExploreKeyRef = useRef(exploreKey)
  activeExploreKeyRef.current = exploreKey
  const loadMoreAbortRef = useRef<AbortController | null>(null)
  useEffect(() => () => loadMoreAbortRef.current?.abort(), [])
  const [initialExplore] = useState(() => (!searching ? readExploreCache(exploreKey) : null))

  const [genres, setGenres] = useState<UnifiedGenre[]>([])
  const [genreStatus, setGenreStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [genreReloadKey, setGenreReloadKey] = useState(0)
  const [items, setItems] = useState<Manga[]>(() => initialExplore?.items ?? [])
  const [listPage, setListPage] = useState(() => initialExplore?.listPage ?? 1)
  const [more, setMore] = useState(false)
  const [moreError, setMoreError] = useState(false)
  const [hasMore, setHasMore] = useState(() => initialExplore?.hasMore ?? false)
  const [listLoading, setListLoading] = useState(() => !initialExplore)
  const [listError, setListError] = useState<string | null>(null)
  const [listFailed, setListFailed] = useState(() => initialExplore?.listFailed ?? 0)
  /** total sumber dari server untuk chip mode eksplorasi (0 = belum dilaporkan) */
  const [listSourcesTotal, setListSourcesTotal] = useState(
    () => initialExplore?.listSourcesTotal ?? 0,
  )
  const [listReloadKey, setListReloadKey] = useState(0)
  /** Penanda bawah feed: memuat halaman berikutnya otomatis saat mendekat. */
  const loadMoreRef = useRef<HTMLDivElement>(null)
  /** handle yang sudah masuk daftar — cegah duplikat lintas halaman. */
  const seen = useRef<Set<string>>(
    new Set(initialExplore?.items.map((m) => String(m.id)) ?? []),
  )
  /** Kunci identitas (title_key server / judul ternormalisasi) yang sudah
   *  tampil — sumber berbeda sering memakai id native berbeda untuk judul
   *  yang sama, jadi dedup by-id saja tidak cukup saat "Muat lebih"
   *  menggabungkan halaman 1 dan 2. */
  const seenTitles = useRef<Set<string>>(
    new Set((initialExplore?.items ?? []).map(identityKey).filter(Boolean)),
  )
  /** filter aktif → feed pindah ke katalog (bukan populer). Termasuk
   *  sumber/urutan pilihan user (dulu diabaikan: klik sort tidak mengubah
   *  gambar karena tetap mengambil feed popular yang sama). */
  const filtered = Boolean(tipe || status || genreSlug || src || srt || minCh)
  // ISSUE-005: satu label dipakai <select> DAN ringkasan "Nilai aktif" supaya
  // tidak ada kontradiksi "Populer" vs "Urutan: Terbaru" pada feed awal.
  const defaultSortLabel = !searching && !filtered ? 'Populer' : SORTS[0].label
  const filterArg = { tipe, status, genre: genreSlug, source: src, sort: srt, min_ch: minCh }

  useEffect(() => {
    const ctrl = new AbortController()
    unifiedApi
      .genres(ctrl.signal)
      .then((r) => {
        if (ctrl.signal.aborted) return
        setGenres(r.items)
        setGenreStatus('ready')
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setGenreStatus('error')
      })
    return () => ctrl.abort()
  }, [genreReloadKey])

  // Daftar: TANPA filter → popular digabung 5 sumber server (feed lama yang
  // terbukti). ADA filter tipe/status/genre → catalogue yang menyaring di
  // server. Halaman 1 dimuat SEKALI saat masuk mode eksplorasi (dan setiap
  // filter berubah); "Muat lebih" menambah halaman berikutnya.
  useEffect(() => {
    // Filter/key berubah: batalkan "Muat lebih" lama supaya responsnya tidak
    // pernah menimpa daftar/cache milik key baru.
    loadMoreAbortRef.current?.abort()
    loadMoreAbortRef.current = null
    setMore(false)
    setMoreError(false)
    if (searching) return
    const cached = readExploreCache(exploreKey)
    if (cached) {
      seen.current = new Set(cached.items.map((m) => String(m.id)))
      seenTitles.current = new Set(cached.items.map(identityKey).filter(Boolean))
      setItems(cached.items)
      setListPage(cached.listPage)
      setHasMore(cached.hasMore)
      setListFailed(cached.listFailed)
      setListSourcesTotal(cached.listSourcesTotal)
      setListError(null)
      setListLoading(false)
      return
    }
    const ctrl = new AbortController()
    setListLoading(true)
    setListError(null)
    setListFailed(0)
    seen.current = new Set()
    seenTitles.current = new Set()
    setListPage(1)
    const feed = filtered
      ? unifiedApi.catalogue(1, ctrl.signal, filterArg)
      : unifiedApi.popular(1, ctrl.signal)
    feed
      .then((r) => {
        const mapped = dedupeItems(
          r.items.map(toMangaCard),
          seen.current,
          seenTitles.current,
        )
        const nextHasMore = r.items.length > 0
        const nextFailed = r.failed_sources?.length ?? 0
        const nextSourcesTotal = r.sources_total ?? (r.sources_ok ?? 0) + nextFailed
        setItems(mapped)
        setHasMore(nextHasMore)
        setListFailed(nextFailed)
        setListSourcesTotal(nextSourcesTotal)
        setListLoading(false)
        if (mapped.length > 0) {
          writeExploreCache(exploreKey, {
            items: mapped,
            listPage: 1,
            hasMore: nextHasMore,
            listFailed: nextFailed,
            listSourcesTotal: nextSourcesTotal,
          })
        }
      })
      .catch((e: unknown) => {
        if (e instanceof Error && e.name === 'AbortError') return
        console.error('[search] list failed', e)
        setListError('Terjadi kendala saat memuat daftar. Coba lagi.')
        setListLoading(false)
      })
    return () => ctrl.abort()
    // filterArg sengaja tidak jadi dependensi: nilainya sudah terwakili oleh
    // exploreKey (tipe/status/genreSlug/src/srt/minCh).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, filtered, exploreKey, listReloadKey])

  // Tombol "Muat lebih" menambah halaman berikutnya (append + dedup).
  // Dipanggil oleh klik ATAU IntersectionObserver saat penanda bawah feed
  // mendekat — user tidak perlu menekan tombol sampai habis.
  const loadMore = () => {
    if (loadMoreAbortRef.current || more || !hasMore || listLoading) return
    setMore(true)
    const requestKey = exploreKey
    const nextPage = listPage + 1
    const ctrl = new AbortController()
    loadMoreAbortRef.current = ctrl
    const feed = filtered
      ? unifiedApi.catalogue(nextPage, ctrl.signal, filterArg)
      : unifiedApi.popular(nextPage, ctrl.signal)
    feed
      .then((r) => {
        if (ctrl.signal.aborted || activeExploreKeyRef.current !== requestKey) return
        // Dedup lintas halaman: id native berbeda antar sumber untuk judul
        // yang sama akan tampil dobel tanpa normalisasi judul.
        const mapped = dedupeItems(
          r.items.map(toMangaCard),
          seen.current,
          seenTitles.current,
        )
        // `hasMore` mengikuti jumlah item MENTAH dari server (halaman ada
        // isinya), bukan hasil dedup: satu halaman yang seluruhnya duplikat
        // tidak berarti katalog sudah habis.
        const nextHasMore = r.items.length > 0
        setItems((prev) => {
          const nextItems = [...prev, ...mapped]
          writeExploreCache(requestKey, {
            items: nextItems,
            listPage: nextPage,
            hasMore: nextHasMore,
            listFailed,
            listSourcesTotal,
          })
          return nextItems
        })
        setListPage(nextPage)
        setHasMore(nextHasMore)
        setMoreError(false)
        if (loadMoreAbortRef.current === ctrl) loadMoreAbortRef.current = null
        setMore(false)
      })
      .catch((e: unknown) => {
        // Pembatalan (filter berubah/unmount) bukan kegagalan — jangan
        // mengizinkan respons lama menimpa state/cache, dan jangan memutar
        // spinner lebih lama dari request yang masih aktif.
        if (ctrl.signal.aborted || activeExploreKeyRef.current !== requestKey) return
        if (e instanceof Error && e.name !== 'AbortError') {
          console.error('[search] load more failed', e)
        }
        setMoreError(true)
        if (loadMoreAbortRef.current === ctrl) loadMoreAbortRef.current = null
        setMore(false)
      })
  }

  // Jalankan pemulihan scroll SETELAH loading selesai dan kartu ter-render.
  // Double-rAF memberi browser waktu menyelesaikan layout grid kartu dan
  // melewati scroll restoration bawaan history setelah navigate(-1).
  const isReady = searching ? !loading : !listLoading
  const renderedCount = searching ? results.length : items.length
  useEffect(() => {
    if (pendingScrollRef.current === null || !isReady || renderedCount === 0) return
    let raf2 = 0
    const raf = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const target = pendingScrollRef.current
        if (target !== null) {
          window.scrollTo(0, target)
          pendingScrollRef.current = null
          // Fokus keyboard menyusul scroll: pengguna keyboard kembali tepat di
          // tautan kartu yang mereka buka (preventScroll menjaga posisi scroll).
          restoreSearchFocus(savedHrefRef.current)
          savedHrefRef.current = ''
        }
      })
    })
    return () => {
      cancelAnimationFrame(raf)
      if (raf2) cancelAnimationFrame(raf2)
    }
  }, [isReady, renderedCount])

  // Simpan query+filter+scroll tiap kali kartu diklik (bukan pas unmount:
  // unmount juga jalan saat pindah tab, dan scroll bisa tertimpa layout baru).
  useEffect(() => {
    const root = document.querySelector('[data-search-results]')
    if (!root) return
    const onClick = (e: Event) => {
      const target = e.target
      if (!(target instanceof Element)) return
      const link = target.closest('a[href^="/manga/"]')
      if (!link) return
      writeSearchReturn({
        query,
        filter: cloneFilters(params),
        ...(searching && page > 1 ? { page } : {}),
        scrollY: window.scrollY,
        href: link.getAttribute('href') ?? '',
      })
    }
    root.addEventListener('click', onClick)
    return () => root.removeEventListener('click', onClick)
  }, [query, params, searching, page, isReady, renderedCount])

  // Auto-load: begitu penanda bawah masuk ~600px sebelum viewport, halaman
  // berikutnya diambil sendiri. Observer dipasang ulang setiap kali daftar/
  // status berubah supaya penanda selalu teramati setelah kartu bertambah.
  useEffect(() => {
    if (searching || listLoading || listError || more || moreError || !hasMore || items.length === 0) return
    const el = loadMoreRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMore()
      },
      { rootMargin: '600px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
    // loadMore dibuat ulang tiap render; state yang dipakainya sudah tercakup
    // di dep-array (items.length, more, listPage, filter args).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, listLoading, listError, hasMore, items.length, more, moreError, listPage, filtered, tipe, status, genreSlug, src, srt, minCh])

  // ---- filter ------------------------------------------------------------
  const health = useSourceHealth()
  const deadIds = useMemo(
    () => new Set(deadSources(health.rows).map((r) => r.source.toLowerCase())),
    [health.rows],
  )
  const selectedSourceDead = Boolean(src && deadIds.has(src.toLowerCase()))
  const selectedSourceName = src ? (SOURCES.find((s) => s.id === src)?.label ?? src) : ''
  // ISSUE-005: saat tampilan "semua sumber", chip tidak boleh mengklaim
  // 8/8 menjawab bila health live TopBar mendeteksi sumber mati/degraded.
  const effectiveFailed = src === null ? Math.max(listFailed, deadIds.size) : listFailed
  const effectiveOk = Math.max(0, listSourcesTotal - effectiveFailed)

  // Satu setFilter: tulis ke query string (single source of truth filter).
  const setFilter = (key: string, value: string | null) => {
    pendingScrollRef.current = null
    setParams((prev) => {
      const next = new URLSearchParams(prev)
      next.delete('page')
      if (value) next.set(key, value)
      else next.delete(key)
      return next
    })
  }

  /** Reset filter tanpa mengubah query (dipakai tombol Reset di panel & empty). */
  const resetFilters = () => {
    pendingScrollRef.current = null
    setParams((prev) => {
      const next = new URLSearchParams(prev)
      for (const key of ['source', 'sort', 'tipe', 'status', 'genre', 'min_ch', 'page']) {
        next.delete(key)
      }
      return next
    })
    setFilterOpen(false)
  }

  // ---- genre (FILTER AKTIF, dikirim ke server) ---------------------------
  // Union mentah punya duplikat NAMA ("Fighting" muncul dua kali karena beda
  // slug) — dropdown mengunci ke nama dan sumber digabung. Varian yang memang
  // beda nama ("Demon" vs "Demons") sengaja tetap terpisah.
  const genreList = useMemo(() => {
    const byName = new Map<string, UnifiedGenre>()
    for (const g of genres) {
      const key = g.name.trim().toLowerCase()
      if (!key) continue
      const cur = byName.get(key)
      if (!cur) {
        byName.set(key, { ...g, sources: [...g.sources] })
        continue
      }
      const sources = [...new Set([...cur.sources, ...g.sources])]
      // slug pemegang = yang paling banyak sumber (entri paling lengkap)
      byName.set(
        key,
        sources.length > cur.sources.length ? { ...g, sources } : { ...cur, sources },
      )
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [genres])

  // Genre populer terkurasi untuk chip cepat di bawah kolom cari.
  const popularGenres = useMemo(() => {
    const eligible = genreList.filter(
      (g) => !EXCLUDED_POPULAR_GENRES.has(g.name.trim().toLowerCase()),
    )
    const byLower = new Map(eligible.map((g) => [g.name.trim().toLowerCase(), g]))
    const picked: UnifiedGenre[] = []
    const usedSlugs = new Set<string>()
    for (const name of POPULAR_GENRE_ORDER) {
      const hit = byLower.get(name)
      if (hit && !usedSlugs.has(hit.slug)) {
        picked.push(hit)
        usedSlugs.add(hit.slug)
        if (picked.length >= QUICK_KEYWORDS) return picked
      }
    }
    const fallback = [...eligible].sort(
      (a, b) => b.sources.length - a.sources.length || a.name.localeCompare(b.name),
    )
    for (const g of fallback) {
      if (usedSlugs.has(g.slug)) continue
      picked.push(g)
      usedSlugs.add(g.slug)
      if (picked.length >= QUICK_KEYWORDS) break
    }
    return picked
  }, [genreList])
  const activeGenre = genreList.find((g) => g.slug === genreSlug)
  const filterSuffix = [
    tipe ? ` · ${tipe}` : '',
    status ? ` · ${status}` : '',
    minCh ? ` · Minimal ${minCh} Ch.` : '',
    activeGenre ? ` · ${activeGenre.name}` : '',
  ].join('')

  const activeFilters: FilterValues = {
    tipe: tipe ?? '',
    status: status ?? '',
    genre: genreSlug ?? '',
    min_ch: minChRaw ?? '',
  }
  const [draft, setDraft] = useState<FilterValues>(activeFilters)

  /** Buka panel dari nilai URL terkini (bukan draft lama yang sudah diterapkan). */
  const openFilter = () => {
    setDraft(activeFilters)
    setFilterOpen((v) => !v)
  }

  /** Terapkan semua field sekaligus — satu aksi = satu request. */
  const applyFilters = () => {
    pendingScrollRef.current = null
    setParams((prev) => {
      const next = new URLSearchParams(prev)
      next.delete('page')
      for (const [key, value] of Object.entries(draft)) {
        // min_ch datang dari pill; tetap jaga boundary URL dari nilai cacat.
        if (key === 'min_ch' && parseMinCh(value) === null) {
          next.delete(key)
          continue
        }
        if (!value) next.delete(key)
        else next.set(key, value)
      }
      return next
    })
    setFilterOpen(false)
  }

  const activeChips = useMemo(() => {
    const chips: { key: keyof FilterValues; label: string }[] = []
    if (tipe) chips.push({ key: 'tipe', label: `Tipe: ${tipe}` })
    if (status) chips.push({ key: 'status', label: `Status: ${status}` })
    if (minCh) chips.push({ key: 'min_ch', label: `≥ ${minCh} Ch.` })
    if (genreSlug) chips.push({ key: 'genre', label: `Genre: ${activeGenre?.name ?? genreSlug}` })
    return chips
  }, [tipe, status, genreSlug, activeGenre, minCh])

  // Ringkasan nilai aktif di dalam panel filter (ikut draft yang diedit):
  // native select memotong label di layar sempit, jadi nilai yang sedang
  // aktif dirangkum sekali dalam satu baris yang mudah dibaca.
  const activeSourceLabel = SOURCES.find((s) => s.id === srcRaw)?.label ?? srcRaw
  const panelSummary = [
    draft.tipe ? `Tipe: ${draft.tipe}` : 'Semua tipe',
    draft.status ? `Status: ${draft.status}` : 'Semua status',
    draft.genre
      ? `Genre: ${genreList.find((g) => g.slug === draft.genre)?.name ?? draft.genre}`
      : 'Semua genre',
    draft.min_ch ? `≥ ${draft.min_ch} Ch.` : 'Semua chapter',
    `Sumber: ${activeSourceLabel}`,
    `Urutan: ${srt === 'terbaru' ? defaultSortLabel : SORTS.find((s) => s.value === srt)?.label ?? SORTS[0].label}`,
  ].join(' · ')

  return (
    <div className="mx-auto max-w-3xl px-3 py-3 lg:max-w-6xl">
      {/* P1 kompak 320px: judul halaman jadi sr-only (TopBar sudah memberi
          konteks) supaya kolom + Filter + Urutkan + kartu pertama muat. */}
      <div className="mb-4 hidden border-b border-ink-800 pb-3 sm:block"><p className="text-[11px] font-bold uppercase tracking-[0.12em] text-brand">Katalog lintas sumber</p><h1 className="mt-1 font-display text-2xl font-bold text-ink-100">Temukan bacaan berikutnya</h1></div><h1 className="sr-only sm:hidden">Cari manga</h1>

      {/* Fokus riwayat dipantau via onChange input + onBlur wrapper: berpindah
          ke tombol riwayat tidak langsung menyembunyikan daftar. */}
      <div
        data-search-controls
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setInputActive(false)
        }}
      >
      <form
        data-search-form
        onSubmit={(e) => {
          e.preventDefault()
          commitQuery(input.trim())
        }}
        className="flex gap-1.5"
      >
        <div className="relative flex min-w-0 flex-1 items-center">
          <IconMagnifyingGlass className="pointer-events-none absolute left-3.5 size-4 text-ink-500" />
          {/* text-base (16px): di bawah 16px iOS Safari auto-zoom saat input difokuskan. */}
          <input
            ref={inputRef}
            value={input}
            onChange={(e) => {
              setInput(e.target.value)
              setInputActive(true)
              setRiwayatDimatikan(false)
            }}
            onFocus={() => {
              setInputActive(true)
              setRiwayatDimatikan(false)
            }}
            onKeyDown={(e) => {
              // Safari iOS / keyboard mobile kadang tidak menaikkan submit
              // form dari single-line input. Tangani Enter eksplisit supaya
              // perilaku sama dengan tombol "Cari" (satu jalur commitQuery).
              if (e.key === 'Enter') {
                e.preventDefault()
                commitQuery(input.trim())
              }
            }}
            placeholder="Judul, mis. Solo Leveling"
            inputMode="search"
            enterKeyHint="search"
            autoCapitalize="none"
            autoCorrect="off"
            aria-label="Cari komik"
            className="min-h-11 min-w-0 flex-1 rounded-full border border-ink-300 bg-ink-900 py-2.5 pl-10 pr-10 text-base text-ink-100 placeholder:text-ink-500 focus:border-brand-amber focus:outline-none"
          />
          {input && (
            <button
              type="button"
              aria-label="Hapus teks"
              onClick={() => {
                setInput('')
                if (searching) commitQuery('')
                setInputActive(true)
                setRiwayatDimatikan(false)
                inputRef.current?.focus()
              }}
              className="absolute right-2 min-h-11 min-w-11 touch-manipulation select-none rounded-full text-ink-500 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber active:scale-[0.97] active:text-ink-300"
            >
              ×
            </button>
          )}
        </div>
        <button
          type="submit"
          aria-label="Cari"
          className="shrink-0 min-h-11 rounded-full bg-brand-amber px-3.5 py-2 text-[13px] font-bold text-white transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:bg-brand-amber/80 active:scale-[0.97] touch-manipulation select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-active"
        >
          Cari
        </button>
      </form>

      {/* Dua kontrol utama tampil di awal: Filter dan Urutkan. Sumber/tipe/
          status/genre masuk panel; Urutkan bisa diubah langsung tanpa panel. */}
      <div className="mt-1.5 flex gap-1.5">
        <button
          type="button"
          aria-expanded={filterOpen}
          aria-controls="panel-filter-cari"
          onClick={openFilter}
          className={`kh-tap inline-flex min-h-11 flex-1 touch-manipulation select-none items-center justify-center gap-1.5 rounded-full px-2.5 py-1.5 text-[12.5px] font-bold transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 active:scale-[0.97] ${
            filterOpen || activeChips.length > 0
              ? 'bg-brand-amber text-white'
              : 'border border-ink-700 bg-ink-900 text-ink-300'
          }`}
        >
          <IconSliders className="size-3.5" />
          <span className="truncate">Filter{activeChips.length > 0 ? ` (${activeChips.length})` : ''}</span>
        </button>
        <div className="relative flex min-h-11 min-w-0 flex-1 items-center">
          <select
            aria-label="Urutkan hasil"
            value={srt ?? 'terbaru'}
            onChange={(e) => setFilter('sort', e.target.value === 'terbaru' ? null : e.target.value)}
            className="min-h-11 w-full appearance-none rounded-full border border-ink-700 bg-ink-900 py-1 pl-3 pr-7 text-base font-semibold text-ink-300 focus:border-brand-amber focus:outline-none"
          >
            {SORTS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.value === 'terbaru' ? defaultSortLabel : s.label}
              </option>
            ))}
          </select>
          <SelectChevron />
        </div>
      </div>
      </div>

      {/* SATU rail chip ringkas di bawah kolom cari + Filter/Urutkan: chip
          sumber (satu ketukan = satu filter) + chip filter aktif yang bisa
          dilepas berdampingan dalam satu scroll horizontal. Kontrol tetap
          ≤3 baris meski banyak filter aktif di layar 360px. Hit area 44px,
          visual chip 28px supaya kartu pertama tetap dekat atas di 320×432. */}
      <div className="relative -mx-3 mt-1">
        <div
          data-chip-rail
          className="flex items-center gap-1.5 overflow-x-auto scroll-px-3 pl-3 pr-8 [scrollbar-width:none]"
        >
          <div
            data-source-chips
            role="group"
            aria-label="Filter sumber cepat"
            className="flex shrink-0 items-center gap-1.5"
          >
            {SOURCES.map((s) => {
              const active = srcRaw === s.id
              const isDead = s.id !== 'semua' && deadIds.has(s.id)
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={active}
                  title={isDead ? 'Sumber sedang tidak dapat diakses' : undefined}
                  onClick={() => {
                    setFilter('source', s.id === 'semua' ? null : s.id)
                  }}
                  className="flex min-h-11 min-w-11 shrink-0 touch-manipulation items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
                >
                  <span
                    style={{
                      transition:
                        'background-color 220ms var(--ease-out-quint), color 220ms var(--ease-out-quint), border-color 220ms var(--ease-out-quint)',
                    }}
                    className={`inline-flex h-9 items-center gap-1.5 rounded-full border px-3 text-[12px] font-semibold ${
                      active
                        ? 'border-brand-amber bg-brand-amber text-white'
                        : isDead
                          ? 'border-ink-800 bg-ink-900 text-ink-500'
                          : 'border-ink-800 bg-ink-900 text-ink-300'
                    }`}
                  >
                    {isDead && (
                      <span
                        aria-hidden="true"
                        className={`size-1.5 shrink-0 rounded-full ${active ? 'bg-white/80' : 'bg-danger/70'}`}
                      />
                    )}
                    {s.label}
                  </span>
                </button>
              )
            })}
          </div>
          {activeChips.length > 0 && (
            <>
              <span
                aria-hidden="true"
                className="mx-1 h-5 w-px shrink-0 bg-ink-700"
              />
              <div
                data-active-filters
                role="group"
                aria-label="Filter aktif"
                className="flex shrink-0 items-center gap-1"
              >
                {activeChips.map((chip) => (
                  <button
                    key={chip.key}
                    type="button"
                    aria-label={`Hapus ${chip.label}`}
                    onClick={() => setFilter(chip.key, null)}
                    className="inline-flex min-h-11 shrink-0 touch-manipulation select-none items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber active:scale-[0.97]"
                  >
                    <span className="inline-flex h-9 items-center whitespace-nowrap rounded-full border border-brand-amber/40 bg-brand-amber/10 px-2.5 text-[12px] font-semibold text-brand-amber">
                      {chip.label} ×
                    </span>
                  </button>
                ))}
                {activeChips.length > 1 && (
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="inline-flex min-h-11 shrink-0 touch-manipulation select-none items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber active:scale-[0.97]"
                  >
                    <span className="inline-flex h-9 items-center whitespace-nowrap rounded-full border border-ink-700 bg-ink-900 px-2.5 text-[12px] font-semibold text-ink-300">
                      Reset
                    </span>
                  </button>
                )}
              </div>
            </>
          )}
        </div>
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-ink-950 via-ink-950/80 to-transparent"
        />
      </div>

      {/* Filter type/status/genre/source jadi bottom sheet draggable — tidak
          lagi mendorong hasil ke bawah. Chip sumber cepat di atas tetap 44px. */}
      {filterMounted && (
        <div
          className={`fixed inset-0 z-50 flex items-end justify-center bg-black/60 ${filterOpen ? 'sheet-backdrop' : 'sheet-backdrop-closing'}`}
          onClick={() => setFilterOpen(false)}
        >
          <div
            ref={filterPanelRef}
            id="panel-filter-cari"
            role="dialog"
            aria-modal="true"
            aria-label="Filter pencarian"
            aria-hidden={!filterOpen}
            inert={!filterOpen}
            tabIndex={-1}
            onKeyDown={trapFocus}
            onClick={(e) => e.stopPropagation()}
            className={`sheet-panel flex max-h-[88dvh] w-full max-w-md flex-col overflow-y-auto overscroll-contain rounded-t-2xl border-t border-ink-700 bg-ink-900 pb-[calc(1.5rem+env(safe-area-inset-bottom))] outline-none ${
              filterOpen ? '' : 'sheet-closing'
            }`}
          >
            <div
              {...drag}
              aria-hidden="true"
              className="pointer-events-auto flex h-11 shrink-0 touch-none select-none items-start justify-center pt-2"
            >
              <span className="h-1 w-9 rounded-full bg-ink-500/40 dark:bg-white/20" />
            </div>
            <div
              {...drag}
              className="pointer-events-auto sticky top-0 z-20 flex shrink-0 items-center justify-between bg-ink-900 px-4 py-2 touch-none select-none"
            >
              <h2 className="font-display text-[15px] font-bold text-ink-100">Filter</h2>
              <button
                ref={filterCloseRef}
                type="button"
                aria-label="Tutup filter"
                onClick={() => setFilterOpen(false)}
                className="grid size-11 touch-manipulation select-none place-items-center rounded-full text-ink-300 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber active:scale-[0.97]"
              >
                <IconXmark className="size-5" />
              </button>
            </div>
            <div className="space-y-3 px-4 pt-3">
              {/* Ringkasan nilai aktif (ikut draft): terbaca jelas tanpa harus
                  membuka tiap dropdown. aria-live supaya perubahan draft diumumkan. */}
              <div data-filter-summary className="rounded-xl border border-ink-700 bg-ink-850 px-3 py-2">
                <p className="text-[11px] font-semibold text-ink-300">Nilai aktif</p>
                <p
                  aria-live="polite"
                  className="mt-0.5 text-[12px] font-medium leading-snug text-ink-100"
                >
                  {panelSummary}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="relative flex min-w-0">
                  <select
                    aria-label="Filter tipe"
                    value={draft.tipe}
                    onChange={(e) => setDraft((d) => ({ ...d, tipe: e.target.value }))}
                    className={selectBase}
                  >
                    <option value="">Semua tipe</option>
                    {TIPE.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                  <SelectChevron />
                </div>
                <div className="relative flex min-w-0">
                  <select
                    aria-label="Filter status"
                    value={draft.status}
                    onChange={(e) => setDraft((d) => ({ ...d, status: e.target.value }))}
                    className={selectBase}
                  >
                    <option value="">Semua status</option>
                    {STATUS.map((s) => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                  <SelectChevron />
                </div>
                <div className="relative col-span-2 flex min-w-0">
                  <select
                    aria-label="Filter genre"
                    value={draft.genre}
                    onChange={(e) => setDraft((d) => ({ ...d, genre: e.target.value }))}
                    className={selectBase}
                  >
                    <option value="">Semua genre</option>
                    {draft.genre && !genreList.some((g) => g.slug === draft.genre) && (
                      <option value={draft.genre}>{draft.genre}</option>
                    )}
                    {genreList.map((g) => (
                      <option key={g.slug} value={g.slug}>
                        {g.name}
                        {sourcesTotal > 0 && g.sources.length < sourcesTotal
                          ? ` (${g.sources.length}/${sourcesTotal})`
                          : ''}
                      </option>
                    ))}
                  </select>
                  <SelectChevron />
                </div>
                {genreStatus === 'loading' && (
                  <p role="status" className="col-span-2 text-xs text-ink-400">Memuat genre…</p>
                )}
                {genreStatus === 'error' && (
                  <div className="col-span-2 flex flex-wrap items-center gap-x-2 text-xs text-ink-300">
                    <p role="status">Gagal memuat genre.</p>
                    <button
                      type="button"
                      onClick={() => {
                        setGenreStatus('loading')
                        setGenreReloadKey((key) => key + 1)
                      }}
                      className="min-h-11 min-w-11 rounded-full px-3 font-semibold text-brand-amber focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
                    >
                      Coba lagi
                    </button>
                  </div>
                )}
              </div>
              <div>
                <p className="mb-1.5 text-[12px] font-semibold text-ink-300">Minimal Chapter</p>
                <div role="group" aria-label="Minimal Chapter" className="grid grid-cols-4 gap-1.5">
                  {MIN_CH_OPTIONS.map((opt) => {
                    const active = draft.min_ch === opt.value
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setDraft((d) => ({ ...d, min_ch: opt.value }))}
                        className={`kh-tap inline-flex min-h-11 min-w-11 touch-manipulation select-none items-center justify-center rounded-full border px-1.5 text-[12px] font-semibold transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber active:scale-[0.97] ${
                          active
                            ? 'border-brand-amber bg-brand-amber text-white'
                            : 'border-ink-800 bg-ink-850 text-ink-300'
                        }`}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={applyFilters}
                  className="touch-manipulation select-none min-h-11 flex-1 rounded-full bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] active:bg-brand-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-active"
                >
                  Terapkan
                </button>
                <button
                  type="button"
                  onClick={resetFilters}
                  className="touch-manipulation select-none min-h-11 flex-1 rounded-full border border-ink-500 bg-ink-850 px-5 py-2.5 text-[13px] font-semibold text-ink-200 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:border-brand-amber [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-100"
                >
                  Reset
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* (chip filter aktif kini menyatu di rail data-chip-rail di atas) */}

      {genreSlug && activeGenre && (
        <p className="mt-2 text-[11.5px] text-ink-500">
          Genre <b className="text-ink-300">{activeGenre.name}</b> menyaring hasil
          dari {activeGenre.sources.length} sumber
          {sourcesTotal > 0 && activeGenre.sources.length < sourcesTotal
            ? ` dari ${sourcesTotal} sumber yang tersedia`
            : ''}
          .
        </p>
      )}

      {/* Riwayat pencarian + kata kunci cepat: HANYA saat input aktif dan belum
          pernah di-submit. Setelah submit, ruangnya dipakai hasil (kartu pertama
          tetap dekat keyboard). */}
      {inputActive && !riwayatDimatikan && !searching && (
        <div data-recent-searches className="mt-2">
          {recent.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11.5px] text-ink-500">Terakhir dicari</span>
              {recent.map((r) => (
                <span
                  key={r}
                  className="inline-flex min-h-11 shrink-0 items-center overflow-hidden rounded-full border border-ink-800 bg-ink-900"
                >
                  <button
                    type="button"
                    onClick={() => commitQuery(r)}
                    className="min-h-11 touch-manipulation select-none px-3 py-1.5 text-[12px] font-medium text-ink-300 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber active:scale-[0.97] [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-100"
                  >
                    {r}
                  </button>
                  <button
                    type="button"
                    aria-label={`Hapus ${r}`}
                    onClick={() => setRecent(forgetRecent(r))}
                    className="grid min-h-11 min-w-11 shrink-0 place-items-center touch-manipulation select-none border-l border-ink-800 text-[14px] leading-none text-ink-500 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-amber active:scale-[0.97] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-850 [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-200"
                  >
                    ×
                  </button>
                </span>
              ))}
              {recent.length > 1 && (
                <button
                  type="button"
                  aria-label="Hapus riwayat pencarian"
                  onClick={() => setRecent(clearRecent())}
                  className="min-h-11 shrink-0 touch-manipulation select-none rounded-full border border-ink-800 px-3 py-1.5 text-[12px] font-medium text-ink-500 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber active:scale-[0.97] [@media(hover:hover)_and_(pointer:fine)]:hover:border-ink-700 [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-300"
                >
                  Hapus riwayat
                </button>
              )}
            </div>
          )}
          {popularGenres.length > 0 && (
            <div className="mt-2">
              <span className="text-[11.5px] text-ink-500">Genre Populer</span>
              {/* Rail bisa digeser; fade kanan menandakan masih ada chip di luar
                  layar (tanpa fade, chip terpotong begitu saja di 360px). */}
              <div className="relative -mx-3 mt-1">
                <div className="flex flex-nowrap items-center gap-1 overflow-x-auto pl-3 pr-8 [scrollbar-width:none]">
                  {popularGenres.map((g) => (
                    <button
                      key={g.slug}
                      type="button"
                      onClick={() => {
                        setFilter('genre', g.slug)
                        setInputActive(false)
                      }}
                      className="inline-flex min-h-11 shrink-0 touch-manipulation select-none items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber active:scale-[0.97]"
                    >
                      <span className="inline-flex h-9 items-center whitespace-nowrap rounded-full border border-ink-800 bg-ink-900 px-2.5 text-[12px] font-medium text-ink-300">
                        {g.name}
                      </span>
                    </button>
                  ))}
                </div>
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-ink-950 via-ink-950/80 to-transparent"
                />
              </div>
            </div>
          )}
        </div>
      )}

      {searching ? (
        <div className="mt-2">
          {/* Skeleton HANYA saat belum ada hasil sama sekali. Saat pindah
              halaman / ganti urutan, hasil lama tetap tampil sampai respons
              baru datang — dulu skeleton menggantikan grid dan sempat
              terbaca seperti "0 hasil". */}
          {loading && results.length === 0 && <SkeletonCards />}
          {/* lane5_microcopy.md:80 (High) — "Pencarian gagal — coba lagi." tanpa error mentah. */}
          {error && (
            <div className="mx-auto max-w-3xl px-4 py-16 text-center lg:max-w-6xl">
              <Empty title="Pencarian gagal" body="Coba lagi." />
              <button
                type="button"
                onClick={() => search.refresh()}
                className="touch-manipulation select-none mt-4 min-h-11 rounded-full bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-active"
              >
                Coba lagi
              </button>
            </div>
          )}
          {!error && (!loading || results.length > 0) && (
            <>
              <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                <p data-search-count className="text-[11.5px] text-ink-500" aria-live="polite">
                  {loading && results.length > 0
                    ? `${results.length} hasil · memperbarui…`
                    : search.completing
                      ? `${results.length} hasil sejauh ini…`
                      : `${results.length} hasil untuk “${query}”${filterSuffix}`}
                  {!search.completing && !loading && sourcesTotal > 1
                    ? ` · dari ${sourcesTotal} sumber`
                    : ''}
                </p>
                {search.completing && (
                  <span
                    data-search-completing
                    role="status"
                    aria-live="polite"
                    className="inline-flex items-center gap-1 rounded-full bg-ink-500/10 px-2 py-0.5 text-[11px] text-ink-400"
                  >
                    <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-ink-400" />
                    Masih mencari di sumber lain
                  </span>
                )}
                {!search.completing && sourcesTotal > 0 && (
                  <SourceSuccessChip
                    ok={Math.max(0, sourcesTotal - Math.max(failedSources, src === null ? deadIds.size : 0))}
                    total={sourcesTotal}
                    warning={
                      !search.completing &&
                      src === null &&
                      Math.max(failedSources, deadIds.size) > failedSources
                    }
                  />
                )}
              </div>
              {results.length === 0 ? (
                search.completing ? (
                  /* Fase 2 masih berjalan dan belum ada satu pun hasil: JANGAN
                     klaim "Tidak ada hasil" — sumber lambat (komiku 5-9 s) bisa
                     belum menjawab. Tampilkan progres, bukan kesimpulan palsu. */
                  <div data-search-progressive className="mx-auto max-w-3xl py-2 lg:max-w-6xl">
                    <SkeletonCards />
                    <p
                      role="status"
                      aria-live="polite"
                      className="mt-3 text-center text-[12px] font-medium text-ink-400"
                    >
                      Masih menunggu sumber lain menjawab… hasil akan muncul di sini.
                    </p>
                  </div>
                ) : (
                <div className="mx-auto max-w-3xl px-4 py-16 text-center lg:max-w-6xl">
                  {selectedSourceDead ? (
                    <>
                      <Empty
                        title={`Sumber ${selectedSourceName} sedang tidak dapat diakses`}
                        body="Coba lagi nanti atau tampilkan komik dari semua sumber."
                      />
                      <div className="mt-4 flex flex-wrap justify-center gap-2">
                        <button
                          type="button"
                          onClick={() => setFilter('source', null)}
                          className="touch-manipulation select-none min-h-11 rounded-full bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2"
                        >
                          Tampilkan semua sumber
                        </button>
                        <button
                          type="button"
                          onClick={() => commitQuery('')}
                          className="min-h-11 touch-manipulation select-none rounded-full border border-ink-700 px-5 py-2.5 text-[13px] font-semibold text-ink-300 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 active:scale-[0.97] [@media(hover:hover)_and_(pointer:fine)]:hover:border-brand-amber [@media(hover:hover)_and_(pointer:fine)]:hover:text-brand-amber"
                        >
                          Bersihkan pencarian
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <Empty
                        title="Tidak ada hasil"
                        body={`Tidak menemukan apa pun untuk “${query}”.`}
                      />
                      <div className="mt-4 flex flex-wrap justify-center gap-2">
                        <button
                          type="button"
                          onClick={() => commitQuery('')}
                          className="min-h-11 touch-manipulation select-none rounded-full border border-ink-700 px-5 py-2.5 text-[13px] font-semibold text-ink-300 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 active:scale-[0.97] [@media(hover:hover)_and_(pointer:fine)]:hover:border-brand-amber [@media(hover:hover)_and_(pointer:fine)]:hover:text-brand-amber"
                        >
                          Bersihkan pencarian
                        </button>
                        {filtered && (
                          <button
                            type="button"
                            onClick={resetFilters}
                            className="touch-manipulation select-none min-h-11 rounded-full bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2"
                          >
                            Reset filter
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
                )
              ) : (
                /* pb-…: `main` sudah punya pb-7.5rem, tapi kartu terakhir di
                   grid 2 kolom + BottomNav (fixed inset-x-4 bottom-3) masih
                   bisa saling menutup di HP; tambahan ini clearance aman. */
                <div className="search-results-fade pb-36 pb-[calc(6rem+env(safe-area-inset-bottom))]">
                  <ResultGrid items={results} />
                </div>
              )}

              {(minCh !== null || status === COMPLETED_STATUS) && results.length < 6 && (
                <LowResultNote
                  count={results.length}
                  hasMore={search.hasMore}
                  onNext={() => setPage((p) => p + 1)}
                  onRelax={() => setFilter('min_ch', null)}
                />
              )}

              {results.length > 0 && (
                /* pb-…: clearance BottomNav (fixed) supaya tombol halaman dan
                   kartu terakhir tidak pernah tertutup di HP. */
                <div className="mt-5 flex items-center justify-between pb-36 pb-[calc(6rem+env(safe-area-inset-bottom))]">
                  <button
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="touch-manipulation select-none min-h-11 min-w-11 rounded-lg border border-ink-700 px-3.5 py-2 text-[13px] font-medium text-ink-300 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] active:bg-ink-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber disabled:opacity-40"
                  >
                    Sebelumnya
                  </button>
                  <span className="text-[12px] text-ink-500">Halaman {page}</span>
                  <button
                    disabled={!search.hasMore}
                    onClick={() => setPage((p) => p + 1)}
                    className="touch-manipulation select-none min-h-11 min-w-11 rounded-lg border border-ink-700 px-3.5 py-2 text-[13px] font-medium text-ink-300 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] active:bg-ink-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber disabled:opacity-40"
                  >
                    Berikutnya
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="mt-5">
          {listLoading && <SkeletonCards />}
          {/* lane5_microcopy.md:81 (High) — "Gagal memuat daftar — coba lagi." tanpa error mentah. */}
          {listError && (
            <div className="mx-auto max-w-3xl px-4 py-16 text-center lg:max-w-6xl">
              <Empty title="Gagal memuat daftar" body="Coba lagi." />
              <button
                type="button"
                onClick={() => {
                  deleteExploreCache(exploreKey)
                  setListReloadKey((k) => k + 1)
                }}
                className="touch-manipulation select-none mt-4 min-h-11 rounded-full bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-active"
              >
                Coba lagi
              </button>
            </div>
          )}
          {!listLoading && !listError && (
            <>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <p className="text-[12px] text-ink-500" data-search-count>
                  {items.length} komik{filterSuffix}
                  {listSourcesTotal > 1 ? ` · dari ${listSourcesTotal} sumber` : ''}
                </p>
                {listSourcesTotal > 0 && (
                  <SourceSuccessChip
                    ok={effectiveOk}
                    total={listSourcesTotal}
                    warning={effectiveOk < listSourcesTotal}
                  />
                )}
              </div>
              {items.length === 0 ? (
                <div className="mx-auto max-w-3xl px-4 py-16 text-center lg:max-w-6xl">
                  {selectedSourceDead ? (
                    <>
                      <Empty
                        title={`Sumber ${selectedSourceName} sedang tidak dapat diakses`}
                        body="Coba lagi nanti atau tampilkan komik dari semua sumber."
                      />
                      <button
                        type="button"
                        onClick={() => setFilter('source', null)}
                        className="touch-manipulation select-none mt-4 min-h-11 rounded-full bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2"
                      >
                        Tampilkan semua sumber
                      </button>
                    </>
                  ) : (
                    <>
                      <Empty
                        title="Tidak ada hasil"
                        body="Belum ada komik yang cocok dengan filter ini."
                      />
                      {filtered && (
                        <button
                          type="button"
                          onClick={resetFilters}
                          className="touch-manipulation select-none mt-4 min-h-11 rounded-full bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2"
                        >
                          Reset filter
                        </button>
                      )}
                    </>
                  )}
                </div>
              ) : (
                <div className="search-results-fade">
                  <ResultGrid items={items} />
                </div>
              )}

              <div ref={loadMoreRef} className="mt-5 flex flex-col items-center gap-2">
                {moreError && <p role="status" className="text-sm text-ink-300">Gagal memuat komik berikutnya.</p>}
                {hasMore && items.length > 0 && (
                  <button
                    type="button"
                    disabled={more}
                    onClick={loadMore}
                    className="touch-manipulation select-none min-h-11 rounded-full border border-ink-700 px-5 py-2.5 text-[13px] font-medium text-ink-300 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:border-brand-amber [@media(hover:hover)_and_(pointer:fine)]:hover:text-brand-amber disabled:opacity-40"
                  >
                    {more ? 'Memuat…' : moreError ? 'Coba lagi' : 'Muat lebih'}
                  </button>
                )}
                <span aria-live="polite" className="sr-only">
                  {more ? 'Memuat komik berikutnya…' : hasMore && !moreError ? 'Gulir untuk memuat komik berikutnya' : ''}
                </span>
              </div>
              {(minCh !== null || status === COMPLETED_STATUS) && items.length < 6 && (
                <LowResultNote
                  count={items.length}
                  hasMore={hasMore && !moreError}
                  busy={more}
                  onNext={loadMore}
                  onRelax={() => setFilter('min_ch', null)}
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Catatan tenang saat filter ketat menyisakan sedikit judul. Bukan error:
 * user bisa lanjut halaman atau menurunkan batas chapter dengan satu ketukan.
 */
function LowResultNote({
  count,
  hasMore,
  busy = false,
  onNext,
  onRelax,
}: {
  count: number
  hasMore: boolean
  busy?: boolean
  onNext: () => void
  onRelax: () => void
}) {
  return (
    <div data-low-result className="mt-3 rounded-xl border border-ink-800 bg-ink-900 px-3 py-2.5">
      <p className="text-[12px] text-ink-400">Menampilkan {count} judul di halaman ini</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {hasMore && (
          <button
            type="button"
            disabled={busy}
            onClick={onNext}
            className="touch-manipulation select-none kh-tap min-h-11 rounded-full border border-ink-700 px-4 py-2 text-[12px] font-semibold text-ink-300 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber disabled:opacity-40"
          >
            Muat halaman berikutnya
          </button>
        )}
        <button
          type="button"
          onClick={onRelax}
          className="touch-manipulation select-none kh-tap min-h-11 rounded-full px-4 py-2 text-[12px] font-semibold text-ink-400 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-200"
        >
          Longgarkan filter
        </button>
      </div>
    </div>
  )
}

/** Salin filter aktif dari URL ke bentuk nilai panel (tanpa referensi params). */
function cloneFilters(params: URLSearchParams): SearchReturnState['filter'] {
  return {
    source: params.get('source') ?? 'semua',
    sort: params.get('sort') ?? 'terbaru',
    tipe: params.get('tipe') ?? '',
    status: params.get('status') ?? '',
    genre: params.get('genre') ?? '',
    min_ch: params.get('min_ch') ?? '',
  }
}

/** Bandingkan filter state navigasi dengan filter URL terkini. */
function filtersEqual(a: SearchReturnState['filter'], b: SearchReturnState['filter']): boolean {
  return (
    a.source === b.source &&
    a.sort === b.sort &&
    a.tipe === b.tipe &&
    a.status === b.status &&
    a.genre === b.genre &&
    (a.min_ch ?? '') === (b.min_ch ?? '')
  )
}

/**
 * Hasil pencarian: 2 kolom kartu vertikal (≈2×2 per viewport HP). Wrapper
 * mengubah `MangaCard compact` jadi kartu atas-bawah tanpa duplikat DOM;
 * cover tetap 2:3, judul 2 baris, dan `data-search-results` tetap dipakai
 * delegasi "Kembali". Di layar lebar grid tetap 2 kolom supaya baris tidak
 * terlalu panjang.
 */
function ResultGrid({ items }: { items: Manga[] }) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5 lg:gap-4 [&>ul]:contents [&>ul>li]:min-w-0 [&>ul>li>a]:relative [&>ul>li>a]:block [&>ul>li>a>div:first-child]:w-full [&>ul>li>a>div:last-child]:mt-1.5 [&>ul>li>a>div:last-child>p:first-child]:text-[12.5px] [&>ul>li>a>div:last-child>p.font-bold]:absolute [&>ul>li>a>div:last-child>p.font-bold]:left-1 [&>ul>li>a>div:last-child>p.font-bold]:top-1 [&>ul>li>a>div:last-child>p.font-bold]:z-10 [&>ul>li>a>div:last-child>p.font-bold]:m-0 [&>ul>li>a>div:last-child>p.font-bold]:max-w-[calc(100%-3rem)] [&>ul>li>a>div:last-child>p.font-bold]:truncate [&>ul>li>a>div:last-child>p.font-bold]:rounded [&>ul>li>a>div:last-child>p.font-bold]:bg-black/70 [&>ul>li>a>div:last-child>p.font-bold]:px-1.5 [&>ul>li>a>div:last-child>p.font-bold]:py-0.5 [&>ul>li>a>div:last-child>p.font-bold]:text-white">
      <ul data-search-results className="flex flex-col gap-2">
        {items.map((m) => (
          <li
            key={m.id}
            style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 240px' }}
          >
            <MangaCard manga={m} compact />
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Skeleton mengikuti grid 2 kolom supaya layout HP tidak melompat saat data masuk. */
function SkeletonCards() {
  return (
    <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5 lg:gap-4" aria-hidden="true">
      {Array.from({ length: 6 }).map((_, i) => (
        <li
          key={i}
          className="animate-pulse rounded-xl border border-ink-800 bg-ink-900 p-2"
        >
          <span className="block aspect-[2/3] w-full rounded-xl bg-ink-850" />
          <span className="mt-1.5 block space-y-1.5 py-0.5">
            <span className="block h-3 w-4/5 rounded bg-ink-850" />
            <span className="block h-3 w-1/2 rounded bg-ink-850" />
          </span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Chip ringkas sumber yang MENJAWAB — pengganti banner "⚠ n/5 sumber gagal
 * dimuat". User ingin kabar baik yang ditampilkan, bukan kabar buruk. Warna &
 * bentuknya meniru pill kesehatan sumber di TopBar supaya bahasa visualnya sama.
 *
 * Label memakai "menjawab", BUKAN "berhasil": angka ini dihitung dari
 * `sources_total - failed_sources`, jadi ia hanya membuktikan sumber mana yang
 * menjawab request — bukan bahwa sumber itu sehat. Dulu labelnya "N dari M
 * sumber berhasil" (n/5 sumber berhasil), yang bisa terbaca bertentangan dengan
 * SourceHealthBadge di TopBar saat sebuah sumber menjawab tapi lambat/degraded.
 */
function SourceSuccessChip({ ok, total, warning = false }: { ok: number; total: number; warning?: boolean }) {
  // `total` datang dari server (`sources_total`), bukan konstanta di web:
  // tambah sumber ke-N di Rust dan chip ini tetap benar tanpa disentuh.
  const label = total > 0 ? `${ok}/${total} sumber menjawab` : `${ok} sumber menjawab`
  return (
    <span
      data-source-failed={warning ? 'warning' : ''}
      role="status"
      aria-label={label}
      title={label}
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold ring-1 ${
        warning
          ? 'bg-amber-500/12 text-amber-600 ring-amber-500/30 dark:text-amber-400'
          : 'bg-healthy/12 text-healthy ring-healthy/30'
      }`}
    >
      {warning ? <span aria-hidden="true">!</span> : <span aria-hidden="true">✓</span>}
      {label}
    </span>
  )
}

/** Fokus tidak keluar dari sheet filter saat Tab/Shift+Tab. */
function trapFocus(e: React.KeyboardEvent<HTMLElement>) {
  if (e.key !== 'Tab') return
  const root = e.currentTarget
  const focusables = Array.from(
    root.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => !el.hasAttribute('disabled') && el.offsetParent !== null)
  if (focusables.length === 0) {
    e.preventDefault()
    return
  }
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  if (e.shiftKey && (document.activeElement === first || document.activeElement === root)) {
    e.preventDefault()
    last.focus()
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault()
    first.focus()
  }
}
