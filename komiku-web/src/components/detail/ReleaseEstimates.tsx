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

export default function ReleaseEstimates({ estimates, status, className = '' }: ReleaseEstimatesProps) {
  if (isCompletedSeries(status)) return null
  const at = nextChapterEstimate(estimates)
  const text = estimateDateLine(at)
  if (text == null) return null
  return (
    <p
      className={`text-[11.5px] text-ink-400 ${className}`}
      title="Dihitung dari jeda rilis historis semua sumber"
    >
      Perkiraan chapter berikutnya:{' '}
      <span className={text === 'bisa kapan saja' ? 'text-ink-300' : 'font-semibold text-brand'}>
        {text}
      </span>
    </p>
  )
}
