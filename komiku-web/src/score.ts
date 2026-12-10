/** Bentuk `score` apa adanya dari API (bisa string, angka, null, atau absen). */
export type RawScore = string | number | null | undefined

/** Upstream bisa mengirim score sebagai angka; UI hanya boleh memakai string. */
export function normalizeScore(score: RawScore): string {
  return score == null ? '' : String(score).trim()
}

/** true hanya untuk skor positif finite: "0"/"-"/kosong/disinfokan disembunyikan. */
export function hasPositiveScore(score: RawScore): boolean {
  const normalized = normalizeScore(score)
  if (!normalized) return false
  const parsed = Number(normalized)
  return Number.isFinite(parsed) && parsed > 0
}

/** Label rating siap tampil, atau null kalau skornya tidak valid. */
export function scoreLabel(score: RawScore): string | null {
  return hasPositiveScore(score) ? normalizeScore(score) : null
}
