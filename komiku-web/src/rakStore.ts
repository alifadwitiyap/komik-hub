import { getUser } from './account'
import type { SnoozeTarget } from './types'

/**
 * Rak Buku — localStorage store lintas-sumber via title_key.
 * Key localStorage: 'komik-rak-v1' / 'komik-rak-v1:<username>' (per-akun).
 * title_key dari server (MangaOut.title_key) — JANGAN reimplement normalisasi di JS.
 */

const KEY = 'komik-rak-v1'
const HISTORY_MAX = 200

/** Key localStorage per-akun: akun beda dapat rak terpisah. */
function rakKey(): string {
  const u = getUser()
  return u ? `${KEY}:${u}` : KEY
}

export interface RakManga {
  title: string
  cover_url: string | null
  handle: string
  source: string
}

export interface FavoriteEntry extends RakManga {
  title_key: string
  loved_at: number
  snooze_target?: SnoozeTarget
  snoozed_count?: number
  harvest_ready?: boolean
}

export interface HistoryEntry extends RakManga {
  title_key: string
  last_chapter: string
  updated_at: number
}

interface RakData {
  favorites: Record<string, FavoriteEntry>
  history: Record<string, HistoryEntry>
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function cleanSnoozeTarget(v: unknown): SnoozeTarget | undefined {
  if (v === 0 || v === 3 || v === 5 || v === 10) return v
  return undefined
}

function cleanHandle(handle: unknown, source: string): string | null {
  if (typeof handle !== 'string') return null
  if (handle.includes(':')) return handle
  return source === 'komiku' && /^\d+$/.test(handle) ? `komiku:${handle}` : null
}

function cleanFavorite(v: unknown): FavoriteEntry | null {
  if (!isPlainObject(v)) return null
  if (typeof v.title_key !== 'string' || v.title_key.trim() === '') return null
  if (typeof v.title !== 'string' || v.title.trim() === '') return null
  if (typeof v.source !== 'string') return null
  const handle = cleanHandle(v.handle, v.source)
  if (!handle) return null
  if (!Number.isFinite(v.loved_at)) return null
  const snooze_target = cleanSnoozeTarget(v.snooze_target)
  const snoozed_count = typeof v.snoozed_count === 'number' && Number.isFinite(v.snoozed_count) && v.snoozed_count >= 0 ? Math.trunc(v.snoozed_count) : undefined
  const harvest_ready = typeof v.harvest_ready === 'boolean' ? v.harvest_ready : undefined
  return {
    title_key: v.title_key,
    title: v.title,
    cover_url: typeof v.cover_url === 'string' ? v.cover_url : null,
    handle,
    source: v.source,
    loved_at: v.loved_at as number,
    ...(snooze_target !== undefined ? { snooze_target } : {}),
    ...(snoozed_count !== undefined ? { snoozed_count } : {}),
    ...(harvest_ready !== undefined ? { harvest_ready } : {}),
  }
}

function cleanHistory(v: unknown): HistoryEntry | null {
  if (!isPlainObject(v)) return null
  if (typeof v.title_key !== 'string' || v.title_key.trim() === '') return null
  if (typeof v.title !== 'string' || v.title.trim() === '') return null
  if (typeof v.source !== 'string') return null
  const handle = cleanHandle(v.handle, v.source)
  if (!handle) return null
  if (!Number.isFinite(v.updated_at)) return null
  // last_chapter: string apa adanya; number → coerce; lainnya → drop
  let last_chapter: string
  if (typeof v.last_chapter === 'string') last_chapter = v.last_chapter
  else if (typeof v.last_chapter === 'number' && Number.isFinite(v.last_chapter)) last_chapter = String(v.last_chapter)
  else return null
  return {
    title_key: v.title_key,
    title: v.title,
    cover_url: typeof v.cover_url === 'string' ? v.cover_url : null,
    handle,
    source: v.source,
    last_chapter,
    updated_at: v.updated_at as number,
  }
}

function cleanRecord<T>(v: unknown, clean: (x: unknown) => T | null): Record<string, T> {
  const out: Record<string, T> = {}
  if (!isPlainObject(v)) return out
  for (const [k, x] of Object.entries(v)) {
    const e = clean(x)
    if (e) out[k] = e
  }
  return out
}

let parsedCache: { key: string; raw: string; data: RakData } | null = null

function cloneRakData(data: RakData): RakData {
  return {
    favorites: { ...data.favorites },
    history: { ...data.history },
  }
}

function load(): RakData {
  try {
    const key = rakKey()
    const raw = localStorage.getItem(key)
    if (!raw) {
      parsedCache = null
      return { favorites: {}, history: {} }
    }
    if (parsedCache && parsedCache.key === key && parsedCache.raw === raw) {
      return cloneRakData(parsedCache.data)
    }
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return { favorites: {}, history: {} }
    const data: RakData = {
      favorites: cleanRecord(parsed.favorites, cleanFavorite),
      history: cleanRecord(parsed.history, cleanHistory),
    }
    parsedCache = { key, raw, data }
    return cloneRakData(data)
  } catch {
    return { favorites: {}, history: {} }
  }
}

function save(data: RakData): void {
  try {
    const key = rakKey()
    const raw = JSON.stringify(data)
    localStorage.setItem(key, raw)
    parsedCache = { key, raw, data: cloneRakData(data) }
  } catch {
    /* storage penuh / mode privat */
  }
}

function emit(): void {
  // dijaga supaya modul bisa diimpor & diuji di node (tanpa DOM)
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('rak-change'))
  }
}

/**
 * Ganti SELURUH daftar favorit dengan snapshot dari server (hydrate).
 *
 * `silent: true` = JANGAN memancarkan `rak-change`. Ini bukan opsi kosmetik:
 * `notifStore` mendengarkan `rak-change` untuk push, jadi hydrate yang memancar
 * akan memicu push balik tepat setelah pull — membuang favorit server yang baru
 * saja kita adopsi (lihat spec §5, urutan hydrate-sebelum-push).
 *
 * Riwayat (`history`) TIDAK disentuh: server belum menyimpan riwayat baca, dan
 * snapshot favorit tidak boleh menghapus riwayat lokal device ini.
 */
export function replaceFavorites(
  entries: Array<
    RakManga & {
      title_key: string
      loved_at?: number
      snooze_target?: SnoozeTarget
      snoozed_count?: number
      harvest_ready?: boolean
    }
  >,
  opts?: { silent?: boolean },
): void {
  const data = load()
  const prev = data.favorites
  const favorites: Record<string, FavoriteEntry> = {}
  for (const e of entries) {
    const handle = cleanHandle(e.handle, e.source)
    if (!handle) continue
    const old = prev[e.title_key]
    const snooze_target = cleanSnoozeTarget(e.snooze_target) ?? old?.snooze_target
    const snoozed_count = e.snoozed_count ?? old?.snoozed_count
    const harvest_ready = e.harvest_ready ?? old?.harvest_ready
    favorites[e.title_key] = {
      title_key: e.title_key,
      title: e.title,
      cover_url: e.cover_url,
      handle,
      source: e.source,
      loved_at: e.loved_at ?? Date.now(),
      ...(snooze_target !== undefined ? { snooze_target } : {}),
      ...(snoozed_count !== undefined ? { snoozed_count } : {}),
      ...(harvest_ready !== undefined ? { harvest_ready } : {}),
    }
  }
  data.favorites = favorites
  save(data)
  if (!opts?.silent) emit()
}

export function setFavoriteSnooze(title_key: string, snooze_target: SnoozeTarget): void {
  const data = load()
  const fav = data.favorites[title_key]
  if (!fav) return
  fav.snooze_target = snooze_target
  if (snooze_target === 0) {
    fav.snoozed_count = 0
    fav.harvest_ready = false
  } else {
    const count = fav.snoozed_count ?? 0
    fav.harvest_ready = count >= snooze_target
  }
  save(data)
  emit()
}

export function syncFavoriteSnoozeMeta(
  entries: Array<{
    title_key: string
    snooze_target?: SnoozeTarget
    snoozed_count?: number
    harvest_ready?: boolean
  }>,
): void {
  if (entries.length === 0) return
  const data = load()
  let changed = false
  for (const e of entries) {
    const fav = data.favorites[e.title_key]
    if (!fav) continue
    const nextTarget = cleanSnoozeTarget(e.snooze_target)
    if (nextTarget !== undefined && fav.snooze_target !== nextTarget) {
      fav.snooze_target = nextTarget
      changed = true
    }
    if (typeof e.snoozed_count === 'number' && fav.snoozed_count !== e.snoozed_count) {
      fav.snoozed_count = e.snoozed_count
      changed = true
    }
    if (typeof e.harvest_ready === 'boolean' && fav.harvest_ready !== e.harvest_ready) {
      fav.harvest_ready = e.harvest_ready
      changed = true
    }
  }
  if (changed) {
    save(data)
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('rak-snooze-sync'))
    }
  }
}

export function toggleFavorite(manga: RakManga & { title_key: string }): void {
  const data = load()
  if (data.favorites[manga.title_key]) {
    delete data.favorites[manga.title_key]
  } else {
    const handle = cleanHandle(manga.handle, manga.source)
    if (!handle) return
    data.favorites[manga.title_key] = {
      title_key: manga.title_key,
      title: manga.title,
      cover_url: manga.cover_url,
      handle,
      source: manga.source,
      loved_at: Date.now(),
    }
  }
  save(data)
  emit()
}

export function isFavorite(title_key: string): boolean {
  const data = load()
  return !!data.favorites[title_key]
}

export function recordRead(manga: RakManga & { title_key: string }, chapter_number: string): void {
  const handle = cleanHandle(manga.handle, manga.source)
  if (!handle) return
  const data = load()
  data.history[manga.title_key] = {
    title_key: manga.title_key,
    title: manga.title,
    cover_url: manga.cover_url,
    handle,
    source: manga.source,
    last_chapter: chapter_number,
    updated_at: Date.now(),
  }
  // eviction: maks 200 entri, buang yang terlama
  const entries = Object.entries(data.history).sort((a, b) => b[1].updated_at - a[1].updated_at)
  if (entries.length > HISTORY_MAX) {
    data.history = Object.fromEntries(entries.slice(0, HISTORY_MAX))
  }
  save(data)
  emit()
}

export function listHistory(): HistoryEntry[] {
  const data = load()
  return Object.values(data.history).sort((a, b) => b.updated_at - a.updated_at)
}

export function removeHistory(title_key: string): void {
  const data = load()
  delete data.history[title_key]
  for (const [k, v] of Object.entries(data.history)) {
    if (v.title_key === title_key) delete data.history[k]
  }
  save(data)
  emit()
}

export function listFavorites(): FavoriteEntry[] {
  const data = load()
  return Object.values(data.favorites).sort((a, b) => b.loved_at - a.loved_at)
}

/** Status rak versi plan UX lanjutan. */
export type RakTab = 'semua' | 'sedang' | 'ingin' | 'selesai' | 'unduhan'

/** Alias URL lama tetap membuka panel yang sama (tautan lama tidak putus). */
const RAK_TAB_ALIASES: Record<string, RakTab> = {
  semua: 'semua',
  terbaru: 'semua',
  riwayat: 'sedang',
  sedang: 'sedang',
  sejarah: 'sedang',
  ingin: 'ingin',
  favorit: 'ingin',
  selesai: 'selesai',
  unduhan: 'unduhan',
}

/** Tab awal Rak = "Riwayat baca" (nilai tak dikenal / tanpa query ikut di sini). */
export function normalizeRakTab(raw: string | null | undefined): RakTab {
  return RAK_TAB_ALIASES[String(raw ?? '').trim().toLowerCase()] ?? 'sedang'
}

/** Query kanonik — tab awal 'sedang' memakai URL bersih (warisan ?tab=sejarah). */
export function rakTabQuery(tab: RakTab): Record<string, string> {
  return tab === 'sedang' ? {} : { tab }
}
