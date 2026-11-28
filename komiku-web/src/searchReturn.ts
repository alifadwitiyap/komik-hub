/**
 * Ingatan pergi-pulang halaman Cari → detail.
 *
 * Kontrak:
 * - Search menulis `writeSearchReturn()` saat user mengklik kartu (via
 *   event delegation di `[data-search-results]`).
 * - Detail membaca `readSearchReturn(location.state)`, lalu `navigate(-1)`
 *   atau `navigate('/cari' + qs, { replace: true, state: payload })`.
 * - Setelah dipakai, detail memanggil `clearSearchReturn()` supaya state
 *   kedua tidak dipakai ulang.
 *
 * STATE disimpan di `history.state.usr` (bukan sessionStorage mentah) supaya
 * tombol Kembali browser native ikut membawa payload. sessionStorage dipakai
 * sebagai cadangan kalau state hilang (mis. reload di detail dengan replace).
 * Akses localStorage/sessionStorage dibungkus try/catch (mode private).
 */

import type { Manga } from './types'

const KEY = 'komik-cari-return'

export type SearchReturnFilter = {
  source: string
  sort: string
  tipe: string
  status: string
  genre: string
  /** URL min_ch disimpan sebagai string; kosong = tanpa batas. */
  min_ch?: string
}

export interface SearchReturnState {
  query: string
  filter: SearchReturnFilter
  /** Halaman pencarian aktif (> 1); tidak disimpan bila <= 1. */
  page?: number
  /** Posisi scroll halaman Cari saat kartu diklik. */
  scrollY: number
  /** URL detail yang dituju — dipakai detail untuk cek cocok tidak. */
  href: string
}

function storage(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

/** Tulis state ke sessionStorage + history.state.usr (best effort). */
export function writeSearchReturn(payload: SearchReturnState): void {
  const s = storage()
  try {
    s?.setItem(KEY, JSON.stringify(payload))
  } catch {
    /* storage penuh / private mode — history.state masih dipakai */
  }
  try {
    const historyState = window.history.state
    const usr = historyState && typeof historyState === 'object' ? historyState.usr : undefined
    window.history.replaceState(
      { ...(historyState ?? {}), usr: { ...(usr ?? {}), cariReturn: payload } },
      '',
    )
  } catch {
    /* history.state bisa ditolak pada browser lama — cadangan tetap ada */
  }
}

/** Baca state dari navigasi; jatuh ke sessionStorage kalau tidak ada. */
export function readSearchReturn(state: unknown): SearchReturnState | null {
  const fromState = extract(state)
  if (fromState) return fromState
  const s = storage()
  try {
    const raw = s?.getItem(KEY)
    return raw ? parse(raw) : null
  } catch {
    return null
  }
}

/** Hapus cadangan sessionStorage setelah state navigasi dikonsumsi. */
export function clearSearchReturn(): void {
  const s = storage()
  try {
    s?.removeItem(KEY)
  } catch {
    /* abaikan */
  }
  try {
    const historyState = window.history.state
    if (!historyState || typeof historyState !== 'object') return
    const usr = (historyState as { usr?: Record<string, unknown> }).usr
    if (!usr || !('cariReturn' in usr)) return
    const nextUsr = { ...usr }
    delete nextUsr.cariReturn
    window.history.replaceState({ ...historyState, usr: nextUsr }, '')
  } catch {
    /* abaikan */
  }
}

/**
 * Pulihkan fokus keyboard ke tautan kartu asal (`saved.href`) TEPAT setelah
 * scroll halaman Cari direstorasi. Keyboard user kembali persis di kartu yang
 * mereka buka, bukan di atas halaman. `preventScroll: true` wajib: memindahkan
 * fokus tidak boleh menggeser scroll yang baru saja dipulihkan.
 *
 * Null-safe di semua arah: tanpa DOM (env node/test), href kosong, atau tidak
 * ada tautan cocok → tidak terjadi apa-apa dan mengembalikan null.
 */
export function restoreSearchFocus(href: string, root?: ParentNode): HTMLElement | null {
  if (!href) return null
  let scope: ParentNode
  try {
    scope = root ?? document
  } catch {
    return null
  }
  try {
    const links = scope.querySelectorAll('[data-search-results] a[href]')
    for (const link of links) {
      // Cocokkan `getAttribute('href')` apa adanya — sama seperti saat
      // writeSearchReturn membaca href dari tautan (jangan resolve URL).
      if (link.getAttribute('href') === href) {
        const el = link as HTMLElement
        el.focus({ preventScroll: true })
        return el
      }
    }
  } catch {
    return null
  }
  return null
}

/** Query string URL Cari dari payload (dipakai detail saat Kembali). */
export function searchReturnQuery(payload: SearchReturnState): string {
  const p = new URLSearchParams()
  if (payload.query) p.set('q', payload.query)
  if (typeof payload.page === 'number' && Number.isSafeInteger(payload.page) && payload.page > 1) {
    p.set('page', String(payload.page))
  }
  for (const [key, value] of Object.entries(payload.filter)) {
    const isDefault =
      (key === 'source' && value === 'semua') || (key === 'sort' && value === 'terbaru')
    if (!value || isDefault) continue
    p.set(key, value)
  }
  const qs = p.toString()
  return qs ? `?${qs}` : ''
}

function extract(state: unknown): SearchReturnState | null {
  if (!state || typeof state !== 'object') return null
  const cari = (state as { cariReturn?: unknown }).cariReturn
  return cari ? parse(JSON.stringify(cari)) : null
}

function parse(raw: string): SearchReturnState | null {
  try {
    const v = JSON.parse(raw) as Partial<SearchReturnState>
    if (!v || typeof v.query !== 'string' || !v.filter || typeof v.filter !== 'object') return null
    const f = v.filter
    if (
      typeof f.source !== 'string' ||
      typeof f.sort !== 'string' ||
      typeof f.tipe !== 'string' ||
      typeof f.status !== 'string' ||
      typeof f.genre !== 'string'
    ) {
      return null
    }
    // min_ch boleh datang sebagai string (URL) atau number (state lama/API);
    // simpan sebagai string supaya searchReturnQuery tinggal memakainya.
    const rawMin = (f as { min_ch?: unknown }).min_ch
    const minCh =
      typeof rawMin === 'string' && /^\d+$/.test(rawMin)
        ? rawMin
        : typeof rawMin === 'number' && Number.isFinite(rawMin) && rawMin > 0
          ? String(Math.trunc(rawMin))
          : ''
    const rawPage = (v as { page?: unknown }).page
    const pageNum =
      typeof rawPage === 'number'
        ? rawPage
        : typeof rawPage === 'string' && /^\d+$/.test(rawPage)
          ? Number(rawPage)
          : 0
    const page = Number.isSafeInteger(pageNum) && pageNum > 1 ? pageNum : undefined
    return {
      query: v.query,
      filter: {
        source: f.source,
        sort: f.sort,
        tipe: f.tipe,
        status: f.status,
        genre: f.genre,
        // Kunci optional: payload lama tanpa min_ch tetap utuh saat dipulihkan.
        ...(minCh ? { min_ch: minCh } : {}),
      },
      ...(page ? { page } : {}),
      scrollY: typeof v.scrollY === 'number' && Number.isFinite(v.scrollY) ? v.scrollY : 0,
      href: typeof v.href === 'string' ? v.href : '',
    }
  } catch {
    return null
  }
}

export interface ExploreCacheEntry {
  items: Manga[]
  listPage: number
  hasMore: boolean
  listFailed: number
  listSourcesTotal: number
}

const EXPLORE_CACHE_MAX = 5
const exploreCache = new Map<string, ExploreCacheEntry>()

export function exploreCacheKey(parts: {
  tipe: string | null
  status: string | null
  genre: string | null
  src: string | null
  srt: string | null
  minCh: number | null
}): string {
  return [
    parts.tipe ?? '',
    parts.status ?? '',
    parts.genre ?? '',
    parts.src ?? '',
    parts.srt ?? '',
    parts.minCh ?? '',
  ].join('|')
}

export function readExploreCache(key: string): ExploreCacheEntry | null {
  const entry = exploreCache.get(key)
  if (!entry) return null
  exploreCache.delete(key)
  exploreCache.set(key, entry)
  return entry
}

export function writeExploreCache(key: string, entry: ExploreCacheEntry): void {
  if (exploreCache.has(key)) exploreCache.delete(key)
  exploreCache.set(key, entry)
  while (exploreCache.size > EXPLORE_CACHE_MAX) {
    const oldest = exploreCache.keys().next().value
    if (oldest === undefined) break
    exploreCache.delete(oldest)
  }
}

export function deleteExploreCache(key: string): void {
  exploreCache.delete(key)
}
