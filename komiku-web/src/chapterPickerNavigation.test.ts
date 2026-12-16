/**
 * Regresi: pilih chapter dari sheet tidak boleh dibatalkan history.back()
 * milik overlay, dan pilihan eksplisit tidak boleh ditimpa resume maraton.
 *
 * Vitest env = 'node', jadi ini source-contract test yang mengunci kontrak
 * antar-modul (hook -> page -> sheet) tanpa perlu jsdom.
 */
import { describe, it, expect } from 'vitest'
import hookSrc from './hooks/useReaderOverlayHistory.ts?raw'
import sheetSrc from './components/ChapterPickerSheet.tsx?raw'
import readerSrc from './pages/Reader.tsx?raw'
import marathonSrc from './pages/ReaderMarathon.tsx?raw'

describe('useReaderOverlayHistory — dismiss vs dismissForNavigation', () => {
  it('mengembalikan dua callback; dismiss() masih memanggil history.back()', () => {
    expect(hookSrc).toContain('return { dismiss, dismissForNavigation }')
    const dismiss = hookSrc.slice(hookSrc.indexOf('const dismiss = useCallback'), hookSrc.indexOf('const dismissForNavigation'))
    expect(dismiss).toContain('closeOverlay()')
    expect(dismiss).toContain('if (pushedRef.current)')
    expect(dismiss).toContain('pushedRef.current = false')
    expect(dismiss).toContain('ignoringPopRef.current = true')
    expect(dismiss).toContain('window.history.back()')
  })

  it('dismissForNavigation() menutup & reset pushedRef TANPA history.back()', () => {
    const nav = hookSrc.slice(hookSrc.indexOf('const dismissForNavigation'), hookSrc.indexOf('useEffect(() =>'))
    expect(nav).toContain('closeOverlay()')
    expect(nav).toContain('pushedRef.current = false')
    expect(nav).not.toContain('window.history.back()')
    expect(nav).not.toContain('ignoringPopRef.current = true')
  })
})

describe('ChapterPickerSheet — onClose vs onNavigateToChapter', () => {
  it('klik baris chapter & CTA terbaru hanya memanggil onNavigateToChapter', () => {
    const rowStart = sheetSrc.indexOf('to={hrefFor(c.key)}')
    const row = sheetSrc.slice(rowStart, sheetSrc.indexOf('aria-current={isCurrent', rowStart))
    expect(row).toContain('onClick={() => onNavigateToChapter?.(c.key)}')
    expect(row).not.toContain('onClose()')
    const ctaStart = sheetSrc.indexOf('<Link', sheetSrc.indexOf('Bar aksi di bawah sheet'))
    const cta = sheetSrc.slice(ctaStart, sheetSrc.indexOf('</Link>', ctaStart))
    expect(cta).toContain('onClick={() => onNavigateToChapter?.(latest.key)}')
    expect(cta).not.toContain('onClose()')
  })

  it('Tutup, backdrop & Escape tetap memanggil onClose', () => {
    expect(sheetSrc).toContain('onClick={onClose}')
    expect(sheetSrc).toContain('onClick={onClose}\n            aria-label="Tutup pilih chapter"')
    expect(sheetSrc).toContain('onClick={onClose}')
    expect(sheetSrc).toContain('Tutup')
    // Escape ditangani lewat hook drag yang menerima onClose.
    expect(sheetSrc).toContain('useSheetDrag({ panelRef, onClose, enabled: open })')
  })

  it('hrefFor mempertahankan ?source= lock baik di reader maupun maraton', () => {
    const hrefFor = sheetSrc.slice(sheetSrc.indexOf('const hrefFor ='), sheetSrc.indexOf('\n  return (\n', sheetSrc.indexOf('const hrefFor =')))
    expect(hrefFor).toContain("if (queueMode) url.searchParams.set('queue', '1')")
    expect(hrefFor).toContain("if (currentSource) url.searchParams.set('source', currentSource)")
    // Tidak ada early-return yang membuang source saat !queueMode;
    // satu-satunya early-return hanya untuk "tanpa source & tanpa queue".
    expect(hrefFor).toContain('if (!currentSource && !queueMode) return base')
  })
})

describe('Reader & ReaderMarathon — kabel onClose/onNavigate', () => {
  it('Reader → onClose=dismissOverlay, onNavigate=dismissForNavigation', () => {
    expect(readerSrc).toContain('const handlePickerDismiss = useCallback(() => {\n    dismissOverlay()')
    expect(readerSrc).toContain('const handlePickerLink = useCallback(() => {\n    dismissForNavigation()')
    const picker = readerSrc.slice(readerSrc.indexOf('<ChapterPickerSheet'), readerSrc.indexOf('<Toast'))
    expect(picker).toContain('onClose={handlePickerDismiss}')
    expect(picker).toContain('onNavigateToChapter={handlePickerLink}')
  })

  it('Marathon → onClose=dismissOverlay, onNavigate=mark + dismissForNavigation', () => {
    expect(marathonSrc).toContain('const handlePickerDismiss = useCallback(() => {\n    dismissOverlay()')
    const link = marathonSrc.slice(marathonSrc.indexOf('const handlePickerLink'), marathonSrc.indexOf('const pendingBlockSwapRef'))
    expect(link).toContain('explicitChapterRef.current = key')
    expect(link).toContain('dismissForNavigation()')
    expect(link).not.toContain('dismissOverlay()')
    const picker = marathonSrc.slice(marathonSrc.indexOf('<ChapterPickerSheet'), marathonSrc.indexOf('Memulihkan posisi baca'))
    expect(picker).toContain('onClose={handlePickerDismiss}')
    expect(picker).toContain('onNavigateToChapter={handlePickerLink}')
  })

  it('pilihan eksplisit melewati resume forChapter yang stale', () => {
    const load = marathonSrc.slice(
      marathonSrc.indexOf('const explicitPick = explicitChapterRef.current === chapterId'),
      marathonSrc.indexOf('const load = async () => {'),
    )
    expect(load).toContain('const savedBase = marathon.forChapter(chapterId)')
    expect(load).toMatch(/const saved = explicitPick && savedBase && savedBase\.activeKey !== chapterId \? null : savedBase/)
    expect(load).toContain('const target = saved?.activeKey ?? chapterId')
    expect(marathonSrc).toMatch(/if \(key === chapterId && blocks\[0\]\?\.chapterId !== key\) setAttempt/)
  })

  it('Previous can open the former entry directly while honoring the source lock', () => {
    const previous = marathonSrc.slice(marathonSrc.indexOf('const returnToStart'), marathonSrc.indexOf('const scrollToBlock'))
    expect(previous).toContain('prevId === sessionStartRef.current?.key')
    expect(previous).toMatch(/explicitChapterRef\.current = prevId\s*if \(prevId === chapterId\) setAttempt/)
    expect(previous).toContain('navigate(lockedMarathonHref(prevId, urlLockedSource))')
    expect(marathonSrc).toContain('onPrev={inStreamPrev ? () => scrollToBlock(readBlock - 1) : returnToStart}')
    expect(marathonSrc).toContain('prevHref={prevId ? lockedMarathonHref(prevId, urlLockedSource) : null}')
  })
})
