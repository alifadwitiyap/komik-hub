import { coverWidth, imgSrc, imgUrl } from '../imgUrl'
import { isEffectiveHemat, subscribeNetworkMode } from '../networkMode'
import { Children, lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { Link } from 'react-router-dom'
import { api, coverOf, thumbOf, toMangaCard, unifiedApi } from '../api'
import type { Homepage, HomeSection, Manga } from '../types'
import { createPrefetchHandlers } from '../prefetch'
import { normalizeScore } from '../score'
import { Empty } from '../App'
import SourceBadge, { sourceLabel } from '../components/SourceBadge'
import HeartButton from '../components/HeartButton'
import { IconPlaySolid, IconBookHeart } from '../icons'
import ContinueReading from '../components/ContinueReading'
import UpdateQueueStrip from '../components/UpdateQueueStrip'
import { useProgress } from '../hooks/useProgress'
import { seedSourceHealth } from '../hooks/useSourceHealth'

const QuickActionSheet = lazy(() => import('../components/QuickActionSheet'))
// Chunk berat (~15 KB) ini hanya dibutuhkan sticky resume bar setelah user
// menggulir >1 viewport. Jangan pernah mengimpornya secara eager di Home.
const HomeResumeBar = lazy(() => import('../components/HomeResumeBar'))
const LONG_PRESS_MS = 350
const LONG_PRESS_SLOP_PX = 10

/** `isHematNetwork` / `effectiveCoverWidth` dihapus: Home sekarang memakai
 *  `isEffectiveHemat()` dari `networkMode.ts` dan `coverWidth()` dari
 *  `imgUrl.ts` — satu sumber kebenaran untuk semua modul. */

/** Status jaringan reaktif: auto-hemat bisa menyala saat baca di tab lain. */
function useEffectiveHemat(): boolean {
  const [hemat, setHemat] = useState(isEffectiveHemat)
  useEffect(() => subscribeNetworkMode(() => setHemat(isEffectiveHemat())), [])
  return hemat
}

/**
 * Beranda: urutan replika Komiku+ v2.3.0 Home (fragment_home) tapi KONTEN
 * gabungan 5 sumber (unified):
 *   (a) backdrop carousel  → unifiedApi.popular(1) (item_index_backdrop)
 *   (b) Lanjut membaca      → ContinueReading (item_index_history), DI ATAS carousel
 *   (d) Populer (semua sumber)      → unifiedApi.popular(1)
 *   (e) Update terbaru (semua sumber) → unifiedApi.latest(1)
 *   (f) Pilihan Komiku      → seksi komiku lama (api.homepage) diringkas
 * Gagal fetch unified → seksi itu disembunyikan (pola sama seperti latest).
 */
export default function Home() {
  const [data, setData] = useState<Homepage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [pull, setPull] = useState(0)
  const [reloadKey, setReloadKey] = useState(0)
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const [legacyPending, setLegacyPending] = useState(true)
  const [unifiedPending, setUnifiedPending] = useState(true)
  const [unifiedFailed, setUnifiedFailed] = useState(false)
  const touchY = useRef(0)
  const hemat = useEffectiveHemat()

  useEffect(() => {
    const sync = () => setOnline(typeof navigator === 'undefined' || navigator.onLine !== false)
    window.addEventListener('online', sync)
    window.addEventListener('offline', sync)
    return () => {
      window.removeEventListener('online', sync)
      window.removeEventListener('offline', sync)
    }
  }, [])

  // Muncul hanya setelah pengguna menggulir lebih dari 1 viewport. Observer
  // pada sentinel 100dvh menggantikan listener scroll yang membaca scrollY +
  // innerHeight pada setiap event (layout read => thrashing). Fallback untuk
  // browser tanpa IntersectionObserver tetap memakai listener pasif.
  const [deepScroll, setDeepScroll] = useState(false)
  const deepSentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const target = deepSentinelRef.current
    if (!target) return
    if (typeof IntersectionObserver === 'undefined') {
      const check = () => setDeepScroll(window.scrollY > window.innerHeight)
      check()
      window.addEventListener('scroll', check, { passive: true })
      return () => window.removeEventListener('scroll', check)
    }
    // Sentinel Tinggi 1px di 100dvh: tidak intersecting berarti scroll sudah
    // melewati satu viewport. Observer hanya memberi callback saat lewat gate.
    const io = new IntersectionObserver(
      ([entry]) => setDeepScroll(!entry.isIntersecting && entry.boundingClientRect.bottom <= 0),
      { threshold: 0 },
    )
    io.observe(target)
    return () => io.disconnect()
  }, [])

  const load = (sig?: AbortSignal) =>
    api.homepage(sig)
      .then((v) => {
        if (sig?.aborted) return
        setError(null)
        setRefreshFailed(false)
        setData(v)
      })
      .catch((e: Error) => {
        if (e.name !== 'AbortError') {
          setError(e.message)
          setRefreshFailed(true)
        }
      })

  // Kartu untuk (a) backdrop carousel + (d) section "Populer" — SATU fetch
  // popular(1) dipakai dua tempat (app juga memakai satu respons populer).
  const [popular, setPopular] = useState<Manga[] | null>(null)
  // "Update terbaru (semua sumber)" — seksi tambahan fleksibel: gagal fetch
  // (route unified belum siap) cukup membuat seksi ini tidak muncul, seksi
  // Komiku di atasnya tetap utuh.
  const [latest, setLatest] = useState<Manga[] | null>(null)

  useEffect(() => {
    const ctrl = new AbortController()
    setLegacyPending(!hemat)
    setUnifiedPending(true)
    setUnifiedFailed(false)
    // "Pilihan Komiku" (bawah) sengaja ditunda: jangan pernah merebut 6
    // koneksi mobile dari hero/popular/latest saat startup. Mulai setelah
    // feed above-the-fold selesai (atau paling lambat 120ms).
    let legacyTimer: ReturnType<typeof setTimeout> | null = null
    let legacyStarted = false
    const startLegacy = () => {
      if (legacyStarted || ctrl.signal.aborted) return
      legacyStarted = true
      if (legacyTimer !== null) {
        clearTimeout(legacyTimer)
        legacyTimer = null
      }
      // Mode hemat/slow: lewati /api/homepage sepenuhnya. Hanya unified home
      // (+ fallback popular/latest) yang dijalankan, jadi tidak ada request
      // legacy yang merebut koneksi saat jaringan jelek.
      if (!hemat && !ctrl.signal.aborted) {
        void load(ctrl.signal).finally(() => {
          if (!ctrl.signal.aborted) setLegacyPending(false)
        })
      }
    }
    if (!hemat) legacyTimer = setTimeout(startLegacy, 120)

    // Satu round-trip untuk popular + latest + health, langsung dari feed
    // warmer server. Fallback ke endpoint terpisah bila server lama/404.
    let aggDone = false
    const fallback = () => {
      if (ctrl.signal.aborted || aggDone) return
      aggDone = true
      return Promise.allSettled([
        unifiedApi.popular(1, ctrl.signal).then((r) => {
          if (!ctrl.signal.aborted) setPopular(r.items.map(toMangaCard))
        }),
        unifiedApi.latest(1, ctrl.signal).then((r) => {
          if (!ctrl.signal.aborted) setLatest(r.items.map(toMangaCard).filter((m) => Boolean(m.cover)))
        }),
      ]).then((results) => {
        if (!ctrl.signal.aborted) setUnifiedFailed(results.some((result) => result.status === 'rejected'))
      })
    }
    unifiedApi
      .home(ctrl.signal)
      .then((r) => {
        if (ctrl.signal.aborted) return
        aggDone = true
        setPopular(r.popular.items.map(toMangaCard))
        setLatest(r.latest.items.map(toMangaCard).filter((m) => Boolean(m.cover)))
        if (r.health) seedSourceHealth(r.health)
      })
      .catch(fallback)
      .finally(() => {
        startLegacy()
        if (!ctrl.signal.aborted) setUnifiedPending(false)
      })
    return () => {
      ctrl.abort()
      if (legacyTimer !== null) clearTimeout(legacyTimer)
    }
  }, [reloadKey, hemat])

  // SwipeRefresh replika: tarik dari atas saat scroll sudah di puncak
  const onTouchStart = (e: React.TouchEvent) => {
    if (window.scrollY <= 0) touchY.current = e.touches[0].clientY
  }
  const onTouchMove = (e: React.TouchEvent) => {
    if (!touchY.current || refreshing) return
    const dy = e.touches[0].clientY - touchY.current
    if (dy > 0 && window.scrollY <= 0) setPull(Math.min(dy * 0.4, 90))
  }
  const onTouchEnd = () => {
    if (pull > 55 && !refreshing) {
      setRefreshing(true)
      load().finally(() => {
        setRefreshing(false)
        setPull(0)
      })
    } else {
      setPull(0)
    }
    touchY.current = 0
  }

  // Feeds tidak boleh menahan CTA resume: returning user bisa 1-tap lanjut
  // baca pada paint pertama (<100 ms) walau jaringan lambat. Karena itu
  // <UpdateQueueStrip/> + <ContinueReading/> dipasang DI ATAS gate spinner,
  // bukan di bawahnya. Urutan ContinueReading → BackdropCarousel tetap
  // dipertahankan (di-assert audit2HomeSearch.test.ts).
  const retryCached = () => {
    setError(null)
    setRefreshFailed(false)
    setReloadKey((k) => k + 1)
  }

  const sections = Object.entries((data ?? {}) as Homepage)
    .filter(([k, v]) => k !== 'success' && typeof v === 'object' && v && 'data' in v)
    .map(([k, v]) => ({ key: k, ...(v as HomeSection) }))
    .filter((s) => s.data.length > 0)
  const hasFeed = sections.length > 0 || Boolean(popular?.length || latest?.length)
  const feedsPending = legacyPending || unifiedPending
  const feedsLoading = !hasFeed && feedsPending
  const feedsFailed = !hasFeed && !feedsPending && (Boolean(error) || unifiedFailed || !online)
  const showCachedBanner = hasFeed && (Boolean(error) || unifiedFailed || refreshFailed || !online)

  // (f) "Pilihan Komiku": dari seksi komiku lama, dipotong 12 kartu supaya
  // tidak menguasai beranda. Unik per id, urutan sesuai tiap seksi homepage.
  const komikuChoice = Array.from(
    new Map(
      sections
        .flatMap((s) => s.data)
        .map((m) => [m.id, m] as const),
    ).values(),
  ).slice(0, 12)

  // Ambil 2 item populer pertama yang punya cover valid. Fallback ke seksi
  // komiku kalau unified mati — carousel tak pernah kosong.
  const featured = (popular ?? [])
    .filter((m) => Boolean(coverOf(m)))
    .slice(0, 2)
  if (featured.length === 0) featured.push(...(sections[0]?.data.slice(0, 2) ?? []))

  const featuredIds = new Set(
    featured.map((m) => (m.id !== '' && m.id != null ? String(m.id) : '')).filter(Boolean),
  )
  const featuredHandles = new Set(featured.map((m) => m.handle ?? '').filter(Boolean))
  const featuredTitleKeys = new Set(featured.map((m) => m.title_key ?? '').filter(Boolean))
  const filteredPopular = (popular ?? []).filter(
    (m) =>
      !(m.id !== '' && m.id != null && featuredIds.has(String(m.id))) &&
      !(m.handle && featuredHandles.has(m.handle)) &&
      !(m.title_key && featuredTitleKeys.has(m.title_key)),
  )
  const popularItems =
    popular && filteredPopular.length >= 4 ? filteredPopular : popular

  // Bila ada riwayat, "Lanjut membaca" tampil paling atas (tepat di bawah
  // header) supaya pembaca yang kembali bisa langsung melanjutkan bacaan.
  return (
    <div
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      className="relative"
    >
      <h1 className="sr-only">Komik Hub</h1>
      {/* indikator tarik-untuk-refresh */}
      {(pull > 10 || refreshing) && (
        <div
          className="flex justify-center overflow-hidden transition-[height] duration-200"
          style={{ height: refreshing ? 48 : pull }}
        >
          <span
            className={`mt-3 size-5 rounded-full border-2 border-ink-300 border-t-brand-amber ${
              refreshing ? 'animate-spin' : ''
            }`}
          />
        </div>
      )}

      {/* Refresh gagal tapi feed tersimpan masih tampil: banner ringan,
          non-blocking. Bukan layar error penuh (CTA resume tetap di atas). */}
      {showCachedBanner && (
        <div
          role="status"
          className="mx-4 mt-3 flex items-center justify-between gap-2 rounded-xl border border-ink-800 bg-ink-900 px-3 py-2 text-[12px] text-ink-300"
        >
          <span>Menampilkan data tersimpan · Coba lagi</span>
          <button
            type="button"
            onClick={retryCached}
            className="min-h-11 shrink-0 rounded-full px-3 font-bold text-brand-amber focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            Coba lagi
          </button>
        </div>
      )}

      <UpdateQueueStrip />

      {/* "Lanjut membaca" tampil langsung di bawah header agar pembaca bisa
          segera lanjut — lebih dekat daripada carousel atau pintasan. */}
      <ContinueReading />

      {/* Feed masih dimuat / gagal: pesan tampil DI BAWAH CTA resume supaya
          pengguna yang kembali tetap bisa 1-tap lanjut baca pada paint pertama. */}
      {feedsLoading && (
        <div role="status" className="mx-auto max-w-3xl px-4 pt-4 lg:max-w-6xl">
          <span className="sr-only">Memuat beranda…</span>
          <div aria-hidden="true" className="mb-2 h-4 w-32 rounded bg-ink-850" />
          <div aria-hidden="true" className="h-[190px] rounded-xl bg-ink-850 sm:h-[230px]" />
          <div aria-hidden="true" className="h-11 lg:hidden" />
        </div>
      )}
      {!hasFeed && !feedsPending && !feedsFailed && <Empty title="Belum ada komik" body="Periksa lagi nanti." />}
      {feedsFailed && (
        <Empty
          title="Gagal memuat beranda"
          body="Coba lagi."
          action={
            <button
              type="button"
              onClick={retryCached}
              className="min-h-11 rounded-full bg-brand-amber px-5 py-2.5 text-[13px] font-bold text-white transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-amber-soft"
            >
              Coba lagi
            </button>
          }
        />
      )}

      {featured.length > 0 && <BackdropCarousel items={featured} />}

      {/* Reservasi ringan: selama feed unified masih dimuat, wadah seksi diberi
          min-h setinggi satu rail (~kartu 280px + header). Tanpa ini seksi
          pertama yang masuk mendorong seluruh konten di bawahnya turun
          sekaligus (CLS besar); dengan reservasi, sebagian besar pergeseran
          sudah "dibayar" sebelum data tiba. */}
      <div
        className={`mx-auto max-w-3xl pb-2 lg:max-w-6xl ${
          feedsPending ? 'min-h-[22rem]' : ''
        }`}
      >
        {/* (d) Populer (semua sumber) */}
        {popularItems && popularItems.length > 0 && (
          <Section id="populer" title="Populer (semua sumber)" moreHref="/cari">
            {popularItems.map((m) => (
              <MangaCard key={`pop-${m.id}`} manga={m} />
            ))}
          </Section>
        )}

        {/* (e) Update terbaru (semua sumber) */}
        {latest && latest.length > 0 && (
          <Section id="terbaru" title="Update terbaru (semua sumber)" moreHref="/cari?sort=terbaru">
            {latest.map((m) => (
              <MangaCard key={`new-${m.id}`} manga={m} hideIfNoCover />
            ))}
          </Section>
        )}

        {/* (f) Pilihan Komiku: komiku lama diringkas jadi SATU seksi (isinya
            HOT/Update Rekomendasi/Trending dari homepage legacy, 12 kartu). */}
        {komikuChoice.length > 0 && (
          <Section id="pilihan-komiku" title="Pilihan Komiku">
            {komikuChoice.map((m) => (
              <MangaCard key={`kom-${m.id}`} manga={m} />
            ))}
          </Section>
        )}
      </div>

      {/* Sentinel 1px tepat di 100dvh: IntersectionObserver menggantikan
          layout-read pada setiap event scroll. Ringan & tidak terlihat. */}
      <div ref={deepSentinelRef} aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-[100dvh] h-px" />

      {/* Sticky mini-bar resume satu tangan: chunk hook `useMarathonMemory` (~15 KB)
          baru dimuat saat deepScroll, bukan di initial bundle Home. */}
      {deepScroll && (
        <Suspense fallback={null}>
          <HomeResumeBar deepScroll={deepScroll} />
        </Suspense>
      )}

    </div>
  )
}

/**
 * Backdrop carousel (item_index_backdrop): sampul full-bleed di wadah
 * rounded-xl (tanpa celah abu-abu), scrim gelap 85% di bawah untuk
 * judul/tipe/chapter. Auto-advance 4s + dots + scroll-snap; target 44px.
 */
/** Carousel eager: pakai proxy same-origin (lebih ringan & bisa di-cache SW),
 *  jatuh ke CDN asli kalau proxy gagal, baru teks kalau keduanya gagal. */
function CarouselImage({
  src,
  fallbackSrc,
  title,
  eager = false,
}: {
  src: string
  fallbackSrc: string
  title: string
  eager?: boolean
}) {
  const [failed, setFailed] = useState(false)
  const [current, setCurrent] = useState(src)
  useEffect(() => {
    setCurrent(src)
    setFailed(false)
  }, [src])
  const onError = () => {
    if (!failed && fallbackSrc && current !== fallbackSrc) {
      setCurrent(fallbackSrc)
    } else {
      setFailed(true)
    }
  }
  if (failed) {
    return (
      <span className="absolute inset-0 grid place-items-center px-4 text-center font-display text-[15px] font-semibold text-ink-300">
        {title}
      </span>
    )
  }
  return (
    <img
      referrerPolicy="no-referrer"
      src={current}
      alt=""
      width={640}
      height={480}
      role="presentation"
      aria-hidden="true"
      className="size-full object-cover"
      loading={eager ? 'eager' : 'lazy'}
      fetchPriority={eager ? 'high' : 'auto'}
      decoding="async"
      onError={onError}
    />
  )
}

function BackdropCarousel({ items }: { items: Manga[] }) {
  const [idx, setIdx] = useState(0)
  // autoplay = izin putar otomatis; jeda/henti user mematikannya permanen.
  const [autoplay, setAutoplay] = useState(true)
  const [tabHidden, setTabHidden] = useState(() => document.hidden)
  const [focusInside, setFocusInside] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  // Gate fokus harus mencakup dot + tombol jeda (sibling di luar track).
  const wrapperRef = useRef<HTMLDivElement>(null)
  // Indeks terkini untuk interval autoplay. Interval sengaja TIDAK memakai
  // `setIdx(i => …)` karena efek samping (scroll track) tidak boleh terjadi di
  // dalam updater state — updater bisa dipanggil dua kali (StrictMode).
  const idxRef = useRef(0)

  useEffect(() => {
    const sync = () => setTabHidden(document.hidden)
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])

  /** Geser track ke kartu `i` memakai posisi nyata elemen anak. */
  const goTo = useCallback(
    (i: number) => {
      const el = scrollRef.current
      if (!el) return
      const target = Math.min(Math.max(i, 0), Math.max(items.length - 1, 0))
      // Pitch = posisi kartu sebenarnya, bukan `clientWidth * 0.94` (tebakan
      // itu mengabaikan gap 10px dan menyisakan ~25px slide sebelumnya).
      const card = el.children[target] as HTMLElement | undefined
      const left = card ? Math.max(0, card.offsetLeft - el.offsetLeft) : 0
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      el.scrollTo({ left, behavior: reduce ? 'auto' : 'smooth' })
      idxRef.current = target
      setIdx(target)
    },
    [items.length],
  )

  // Putar otomatis 4s HANYA saat tab terlihat, tak ada fokus di carousel, dan
  // OS tidak meminta reduced-motion. Interaksi user (sentuhan, klik dot, jeda)
  // mematikan autoplay sampai tombol Lanjutkan dipencet (WCAG 2.2.2 / 3.2.5).
  useEffect(() => {
    if (items.length <= 1 || !autoplay || tabHidden || focusInside) return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (mq.matches) return
    const t = setInterval(() => {
      // Setelan OS / visibilitas bisa berubah saat halaman terbuka.
      if (mq.matches || document.hidden || window.matchMedia('(min-width: 1024px)').matches) return
      if (wrapperRef.current?.contains(document.activeElement)) return
      // Wajib lewat goTo: `setIdx` saja memindahkan dot aktif tanpa
      // menggeser track, jadi gambar hero tidak pernah berganti.
      goTo((idxRef.current + 1) % items.length)
    }, 4000)
    return () => clearInterval(t)
  }, [items.length, autoplay, tabHidden, focusInside, goTo])

  return (
    <div
      ref={wrapperRef}
      className="relative mx-auto max-w-3xl px-4 pt-4 lg:max-w-6xl"
      onFocusCapture={() => setFocusInside(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusInside(false)
      }}
    >
      <div className="mb-2 flex items-center gap-3"><span className="h-px w-6 bg-brand" /><span className="text-[11px] font-bold uppercase tracking-[0.12em] text-ink-500">Pilihan untuk dibaca</span></div>
      <div
        ref={scrollRef}
        className="no-bar flex snap-x snap-proximity gap-2.5 overflow-x-auto rounded-xl lg:overflow-hidden lg:after:hidden after:block after:w-[calc(6%-0.625rem)] after:shrink-0 after:content-['']"
        onPointerDownCapture={() => setAutoplay(false)}
        onScroll={(e) => {
          const el = e.currentTarget
          // Indeks = anak terdekat ke tepi kiri track (bukan pembagian lebar
          // tebakan), supaya dot tetap sinkron dengan kartu yang terlihat.
          let best = 0
          let bestDist = Infinity
          for (let i = 0; i < el.children.length; i++) {
            const card = el.children[i] as HTMLElement
            const dist = Math.abs(card.offsetLeft - el.offsetLeft - el.scrollLeft)
            if (dist < bestDist) {
              bestDist = dist
              best = i
            }
          }
          const next = Math.min(Math.max(best, 0), items.length - 1)
          idxRef.current = next
          setIdx(next)
        }}
      >
        {items.map((m, i) => {
          const img = coverOf(m)
          const label = chapterLabel(m)
          const subtitle = [m.tipe?.[0], label ?? m.other?.[0]].filter(Boolean).join(' · ') || 'Manga'
          return (
            <Link
              key={m.id}
              to={m.handle ? `/manga/${m.handle}` : `/manga/${m.id}`}
              className={`group relative w-[94%] shrink-0 snap-start overflow-hidden rounded-xl border border-ink-800 transition-[transform,border-color] duration-150 ease-[var(--ease-out)] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand motion-reduce:transition-none lg:w-[calc((100%-0.625rem)/2)] [@media(hover:hover)_and_(pointer:fine)]:hover:border-brand ${i > 1 ? 'lg:hidden' : ''}`}
            >
              <div className="flex h-[190px] overflow-hidden bg-brand/8 dark:bg-brand/15 sm:h-[230px]">
                <div className="relative h-full w-[36%] shrink-0 overflow-hidden bg-ink-850 sm:aspect-[2/3] sm:w-auto">
                  {img ? (
                    <CarouselImage src={imgSrc(img, coverWidth(640))} fallbackSrc={imgUrl(img)} title={m.title} eager={i === 0} />
                  ) : (
                    <span className="grid size-full place-items-center p-3 text-center text-xs text-ink-500">{m.title}</span>
                  )}
                </div>
                <div className="flex min-w-0 flex-1 flex-col justify-end p-4 sm:p-7">
                  <p className="mb-auto text-[11px] font-bold uppercase tracking-[0.1em] text-brand">{sourceLabel(m.source ?? 'komiku')}</p>
                  <p className="line-clamp-2 font-display text-[18px] font-bold leading-tight text-ink-100 sm:text-[28px]">{m.title}</p>
                  <p className="mt-2 line-clamp-1 text-[12px] font-bold text-ink-400">{subtitle}</p>
                  <span className="mt-3 text-[12px] font-bold text-brand underline-offset-4 group-hover:underline">Lihat komik →</span>
                </div>
              </div>
            </Link>
          )
        })}
      </div>
      {/* kontrol jeda/putar otomatis */}
      {items.length > 1 && (
        <button
          type="button"
          onClick={() => setAutoplay((a) => !a)}
          aria-label={autoplay ? 'Jeda putar otomatis' : 'Lanjutkan putar otomatis'}
          aria-pressed={!autoplay}
          className="absolute right-4 top-0 grid size-11 lg:hidden place-items-center rounded-full bg-ink-850 text-ink-300 transition-colors active:scale-[0.97] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/70"
        >
          {autoplay ? <IconPause className="size-3.5" /> : <IconPlaySolid className="size-3.5" />}
        </button>
      )}
      {/* dots — area sentuh 44px, titik visual tetap 6/16px */}
      {items.length > 1 && (
        <div className="mt-0 flex min-h-11 items-center justify-center gap-1.5 lg:hidden">
          {items.map((m, i) => (
            <button
              key={m.id}
              type="button"
              onClick={() => {
                setAutoplay(false)
                goTo(i)
              }}
              aria-label={`Menuju slide ${i + 1}`}
              aria-current={i === idx ? 'true' : undefined}
              className="grid size-11 place-items-center rounded-full"
            >
              <span
                aria-hidden="true"
                className={`h-1.5 rounded-full transition-[transform] duration-200 ease-out origin-center ${
                  i === idx ? 'w-2 scale-x-[2.5] bg-brand-amber' : 'w-2 bg-ink-300'
                }`}
              />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function IconPause(p: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...p}>
      <path d="M6 5h4v14H6zM14 5h4v14h-4z" />
    </svg>
  )
}

/** Jumlah kartu rail yang dirender pada render pertama dan tiap langkah
 *  berikutnya. Rail berisi sampai ~30 kartu; merender semuanya sekaligus
 *  memaksa 30 elemen gambar lazy + 30 long-press handler masuk DOM padahal
 *  hanya ~3 yang terlihat. */
const RAIL_INITIAL = 6
const RAIL_STEP = 8

/**
 * Seksi kartu horizontal. `id` dipakai anchor shortcut menu (/#populer,
 * /#terbaru) — react-router langsung scroll ke elemen dengan id itu.
 */
export function Section({
  id,
  title,
  moreHref,
  children,
}: {
  id?: string
  title: string
  moreHref?: string
  children: React.ReactNode
}) {
  const railRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const [scrollable, setScrollable] = useState(false)
  const cards = Children.toArray(children)
  const total = cards.length
  // `visible` disimpan bersama `total` yang melahirkannya: kalau dataset baru
  // masuk (reload / feed lain), reset ke 6 kartu langsung saat render — pola
  // "adjust state on prop change" React, bukan effect (tak ada render ekstra
  // dan tak ada kedip satu frame dengan 30 kartu).
  const [rail, setRail] = useState({ total, visible: RAIL_INITIAL })
  if (rail.total !== total) setRail({ total, visible: RAIL_INITIAL })
  const visible = Math.min(rail.visible, total)

  // Affordance fade di tepi kanan: efek ini TIDAK boleh bergantung pada
  // `children`, karena array children baru tiap render membuat ResizeObserver
  // re-subscribe terus. MutationObserver menangkap kartu async yang baru masuk,
  // ResizeObserver menangkap perubahan ukuran rail, dan rAF memastikan
  // pengukuran dilakukan setelah layout selesai.
  useEffect(() => {
    const el = railRef.current
    if (!el) return
    let raf = 0
    const measure = () => setScrollable(el.scrollWidth > el.clientWidth + 1)
    const schedule = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(measure)
    }
    schedule()
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    ro?.observe(el)
    const mo = typeof MutationObserver === 'undefined' ? null : new MutationObserver(schedule)
    mo?.observe(el, { childList: true, subtree: true })
    window.addEventListener('resize', schedule)
    return () => {
      cancelAnimationFrame(raf)
      ro?.disconnect()
      mo?.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [total])

  // Render progresif: begitu sentinel di ujung rail masuk viewport rail
  // (+200px margin), tambah RAIL_STEP kartu sampai semua tampil.
  useEffect(() => {
    if (visible >= total) return
    const root = railRef.current
    const target = sentinelRef.current
    if (!root || !target || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setRail((r) => ({ ...r, visible: Math.min(r.visible + RAIL_STEP, total) }))
        }
      },
      { root, rootMargin: '200px' },
    )
    io.observe(target)
    return () => io.disconnect()
  }, [visible, total])

  return (
    <section
      id={id}
      className="mt-3 scroll-mt-16"
      style={{
        // Below-the-fold rail: lewati layout/paint saat di luar viewport.
        // Ditempatkan di wrapper section (bukan rail overflow-x) supaya
        // scroll-snap & fade rail tetap bebas. Ukuran 330px ≈ header + kartu
        // 2:3 + judul + meta; `auto` mengingat ukuran nyata setelah render.
        contentVisibility: 'auto',
        containIntrinsicSize: 'auto 330px',
      }}
    >
      <div className="flex items-baseline justify-between gap-3 border-b border-ink-800 px-4 pb-1">
        <h2 className="font-display text-[17px] font-bold tracking-tight text-ink-100">{title}</h2>
        {moreHref && (
          <Link to={moreHref} className="inline-flex min-h-11 shrink-0 items-center whitespace-nowrap text-[12px] font-semibold text-brand-amber">Lihat semua →</Link>
        )}
      </div>
      <div
        ref={railRef}
        data-scrollable={scrollable ? 'true' : undefined}
        className="no-bar kh-scroll-fade mt-3 flex snap-x snap-proximity scroll-px-4 gap-3 overflow-x-auto px-4 pb-1"
      >
        {cards.slice(0, visible)}
        {visible < total && (
          /* Sentinel nol-visual: pemicu IntersectionObserver, bukan konten. */
          <div ref={sentinelRef} aria-hidden="true" className="w-px shrink-0 self-stretch" />
        )}
      </div>
    </section>
  )
}

/** Kartu katalog: cover + judul 2 baris + label chapter eksplisit "Ch. N".
 *  Dipakai Home dan Search; label dibentuk di sini (bukan di Search) supaya
 *  formatnya konsisten. `other[0]` dari API biasanya last_chapter mentah. */
export function chapterLabel(manga: Manga): string | null {
  const first = manga.other?.[0]
  if (typeof first !== 'string') return null
  const raw = first.trim().replace(/^Chapter\s+/i, '')
  const number = raw.replace(/^Ch\.\s*/i, '')
  if (!/^\d+(?:[.,]\d+)?$/.test(number)) return null
  return `Ch. ${number}`
}

/** Ringkas tanggal update menjadi dd/mm agar muat di kartu 320px–375px. */
function shortUpdateDate(raw: string | null | undefined): string | null {
  const trimmed = raw?.replace(/^Update\s+/i, '').trim()
  if (!trimmed) return null
  const dmy = trimmed.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/)
  if (dmy) return `${dmy[1].padStart(2, '0')}/${dmy[2].padStart(2, '0')}`
  const iso = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/)
  if (iso) return `${iso[3].padStart(2, '0')}/${iso[2].padStart(2, '0')}`
  if (/[a-zA-Z]/.test(trimmed)) {
    const parsed = Date.parse(trimmed)
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit' })
    }
  }
  return trimmed
}

function isCompletedStatus(status: string[] | null | undefined): boolean {
  return Boolean(status?.some((s) => /completed|tamat/i.test(s)))
}

function CardQuickActionSheet({
  open,
  onClose,
  manga,
  openerRef,
}: {
  open: boolean
  onClose: () => void
  manga: Manga
  openerRef: React.RefObject<HTMLElement | null>
}) {
  const { recent } = useProgress()
  const handle = manga.handle ?? String(manga.id)
  const progress = recent.find((p) =>
    [p.handle, p.seriesId, String(p.handle ?? '').split(':').pop()]
      .some((key) => key != null && (String(key) === handle || String(key) === String(manga.id))),
  ) ?? null
  return (
    <Suspense fallback={null}>
      <QuickActionSheet
        open={open}
        onClose={onClose}
        manga={manga}
        progress={progress}
        openerRef={openerRef}
      />
    </Suspense>
  )
}

export const MangaCard = memo(function MangaCard({
  manga,
  compact = false,
  hideIfNoCover = false,
}: {
  manga: Manga
  /** Baris hasil pencarian: cover 2:3 kecil, 4–6 judul per layar. */
  compact?: boolean
  /** Sembunyikan kartu kalau cover gagal dimuat (dipakai feed "Update terbaru"). */
  hideIfNoCover?: boolean
}) {
  const [failed, setFailed] = useState(false)
  const [coverSrc, setCoverSrc] = useState<string | null>(null)
  const retried = useRef(false)
  const img = coverOf(manga)
  const hide = hideIfNoCover && (!img || failed)
  // to route handle; kartu komiku → id lama.
  const to = manga.handle ? `/manga/${manga.handle}` : `/manga/${manga.id}`
  const prefetch = useMemo(
    () => (manga.handle ? createPrefetchHandlers(manga.handle).handlers : null),
    [manga.handle],
  )
  useEffect(() => {
    const h = manga.handle ? createPrefetchHandlers(manga.handle) : null
    return () => h?.dispose()
  }, [manga.handle])
  const hemat = useEffectiveHemat()
  // `hemat` dipakai hook di atas; lebar sampul dari coverWidth() (baca state itu).
  void hemat
  const width = coverWidth(400)
  const src = coverSrc ?? (img ? imgSrc(img, width) : null)
  const onCoverError = () => {
    // Auto-retry 1x dengan jitter kecil (150–350ms) + cache-buster ringan.
    // Error transien saat 20 cover dimuat serentak tidak lagi langsung
    // mematikan sampul; hanya setelah retry kedua gagal kita menyerah.
    if (!retried.current && img) {
      retried.current = true
      window.setTimeout(() => {
        const buster = `&buster=${Math.random().toString(36).slice(2, 8)}`
        setCoverSrc(`${imgSrc(img, width)}${buster}`)
      }, 150 + Math.random() * 200)
      return
    }
    setFailed(true)
  }
  const label = chapterLabel(manga)
  const completed = isCompletedStatus(manga.status)
  const rawTipe = manga.tipe?.[0]?.trim() || null
  const tipeText = rawTipe && !(completed && /completed|tamat/i.test(rawTipe)) ? rawTipe : null
  const rawScore = normalizeScore(manga.score)
  // ISSUE-007: skor "0"/"-"/NaN bukan rating — jangan tampilkan "★ 0".
  const scoreNum = rawScore ? Number(rawScore) : NaN
  const scoreText = Number.isFinite(scoreNum) && scoreNum > 0 ? `★ ${rawScore}` : null
  const meta = [
    sourceLabel(manga.source),
    scoreText,
    completed ? 'Tamat' : null,
    tipeText,
    shortUpdateDate(manga.update_date),
  ]
    .filter(Boolean)
    .join(' · ')
  const canFavorite = Boolean(manga.title_key && (manga.handle || manga.id != null))

  // Long-press 350ms → sheet; geser >10px / pointercancel / lepas lebih awal
  // membatalkan. Klik setelah long-press ditelan supaya kartu tak navigasi.
  const [sheetOpen, setSheetOpen] = useState(false)
  const [sheetMounted, setSheetMounted] = useState(false)
  const [pressing, setPressing] = useState(false)
  const openerRef = useRef<HTMLElement | null>(null)
  const press = useRef<{ x: number; y: number; timer: number | null } | null>(null)
  const suppressClick = useRef(false)
  const clearPress = () => {
    if (press.current?.timer != null) window.clearTimeout(press.current.timer)
    press.current = null
    setPressing(false)
  }
  const onPointerDown = (e: ReactPointerEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || !e.isPrimary) return
    if ((e.target as HTMLElement).closest('button')) return
    openerRef.current = e.currentTarget
    setPressing(true)
    const timer = window.setTimeout(() => {
      press.current = null
      setPressing(false)
      suppressClick.current = true
      setSheetMounted(true)
      setSheetOpen(true)
      try {
        navigator.vibrate?.(10)
      } catch {
        /* getar tidak didukung (jsdom / browser lama) */
      }
      window.setTimeout(() => { suppressClick.current = false }, 800)
    }, LONG_PRESS_MS)
    press.current = { x: e.clientX, y: e.clientY, timer }
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLAnchorElement>) => {
    const state = press.current
    if (state && Math.hypot(e.clientX - state.x, e.clientY - state.y) > LONG_PRESS_SLOP_PX) clearPress()
  }
  const onClickCapture = (e: ReactMouseEvent<HTMLAnchorElement>) => {
    if (!suppressClick.current) return
    e.preventDefault()
    e.stopPropagation()
    suppressClick.current = false
  }
  const pressHandlers = {
    onPointerDown,
    onPointerMove,
    onPointerUp: clearPress,
    onPointerCancel: clearPress,
    onClickCapture,
  }
  const moreButton = (
    <button
      type="button"
      aria-label={`Aksi cepat ${manga.title}`}
      data-quick-action=""
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        openerRef.current = e.currentTarget
        setSheetMounted(true)
        setSheetOpen(true)
      }}
      className="absolute right-0 top-0 z-10 grid min-h-11 min-w-11 place-items-center rounded-lg bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
    >
      <span
        aria-hidden="true"
        className="grid size-7 place-items-center rounded-lg bg-black/75 text-[15px] font-bold text-white"
      >
        ⋮
      </span>
    </button>
  )
  const sheet = (sheetOpen || sheetMounted) ? (
    <CardQuickActionSheet
      open={sheetOpen}
      onClose={() => setSheetOpen(false)}
      manga={manga}
      openerRef={openerRef}
    />
  ) : null

  // Cover dipakai dua layout: rail Home (132px) dan baris Search (72px).
  // HeartButton sudah preventDefault + stopPropagation, jadi tidak membuka
  // series meski tombolnya bersarang di Link.
  if (hide) return null
  const cover = (
    <div
      className={`relative aspect-[2/3] overflow-hidden rounded-xl border border-ink-800 bg-ink-850 ${
        compact ? 'w-[72px] shrink-0' : ''
      }`}
    >
      {img && !failed ? (
        <img referrerPolicy="no-referrer"
          src={src ?? ''}
          alt={manga.title}
          width={compact ? 72 : 132}
          height={compact ? 108 : 198}
          loading="lazy"
          decoding="async"
          onError={onCoverError}
          className="size-full object-cover card-cover"
        />
      ) : (
        <span className="grid size-full place-items-center gap-1.5 px-2 text-center">
          <IconBookHeart className="size-6 text-ink-500" />
          <span className="line-clamp-2 text-[10.5px] font-semibold leading-tight text-ink-500">{manga.title}</span>
        </span>
      )}
      {canFavorite && (
        <HeartButton
          manga={{
            title_key: manga.title_key!,
            title: manga.title,
            cover_url: img ?? null,
            handle: manga.handle ?? String(manga.id),
            source: manga.source ?? 'komiku',
          }}
          className="absolute bottom-0 left-0 z-10 bg-transparent text-white"
          iconClassName="size-7 rounded-full bg-black/75"
        />
      )}
      {moreButton}
    </div>
  )

  const chapter = label ? (
    <p className="mt-0.5 line-clamp-1 text-[11px] font-bold leading-snug tabular-nums text-ink-200">
      {label}
    </p>
  ) : null

  if (compact) {
    return (
      <>
        <Link
          to={to}
          {...pressHandlers}
          {...prefetch}
          style={pressing ? { transform: 'scale(0.97)' } : undefined}
          className="tactile-press flex w-full items-start gap-3 rounded-xl border border-ink-800 bg-ink-900 p-2"
        >
          {cover}
          <div className="min-w-0 flex-1 py-0.5">
            <p className="line-clamp-2 min-h-[2.6em] font-display text-[13px] font-semibold leading-snug text-ink-100">
              {manga.title}
            </p>
            {chapter}
            {meta && (
              <p className="mt-0.5 line-clamp-1 text-[11px] leading-snug text-ink-300">{meta}</p>
            )}
          </div>
        </Link>
        {sheet}
      </>
    )
  }

  return (
    <>
      <Link
        to={to}
        {...pressHandlers}
        {...prefetch}
        style={{
          ...(pressing ? { transform: 'scale(0.97)' } : null),
          // Rail Home: lewati layout/paint kartu yang di luar viewport. Ukuran
          // intrinsik 280px ≈ cover 2:3 (132–150px lebar) + judul + chapter +
          // meta, jadi scrollbar/tinggi rail tidak melompat saat kartu
          // dirender; `auto` membiarkan browser mengingat ukuran nyatanya.
          contentVisibility: 'auto',
          containIntrinsicSize: 'auto 280px',
        }}
        className="tactile-press group block w-[132px] shrink-0 snap-start rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand sm:w-[150px]"
      >
        {cover}
        <p className="mt-2 line-clamp-2 min-h-[2.6em] font-display text-[13px] font-semibold leading-snug text-ink-100">
          {manga.title}
        </p>
        {chapter}
        {meta && (
          <p className="mt-0.5 line-clamp-1 text-[11px] leading-snug text-ink-300">{meta}</p>
        )}
      </Link>
      {sheet}
    </>
  )
})

/** Kartu kecil untuk daftar chapter / hasil pencarian list-style. */
export function Row({ manga }: { manga: Manga }) {
  const [failed, setFailed] = useState(false)
  const [coverSrc, setCoverSrc] = useState<string | null>(null)
  const retried = useRef(false)
  const img = thumbOf(manga)
  const to = manga.handle ? `/manga/${manga.handle}` : `/manga/${manga.id}`
  const prefetch = useMemo(
    () => (manga.handle ? createPrefetchHandlers(manga.handle).handlers : null),
    [manga.handle],
  )
  useEffect(() => {
    const h = manga.handle ? createPrefetchHandlers(manga.handle) : null
    return () => h?.dispose()
  }, [manga.handle])
  const hemat = useEffectiveHemat()
  void hemat
  const rowWidth = coverWidth(200)
  const src = coverSrc ?? (img ? imgSrc(img, rowWidth) : null)
  // ISSUE-007: jangan pernah merender "★ 0" / rating NaN di baris ringkas.
  const rowScoreText = normalizeScore(manga.score)
  const rowScore = Number(rowScoreText)
  const rowScoreLabel = Number.isFinite(rowScore) && rowScore > 0 ? ` · ★ ${rowScoreText}` : ''
  const onCoverError = () => {
    if (!retried.current && img) {
      retried.current = true
      window.setTimeout(() => {
        const buster = `&buster=${Math.random().toString(36).slice(2, 8)}`
        setCoverSrc(`${imgSrc(img, rowWidth)}${buster}`)
      }, 150 + Math.random() * 200)
      return
    }
    setFailed(true)
  }

  return (
    <Link
      to={to}
      {...prefetch}
      className="flex items-center gap-3 rounded-xl border border-ink-800 bg-ink-900 p-2.5 transition-colors active:scale-[0.97] active:duration-100 [@media(hover:hover)_and_(pointer:fine)]:hover:border-ink-700"
    >
      <div className="size-12 shrink-0 overflow-hidden rounded-xl bg-ink-850">
        {img && !failed ? (
          <img referrerPolicy="no-referrer"
            src={src ?? ''}
            alt=""
            width={48}
            height={72}
            loading="lazy"
            onError={onCoverError}
            className="size-full object-cover"
          />
        ) : (
          <span className="grid size-full place-items-center">
            <IconBookHeart className="size-4 text-ink-500" />
          </span>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <p className="truncate text-[13px] font-semibold text-ink-100">{manga.title}</p>
          {manga.source && manga.source !== 'komiku' && (
            <SourceBadge source={manga.source} noBlur className="shrink-0" />
          )}
        </div>
        <p className="truncate text-[11px] text-ink-500">
          {manga.tipe?.join(', ') || 'Manga'}
          {rowScoreLabel}
        </p>
      </div>
      {/* favorit langsung dari hasil pencarian (semua kartu ber-title_key;
          kartu Komiku lama memakai id numerik sebagai handle rak) */}
      {manga.title_key && (manga.handle || manga.id != null) && (
        <HeartButton
          manga={{
            title_key: manga.title_key,
            title: manga.title,
            cover_url: img ?? null,
            handle: manga.handle ?? String(manga.id),
            source: manga.source ?? 'komiku',
          }}
          className="shrink-0 text-ink-300 [@media(hover:hover)_and_(pointer:fine)]:hover:text-brand-amber"
        />
      )}
    </Link>
  )
}
