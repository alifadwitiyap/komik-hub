/**
 * `genre[].id` dari API sudah berupa slug yang dipakai /api/unified/genres
 * (`action`, `fantasy`) dan diterima `?genre=` di Search. Fallback slugify nama
 * hanya kalau id kosong — tetap dari data API, bukan genre rekaan.
 */
export function genreHref(id: string | undefined, name: string): string {
  const fromId = (id ?? '').trim().toLowerCase().split(/[/?#]/).filter(Boolean).pop() ?? ''
  const fromName = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const slug = fromId || fromName
  return slug ? `/cari?genre=${encodeURIComponent(slug)}` : '/cari'
}

/** Kunci chapter dipakai apa adanya (1189.2, 811 Fix), bukan dinormalisasi. */
export function resumeCta(
  resume: { chapterId: string; page: number; progress: number; chapterName?: string | null } | undefined,
  targetPage?: number | null,
): { label: string; sub: string | null } | null {
  if (!resume) return null
  const chapterId = String(resume.chapterId)
  const key = chapterId.split(':').filter(Boolean).pop()
  if (!key) return null
  const chapterName = !chapterId.includes(':') ? resume.chapterName?.trim() : undefined
  const page = Math.max(0, targetPage ?? resume.page ?? 0) + 1
  const pct = Number.isFinite(resume.progress)
    ? Math.round(Math.min(1, Math.max(0, resume.progress)) * 100)
    : 0
  return { label: `Lanjut ${chapterName || `Chapter ${key}`}`, sub: `Hal. ${page} · ${pct}%` }
}
