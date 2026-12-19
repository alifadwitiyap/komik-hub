import { api, unifiedApi, type ReaderWarmHint } from './api'
import { findAutoOfflineChapter } from './autoOffline'
import { getCachedChapter, setCachedChapter } from './prefetch'
import type {
  Chapter,
  ChapterResponse,
  ChapterNav,
  Manga,
  MangaOut,
  UnifiedChapter,
  UnifiedSeries,
} from './types'
import { registerProxyableUrls } from './imgUrl'

/** Mode baca yang ikut disimpan di ProgressEntry. */
export type ReadingMode = 'normal' | 'marathon'

/**
 * Identitas chapter = STRING apa adanya. `String(trim())` saja — TANPA
 * `Number()`, `parseInt`, leading-zero stripping, atau perbandingan numerik.
 * "0" dan "00.1" adalah dua chapter berbeda dan harus tetap berbeda.
 */
export function toChapterId(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return ''
  return String(raw).trim()
}

/**
 * Jembatan dua flow baca tanpa menduplikasi komponen Reader.
 *
 * Kunci chapter ("chapter key"):
 *   - komiku lama : id numerik apa adanya, mis. "6427"
 *   - unified     : "sumber:native_id:nomor", mis. "komiku:1234:57"
 *
 * Nomor chapter adalah STRING (bisa "1195", "1.5", "extra-9") — jadi pemisahan
 * pakai ":" (tidak mungkin ada di nomor) dan bagian akhir tidak pernah
 * diparse jadi number. Semua yang berbasis kunci (progress, anchor posisi,
 * offline manifest) memakai bentuk yang sama, jadi riwayat baca campuran dua
 * flow tetap nyambung.
 */

/**
 * Data series per handle — diisi sekali, dipakai lintas chapter maraton
 * DAN oleh rak (title_key untuk favorit/sejarah LINTAS-SUMBER).
 */
export interface SeriesLite {
  title: string
  title_key: string
  cover_url: string | null
}

const liteCache = new Map<string, SeriesLite>()

/** Simpan snapshot series per handle (judul + title_key + sampul). */
export function rememberSeriesLite(handle: string, lite: SeriesLite): void {
  if (handle && lite.title) liteCache.set(handle, lite)
}

/**
 * Ambil snapshot series dari cache lokal tanpa request. Null kalau handle
 * belum pernah terlihat (detail belum dibuka / chapter belum dimuat).
 * Dipakai halaman detail untuk menggambar shell lokal seketika.
 */
export function getSeriesLite(handle: string): SeriesLite | null {
  return liteCache.get(handle) ?? null
}

/** Judul manga per handle — kompatibilitas (SeriesUnified memakainya). */
export function rememberSeriesTitle(handle: string, title: string): void {
  if (!handle || !title) return
  const existing = liteCache.get(handle)
  liteCache.set(handle, {
    title,
    title_key: existing?.title_key ?? '',
    cover_url: existing?.cover_url ?? null,
  })
}

/** "sumber:native_id:nomor" → { handle, number }. null kalau kunci komiku lama. */
export function parseUnifiedKey(
  key: string,
): { handle: string; number: string } | null {
  const i = key.lastIndexOf(':')
  if (i <= 0) return null
  return { handle: key.slice(0, i), number: key.slice(i + 1) }
}

/** Bangun kunci chapter unified. */
export function unifiedKey(handle: string, number: string): string {
  return `${handle}:${number}`
}

/** Gabung param route (bentuk lama atau handle+nomer) jadi satu kunci. */
export function chapterKeyOf(
  chapterId: string | undefined,
  handle: string | undefined,
  number: string | undefined,
): string {
  if (handle && number) return unifiedKey(handle, number)
  return chapterId ?? ''
}

/** URL halaman baca untuk sebuah kunci chapter. */
export function readerHref(key: string): string {
  const u = parseUnifiedKey(key)
  return u ? `/baca/${u.handle}/${u.number}` : `/baca/${key}`
}

/** URL halaman maraton untuk sebuah kunci chapter. */
export function marathonHref(key: string): string {
  const u = parseUnifiedKey(key)
  return u ? `/maraton/${u.handle}/${u.number}` : `/maraton/${key}`
}

/** URL halaman detail manga: handle unified atau id komiku lama. */
export function seriesHref(seriesId: string | number | null | undefined): string | null {
  if (seriesId == null || seriesId === '') return null
  return `/manga/${seriesId}`
}

/**
 * URL untuk FAB "Lanjut baca" dari entri sejarah rak. Null kalau rak kosong
 * (atau entri tak lengkap) → FAB disembunyikan. Dipisah dari komponen supaya
 * aturan "kosong → sembunyi" bisa diuji tanpa render.
 *
 * `mode` menentukan tujuan: `reader` (default) membuka reader satu chapter,
 * `marathon` membuka mode maraton di chapter yang sama. Maraton dipakai kalau
 * sesi terakhir pembaca untuk series itu memang maraton — kalau tidak, orang
 * yang sedang maraton dilempar ke reader biasa dan rantainya putus.
 */
export function resumeHref(
  entry: { handle: string; last_chapter: string } | null | undefined,
  mode: 'reader' | 'marathon' = 'reader',
): string | null {
  if (!entry || !entry.handle || !entry.last_chapter) return null
  const key = `${entry.handle}:${entry.last_chapter}`
  return mode === 'marathon' ? marathonHref(key) : readerHref(key)
}

/**
 * URL "lanjut" untuk sebuah kunci chapter yang sudah diketahui (dipakai halaman
 * series, yang punya kunci chapter persis dari progress). Sama seperti
 * `resumeHref`, `mode` menentukan reader atau maraton.
 */
export function chapterResumeHref(
  key: string | null | undefined,
  mode: 'reader' | 'marathon' = 'reader',
): string | null {
  if (!key) return null
  return mode === 'marathon' ? marathonHref(key) : readerHref(key)
}

function chapterEntry(handle: string, number: string): Chapter {
  return {
    id: unifiedKey(handle, number),
    name: `Chapter ${number}`,
    number,
    handle,
    source: handle.split(':')[0],
  }
}

/**
 * Adaptor respons unified → bentuk `ChapterResponse` yang sudah dipakai
 * Reader/ReaderMarathon. Membuat adapter (bukan komponen reader duplikat)
 * berarti SEMUA fitur reader — anchor posisi, maraton, sheet download,
 * preferensi, prefetch SW — otomatis jalan untuk sumber non-komiku.
 *
 * `lite` = snapshot series dari panggilan /unified/series yang SUDAH dilakukan
 * loadChapter (hemat request) — membawa title_key untuk rak.
 */
function fromUnified(
  u: {
    title: string
    number: string
    images: string[]
    image_sizes?: [number, number][] | null
    micro_previews?: (string | null)[] | null
    prev: ChapterNav | null
    next: ChapterNav | null
    source: string
    switched_from?: string
    note?: string
    routed_by_speed?: boolean
    routing_reason?: string
    from_cache?: boolean
    direct_cdn_enabled?: boolean
  },
  handle: string,
  lite: SeriesLite | null,
): ChapterResponse {
  const series: Manga = {
    // seriesId memakai handle yang diminta (route asal) → riwayat "lanjut baca"
    // nyambung ke halaman series per sumber, bukan numpuk di satu id komiku.
    id: handle,
    title: lite?.title ?? handle,
    // sumber yang MELAYANI halaman ini (bisa beda dari handle saat fallback)
    source: u.source,
    cover: lite?.cover_url ?? null,
  }
  const nav = (n: ChapterNav | null): Chapter | null =>
    n == null ? null : chapterEntry(n.handle, n.number)
  return {
    chapter: {
      id: unifiedKey(handle, u.number),
      name: u.title || `Chapter ${u.number}`,
      number: u.number,
      source: u.source,
      handle,
      previous: nav(u.prev),
      next: nav(u.next),
    },
    images: u.images ?? [],
    image_sizes: u.image_sizes ?? null,
    micro_previews: u.micro_previews ?? null,
    series,
    source: u.source,
    switched_from: u.switched_from ?? null,
    note: u.note ?? null,
    routed_by_speed: u.routed_by_speed,
    routing_reason: u.routing_reason,
    from_cache: u.from_cache,
    // rak (favorit/sejarah) lintas-sumber: title_key dari server
    title_key: lite?.title_key || undefined,
    series_handle: handle,
    series_cover: lite?.cover_url ?? null,
    direct_cdn_enabled: u.direct_cdn_enabled,
  }
}

/**
 * Respons chapter unified + `series_title`. Field ini dikirim server (lihat
 * `u_chapter` di unified.rs) tapi belum ada di tipe `UnifiedChapter`, jadi
 * dideklarasikan lokal di sini supaya perubahan tetap satu file.
 */
type ChapterWithSeriesTitle = UnifiedChapter & { series_title?: string | null }

/** Snapshot series dari respons unified (judul + title_key + sampul). */
export function liteOfSeries(s: UnifiedSeries): SeriesLite {
  const m = s.manga as MangaOut
  return {
    title: m.title,
    title_key: m.title_key ?? '',
    cover_url: m.cover_url ?? null,
  }
}

/**
 * Snapshot series MINIMAL dari respons chapter — dipakai saat `/unified/series`
 * belum (atau tidak pernah) tiba. Judul & title_key sudah ikut di respons
 * chapter, jadi toolbar dan riwayat rak tetap benar tanpa request kedua;
 * `cover_url` satu-satunya yang belum ada (menyusul lewat cache).
 */
function liteFromChapter(ch: ChapterWithSeriesTitle, handle: string): SeriesLite {
  const title = (ch.series_title ?? '').trim()
  return {
    // handle mentah ('komiku:123') jangan sampai jadi judul kalau server
    // mengirim series_title kosong — itu perilaku lama saat series gagal.
    title: title || handle,
    title_key: ch.title_key ?? '',
    // Server saat ini belum mengirim cover_url di respons chapter (hanya di
    // /unified/series), tapi tipenya sudah ada — pakai kalau nanti tersedia.
    cover_url: ch.cover_url ?? null,
  }
}

/**
 * Request `/unified/series` yang sedang jalan, per handle. Snapshot series
 * dimuat di BELAKANG render (lihat `loadChapter`), jadi beberapa chapter yang
 * dibuka berurutan / di-prefetch bisa meminta handle yang sama bersamaan —
 * peta ini menyatukannya jadi satu request.
 */
const liteInflight = new Map<string, Promise<SeriesLite | null>>()

/**
 * Batas waktu request series di latar belakang.
 *
 * `fetch` TIDAK punya timeout bawaan: koneksi yang menggantung (upstream
 * lambat, jaringan putus, tab di-suspend) membuat promise tak pernah settle.
 * Karena `liteInflight` adalah single-flight per handle — pemanggil berikutnya
 * menerima promise yang SAMA — promise yang menggantung berarti entri peta
 * tidak pernah dihapus oleh `.finally()`, dan retry untuk handle itu terblokir
 * PERMANEN sampai halaman di-reload. Timeout ini menjamin promise selalu
 * settle, jadi entri selalu dibersihkan.
 */
const SERIES_LITE_TIMEOUT_MS = 8_000

/**
 * Muat snapshot series di latar belakang lalu simpan ke `liteCache`.
 * Tidak pernah melempar (gagal = `null`) dan sengaja TIDAK memakai
 * `AbortSignal` pemanggil: hasilnya masuk cache tingkat modul yang hidup
 * lebih lama dari satu pemanggilan, jadi membatalkannya saat user pindah
 * chapter hanya membuang kerja yang tetap berguna untuk chapter berikutnya.
 *
 * Promise SELALU settle dalam `SERIES_LITE_TIMEOUT_MS`: timeout memanggil
 * `abort()` (bukan cuma berhenti menunggu) supaya koneksi yang menggantung
 * benar-benar dilepas, lalu resolve `null` — perilaku sama dengan gagal biasa.
 */
export function backgroundSeriesLite(handle: string): Promise<SeriesLite | null> {
  const running = liteInflight.get(handle)
  if (running) return running
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      // Abort dulu: kalau hanya `Promise.race`, fetch yang menggantung tetap
      // hidup dan menahan koneksi browser walau kita sudah berhenti menunggu.
      ctrl.abort()
      resolve(null)
    }, SERIES_LITE_TIMEOUT_MS)
  })
  const job = Promise.race([
    unifiedApi.series(handle, ctrl.signal).then((s: UnifiedSeries) => {
      const lite = liteOfSeries(s)
      rememberSeriesLite(handle, lite)
      return lite
    }),
    timedOut,
  ])
    // judul gagal: chapter tetap harus tampil (jangan gagalkan baca)
    .catch(() => null)
    .finally(() => {
      // Timer wajib dibersihkan saat request menang balapan; tanpa ini timer
      // 8 s tetap hidup dan memanggil `abort()` pada request yang sudah selesai.
      if (timer !== undefined) clearTimeout(timer)
      liteInflight.delete(handle)
    })
  liteInflight.set(handle, job)
  return job
}

/**
 * Muat chapter dari flow yang tepat.
 *
 * Snapshot series TIDAK lagi ada di jalur kritis. Dulu keduanya di-`await`
 * bersamaan (`Promise.all([chapter, series])`), padahal `/unified/series`
 * membawa ~82 KB dan cold 1,5–2 s — jauh lebih lambat dari chapter — sehingga
 * halaman pertama tertunda tanpa manfaat: judul, `title_key`, dan handle sudah
 * ikut di respons chapter. Sekarang chapter di-`await` sendirian, series
 * menyusul di latar belakang dan mengisi cache untuk chapter berikutnya.
 *
 * Konsekuensi yang diterima: `cover_url` belum ada pada render pertama (hanya
 * dipakai sampul riwayat rak); nilai itu terisi begitu request series selesai
 * atau saat halaman series dibuka lebih dulu (SeriesUnified mengisi cache).
 */
const EARLY_MAX_AGE_MS = 30_000

/**
 * True bila Auto routing berpindah sumber secara senyap (server memilih sumber
 * tercepat, bukan fallback karena sumber utama gagal). UI harus menyembunyikan
 * banner/toast "pindah sumber" untuk kasus ini.
 */
export function isSilentAutoRoute(ch: {
  routed_by_speed?: boolean
  routing_reason?: string
}): boolean {
  return Boolean(ch.routed_by_speed || (ch.routing_reason && ch.routing_reason !== 'fallback'))
}

type EarlyChapter = {
  key: string
  url: string
  startedAt: number
  controller?: AbortController
  promise: Promise<ChapterWithSeriesTitle>
  /** Sumber yang dikunci early-fetch (inline <head>) — absen = Auto. */
  source?: string | null
}

/**
 * Konsumsi (hapus) early-fetch dari inline <head> hanya kalau kuncinya cocok,
 * umurnya masih < 30 detik, DAN sumber lock-nya sama dengan permintaan.
 * Satu-satunya pemakaian: cold load pertama.
 */
function takeEarly(key: string, source?: string | null): EarlyChapter | null {
  if (typeof window === 'undefined') return null
  const w = window as Window & { __KOMIK_EARLY_CHAPTER__?: EarlyChapter | null }
  const early = w.__KOMIK_EARLY_CHAPTER__
  if (!early || early.key !== key) return null
  // Manual lock HARUS memakai early-fetch yang memang meminta sumber itu.
  // Early Auto yang tanpa sengaja melayani sumber lain tidak boleh dipakai
  // saat user mengunci sumber lain lewat URL / localStorage / picker.
  const lock = source?.trim() || null
  if (lock !== (early.source || null)) return null
  delete w.__KOMIK_EARLY_CHAPTER__
  if (Date.now() - early.startedAt >= EARLY_MAX_AGE_MS) {
    early.controller?.abort()
    return null
  }
  return early
}

/** Refresh manual: hapus early entry supaya tidak pernah dipakai ulang. */
export function clearEarlyChapter(): void {
  if (typeof window === 'undefined') return
  const w = window as Window & { __KOMIK_EARLY_CHAPTER__?: EarlyChapter | null }
  w.__KOMIK_EARLY_CHAPTER__?.controller?.abort()
  delete w.__KOMIK_EARLY_CHAPTER__
}

/** Nama Cache Storage tempat SW menyimpan respons API publik (kanonik, tanpa ?source=). */
const API_CACHE_NAME = 'komiku-api-v6'

function isValidChapterPayload(
  value: unknown,
): value is { images: string[]; source?: unknown } {
  if (!value || typeof value !== 'object') return false
  const images = (value as { images?: unknown }).images
  if (!Array.isArray(images) || images.length === 0) return false
  return images.every((img) => typeof img === 'string' && img.trim().length > 0)
}

function chapterApiCacheUrl(key: string, source?: string | null): string {
  const u = parseUnifiedKey(key)
  if (!u) return `/api/chapter/${encodeURIComponent(key)}`
  const base = `/api/unified/chapter/${encodeURIComponent(u.handle)}/${encodeURIComponent(u.number)}`
  const lock = source?.trim() || null
  return lock ? `${base}?source=${encodeURIComponent(lock)}` : base
}

function makeJsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * Persist an already-fetched chapter JSON payload into Cache Storage
 * (`komiku-api-v6`) so first-visit chapters loaded before the Service Worker
 * claims the client remain available on offline reload.
 */
export async function persistChapterToApiCache(
  key: string,
  ch: unknown,
  source?: string | null,
): Promise<boolean> {
  if (!key || !isValidChapterPayload(ch)) return false
  if (typeof caches === 'undefined' || typeof Response === 'undefined') return false

  const u = parseUnifiedKey(key)
  const lock = source?.trim() || null
  const cacheUrl = chapterApiCacheUrl(key, lock)

  try {
    const cache = await caches.open(API_CACHE_NAME)
    const existing = await cache.match(cacheUrl)
    if (existing) {
      let existingJson: unknown = null
      try {
        existingJson = await existing.clone().json()
      } catch {
        existingJson = null
      }
      if (isValidChapterPayload(existingJson)) {
        const hasSwController =
          typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller)
        if (hasSwController) return false

        const existingSource =
          typeof existingJson.source === 'string' ? existingJson.source.trim() : ''
        const incomingSource =
          typeof ch.source === 'string' ? ch.source.trim() : ''
        if (u && !lock && existingSource && incomingSource && existingSource !== incomingSource) {
          const scopedUrl = chapterApiCacheUrl(key, incomingSource)
          const existingScoped = await cache.match(scopedUrl)
          if (existingScoped) {
            try {
              const scopedJson = await existingScoped.clone().json()
              if (isValidChapterPayload(scopedJson)) return false
            } catch {
              /* replace corrupt scoped entry */
            }
          }
          await cache.put(scopedUrl, makeJsonResponse(ch))
          return true
        }
      }
    }

    await cache.put(cacheUrl, makeJsonResponse(ch))
    return true
  } catch {
    return false
  }
}

/**
 * Cocokkan `title_key`: kosong di salah satu sisi = belum bisa dipastikan
 * (dianggap cocok). Selain itu harus persis sama setelah trim.
 */
function titleKeyMatches(expected: string, actual?: string | null): boolean {
  const exp = expected.trim()
  const act = (actual ?? '').trim()
  return !exp || !act || exp === act
}

/**
 * Priority 1 Auto: cek cache LOKAL sebelum network.
 *
 * 1. cache in-memory prefetch (alias `handle:num` / `titleKey:num`),
 * 2. record auto-offline (boleh dari handle lain untuk seri yang sama),
 * 3. respons JSON kanonik di Cache Storage `komiku-api-v6` untuk chapter
 *    yang benar-benar tersimpan offline (exact/canonical match),
 * 4. Early-fetch dari <head> (sudah dijamin sumber Auto/manual yang sama).
 *
 * Manual lock (`source` terisi) TIDAK pernah memakai cache Auto / cache sumber
 * lain — kuncinya terisolasi (`handle:num:src=X`) di cache in-memory.
 */
async function findLocalAutoChapter(
  handle: string,
  number: string,
  titleKey?: string | null,
): Promise<ChapterWithSeriesTitle | null> {
  if (typeof window === 'undefined') return null
  const cached = getCachedChapter(handle, number, null, titleKey)
  if (cached) return cached as ChapterWithSeriesTitle

  const offline = findAutoOfflineChapter(handle, number, titleKey)
  if (!offline || !Array.isArray(offline.images) || offline.images.length === 0) return null
  // Rekam auto-offline hanya menyimpan gambar, bukan payload chapter penuh.
  // Pakai Cache Storage untuk respons API kanonik yang menyertainya.
  if (typeof caches === 'undefined') return null
  try {
    const cache = await caches.open(API_CACHE_NAME)
    const path = `/api/unified/chapter/${encodeURIComponent(handle)}/${encodeURIComponent(number)}`
    const match = await cache.match(path)
    if (!match) return null
    const json = (await match.clone().json()) as ChapterWithSeriesTitle
    if (!json || !Array.isArray(json.images) || json.images.length === 0) return null
    // Pastikan gambar Respons cache sama dengan yang tersimpan di offline record.
    if (json.images[0] !== offline.images[0]) return null
    // Cache Storage bisa berisi chapter komik LAIN di handle yang sama (sisa
    // bug alias `known_title_key` lama). Tolak kalau title_key non-kosong
    // dan bertentangan dengan seri yang diminta.
    if (!titleKeyMatches(titleKey ?? '', json.title_key)) return null
    return json
  } catch {
    return null
  }
}

export async function loadChapter(
  key: string,
  signal?: AbortSignal,
  opts?: { forceRefresh?: boolean; source?: string | null; warmHint?: ReaderWarmHint | false },
): Promise<ChapterResponse> {
  const refresh = !!opts?.forceRefresh
  // Auto mode: jangan pernah mengirim `?source=` supaya server memilih sumber
  // tercepat yang sehat secara senyap. Manual lock: kirim sumber pilihan user.
  const source = opts?.source?.trim() || null
  if (refresh) clearEarlyChapter()
  const u = parseUnifiedKey(key)
  const auto = !source && !refresh
  // Seri yang DIHARAPKAN menurut snapshot handle ini. Chapter lokal/early yang
  // title_key-nya bertentangan adalah sisa bug alias `known_title_key` lama:
  // chapter komik A pernah tersimpan di bawah title_key komik B.
  const expectedTitleKey = u ? liteCache.get(u.handle)?.title_key?.trim() || '' : ''
  let ch: ChapterWithSeriesTitle | null = null
  let fromLocalCache = false
  let fromEarly = false
  let staleTitleKey = false
  // PRIORITY 1 (Auto, tanpa force refresh): local caches SEBELUM network/early.
  if (auto && u) {
    ch = await findLocalAutoChapter(u.handle, u.number, expectedTitleKey || undefined)
    fromLocalCache = !!ch
  }
  signal?.throwIfAborted()
  if (!ch) {
    const early = takeEarly(key, source)
    if (early) {
      const cancel = () => early.controller?.abort(signal?.reason)
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        ch = (await early.promise) ?? null
        fromEarly = !!ch
      } catch {
        ch = null
      } finally {
        signal?.removeEventListener('abort', cancel)
      }
      signal?.throwIfAborted()
    }
  }
  if ((fromLocalCache || fromEarly) && ch && !titleKeyMatches(expectedTitleKey, ch.title_key)) {
    // Jangan pernah menampilkan chapter milik komik lain: buang cache lokal /
    // early yang bertentangan, lalu ambil segar dari jaringan.
    ch = null
    fromLocalCache = false
    fromEarly = false
    staleTitleKey = true
  }
  if (!ch) {
    ch = (u
      ? await unifiedApi.chapter(u.handle, u.number, signal, {
          refresh: refresh || staleTitleKey,
          source,
          warmHint: opts?.warmHint,
        })
      : await api.chapter(key, signal, { refresh: refresh || staleTitleKey })) as ChapterWithSeriesTitle
    // Simpan hasil fetch sukses untuk pemakaian lokal berikutnya (Auto: alias
    // handle + titleKey; manual: kunci `src=X` yang terisolasi).
    if (u && ch && Array.isArray(ch.images) && ch.images.length > 0) {
      const actualTitleKey = ch.title_key?.trim() || ''
      // Jangan alias chapter komik A di bawah title_key komik B: saat
      // bertentangan, simpan HANYA di bawah title_key aslinya.
      const safeTitleKey = titleKeyMatches(expectedTitleKey, actualTitleKey)
        ? actualTitleKey || expectedTitleKey || undefined
        : actualTitleKey || undefined
      setCachedChapter(ch, u.handle, u.number, source, safeTitleKey)
    }
  }
  if (fromLocalCache && ch) {
    ch = { ...ch, from_cache: true }
  }
  if (!fromLocalCache && ch) {
    // Persist first-visit network/early-fetch chapter JSON into komiku-api-v6
    // without blocking render or issuing duplicate network requests.
    void persistChapterToApiCache(key, ch, source)
  }
  // Catatan: /api/unified/series/:handle sengaja TIDAK dipanggil di sini.
  // Request union 8 sumber itu dahulu berjalan paralel dengan chapter dan
  // menguras Tunnel saat cold load; sekarang dipicu Reader SETELAH Panel 0
  // settle (atau fallback 2 detik) lewat backgroundSeriesLite(handle).
  // Daftarkan host gambar (termasuk CDN Komikindo yang berputar, mis.
  // `ss.*.asia`) SEBELUM ChapterResponse dipakai. Tanpa ini gambar jatuh ke
  // CDN langsung dan kena ERR_BLOCKED_BY_ORB di Chrome. Berlaku untuk SETIAP
  // path: early cache, fetch legacy, dan fetch unified (Normal + Maraton).
  const images: readonly (string | null | undefined)[] =
    ch && Array.isArray((ch as { images?: unknown }).images)
      ? ((ch as { images: (string | null | undefined)[] }).images)
      : []
  registerProxyableUrls(images)
  // Legacy: respons /api/chapter sudah berbentuk ChapterResponse apa adanya.
  if (!u) return ch as unknown as ChapterResponse
  const cached = liteCache.get(u.handle)
  const lite: SeriesLite = cached
    ? { ...cached, title_key: cached.title_key || (ch.title_key ?? '') }
    : liteFromChapter(ch, u.handle)
  return fromUnified(ch, u.handle, lite)
}

const SOURCE_OVERRIDE_PREFIX = 'komik:source-override:'
export const SOURCE_OVERRIDE_EVENT = 'komik:source-override-change'

/** Normalisasi override sumber: '' / 'auto' / 'semua' → null (Otomatis). */
export function normalizeSourceOverride(value: string | null | undefined): string | null {
  const s = value?.trim()
  if (!s || /^(auto|semua)$/i.test(s)) return null
  return s
}

function overrideKeys(
  handles: string | readonly (string | null | undefined)[] | null | undefined,
  titleKey?: string | null,
): string[] {
  const keys: string[] = []
  const tk = titleKey?.trim()
  if (tk) keys.push(`${SOURCE_OVERRIDE_PREFIX}tk:${tk}`)
  const list = Array.isArray(handles) ? handles : [handles]
  for (const h of list) {
    const clean = typeof h === 'string' ? h.trim() : ''
    if (clean) keys.push(`${SOURCE_OVERRIDE_PREFIX}h:${clean}`)
  }
  return keys
}

/**
 * Baca override sumber manual per seri dari localStorage (sinkron antara
 * halaman detail dan reader). Prioritas: `titleKey` (lintas-sumber) → `handle`.
 */
export function getSourceOverride(
  handle: string | null | undefined,
  titleKey?: string | null,
): string | null {
  if (typeof localStorage === 'undefined') return null
  try {
    for (const k of overrideKeys(handle, titleKey)) {
      const val = normalizeSourceOverride(localStorage.getItem(k))
      if (val) return val
    }
  } catch {
    /* mode privat / storage diblokir */
  }
  return null
}

/**
 * Simpan (atau hapus bila null) override sumber per seri ke localStorage.
 * Menerima satu atau lebih handle agar swap lintas-handle tetap sinkron
 * dengan halaman detail seri asal.
 */
export function setSourceOverride(
  source: string | null,
  handles: string | readonly (string | null | undefined)[] | null | undefined,
  titleKey?: string | null,
): void {
  if (typeof localStorage === 'undefined') return
  const cleaned = normalizeSourceOverride(source)
  try {
    for (const k of overrideKeys(handles, titleKey)) {
      if (cleaned === null) localStorage.removeItem(k)
      else localStorage.setItem(k, cleaned)
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(SOURCE_OVERRIDE_EVENT, { detail: { source: cleaned } }))
    }
  } catch {
    /* mode privat / storage diblokir */
  }
}
