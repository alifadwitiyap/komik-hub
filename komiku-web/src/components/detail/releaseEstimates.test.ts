import { describe, expect, it } from 'vitest'
import {
  estimateDateLine,
  isCompletedSeries,
  nextChapterEstimate,
  resolveEstimateDisplay,
} from './ReleaseEstimates'
import estSrc from './ReleaseEstimates.tsx?raw'
import unifiedSrc from '../../pages/SeriesUnified.tsx?raw'
import type {
  ConsensusEstimate,
  ReleaseEstimates,
  ReleaseEstimateSource,
} from '../../types'

const MIN = 60_000
const JAM = 60 * MIN
const HARI = 24 * JAM
const MINGGU = 7 * HARI

/** `now` injeksi untuk semua tes waktu — jam dinding tidak boleh ikut ujian. */
const NOW = 1_785_000_000_000

function src(part: Partial<ReleaseEstimateSource>): ReleaseEstimateSource {
  return {
    source: 'komiku',
    last_chapter: null,
    median_interval_ms: null,
    samples: 0,
    next_chapter_estimate_at: null,
    ...part,
  }
}

function est(sources: ReleaseEstimateSource[], fastest: ReleaseEstimates['fastest'] = null): ReleaseEstimates {
  return { sources, fastest }
}

describe('estimasi rilis: nextChapterEstimate (minimum lintas sumber)', () => {
  it('mengambil tanggal TERAWAL di antara sumber yang bisa diperkirakan', () => {
    const out = nextChapterEstimate(
      est([
        src({ source: 'komiku', next_chapter_estimate_at: NOW + 3 * HARI }),
        src({ source: 'kiryuu', next_chapter_estimate_at: NOW + MINGGU }),
        src({ source: 'shinigami', next_chapter_estimate_at: NOW + HARI }),
      ]),
      NOW,
    )
    expect(out).toBe(NOW + HARI)
  })

  it('nilai tak sehat per sumber diabaikan: null, 0, negatif, NaN', () => {
    const out = nextChapterEstimate(
      est([
        src({ source: 'kiryuu', next_chapter_estimate_at: null }),
        src({ source: 'mangaku', next_chapter_estimate_at: 0 }),
        src({ source: 'komikindo', next_chapter_estimate_at: -JAM }),
        src({ source: 'shinigami', next_chapter_estimate_at: Number.NaN }),
        src({ source: 'komiku', next_chapter_estimate_at: NOW + HARI }),
      ]),
      NOW,
    )
    expect(out).toBe(NOW + HARI)
  })

  it('absent/null, sources kosong, atau tidak ada satupun estimasi → null (baris disembunyikan)', () => {
    expect(nextChapterEstimate(undefined)).toBeNull()
    expect(nextChapterEstimate(null)).toBeNull()
    expect(nextChapterEstimate({ sources: undefined as unknown as ReleaseEstimateSource[], fastest: null })).toBeNull()
    expect(nextChapterEstimate(est([]))).toBeNull()
    expect(nextChapterEstimate(est([src({})]))).toBeNull()
    // fastest sendirian tidak menyelamatkan baris (statistik per sumber saja
    // tanpa estimasi bukan tanggal).
    expect(
      nextChapterEstimate(
        est(
          [src({})],
          {
            source: 'komiku',
            chapter_number: '1195',
            lead_ms: JAM,
            avg_lead_ms: JAM,
            samples: 3,
            next_chapter_estimate_at: NOW + JAM,
          },
        ),
      ),
    ).toBeNull()
  })

  it('sumber lewat diabaikan bila sumber lain punya estimasi masa depan', () => {
    const out = nextChapterEstimate(
      est([
        src({ source: 'komiku', next_chapter_estimate_at: NOW - 2 * HARI }),
        src({ source: 'kiryuu', next_chapter_estimate_at: NOW + 3 * HARI }),
      ]),
      NOW,
    )
    expect(out).toBe(NOW + 3 * HARI)
    expect(estimateDateLine(out, NOW)).toBe(new Date(NOW + 3 * HARI).toLocaleDateString('id-ID'))
  })

  it('semua estimasi lewat → terdekat ke now, tetap "bisa kapan saja"', () => {
    const out = nextChapterEstimate(
      est([
        src({ source: 'komiku', next_chapter_estimate_at: NOW - 3 * HARI }),
        src({ source: 'kiryuu', next_chapter_estimate_at: NOW - HARI }),
        src({ source: 'shinigami', next_chapter_estimate_at: NOW }),
      ]),
      NOW,
    )
    expect(out).toBe(NOW)
    expect(estimateDateLine(out, NOW)).toBe('bisa kapan saja')
  })

  it('campuran nilai invalid + satu estimasi masa depan → tetap masa depan', () => {
    const out = nextChapterEstimate(
      est([
        src({ source: 'a', next_chapter_estimate_at: null }),
        src({ source: 'b', next_chapter_estimate_at: Number.NaN }),
        src({ source: 'c', next_chapter_estimate_at: -HARI }),
        src({ source: 'd', next_chapter_estimate_at: NOW - HARI }),
        src({ source: 'e', next_chapter_estimate_at: NOW + 2 * HARI }),
      ]),
      NOW,
    )
    expect(out).toBe(NOW + 2 * HARI)
  })
})

describe('estimasi rilis: estimateDateLine ("bisa kapan saja" vs tanggal)', () => {
  it('estimasi sudah lewat (termasuk tepat now) → "bisa kapan saja"', () => {
    expect(estimateDateLine(NOW - HARI, NOW)).toBe('bisa kapan saja')
    expect(estimateDateLine(NOW, NOW)).toBe('bisa kapan saja')
  })

  it('estimasi di masa depan → format tanggal id-ID sama dengan chapterDate', () => {
    // chapterDate (SeriesUnified) memakai new Date(t).toLocaleDateString('id-ID')
    // — di sini format yang sama dipakai ulang, jadi PIN NILAI PERSIS-nya.
    // (1_785_542_400_000 = 2026-08-01 UTC; nilai pin diverifikasi di TZ host ini.)
    expect(estimateDateLine(NOW + MINGGU, NOW)).toBe(new Date(NOW + MINGGU).toLocaleDateString('id-ID'))
    expect(estimateDateLine(1_785_542_400_000, NOW)).toBe('1/8/2026')
  })

  it('null / NaN / undefined → null (baris disembunyikan)', () => {
    expect(estimateDateLine(null, NOW)).toBeNull()
    expect(estimateDateLine(undefined, NOW)).toBeNull()
    expect(estimateDateLine(Number.NaN, NOW)).toBeNull()
  })
})

describe('estimasi rilis: isCompletedSeries (gate series tamat/hiatus/drop)', () => {
  it('label tamat lintas sumber → true: "Completed", "Tamat", "Ended", "On Hiatus", "Dropped"', () => {
    expect(isCompletedSeries('Completed')).toBe(true) // shinigami/kiryuu (live: Solo Leveling)
    expect(isCompletedSeries('Tamat')).toBe(true) // komikindo/komiku
    expect(isCompletedSeries('Ended')).toBe(true)
    expect(isCompletedSeries('Finished')).toBe(true)
    expect(isCompletedSeries('On Hiatus')).toBe(true)
    expect(isCompletedSeries('Hiatus')).toBe(true)
    expect(isCompletedSeries('Dropped')).toBe(true)
    expect(isCompletedSeries('Cancelled')).toBe(true)
    expect(isCompletedSeries('Canceled')).toBe(true)
  })

  it('label lanjut & nilai absen/rusak → false: "Ongoing", "Berjalan", "", null, undefined', () => {
    expect(isCompletedSeries('Ongoing')).toBe(false)
    expect(isCompletedSeries('Berjalan')).toBe(false)
    expect(isCompletedSeries('')).toBe(false)
    expect(isCompletedSeries(null)).toBe(false)
    expect(isCompletedSeries(undefined)).toBe(false)
    // Word boundary: kata yang mengandung "end" tapi bukan status tamat.
    expect(isCompletedSeries('Legend')).toBe(false)
  })
})

describe('estimasi rilis: kontrak komponen SATU BARIS (raw text)', () => {
  it('hanya satu baris info: label + tanggal, tooltip statistik di belakang layar', () => {
    expect(estSrc).toContain('Perkiraan chapter berikutnya:')
    // Statistik lintas sumber tetap dihitung server — UI cukup menjelaskan
    // via tooltip, tanpa merinci sumber.
    expect(estSrc).toContain('Dihitung dari jeda rilis historis semua sumber')
    expect(estSrc).toContain("toLocaleDateString('id-ID')")
    expect(estSrc).toContain('bisa kapan saja')
    // Kontrak SATU BARIS: rincian per sumber & chip TIDAK boleh kembali.
    expect(estSrc).not.toContain('Tercepat')
    expect(estSrc).not.toContain('Ch. terakhir')
    expect(estSrc).not.toContain('tidak ada data tanggal')
    expect(estSrc).not.toContain('belum bisa dihitung')
    expect(estSrc).not.toContain('<section')
    expect(estSrc).not.toContain('<ul')
  })

  it('statis & rapi styling token: tanpa hex mentah, tanpa transition-all, tanpa hover', () => {
    expect(estSrc).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(estSrc).not.toContain('transition: all')
    expect(estSrc).not.toContain('transition-all')
    // Baris memang statis — kalau nanti butuh hover, wajib dibungkus
    // @media(hover:hover) and (pointer:fine) per aturan styling repo.
    expect(estSrc).not.toContain('hover:')
  })

  it('SeriesUnified me-mount baris di bawah DetailHero dan meneruskan field aditif', () => {
    expect(unifiedSrc).toContain("import ReleaseEstimates from '../components/detail/ReleaseEstimates'")
    expect(unifiedSrc).toContain('<ReleaseEstimates estimates={data?.release_estimates ?? null}')
    // Status series diteruskan: tamat/hiatus/drop → baris disembunyikan
    // (tidak ada "chapter berikutnya" untuk diprediksi).
    expect(unifiedSrc).toContain('status={m.status}')
    // Urutan mount: baris setelah hero, sebelum blok sinopsis.
    expect(unifiedSrc).toContain('genres={unifiedGenres ?? null}')
    expect(unifiedSrc.indexOf('genres={unifiedGenres ?? null}')).toBeLessThan(
      unifiedSrc.indexOf('<ReleaseEstimates'),
    )
    expect(unifiedSrc.indexOf('<ReleaseEstimates')).toBeLessThan(unifiedSrc.indexOf('{/* Sinopsis'))
    // Pola field opsional server: map dengan ?? null (toleran fase parsial).
    expect(unifiedSrc).toContain('release_estimates: r.release_estimates ?? null')
  })
})


function cons(part: Partial<ConsensusEstimate>): ConsensusEstimate {
  return {
    estimate_at: NOW + 7 * HARI,
    interval_ms: 7 * HARI,
    window_start_at: NOW + 6 * HARI,
    window_end_at: NOW + 8 * HARI,
    confidence: 'high',
    anchor_chapter: '107',
    anchor_at: NOW,
    sources_used: 3,
    ...part,
  }
}

function estC(c: ConsensusEstimate): ReleaseEstimates {
  return { sources: [], fastest: null, consensus: c }
}

describe('estimasi rilis: resolveEstimateDisplay (konsensus adaptif)', () => {
  it('masa depan high/medium → tanggal id-ID disorot, tooltip memuat copy lama', () => {
    for (const confidence of ['high', 'medium'] as const) {
      const out = resolveEstimateDisplay(estC(cons({ confidence })), NOW)
      expect(out).toEqual({
        text: new Date(NOW + 7 * HARI).toLocaleDateString('id-ID'),
        highlight: true,
        tooltip: expect.stringContaining('Dihitung dari jeda rilis historis semua sumber'),
      })
      expect(out?.tooltip).toContain('ritme ~7 hari')
    }
  })

  it('masa depan low → awalan "sekitar"', () => {
    const out = resolveEstimateDisplay(estC(cons({ confidence: 'low' })), NOW)
    expect(out?.text).toBe(`sekitar ${new Date(NOW + 7 * HARI).toLocaleDateString('id-ID')}`)
    expect(out?.highlight).toBe(true)
  })

  it('lewat ringan → "bisa kapan saja"', () => {
    expect(resolveEstimateDisplay(estC(cons({ estimate_at: NOW - HARI })), NOW)?.text).toBe('bisa kapan saja')
  })

  it('lewat sedang → "telat ~N hari"', () => {
    const out = resolveEstimateDisplay(estC(cons({ estimate_at: NOW - 8 * HARI })), NOW)
    expect(out?.text).toBe('telat ~8 hari')
    expect(out?.highlight).toBe(false)
  })

  it('telat panjang → "jadwal tidak menentu"', () => {
    expect(resolveEstimateDisplay(estC(cons({ estimate_at: NOW - 40 * HARI })), NOW)?.text).toBe('jadwal tidak menentu')
  })

  it('silent hiatus (>45 hari sejak jangkar) → "jadwal tidak menentu", >90 hari → null', () => {
    const anchorAt = NOW - 50 * HARI
    expect(
      resolveEstimateDisplay(
        estC(cons({ anchor_at: anchorAt, estimate_at: anchorAt + 7 * HARI })),
        NOW,
      )?.text,
    ).toBe('jadwal tidak menentu')
    const oldAnchor = NOW - 100 * HARI
    expect(
      resolveEstimateDisplay(
        estC(cons({ anchor_at: oldAnchor, estimate_at: NOW - 93 * HARI })),
        NOW,
      ),
    ).toBeNull()
  })

  it('guard fase-2: pending + low → null, pending + high/medium tetap tampil', () => {
    expect(resolveEstimateDisplay(estC(cons({ confidence: 'low' })), NOW, ['mangaku'])).toBeNull()
    expect(resolveEstimateDisplay(estC(cons({ confidence: 'medium' })), NOW, ['mangaku'])?.highlight).toBe(true)
    expect(resolveEstimateDisplay(estC(cons({ confidence: 'low' })), NOW, [])).not.toBeNull()
  })

  it('fallback server lama (consensus null): pakai satu now untuk jalur lama', () => {
    const old = est([src({ source: 'kiryuu', next_chapter_estimate_at: NOW + 3 * HARI })])
    expect(resolveEstimateDisplay(old, NOW)).toEqual({
      text: new Date(NOW + 3 * HARI).toLocaleDateString('id-ID'),
      highlight: true,
      tooltip: 'Dihitung dari jeda rilis historis semua sumber',
    })
    expect(resolveEstimateDisplay(null, NOW)).toBeNull()
  })

  it('kontrak SeriesUnified meneruskan pending={pendingSources}', () => {
    expect(unifiedSrc).toContain('pending={pendingSources}')
    const line = unifiedSrc.split(/\r?\n/).find((l) => l.includes('<ReleaseEstimates'))
    expect(line).toContain('pending={pendingSources}')
    expect(line?.indexOf('pending={pendingSources}')).toBeGreaterThan(line?.indexOf('status={m.status}') ?? -1)
  })

  it('komponen memanggil Date.now() tepat satu kali per render', () => {
    const body = estSrc.slice(estSrc.indexOf('export default function ReleaseEstimates'))
    const calls = (body.match(/Date\.now\(\)/g) ?? []).length
    expect(calls).toBe(1)
  })
})
