/**
 * Sumber kebenaran tunggal untuk preferensi reader yang tersimpan di
 * localStorage. Dulu parsing JSON di-ulang di 3 tempat (useReaderSettings,
 * imgUrl.readerMode, Reader.tsx guard prefetch) — sekarang semua memakai
 * fungsi di sini. Kontrak tersimpan: key `komiku.web.reader.settings.v1`,
 * bentuk JSON `{ prefetchMode?: string }`; `undefined`/kosong saat belum
 * di-set atau rusak.
 */

/** Key penyimpanan preferensi reader (kontrak, jangan diubah). */
export const READER_SETTINGS_KEY = 'komiku.web.reader.settings.v1'

/** Lebar kanvas baca (kontainer `.reader-flow`). Default `standar`. */
export type PageWidth = 'kompak' | 'standar' | 'lebar' | 'penuh'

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

declare module './components/ReaderMenu' {
  interface ReaderSettings {
    /** Lebar kanvas baca. Default `standar` (`max-w-3xl`). */
    pageWidth?: PageWidth
  }
}

/**
 * Parse string mentah dari localStorage jadi objek preferensi.
 * Mengembalikan `{}` kalau kosong/rusak — pemanggil yang memutuskan default.
 */
export function parseReaderSettings(raw: string | null): { prefetchMode?: string } {
  if (!raw) return {}
  try {
    return JSON.parse(raw) as { prefetchMode?: string }
  } catch {
    return {}
  }
}

/**
 * Baca preferensi tersimpan. `prefetchMode` undefined saat belum di-set,
 * rusak, atau storage tertutup (semua → default pemanggil).
 */
export function getReaderSettings(): { prefetchMode?: string } {
  try {
    return parseReaderSettings(localStorage.getItem(READER_SETTINGS_KEY))
  } catch {
    /* storage tertutup — pakai default */
    return {}
  }
}
