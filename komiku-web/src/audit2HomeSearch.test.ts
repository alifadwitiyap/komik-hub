/**
 * Audit UI/UX 2 — kontrak Home/header/katalog/Search (mobile-first).
 * Vitest env = 'node': assertion `?raw` mengunci literal sumber, bukan DOM.
 */
import { describe, it, expect } from 'vitest'
import appSrc from './App.tsx?raw'
import homeSrc from './pages/Home.tsx?raw'
import searchSrc from './pages/Search.tsx?raw'
import heartSrc from './components/HeartButton.tsx?raw'
import apiRaw from './api.ts?raw'
import hookRaw from './hooks/useUnifiedSearch.ts?raw'

/**
 * Windows (core.autocrlf) menulis `\r\n` di working tree, sehingga kontrak
 * literal multi-baris dengan `\n` gagal. Normalkan sekali di sini (pola sama
 * dengan searchCards.test.ts) supaya assertion identik di semua OS.
 */
const normalizeLf = (s: string) => s.replace(/\r\n/g, '\n')
const apiSrc = normalizeLf(apiRaw)
const hookSrc = normalizeLf(hookRaw)

describe('TopBar audit2: HP logo + Akun/Notifikasi langsung; sisanya sm+', () => {
  it('logo kiri + Akun/Notifikasi kanan; Cari/Rak dan ThemeToggle sm+', () => {
    const circleTags = appSrc.match(/<CircleButton[^>]*>/g) ?? []
    const mobile = circleTags.filter((tag) => !tag.includes('hidden sm:grid') && !tag.includes('sm:hidden'))
    // Notifikasi + Akun tampil di HP; tidak ada tombol Menu burger.
    expect(mobile).toHaveLength(2)
    expect(appSrc).toContain('<CircleButton label="Cari" to="/cari" className="hidden sm:grid">')
    expect(appSrc).toContain('<CircleButton label="Rak buku" to="/rak" className="hidden sm:grid">')
    expect(appSrc).toContain('<CircleButton label="Akun" to="/akun">')
    expect(appSrc).not.toContain('<CircleButton label="Akun" to="/akun" className="hidden sm:grid">')
    expect(appSrc.match(/<div className="hidden sm:flex">/g)?.length).toBe(1)
    expect(appSrc).toContain('<SourceHealthBadge />')
    expect(appSrc).toContain('<ThemeToggle />')
  })

  it('HP memakai tombol Akun langsung, bukan dropdown burger redundan', () => {
    expect(appSrc).not.toContain('menu-utama-mobile')
    expect(appSrc).not.toContain('label="Menu"')
    expect(appSrc).not.toContain('role="menu"')
    expect(appSrc).not.toContain('aria-label="Menu utama"')
    expect(appSrc).not.toContain('> Mode terang')
    expect(appSrc).not.toContain('setMenuOpen')
    expect(appSrc).toContain('<CircleButton label="Akun" to="/akun">')
    expect(appSrc).toContain('<IconUser className="size-4" />')
  })


  it('panel notifikasi dan target 44px tidak berubah', () => {
    expect(appSrc).toContain('aria-expanded={bellOpen}')
    expect(appSrc).toContain('<NotifPanel')
    expect(appSrc).toContain('boundaryRef={bellWrap}')
    expect(appSrc).toContain('grid size-11 place-items-center rounded-full bg-ink-850')
  })
})

describe('Hero audit2: sampul penuh, tidak setengah kosong', () => {
  it('cover full-bleed + scrim 85% berisi judul/tipe/chapter', () => {
    expect(homeSrc).toContain('relative aspect-[4/3] overflow-hidden bg-ink-900')
    expect(homeSrc).not.toContain('aspect-[16/7]')
    expect(homeSrc).not.toContain('max-h-[170px]')
    expect(homeSrc).toContain('className="size-full object-cover"')
    expect(homeSrc).toContain('h-3/4 bg-gradient-to-t from-black/85 via-black/60 to-transparent')
    expect(homeSrc).toContain("const subtitle = [m.tipe?.[0], label ?? m.other?.[0]]")
  })

  it('dots dan autoplay tetap 44px, pintasan ganda hilang', () => {
    expect(homeSrc).toContain('aria-label={`Menuju slide ${i + 1}`}')
    expect(homeSrc).toContain('className="grid size-11 place-items-center rounded-full"')
    expect(homeSrc).not.toContain('ShortcutMenu')
    expect(homeSrc).not.toContain('Pintasan beranda')
    expect(homeSrc).toMatch(/<ContinueReading \/>([\s\S]*?)<BackdropCarousel items=\{featured\} \/>/)
  })
})

describe('Kartu katalog audit2: 2:3, judul rata, favorit di cover', () => {
  it('cover 2:3 + min-h judul + metadata kontras', () => {
    expect(homeSrc).toContain('relative aspect-[2/3] overflow-hidden rounded-xl border border-ink-800 bg-ink-850')
    expect(homeSrc).toContain('line-clamp-2 min-h-[2.6em] font-display text-[12.5px]')
    expect(homeSrc).toContain('text-[11px] leading-snug text-ink-300')
    expect(homeSrc).not.toContain('text-ink-600')
    expect(homeSrc).toContain('referrerPolicy="no-referrer"')
  })

  it('heart 44px di sudut cover dan tidak membuka series', () => {
    expect(homeSrc).toContain('absolute bottom-0 left-0 z-10 bg-transparent text-white')
    expect(heartSrc).toContain('min-h-11 min-w-11')
    expect(heartSrc).toContain('e.preventDefault()')
    expect(heartSrc).toContain('e.stopPropagation()')
    expect(homeSrc).not.toContain('-ml-3 mt-0.5 flex items-center')
  })
})

describe('Search audit2: sheet filter + hasil kompak', () => {
  it('filter type/status/genre/source ada di draggable bottom sheet', () => {
    expect(searchSrc).toContain('useSheetDrag')
    expect(searchSrc).toContain('useSheetPresence')
    expect(searchSrc).toContain('{...drag}')
    expect(searchSrc).toContain('id="panel-filter-cari"')
    expect(searchSrc).toContain('role="dialog"')
    expect(searchSrc).toContain('sheet-panel flex max-h-[88dvh]')
    expect(searchSrc).toContain("filterOpen ? '' : 'sheet-closing'")
    expect(searchSrc).toContain("filterOpen ? 'sheet-backdrop' : 'sheet-backdrop-closing'")
    expect(searchSrc).toContain('aria-label="Filter tipe"')
    expect(searchSrc).toContain('aria-label="Filter status"')
    expect(searchSrc).toContain('aria-label="Filter genre"')
    expect(searchSrc).not.toContain('aria-label="Filter sumber"')
    expect(searchSrc).not.toContain('mt-3 space-y-3 rounded-2xl border border-ink-800 bg-ink-900/60 p-3')
  })

  it('hasil satu kolom 4-6 judul per layar; chip sumber 44px', () => {
    expect(searchSrc).toContain('<ul data-search-results className="flex flex-col gap-2">')
    expect(searchSrc).toContain('<MangaCard manga={m} compact />')
    expect(searchSrc).toContain('min-h-11 min-w-11 shrink-0 touch-manipulation')
    expect(searchSrc).toContain('aspect-[2/3] w-full rounded-xl bg-ink-850')
    expect(searchSrc).not.toContain('grid grid-cols-2 gap-x-3 gap-y-4')
    expect(searchSrc).not.toContain('aspect-[62/82]')
  })
})

/**
 * Iterasi 2 lane 3 — two-phase empty state, paginasi/sort, kontras filter
 * sheet, chip "menjawab", fade rail, clearance bottom-nav, backoff fase-2.
 */
describe('Iterasi 2 lane 3: empty state dua fase + paginasi', () => {
  it('empty state ditahan selama completing; progres, bukan "Tidak ada hasil"', () => {
    expect(searchSrc).toContain('data-search-progressive')
    expect(searchSrc).toContain('{results.length === 0 ? (')
    expect(searchSrc).toContain('search.completing ? (')
    // Hitungan jujur + aria-live saat fase 2 masih jalan.
    expect(searchSrc).toContain('hasil sejauh ini…')
    expect(searchSrc).toContain('data-search-count className="text-[11.5px] text-ink-500" aria-live="polite"')
    // Skeleton tidak lagi menimpa grid lama saat pindah halaman/ganti sort.
    expect(searchSrc).toContain('{loading && results.length === 0 && <SkeletonCards />}')
    expect(searchSrc).toContain('{!error && (!loading || results.length > 0) && (')
  })

  it('sort=rating dinormalkan di api.ts dan dipakai halaman', () => {
    expect(apiSrc).toContain('export function normSort(')
    expect(apiSrc).toContain("const SORT_MODES = ['rating', 'trending'] as const")
    expect(apiSrc).toContain('const sort = normSort(f?.sort)')
    expect(apiSrc).toContain('if (sort) qs += `&sort=${encodeURIComponent(sort)}`')
    expect(searchSrc).toContain('import { api, normSort, toMangaCard, unifiedApi }')
    expect(searchSrc).toContain('const srt = normSort(srtRaw)')
  })

  it('"Muat lebih" dedup berdasarkan judul ternormalisasi', () => {
    expect(searchSrc).toContain('function titleKey(m: Manga): string {')
    expect(searchSrc).toContain("return (m.title ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')")
    expect(searchSrc).toContain('function dedupeItems(items: Manga[], seenIds: Set<string>, seenTitles: Set<string>): Manga[]')
    expect(searchSrc).toContain('const seenTitles = useRef<Set<string>>(')
    expect(searchSrc.match(/dedupeItems\(/g)?.length).toBe(3) // deklarasi + 2 pemanggil
    // `title_key` kanonik dari server diutamakan (identitas yang sama dengan
    // Rak Buku/notifikasi); normalisasi lokal hanya fallback server lama.
    expect(searchSrc).toContain('function identityKey(m: Manga): string {')
    expect(searchSrc).toContain('const fromServer = m.title_key?.trim().toLowerCase()')
    expect(searchSrc).toContain('const key = identityKey(m)')
    expect(searchSrc.match(/\.map\(identityKey\)/g)?.length).toBe(2)
  })
})

describe('Iterasi 2 lane 3: kontras filter sheet + chip sumber', () => {
  it('Terapkan/Reset/ringkasan pakai warna kontras tinggi, bukan putih di pucat', () => {
    // Ringkasan: label ink-300 (6.67:1 terang / 9.9:1 gelap), isi ink-100.
    expect(searchSrc).toContain('<p className="text-[11px] font-semibold text-ink-300">Nilai aktif</p>')
    expect(searchSrc).toContain('className="mt-0.5 text-[12px] font-medium leading-snug text-ink-100"')
    // Terapkan: fill brand (5.68:1 dengan teks putih) + hover/pressed brand-active (6.88:1).
    expect(searchSrc).toContain('active:bg-brand-active')
    expect(searchSrc).toContain('hover:bg-brand-active')
    expect(searchSrc).not.toContain('hover:bg-brand-amber-soft')
    // Reset: border + teks ink-200 di atas ink-850 (11.2:1 terang / 15:1 gelap).
    expect(searchSrc).toContain('rounded-full border border-ink-500 bg-ink-850 px-5 py-2.5 text-[13px] font-semibold text-ink-200')
  })

  it('SourceSuccessChip memakai "menjawab", bukan "berhasil"', () => {
    expect(searchSrc).toContain('`${ok}/${total} sumber menjawab`')
    expect(searchSrc).toContain('`${ok} sumber menjawab`')
    // Label lama tidak lagi dirender (frasa boleh tetap ada di komentar yang
    // menjelaskan perubahan, tapi tidak boleh jadi teks yang dilihat user).
    expect(searchSrc).not.toContain('} sumber berhasil')
    expect(searchSrc).not.toContain('sumber berhasil</span>')
  })
})

describe('Iterasi 2 lane 3: rail fade, clearance bottom-nav, backoff fase-2', () => {
  it('rail chip sumber & chip genre populer punya fade kanan', () => {
    expect(searchSrc.match(/bg-gradient-to-l from-ink-950 via-ink-950\/80 to-transparent/g)?.length).toBe(2)
    expect(searchSrc).toContain('pl-3 pr-8 [scrollbar-width:none]')
  })

  it('hasil bawah punya clearance bottom-nav', () => {
    expect(searchSrc).toContain('search-results-fade pb-36 pb-[calc(6rem+env(safe-area-inset-bottom))]')
    expect(searchSrc).toContain('pb-[calc(1.5rem+env(safe-area-inset-bottom))]')
  })

  it('backoff fase-2 5000/8000 ms dan berhenti bila tidak ada kemajuan', () => {
    expect(hookSrc).toContain('const RETRY_DELAYS_MS = [5000, 8000]')
    expect(hookSrc).toContain('const MAX_PHASE2_ATTEMPTS = 2')
    expect(hookSrc).toContain('const fingerprint = `${r.items.length}|${next.join(\',\')}`')
    expect(hookSrc).toContain('const progressed = fingerprint !== prevPending')
    expect(hookSrc).toContain('if (next.length > 0 && attempt < MAX_PHASE2_ATTEMPTS && progressed && nextDelay != null) {')
  })
})
