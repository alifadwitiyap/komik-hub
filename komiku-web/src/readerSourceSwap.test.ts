import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getSourceOverride,
  normalizeSourceOverride,
  setSourceOverride,
} from './readerSource'
import {
  computeScrollRatio,
  estimatePageIndexForRatio,
  scrollYForRatio,
} from './progressResume'
import {
  isSourceMissingChapter,
  resolveSwapHandle,
} from './hooks/useReaderSourceSwap'
import type { SeriesSourceOption } from './types'

function memStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => Array.from(map.keys())[i] ?? null,
    removeItem: (k) => {
      map.delete(k)
    },
    setItem: (k, v) => {
      map.set(k, v)
    },
  }
}

const makeOpt = (overrides: Partial<SeriesSourceOption>): SeriesSourceOption => ({
  source: 'komiku',
  label: 'Komiku',
  handle: 'komiku:100',
  chapters_count: 50,
  last_chapter: '50',
  updated_at: null,
  ...overrides,
})

describe('readerSource override persistence', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memStorage())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('normalizes auto/semua/empty to null', () => {
    expect(normalizeSourceOverride(null)).toBeNull()
    expect(normalizeSourceOverride('')).toBeNull()
    expect(normalizeSourceOverride('auto')).toBeNull()
    expect(normalizeSourceOverride('Semua')).toBeNull()
    expect(normalizeSourceOverride(' kiryuu ')).toBe('kiryuu')
  })

  it('saves and syncs override across handles and titleKey', () => {
    setSourceOverride('kiryuu', ['komiku:100', 'kiryuu:200'], 'one-piece')
    expect(getSourceOverride('komiku:100', 'one-piece')).toBe('kiryuu')
    expect(getSourceOverride('kiryuu:200')).toBe('kiryuu')
    expect(getSourceOverride('komiku:100')).toBe('kiryuu')

    setSourceOverride(null, ['komiku:100', 'kiryuu:200'], 'one-piece')
    expect(getSourceOverride('komiku:100', 'one-piece')).toBeNull()
    expect(getSourceOverride('kiryuu:200')).toBeNull()
  })
})

describe('scroll ratio helpers for source swap', () => {
  it('computes and restores scroll ratio accurately', () => {
    const ratio = computeScrollRatio(1500, 100, 2900, 800)
    // scrollable = 2900 - 800 = 2100; (1500 - 100) / 2100 = 1400 / 2100 = 2/3
    expect(ratio).toBeCloseTo(2 / 3, 5)
    expect(scrollYForRatio(ratio, 200, 3800, 800)).toBeCloseTo(200 + (2 / 3) * 3000, 5)
  })

  it('clamps ratio and handles non-scrollable containers', () => {
    expect(computeScrollRatio(0, 0, 600, 800)).toBe(0)
    expect(computeScrollRatio(9999, 0, 2000, 800)).toBe(1)
    expect(scrollYForRatio(-0.5, 50, 2000, 800)).toBe(50)
    expect(estimatePageIndexForRatio(0.5, 21)).toBe(10)
    expect(estimatePageIndexForRatio(0.5, 1)).toBe(0)
  })
})

describe('source availability and handle resolution', () => {
  const sources: SeriesSourceOption[] = [
    makeOpt({ source: 'komiku', handle: 'komiku:1', last_chapter: '120', chapters_count: 120 }),
    makeOpt({ source: 'kiryuu', handle: 'kiryuu:2', last_chapter: '118', chapters_count: 118 }),
    makeOpt({ source: 'mgkomik', handle: 'mgkomik:3', last_chapter: null, chapters_count: 0 }),
  ]

  it('marks sources behind current chapter or empty as missing', () => {
    expect(isSourceMissingChapter(sources[0], '120')).toBe(false)
    expect(isSourceMissingChapter(sources[1], '120')).toBe(true)
    expect(isSourceMissingChapter(sources[1], '118')).toBe(false)
    expect(isSourceMissingChapter(sources[2], '10')).toBe(true)
    expect(isSourceMissingChapter(sources[0], '120', new Set(['komiku']))).toBe(true)
  })

  it('resolves target handle for manual and automatic selection', () => {
    expect(resolveSwapHandle('kiryuu', sources, '115', 'komiku', 'komiku:1')).toBe('kiryuu:2')
    expect(resolveSwapHandle(null, sources, '120', 'kiryuu', 'kiryuu:2')).toBe('komiku:1')
  })
})

describe('ReaderSettingsSheet Sumber Komik UI contract', () => {
  it('contains Bahasa Indonesia labels and accessible radio roles', () => {
    const src = readFileSync(
      fileURLToPath(new URL('./components/ReaderSettingsSheet.tsx', import.meta.url)),
      'utf8',
    )
    expect(src).toContain('Sumber Komik')
    expect(src).toContain('Otomatis')
    expect(src).toContain('Belum ada Ch.')
    expect(src).toContain('role="radiogroup"')
    expect(src).toContain('role="radio"')
    expect(src).toContain('Memuat daftar sumber…')
  })
})
