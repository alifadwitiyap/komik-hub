/**
 * Suite regresi "Lanjut baca" — kasus Solo Leveling (plan §0–§1).
 *
 * §0 merekam kasus gagal: ditinggal di "Chapter 00.1" halaman 3/52 mode
 * Maraton, Rak membuka reader biasa di halaman 8–9, dan detail dari Favorit
 * menawarkan "Chapter 0". Suite ini mengunci kontrak §1 supaya ketiga pintu
 * (Beranda/Rak/detail) selalu mengarah ke catatan progres yang SAMA:
 *
 *   - identitas chapter = STRING persis ("0" ≠ "00.1", tanpa normalisasi)
 *   - mode baca = mode sesi terakhir yang tersimpan
 *   - halaman + posisi relatif dipulihkan dari catatan yang sama
 *
 * Semua jalur diuji lewat fungsi murni yang dipakai Beranda/Rak/detail:
 * resolveResumeTarget, resumeCta, resumeLabel, chapterNumberFromKey,
 * matchChapterNumber, mergeProgress (berdasarkan titleKey).
 *
 * Run: npx vitest run src/soloLevelingResume.test.ts
 */
import { describe, it, expect } from 'vitest'
import {
  canRestorePage,
  isLegacyProgress,
  resolveResumeTarget,
  resumeLabel,
  resumeSourceNotice,
  sourceOfChapterKey,
} from './progressResume'
import { resumeCta } from './pages/Series'
import { chapterNumberFromKey } from './components/ContinueReading'
import { matchChapterNumber } from './components/ChapterJumpSearch'
import { mergeProgress, type ProgressEntry } from './hooks/useProgress'
import { toChapterId } from './readerSource'

// §0: Solo Leveling, komiku:1284 — ditinggal di "Chapter 00.1" hal. 3/52,
// mode Maraton. page 0-based = 2 → tampil "Hal. 3 dari 52".
const SERIES = 'komiku:1284'
const CH_001 = `${SERIES}:00.1`
const CH_0 = `${SERIES}:0`
const PAGES = 52
const IMG = (n: number) => `https://cdn.example/solo-leveling/${n}.webp`
const IMG_3 = IMG(3)

/** Entri progres sesuai §0: Maraton, Chapter 00.1, hal. 3 (0-based 2). */
function soloEntry(overrides: Partial<ProgressEntry> = {}): ProgressEntry {
  return {
    seriesId: SERIES,
    seriesTitle: 'Solo Leveling',
    chapterId: CH_001,
    chapterName: 'Chapter 00.1',
    page: 2,
    progress: 3 / PAGES,
    pageId: IMG_3,
    offsetRatio: 0.4,
    source: 'komiku',
    handle: SERIES,
    mode: 'marathon',
    titleKey: 'solo-leveling',
    at: 1_800_000_000_000,
    ...overrides,
  }
}

/** Sesi maraton tersimpan untuk series itu (dibaca oleh Beranda & detail). */
function soloMarathonPos() {
  return {
    chapterKey: CH_001,
    seriesKey: SERIES,
    activeKey: CH_001,
    pageId: IMG_3,
    offsetRatio: 0.4,
    blocks: 2,
    chapterIdx: 1,
    at: 1_800_000_000_000,
  }
}

describe('§1 identitas chapter string — "0" dan "00.1" tetap dua chapter', () => {
  it('toChapterId tidak pernah menormalkan "00.1" → "0" (atau "0.1"/"1")', () => {
    expect(toChapterId('00.1')).toBe('00.1')
    expect(toChapterId('0')).toBe('0')
    expect(toChapterId(' 00.1 ')).toBe('00.1') // hanya trim, tanpa Number()
    expect(toChapterId(CH_001)).toBe(CH_001)
    expect(toChapterId('00.1')).not.toBe(toChapterId('0'))
    expect(toChapterId('00.1')).not.toBe('0.1')
    expect(toChapterId('00.1')).not.toBe('1')
  })

  it('kunci chapter antar sumber mempertahankan nomor mentah', () => {
    expect(sourceOfChapterKey(CH_001)).toBe('komiku')
    expect(CH_001.split(':').pop()).toBe('00.1')
    expect(CH_0.split(':').pop()).toBe('0')
  })
})

describe('§1 satu catatan progres — 3 pintu menghasilkan target KANONIK sama', () => {
  const isValid = (k: string) => k.startsWith(`${SERIES}:`)

  it('Beranda (dengan sesi maraton) = Rak (tanpa sesi) = detail (validator) — chapter, mode, halaman SAMA', () => {
    const entry = soloEntry()
    const beranda = resolveResumeTarget(entry, soloMarathonPos(), isValid)
    const rak = resolveResumeTarget(entry, null, isValid)
    const detail = resolveResumeTarget(entry, soloMarathonPos(), isValid, {
      chapterId: CH_001,
      source: 'komiku',
    })

    expect(beranda).not.toBeNull()
    expect(rak).not.toBeNull()
    expect(detail).not.toBeNull()
    for (const t of [rak!, detail!]) {
      expect(t!.chapterId).toBe(beranda!.chapterId)
      expect(t!.mode).toBe(beranda!.mode)
      expect(t!.page).toBe(beranda!.page)
      expect(t!.pageId).toBe(beranda!.pageId)
      expect(t!.offsetRatio).toBe(beranda!.offsetRatio)
      expect(t!.href).toBe(beranda!.href)
    }
    // Halaman 3/52, mode Maraton, chapter 00.1 — persis seperti ditinggalkan.
    expect(beranda!.chapterId).toBe(CH_001)
    expect(beranda!.mode).toBe('marathon')
    expect(beranda!.page).toBe(2) // 0-based → "Hal. 3 dari 52"
    expect(beranda!.href).toBe(`/maraton/komiku:1284/00.1`)
    expect(beranda!.hasExactPage).toBe(true)
  })

  it('REGRESI §0 Rak: mode tersimpan menang walau sesi maraton tak tersedia — tidak jatuh ke reader biasa', () => {
    const target = resolveResumeTarget(soloEntry(), null, (k) => k.startsWith(`${SERIES}:`))
    expect(target?.mode).toBe('marathon')
    expect(target?.href).toBe(`/maraton/komiku:1284/00.1`)
    expect(target?.page).toBe(2)
  })

  it('REGRESI §0 detail: entri "0" dan "00.1" berbeda tetap berbeda — label dan href tidak tertukar', () => {
    const entry001 = resolveResumeTarget(soloEntry(), null)
    const entry0 = resolveResumeTarget(
      soloEntry({ chapterId: CH_0, chapterName: 'Chapter 0' }),
      null,
    )
    expect(entry001?.chapterId).toBe(CH_001)
    expect(entry0?.chapterId).toBe(CH_0)
    expect(entry001?.href).toBe(`/maraton/komiku:1284/00.1`)
    expect(entry0?.href).toBe(`/maraton/komiku:1284/0`)
    expect(entry001?.href).not.toBe(entry0?.href)
  })
})

describe('§1 label CTA Beranda/Rak/detail — nomor apa adanya, halaman 3/52', () => {
  it('resumeCta: "Lanjut Chapter 00.1" · "Hal. 3 · 6%"', () => {
    const cta = resumeCta({ chapterId: CH_001, page: 2, progress: 3 / PAGES })
    expect(cta).toEqual({ label: 'Lanjut Chapter 00.1', sub: 'Hal. 3 · 6%' })
    // targetPage dari target kanonik menghasilkan halaman yang sama
    const t = resolveResumeTarget(soloEntry(), null)
    expect(resumeCta({ chapterId: t!.chapterId, page: t!.page, progress: 3 / PAGES }, t!.page))
      .toEqual({ label: 'Lanjut Chapter 00.1', sub: 'Hal. 3 · 6%' })
  })

  it('resumeLabel: chapterName tersimpan dipakai apa adanya — "Chapter 00.1"', () => {
    const t = resolveResumeTarget(soloEntry(), null)
    expect(resumeLabel({ chapterId: t!.chapterId, source: t!.source, chapterName: 'Chapter 00.1' }))
      .toBe('Chapter 00.1 · komiku')
    // tanpa chapterName pun fallback tetap dari kunci, bukan hasil parse Number()
    expect(resumeLabel({ chapterId: CH_001, source: null })).toBe('Chapter 00.1')
    expect(resumeLabel({ chapterId: CH_0, source: null })).toBe('Chapter 0')
  })

  it('chapterNumberFromKey: nomor mentah dari kunci — "00.1" bukan "0"/"0.1"', () => {
    expect(chapterNumberFromKey(CH_001)).toBe('00.1')
    expect(chapterNumberFromKey(CH_0)).toBe('0')
    expect(chapterNumberFromKey('Chapter 00.1')).toBe('00.1')
    expect(chapterNumberFromKey('Ch. 00.1')).toBe('00.1')
    expect(chapterNumberFromKey(`${CH_001}`)).not.toBe('0')
    expect(chapterNumberFromKey(null)).toBe('')
  })
})

describe('§1 pencarian nomor chapter — cocok string mentah, tanpa normalisasi', () => {
  it('matchChapterNumber: query "00.1" cocok PERSIS nomor "00.1", bukan "0"/"0.1"/"1"', () => {
    // Query '00.1' hanya menemukan nomor yang memang mengandung '00.1' —
    // nomor tersimpan TIDAK pernah dinormalkan jadi 0/0.1/1.
    expect(matchChapterNumber('00.1', '00.1')).toBe(true)
    expect(matchChapterNumber('0', '00.1')).toBe(false)
    expect(matchChapterNumber('0.1', '00.1')).toBe(false)
    expect(matchChapterNumber('1', '00.1')).toBe(false)
    // Arah sebaliknya (includes): query pendek '0' memang mencocokkan
    // '00.1' sebagai substring — kontrak includes yang terdokumentasi.
    expect(matchChapterNumber('00.1', '0')).toBe(true)
    // case-insensitive + trim pada kedua sisi
    expect(matchChapterNumber(' 00.1 ', '00.1')).toBe(true)
    expect(matchChapterNumber('811 Fix', 'fix')).toBe(true)
    expect(matchChapterNumber('00.1', '')).toBe(true)
  })
})

describe('§1 mergeProgress per titleKey — satu catatan lintas sumber, LWW', () => {
  it('entri komiku (00.1 Maraton hal. 3) + komikindo (0, lebih lama) menyatu: terbaru menang', () => {
    const newer = soloEntry({ at: 2_000, mode: 'marathon', page: 2 })
    const older = soloEntry({
      seriesId: 'komikindo:77',
      handle: 'komikindo:77',
      chapterId: `${'komikindo:77'}:0`,
      chapterName: 'Chapter 0',
      mode: 'normal',
      page: 8,
      pageId: undefined,
      offsetRatio: undefined,
      source: 'komikindo',
      at: 1_000,
    })
    const merged = mergeProgress([newer], [older])
    expect(merged).toHaveLength(1)
    expect(merged[0].chapterId).toBe(CH_001) // entri terbaru: 00.1, TIDAK dinormalkan
    expect(merged[0].mode).toBe('marathon')
    expect(merged[0].page).toBe(2)
    expect(merged[0].source).toBe('komiku')
  })

  it('urutan input dibalik pun hasilnya sama (LWW berdasarkan `at`, bukan posisi array)', () => {
    const newer = soloEntry({ at: 2_000 })
    const older = soloEntry({ seriesId: 'komikindo:77', handle: 'komikindo:77', chapterId: 'komikindo:77:0', source: 'komikindo', at: 1_000, page: 8, pageId: undefined, offsetRatio: undefined })
    for (const order of [[older, newer], [newer, older]]) {
      const merged = mergeProgress(order, [])
      expect(merged).toHaveLength(1)
      expect(merged[0].chapterId).toBe(CH_001)
      expect(merged[0].page).toBe(2)
      expect(merged[0].mode).toBe('marathon')
    }
  })

  it('chapterId entri pemenang tetap string persis — merge tidak memangkas nol depan', () => {
    const a = soloEntry({ chapterId: `${SERIES}:0`, chapterName: 'Chapter 0', at: 3_000 })
    const b = soloEntry({ chapterId: `${SERIES}:00`, chapterName: 'Chapter 00', at: 4_000 })
    const merged = mergeProgress([a], [b])
    expect(merged).toHaveLength(1)
    expect(merged[0].chapterId).toBe(`${SERIES}:00`)
    expect(merged[0].chapterName).toBe('Chapter 00')
    expect(merged[0].chapterId).not.toBe(`${SERIES}:0`)
  })

  it('titleKey berbeda → tetap dua catatan terpisah', () => {
    const a = soloEntry({ titleKey: 'solo-leveling' })
    const b = soloEntry({ titleKey: 'solo-leveling-other', seriesId: 'komikindo:77', handle: 'komikindo:77' })
    expect(mergeProgress([a], [b])).toHaveLength(2)
  })
})

describe('§1 data lama & pergantian sumber — tetap ke chapter STRING yang sama', () => {
  it('data lama bernomor saja: mulai awal chapter ITU — "00.1" jangan jadi "0", halaman 0', () => {
    const legacy = soloEntry({
      page: 0,
      pageId: undefined,
      offsetRatio: undefined,
      progress: 0,
      mode: undefined,
    })
    expect(isLegacyProgress(legacy)).toBe(true)
    const t = resolveResumeTarget(legacy, null)
    expect(t?.chapterId).toBe(CH_001)
    expect(t?.page).toBe(0)
    expect(t?.pageId).toBeNull()
    expect(t?.hasExactPage).toBe(false)
    expect(t?.mode).toBe('normal')
    expect(t?.href).toBe(`/baca/komiku:1284/00.1`)
    // data lama di Chapter 0 pun tetap Chapter 0, bukan 00.1
    const legacy0 = resolveResumeTarget(soloEntry({ chapterId: CH_0, chapterName: 'Chapter 0', pageId: undefined, offsetRatio: undefined, progress: 0, mode: undefined }), null)
    expect(legacy0?.chapterId).toBe(CH_0)
    expect(legacy0?.href).toBe(`/baca/komiku:1284/0`)
  })

  it('pindah sumber: halaman direset ke 0, chapter string & penjelasan dipertahankan', () => {
    const t = resolveResumeTarget(soloEntry(), null, (k) => k.startsWith(`${SERIES}:`), {
      chapterId: CH_001,
      source: 'komikindo',
    })
    expect(t?.sourceChanged).toBe(true)
    expect(t?.chapterId).toBe(CH_001)
    expect(t?.page).toBe(0)
    expect(t?.offsetRatio).toBe(0)
    expect(t?.pageId).toBe(IMG_3) // dipertahankan untuk pemetaan halaman setara
    expect(resumeSourceNotice({ source: t?.source ?? null, sourceChanged: true })).toBe('dari komiku')
  })

  it('§1 halaman setara dapat dipetakan → posisi persis dipulihkan; tidak → buka awal chapter', () => {
    const t = resolveResumeTarget(soloEntry(), null)
    // Pemetaan berhasil: pageId persis ada di daftar gambar sumber baru.
    const mapped = [IMG(1), IMG(2), IMG_3, IMG(4)]
    expect(canRestorePage(t, { chapterId: CH_001, source: 'komikindo' }, mapped)).toBe(true)
    // Pemetaan gagal: pageId tidak ada → pemanggil membuka page 0 + penjelasan.
    const unmapped = [IMG(1), IMG(2)]
    expect(canRestorePage(t, { chapterId: CH_001, source: 'komikindo' }, unmapped)).toBe(false)
    // chapter berbeda → tidak pernah memulihkan posisi.
    expect(canRestorePage(t, { chapterId: CH_0, source: 'komiku' }, mapped)).toBe(false)
  })
})
