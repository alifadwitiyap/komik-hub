/**
 * Mobile detail UX pins — Lane 1 (hermes-detail-ux).
 *
 * Vitest env = 'node' (no jsdom), so component source is checked with `?raw`
 * literal contracts (the established pattern in detailBrowse.test.ts and
 * downloadA11y.test.ts). `hasValidScore` is exercised as a real export.
 */
import { describe, expect, it } from 'vitest'
import { hasValidScore } from './pages/Series'
import pickerSrc from './components/DownloadRangePicker.tsx?raw'
import headerSrc from './components/detail/ChapterListHeader.tsx?raw'
import ctaSrc from './components/detail/DetailCtaBar.tsx?raw'
import seriesSrc from './pages/Series.tsx?raw'
import unifiedSrc from './pages/SeriesUnified.tsx?raw'

describe('ISSUE-001: RangeSelectBar Batal + guestBanner', () => {
  it('menerima props onCancel dan guestBanner', () => {
    expect(pickerSrc).toContain('onCancel?: () => void')
    expect(pickerSrc).toContain('guestBanner?: ReactNode')
    expect(pickerSrc).toContain('onCancel,')
    expect(pickerSrc).toContain('guestBanner,')
  })

  it('tombol Batal terlihat (min-h-11) di header dock dengan aria-label jelas', () => {
    expect(pickerSrc).toContain('aria-label="Batalkan mode pilih unduh"')
    expect(pickerSrc).toMatch(/min-h-11[^>]*>[\s\S]*?Batal/)
    expect(pickerSrc).toContain('onClick={onCancel}')
    expect(pickerSrc).toContain('type="button"')
  })

  it('guestBanner dirender di atas dock dengan border/spacing', () => {
    expect(pickerSrc).toContain('{guestBanner && (')
    expect(pickerSrc).toContain('mb-2.5 border-b border-ink-800/80 pb-2.5')
    expect(pickerSrc).toContain('{guestBanner}</div>')
  })

  it('SeriesUnified meneruskan onCancel + guestBanner dan memberi padding ekstra saat pickMode', () => {
    expect(unifiedSrc).toContain('onCancel={() => { setPickMode(false); range.reset() }}')
    expect(unifiedSrc).toContain('guestBanner=')
    expect(unifiedSrc).toContain('Masuk untuk mengunduh')
    expect(unifiedSrc).toContain('seleksi chapter dipertahankan')
    expect(unifiedSrc).toContain("pickMode ? 'pb-72' : 'pb-6'")
  })

  it('Series meneruskan onCancel + guestBanner dan memberi padding ekstra saat pickMode', () => {
    expect(seriesSrc).toContain('<RangeSelectBar')
    expect(seriesSrc).toContain('onCancel={() => { setPickMode(false); setAnchor(null); setRangeEnd(null); setDlMsg(null) }}')
    expect(seriesSrc).toContain('guestBanner=')
    expect(seriesSrc).toContain('Masuk untuk mengunduh')
    expect(seriesSrc).toContain('Seleksi chapter dipertahankan setelah masuk.')
    expect(seriesSrc).toContain("pickMode ? 'pb-72' : 'pb-6'")
  })
})

describe('ISSUE-002: ChapterListHeader input penuh di mobile, CTA tidak sticky di mobile', () => {
  it('input memakai w-full basis-full di mobile dan sm:flex-1 di desktop', () => {
    expect(headerSrc).toContain('w-full basis-full')
    expect(headerSrc).toContain('sm:w-auto sm:basis-auto sm:flex-1')
    expect(headerSrc).toContain('min-h-11')
    expect(headerSrc).toContain('Cari nomor chapter…')
  })

  it('DetailCtaBar sticky hanya di sm ke atas', () => {
    expect(ctaSrc).toContain('sm:sticky sm:top-[calc(3.5rem+env(safe-area-inset-top))]')
    expect(ctaSrc).not.toContain('className="sticky top-[calc(3.5rem+env(safe-area-inset-top))]')
  })
})

describe('ISSUE-007: Series.tsx menyembunyikan rating 0', () => {
  it('hasValidScore menolak 0, 0.0, -, kosong, dan nilai non-positif', () => {
    for (const bad of ['0', '0.0', '0,0', '-', '', '   ', '-1', '-0.5', 'N/A', null, undefined]) {
      expect(hasValidScore(bad), `expected ${JSON.stringify(bad)} to be invalid`).toBe(false)
    }
  })

  it('hasValidScore menerima skor positif', () => {
    expect(hasValidScore('4.5')).toBe(true)
    expect(hasValidScore('8')).toBe(true)
    expect(hasValidScore('0.1')).toBe(true)
  })

  it('meta Skor memakai hasValidScore, bukan cek truthy lama', () => {
    expect(seriesSrc).toContain("{ label: 'Skor', value: hasValidScore(s.score) ? `★ ${normalizeScore(s.score)}` : null }")
    expect(seriesSrc).not.toContain("s.score && s.score !== '-'")
  })
})
