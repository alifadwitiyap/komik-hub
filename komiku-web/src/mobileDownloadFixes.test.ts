/**
 * Regression suite for 5-worker Hermes mobile download dogfood findings
 * (DL-01 .. DL-15, run_412daa719dcb).
 *
 * Exercises real pure helpers (`isOutsideTapGesture`, `flipRangeAnchor`,
 * `findMatchingRun`) and pins critical DOM/CSS contracts via `?raw`.
 */
import { describe, expect, it } from 'vitest'
import {
  flipRangeAnchor,
  isOutsideTapGesture,
  OUTSIDE_TAP_MAX_MOVE_PX,
} from './components/DownloadRangePicker'
import { findMatchingRun } from './hooks/useDownloadRun'
import type { DlRun } from './downloadStore'
import unifiedSrc from './pages/SeriesUnified.tsx?raw'
import seriesSrc from './pages/Series.tsx?raw'
import pickerSrc from './components/DownloadRangePicker.tsx?raw'
import comicSrc from './components/ComicImage.tsx?raw'
import chromeSrc from './hooks/useChromeOnScroll.ts?raw'
import sheetSrc from './components/ReaderSettingsSheet.tsx?raw'
import readerActionsSrc from './components/ReaderDownloadActions.tsx?raw'
import toastSrc from './components/Toast.tsx?raw'
import rakSrc from './pages/Rak.tsx?raw'

describe('DL-02: tap-vs-scroll outside-dismiss & no focus scroll-yank', () => {
  it('touch-scroll starting outside does NOT dismiss pickMode', () => {
    const down = { x: 180, y: 220, pointerId: 1, outside: true }
    expect(
      isOutsideTapGesture(down, { x: 180, y: 220 - (OUTSIDE_TAP_MAX_MOVE_PX + 15), pointerId: 1, outside: true }),
    ).toBe(false)
  })

  it('short stationary tap outside DOES dismiss pickMode', () => {
    const down = { x: 180, y: 220, pointerId: 1, outside: true }
    expect(isOutsideTapGesture(down, { x: 182, y: 223, pointerId: 1, outside: true })).toBe(true)
  })

  it('tap inside section/dock/toggle or mismatched pointerId never dismisses', () => {
    expect(
      isOutsideTapGesture(
        { x: 100, y: 100, pointerId: 1, outside: false },
        { x: 100, y: 100, pointerId: 1, outside: true },
      ),
    ).toBe(false)
    expect(
      isOutsideTapGesture(
        { x: 100, y: 100, pointerId: 1, outside: true },
        { x: 100, y: 100, pointerId: 2, outside: true },
      ),
    ).toBe(false)
    expect(isOutsideTapGesture(null, { x: 100, y: 100, pointerId: 1, outside: true })).toBe(false)
  })

  it('SeriesUnified and Series both use tap-vs-scroll guard, Escape, and preventScroll focus', () => {
    for (const src of [unifiedSrc, seriesSrc]) {
      expect(src).toContain('isOutsideTapGesture(down, up)')
      expect(src).toContain("document.addEventListener('pointerup'")
      expect(src).toContain("document.addEventListener('pointercancel'")
      expect(src).toContain("e.key === 'Escape'")
      expect(src).toContain('focus({ preventScroll: true })')
      expect(src).toContain('data-range-toggle')
      expect(src).toContain('data-series-list')
    }
    expect(unifiedSrc).not.toContain('downloadTriggerRef.current?.focus()')
    expect(unifiedSrc).toContain('[data-source-picker]')
  })
})

describe('DL-12: order toggle preserves selected chapter range', () => {
  it('flipRangeAnchor maps indices across reversed list', () => {
    expect(flipRangeAnchor({ start: 2, end: 5 }, 10)).toEqual({ start: 7, end: 4 })
    expect(flipRangeAnchor({ start: 0, end: null }, 10)).toEqual({ start: 9, end: null })
    expect(flipRangeAnchor({ start: null, end: null }, 10)).toEqual({ start: null, end: null })
  })

  it('both SeriesUnified and Series flip selection instead of silently wiping', () => {
    expect(unifiedSrc).toContain('range.flip()')
    expect(seriesSrc).toContain('flipRangeAnchor({ start: anchor, end: rangeEnd }, displayChapters.length)')
  })
})

describe('DL-03/04/05/06: mobile floating Unduh, floating progress, multi-handle run, compact dock', () => {
  it('findMatchingRun prioritizes busy run across primary + projected handles', () => {
    const doneRun: DlRun = {
      handle: 'komikindo:a',
      seriesTitle: 'A',
      mode: 'pdf',
      startedAt: 100,
      lastProgressAt: 150,
      saved: 1,
      saveFailed: 0,
      jobs: [{ number: '1', state: 'ok' }],
    }
    const busyRun: DlRun = {
      handle: 'shinigami:a',
      seriesTitle: 'A',
      mode: 'cache',
      startedAt: 90,
      lastProgressAt: 160,
      saved: 0,
      saveFailed: 0,
      jobs: [{ number: '2', state: 'run' }],
    }
    expect(findMatchingRun([doneRun, busyRun], ['komikindo:a', 'shinigami:a'])).toBe(busyRun)
    expect(findMatchingRun([doneRun], ['komikindo:a', 'shinigami:a'])).toBe(doneRun)
    expect(findMatchingRun([doneRun], ['other:b'])).toBeNull()
  })

  it('SeriesUnified & Series expose floating mobile Unduh CTA and floating progress/cancel pill', () => {
    for (const src of [unifiedSrc, seriesSrc]) {
      expect(src).toContain('data-floating-download-cta')
      expect(src).toContain('data-floating-download-progress')
    }
    expect(unifiedSrc).toContain('cancelRun(dlRun.handle)')
    expect(unifiedSrc).toContain('showToast(dlSummaryHeadline(summary))')
  })

  it('RangeSelectBar uses 2-column grid for Offline/PDF so PDF is never orphaned at 360px', () => {
    expect(pickerSrc).toContain('grid w-full grid-cols-2 gap-1.5')
    expect(pickerSrc).toContain('[@media(max-height:540px)]:py-2')
  })
})

describe('DL-01/07/09/10/13/14: Reader tap-layer, y=0 chrome guard, sheet & Rak mobile fixes', () => {
  it('ComicImage <img> stays below z-10 reader-tap-layer with pointer-events-none', () => {
    expect(comicSrc).toContain('comic-image-fade pointer-events-none relative z-[1] select-none')
  })

  it('useChromeOnScroll checks y <= 0 BEFORE threshold early-return', () => {
    const topGuard = chromeSrc.indexOf('if (y <= 0)')
    const thresholdReturn = chromeSrc.indexOf('if (Math.abs(d) < threshold) return')
    expect(topGuard).toBeGreaterThan(0)
    expect(thresholdReturn).toBeGreaterThan(topGuard)
  })

  it('ReaderSettingsSheet removes duplicate Unduhan header and mounts downloads near top', () => {
    expect(sheetSrc).not.toContain('<Section title="Unduhan"')
    expect(sheetSrc.indexOf('{downloadActions}')).toBeLessThan(
      sheetSrc.indexOf('title="Kenyamanan Mata"'),
    )
  })

  it('ReaderDownloadActions supports pdfUnavailableReason so legacy PDF row is not silently hidden', () => {
    expect(readerActionsSrc).toContain('pdfUnavailableReason?: string')
    expect(readerActionsSrc).toContain('value={pdfUnavailableReason}')
  })

  it('Toast renders at z-[60] above z-50 sheets', () => {
    expect(toastSrc).toContain('z-[60]')
  })

  it('Rak download rows give chapter label full width on mobile', () => {
    expect(rakSrc).toContain('min-w-0 basis-full sm:basis-auto sm:flex-1')
  })
})
