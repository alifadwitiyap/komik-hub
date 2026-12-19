import type {
  CalendarResponse,
  CategoryGroup,
  Chapter,
  ChapterResponse,
  DownloadPdfResult,
  DownloadsResponse,
  Homepage,
  Manga,
  MangaOut,
  PushSettings,
  PushSubscriptionPayload,
  SearchResult,
  SeriesDetail,
  SimilarResponse,
  SnoozeTarget,
  SourceHealth,
  UnifiedChapter,
  UnifiedGenre,
  UnifiedListResult,
  UnifiedSeries,
} from './types'

const BASE = '/api'

/**
 * Header akun. Semua request menyisipkan `X-Komik-User` kalau user sudah
 * masuk; server membalas 401 kalau header ini hilang di endpoint ber-scope
 * akun. Import statis (bukan dynamic) supaya tidak ada await di jalur panas.
 */
import { getUser } from './account'
import { pickHeadstartWidth } from './imgUrl'
import {
  getPrefetchedSeries,
  registerSeriesFetcher,
} from './prefetch'

/** Re-ekspor intent trigger supaya pemanggil cukup import dari api.ts. */
export { prefetchSeries, clearPrefetchCache } from './prefetch'

export function accountHeaders(base?: Record<string, string>): Record<string, string> | undefined {
  const u = getUser()
  if (!u) return base
  return { ...(base ?? {}), 'X-Komik-User': u }
}

/** Error dengan HTTP status terlampir — dipakai circuit breaker & friendlyError. */
function withStatus(detail: string, status: number): Error & { status: number } {
  return Object.assign(new Error(detail), { status })
}

/**
 * Gabungkan signal pemanggil dengan timer tanpa mengandalkan
 * `AbortSignal.any`/`AbortSignal.timeout` (tidak ada di semua engine).
 * Satu-satunya timer dimiliki helper ini dan selalu dibersihkan oleh cleanup.
 */
export function composeTimeoutSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => controller.abort(signal?.reason)

  if (signal?.aborted) {
    controller.abort(signal.reason)
  } else if (signal) {
    signal.addEventListener('abort', onAbort, { once: true })
  }
  if (!controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new DOMException('Timeout', 'TimeoutError'))
    }, timeoutMs)
  }

  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  return { signal: controller.signal, cleanup, didTimeout: () => timedOut }
}

/** Latensi GET dipancarkan untuk networkMode tanpa import balik (anti-siklus). */
function emitApiTiming(path: string, ms: number, ok: boolean, timedOut: boolean) {
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function' &&
    typeof CustomEvent !== 'undefined'
  ) {
    window.dispatchEvent(
      new CustomEvent('komik:api-timing', {
        detail: { path, ms, ok, timedOut },
      }),
    )
  }
}

/** Chapter, detail seri, dan pencarian bisa menunggu beberapa sumber. */
function defaultTimeoutMs(path: string): number {
  return path.includes('/chapter/') || path.includes('/search') || /^\/unified\/series\/[^/?]+(?:\?|$)/.test(path)
    ? 15_000
    : 3_000
}

/** Kegagalan yang boleh dicoba ulang sekali (bukan 4xx, bukan abort user). */
function isRetryable(status: number | undefined, err: unknown, timedOut: boolean, callerAborted: boolean) {
  if (callerAborted) return false
  if (status === 502 || status === 503 || status === 504) return true
  if (timedOut) return true
  return err instanceof TypeError
}

interface EarlyHome {
  user: string | null
  controller: AbortController
  promise: Promise<Response>
}

function takeEarlyHome(signal?: AbortSignal): EarlyHome | undefined {
  if (typeof window === 'undefined') return
  const w = window as Window & { __KOMIK_EARLY_HOME__?: EarlyHome }
  const early = w.__KOMIK_EARLY_HOME__
  delete w.__KOMIK_EARLY_HOME__
  if (!early) return
  if (signal?.aborted || early.user !== getUser()) {
    early.controller.abort()
    return
  }
  return early
}

async function get<T>(
  path: string,
  signal?: AbortSignal,
  opts?: { refresh?: boolean; headers?: Record<string, string>; early?: EarlyHome },
): Promise<T> {
  const url = opts?.refresh ? `${path}${path.includes('?') ? '&' : '?'}refresh=1` : path
  const headers = {
    ...(opts?.refresh ? { 'X-Komik-Bypass-Cache': '1' } : {}),
    ...(opts?.headers ?? {}),
  }
  const timeoutMs = defaultTimeoutMs(path)
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
  let ok = false
  let timedOut = false
  let retries = 0

  try {
    while (true) {
      signal?.throwIfAborted()
      const composed = composeTimeoutSignal(signal, timeoutMs)
      const early = retries === 0 ? opts?.early : undefined
      const abortEarly = () => early?.controller.abort()
      if (early) composed.signal.addEventListener('abort', abortEarly, { once: true })
      let status: number | undefined
      timedOut = false
      try {
        const res = await (early?.promise ?? fetch(`${BASE}${url}`, {
          signal: composed.signal,
          cache: opts?.refresh ? 'no-store' : undefined,
          headers: accountHeaders(Object.keys(headers).length > 0 ? headers : undefined),
        }))
        status = res.status
        if (!res.ok) {
          // server mengirim { error, hint } — tampilkan itu, bukan stack mentah
          let detail = `HTTP ${res.status}`
          try {
            const body = (await res.json()) as { error?: string; hint?: string }
            if (body.error) detail = body.error
            if (body.hint) detail += ` — ${body.hint}`
          } catch {
            /* body bukan JSON */
          }
          throw withStatus(detail, res.status)
        }
        const data = (await res.json()) as T
        ok = true
        return data
      } catch (err) {
        timedOut = composed.didTimeout() || Boolean(early?.controller.signal.aborted && !signal?.aborted)
        signal?.throwIfAborted()
        if (!isRetryable(status, err, timedOut, Boolean(signal?.aborted)) || retries >= 1) {
          if (timedOut) throw new DOMException('Waktu tunggu habis. Coba lagi.', 'TimeoutError')
          throw err
        }
        retries++
      } finally {
        composed.signal.removeEventListener('abort', abortEarly)
        composed.cleanup()
      }
      // 350ms backoff sebelum percobaan kedua (satu retry maksimal).
      await new Promise((resolve) => setTimeout(resolve, 350))
    }
  } finally {
    const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    emitApiTiming(path, endedAt - startedAt, ok, timedOut)
  }
}

/** PUT/POST/DELETE dengan body JSON opsional. 4xx tetap dilempar sebagai Error. */
async function send<T>(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    signal,
    headers: accountHeaders(
      body === undefined ? undefined : { 'content-type': 'application/json' },
    ),
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const b = (await res.json()) as { error?: string; hint?: string }
      if (b.error) detail = b.error
      if (b.hint) detail += ` — ${b.hint}`
    } catch {
      /* body bukan JSON */
    }
    throw withStatus(detail, res.status)
  }
  const text = await res.text()
  if (!text) return {} as T
  try {
    return JSON.parse(text) as T
  } catch {
    // Body terpotong (proxy 504 setengah jalan, buffer habis) → SyntaxError
    // telanjang menyesatkan UI; lempar pesan jelas berbahasa Indonesia.
    throw new Error('Respons server tidak valid (bukan JSON).')
  }
}

/**
 * Handle unified 'sumber:native_id' mungkin mengandung karakter ':' — React
 * Router membawanya apa adanya di path segment (tidak perlu escape), tapi saat
 * dikirim ke API kita encode supaya aman terhadap query/trailing slash.
 */
export function encodeHandle(handle: string): string {
  return encodeURIComponent(handle)
}

/**
 * Query string filter tipe/status/genre + sumber/urut + min_ch (kontrak
 * search-ux.md). Kosong kalau tidak ada filter yang aktif — supaya request
 * tanpa filter tetap bentuk lama.
 *
 * `sort` dinormalkan (trim + lowercase + whitelist) sebelum dikirim: server
 * `SortMode::parse` jatuh diam-diam ke `latest` untuk nilai tak dikenal, jadi
 * nilai aneh dari URL (`?sort=Rating`, `?sort=%20`) akan membuat UI menulis
 * "Rating tertinggi" padahal server mengurutkan terbaru — bug "sort=rating
 * tidak berefek" yang sulit dilacak. Nilai default `terbaru` juga tidak
 * dikirim supaya kunci cache server tetap sama dengan request lama.
 */
function filterQuery(f?: {
  tipe?: string | null
  status?: string | null
  genre?: string | null
  source?: string | null
  sort?: string | null
  min_ch?: number | null
}): string {
  let qs = ''
  if (f?.tipe) qs += `&tipe=${encodeURIComponent(f.tipe)}`
  if (f?.status) qs += `&status=${encodeURIComponent(f.status)}`
  if (f?.genre) qs += `&genre=${encodeURIComponent(f.genre)}`
  if (f?.source) qs += `&source=${encodeURIComponent(f.source)}`
  const sort = normSort(f?.sort)
  if (sort) qs += `&sort=${encodeURIComponent(sort)}`
  // 0 / null = "Semua" — jangan kirim param supaya cache server tetap kunci lama.
  if (f?.min_ch != null && f.min_ch > 0) qs += `&min_ch=${encodeURIComponent(String(f.min_ch))}`
  return qs
}

/** Mode urutan yang dikenal server (`SortMode::parse`). */
const SORT_MODES = ['rating', 'trending'] as const

/**
 * `?sort=` → nilai kanonik yang aman dikirim, atau null (= pakai default
 * server `latest`). Diekspor supaya halaman bisa membandingkan/menampilkan
 * mode yang BENAR-BENAR dikirim, bukan string mentah dari URL.
 */
export function normSort(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase()
  if (!v || v === 'terbaru' || v === 'latest') return null
  return (SORT_MODES as readonly string[]).includes(v) ? v : null
}

/** Type guard: membedakan bentuk lama (signal) dari bentuk opsi semua-dalam-satu. */
function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof AbortSignal !== 'undefined' && value instanceof AbortSignal
}

/** Filter feed/katalog/pencarian terpadu — dikirim sebagai query string. */
export interface UnifiedFilter {
  tipe?: string | null
  status?: string | null
  genre?: string | null
  /** Sumber (komiku/mangaku/shinigami/kiryuu/komikindo); kosong = semua. */
  source?: string | null
  /** Urutan (''=terbaru, rating, trending); kosong = default server. */
  sort?: string | null
  /** Minimal jumlah chapter; hanya dikirim kalau > 0. */
  min_ch?: number | null
}

/** Optional server speculation for a zero-based page and its exact proxy variant. */
export type ReaderWarmHint = {
  start: number
  width: number
  tier: 'normal' | 'lite'
}

export const unifiedApi = {
  /** Ukuran halaman standar lintas sumber (search/catalogue/popular/latest). */
  search: (
    q: string,
    page = 1,
    signal?: AbortSignal,
    filter?: UnifiedFilter,
  ) =>
    get<UnifiedListResult>(
      `/unified/search?q=${encodeURIComponent(q)}&page=${page}&limit=20${filterQuery(filter)}`,
      signal,
    ),
  /**
   * Katalog gabungan (semua item, bukan feed populer). Dipakai halaman Cari
   * mode eksplorasi HANYA saat filter tipe/status/genre aktif — tanpa filter
   * feed tetap `popular` (kontrak plan search-ux.md).
   */
  catalogue: (
    page = 1,
    signal?: AbortSignal,
    filter?: UnifiedFilter,
  ) =>
    get<UnifiedListResult>(
      `/unified/catalogue?page=${page}&limit=20${filterQuery(filter)}`,
      signal,
    ),
  /**
   * Satu round-trip untuk data above-the-fold beranda: popular + latest +
   * health dari feed warmer background 4 menit server. Dipanggil sebelum
   * request legacy/terpisah supaya hero & kartu tidak menunggu waterfall.
   */
  home: (signal?: AbortSignal) =>
    get<{ popular: UnifiedListResult; latest: UnifiedListResult; health: SourceHealth }>(
      '/unified/home',
      signal,
      { early: takeEarlyHome(signal) },
    ),
  popular: (page = 1, signal?: AbortSignal, filter?: UnifiedFilter) =>
    get<UnifiedListResult>(
      `/unified/popular?page=${page}&limit=20${filterQuery(filter)}`,
      signal,
    ),
  latest: (page = 1, signal?: AbortSignal, filter?: UnifiedFilter) =>
    get<UnifiedListResult>(
      `/unified/latest?page=${page}&limit=20${filterQuery(filter)}`,
      signal,
    ),
  genres: (signal?: AbortSignal) =>
    get<{ items: UnifiedGenre[] }>('/unified/genres', signal),
  /**
   * Kesehatan 5 sumber. Server membalas {total,healthy,sources[]}.
   * Server memakai stale-while-revalidate (cache 30s): respons normal
   * dilayani seketika (mungkin stale ≤30s). `force` = paksa probe inline
   * (tombol "periksa ulang" → hasil segar sekarang, bukan stale).
   */
  health: (signal?: AbortSignal, force = false) =>
    get<SourceHealth>(`/unified/health${force ? '?force=1' : ''}`, signal),
  /**
   * Detail series. `source` = override manual; kosong/`auto`/`semua` tidak
   * dikirim (mode Otomatis = union penuh, ceiling chapter tertinggi).
   * Menerima bentuk opsi baru `series(handle, { signal, lastSource, source })`
   * dan bentuk lama `series(handle, signal, lastSource)` — pemanggil existing
   * tidak perlu berubah.
   */
  series: (
    handle: string,
    signalOrOpts?:
      | AbortSignal
      | { signal?: AbortSignal; lastSource?: string; source?: string | null },
    lastSourceLegacy?: string,
    optsLegacy?: { source?: string | null },
  ) => {
    const opts = isAbortSignal(signalOrOpts) ? undefined : signalOrOpts
    const signal = isAbortSignal(signalOrOpts) ? signalOrOpts : opts?.signal
    const lastSource = lastSourceLegacy ?? opts?.lastSource
    const raw = (optsLegacy?.source ?? opts?.source)?.trim()
    const source = raw && !/^(auto|semua)$/i.test(raw) ? raw : null

    // Intent prefetch: panggilan normal (tanpa source override / lastSource /
    // merge khusus) boleh memakai entri segar atau in-flight dari cache —
    // 0 ms network wait saat kartu baru saja di-hover/disentuh. Kalau signal
    // sudah abort, jangan pakai cache (pemanggil sedang membatalkan request).
    if (!source && !lastSource && !optsLegacy && !signal?.aborted) {
      const hit = getPrefetchedSeries(handle)
      if (hit) return hit
    }

    const qs = [
      lastSource ? `last_source=${encodeURIComponent(lastSource)}` : '',
      source ? `source=${encodeURIComponent(source)}` : '',
    ].filter(Boolean)
    return get<UnifiedSeries>(
      `/unified/series/${encodeHandle(handle)}${qs.length ? `?${qs.join('&')}` : ''}`,
      signal,
    )
  },
  similar: (handle: string, signal?: AbortSignal) =>
    get<SimilarResponse>(`/unified/series/${encodeHandle(handle)}/similar`, signal),
  // `number` = nomor chapter (string: "1195", "1.5") sesuai kontrak server
  chapter: (
    handle: string,
    number: string,
    signal?: AbortSignal,
    opts?: { refresh?: boolean; source?: string | null; warmHint?: ReaderWarmHint | false },
  ) => {
    const qs: string[] = []
    if (opts?.refresh) qs.push('refresh=1')
    const source = opts?.source?.trim()
    if (source) qs.push(`source=${encodeURIComponent(source)}`)
    const suffix = qs.length ? `?${qs.join('&')}` : ''
    // Lebar viewport + DPR + lebar kanvas dikirim lewat HEADER, bukan query:
    // URL tetap kanonik supaya kunci cache SW/server tidak terpecah per lebar
    // layar. Sama dengan pickHeadstartWidth yang dipakai ComicImage/srcset.
    const headers: Record<string, string> = {}
    if (typeof window !== 'undefined') headers['X-Komik-Width'] = String(pickHeadstartWidth())
    const hint = opts?.warmHint
    if (hint !== undefined) {
      headers['X-Komik-Warm'] = hint === false ? 'skip' : `${hint.start},${hint.width},${hint.tier}`
    }
    return get<UnifiedChapter>(
      `/unified/chapter/${encodeHandle(handle)}/${encodeURIComponent(number)}${suffix}`,
      signal,
      { refresh: opts?.refresh, headers },
    )
  },
  // ---------------------------------------------------------------- rak/PDF
  // Semua endpoint di bawah = kontrak D:/project/komik/.omh/plans/rak-buku.md
  /** Generate PDF server-side. body {handle, number}. */
  downloadPdf: (handle: string, number: string, signal?: AbortSignal) =>
    send<DownloadPdfResult>('POST', '/unified/download-pdf', { handle, number }, signal),
  /** Daftar unduhan + total_bytes (buffer TTL 24 jam, tanpa limit byte). */
  downloads: (signal?: AbortSignal) =>
    get<DownloadsResponse>('/unified/downloads', signal),
  /**
   * URL file PDF (respons attachment; auto-unduh ke perangkat).
   *
   * `filename` opsional dikirim sebagai `?fn=` — server mengabaikannya, tapi
   * service worker memakainya untuk menulis ulang `Content-Disposition`
   * dengan RFC 5987 (`filename*=UTF-8''…`). Server saat ini mengirim nama
   * UTF-8 mentah di header, yang di-decode Latin-1 oleh sebagian browser →
   * "Iâ€™ll…". Nama dari JSON tetap dipakai untuk atribut `download`.
   */
  downloadFileUrl: (id: string, filename?: string) =>
    `${BASE}/unified/downloads/${encodeURIComponent(id)}${
      filename ? `?fn=${encodeURIComponent(filename)}` : ''
    }`,
  deleteDownload: (id: string, signal?: AbortSignal) =>
    send<{ deleted: boolean }>(
      'DELETE',
      `/unified/downloads/${encodeURIComponent(id)}`,
      undefined,
      signal,
    ),
}

/**
 * Daftarkan fetcher ke modul prefetch. Fetcher sengaja memanggil `get`
 * langsung (bukan `unifiedApi.series`) supaya tidak ada rekursi cache —
 * prefetch yang mengisi cache adalah satu-satunya jalur network.
 */
registerSeriesFetcher((handle: string) =>
  get<UnifiedSeries>(`/unified/series/${encodeHandle(handle)}`),
)

// ---------------------------------------------------------------- notifikasi
// Kontrak favorit-update notifier. Endpoint server (lane paralel):
//   PUT  /api/notif/favorites  body {"favorites":[{title_key,title,cover_url,handle,source}]}
//   GET  /api/notif/list       -> {items,unread,last_check_at}
//   POST /api/notif/read       body {"ids":[…]} | {"all":true}
//   POST /api/notif/dismiss    body {"id":…}
// Kalau server belum meng-integrasikan endpoint ini (404), UI menampilkan
// state kosong — pemanggil menangani error sebagai "tidak ada notifikasi".

/** Satu baris notifikasi: chapter baru untuk series yang di-favoritkan. */
export interface NotifItem {
  id: string
  title_key: string
  title: string
  /** handle series 'sumber:native_id' — tujuan navigasi baris. */
  handle: string
  /** nomor chapter (string: "1195", "1.5") */
  chapter: string
  /** sumber yang punya chapter baru ("komiku", "kiryuu", …) */
  sources: string[]
  /** epoch millis chapter terbit */
  at: number
  read: boolean
  /** Nabung Chapter: 'harvest' atau harvest=true saat target tabungan tercapai. */
  kind?: string
  harvest?: boolean
  unread_chapters?: number
}

export interface NotifSnoozeSummary {
  title_key: string
  snooze_target: SnoozeTarget
  snoozed_count: number
  harvest_ready: boolean
}

export interface NotifListResponse {
  items: NotifItem[]
  unread: number
  last_check_at: number | null
  snooze_settings?: Record<string, NotifSnoozeSummary> | NotifSnoozeSummary[]
}

/** Satu favorit yang dikirim ke server (snapshot dari rakStore). */
export interface NotifFavorite {
  title_key: string
  title: string
  cover_url: string | null
  handle: string
  source: string
  snooze_target?: SnoozeTarget
  snoozed_count?: number
  harvest_ready?: boolean
}

export const notifApi = {
  list: (signal?: AbortSignal) => get<NotifListResponse>('/notif/list', signal),
  /**
   * Favorit milik akun aktif — dipakai untuk HYDRATE rak sebelum push pertama.
   * Wajib dipanggil sebelum `putFavorites` boleh jalan (lihat notifStore).
   */
  getFavorites: (signal?: AbortSignal) =>
    get<{ favorites: NotifFavorite[] }>('/notif/favorites', signal),
  putFavorites: (favorites: NotifFavorite[], signal?: AbortSignal) =>
    send<{ ok: boolean }>('PUT', '/notif/favorites', { favorites }, signal),
  markRead: (body: { ids: string[] } | { all: true }, signal?: AbortSignal) =>
    send<{ ok: boolean }>('POST', '/notif/read', body, signal),
  dismiss: (id: string, signal?: AbortSignal) =>
    send<{ ok: boolean }>('POST', '/notif/dismiss', { id }, signal),
  setSnooze: (title_key: string, snooze_target: SnoozeTarget, signal?: AbortSignal) =>
    send<{ ok: boolean }>('PUT', '/notif/favorites/snooze', { title_key, snooze_target }, signal),
  calendar: (signal?: AbortSignal) =>
    get<CalendarResponse>('/notif/calendar', signal),
}

// ---------------------------------------------------------------- web push

export const pushApi = {
  vapidKey: (signal?: AbortSignal) =>
    get<{ public_key: string }>('/push/vapid-key', signal),
  subscribe: (sub: PushSubscriptionPayload, signal?: AbortSignal) =>
    send<{ ok: boolean }>('POST', '/push/subscribe', sub, signal),
  unsubscribe: (endpoint: string, signal?: AbortSignal) =>
    send<{ ok: boolean }>('POST', '/push/unsubscribe', { endpoint }, signal),
  getSettings: (signal?: AbortSignal) =>
    get<PushSettings>('/push/settings', signal),
  putSettings: (settings: PushSettings, signal?: AbortSignal) =>
    send<{ ok: boolean }>('PUT', '/push/settings', settings, signal),
}

// ---------------------------------------------------------------- akun

export interface ClaimResult {
  ok: boolean
  username: string
  /** true = akun BARU dibuat → arah sinkronisasi PUSH. false = akun lama → PULL. */
  created: boolean
}

export const userApi = {
  /** Daftar sekaligus masuk. Satu-satunya cara membuat/masuk akun. */
  claim: (username: string, signal?: AbortSignal) =>
    send<ClaimResult>('POST', '/user/claim', { username }, signal),
  /** Probe akun aktif (401 kalau username belum terdaftar). */
  me: (signal?: AbortSignal) => get<{ username: string }>('/user/me', signal),
}

// ---------------------------------------------------------------- progress

/** Bentuk entri progress = `ProgressEntry` di hooks/useProgress.ts (opaque bagi server). */
export type ProgressEntryPayload = Record<string, unknown>

export const progressApi = {
  get: (signal?: AbortSignal) =>
    get<{ entries: ProgressEntryPayload[] }>('/progress', signal),
  /**
   * Opsi merge server (Gelombang 1): `deleted` = kunci entri yang dihapus
   * (titleKey atau String(seriesId) — sama dengan `entry_key` server),
   * `replace: true` = jalur lama replace-all (tanpa LWW). Respons jalur merge
   * memuat `entries` hasil LWW server → client adopsi agar state = server.
   */
  put: (
    entries: ProgressEntryPayload[],
    opts?: { deleted?: string[]; replace?: boolean },
    signal?: AbortSignal,
  ) =>
    send<{ ok: boolean; count: number; entries?: ProgressEntryPayload[] }>(
      'PUT',
      '/progress',
      { entries, ...opts },
      signal,
    ),
}

// ---------------------------------------------------------------- read marks

/**
 * Mark "chapter sudah dibaca" per akun.
 *
 * Bentuk: `{ marks: { "<title_key>": { "<nomor chapter>": <at_ms> } } }`
 * `title_key` = identitas series lintas-sumber, nomor = string ("1195").
 *
 * Merge di server = UNION (monotonik) — push dari device lain tidak
 * menghapus mark yang sudah ada.
 */
export type ReadMarks = Record<string, Record<string, number>>

export const readApi = {
  /** Semua mark akun, atau hanya satu series (`?series=<title_key>`). */
  get: (series?: string, signal?: AbortSignal) =>
    get<{ marks: ReadMarks; count: number }>(
      series ? `/read?series=${encodeURIComponent(series)}` : '/read',
      signal,
    ),
  put: (marks: ReadMarks, signal?: AbortSignal) =>
    send<{ ok: boolean; count: number }>('PUT', '/read', { marks }, signal),
}

/** Regex entity HTML yang sering bocor dari judul hasil scraping sumber. */
const HTML_ENTITY = /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|ndash|mdash|hellip|rsquo|lsquo|rdquo|ldquo|trade|copy|reg|times|divide|middot|bull|laquo|raquo|sbquo|bdquo|prime|Prime|euro|pound|yen|cent|deg|plusmn|frac12|frac14|frac34|sup1|sup2|sup3|micro|para|sect|uml|macr|cedil|tilde|szlig|aelig|AElig|oelig|Oelig|scaron|Scaron|yuml|Yuml|circ|acute|grave|ock|Ock);/gi
const NAMED_ENTITY: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘',
  rdquo: '”', ldquo: '“', trade: '™', copy: '©', reg: '®',
  times: '×', divide: '÷', middot: '·', bull: '•', laquo: '«', raquo: '»',
  sbquo: '‚', bdquo: '„', prime: '′', Prime: '″', euro: '€', pound: '£',
  yen: '¥', cent: '¢', deg: '°', plusmn: '±', frac12: '½', frac14: '¼',
  frac34: '¾', sup1: '¹', sup2: '²', sup3: '³', micro: 'µ', para: '¶',
  sect: '§', uml: '¨', macr: '¯', cedil: '¸', tilde: '˜', szlig: 'ß',
  aelig: 'æ', AElig: 'Æ', oelig: 'œ', Oelig: 'Œ', scaron: 'š', Scaron: 'Š',
  yuml: 'ÿ', Yuml: 'Ÿ', circ: 'ˆ', acute: '´', grave: '`', ock: 'œ', Ock: 'Œ',
}

/**
 * Decode entity HTML (numeric & nama umum) tanpa dependency baru. Sumber
 * scraping kadang mengirim `&#8211;` dsb. apa adanya; kalau dipasangkan
 * langsung ke teks React, browser menampilkannya literal — ini merusak judul
 * di kartu cari/home. Non-entity dibiarkan apa adanya.
 */
export function decodeEntities(input: string | null | undefined): string {
  if (!input) return ''
  return input.replace(HTML_ENTITY, (match, code: string) => {
    let value: string | undefined
    if (code[0] === '#') {
      const hex = code[1]?.toLowerCase() === 'x'
      const n = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10)
      if (Number.isFinite(n) && n > 0 && n <= 0x10ffff) {
        try { value = String.fromCodePoint(n) } catch { value = undefined }
      }
    } else {
      value = NAMED_ENTITY[code]
    }
    return value ?? match
  })
}

/**
 * MangaOut (unified) → bentuk kartu `Manga` yang sudah dipakai komponen
 * existing (Row/MangaCard). Dirata di sini supaya TIDAK ada komponen duplikat:
 * user melihat UI yang sama untuk 5 sumber, hanya beda badge.
 */
/** Host yang dikenal menolak hotlink cover dari browser (TLS reset / 403).
 *  Jangan jadikan `src` <img>: carousel eager akan menampilkan ikon rusak.
 *  Daftar ini sengaja di web — keputusan render Usability, bukan validitas
 *  sumber; server tetap boleh mengembalikan metadata komikindo apa adanya.
 *
 *  28 Nov 2026: KOSONG. `komikindo.ch` (masuk 25 Nov) terbukti sehat lagi —
 *  200 image/jpeg langsung (dengan/tanpa Referer) dan 200 image/webp via
 *  proxy /img. Membiarkan entrinya = SEMUA kartu komikindo tampil kosong.
 *  Kalau ada host CDN yang memang mati lagi, tambahkan kembali di sini.
 */
const DEAD_COVER_HOSTS = new Set<string>([])

/** Cover null kalau berasal dari host yang hotlink-nya gagal di browser. */
export function usableCoverUrl(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url, typeof window === 'undefined' ? undefined : window.location.href)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    return DEAD_COVER_HOSTS.has(u.hostname.toLowerCase()) ? null : url
  } catch {
    // URL relatif tanpa base (test/node) masih boleh dipakai <img>.
    return url
  }
}

const DATE_ID = new Intl.DateTimeFormat('id-ID')

export function toMangaCard(m: MangaOut): Manga {
  const cover = usableCoverUrl(m.cover_url)
  return {
    id: m.handle,
    title: decodeEntities(m.title),
    // server kirim rating sebagai string; "-" berarti tanpa skor
    score: m.rating && m.rating !== '-' ? m.rating : null,
    author: m.author ? decodeEntities(m.author) : null,
    thumbnail: cover,
    cover,
    // updated_at epoch millis → tanggal pendek lokal (samakan dengan kartu komiku)
    update_date: m.updated_at ? DATE_ID.format(new Date(m.updated_at)) : null,
    tipe: m.manga_type ? [m.manga_type] : m.status ? [m.status] : null,
    status: m.status ? [m.status] : null,
    other: m.last_chapter ? [m.last_chapter] : [],
    handle: m.handle,
    source: m.source,
    title_key: m.title_key,
  }
}

export const api = {
  homepage: (signal?: AbortSignal) => get<Homepage>('/homepage', signal),
  search: (q: string, page = 1, signal?: AbortSignal) =>
    get<SearchResult>(`/search?q=${encodeURIComponent(q)}&page=${page}`, signal),
  series: (id: number | string, signal?: AbortSignal) =>
    get<{ series: SeriesDetail; chapters: Chapter[]; related: Chapter[] }>(
      `/series/${id}`,
      signal,
    ),
  chapter: (id: number | string, signal?: AbortSignal, opts?: { refresh?: boolean }) =>
    get<ChapterResponse>(`/chapter/${id}`, signal, opts),
  categories: (signal?: AbortSignal) =>
    get<{ groups: CategoryGroup[] }>('/categories', signal),
}

/** Sampul: pakai `cover` (landscape) kalau ada, jatuh ke `thumbnail`. */
export function coverOf(
  m: Pick<Manga, 'cover' | 'thumbnail'> | null | undefined,
): string | null {
  if (!m) return null
  return m.cover || m.thumbnail || null
}

export function thumbOf(
  m: Pick<Manga, 'thumbnail' | 'cover'> | null | undefined,
): string | null {
  if (!m) return null
  return m.thumbnail || m.cover || null
}

export function tagsOf(m: Manga): string[] {
  return [...(m.tipe ?? []), ...(m.status ?? [])].filter(Boolean)
}
