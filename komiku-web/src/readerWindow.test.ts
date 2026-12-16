/**
 * Unit test windowing DOM reader — node env murni (tanpa DOM), mengikuti
 * pola fillAhead.test.ts / readerChromeKeys: fungsi utilitas dipanggil
 * langsung, kontrak angka diuji eksplisit.
 *
 * Run: npx vitest run src/readerWindow.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PAGE_RATIO,
  MARATHON_WINDOW_AFTER,
  MARATHON_WINDOW_BEFORE,
  READER_WINDOW_AFTER,
  READER_WINDOW_BEFORE,
  blockWindowOf,
  isInWindow,
  isPageInBlockWindows,
  marathonWindows,
  marathonWindowsHysteretic,
  pageDisplayRatio,
  readerWindow,
  readerWindowHysteretic,
  readerPagePriority,
  shouldWarmNextChapter,
  measureLookaheadPace,
  shouldStartChapterLookahead,
  resetReaderWindowHysteresis,
  resolveReaderShortcut,
} from './readerWindow'

describe('mobile predictive scheduling', () => {
  it('prioritizes the current panel plus the next five, bounded by chapter length', () => {
    const priorities = (activeIndex: number, length: number, from: number, count: number) =>
      Array.from({ length: count }, (_, i) => readerPagePriority(from + i, activeIndex, length))
    expect(priorities(0, 120, 0, 7)).toEqual([0, 2, 2, 2, 2, 2, 1])
    expect(priorities(119, 120, 117, 4)).toEqual([1, 1, 0, 1])
    expect(priorities(0, 1, 0, 2)).toEqual([0, 1])
    expect(priorities(1, 3, 0, 4)).toEqual([1, 0, 2, 1])
    expect(priorities(80, 120, 79, 8)).toEqual([1, 0, 2, 2, 2, 2, 2, 1])
    expect(priorities(5, 120, 4, 8)).toEqual([1, 0, 2, 2, 2, 2, 2, 1])
    expect(readerPagePriority(0, 0, 0)).toBe(1)
  })

  it('warms at 75% of the chapter itself, including short chapters', () => {
    expect(shouldWarmNextChapter(-2999, 1801, 800)).toBe(false)
    expect(shouldWarmNextChapter(-3000, 1800, 800)).toBe(true)
    expect(shouldWarmNextChapter(80, 600, 800)).toBe(true)
    expect(shouldWarmNextChapter(850, 1000, 800)).toBe(false)
    expect(shouldWarmNextChapter(-1000, -200, 800)).toBe(false)
    expect(shouldWarmNextChapter(-449, 951, 800)).toBe(false)
    expect(shouldWarmNextChapter(-450, 950, 800)).toBe(true)
  })

  it('starts metadata from the estimated runway with a fixed fallback and a distance cap', () => {
    const at = (top: number, bottom: number, speed: number, startup: number) =>
      shouldStartChapterLookahead(top, bottom, 800, speed, startup)
    expect(at(-2400, 2400, 0.3, 6500)).toBe(true)
    expect(at(-2400, 2400, 0.3, 2500)).toBe(false)
    expect(at(-2400, 2400, 0, 6500)).toBe(false)
    expect(at(-3000, 1800, 0, 6500)).toBe(true)
    expect(at(-2400, 7300, 2, 6500)).toBe(false)
    expect(at(10, 2000, 2, 6500)).toBe(false)
  })

  it('smooths downward samples and rejects seeks, reversals, and stale pace', () => {
    const initial = { y: 0, time: 0, speed: 0, samples: 0 }
    const first = measureLookaheadPace(initial, 60, 100, 800)
    const second = measureLookaheadPace(first.pace, 150, 200, 800)
    expect(second.pace.samples).toBe(2)
    expect(second.pace.speed).toBeCloseTo(0.705)
    expect(measureLookaheadPace(second.pace, 900, 220, 800)).toMatchObject({
      jumped: true, pace: { samples: 0 },
    })
    expect(measureLookaheadPace(second.pace, 110, 220, 800).jumped).toBe(true)
    expect(measureLookaheadPace(second.pace, 150, 1200, 800).pace.samples).toBe(0)
  })

  it('keeps long jumps bounded while mounting the destination in both modes', () => {
    resetReaderWindowHysteresis()
    for (const index of [5, 28, 54, 25]) {
      const single = readerWindowHysteretic(index, 120)
      expect(isInWindow(index, single)).toBe(true)
      expect(single.end - single.start + 1).toBeLessThanOrEqual(23)
      const marathon = marathonWindowsHysteretic([30, 30, 60], [index])
      expect(isPageInBlockWindows(marathon, Math.floor(index / 30), index % 30)).toBe(true)
      expect(marathon.reduce((count, window) => count + window.end - window.start + 1, 0)).toBeLessThanOrEqual(29)
    }
  })
})

describe('windowing reader satu chapter', () => {
  it('konstanta jendela: 6 sebelum + 10 sesudah → maksimum 17 node hidup (≤ 20)', () => {
    expect(READER_WINDOW_BEFORE).toBe(6)
    expect(READER_WINDOW_AFTER).toBe(10)
    expect(READER_WINDOW_BEFORE + 1 + READER_WINDOW_AFTER).toBeLessThanOrEqual(20)
  })

  it('chapter 100 halaman di halaman 50 (idx 49) hanya 17 index gambar hidup', () => {
    const win = readerWindow(49, 100)
    expect(win).toEqual({ start: 43, end: 59 })
    const live = Array.from({ length: 100 }, (_, i) => i).filter((i) => isInWindow(i, win))
    expect(live.length).toBe(17)
    expect(live.length).toBeLessThanOrEqual(20)
    // halaman aktif SELALU di dalam jendela
    expect(isInWindow(49, win)).toBe(true)
  })

  it('clamp di tepi: halaman pertama dan halaman terakhir', () => {
    // tepi awal: 6 "sebelum" tak tersedia → jendela 0..10 (11 halaman)
    expect(readerWindow(0, 100)).toEqual({ start: 0, end: 10 })
    // tepi akhir: 10 "sesudah" tak tersedia → jendela 93..99 (7 halaman)
    expect(readerWindow(99, 100)).toEqual({ start: 93, end: 99 })
    // input liar ikut di-clamp, tidak pernah keluar dari [0, total-1]
    expect(readerWindow(-5, 100)).toEqual({ start: 0, end: 10 })
    expect(readerWindow(500, 100)).toEqual({ start: 93, end: 99 })
    // chapter pendek: semua halaman hidup, tidak ada index di luar
    expect(readerWindow(0, 5)).toEqual({ start: 0, end: 4 })
    expect(readerWindow(4, 5)).toEqual({ start: 0, end: 4 })
    // chapter kosong → jendela kosong
    expect(readerWindow(0, 0)).toEqual({ start: 0, end: -1 })
  })

  it('jendela bergeser mengikuti halaman aktif, bukan frontier fill-ahead', () => {
    // fill-ahead bisa punya frontier jauh di depan (mis. idx 80) — jendela
    // tetap terpusat di halaman yang DIBACA (idx 20)
    const win = readerWindow(20, 100)
    expect(win).toEqual({ start: 14, end: 30 })
    expect(isInWindow(80, win)).toBe(false)
  })
})

describe('hysteresis fast-scroll', () => {
  it('readerWindowHysteretic identik dengan readerWindow saat pusat diam', () => {
    resetReaderWindowHysteresis()
    expect(readerWindowHysteretic(49, 100)).toEqual({ start: 43, end: 59 })
    expect(readerWindowHysteretic(49, 100)).toEqual({ start: 43, end: 59 })
    expect(readerWindowHysteretic(50, 100)).toEqual({ start: 44, end: 60 })
  })

  it('melebar saat lompat >10 halaman, menyempit saat berhenti', () => {
    resetReaderWindowHysteresis()
    readerWindowHysteretic(10, 300)
    const wide = readerWindowHysteretic(40, 300)
    expect(wide).toEqual({ start: 32, end: 54 })
    expect(readerWindowHysteretic(40, 300)).toEqual({ start: 34, end: 50 })
  })

  it('marathonWindowsHysteretic menjaga pusat restore tetap union', () => {
    resetReaderWindowHysteresis()
    const lens = Array.from({ length: 40 }, () => 25)
    marathonWindowsHysteretic(lens, [100])
    const ranges = marathonWindowsHysteretic(lens, [140], [480])
    expect(ranges.some((w) => w.blockIdx === 5)).toBe(true)
    expect(ranges.some((w) => w.blockIdx === 19)).toBe(true)
    expect(readerWindow(49, 100)).toEqual({ start: 43, end: 59 })
  })
})

describe('windowing maraton lintas blok', () => {
  it('konstanta maraton: ±10 global → maksimum 21 node hidup (≤ 25)', () => {
    expect(MARATHON_WINDOW_BEFORE).toBe(10)
    expect(MARATHON_WINDOW_AFTER).toBe(10)
    expect(MARATHON_WINDOW_BEFORE + 1 + MARATHON_WINDOW_AFTER).toBeLessThanOrEqual(25)
  })

  it('jendela global memotong blok sebelum dan sesudah boundary', () => {
    // blok: 30 + 25 + 20 halaman. Halaman global 36 (idx 35) ada di blok 1.
    const ranges = marathonWindows([30, 25, 20], [35])
    expect(ranges).toEqual([
      { blockIdx: 0, start: 25, end: 29 }, // global 25..29 (ekor blok 0)
      { blockIdx: 1, start: 0, end: 15 }, // global 30..45
    ])
    const live = ranges.reduce((n, r) => n + (r.end - r.start + 1), 0)
    expect(live).toBe(21)
    expect(live).toBeLessThanOrEqual(25)
  })

  it('rantai 40 blok × 25 halaman tetap ≤ 25 node hidup di tengah rantai', () => {
    const lens = Array.from({ length: 40 }, () => 25)
    const ranges = marathonWindows(lens, [500])
    const live = ranges.reduce((n, r) => n + (r.end - r.start + 1), 0)
    expect(live).toBe(21)
    expect(live).toBeLessThanOrEqual(25)
    // jendela menempel di dua blok (global 490..510 memotong blok 19 & 20)
    expect(ranges.map((r) => r.blockIdx)).toEqual([19, 20])
  })

  it('clamp di tepi rantai: awal dan akhir', () => {
    const ranges = marathonWindows([30, 25, 20], [0])
    expect(ranges).toEqual([{ blockIdx: 0, start: 0, end: 10 }])
    const tail = marathonWindows([30, 25, 20], [74])
    // blok: 0..29 / 30..54 / 55..74. Pusat 74 → global 64..74 (clamp akhir)
    expect(tail).toEqual([{ blockIdx: 2, start: 9, end: 19 }])
    expect(marathonWindows([], [0])).toEqual([])
    expect(marathonWindows([30, 25], [])).toEqual([])
  })

  it('pusat restore digabung dengan pusat halaman aktif (union, tanpa duplikat)', () => {
    const ranges = marathonWindows([30, 25, 20, 30], [2, 80])
    // pusat 2 → global 0..12; pusat 80 → global 70..90 memotong blok 2 & 3
    expect(ranges).toEqual([
      { blockIdx: 0, start: 0, end: 12 },
      { blockIdx: 2, start: 15, end: 19 }, // global 70..74 (ekor blok 2)
      { blockIdx: 3, start: 0, end: 15 }, // global 75..90
    ])
    // dua pusat berdekatan → satu rentang gabungan, bukan dua jendela
    const near = marathonWindows([30, 25, 20], [10, 15])
    expect(near).toEqual([{ blockIdx: 0, start: 0, end: 25 }])
    const live = near.reduce((n, r) => n + (r.end - r.start + 1), 0)
    expect(live).toBe(26)
  })

  it('blockWindowOf mengambil rentang satu blok atau null', () => {
    const ranges = marathonWindows([30, 25, 20], [35])
    expect(blockWindowOf(ranges, 1)).toEqual({ blockIdx: 1, start: 0, end: 15 })
    expect(blockWindowOf(ranges, 2)).toBeNull()
  })

  it('dua jendela disjoint di blok yang sama: blockWindowOf hanya melihat yang pertama', () => {
    // blok 0 punya 50 halaman; pusat aktif 1 → global 0..11 dan pusat
    // restore 30 → global 20..40 (jarak > 1 → TIDAK digabung).
    const ranges = marathonWindows([50], [1, 30])
    expect(ranges).toEqual([
      { blockIdx: 0, start: 0, end: 11 },
      { blockIdx: 0, start: 20, end: 40 },
    ])
    // kompatibilitas: helper lama masih mengembalikan jendela pertama
    expect(blockWindowOf(ranges, 0)).toEqual({ blockIdx: 0, start: 0, end: 11 })
  })

  it('isPageInBlockWindows mencakup semua jendela disjoint dalam satu blok', () => {
    const ranges = marathonWindows([50], [1, 30])
    // halaman aktif (1) DAN target restore (30) harus sama-sama hidup
    expect(isPageInBlockWindows(ranges, 0, 1)).toBe(true)
    expect(isPageInBlockWindows(ranges, 0, 30)).toBe(true)
    expect(isPageInBlockWindows(ranges, 0, 5)).toBe(true)
    expect(isPageInBlockWindows(ranges, 0, 25)).toBe(true)
    // celah di antara dua jendela tetap spacer
    expect(isPageInBlockWindows(ranges, 0, 15)).toBe(false)
    expect(isPageInBlockWindows(ranges, 0, 41)).toBe(false)
    // blok lain / index di luar blok tidak ikut
    expect(isPageInBlockWindows(ranges, 1, 1)).toBe(false)
    expect(isPageInBlockWindows([], 0, 1)).toBe(false)
  })
})

describe('fallback rasio spacer', () => {
  it('urutan: measured ?? known ?? DEFAULT_PAGE_RATIO', () => {
    expect(pageDisplayRatio(1.4, 0.7)).toBe(1.4)
    expect(pageDisplayRatio(null, 0.7)).toBe(0.7)
    expect(pageDisplayRatio(undefined, 0.7)).toBe(0.7)
    expect(pageDisplayRatio(null, undefined)).toBe(DEFAULT_PAGE_RATIO)
    expect(pageDisplayRatio(undefined, null)).toBe(DEFAULT_PAGE_RATIO)
  })

  it('nilai tidak masuk akal (0, negatif, NaN, Infinity) diabaikan', () => {
    expect(pageDisplayRatio(0, 0.7)).toBe(0.7)
    expect(pageDisplayRatio(-1.2, 0.7)).toBe(0.7)
    expect(pageDisplayRatio(Number.NaN, undefined)).toBe(DEFAULT_PAGE_RATIO)
    expect(pageDisplayRatio(Number.POSITIVE_INFINITY, 0.7)).toBe(0.7)
    expect(pageDisplayRatio(undefined, -3)).toBe(DEFAULT_PAGE_RATIO)
  })
})

describe('gate shortcut keyboard reader', () => {
  const bare = (key: string, extra: Record<string, unknown> = {}) => ({
    key,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    ...extra,
  })

  it("c/C toggle chrome, f/F toggle fullscreen", () => {
    expect(resolveReaderShortcut(bare('c'))).toBe('chrome')
    expect(resolveReaderShortcut(bare('C'))).toBe('chrome')
    expect(resolveReaderShortcut(bare('f'))).toBe('fullscreen')
    expect(resolveReaderShortcut(bare('F'))).toBe('fullscreen')
    expect(resolveReaderShortcut(bare('x'))).toBeNull()
  })

  it('modifier apa pun → biarkan milik OS/browser', () => {
    expect(resolveReaderShortcut(bare('c', { ctrlKey: true }))).toBeNull()
    expect(resolveReaderShortcut(bare('c', { altKey: true }))).toBeNull()
    expect(resolveReaderShortcut(bare('f', { metaKey: true }))).toBeNull()
    expect(resolveReaderShortcut(bare('f', { ctrlKey: true }))).toBeNull()
  })

  it('fokus di input/textarea/dialog → bukan konteks membaca', () => {
    const insideDialog = { closest: (sel: string) => (sel.includes('role="dialog"') ? {} : null) }
    expect(resolveReaderShortcut(bare('c', { target: insideDialog }))).toBeNull()
    expect(resolveReaderShortcut(bare('f', { target: insideDialog }))).toBeNull()
    expect(resolveReaderShortcut(bare('ArrowLeft', { target: insideDialog }))).toBeNull()
    expect(resolveReaderShortcut(bare('ArrowRight', { target: insideDialog }))).toBeNull()
    expect(resolveReaderShortcut(bare('Escape', { target: insideDialog }))).toBeNull()
    // target di luar daftar (mis. area baca) → shortcut tetap jalan
    const outside = { closest: () => null }
    expect(resolveReaderShortcut(bare('c', { target: outside }))).toBe('chrome')
    expect(resolveReaderShortcut(bare('f', { target: outside }))).toBe('fullscreen')
    expect(resolveReaderShortcut(bare('Escape', { target: outside }))).toBe('resetZoom')
    // tanpa target (test env tanpa DOM) → tidak crash
    expect(resolveReaderShortcut(bare('c'))).toBe('chrome')
  })

  it('ArrowLeft/ [ → chapter sebelumnya, ArrowRight/ ] → chapter berikutnya', () => {
    expect(resolveReaderShortcut(bare('ArrowLeft'))).toBe('prevChapter')
    expect(resolveReaderShortcut(bare('['))).toBe('prevChapter')
    expect(resolveReaderShortcut(bare('ArrowRight'))).toBe('nextChapter')
    expect(resolveReaderShortcut(bare(']'))).toBe('nextChapter')
    expect(resolveReaderShortcut(bare('ArrowLeft', { ctrlKey: true }))).toBeNull()
    expect(resolveReaderShortcut(bare(']', { altKey: true }))).toBeNull()
  })

  it('Escape → resetZoom (di luar dialog), shortcut lama tetap utuh', () => {
    expect(resolveReaderShortcut(bare('Escape'))).toBe('resetZoom')
    expect(resolveReaderShortcut(bare('Escape', { shiftKey: false }))).toBe('resetZoom')
    expect(resolveReaderShortcut(bare('Escape', { metaKey: true }))).toBeNull()
    expect(resolveReaderShortcut(bare('c'))).toBe('chrome')
    expect(resolveReaderShortcut(bare('F'))).toBe('fullscreen')
  })
})
