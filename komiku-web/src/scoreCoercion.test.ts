/** Regresi: upstream /api/homepage pernah mengirim score sebagai angka,
 *  sehingga `score?.trim()` melempar TypeError dan Home kena ErrorBoundary. */
import { describe, expect, it } from 'vitest'
import { normalizeScore, hasPositiveScore, scoreLabel } from './score'
import { hasValidScore } from './pages/Series'
import type { Manga, SeriesDetail } from './types'
import homeSrc from './pages/Home.tsx?raw'

describe('score numerik dari upstream tidak boleh crash UI', () => {
  const valid = [
    [8.5, '8.5', true],
    [' 7.8 ', '7.8', true],
    [0, '0', false],
    ['0', '0', false],
    ['', '', false],
    [null, '', false],
    [undefined, '', false],
  ] as const

  it.each(valid)('normalisasi %s → %s (valid=%s)', (input, expected, validScore) => {
    expect(() => normalizeScore(input)).not.toThrow()
    expect(normalizeScore(input)).toBe(expected)
    expect(hasPositiveScore(input)).toBe(validScore)
    expect(scoreLabel(input)).toBe(validScore ? expected : null)
  })

  it('format badge Home aman untuk angka, string spasi, nol, dan null', () => {
    const cardMeta = (manga: Manga): string => {
      const rawScore = normalizeScore(manga.score)
      const scoreNum = rawScore ? Number(rawScore) : NaN
      return Number.isFinite(scoreNum) && scoreNum > 0 ? `★ ${rawScore}` : ''
    }
    const rowMeta = (manga: Manga): string => {
      const rowScoreText = normalizeScore(manga.score)
      const rowScore = Number(rowScoreText)
      return Number.isFinite(rowScore) && rowScore > 0 ? ` · ★ ${rowScoreText}` : ''
    }
    expect(cardMeta({ id: 1, title: 'A', score: 8.5 })).toBe('★ 8.5')
    expect(rowMeta({ id: 1, title: 'A', score: 8.5 })).toBe(' · ★ 8.5')
    expect(cardMeta({ id: 2, title: 'B', score: ' 7.8 ' })).toBe('★ 7.8')
    expect(rowMeta({ id: 2, title: 'B', score: ' 7.8 ' })).toBe(' · ★ 7.8')
    for (const score of [0, '0', '', null, undefined] as const) {
      expect(cardMeta({ id: 3, title: 'C', score })).toBe('')
      expect(rowMeta({ id: 3, title: 'C', score })).toBe('')
    }
  })

  it('Series hasValidScore menerima angka dan string, menolak nol/kosong', () => {
    const series = (score: SeriesDetail['score']) => score
    expect(hasValidScore(series(8.5))).toBe(true)
    expect(hasValidScore(series(' 7.8 '))).toBe(true)
    for (const score of [0, '0', '', '   ', null, undefined] as const) {
      expect(hasValidScore(series(score))).toBe(false)
    }
  })

  it('Home tidak lagi memanggil .trim() langsung pada score', () => {
    expect(homeSrc).not.toContain('manga.score?.trim()')
    expect(homeSrc).toContain('normalizeScore(manga.score)')
  })
})
