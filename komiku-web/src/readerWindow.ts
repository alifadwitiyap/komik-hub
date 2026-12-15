/**
 * Reader windowing and prefetch scheduling shared by both reader modes.
 *
 * KENAPA WINDOWING: satu chapter bisa ratusan halaman dan rantai maratan
 * sampai 40 blok (~1000 halaman). Memasang SEMUA <ComicImage> berarti
 * ribuan node <img> di DOM — berat untuk layout/paint walau `src` masih
 * kosong. Windowing membatasi node HIDUP di sekitar halaman aktif; halaman
 * di luar jendela dirender sebagai spacer div dengan tinggi TERPESAN lewat
 * rasio aspek, jadi unmount di atas viewport tidak menggeser scroll.
 *
 * DUA ATURAN KUNCI:
 *   1. Jendela terikat KETAT ke halaman aktif (posisi baca pembaca) — BUKAN
 *      frontier fill-ahead (`bgFillIdx`). Fill-ahead tetap boleh memanaskan
 *      byte lewat imgQueue, tapi tidak boleh memperluas DOM.
 *   2. Pembungkus `<div data-reader-page={i}>` tetap ada untuk SEMUA halaman
 *      (di dalam jendela = berisi <ComicImage>; di luar = spacer). Restore
 *      posisi scroll dan pelacakan progress tetap menemukan halamannya.
 */

import { acquireImageSlot, isLagMode } from './imgQueue'
import { imgLiteSrc, imgSrc, isProxyable, pickEffectiveWidth, pickHeadstartWidth } from './imgUrl'
import { isEffectiveHemat } from './networkMode'

/**
 * Reader satu chapter: 6 halaman di ATAS halaman aktif tetap hidup, 10 di
 * BAWAH. 6 + 1 + 10 = 17 node <img> hidup maksimum — chapter 100 halaman di
 * halaman 50 pun selalu ≤ 20 node.
 */
export const READER_WINDOW_BEFORE = 6
export const READER_WINDOW_AFTER = 10

/**
 * Maraton: ±10 halaman GLOBAL di sekitar halaman aktif → 21 node <img>
 * hidup maksimum (≤ 25) walau rantai menempel sampai 40 blok.
 */
export const MARATHON_WINDOW_BEFORE = 10
export const MARATHON_WINDOW_AFTER = 10

/**
 * Hysteresis fast-scroll: saat skip > FAST_SCROLL_SKIP halaman dalam satu
 * update, jendela diperlukan lebih lebar agar Panel yang dilewati tidak
 * sempat jadi spacer (yang memicu reflow). Default before/after tetap 6/10
 * dan ±10 — konstanta lama tidak berubah.
 */
export const FAST_SCROLL_SKIP = 10
export const MAX_FAST_SCROLL_BEFORE = 8
export const MAX_FAST_SCROLL_AFTER = 14
export const MAX_FAST_SCROLL_MARATHON_BEFORE = 14
export const MAX_FAST_SCROLL_MARATHON_AFTER = 14

/** Rasio w/h cadangan halaman manga khas 900×1314 (sama dengan ComicImage). */
export const DEFAULT_PAGE_RATIO = 0.685

/** Rentang halaman 0-based INKLUSIF yang hidup (di dalam jendela). */
export interface PageWindow {
  start: number
  end: number
}

/** Opsi hysteresis untuk jendela yang mengikuti pergerakan cepat. */
export interface HysteresisOptions {
  /** Jarak lompat halaman yang dianggap fast-scroll (default FAST_SCROLL_SKIP). */
  skipThreshold?: number
  /** Maksimum `before` saat fast-scroll (default MAX_FAST_SCROLL_BEFORE). */
  maxBefore?: number
  /** Maksimum `after` saat fast-scroll (default MAX_FAST_SCROLL_AFTER). */
  maxAfter?: number
}

/** Opsi hysteresis maraton (default ±14 saat fast-scroll). */
export interface MarathonHysteresisOptions extends HysteresisOptions {
  maxBefore?: number
  maxAfter?: number
}

/**
 * Berapa banyak halaman boleh ditambah ke jendela saat pusat bergeser cepat.
 * Pertumbuhan bersifat simetris pada dua sisi supaya spacer di belakang dan
 * di depan tidak berganti-gantian saat scroll cepat.
 */
function hysteresis(
  delta: number,
  skipThreshold: number,
  before: number,
  maxBefore: number,
  after: number,
  maxAfter: number,
): { before: number; after: number } {
  if (!Number.isFinite(delta) || Math.abs(delta) < skipThreshold) {
    return { before, after }
  }
  const grow = Math.min(Math.abs(delta), Math.max(0, skipThreshold - 1))
  return {
    before: Math.min(Math.max(0, maxBefore), Math.max(0, before) + grow),
    after: Math.min(Math.max(0, maxAfter), Math.max(0, after) + grow),
  }
}

/** Center terakhir yang dipakai `readerWindowHysteretic` (modul-level, node-only). */
let lastReaderCenter: number | null = null

/**
 * Jendela halaman hidup untuk reader satu chapter. `activeIdx` 0-based
 * di-clamp ke [0, total-1]; hasil di-clamp ke tepi chapter, jadi halaman 0
 * dan halaman terakhir tidak pernah menampilkan jendela kosong.
 */
export function readerWindow(
  activeIdx: number,
  total: number,
  before: number = READER_WINDOW_BEFORE,
  after: number = READER_WINDOW_AFTER,
): PageWindow {
  if (total <= 0) return { start: 0, end: -1 }
  const center = Math.min(Math.max(activeIdx, 0), total - 1)
  return {
    start: Math.max(0, center - before),
    end: Math.min(total - 1, center + after),
  }
}

/**
 * Varian `readerWindow` dengan hysteresis. Pusat yang sama menghasilkan
 * jendela yang SAMA PERSIS dengan `readerWindow` (default 6/10). Saat pusat
 * melompat jauh, jendela melebar sementara sampai batas opsional; saat
 * pembaca berhenti, jendela menyempit kembali ke default.
 */
export function readerWindowHysteretic(
  activeIdx: number,
  total: number,
  before: number = READER_WINDOW_BEFORE,
  after: number = READER_WINDOW_AFTER,
  options: HysteresisOptions = {},
): PageWindow {
  const center = total > 0 ? Math.min(Math.max(activeIdx, 0), total - 1) : activeIdx
  const delta = lastReaderCenter === null ? 0 : center - lastReaderCenter
  lastReaderCenter = center
  const w = hysteresis(
    delta,
    options.skipThreshold ?? FAST_SCROLL_SKIP,
    before,
    options.maxBefore ?? MAX_FAST_SCROLL_BEFORE,
    after,
    options.maxAfter ?? MAX_FAST_SCROLL_AFTER,
  )
  return readerWindow(center, total, w.before, w.after)
}

/** Reset memori hysteresis — dipakai saat chapter/rantai berganti. */
export function resetReaderWindowHysteresis(): void {
  lastReaderCenter = null
  lastMarathonCenters = null
}

/** Apakah satu index halaman (0-based) ada di dalam jendela? */
export function isInWindow(idx: number, win: PageWindow): boolean {
  return idx >= win.start && idx <= win.end
}

/** Queue the active page first, then its next five pages in document order. */
export function readerPagePriority(index: number, activeIndex: number, total: number): 0 | 1 | 2 {
  if (index < 0 || index >= total || activeIndex < 0 || activeIndex >= total) return 1
  if (index === activeIndex) return 0
  return index > activeIndex && index <= activeIndex + 5 ? 2 : 1
}

/** Scroll progress in the current chapter's own content, including chapters that fit. */
export function shouldWarmNextChapter(top: number, bottom: number, viewportHeight: number): boolean {
  if (bottom <= top || top >= viewportHeight) return false
  const travel = bottom - top - viewportHeight
  return travel <= 0 ? bottom <= viewportHeight : -top >= travel * 0.75
}

export function schedulePanelRetry(retry: () => void, retryIndex: number | 'online') {
  const base = retryIndex === 'online' ? 200 : 600 * 2 ** retryIndex
  const jitter = retryIndex === 'online' ? 2 : 0.5
  return setTimeout(retry, base * (1 + Math.random() * jitter))
}

/** Warm upcoming chapter bytes at background priority using reader proxy variants. */
export async function warmChapterPanels(images: readonly string[], signal: AbortSignal, forceHd: boolean) {
  for (const src of images.slice(0, 3)) {
    if (signal.aborted || navigator.onLine === false) return
    if (!isProxyable(src)) continue
    const viewport = window.innerWidth
    const lag = isLagMode()
    const url = !forceHd && isEffectiveHemat()
      ? imgLiteSrc(src, viewport <= 520 ? 480 : 640)
      : imgSrc(src, lag ? pickEffectiveWidth(viewport, lag) : pickHeadstartWidth(viewport))
    let release: (() => void) | undefined
    let wake: (() => void) | undefined
    const ready = new Promise<void>((resolve) => {
      wake = resolve
      release = acquireImageSlot(1, resolve)
    })
    const abort = () => {
      release?.()
      wake?.()
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      await ready
      if (signal.aborted) return
      const response = await fetch(url, { signal, priority: 'low' })
      if (response.ok) await response.arrayBuffer()
      else await response.body?.cancel()
    } catch {
      // Warming is best effort; the mounted panel handles loading and recovery.
    } finally {
      signal.removeEventListener('abort', abort)
      release?.()
    }
  }
}

/** Rentang halaman HIDUP di dalam satu blok maraton (0-based, inklusif). */
export interface BlockWindow {
  blockIdx: number
  /** index halaman LOKAL dalam blok, 0-based inklusif */
  start: number
  end: number
}

/**
 * Jendela halaman maraton: halaman dihitung GLOBAL (menyambung semua blok),
 * jadi satu jendela bisa memotong dua-tiga blok sekaligus. `centers` boleh
 * lebih dari satu (halaman aktif + halaman tujuan restore) — rentangnya
 * digabung. Hasil hanya memuat blok yang benar-benar memotong jendela.
 */
export function marathonWindows(
  blockLens: readonly number[],
  centers: readonly number[],
  before: number = MARATHON_WINDOW_BEFORE,
  after: number = MARATHON_WINDOW_AFTER,
): BlockWindow[] {
  const valid = centers.filter((c) => Number.isInteger(c) && c >= 0)
  if (blockLens.length === 0 || valid.length === 0) return []
  const total = blockLens.reduce((n, len) => n + len, 0)
  if (total <= 0) return []

  // rentang global (0-based inklusif) tiap pusat → gabungkan yang menempel
  const ranges: Array<[number, number]> = valid
    .map((c) => [Math.max(0, c - before), Math.min(total - 1, c + after)] as [number, number])
    .sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const r of ranges) {
    const last = merged[merged.length - 1]
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1])
    else merged.push([r[0], r[1]])
  }

  // petakan rentang global ke blok lokal
  const out: BlockWindow[] = []
  let acc = 0
  let m = 0
  for (let bi = 0; bi < blockLens.length; bi++) {
    const bStart = acc
    const bEnd = acc + blockLens[bi] - 1
    while (m < merged.length && merged[m][1] < bStart) m += 1
    for (let k = m; k < merged.length && merged[k][0] <= bEnd; k += 1) {
      const start = Math.max(merged[k][0], bStart) - bStart
      const end = Math.min(merged[k][1], bEnd) - bStart
      if (end >= start) out.push({ blockIdx: bi, start, end })
    }
    acc = bEnd + 1
  }
  return out
}

/**
 * Varian `marathonWindows` dengan hysteresis. Pusat RESTORE tidak ikut
 * menggeser memori hysteresis — ia hanya UNION ke jendela (kontrak lama).
 * Pusat aktif yang melompat jauh melebarkan jendela sampai batas opsional,
 * lalu menyempit kembali saat scroll berhenti.
 */
let lastMarathonCenters: readonly number[] | null = null

export function marathonWindowsHysteretic(
  blockLens: readonly number[],
  centers: readonly number[],
  restoreCenters: readonly number[] = [],
  before: number = MARATHON_WINDOW_BEFORE,
  after: number = MARATHON_WINDOW_AFTER,
  options: MarathonHysteresisOptions = {},
): BlockWindow[] {
  const valid = centers.filter((c) => Number.isInteger(c) && c >= 0)
  const prev = lastMarathonCenters
  lastMarathonCenters = valid.length ? [...valid] : null
  const delta = prev && valid.length ? Math.abs(valid[0] - prev[0]) : 0
  const w = hysteresis(
    delta,
    options.skipThreshold ?? FAST_SCROLL_SKIP,
    before,
    options.maxBefore ?? MAX_FAST_SCROLL_MARATHON_BEFORE,
    after,
    options.maxAfter ?? MAX_FAST_SCROLL_MARATHON_AFTER,
  )
  const combined = [...valid, ...restoreCenters.filter((c) => Number.isInteger(c) && c >= 0)]
  return marathonWindows(blockLens, combined, w.before, w.after)
}

/** Cari rentang jendela untuk satu blok (null = seluruh blok spacer). */
export function blockWindowOf(
  windows: readonly BlockWindow[],
  blockIdx: number,
): BlockWindow | null {
  return windows.find((w) => w.blockIdx === blockIdx) ?? null
}

/**
 * Apakah satu halaman lokal ada di dalam ANY jendela blok itu?
 *
 * `blockWindowOf` sengaja tetap ada untuk kompatibilitas (mengembalikan
 * jendela PERTAMA), tapi memakainya untuk mengecek satu halaman bisa
 * menjatuhkan jendela kedua ketika `marathonWindows` menghasilkan dua
 * rentang disjoint di blok yang sama (misal halaman aktif + target restore).
 * Selalu pakai helper ini untuk keputusan per-halaman.
 */
export function isPageInBlockWindows(
  windows: readonly BlockWindow[],
  blockIdx: number,
  localIdx: number,
): boolean {
  return windows.some(
    (w) => w.blockIdx === blockIdx && localIdx >= w.start && localIdx <= w.end,
  )
}

/**
 * Rasio aspek yang DIPESAN untuk satu halaman — dipakai spacer di luar
 * jendela supaya tingginya sama dengan <ComicImage> yang digantikannya:
 *   measured  = rasio hasil decode gambar (sesi ini / kunjungan lalu)
 *   known     = dimensi asli dari server (header gambar, sebelum decode)
 *   fallback  = 0,685 (halaman manga khas)
 * Urutan fallback ini HARUS sama dengan rantai rasio di ComicImage, kalau
 * tidak spacer dan gambar tingginya beda → scroll jump saat unmount.
 */
export function pageDisplayRatio(
  measured: number | null | undefined,
  known: number | null | undefined,
  fallback: number = DEFAULT_PAGE_RATIO,
): number {
  if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) return measured
  if (typeof known === 'number' && Number.isFinite(known) && known > 0) return known
  return fallback
}

/**
 * Shortcut keyboard reader: 'C' toggle chrome (toolbar/footer), 'F' toggle
 * layar penuh, panah/'[' / ']' pindah chapter, Escape reset zoom.
 * Modifier apa pun → milik OS/browser, jangan dikalahkan.
 * Target di dalam input/textarea/select/contenteditable/dialog → bukan
 * konteks membaca, abaikan (aturan sama dengan handler 'H' di
 * useChromeOnScroll).
 */
export type ReaderShortcut =
  | 'chrome'
  | 'fullscreen'
  | 'prevChapter'
  | 'nextChapter'
  | 'resetZoom'

const SHORTCUT_IGNORE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="dialog"]'

export function resolveReaderShortcut(event: {
  key: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  target?: unknown
}): ReaderShortcut | null {
  if (event.altKey || event.ctrlKey || event.metaKey) return null
  const t = event.target as { closest?: (sel: string) => unknown } | null | undefined
  if (t && typeof t.closest === 'function' && t.closest(SHORTCUT_IGNORE_SELECTOR)) {
    return null
  }
  if (event.key === 'c' || event.key === 'C') return 'chrome'
  if (event.key === 'f' || event.key === 'F') return 'fullscreen'
  if (event.key === 'ArrowLeft' || event.key === '[') return 'prevChapter'
  if (event.key === 'ArrowRight' || event.key === ']') return 'nextChapter'
  if (event.key === 'Escape') return 'resetZoom'
  return null
}
