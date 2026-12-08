/**
 * autoOffline.ts — Auto-Offline Favorit per seri (`title_key`).
 *
 * Fitur:
 * - Daftar opt-in `autoOffline` per `title_key` (disimpan per-akun di localStorage).
 * - Berjalan otomatis di background saat app dibuka untuk favorit yang di-opt-in,
 *   menggunakan `downloadChapterImages` dari `chapterOffline.ts`.
 * - Batas maks 10 chapter terbaru per seri.
 * - Auto-hapus cache chapter yang sudah selesai dibaca (`readMarks`).
 */

import { getUser } from './account'
import { unifiedApi } from './api'
import { downloadChapterImages } from './chapterOffline'
import {
  imgLiteSrc, imgSrc, imgSrcSet, pickHeadstartWidth, READER_WIDTHS, slowLink,
} from './imgUrl'
import { isEffectiveHemat } from './networkMode'
import { listFavorites } from './rakStore'
import { isChapterRead, subscribeReadMarks } from './readMarks'

/** Satu lebar proxy untuk auto-offline: 1 request/halaman, bukan 4. */
export function autoOfflineWidth(): number {
  return isEffectiveHemat() ? READER_WIDTHS[0] : pickHeadstartWidth()
}

const KEY_PREFIX = 'komik-auto-offline-v1'
const IMG_CACHE_NAME = 'komiku-img-v4'
export const MAX_AUTO_OFFLINE_CHAPTERS = 10
export const AUTO_OFFLINE_EVENT = 'komik-auto-offline-change'
export const AUTO_OFFLINE_PROGRESS_EVENT = 'komik-auto-offline-progress'

export interface AutoOfflineChapterRecord {
  number: string
  handle: string
  images: string[]
  cachedAt: number
}

interface AutoOfflineState {
  enabled: Record<string, boolean>
  cached: Record<string, AutoOfflineChapterRecord[]>
}

function storageKey(): string {
  const u = getUser()
  return u ? `${KEY_PREFIX}:${u}` : KEY_PREFIX
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function loadState(): AutoOfflineState {
  try {
    const raw = localStorage.getItem(storageKey())
    if (!raw) return { enabled: {}, cached: {} }
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return { enabled: {}, cached: {} }

    const enabled: Record<string, boolean> = {}
    if (isPlainObject(parsed.enabled)) {
      for (const [k, v] of Object.entries(parsed.enabled)) {
        if (v === true && k.trim() !== '') enabled[k] = true
      }
    }

    const cached: Record<string, AutoOfflineChapterRecord[]> = {}
    if (isPlainObject(parsed.cached)) {
      for (const [k, list] of Object.entries(parsed.cached)) {
        if (!Array.isArray(list)) continue
        const clean: AutoOfflineChapterRecord[] = []
        for (const item of list) {
          if (!isPlainObject(item)) continue
          if (typeof item.number !== 'string' || typeof item.handle !== 'string') continue
          if (!Array.isArray(item.images)) continue
          const images = item.images.filter((x): x is string => typeof x === 'string')
          const cachedAt = typeof item.cachedAt === 'number' && Number.isFinite(item.cachedAt) ? item.cachedAt : Date.now()
          clean.push({ number: item.number, handle: item.handle, images, cachedAt })
        }
        if (clean.length > 0) cached[k] = clean
      }
    }

    return { enabled, cached }
  } catch {
    return { enabled: {}, cached: {} }
  }
}

function saveState(state: AutoOfflineState): void {
  try {
    localStorage.setItem(storageKey(), JSON.stringify(state))
  } catch {
    /* storage penuh / mode privat */
  }
}

function emit(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(AUTO_OFFLINE_EVENT))
  }
  emitProgress()
}

export type AutoOfflineStatus =
  | 'idle'
  | 'running'
  | 'blocked'
  | 'completed'
  | 'partial'
  | 'failed'

export interface AutoOfflineProgress {
  active: number
  queued: number
  completed: number
  failed: number
  status: AutoOfflineStatus
  reason?: 'offline' | 'slow' | 'hemat'
}

let progress: AutoOfflineProgress = {
  active: 0,
  queued: 0,
  completed: 0,
  failed: 0,
  status: 'idle',
}

function setProgress(patch: Partial<AutoOfflineProgress>): void {
  progress = { ...progress, ...patch }
  emitProgress()
}

function emitProgress(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(AUTO_OFFLINE_PROGRESS_EVENT, { detail: getAutoOfflineProgress() }))
  }
}

/** Pasang listener progres; callback menerima snapshot tiap kali progres berubah. */
export function subscribeAutoOfflineEvents(
  cb?: (detail: AutoOfflineProgress) => void,
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {}
  }
  const onProgress = (e: Event) => {
    const detail = (e as CustomEvent<AutoOfflineProgress>).detail
    if (detail) cb?.(detail)
  }
  window.addEventListener(AUTO_OFFLINE_PROGRESS_EVENT, onProgress)
  return () => window.removeEventListener(AUTO_OFFLINE_PROGRESS_EVENT, onProgress)
}

/** Snapshot progres auto-offline (dipakai UI ringkas di FavoritePrefsControl). */
export function getAutoOfflineProgress(): AutoOfflineProgress {
  return { ...progress }
}

/**
 * Auto-offline background download diblokir saat koneksi lambat, mode hemat
 * data reader, atau perangkat offline — kuota jaringan user lebih penting.
 */
export function autoOfflineBlockReason(): 'offline' | 'slow' | 'hemat' | null {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline'
  // Label `slow` dipertahankan untuk sinyal statis Save-Data/2G (dipakai UI),
  // tapi keputusan blokir memakai satu sumber kebenaran `isEffectiveHemat()`.
  if (slowLink()) return 'slow'
  if (isEffectiveHemat()) return 'hemat'
  return null
}

export function isAutoOffline(titleKey: string | null | undefined): boolean {
  if (!titleKey) return false
  return !!loadState().enabled[titleKey]
}

export function setAutoOffline(titleKey: string, value: boolean): void {
  if (!titleKey) return
  const state = loadState()
  if (value) {
    state.enabled[titleKey] = true
  } else {
    delete state.enabled[titleKey]
  }
  saveState(state)
  emit()
}

export function toggleAutoOffline(titleKey: string): boolean {
  const next = !isAutoOffline(titleKey)
  setAutoOffline(titleKey, next)
  return next
}

export function listAutoOfflineKeys(): string[] {
  return Object.keys(loadState().enabled)
}

export function getAutoOfflineCached(titleKey: string): AutoOfflineChapterRecord[] {
  return loadState().cached[titleKey] ?? []
}

/**
 * Cari chapter auto-offline untuk sebuah nomor pada seri yang sama.
 * `handle` boleh berbeda dari handle saat di-cache (Auto routing bisa
 * berpindah sumber), jadi bila `titleKey` tersedia, seluruh entri seri itu
 * diperiksa tanpa mempedulikan handle. Tanpa `titleKey`, cocokkan handle.
 */
export function findAutoOfflineChapter(
  handle: string,
  number: string,
  titleKey?: string | null,
): AutoOfflineChapterRecord | null {
  if (!handle || !number) return null
  const state = loadState()
  const tk = titleKey?.trim()
  const lists = tk
    ? [state.cached[tk] ?? []]
    : Object.values(state.cached).map((list) =>
        list.filter((c) => c.handle === handle),
      )
  for (const list of lists) {
    const hit = list.find((c) => c.number === number)
    if (hit) return hit
  }
  return null
}

/** Hapus semua entri gambar chapter dari Cache Storage (komiku-img-v4). */
export async function purgeChapterImagesFromCache(images: string[]): Promise<void> {
  if (images.length === 0) return
  if (typeof caches === 'undefined') return
  try {
    const cache = await caches.open(IMG_CACHE_NAME)
    const urls: string[] = []
    for (const raw of images) {
      if (!raw) continue
      const srcSet = imgSrcSet(raw, READER_WIDTHS)
      if (srcSet) {
        for (const w of READER_WIDTHS) urls.push(imgSrc(raw, w))
        // Unduhan 1-width memakai tier lite (480w di hemat/slow). Hapus juga
        // kunci lite 640 supaya tidak ada entri yatim setelah cleanup.
        // `imgLiteSrc` menjamin format URL identik dengan chapterOffline /
        // ComicImage / SW (`?u=…&w=…&tier=lite`).
        urls.push(imgLiteSrc(raw, 480))
        urls.push(imgLiteSrc(raw, 640))
      } else {
        urls.push(raw)
      }
    }
    await Promise.all(urls.map((u) => cache.delete(u).catch(() => false)))
  } catch {
    /* Cache API tidak tersedia / gagal */
  }
}

/**
 * Hapus cache chapter auto-offline yang sudah selesai dibaca (`readMarks`).
 * Mengembalikan jumlah chapter yang dibersihkan.
 */
export async function cleanupReadAutoOfflineChapters(): Promise<number> {
  const state = loadState()
  let removed = 0
  const toPurge: string[] = []

  for (const [titleKey, list] of Object.entries(state.cached)) {
    const kept: AutoOfflineChapterRecord[] = []
    for (const ch of list) {
      if (isChapterRead(titleKey, ch.number)) {
        removed++
        toPurge.push(...ch.images)
      } else {
        kept.push(ch)
      }
    }
    if (kept.length > 0) state.cached[titleKey] = kept
    else delete state.cached[titleKey]
  }

  if (removed > 0) {
    saveState(state)
    await purgeChapterImagesFromCache(toPurge)
    emit()
  }
  return removed
}

let syncInFlight = false

/**
 * Jalankan sinkronisasi auto-offline di background untuk semua favorit yang
 * di-opt-in: bersihkan yang sudah dibaca, lalu unduh maks 10 chapter terbaru
 * yang belum dibaca.
 */
export async function syncAutoOfflineForFavorites(opts?: {
  signal?: AbortSignal
  widths?: readonly number[]
}): Promise<void> {
  if (syncInFlight) return
  const reason = autoOfflineBlockReason()
  if (reason) {
    setProgress({ active: 0, queued: 0, status: 'blocked', reason })
    return
  }
  syncInFlight = true
  let running = 0
  let queued = 0
  let completed = 0
  let failed = 0
  const bump = (patch: Partial<AutoOfflineProgress>) => {
    setProgress({ active: running, queued, completed, failed, ...patch })
  }
  bump({ status: 'running', reason: undefined })

  try {
    await cleanupReadAutoOfflineChapters()
    const favorites = listFavorites().filter((f) => isAutoOffline(f.title_key))
    if (favorites.length === 0) {
      bump({ status: 'completed' })
      return
    }

    // Satu lebar optimal dipilih sekali: auto-offline hemat kuota & request.
    const widths = opts?.widths ?? [autoOfflineWidth()]
    queued = favorites.length
    bump({ status: 'running' })

    for (const fav of favorites) {
      running++
      queued--
      bump({ status: 'running' })
      if (opts?.signal?.aborted) break
      try {
        const series = await unifiedApi.series(fav.handle, opts?.signal)
        const chapters = series.chapters ?? []
        if (chapters.length === 0) continue

        // Ambil maks 10 chapter terbaru yang belum dibaca (server umumnya kirim terbaru-dulu,
        // atau kita urutkan berdasar angka chapter desc jika numerik).
        const sorted = [...chapters].sort((a, b) => {
          const na = Number(a.number)
          const nb = Number(b.number)
          if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return nb - na
          return (b.updated_at ?? 0) - (a.updated_at ?? 0)
        })

        const targetChapters = sorted
          .filter((c) => !isChapterRead(fav.title_key, c.number))
          .slice(0, MAX_AUTO_OFFLINE_CHAPTERS)

        const state = loadState()
        const existing = state.cached[fav.title_key] ?? []
        const existingSet = new Set(existing.map((c) => c.number))

        for (const ch of targetChapters) {
          if (opts?.signal?.aborted) break
          if (existingSet.has(ch.number)) continue

          const chHandle = ch.handle || fav.handle
          const chData = await unifiedApi.chapter(chHandle, ch.number, opts?.signal)
          if (!chData.images || chData.images.length === 0) continue

          const res = await downloadChapterImages(chData.images, undefined, opts?.signal, { widths })
          if (res.ok > 0 && res.fail === 0) {
            completed++
            const freshState = loadState()
            const list = freshState.cached[fav.title_key] ?? []
            const updated = [
              { number: ch.number, handle: chHandle, images: chData.images, cachedAt: Date.now() },
              ...list.filter((x) => x.number !== ch.number),
            ]
            // Batas maks 10 chapter terbaru per seri; yang berlebih di-evict & purge.
            const evicted = updated.slice(MAX_AUTO_OFFLINE_CHAPTERS)
            freshState.cached[fav.title_key] = updated.slice(0, MAX_AUTO_OFFLINE_CHAPTERS)
            saveState(freshState)
            if (evicted.length > 0) {
              await purgeChapterImagesFromCache(evicted.flatMap((x) => x.images))
            }
            bump({ status: 'running' })
          } else {
            failed++
            bump({ status: 'running' })
          }
        }
      } catch {
        failed++
        /* kegagalan satu seri tidak memblokir seri lain */
      } finally {
        running--
        bump({ status: 'running' })
      }
    }
  } finally {
    syncInFlight = false
    bump({ active: 0, queued: 0, status: failed > 0 ? 'partial' : 'completed', reason: undefined })
  }
}

/** Jalankan satu sinkronisasi auto-offline dengan progres & gate jaringan. */
export async function runAutoOfflineSync(opts?: { signal?: AbortSignal }): Promise<void> {
  if (syncInFlight) return
  const reason = autoOfflineBlockReason()
  if (reason) {
    setProgress({ active: 0, queued: 0, status: 'blocked', reason })
    return
  }
  setProgress({ status: 'running', active: 1, queued: 0, reason: undefined })
  let completed = 0
  let failed = 0
  const off = subscribeAutoOfflineEvents((detail) => {
    completed = detail.completed
    failed = detail.failed
  })

  try {
    await syncAutoOfflineForFavorites(opts)
    // syncAutoOfflineForFavorites hanya menghitung chapter berhasil; hitung
    // ulang dari state supaya angka progres akhir benar-benar akurat.
    const fresh = loadState()
    completed = listAutoOfflineKeys().reduce((n, k) => n + (fresh.cached[k]?.length ?? 0), 0)
    setProgress({
      active: 0,
      queued: 0,
      completed,
      failed,
      status: failed > 0 ? 'partial' : 'completed',
      reason: undefined,
    })
  } catch {
    setProgress({ active: 0, queued: 0, failed, status: 'failed' })
  } finally {
    off()
  }
}

let autoOfflineStarted = false

/**
 * Pasang sinkronisasi auto-offline saat boot: bersihkan chapter terbaca saat
 * `readMarks` berubah, dan jadwalkan prefetch background setelah boot selesai.
 */
export function startAutoOfflineSync(): () => void {
  if (typeof window === 'undefined') return () => {}
  if (autoOfflineStarted) return () => {}
  autoOfflineStarted = true

  const controller = new AbortController()
  const offMarks = subscribeReadMarks(() => {
    void cleanupReadAutoOfflineChapters()
  })

  const timer = setTimeout(() => {
    void runAutoOfflineSync({ signal: controller.signal })
  }, 3000)

  return () => {
    clearTimeout(timer)
    controller.abort()
    offMarks()
    autoOfflineStarted = false
  }
}
