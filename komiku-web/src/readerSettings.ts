/**
 * Sumber kebenaran tunggal untuk preferensi reader yang tersimpan di
 * localStorage. Dulu parsing JSON di-ulang di 3 tempat (useReaderSettings,
 * imgUrl.readerMode, Reader.tsx guard prefetch) — sekarang semua memakai
 * fungsi di sini. Kontrak tersimpan: key `komiku.web.reader.settings.v1`.
 */

/** Key penyimpanan preferensi reader (kontrak, jangan diubah). */
export const READER_SETTINGS_KEY = 'komiku.web.reader.settings.v1'

/** Lebar kanvas baca (kontainer `.reader-flow`). Default `standar`. */
export type PageWidth = 'kompak' | 'standar' | 'lebar' | 'penuh'

/** Kualitas jaringan yang valid; `auto` = deteksi otomatis. */
export type NetworkQuality = 'auto' | 'hemat' | 'hd'
export const NETWORK_QUALITIES: readonly NetworkQuality[] = ['auto', 'hemat', 'hd']

/** Lebar kanvas default — `max-w-3xl`, perilaku lama dipertahankan. */
export const DEFAULT_PAGE_WIDTH: PageWidth = 'standar'

/** Kelas Tailwind per pilihan lebar halaman. */
export const PAGE_WIDTH_CLASS: Record<PageWidth, string> = {
  kompak: 'max-w-xl',
  standar: 'max-w-3xl',
  lebar: 'max-w-5xl',
  penuh: 'max-w-none',
}

/** Normalisasi nilai pageWidth dari localStorage — nilai tidak dikenal → default. */
export function normalizePageWidth(v: unknown): PageWidth {
  return v === 'kompak' || v === 'lebar' || v === 'penuh' ? v : DEFAULT_PAGE_WIDTH
}

export const DEFAULT_NETWORK_QUALITY: NetworkQuality = 'auto'

/** Normalisasi preferensi kualitas jaringan; nilai asing → default `auto`. */
export function normalizeNetworkQuality(v: unknown): NetworkQuality {
  return v === 'hemat' || v === 'hd' ? v : DEFAULT_NETWORK_QUALITY
}

declare module './components/ReaderMenu' {
  interface ReaderSettings {
    /** Lebar kanvas baca. Default `standar` (`max-w-3xl`). */
    pageWidth?: PageWidth
  }
}

/** Validasi & clamp nilai numerik/settings yang bisa rusak di localStorage. */
function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v)
    ? Math.min(max, Math.max(min, v))
    : fallback
}

const PREFETCH_MODES = ['hemat', 'seimbang', 'siapkan'] as const
const DIRECTIONS = ['ltr', 'rtl'] as const
const CANVAS_THEMES = ['oled', 'arang', 'sepia', 'terang'] as const
export const READ_MODES = ['normal', 'webtoon', 'paged', 'marathon'] as const

/**
 * Migrasi mode baca lama ke kontrak terpadu:
 *   readMode 'scroll'  → 'normal'
 *   readMode 'webtoon' → 'webtoon'
 *   marathon: true     → 'marathon'
 * Dipanggil sebelum clamp supaya localStorage lama tidak terbaca sebagai
 * mode default. Legacy `scroll` sengaja DITINGGALKAN di objek agar pemanggil
 * lain masih bisa membacanya; field `readMode` sudah berisi nilai baru.
 */
export function migrateReadMode(raw: Record<string, unknown>): Record<string, unknown> {
  const out = { ...raw }
  const legacy = out.readMode
  if (legacy === 'scroll') out.readMode = 'normal'
  else if (legacy !== 'webtoon' && legacy !== 'normal' && legacy !== 'paged' && legacy !== 'marathon') {
    out.readMode = out.marathon === true ? 'marathon' : 'normal'
  } else if (legacy !== 'marathon' && out.marathon === true) {
    out.readMode = 'marathon'
  }
  return out
}

/**
 * Clamp seluruh preferensi reader ke rentang & nilai yang dikenal.
 * Dipakai saat memuat storage dan setiap `onChange` — nilai dari UIpun tetap
 * divalidasi supaya tidak ada `NaN`/string yang merusak render.
 */
export function clampReaderSettings<T extends object>(raw: T): T {
  const out = { ...migrateReadMode(raw as Record<string, unknown>) } as Record<string, unknown>
  const brightness = clampNum(out.brightness, 0, 100, 100)
  const warmth = clampNum(out.warmth, 0, 100, 0)
  const speed = clampNum(out.speed, 1, 5, 1)
  const zoom = clampNum(out.zoom, 1, 3, 1)
  out.brightness = brightness
  out.warmth = warmth
  out.speed = speed
  out.zoom = zoom

  // UI lama hanya menawarkan 1|2; bulatkan ke bilangan bulat level 1..5.
  if (!Number.isInteger(out.speed)) {
    out.speed = Math.round(speed)
  }

  if (typeof out.canvasTheme !== 'string' || !CANVAS_THEMES.includes(out.canvasTheme as never)) {
    out.canvasTheme = 'arang'
  }
  if (typeof out.readMode !== 'string' || !READ_MODES.includes(out.readMode as never)) {
    out.readMode = 'normal'
  }
  if (typeof out.prefetchMode !== 'string' || !PREFETCH_MODES.includes(out.prefetchMode as never)) {
    out.prefetchMode = 'seimbang'
  }
  if (typeof out.direction !== 'string' || !DIRECTIONS.includes(out.direction as never)) {
    out.direction = 'ltr'
  }
  if (out.networkQuality !== undefined) {
    out.networkQuality = normalizeNetworkQuality(out.networkQuality)
  }
  return out as T
}

/**
 * Parse string mentah dari localStorage jadi objek preferensi.
 * Mengembalikan `{}` kalau kosong/rusak — pemanggil yang memutuskan default.
 */
export function parseReaderSettings(raw: string | null): {
  prefetchMode?: string
  networkQuality?: NetworkQuality
  pageWidth?: PageWidth
} {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object'
      ? (parsed as { prefetchMode?: string; networkQuality?: NetworkQuality; pageWidth?: PageWidth })
      : {}
  } catch {
    return {}
  }
}

/**
 * Baca preferensi tersimpan. `prefetchMode` undefined saat belum di-set,
 * rusak, atau storage tertutup (semua → default pemanggil). Nilai asing
 * dinormalisasi supaya konsumen (networkMode) tidak perlu siap dua bentuk.
 */
export function getReaderSettings(): {
  prefetchMode?: string
  networkQuality?: NetworkQuality
  pageWidth?: PageWidth
} {
  try {
    return clampReaderSettings(parseReaderSettings(localStorage.getItem(READER_SETTINGS_KEY)))
  } catch {
    /* storage tertutup — pakai default */
    return {}
  }
}
