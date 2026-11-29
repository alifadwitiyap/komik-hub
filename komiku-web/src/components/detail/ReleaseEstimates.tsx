import type { ReleaseEstimates } from '../../types'

/**
 * Satu BARIS "Perkiraan chapter berikutnya: <tanggal>" di halaman detail
 * unified — sederhana & gampang dibaca. Perhitungan statistik lintas sumber
 * tetap dilakukan di belakang layar (field aditif `release_estimates` dari
 * server, dihitung dari jeda rilis historis SEMUA sumber); UI hanya
 * menampilkan tanggal terawal, tanpa merinci per sumber.
 *
 * Kontrak styling repo: tanpa raw hex (via token ink & brand), tanpa animasi
 * maupun properti transition serbaguna, tanpa hover (baris statis), copy
 * Bahasa Indonesia.
 */
export interface ReleaseEstimatesProps {
  /** Field `release_estimates` dari respons series — absent/null → tanpa baris. */
  estimates: ReleaseEstimates | null | undefined
  /** Status series (`manga.status`) — series tamat/hiatus/drop → tanpa baris. */
  status?: string | null
  /** Kelas tambahan (mis. margin dari halaman). */
  className?: string
  /** Sumber yang masih pending (fase-2 guard): pending + low → disembunyikan. */
  pending?: string[] | null
}

/**
 * Tanggal estimasi, format sama dengan `chapterDate` di pages/SeriesUnified.tsx
 * (`toLocaleDateString('id-ID')` — jangan membuat format tanggal kedua). Kalau
 * estimasi SUDAH lewat (≤ `now`) chapter bisa turun kapan saja → teks
 * "bisa kapan saja" menggantikan tanggal. Null / bukan angka → `null`
 * (pemanggil menyembunyikan baris). `now` bisa diinjeksi agar murni & bisa dites.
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
 * Series tamat/hiatus/drop tidak punya "chapter berikutnya" — baris estimasi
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
 * Estimasi chapter berikutnya terdekat di MASA DEPAN lintas sumber (epoch ms).
 * Sumber yang estimasinya sudah lewat/tepat `now` diterjemahkan UI jadi
 * "bisa kapan saja" — abaikan sumber itu bila sumber lain masih bisa
 * diperkirakan, supaya baris menampilkan tanggal terdekat yang valid.
 * Bila SEMUA estimasi sudah lewat, kembalikan yang terdekat ke `now`
 * (maksimum di antara nilai `<= now`) agar baris tetap tampil sebagai
 * "bisa kapan saja". Nilai null/non-finite/<=0 diabaikan; tidak ada estimasi
 * valid sama sekali → `null` (baris disembunyikan). `now` bisa diinjeksi.
 */
export function nextChapterEstimate(
  estimates: ReleaseEstimates | null | undefined,
  now: number = Date.now(),
): number | null {
  const sources = estimates?.sources
  if (!Array.isArray(sources)) return null
  let future: number | null = null
  let latestPast: number | null = null
  for (const s of sources) {
    const t = s?.next_chapter_estimate_at
    if (t == null || !Number.isFinite(t) || t <= 0) continue
    if (t > now) {
      if (future == null || t < future) future = t
    } else if (latestPast == null || t > latestPast) {
      latestPast = t
    }
  }
  return future ?? latestPast
}

const HARI = 24 * 60 * 60 * 1000

/** Hasil tampilan satu baris: teks + penanda perlu tidaknya highlight. */
export interface EstimateDisplay {
  text: string
  highlight: boolean
  tooltip: string
}

const TOOLTIP_CONSENSUS = (intervalMs: number) =>
  `Dihitung dari jeda rilis historis semua sumber · ritme ~${Math.max(1, Math.round(intervalMs / HARI))} hari`

/**
 * Pilih teks estimasi adaptif dari konsensus server. `now` diinjeksi supaya
 * murni; pemanggil wajib menghitung `Date.now()` SATU kali per render.
 * Fallback ke jalur lama bila konsensus absen (server lama / fase parsial).
 */
export function resolveEstimateDisplay(
  estimates: ReleaseEstimates | null | undefined,
  now: number = Date.now(),
  pending?: string[] | null,
): EstimateDisplay | null {
  const c = estimates?.consensus
  if (c == null || !Number.isFinite(c.estimate_at) || !Number.isFinite(c.anchor_at) || !Number.isFinite(c.interval_ms)) {
    const at = nextChapterEstimate(estimates, now)
    const text = estimateDateLine(at, now)
    if (text == null) return null
    return {
      text,
      highlight: text !== 'bisa kapan saja',
      tooltip: 'Dihitung dari jeda rilis historis semua sumber',
    }
  }

  // Guard fase-2: konsensus rendah dari hasil parsial mudah berubah — sembunyikan.
  if ((pending?.length ?? 0) > 0 && c.confidence === 'low') return null

  const interval = Math.max(1, c.interval_ms)
  const sinceAnchor = now - c.anchor_at
  // Silent hiatus: status upstream bisa tetap "Ongoing" walaupun tidak rilis.
  if (sinceAnchor > Math.max(90 * HARI, 4 * interval)) return null
  const unsettled = sinceAnchor > Math.max(45 * HARI, 3 * interval)
  const tooltip = TOOLTIP_CONSENSUS(interval)

  if (c.estimate_at > now && !unsettled) {
    const date = new Date(c.estimate_at).toLocaleDateString('id-ID')
    return {
      text: c.confidence === 'low' ? `sekitar ${date}` : date,
      highlight: true,
      tooltip,
    }
  }

  const lateMs = now - c.estimate_at
  if (unsettled || lateMs > Math.max(30 * HARI, 3 * interval)) {
    return { text: 'jadwal tidak menentu', highlight: false, tooltip }
  }
  if (lateMs <= Math.max(2 * HARI, 0.5 * interval)) {
    return { text: 'bisa kapan saja', highlight: false, tooltip }
  }
  return {
    text: `telat ~${Math.max(1, Math.round(lateMs / HARI))} hari`,
    highlight: false,
    tooltip,
  }
}

export default function ReleaseEstimates({ estimates, status, pending, className = '' }: ReleaseEstimatesProps) {
  if (isCompletedSeries(status)) return null
  const now = Date.now()
  const display = resolveEstimateDisplay(estimates, now, pending)
  if (display == null) return null
  return (
    <p className={`text-[11.5px] text-ink-400 ${className}`} title={display.tooltip}>
      Perkiraan chapter berikutnya:{' '}
      <span className={display.highlight ? 'font-semibold text-brand' : 'text-ink-300'}>
        {display.text}
      </span>
    </p>
  )
}
