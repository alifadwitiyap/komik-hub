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
