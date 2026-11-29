import { describe, expect, it } from 'vitest'
import {
  estimateDateLine,
  formatInterval,
  hasUsableEstimates,
  isCompletedSeries,
} from './ReleaseEstimates'
import estSrc from './ReleaseEstimates.tsx?raw'
import unifiedSrc from '../../pages/SeriesUnified.tsx?raw'
import type { ReleaseEstimates, ReleaseEstimateSource } from '../../types'

const MIN = 60_000
const JAM = 60 * MIN
const HARI = 24 * JAM
const MINGGU = 7 * HARI
const TAHUN = 365 * HARI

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

describe('estimasi rilis: formatInterval (humanize jeda ms)', () => {
  it('konvensi nilai tak sehat: 0 / negatif / NaN / null → null, BUKAN "<1 jam"', () => {
    // Didokumentasikan di JSDoc: jeda 0 menit bukan estimasi — barisnya
    // disembunyikan pemanggil, jangan tampilkan "<1 jam" palsu.
    expect(formatInterval(0)).toBeNull()
    expect(formatInterval(-JAM)).toBeNull()
    expect(formatInterval(Number.NaN)).toBeNull()
    expect(formatInterval(null)).toBeNull()
    expect(formatInterval(undefined)).toBeNull()
  })

  it('batas jam: <60 menit → "<1 jam", tepat 1 jam → "1 jam"', () => {
    expect(formatInterval(59 * MIN)).toBe('<1 jam')
    expect(formatInterval(JAM - 1)).toBe('<1 jam')
    expect(formatInterval(JAM)).toBe('1 jam')
    expect(formatInterval(2 * JAM)).toBe('2 jam')
  })

  it('batas hari: 25 jam → "1 hari" (bulat ke terdekat, minimal 1), 48 jam → "2 hari"', () => {
    expect(formatInterval(25 * JAM)).toBe('1 hari')
    expect(formatInterval(47 * JAM)).toBe('2 hari')
    expect(formatInterval(48 * JAM)).toBe('2 hari')
  })

  it('batas minggu: 8 hari → "1 minggu", 14 hari → "2 minggu"', () => {
    expect(formatInterval(8 * HARI)).toBe('1 minggu')
    expect(formatInterval(14 * HARI)).toBe('2 minggu')
  })

  it('batas bulan & tahun: 40 hari → "1 bulan", 60 hari → "2 bulan", 400 hari → "1 tahun"', () => {
    expect(formatInterval(40 * HARI)).toBe('1 bulan')
    expect(formatInterval(60 * HARI)).toBe('2 bulan')
    expect(formatInterval(400 * HARI)).toBe('1 tahun')
    expect(formatInterval(2 * TAHUN + 30 * HARI)).toBe('2 tahun')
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

describe('estimasi rilis: hasUsableEstimates (putusan render kartu)', () => {
  it('absent/null, tanpa sources, atau sources kosong → false', () => {
    expect(hasUsableEstimates(undefined)).toBe(false)
    expect(hasUsableEstimates(null)).toBe(false)
    expect(hasUsableEstimates({ sources: undefined as unknown as ReleaseEstimateSource[], fastest: null })).toBe(false)
    expect(hasUsableEstimates(est([]))).toBe(false)
  })

  it('sumber dengan chapter bertanggal ATAU estimasi yang bisa dihitung → true', () => {
    expect(hasUsableEstimates(est([src({ last_chapter: { number: '1195', updated_at: NOW } })]))).toBe(true)
    expect(hasUsableEstimates(est([src({ next_chapter_estimate_at: NOW + JAM })]))).toBe(true)
  })

  it('sumber tanpa tanggal & tanpa estimasi → false; fastest sendirian tidak menyelamatkan kartu', () => {
    expect(
      hasUsableEstimates(est([src({ median_interval_ms: JAM })])),
    ).toBe(false)
    expect(
      hasUsableEstimates(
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
    ).toBe(false)
  })
})

describe('estimasi rilis: kontrak komponen & pemasangan (raw text)', () => {
  it('kartu hanya copy Indonesia yang dipin: judul, subtitle, chip Tercepat, fallback baris', () => {
    expect(estSrc).toContain('Perkiraan chapter berikutnya')
    expect(estSrc).toContain('Dihitung dari jeda rilis historis tiap sumber')
    expect(estSrc).toContain('Tercepat')
    expect(estSrc).toContain('aria-label="Sumber paling cepat merilis chapter terbaru"')
    expect(estSrc).toContain('bisa kapan saja')
    expect(estSrc).toContain('tidak ada data tanggal')
    expect(estSrc).toContain('belum bisa dihitung')
    expect(estSrc).toContain('Ch. terakhir')
    expect(estSrc).toContain('Perkiraan berikutnya:')
  })

  it('statis & rapi styling token: tanpa hex mentah, tanpa transition-all, tanpa hover', () => {
    expect(estSrc).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(estSrc).not.toContain('transition: all')
    expect(estSrc).not.toContain('transition-all')
    // Kartu memang statis — kalau nanti butuh hover, wajib dibungkus
    // @media(hover:hover) and (pointer:fine) per aturan styling repo.
    expect(estSrc).not.toContain('hover:')
  })

  it('tanggal estimasi pakai ulang format chapterDate (id-ID), bukan format kedua', () => {
    expect(estSrc).toContain("toLocaleDateString('id-ID')")
  })

  it('SeriesUnified me-mount kartu di bawah DetailHero dan meneruskan field aditif', () => {
    expect(unifiedSrc).toContain("import ReleaseEstimates from '../components/detail/ReleaseEstimates'")
    expect(unifiedSrc).toContain('<ReleaseEstimates estimates={data.release_estimates}')
    // Status series diteruskan: tamat/hiatus/drop → kartu disembunyikan
    // (tidak ada "chapter berikutnya" untuk diprediksi).
    expect(unifiedSrc).toContain('status={m.status}')
    // Urutan mount: kartu setelah hero (prop terakhir sebelum />), sebelum blok sinopsis.
    expect(unifiedSrc).toContain('genres={unifiedGenres ?? null}')
    expect(unifiedSrc.indexOf('genres={unifiedGenres ?? null}')).toBeLessThan(
      unifiedSrc.indexOf('<ReleaseEstimates'),
    )
    expect(unifiedSrc.indexOf('<ReleaseEstimates')).toBeLessThan(unifiedSrc.indexOf('{/* Sinopsis */}'))
    // Pola field opsional server: map dengan ?? null (toleran fase parsial).
    expect(unifiedSrc).toContain('release_estimates: r.release_estimates ?? null')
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
