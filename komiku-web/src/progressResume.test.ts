import { describe, it, expect, vi } from 'vitest'
import { canRestorePage, isLegacyProgress, resolveResumeTarget, resumeLabel, resumeSourceNotice } from './progressResume'
import { chapterEditionLabel } from './chapterOrder'
import { mergeProgress, canonicalProgressKey, findProgress, removeProgress, type ProgressEntry } from './hooks/useProgress'
import { toChapterId, readerHref, marathonHref } from './readerSource'
import { resumeCta } from './seriesDetail'

const SERIES = 'komiku:1284'
const CH = `${SERIES}:00.1` // Chapter 00.1 — BUKAN 0
const IMG = (n: number) => `https://cdn.example/solo/${n}.webp`

function marathonEntry(overrides: Partial<ProgressEntry> = {}): ProgressEntry {
  return {
    seriesId: SERIES,
    seriesTitle: 'Solo Leveling',
    chapterId: CH,
    chapterName: 'Chapter 00.1',
    page: 2, // 0-based → halaman 3/52
    progress: 3 / 52,
    pageId: IMG(3),
    offsetRatio: 0.4,
    source: 'komiku',
    handle: CH,
    mode: 'marathon',
    at: 1_800_000_000_000,
    ...overrides,
  }
}

function marathonPos() {
  return {
    chapterKey: CH,
    seriesKey: SERIES,
    activeKey: CH,
    pageId: IMG(3),
    offsetRatio: 0.4,
    blocks: 3,
    chapterIdx: 2,
    at: 1_800_000_000_000,
  }
}

describe('progressResume — Solo Leveling', () => {
  it('toChapterId menjaga "0" dan "00.1" tetap berbeda', () => {
    expect(toChapterId('0')).toBe('0')
    expect(toChapterId('00.1')).toBe('00.1')
    expect(toChapterId(0)).toBe('0')
    expect(toChapterId(0.1)).toBe('0.1')
    expect(toChapterId('  00.1  ')).toBe('00.1')
    expect(toChapterId(null)).toBe('')
    expect(marathonHref('komiku:1284:00.1')).toBe('/maraton/komiku:1284/00.1')
    expect(readerHref('komiku:1284:0')).toBe('/baca/komiku:1284/0')
  })

  it('tiga entry point (maraton, rak reader, detail Ch 0) → target SAMA', () => {
    const entry = marathonEntry()
    const maraton = resolveResumeTarget(entry, marathonPos(), (k) => k.startsWith(`${SERIES}:`))
    const rak = resolveResumeTarget(entry, null, (k) => k.startsWith(`${SERIES}:`))
    const detail = resolveResumeTarget(entry, marathonPos(), (k) => k === `${SERIES}:0` ? true : k.startsWith(`${SERIES}:`))

    expect(maraton).not.toBeNull()
    expect(rak).not.toBeNull()
    expect(detail).not.toBeNull()
    for (const t of [rak, detail]) {
      expect(t!.chapterId).toBe(maraton!.chapterId)
      expect(t!.mode).toBe(maraton!.mode)
      expect(t!.page).toBe(maraton!.page)
      expect(t!.pageId).toBe(maraton!.pageId)
      expect(t!.offsetRatio).toBe(maraton!.offsetRatio)
      expect(t!.href).toBe(maraton!.href)
    }
    expect(maraton!.chapterId).toBe(CH)
    expect(maraton!.mode).toBe('marathon')
    expect(maraton!.page).toBe(2) // halaman 3
    expect(maraton!.pageId).toBe(IMG(3))
    expect(maraton!.offsetRatio).toBeCloseTo(0.4)
    expect(maraton!.href).toBe('/maraton/komiku:1284/00.1')
    expect(canRestorePage(maraton, { chapterId: CH, source: 'komiku' }, [IMG(3)])).toBe(true)
  })

  it('rak reader biasa halaman 8–9 ikut tersimpan saat mode normal', () => {
    const entry = marathonEntry({ mode: 'normal', page: 8, pageId: IMG(9), progress: 9 / 52 })
    const t = resolveResumeTarget(entry, null, (k) => k.startsWith(`${SERIES}:`))
    expect(t!.mode).toBe('normal')
    expect(t!.page).toBe(8)
    expect(t!.href).toBe('/baca/komiku:1284/00.1')
  })

  it('detail menawarkan Chapter 0 TIDAK mengubah identitas 00.1', () => {
    const entry = marathonEntry()
    const t = resolveResumeTarget(entry, marathonPos(), (k) => k === `${SERIES}:0`)
    expect(t).toBeNull() // penawaran detail Ch 0 harus ditolak validator
  })

  it('data lama (nomor chapter saja) → awal chapter', () => {
    const legacy = marathonEntry({
      page: 27,
      progress: 0,
      pageId: undefined,
      offsetRatio: undefined,
      mode: undefined,
    })
    expect(isLegacyProgress(legacy)).toBe(true)
    const t = resolveResumeTarget(legacy, null)
    expect(t!.page).toBe(0)
    expect(t!.pageId).toBeNull()
    expect(t!.hasExactPage).toBe(false)
  })

  it('pindah sumber → page 0 + sourceChanged (tanpa pemetaan halaman)', () => {
    const entry = marathonEntry()
    const t = resolveResumeTarget(entry, marathonPos(), undefined, { chapterId: CH, source: 'lain' })
    expect(t!.sourceChanged).toBe(true)
    expect(t!.page).toBe(0)
    // Pemetaan tersedia: pageId sama persis di sumber baru → boleh restore.
    expect(canRestorePage(t, { chapterId: CH, source: 'lain' }, [IMG(3)])).toBe(true)
    // Tanpa pemetaan → false, pemanggil buka page 0 + jelaskan sourceChanged.
    expect(canRestorePage(t, { chapterId: CH, source: 'lain' }, [IMG(99)])).toBe(false)
  })

  it('sumber sama & halaman ada → canRestorePage true', () => {
    const t = resolveResumeTarget(marathonEntry(), marathonPos(), undefined, { chapterId: CH, source: 'komiku' })
    expect(t!.sourceChanged).toBe(false)
    expect(canRestorePage(t, { chapterId: CH, source: 'komiku' }, [IMG(1), IMG(3)])).toBe(true)
  })

  it('lintas sumber: kunci persis dipertahankan + label sumber eksplisit', () => {
    const entry = marathonEntry({
      seriesId: 'one-piece',
      chapterId: 'shinigami:1284:1',
      chapterName: 'Chapter 1',
      source: 'shinigami',
      handle: 'shinigami:1284:1',
      mode: 'normal',
      seriesTitle: 'One Piece',
    })
    const t = resolveResumeTarget(entry, null, undefined, {
      chapterId: 'shinigami:1284:3',
      source: 'mangaku',
      handle: 'mangaku:1284',
    })
    expect(t!.chapterId).toBe('shinigami:1284:1') // bukan chapter 3 lokal
    expect(t!.href).toBe('/baca/shinigami:1284/1')
    expect(t!.source).toBe('shinigami')
    expect(t!.sourceChanged).toBe(true)
    expect(t!.page).toBe(0) // tidak membawa anchor halaman lintas sumber
    expect(resumeLabel({ chapterId: t!.chapterId, source: t!.source, chapterName: entry.chapterName }))
      .toBe('Chapter 1 · shinigami')
    expect(resumeSourceNotice(t!)).toBe('dari shinigami')
  })

  it('edisi ganda di picker dibedakan tanpa mengubah kunci/link', () => {
    const shinigami = { key: 'shinigami:1284:1189', number: '1189', source: 'shinigami', title: 'Chapter 1189' }
    const mangaku = { key: 'mangaku:1284:1189.2', number: '1189.2', source: 'mangaku', title: 'Chapter 1189.2' }
    expect(chapterEditionLabel(shinigami)).toBe('1189 · shinigami')
    expect(chapterEditionLabel(mangaku)).toBe('1189.2 · mangaku')
    expect(chapterEditionLabel({ key: 'komiku:1284:811 Fix', number: '811 Fix', title: 'Chapter 811 Fix' }))
      .toBe('811 Fix · komiku')
    // Link tetap memakai kunci asli, bukan label tampilan.
    expect(readerHref(mangaku.key)).toBe('/baca/mangaku:1284/1189.2')
  })
})

describe('mergeProgress — spec §5 at terbaru menang', () => {
  const older = marathonEntry({ page: 2, at: 1_000 })
  const newer = marathonEntry({ page: 8, at: 2_000 })

  it('pull server lebih lama tidak menimpa lokal lebih baru', () => {
    const merged = mergeProgress([newer], [older])
    expect(merged).toHaveLength(1)
    expect(merged[0].page).toBe(8)
    expect(merged[0].at).toBe(2_000)
  })

  it('lokal lebih lama kalah dengan server lebih baru', () => {
    const merged = mergeProgress([older], [newer])
    expect(merged[0].page).toBe(8)
  })

  it('satu entri per series, chapter lama dinormalisasi ke string', () => {
    const legacy = { ...newer, chapterId: 0 as unknown as string, at: 3_000 }
    const merged = mergeProgress([legacy], [newer])
    expect(merged).toHaveLength(1)
    expect(merged[0].chapterId).toBe('0')
  })
})

describe('Komiku progress aliases', () => {
  const unified = marathonEntry({
    seriesId: 'komiku:5039', chapterId: 'komiku:5039:710', handle: 'komiku:5039', at: 1_000,
  })
  const legacy = marathonEntry({ seriesId: 5039, chapterId: '93212', chapterName: 'Chapter 710', handle: null, page: 8, at: 2_000 })
  const other = marathonEntry({ seriesId: 'shinigami:5039', handle: 'shinigami:5039', source: 'shinigami' })

  it('keeps the newer position for either Komiku route without merging another source', () => {
    for (const [older, newer] of [[unified, legacy], [legacy, unified]]) {
      const latest = { ...newer, at: 3_000 }
      expect(mergeProgress([older, other], [latest])).toEqual([other, latest])
    }
  })

  it('keeps an unambiguous titleKey when the newer position came from the legacy route', () => {
    const titled = { ...unified, titleKey: 'naruto' }
    expect(mergeProgress([legacy], [titled])).toEqual([{ ...legacy, titleKey: 'naruto' }])
    expect(mergeProgress([titled, legacy], [{ ...titled, titleKey: 'other-title' }])).toHaveLength(3)
  })

  it('finds the latest position from both detail routes and prefers a matching titleKey', () => {
    const merged = mergeProgress([unified], [legacy])
    expect(findProgress(merged, 'komiku:5039', 'naruto')).toEqual(legacy)
    expect(resumeCta(findProgress(merged, 'komiku:5039', 'naruto'))?.label).toBe('Lanjut Chapter 710')
    expect(findProgress(merged, 5039)).toEqual(legacy)
    expect(findProgress(merged, 'shinigami:5039')).toBeUndefined()
    const titled = { ...other, titleKey: 'naruto' }
    expect(findProgress([...merged, titled], 'komiku:5039', 'naruto')).toBe(titled)
  })

  it('removes either Komiku alias from saved history without removing the other source', () => {
    const key = 'komiku.web.progress.v1'
    let saved = JSON.stringify([legacy, unified, other])
    vi.stubGlobal('localStorage', {
      getItem: (name: string) => name === key ? saved : null,
      setItem: (_name: string, value: string) => { saved = value },
    })
    try {
      removeProgress(unified.handle!)
      expect(JSON.parse(saved)).toEqual([other])
      saved = JSON.stringify([unified, other])
      removeProgress(String(legacy.seriesId))
      expect(JSON.parse(saved)).toEqual([other])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('mergeProgress — dedup titleKey lintas sumber', () => {
  it('entri titleKey sama dari sumber berbeda menyatu: at terbaru menang', () => {
    const komiku = marathonEntry({
      seriesId: 'komiku:1284',
      handle: 'komiku:1284',
      titleKey: 'solo-leveling',
      at: 1_000,
    })
    const shinigami = marathonEntry({
      seriesId: 'shinigami:1284',
      handle: 'shinigami:1284',
      source: 'shinigami',
      chapterId: 'shinigami:1284:1',
      titleKey: 'solo-leveling',
      page: 8,
      at: 2_000,
    })
    for (const [left, right] of [[komiku, shinigami], [shinigami, komiku]] as const) {
      const merged = mergeProgress([left], [right])
      expect(merged).toHaveLength(1)
      expect(merged[0].at).toBe(2_000)
      expect(merged[0].page).toBe(8)
      expect(merged[0].seriesId).toBe('shinigami:1284')
    }
  })

  it('entri lama tanpa titleKey tetap bergabung lewat seriesId (perilaku lama)', () => {
    const legacy = marathonEntry({
      titleKey: undefined,
      seriesId: 42,
      handle: 'komiku:42',
      at: 1_000,
    })
    const newer = marathonEntry({
      titleKey: undefined,
      seriesId: 42,
      handle: 'komiku:42',
      page: 8,
      at: 2_000,
    })
    const merged = mergeProgress([legacy], [newer])
    expect(merged).toHaveLength(1)
    expect(merged[0].page).toBe(8)
    expect(merged[0].at).toBe(2_000)
  })

  it('entri titleKey baru menyatu dengan entri lama tanpa titleKey yang seriesId-nya sama', () => {
    const legacy = marathonEntry({
      titleKey: undefined,
      seriesId: 42,
      handle: 'komiku:42',
      at: 1_000,
    })
    const fresh = marathonEntry({
      titleKey: 'solo-leveling',
      seriesId: 42,
      handle: 'komiku:42',
      page: 8,
      at: 2_000,
    })
    for (const [left, right] of [[legacy, fresh], [fresh, legacy]] as const) {
      const merged = mergeProgress([left], [right])
      expect(merged).toHaveLength(1)
      expect(merged[0].titleKey).toBe('solo-leveling')
      expect(merged[0].at).toBe(2_000)
    }
  })

  it('titleKey berbeda → tetap dua entri meski keduanya punya identitas', () => {
    const a = marathonEntry({ seriesId: 'komiku:1284', handle: 'komiku:1284', titleKey: 'solo-leveling' })
    const b = marathonEntry({
      seriesId: 'shinigami:999',
      handle: 'shinigami:999',
      source: 'shinigami',
      chapterId: 'shinigami:999:1',
      titleKey: 'other-title',
      at: 2_000,
    })
    const merged = mergeProgress([a], [b])
    expect(merged).toHaveLength(2)
  })

  it('canonicalProgressKey: titleKey di-trim menang; kosong fallback seriesId', () => {
    expect(canonicalProgressKey({ titleKey: '  solo-leveling  ', seriesId: 42 })).toBe('solo-leveling')
    expect(canonicalProgressKey({ titleKey: '   ', seriesId: 42 })).toBe('42')
    expect(canonicalProgressKey({ titleKey: null, seriesId: 'shinigami:1284' })).toBe('shinigami:1284')
    expect(canonicalProgressKey({ seriesId: 1308 })).toBe('1308')
    expect(canonicalProgressKey({ seriesId: 1308, source: 'shinigami' })).toBe('shinigami:1308')
  })
})
