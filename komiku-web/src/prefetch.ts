/**
 * Intent prefetching detail series — cache in-memory ber-TTL pendek dengan
 * dedup in-flight. Dipakai saat pointer hover / touch-start pada kartu agar
 * klik berikutnya tidak menunggu network (0 ms) saat halaman detail mount.
 *
 * Modul ini sengaja TIDAK meng-import `api.ts` (api.ts meng-import modul ini
 * untuk membaca cache). Fetcher didaftarkan sekali dari api.ts lewat
 * `registerSeriesFetcher`, sehingga tidak ada siklus import.
 */

import type { ChapterResponse, UnifiedChapter, UnifiedSeries } from './types'
import { slowLink } from './imgUrl'

/** Masa segar entri. 30 detik cukup untuk satu sesi jelajah kartu. */
export const PREFETCH_TTL_MS = 30_000
/** Jumlah entri maksimum (LRU) — jangan sampai cache membengkak di feed panjang. */
export const PREFETCH_MAX_ENTRIES = 40

interface Entry {
  value?: UnifiedSeries
  promise?: Promise<UnifiedSeries>
  /** epoch millis saat entri dibuat / terakhir dipakai. */
  at: number
}

const cache = new Map<string, Entry>()

/** Fetcher aktual; disuntik oleh api.ts (unifiedApi.series tanpa override). */
let fetcher: ((handle: string) => Promise<UnifiedSeries>) | null = null

export function registerSeriesFetcher(fn: (handle: string) => Promise<UnifiedSeries>): void {
  fetcher = fn
}

/** Hapus entri paling lama sampai cache ≤ batas. Map insert-order = LRU. */
function evict(): void {
  while (cache.size > PREFETCH_MAX_ENTRIES) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    cache.delete(oldest.value)
  }
}

/** Sentuh entri supaya naik ke posisi paling baru di LRU. */
function touch(handle: string, entry: Entry): void {
  cache.delete(handle)
  cache.set(handle, entry)
}

function fresh(entry: Entry | undefined): entry is Entry {
  if (!entry) return false
  return Date.now() - entry.at < PREFETCH_TTL_MS
}

/**
 * Ambil entri segar/in-flight. Dipanggil unifiedApi.series untuk short-circuit
 * saat tidak ada `source` override / `lastSource` / opsi khusus lain.
 *
 * - value segar → Promise.resolve(value) (0 ms, tidak fetch)
 * - promise in-flight → promise yang SAMA (dedup)
 * - kadaluarsa / tidak ada → undefined (pemanggil fetch normal)
 */
export function getPrefetchedSeries(handle: string): Promise<UnifiedSeries> | undefined {
  const entry = cache.get(handle)
  if (!fresh(entry)) {
    if (entry) cache.delete(handle)
    return undefined
  }
  touch(handle, entry)
  if (entry.value !== undefined) return Promise.resolve(entry.value)
  if (entry.promise) return entry.promise
  return undefined
}

/**
 * Mulai (atau gabung) prefetch satu handle. Mengabaikan mode hemat data —
 * di slowLink() tidak ada request sama sekali. Promise yang gagal dibuang
 * dari cache supaya klik berikutnya bisa mencoba ulang dengan normal path.
 */
export function prefetchSeries(handle: string): Promise<UnifiedSeries> | undefined {
  if (!handle || slowLink() || !fetcher) return undefined
  const entry = cache.get(handle)
  if (fresh(entry)) {
    touch(handle, entry)
    if (entry.value !== undefined || entry.promise) return entry.promise ?? Promise.resolve(entry.value!)
  }
  const promise = fetcher(handle)
  const next: Entry = { promise, at: Date.now() }
  cache.set(handle, next)
  evict()
  promise.then(
    (value) => {
      // Jangan timpa entri yang sudah diganti (evict / prefetch baru).
      if (cache.get(handle) !== next) return
      // Polling fase kedua harus meminta hasil merge terbaru.
      if (value.pending?.length) {
        cache.delete(handle)
        return
      }
      next.value = value
      next.promise = undefined
      next.at = Date.now()
    },
    () => {
      if (cache.get(handle) === next) cache.delete(handle)
    },
  )
  return promise
}

/** Reset seluruh cache — dipakai unit test / saat akun berganti. */
export function clearPrefetchCache(): void {
  cache.clear()
}

// ------------------------------------------------------------------ chapter

/** Masa segar entri chapter (90 detik — cukup untuk satu sesi baca berurutan). */
export const CHAPTER_PREFETCH_TTL_MS = 90_000
/** Batas entri chapter (dua alias per chapter → maks 30 alias = 15 chapter). */
export const CHAPTER_PREFETCH_MAX_ENTRIES = 30

/** Chapter mentah (`UnifiedChapter`) maupun hasil adaptor (`ChapterResponse`). */
export type CachedChapter = UnifiedChapter | ChapterResponse

interface ChapterEntry {
  value: CachedChapter
  at: number
}

/**
 * Cache chapter per alias key:
 *   - Auto        : `handle:num` dan `titleKey:num` (tanpa source → bebas pakai
 *                   cache dari handle sumber lain untuk seri yang sama).
 *   - Manual lock : `handle:num:src=X` — terisolasi, TIDAK pernah membaca atau
 *                   menulis cache Auto / cache sumber lain.
 */
const chapterCache = new Map<string, ChapterEntry>()

function chapterKey(
  handle: string,
  number: string,
  source?: string | null,
  titleKey?: string | null,
): string[] {
  const num = String(number).trim()
  const h = String(handle).trim()
  const src = source?.trim()
  if (src) return [`${h}:${num}:src=${src}`]
  const keys = h ? [`${h}:${num}`] : []
  const tk = titleKey?.trim()
  if (tk) keys.push(`${tk}:${num}`)
  return keys
}

/** Ambil chapter segar dari cache in-memory. `undefined` = miss / kadaluarsa. */
export function getCachedChapter(
  handle: string,
  number: string,
  source?: string | null,
  titleKey?: string | null,
): CachedChapter | undefined {
  for (const key of chapterKey(handle, number, source, titleKey)) {
    const entry = chapterCache.get(key)
    if (!entry) continue
    if (Date.now() - entry.at >= CHAPTER_PREFETCH_TTL_MS) {
      chapterCache.delete(key)
      continue
    }
    // Sentuh supaya entri naik ke posisi paling baru (LRU).
    chapterCache.delete(key)
    chapterCache.set(key, entry)
    return entry.value
  }
  return undefined
}

/** Simpan chapter ke SEMUA alias yang relevan (handle + titleKey untuk Auto). */
export function setCachedChapter(
  chapter: CachedChapter,
  handle: string,
  number: string,
  source?: string | null,
  titleKey?: string | null,
): void {
  const at = Date.now()
  for (const key of chapterKey(handle, number, source, titleKey)) {
    chapterCache.delete(key)
    chapterCache.set(key, { value: chapter, at })
    while (chapterCache.size > CHAPTER_PREFETCH_MAX_ENTRIES) {
      const oldest = chapterCache.keys().next()
      if (oldest.done) break
      chapterCache.delete(oldest.value)
    }
  }
}

/** Hapus seluruh cache chapter in-memory (test / refresh total). */
export function clearChapterPrefetchCache(): void {
  chapterCache.clear()
}

// ---------------------------------------------------------------- intent UI

/** Delay hover mouse sebelum prefetch (ms). Touch langsung tanpa jeda. */
export const PREFETCH_HOVER_DELAY_MS = 80

/**
 * Handler ringkas untuk dipasang di kartu:
 *   {...prefetchHandlers(handle)}  // onPointerEnter/onPointerLeave/onTouchStart
 *
 * Hanya pointer mouse (`pointerType === 'mouse'`) yang debounce 80ms;
 * pen / touch langsung jalan. Timer dibersihkan saat pointer keluar supaya
 * kartu yang dilewati cepat tidak memicu request sia-sia.
 *
 * Kembalikan `dispose` terpisah (bukan bagian dari object handler) supaya
 * penyebaran `{...handlers}` ke elemen <Link> tidak meneteskan prop `dispose`
 * ke DOM.
 */
export function createPrefetchHandlers(handle: string) {
  let timer: ReturnType<typeof setTimeout> | null = null
  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
  return {
    handlers: {
      onPointerEnter: (e: { pointerType?: string }) => {
        if (e.pointerType && e.pointerType !== 'mouse') {
          prefetchSeries(handle)
          return
        }
        cancel()
        timer = setTimeout(() => {
          timer = null
          prefetchSeries(handle)
        }, PREFETCH_HOVER_DELAY_MS)
      },
      onPointerLeave: cancel,
      onTouchStart: () => {
        cancel()
        prefetchSeries(handle)
      },
    },
    dispose: cancel,
  }
}
