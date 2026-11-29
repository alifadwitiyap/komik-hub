import { sourceLabel } from '../SourceBadge'
import type { FastestSource, ReleaseEstimateSource, ReleaseEstimates } from '../../types'

/**
 * Kartu "Perkiraan chapter berikutnya" di halaman detail unified — field
 * aditif `release_estimates` dari server (dihitung dari jeda rilis historis
 * tiap sumber). Kartu SELALU statis & toleran: nilai absen/null per-subfield,
 * respons fase parsial, atau data tipis → baris yang bersangkutan saja yang
 * berubah; tanpa data sama sekali kartu tidak dirender sama sekali.
 *
 * Wajib dari kontrak styling repo: tanpa raw hex (semua via token ink & brand),
 * tanpa animasi maupun properti transition serbaguna, hover dibungkus media
 * query (di sini kartu memang tidak punya hover), dan semua copy Bahasa
 * Indonesia.
 */
export interface ReleaseEstimatesProps {
  /** Field `release_estimates` dari respons series — absent/null → tanpa kartu. */
  estimates: ReleaseEstimates | null | undefined
  /** Status series (`manga.status`) — series tamat/hiatus/drop → tanpa kartu. */
  status?: string | null
  /** Kelas tambahan (mis. margin horizontal dari halaman). */
  className?: string
}

const JAM = 60 * 60 * 1000
const HARI = 24 * JAM
const MINGGU = 7 * HARI
const BULAN = 30 * HARI
const TAHUN = 365 * HARI

/**
 * Humanize jeda rilis (ms) ke satuan terbesar yang masuk akal:
 * "<1 jam" / "2 jam" / "3 hari" / "2 minggu" / "3 bulan" / "1 tahun".
 * Bahasa Indonesia tidak menginfleksi jamak, jadi "1 hari" & "3 hari" sama.
 *
 * Konvensi nilai tak sehat: 0 / negatif / bukan angka → `null` (pemanggil
 * menyembunyikan barisnya), BUKAN "<1 jam" — jeda 0 menit bukan estimasi.
 */
export function formatInterval(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return null
  if (ms < JAM) return '<1 jam'
  if (ms < HARI) return `${humanize(ms / JAM)} jam`
  if (ms < MINGGU) return `${humanize(ms / HARI)} hari`
  if (ms < BULAN) return `${humanize(ms / MINGGU)} minggu`
  if (ms < TAHUN) return `${humanize(ms / BULAN)} bulan`
  return `${humanize(ms / TAHUN)} tahun`
}

/** Bulatkan ke satuan terdekat, minimal 1 (mis. 25 jam → "1 hari", bukan "0"). */
function humanize(units: number): number {
  return Math.max(1, Math.round(units))
}

/**
 * Tanggal estimasi untuk satu baris, format sama dengan `chapterDate` di
 * pages/SeriesUnified.tsx (`toLocaleDateString('id-ID')` — jangan membuat
 * format tanggal kedua). Kalau estimasi SUDAH lewat (≤ `now`) chapter bisa
 * turun kapan saja → teks "bisa kapan saja" menggantikan tanggal.
 * Null / bukan angka → `null` (pemanggil menyembunyikan baris).
 * `now` bisa diinjeksi agar murni & bisa dites.
 */
export function estimateDateLine(
  atMs: number | null | undefined,
  now: number = Date.now(),
): string | null {
  if (atMs == null || !Number.isFinite(atMs)) return null
  if (atMs <= now) return 'bisa kapan saja'
  return new Date(atMs).toLocaleDateString('id-ID')
}

/**
 * Series tamat/hiatus/drop tidak punya "chapter berikutnya" — kartu estimasi
 * disembunyikan agar tidak menampilkan perkiraan kosong/menyesatkan. Cocok
 * kata utuh (label lintas sumber: "Completed" shinigami/kiryuu, "Tamat"
 * komikindo/komiku, "On Hiatus", "Dropped") — "Ongoing" aman, "Legend" pun
 * tidak kena karena word boundary.
 */
export function isCompletedSeries(status: string | null | undefined): boolean {
  return /\b(tamat|completed?|ended?|finished?|hiatus|discontinued|dropped?|cancell?ed)\b/i.test(
    status ?? '',
  )
}

/**
 * Kartu layak dirender? Ada minimal SATU sumber yang punya chapter bertanggal
 * ATAU estimasi yang bisa dihitung. `sources` absen/bukan array (respons
 * rusak) → false.
 */
export function hasUsableEstimates(estimates: ReleaseEstimates | null | undefined): boolean {
  const sources = estimates?.sources
  if (!Array.isArray(sources)) return false
  return sources.some(
    (s) => hasDatedChapter(s) || (s?.next_chapter_estimate_at != null && Number.isFinite(s.next_chapter_estimate_at)),
  )
}

/** Chapter terakhir dengan tanggal valid (toleran terhadap subfield rusak). */
function hasDatedChapter(s: ReleaseEstimateSource | null | undefined): boolean {
  const t = s?.last_chapter?.updated_at
  return t != null && Number.isFinite(t)
}

/** Sumber tercatat di `fastest` yang bisa dihitung — tampilkan chip "Tercepat". */
function fastestOf(
  fastest: FastestSource | null | undefined,
): FastestSource | null {
  if (!fastest || typeof fastest.source !== 'string' || !fastest.source) return null
  return fastest
}

/** Tanggal chapter untuk baris (id-ID) — null kalau tanggal tak valid. */
function chapterLineDate(s: ReleaseEstimateSource): string | null {
  const t = s.last_chapter?.updated_at
  if (t == null || !Number.isFinite(t)) return null
  const d = new Date(t)
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('id-ID')
}

export default function ReleaseEstimates({ estimates, status, className = '' }: ReleaseEstimatesProps) {
  const rawSources = estimates?.sources
  // Buang baris rusak (null / tanpa source id) — server fase parsial bisa kirim array kotor.
  const sources = (Array.isArray(rawSources) ? rawSources : []).filter(
    (s): s is ReleaseEstimateSource => s != null && typeof s.source === 'string',
  )
  // Series tamat/hiatus/drop → tanpa "chapter berikutnya" untuk diprediksi.
  if (isCompletedSeries(status) || !hasUsableEstimates(estimates)) return null

  const fastest = fastestOf(estimates?.fastest)

  return (
    <section className={`rounded-xl border border-ink-800 bg-ink-900 p-3 ${className}`}>
      <h2 className="text-[13px] font-semibold text-ink-100">Perkiraan chapter berikutnya</h2>
      <p className="mb-2 mt-0.5 text-[11px] text-ink-500">
        Dihitung dari jeda rilis historis tiap sumber
      </p>
      <ul className="space-y-1.5">
        {sources.map((s) => {
          const label = sourceLabel(s.source) ?? s.source
          const isFastest = fastest?.source === s.source
          const dated = hasDatedChapter(s)
          const interval = formatInterval(s.median_interval_ms)
          const estimate = dated ? estimateDateLine(s.next_chapter_estimate_at) : null
          const lead = isFastest ? formatInterval(fastest?.lead_ms) : null
          return (
            <li key={s.source} className="rounded-lg bg-ink-850/60 px-2.5 py-2">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <span className="text-[12px] font-semibold text-ink-200">{label}</span>
                {isFastest && (
                  <span
                    className="inline-flex items-center rounded-full bg-brand/10 px-1.5 py-0.5 text-[10px] font-semibold text-brand"
                    aria-label="Sumber paling cepat merilis chapter terbaru"
                    title="Sumber paling cepat merilis chapter terbaru"
                  >
                    Tercepat
                  </span>
                )}
                {lead && <span className="text-[11px] text-ink-500">±{lead} lebih cepat</span>}
              </div>
              {dated ? (
                <>
                  <p className="mt-0.5 text-[11.5px] text-ink-400">
                    Ch. terakhir {s.last_chapter?.number ?? '—'}
                    {chapterLineDate(s) && <> · {chapterLineDate(s)}</>}
                    {interval && <> · jeda ±{interval}</>}
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-ink-300">
                    Perkiraan berikutnya:{' '}
                    {estimate ? (
                      <span className="font-semibold text-brand">{estimate}</span>
                    ) : (
                      <span className="text-ink-500">belum bisa dihitung</span>
                    )}
                  </p>
                </>
              ) : (
                <p className="mt-0.5 text-[11.5px] text-ink-500">tidak ada data tanggal</p>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
