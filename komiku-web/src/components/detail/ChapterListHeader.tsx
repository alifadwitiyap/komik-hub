/**
 * Header daftar chapter seragam untuk kedua halaman detail: judul
 * "Chapter (N)", label status (Terbaru · Ch. <max> + <N> entri chapter,
 * role="status"), input filter nomor cepat, tombol "Lompat chapter" (membuka
 * sheet ChapterJumpSearch — sheet-nya di-mount halaman via ChapterJumpSheet),
 * toggle urutan (Terbaru / Ch. 1), dan toggle "Belum dibaca".
 *
 * Toggle urutan + filter belum dibaca kini AKTIF juga di Series.tsx (legacy),
 * bukan hanya SeriesUnified.tsx — reset seleksi rentang unduhan adalah
 * tanggung jawab halaman (handler yang dikirim di sini).
 */
export interface ChapterListHeaderProps {
  /** Total chapter (sebelum filter) — "Chapter (N)". */
  total: number
  /** Jumlah chapter yang sudah dibaca (suffix "· N sudah dibaca"). */
  readTotal?: number
  /** Nomor chapter terbaru untuk label "Terbaru · Ch. X". */
  newestNumber?: string | null
  query: string
  onQueryChange: (value: string) => void
  /** Jumlah hasil pencarian (opsional) — ditampilkan di status cue saat query aktif. */
  matchCount?: number | null
  order: 'terbaru' | 'terlama'
  onToggleOrder: () => void
  /** Filter "belum dibaca" aktif (sudah dipadatkan dengan readTotal > 0). */
  unreadOnly: boolean
  /** Tampilkan toggle "Belum dibaca" (false → disembunyikan). */
  showUnreadOnly: boolean
  onToggleUnread: () => void
  /** Buka sheet ChapterJumpSearch dari halaman. */
  onJump: () => void
}

export default function ChapterListHeader({
  total,
  readTotal = 0,
  newestNumber,
  query,
  onQueryChange,
  matchCount = null,
  order,
  onToggleOrder,
  unreadOnly,
  showUnreadOnly,
  onToggleUnread,
  onJump,
}: ChapterListHeaderProps) {
  return (
    <>
      <div className="mb-1 flex items-baseline justify-between gap-3">
        <h2 className="font-display text-base font-bold text-ink-100">Daftar chapter</h2>
        <span className="shrink-0 text-xs font-semibold tabular-nums text-ink-500">{total} chapter</span>
      </div>

      {total > 0 && (
        <p role="status" className="mb-3 text-xs text-ink-500">
          Terbaru · Ch. {newestNumber ?? '—'}
          {readTotal > 0 ? ` · ${readTotal} sudah dibaca` : ''}
          {query.trim() && matchCount !== null ? ` · ${matchCount} cocok` : ''}
        </p>
      )}

      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <input
          type="search"
          aria-label="Cari nomor chapter"
          placeholder="Cari nomor chapter…"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          inputMode="decimal"
          enterKeyHint="search"
          className="min-h-11 w-full basis-full scroll-mb-28 rounded-xl border border-ink-700 bg-ink-900 px-3 text-base text-ink-100 placeholder:text-ink-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber sm:w-auto sm:basis-auto sm:flex-1 sm:text-[12.5px]"
        />
        {query.trim() && (
          <button
            type="button"
            onClick={() => onQueryChange('')}
            className="min-h-11 shrink-0 px-2 text-[12px] font-semibold text-ink-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
          >
            Hapus
          </button>
        )}
        {total > 0 && (
          <button
            type="button"
            onClick={onJump}
            aria-haspopup="dialog"
            className="min-h-11 shrink-0 rounded-xl border border-ink-700 bg-ink-900 px-3 text-[12px] font-semibold text-ink-200 transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-850"
          >
            ⤓ Lompat chapter
          </button>
        )}
        {total > 0 && (
          <button
            type="button"
            aria-label={
              order === 'terbaru'
                ? 'Urutan terbaru dulu — ubah ke chapter awal dulu'
                : 'Urutan chapter awal dulu — ubah ke terbaru dulu'
            }
            onClick={onToggleOrder}
            className={`min-h-11 shrink-0 ${
              order === 'terlama'
                ? 'rounded-xl border border-brand-amber bg-brand-amber/15 px-3 text-[12px] font-semibold text-brand-amber'
                : 'rounded-xl border border-ink-700 px-3 text-[12px] font-semibold bg-ink-900 text-ink-200 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-850'
            } transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber`}
          >
            {order === 'terbaru' ? 'Terbaru ↓' : 'Ch. 1 ↑'}
          </button>
        )}
        {showUnreadOnly && (
          <button
            type="button"
            aria-pressed={unreadOnly}
            onClick={onToggleUnread}
            className={`min-h-11 shrink-0 ${
              unreadOnly
                ? 'rounded-xl border border-brand-amber bg-brand-amber/15 px-3 text-[12px] font-semibold text-brand-amber'
                : 'rounded-xl border border-ink-700 px-3 text-[12px] font-semibold bg-ink-900 text-ink-200 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-850'
            } transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber`}
          >
            Belum dibaca
          </button>
        )}
      </div>
    </>
  )
}
