/** Tipe data sesuai bentuk JSON yang dikeluarkan `komiku-server` (Rust). */

/** `score` dari upstream bisa string atau angka; UI menormalkannya ke string. */
export type ScoreValue = string | number | null

/** Baris daftar (kartu beranda, hasil pencarian): tipe/status sudah diratakan
 *  menjadi array string agar UI tidak perlu tahu bentuk mentahnya. */
export interface Manga {
  /** id numerik komiku, atau handle 'sumber:native_id' untuk kartu unified. */
  id: number | string
  title: string
  title_alt?: string | null
  score?: ScoreValue
  author?: string | null
  update_date?: string | null
  total_views?: string | null
  thumbnail?: string | null
  cover?: string | null
  tipe?: string[] | null
  status?: string[] | null
  other?: string[] | null
  /** Kartu berasal dari sumber non-komiku → kartu menautkan route handle. */
  handle?: string | null
  /** Nama sumber (komiku/kiryuu/…) — dipakai badge sumber di kartu. */
  source?: string | null
  /** Judul ter-normalisasi (identitas lintas-sumber) — hanya kartu unified. */
  title_key?: string | null
}

// ---------------------------------------------------------------------------
// Unified multi-source (kontrak /api/unified/*) — lien server paralel.
// Handle bentuk 'sumber:native_id' (mis. 'komiku:1234', 'kiryuu:abc').
// ---------------------------------------------------------------------------

/** Satu manga dari sumber mana pun, diratakan supaya UI tidak beda bentuk. */
export interface MangaOut {
  source: string
  native_id: string
  /** 'sumber:native_id' — dipakai untuk route /manga/:handle & /baca/:handle/:n */
  handle: string
  title: string
  cover_url: string | null
  author: string | null
  status: string | null
  manga_type: string | null
  /** string sesuai server (bisa "-" atau "9.1") */
  rating: string | null
  last_chapter: string | null
  /** epoch millis (server kirim Option<i64>) */
  updated_at: number | null
  url: string | null
  /** judul ter-normalisasi (server) — kunci favorit/sejarah LINTAS-SUMBER */
  title_key: string
  /** sinopsis/deskripsi seri bila tersedia dari sumber pada detail series */
  synopsis?: string | null
  /** daftar chip genre bila dikirim server pada detail series */
  genre?: { id?: string; name: string }[]
}

/** search / popular / latest / catalogue punya bentuk identik. */
export interface UnifiedListResult {
  items: MangaOut[]
  /** sumber yang gagal di-scrape pada panggilan ini */
  failed_sources: string[]
  /** hasil dilayani dari cache server (bukan scrape baru) */
  from_cache?: boolean
  /**
   * Jumlah sumber yang digabung server. Dikirim server supaya web tidak
   * hardcode `TOTAL_SOURCES = 4` — tambah sumber ke-5 sampai ke-N di Rust dan UI tetap benar.
   * Opsional: server lama belum punya field ini.
   */
  sources_total?: number
  /** Berapa sumber yang berhasil pada panggilan ini. */
  sources_ok?: number
  /** Apakah masih ada item berikutnya (server yang menghitung). */
  has_more?: boolean
  /**
   * Sumber yang BELUM selesai (mode dua fase). Tidak kosong = hasil ini
   * parsial; panggil ulang dengan kunci sama dan hasil lengkapnya biasanya
   * sudah ada di cache. Kosong/absen = lengkap.
   */
  pending?: string[]
}

export interface UnifiedGenre {
  slug: string
  name: string
  sources: string[]
}

export interface SimilarItem {
  handle: string
  title: string
  cover_url?: string | null
  manga_type?: string | null
  last_chapter?: string | null
  reason: string
  score: number
}

export interface SimilarResponse {
  handle: string
  from_cache: boolean
  items: SimilarItem[]
}

/** Baris daftar chapter di respons series.
 *  CATATAN: `number` sesuai server adalah STRING (bisa "1195", "1.5",
 *  "extra-9"), jadi jangan dipaksa number di web. */
export interface UnifiedChapterOut {
  number: string
  title: string
  native_id: string
  updated_at: number | null
  /** sumber yang benar-benar punya chapter ini (bisa beda dari sumber series) */
  source: string
  /** handle series di sumber itu ('komiku:865') — dipakai untuk URL baca */
  handle: string
}

/** Satu chapter yang jadi dasar estimasi rilis (nomor + tanggal rilis). */
export interface EstimateChapter {
  /** Nomor chapter sesuai server — STRING (bisa "1195", "1.5"), jangan dipaksa number. */
  number: string
  /** epoch millis; null = sumber tidak mengirim tanggal untuk chapter ini. */
  updated_at: number | null
}

/** Tingkat presisi timestamp chapter yang dipakai server menghitung jeda rilis.
 *  Nilai sesuai `#[serde(rename_all = "snake_case")]` di Rust. */
export type TimestampPrecision = 'exact' | 'date_or_relative' | 'coarse_relative'

/** Keyakinan server terhadap konsensus estimasi chapter berikutnya. */
export type EstimateConfidence = 'high' | 'medium' | 'low'

/** Konsensus lintas sumber (field aditif `release_estimates.consensus`).
 *  Semua waktu epoch millis. Bisa absen/null pada server lama / fase parsial. */
export interface ConsensusEstimate {
  /** Perkiraan waktu chapter berikutnya (epoch ms). */
  estimate_at: number
  /** Ritme rilis hasil konsensus berbobot (ms). */
  interval_ms: number
  window_start_at: number
  window_end_at: number
  confidence: EstimateConfidence
  /** Nomor chapter jangkar yang dipakai menghitung konsensus. */
  anchor_chapter: string
  /** Waktu rilis jangkar (epoch ms). */
  anchor_at: number
  /** Jumlah sumber yang masuk cluster konsensus. */
  sources_used: number
}

/** Estimasi rilis untuk SATU sumber — dihitung server dari jeda antar-chapter. */
export interface ReleaseEstimateSource {
  /** id sumber (komiku/kiryuu/…) — label tampilan turunkannya via sourceLabel(). */
  source: string
  /** Chapter terakhir sumber ini; null = sumber tak punya chapter bertanggal. */
  last_chapter: EstimateChapter | null
  /** Median jeda antar-chapter (ms); null = <2 chapter bertanggal. */
  median_interval_ms: number | null
  /** Jumlah interval yang dipakai menghitung median. */
  samples: number
  /** Perkiraan waktu chapter berikutnya (epoch ms); null = tak bisa dihitung. */
  next_chapter_estimate_at: number | null
  /** Presisi timestamp sumber; absen pada server lama → default `exact`. */
  precision?: TimestampPrecision
  /** Median absolute deviation jeda (ms); absen bila tak cukup sampel. */
  mad_ms?: number | null
}

/** Sumber tercepat merilis chapter terbaru yang bersama (dibanding sumber lain). */
export interface FastestSource {
  source: string
  /** Nomor chapter terbaru yang dipakai membandingkan. */
  chapter_number: string
  /** Selisih lead vs sumber lain (ms); null = tak bisa dihitung. */
  lead_ms: number | null
  /** Rata-rata lead historis (ms); null = tak cukup sampel. */
  avg_lead_ms: number | null
  /** Jumlah sampel lead. */
  samples: number
  /** Perkiraan chapter berikutnya di sumber tercepat (epoch ms); null = tak bisa dihitung. */
  next_chapter_estimate_at: number | null
}

/**
 * Field aditif `release_estimates` di respons series unified — estimasi kapan
 * chapter berikutnya dirilis per sumber. Nilai boleh absen/null per-subfield
 * (server fase parsial / data tipis); UI wajib toleran, jangan crash.
 */
export interface ReleaseEstimates {
  /** Setiap sumber yang punya chapter, urut prioritas sumber dari server. */
  sources: ReleaseEstimateSource[]
  /** Sumber tercepat; null = tak bisa ditentukan (0-1 sumber bertanggal). */
  fastest: FastestSource | null
  /** Konsensus adaptif lintas sumber; absen/null pada server lama / fase parsial. */
  consensus?: ConsensusEstimate | null
}

export interface UnifiedSeries {
  manga: MangaOut
  /** urut sesuai server; diurutkan terbaru → terlama oleh UI */
  chapters: UnifiedChapterOut[]
  source: string
  failed_sources: string[]
  /**
   * Sumber lain yang BELUM tercermin (masih di-merge server di background).
   * Fase-1: chapter dari sumber pelayan tersaji, sisanya menyusul. Non-empty
   * → respons parsial; UI panggil ulang sampai kosong (pola useUnifiedSearch).
   */
  pending?: string[]
  /**
   * Sumber representatif (server yang putuskan) untuk indikator
   * "Terbaru dari <sumber>". Bisa absen (field belum ada di server) atau
   * null — UI harus toleran, jangan crash.
   */
  representative_source?: string | null
  /**
   * Estimasi kapan chapter berikutnya dirilis per sumber (field aditif
   * server, lihat ReleaseEstimates). Bisa absen (server lama / fase parsial)
   * atau null — UI sembunyikan kartunya, jangan crash.
   */
  release_estimates?: ReleaseEstimates | null
  /**
   * Pick-list sumber progresif dari server. Fase-1 bisa berisi satu sumber;
   * Fase-2 bertambah. Absen pada server lama → UI bangun fallback 1 entri.
   */
  available_sources?: SeriesSourceOption[]
}

/** Satu opsi sumber pada Progressive Manual Source Pick List.
 *  Identik dengan kontrak `SourcePickerSheet.tsx` dan field `available_sources`
 *  yang dikirim server dari union chapter. */
export interface SeriesSourceOption {
  source: string
  label: string
  handle: string
  chapters_count: number
  last_chapter: string | null
  updated_at: number | null
}

export interface ChapterNav {
  number: string
  source: string
  handle: string
}

/** Halaman chapter — kontrak /api/unified/chapter/{handle}/{number} v2.
 *  `prev`/`next` = objek navigasi (bisa lintas sumber) atau null.
 *  `switched_from` ada kalau sumber di-fallback (nilai = sumber asal).
 *  `note` = pesan ramah untuk ditampilkan 1 baris di reader. */
export interface UnifiedChapter {
  title: string
  number: string
  source: string
  images: string[]
  /** Dimensi asli (width,height) tiap gambar, sejajar dengan `images`; null = tidak diketahui. */
  image_sizes?: [number, number][] | null
  /** Micro-preview WebP base64 inline dari respons chapter (0-RTT). */
  micro_previews?: (string | null)[] | null
  /** Status Direct CDN dari server (menghemat 1 RTT ke /api/health). */
  direct_cdn_enabled?: boolean
  prev: ChapterNav | null
  next: ChapterNav | null
  switched_from?: string
  note?: string
  /** Server memilih sumber lebih cepat secara senyap (bukan fallback gagal). */
  routed_by_speed?: boolean
  /** Alasan routing server: 'fallback' = gagal pindah sumber, nilai lain = route senyap. */
  routing_reason?: string
  /** true = chapter dilayani dari cache (server / client), bukan scrape baru. */
  from_cache?: boolean
  /** judul ter-normalisasi series pemilik chapter ini */
  title_key: string
  handle: string
  cover_url: string | null
}

/** Satu item unduhan (kontrak GET /api/unified/downloads).
 *  PDF = buffer ber-TTL 24 jam (tanpa limit byte). `expires_at` = epoch millis
 *  `downloaded_at + TTL`, dikirim server sebagai field aditif. */
export interface DownloadItem {
  id: string
  handle: string
  number: string
  title: string
  series_title: string
  filename: string
  size_bytes: number
  downloaded_at: number | null
  expires_at?: number | null
}

export interface DownloadsResponse {
  items: DownloadItem[]
  total_bytes: number
}

/** Satu baris GET /api/unified/health (kontrak lane server paralel — probe
 *  live per sumber, TIDAK di-cache server). */
export interface SourceHealthRow {
  source: string
  /** nama tampil dari server; BOLEH absen → UI turunkan dari `source`. */
  label?: string
  ok: boolean
  latency_ms?: number | null
  error?: string | null
}

export interface SourceHealth {
  total: number
  healthy: number
  /** epoch millis probe terakhir */
  checked_at_ms?: number | null
  sources: SourceHealthRow[]
}

export interface DownloadPdfResult {
  id: string
  filename: string
  title: string
  series_title: string
  size_bytes: number
}

export interface HomeSection {
  title: string
  more?: string | null
  data: Manga[]
}

export interface Homepage {
  success: boolean
  [key: string]: HomeSection | boolean
}

export interface SearchResult {
  page: number
  count: number
  manga: Manga[]
}

export interface Chapter {
  name: string
  id: number | string
  number?: string | number | null
  date?: string | null
  /** sumber melayani (unified flow) — chapter prev/next bisa lintas sumber */
  source?: string | null
  /** handle 'sumber:native_id' sumber yang melayani chapter ini */
  handle?: string | null
}

/** Detail manga: taksonomi masih berupa objek {name,id}, belum diratakan. */
export interface SeriesDetail {
  id: number | string
  title: string
  /** judul ter-normalisasi (server) — identitas rak favorit/sejarah.
   *  Ada di flow Komiku lama SEKARANG (server menyuntiknya, normalisasi
   *  tetap di Rust — jangan hitung ulang di JS). */
  title_key?: string | null
  title_alt?: string | null
  score?: ScoreValue
  author?: string | null
  date?: string | null
  total_views?: string | null
  thumbnail?: string | null
  cover?: string | null
  previews?: string[]
  synopsis?: string | null
  summary?: string[] | null
  background?: string | null
  genre?: { name: string; id: string }[]
  genreutama?: { name: string; id: string }[]
  statusmanga?: { name: string; id: string }[]
  tipe?: { name: string; id: string }[]
  other?: { name: string; id: string }[]
}

export interface ChapterResponse {
  chapter: {
    id: number | string
    name: string
    number?: string | number | null
    date?: string | null
    views?: string | null
    previous: Chapter | null
    next: Chapter | null
    /** unified: sumber yang melayani chapter ini */
    source?: string
    /** unified: handle 'sumber:native_id' chapter ini */
    handle?: string
  }
  images: string[]
  /** Dimensi asli (width,height) tiap gambar, sejajar dengan `images`; undefined = tidak diketahui. */
  image_sizes?: [number, number][] | null
  /** Micro-preview WebP base64 inline dari respons chapter (0-RTT). */
  micro_previews?: (string | null)[] | null
  /** Status Direct CDN dari server (menghemat 1 RTT ke /api/health). */
  direct_cdn_enabled?: boolean
  series: Manga | null
  /** unified: sumber yang benar-benar melayani halaman ini */
  source?: string
  /** unified: sumber asal sebelum fallback (ada kalau terjadi perpindahan) */
  switched_from?: string | null
  /** unified: pesan pindah sumber dari server untuk ditampilkan di reader */
  note?: string | null
  /** true = server memilih sumber lebih cepat; jangan tampilkan toast/banner pindah sumber. */
  routed_by_speed?: boolean
  /** Alasan routing server: 'fallback' = gagal pindah sumber, nilai lain = route senyap. */
  routing_reason?: string
  /** true = chapter dilayani dari cache (server / client), bukan scrape baru. */
  from_cache?: boolean
  /**
   * unified: judul ter-normalisasi series (dari server) — kunci rak
   * favorit/sejarah LINTAS-SUMBER. Hanya ada di flow unified; flow Komiku
   * lama (id angka) tidak memakainya.
   */
  title_key?: string
  /** unified: handle series ('sumber:native_id') pemilik chapter ini */
  series_handle?: string
  /** unified: sampul series untuk snapshot rak */
  series_cover?: string | null
}

export interface CategoryGroup {
  category: { id: string; name: string }
  items: { id: string; name: string }[]
}

/** Target tabungan chapter (Nabung Chapter): 0 = mati, 3/5/10 = jumlah chapter ditahan sebelum panen. */
export type SnoozeTarget = 0 | 3 | 5 | 10

/** Satu entri kalender jadwal rilis favorit (kontrak GET /api/notif/calendar). */
export interface CalendarItem {
  title_key: string
  title: string
  handle: string
  cover_url: string | null
  source: string
  next_estimate_at: number | null
  interval_ms: number | null
  confidence: string | null
  last_updated_at: number | null
  overdue_ms: number | null
}

export interface CalendarResponse {
  items: CalendarItem[]
}

/** Pengaturan Web Push per akun (kontrak GET/PUT /api/push/settings). */
export interface PushSettings {
  enabled: boolean
  quiet_start_hour: number
  quiet_end_hour: number
}

export interface PushSubscriptionKeys {
  p256dh: string
  auth: string
}

export interface PushSubscriptionPayload {
  endpoint: string
  keys: PushSubscriptionKeys
}
