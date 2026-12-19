import { Link, NavLink, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
// Home adalah chunk tersendiri: /baca/* cold TIDAK mengunduh hero/grid Home.
const Home = lazy(() => import('./pages/Home'))
const Search = lazy(() => import('./pages/Search'))
const Series = lazy(() => import('./pages/Series'))
const Rak = lazy(() => import('./pages/Rak'))
const SeriesUnified = lazy(() => import('./pages/SeriesUnified'))
const Reader = lazy(() => import('./pages/Reader'))
const ReaderMarathon = lazy(() => import('./pages/ReaderMarathon'))
const Akun = lazy(() => import('./pages/Akun'))
const Notifikasi = lazy(() => import('./pages/Notifikasi'))
import { IconHouse, IconRectangleHistory, IconMoon, IconSun, IconMagnifyingGlass, IconBookHeart, IconBell, IconUser } from './icons'
const NotifPanel = lazy(() => import('./components/NotifPanel'))
const SwUpdateToast = lazy(() => import('./components/SwUpdateToast'))
import SourceHealthBadge from './components/SourceHealthBadge'
import { captureFromUrl } from './account'
import { NotifCountsProvider, useNotifCounts } from './notifCounts'
import { useTheme } from './hooks/useTheme'
import { ErrorBoundary } from './ErrorBoundary'

const NAV = [
  { to: '/', label: 'Beranda', icon: IconHouse },
  { to: '/cari', label: 'Cari', icon: IconMagnifyingGlass },
  { to: '/rak', label: 'Rak', icon: IconRectangleHistory },
]

export default function App() {
  const { pathname } = useLocation()
  // Reader adalah halaman layar penuh: nav bawah disembunyikan
  const immersive = /^\/(baca|maraton)/.test(pathname)

  // Fokus TIDAK dipindah otomatis saat ganti route: Tab pertama harus selalu
  // mendarat di skip link (WCAG 2.4.1 / 2.4.3). Konteks screen-reader tetap
  // lewat <main id="konten" tabIndex={-1}> sebagai target skip link.

  // Link akun (?u=<username>) bisa mendarat di route mana pun (default '/').
  // Tangkap identitasnya SEKALI, sebelum sync favorit mulai, supaya hydrate
  // langsung memakai akun yang benar; query lalu dibersihkan dari address bar.
  useState(() => captureFromUrl())

  // sinkron favorit → server notifikasi (PUT /api/notif/favorites)
  // sinkron mark "sudah dibaca" → server per-akun (PUT /api/read, union)
  // auto-offline favorit (maks 10 chapter terbaru, auto-hapus setelah dibaca).
  // Di reader immersion, TIGA sync ini ditunda sampai Panel 0 settle
  // ('komik:reader-ready') atau 2500ms — supaya tidak berebut bandwidth/Tunnel
  // dengan chapter API + panel pertama saat cold load.
  useEffect(() => {
    let idleHandle: number | undefined
    let timer: number | undefined
    let cancelled = false
    let started = false
    const boot = () => {
      if (started || cancelled) return
      started = true
      window.removeEventListener('komik:reader-ready', boot)
      if (timer !== undefined) window.clearTimeout(timer)
      // Modul sync adalah pekerjaan latar belakang: unduh eager chunk-nya
      // setelah idle supaya tidak berebut main thread dengan hydrasi rute
      // awal + LCP hero.
      void Promise.all([
        import('./notifStore'),
        import('./readMarks'),
        import('./autoOffline'),
      ]).then(([notif, marks, offline]) => {
        if (cancelled) return
        notif.startFavoritesSync()
        marks.startReadMarksSync()
        offline.startAutoOfflineSync()
      })
    }
    if (!immersive) {
      // Rute non-reader: jadwalkan setelah idle (fallback Safari 800ms).
      const win = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
        cancelIdleCallback?: (handle: number) => void
      }
      if (typeof win.requestIdleCallback === 'function') {
        idleHandle = win.requestIdleCallback(boot, { timeout: 800 })
      } else {
        timer = window.setTimeout(boot, 800)
      }
    } else {
      // Reader immersion: TUNDA sampai Panel 0 settle atau 2500ms —
      // perilaku persis sama seperti sebelumnya.
      window.addEventListener('komik:reader-ready', boot, { once: true })
      timer = window.setTimeout(boot, 2500)
    }
    return () => {
      cancelled = true
      window.removeEventListener('komik:reader-ready', boot)
      if (timer !== undefined) window.clearTimeout(timer)
      const win = window as Window & { cancelIdleCallback?: (handle: number) => void }
      if (idleHandle !== undefined && typeof win.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(idleHandle)
      }
    }
  }, [immersive])
  const [bellOpen, setBellOpen] = useState(false)
  const [bellMounted, setBellMounted] = useState(false)

  // Boot skeleton hidup di LUAR #root: fade setelah React mount, hapus setelahnya.
  useEffect(() => {
    const boot = document.getElementById('boot-skeleton')
    if (!boot) return
    let removeTimer: ReturnType<typeof setTimeout> | undefined
    const raf = requestAnimationFrame(() => {
      boot.dataset.fading = 'true'
      removeTimer = setTimeout(() => boot.remove(), 220)
    })
    return () => {
      cancelAnimationFrame(raf)
      if (removeTimer) clearTimeout(removeTimer)
    }
  }, [])

  return (
    <NotifCountsProvider>
      <div className="min-h-[100dvh] bg-ink-950">
        <a
          href="#konten"
          className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-full focus:bg-brand-amber focus:px-4 focus:py-2 focus:text-sm focus:font-bold focus:text-white"
        >
          Lewati ke konten
        </a>
        {!immersive && (
          <TopBar
            bellOpen={bellOpen}
            bellMounted={bellMounted}
            onToggleBell={() => {
              setBellMounted(true)
              setBellOpen((o) => !o)
            }}
            onClosePanel={() => setBellOpen(false)}
          />
        )}

        <main id="konten" tabIndex={-1} className={immersive ? '' : 'pb-[calc(7.5rem+env(safe-area-inset-bottom))] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[calc(3.5rem+env(safe-area-inset-top))] outline-none lg:pb-10'}>
          {/* Boundary DI LUAR Suspense: Suspense menangani pending, boundary
              harus melihat error yang lolos darinya. Diletakkan di sini (bukan
              membungkus seluruh App) supaya TopBar/BottomNav tetap hidup dan
              user masih bisa pindah halaman saat satu route gagal.
              `key={pathname}` me-reset boundary saat navigasi — tanpa itu,
              sekali error membuat fallback menempel terus. */}
          <ErrorBoundary key={pathname}>
            <Suspense fallback={<Spinner label="Memuat…" />}>
              <Routes>
                <Route path="/" element={<Home />} />
                {/* Offline SW/old bookmarks: /index.html boots Home, never the 404 route. */}
                <Route path="/index.html" element={<Navigate to="/" replace />} />
                <Route path="/cari" element={<Search />} />
                <Route path="/rak" element={<Rak />} />
                <Route path="/akun" element={<Akun />} />
                <Route path="/notifikasi" element={<Notifikasi />} />
                {/* manga: id komiku lama (angka) ATAU handle unified 'sumber:id' */}
                <Route path="/manga/:handle" element={<SeriesRoute />} />
                <Route path="/baca/:chapterId" element={<Reader />} />
                <Route path="/baca/:handle/:number" element={<Reader />} />
                <Route path="/maraton/:chapterId" element={<ReaderMarathon />} />
                <Route path="/maraton/:handle/:number" element={<ReaderMarathon />} />
                <Route path="*" element={<NotFound />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </main>

        <Suspense fallback={null}>
          <SwUpdateToast />
        </Suspense>
        {!immersive && <BottomNav />}
      </div>
    </NotifCountsProvider>
  )
}

/**
 * Router /manga/:handle — sama seperti Series.tsx lama menerima id angka.
 * Handle mengandung ':' (sumber:native_id) → arahkan ke halaman unified;
 * selain itu tetap ke flow Komiku existing.
 */
function SeriesRoute() {
  const { handle = '' } = useParams<{ handle: string }>()
  return handle.includes(':') ? <SeriesUnified /> : <Series />
}

/**
 * AppBar replica app_bar_main_content: logo PNG Komik Hub
 * (app_text_logo dari aset baru) + 4 tombol lingkaran 35dp (isap gelap, cari,
 * rak buku, notifikasi) dengan ripple bg.
 */
function TopBar({
  bellOpen,
  bellMounted,
  onToggleBell,
  onClosePanel,
}: {
  bellOpen: boolean
  bellMounted: boolean
  onToggleBell: () => void
  onClosePanel: () => void
}) {
  const notif = useNotifCounts()
  const refreshNotif = notif.refresh
  // panel baru dibuka → tarik data terbaru
  useEffect(() => {
    if (bellOpen) refreshNotif()
  }, [bellOpen, refreshNotif])
  const { theme } = useTheme()
  const dark = theme === 'dark'
  // batas "di dalam" untuk klik-luar panel NotifPanel.
  const bellWrap = useRef<HTMLDivElement>(null)
  return (
    <header className="fixed inset-x-0 top-0 z-40 border-b border-ink-800 bg-ink-900/[0.98] backdrop-blur-md">
      <div className="mx-auto flex h-[calc(3.5rem+env(safe-area-inset-top))] max-w-3xl items-center gap-1 px-4 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-[env(safe-area-inset-top)] lg:max-w-6xl">
        <Link to="/" className="flex min-h-11 items-center py-2.5" aria-label="Komik Hub">
          <img
            src={dark ? '/logo-komik-hub-light.png' : '/logo-komik-hub.png'}
            alt="Komik Hub"
            width={125}
            height={23}
            className="h-[23px] w-auto"
          />
        </Link>
        {/* Navigasi desktop: rute utama (Beranda/Cari/Rak). Sembunyi di
            HP (BottomNav menanganinya); pill aktif jelas via NavLink isActive. */}
        <nav aria-label="Navigasi utama desktop" className="ml-6 hidden items-center gap-1 lg:flex">
          {NAV.map(({ to, label }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) =>
                `inline-flex min-h-11 items-center rounded-full px-3.5 text-[13px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber ${
                  isActive ? 'bg-ink-800 text-brand-amber' : 'text-ink-300 [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-100'
                }`
              }
            >
              {label}
            </NavLink>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1.5">
          {/* ISSUE-008a: akses Akun langsung di semua breakpoint — tanpa
              dropdown burger yang mengulang Cari/Rak/Mode. ThemeToggle tetap
              tampil di SEMUA breakpoint. */}
          <SourceHealthBadge />
          <ThemeToggle />
          {/* Pembungkus desktop-only: `hidden sm:flex` menjaga klaster tombol
              desktop tetap satu blok. (Bentuk class-nya dikunci apa adanya
              oleh audit2HomeSearch.test.ts — jangan diubah tanpa
              memperbarui test itu.) */}
          <div className="hidden sm:flex">
            <CircleButton label="Cari" to="/cari" className="hidden sm:grid">
              <IconMagnifyingGlass className="size-4" />
            </CircleButton>
          </div>
          <CircleButton label="Rak buku" to="/rak" className="hidden sm:grid">
            <IconBookHeart className="size-4" />
          </CircleButton>
          <CircleButton label="Akun" to="/akun">
            <IconUser className="size-4" />
          </CircleButton>
          <div className="relative" ref={bellWrap}>
            <CircleButton
              label={notif.unread > 0 ? `Notifikasi, ${notif.unread} belum dibaca` : 'Notifikasi'}
              onClick={onToggleBell}
              aria-expanded={bellOpen}
              aria-controls="notif-panel"
            >
              <IconBell className="size-4" />
            </CircleButton>
            {notif.unread > 0 && (
              <span
                role="status"
                className="pointer-events-none absolute -right-1 -top-1 grid min-w-4 place-items-center rounded-full bg-brand-amber px-1 text-[11px] font-bold leading-4 text-white"
              >
                {notif.unread > 99 ? '99+' : notif.unread}
              </span>
            )}
            {(bellOpen || bellMounted) && (
              <Suspense fallback={null}>
                <NotifPanel
                  open={bellOpen}
                  items={notif.items}
                  unread={notif.unread}
                  loading={notif.loading}
                  onClose={onClosePanel}
                  onMarkRead={notif.markRead}
                  onDismiss={notif.dismiss}
                  boundaryRef={bellWrap}
                />
              </Suspense>
            )}
          </div>
        </div>
      </div>
    </header>
  )
}

/**
 * Tombol tema: bulan saat terang (klik → gelap), matahari saat gelap
 * (klik → terang). Ikon diganti dengan transisi 200ms (opacity + rotate)
 * supaya tidak berkedip kasar. Nilai disimpan di localStorage; sekali user
 * memilih, setelan OS tidak lagi diikuti.
 */
function ThemeToggle() {
  const { theme, toggle, toggleLabel } = useTheme()
  const dark = theme === 'dark'
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={toggleLabel}
      aria-pressed={dark}
      data-theme-toggle
      title={toggleLabel}
      className="grid size-11 place-items-center rounded-full bg-ink-850 text-ink-200 transition-transform duration-[var(--dur-press)] ease-[var(--ease-out)] motion-reduce:transition-none motion-safe:active:scale-[0.97] active:bg-ink-800"
    >
      {/* dua ikon ditumpuk; yang aktif yang terlihat (fade + rotate 200ms) */}
      <span className="relative size-4">
        <IconMoon
          className={`absolute inset-0 m-auto size-4 transition-[transform,opacity] duration-200 motion-reduce:transition-none ${
            dark ? 'scale-50 rotate-90 opacity-0' : 'scale-100 rotate-0 opacity-100'
          }`}
        />
        <IconSun
          className={`absolute inset-0 m-auto size-4 transition-[transform,opacity] duration-200 motion-reduce:transition-none ${
            dark ? 'scale-100 rotate-0 opacity-100' : 'scale-50 -rotate-90 opacity-0'
          }`}
        />
      </span>
    </button>
  )
}

function CircleButton({
  label,
  to,
  onClick,
  children,
  className,
  ...rest
}: {
  label: string
  to?: string
  onClick?: () => void
  children: React.ReactNode
  className?: string
} & React.AriaAttributes) {
  const cls =
    `grid size-11 place-items-center rounded-full bg-ink-850 text-ink-300 transition-transform duration-[var(--dur-press)] ease-[var(--ease-out)] motion-reduce:transition-none motion-safe:active:scale-[0.97] active:bg-ink-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 focus-visible:ring-offset-ink-950 ${className ?? ''}`
  if (to) {
    return (
      <Link to={to} aria-label={label} className={cls} {...rest}>
        {children}
      </Link>
    )
  }
  return (
    <button aria-label={label} onClick={onClick} className={cls} {...rest}>
      {children}
    </button>
  )
}

/** BottomNav replica layout_navigation_main: ikon 16sdp + caption, pill geser. */
function BottomNav() {
  const { pathname } = useLocation()
  // Aktif hanya pada rute miliknya sendiri — /akun & /notifikasi TIDAK
  // boleh menyorot Rak. Beranda (/) hanya aktif tepat di '/'.
  const rawIndex = NAV.findIndex(({ to }) =>
    to === '/' ? pathname === '/' : pathname === to,
  )
  const activeIndex = Math.max(0, rawIndex)

  return (
    <nav
      aria-label="Navigasi utama"
      className="fixed left-[max(1rem,env(safe-area-inset-left))] right-[max(1rem,env(safe-area-inset-right))] bottom-3 z-40 mx-auto max-w-3xl rounded-2xl border border-ink-800 bg-ink-900/95 shadow-[0_8px_30px_rgba(15,23,42,0.14)] pb-[env(safe-area-inset-bottom)] backdrop-blur-[16px] lg:hidden"
    >
      <ul className="relative flex p-1">
        {/* SATU pill persisten — posisi berubah via transform, tidak remount. */}
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute bottom-1 left-1 top-1 w-[calc((100%-0.5rem)/3)] rounded-xl bg-ink-850 transition-transform duration-[var(--dur-ui)] ease-[var(--ease-out)] motion-reduce:transition-none ${rawIndex < 0 ? 'opacity-0' : ''}`}
          style={{ transform: `translateX(${activeIndex * 100}%)` }}
        />
        {NAV.map(({ to, label, icon: Icon }) => (
          <li key={to} className="relative z-10 flex-1">
            <NavLink
              to={to}
              end={to === '/'}
              className={({ isActive }) =>
                `group relative flex min-h-11 min-w-11 flex-col items-center justify-center gap-[3px] py-2 text-[11px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-inset ${
                  isActive ? 'text-brand-amber' : 'text-ink-300 [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-100'
                }`
              }
            >
              <span className="grid size-4 place-items-center transition-transform duration-[var(--dur-press)] ease-[var(--ease-out)] motion-reduce:transition-none motion-safe:group-active:scale-[0.97]">
                <Icon className="size-4" />
              </span>
              {label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  )
}

function NotFound() {
  return <Empty title="Halaman tidak ada" body="Periksa lagi alamatnya." />
}

export function Empty({
  title,
  body,
  action,
  icon,
}: {
  title: string
  body: string
  action?: React.ReactNode
  icon?: string
}) {
  return (
    <div className="mx-auto max-w-3xl px-4 py-16 text-center">
      {icon && <span className="mb-2 text-4xl">{icon}</span>}
      <p className="text-base font-semibold text-ink-200">{title}</p>
      <p className="mt-1 text-sm text-ink-400">{body}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  )
}

export function Spinner({ label = 'Memuat…' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-3 py-14 text-sm text-ink-400">
      <span className="size-4 animate-spin rounded-full border-2 border-ink-600 border-t-brand-amber" />
      {label}
    </div>
  )
}
