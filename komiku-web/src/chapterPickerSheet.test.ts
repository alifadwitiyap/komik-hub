/**
 * Regresi: sheet Pilih Chapter setelah maraton scroll (Chrome Android).
 *
 * Vitest env = 'node' (tanpa jsdom), jadi ini source-contract test: mengunci
 * bahwa sheet tidak mengeluarkan layer backdrop-filter dan tidak menggulir
 * kontainer induk saat dibuka, serta reader mulai dari atas chapter pilihan.
 */
import { describe, it, expect } from 'vitest'
import sheetSrc from './components/ChapterPickerSheet.tsx?raw'
import badgeSrc from './components/SourceBadge.tsx?raw'
import marathonSrc from './pages/ReaderMarathon.tsx?raw'
import hookSrc from './hooks/usePickableChapters.ts?raw'

describe('ChapterPickerSheet — compositor & scroll regressions', () => {
  it('tidak ada backdrop-blur di sheet dan SourceBadge daftar memakai noBlur', () => {
    expect(sheetSrc).not.toContain('backdrop-blur')
    expect(sheetSrc).toContain('isolate bg-night-dark')
    expect(sheetSrc).toContain('bg-night-dark pt-2')
    expect(sheetSrc).toContain('bg-night-dark px-4 pb-3 pt-3')
    expect(sheetSrc).toContain('<SourceBadge source={c.source} noBlur')
    // Pin a11y yang sudah ada (p2A11y.test.ts) tetap utuh.
    expect(sheetSrc).toContain('sticky top-0')
    expect(sheetSrc).toContain('useSheetDrag')
    expect(sheetSrc).toContain('h-11')
    expect(sheetSrc).toContain('h-1 w-9')
    expect(sheetSrc).toContain('opener?.focus({ preventScroll: true })')
    expect(sheetSrc).toContain('singleSourceLabel')
    expect(sheetSrc).toContain('showSourceBadge && c.source')
    expect(sheetSrc).toContain('reader-chapter-row')
  })

  it('tidak memanggil scrollIntoView; hanya listRef yang digulir & efek dijaga mounted', () => {
    expect(sheetSrc).not.toContain('.scrollIntoView(')
    expect(sheetSrc).toContain('const list = listRef.current')
    expect(sheetSrc).toContain('list.scrollTop = Math.max(0, list.scrollTop + delta)')
    expect(sheetSrc).toContain('panelRef.current.scrollTop = 0')
    expect(sheetSrc).toContain('cancelAnimationFrame(raf)')
    expect(sheetSrc).toContain('if (!open || !mounted) return')
    expect(sheetSrc).toContain('[open, mounted, chapters.length, markedKey]')
    expect(sheetSrc).toContain('[open, mounted]')
  })

  it('SourceBadge menerima noBlur dan menghilangkan backdrop-blur-sm', () => {
    expect(badgeSrc).toContain('noBlur = false')
    expect(badgeSrc).toContain('noBlur?: boolean')
    expect(badgeSrc).toContain("noBlur ? '' : 'backdrop-blur-sm'")
    expect(badgeSrc).not.toContain('text-white/85 backdrop-blur-sm')
  })

  it('ReaderMarathon mereset fetchedRef dan scroll ke atas saat ganti chapter tanpa restore', () => {
    expect(marathonSrc).toContain('fetchedRef.current = new Set()')
    const noRestore = marathonSrc.indexOf('pendingRef.current = null', marathonSrc.indexOf('savedPosRef.current = saved'))
    expect(noRestore).toBeGreaterThan(-1)
    const windowSlice = marathonSrc.slice(noRestore, noRestore + 300)
    expect(windowSlice).toContain('window.scrollTo({ top: 0 })')
  })
})

describe('ChapterPickerSheet — UX polish (worker 6)', () => {
  it('mereset query pencarian saat open berubah ke false', () => {
    expect(sheetSrc).toContain('if (!open) setQ(\'\')')
  })

  it('memiliki toggle urutan Terbaru/Terlama yang accessible di dekat kolom cari', () => {
    expect(sheetSrc).toContain('aria-label="Urutan chapter"')
    expect(sheetSrc).toContain('aria-pressed={order === \'terbaru\'}')
    expect(sheetSrc).toContain('aria-pressed={order === \'lama\'}')
    expect(sheetSrc).toContain('setOrder(\'terbaru\')')
    expect(sheetSrc).toContain('setOrder(\'lama\')')
    expect(sheetSrc).toContain('sortByChapterNumber(match, (c) => c.number, order)')
    // toggle ditempatkan setelah input pencarian, sebelum status region
    expect(sheetSrc.indexOf('aria-label="Urutan chapter"')).toBeGreaterThan(
      sheetSrc.indexOf('aria-label="Cari chapter"'),
    )
    expect(sheetSrc.indexOf('aria-label="Urutan chapter"')).toBeLessThan(
      sheetSrc.indexOf('role="status" aria-live="polite"'),
    )
  })

  it('hook mengekspos retry yang mengulang fetch saat error', () => {
    expect(hookSrc).toContain('retry: () => void')
    expect(hookSrc).toContain('const retry = useCallback(')
    expect(hookSrc).toContain('setResult(null)')
    expect(hookSrc).toContain('[sig, chapterKey, legacySeriesId, attempt]')
    expect(hookSrc).toContain('retry,')
    expect(sheetSrc).toContain('failed, retry } = usePickableChapters')
    expect(sheetSrc).toContain('onClick={retry}')
    expect(sheetSrc).toContain('Coba lagi')
    expect(sheetSrc).toContain('min-h-11 rounded-xl')
  })

  it('menyembunyikan CTA amber saat user sudah di chapter terbaru', () => {
    expect(sheetSrc).toContain('isLatestCurrent')
    expect(sheetSrc).toContain('data-chapter-picker-latest-current')
    expect(sheetSrc).toContain('Sedang di chapter terbaru')
    // CTA dan indikator adalah dua cabang dari conditional yang sama di footer
    const footer = sheetSrc.slice(sheetSrc.indexOf('Bar aksi di bawah sheet'))
    const cta = footer.indexOf('Lompat ke chapter terbaru')
    const ind = footer.indexOf('Sedang di chapter terbaru')
    expect(cta).toBeGreaterThan(-1)
    expect(ind).toBeGreaterThan(-1)
    // indikator adalah cabang pertama, CTA amber cabang kedua dari ternary
    expect(ind).toBeLessThan(cta)
    expect(footer.slice(ind - 600, ind)).toContain('isLatestCurrent ?')
  })

  it('memperkuat kontras read/unread dan menambah badge centang untuk yang sudah dibaca', () => {
    expect(sheetSrc).toContain('text-white/45')
    expect(sheetSrc).toContain('text-white/95')
    expect(sheetSrc).toContain('title="Sudah dibaca"')
    expect(sheetSrc).toContain('m5 12.5 4.5 4.5L19 7.5')
  })

  it('memakai kelas animasi backdrop yang konsisten dengan sheet lain', () => {
    expect(sheetSrc).toContain('sheet-backdrop fixed inset-0')
    expect(sheetSrc).toContain("open ? '' : 'sheet-backdrop-closing'")
  })
})
