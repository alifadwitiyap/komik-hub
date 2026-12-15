import { useState } from 'react'
import { Link } from 'react-router-dom'
import { IconArrowLeft, IconArrowRight } from '../icons'

interface ReaderFooterProps {
  /** chapter sebelumnya (null = chapter pertama) */
  prevName?: string | null
  prevHref?: string | null
  /** chapter berikutnya (null = chapter terakhir) */
  nextName?: string | null
  nextHref?: string | null
  /** buka sheet pemilih chapter */
  onPickChapter: () => void
  /** false = sembunyi saat pembaca scroll turun (geser keluar layar) */
  visible?: boolean
  /** jumlah panel di chapter; >1 menampilkan scrubber */
  pageCount?: number
  /** halaman aktif (1-based) */
  activePage?: number
  /** dipanggil saat scrubber dilepas */
  onSeek?: (page: number) => void
  /**
   * Navigasi in-stream (Maraton): kalau diisi, tombol memakai handler ini
   * instead of berpindah route — blok chapter yang bersebelahan sudah dimuat.
   * Menang lebih dulu dari href supaya posisi baca tidak di-reset.
   */
  onPrev?: () => void
  onNext?: () => void
  /** Label tooltip scrubber, mis. (page) => `Ch. 3 · Hal. ${page}`. */
  formatPagePreview?: (page: number) => string
}

/**
 * Ringkas label chapter menjadi "Ch. X" (mis. "Chapter 12", "Bab 3 — Judul").
 * Kalau tidak ada nomor, potong bersih di batas kata — judul panjang tidak
 * boleh mendorong tombol keluar dari grid 3 kolom.
 */
function compactChapterLabel(name?: string | null): string | null {
  if (!name) return null
  const trimmed = name.trim()
  if (!trimmed) return null
  const numbered = trimmed.match(/(?:chapter|chap\.?|ch\.?|bab)\s*([0-9]+(?:\.[0-9]+)?)/i)
  if (numbered) return `Ch. ${numbered[1]}`
  return trimmed.length <= 18 ? trimmed : `${trimmed.slice(0, 17).trimEnd()}…`
}

/**
 * Footer reader — SATU baris navigasi: Sebelumnya, Chapter, Berikutnya.
 *
 * Tombol "Sebelumnya" dan "Berikutnya" SELALU dirender (disabled kalau tak
 * tersedia) supaya posisinya tidak berpindah-pindah antar chapter. Chapter
 * terakhir memperlihatkan label "Terbaru" (muted), bukan "Berikutnya" —
 * riwayat implementasi: `nextHref ? 'Berikutnya' : 'Berikutnya'`.
 */
export default function ReaderFooter({
  prevName,
  prevHref,
  nextName,
  nextHref,
  onPickChapter,
  visible = true,
  pageCount = 0,
  activePage = 1,
  onSeek,
  onPrev,
  onNext,
  formatPagePreview,
}: ReaderFooterProps) {
  const [preview, setPreview] = useState<number | null>(null)
  /**
   * Chrome tersembunyi = footer `inert` + `opacity-0`. Preview scrubber yang
   * masih tersisa dari gestur sebelumnya akan "hidup lagi" begitu footer
   * tampil kembali — label angka lama menempel di posisi yang sudah berubah
   * (activePage maju sendiri saat membaca). Buang saat footer disembunyikan.
   *
   * Dikerjakan saat render (pola "adjust state on prop change" React), bukan
   * di useEffect: setState di efek memicu render berantai yang tidak perlu
   * untuk sesuatu yang murni turunan dari prop.
   */
  const [wasVisible, setWasVisible] = useState(visible)
  if (wasVisible !== visible) {
    setWasVisible(visible)
    if (!visible) setPreview(null)
  }
  const max = Math.max(1, pageCount)
  const shown = Math.min(Math.max(preview ?? activePage, 1), max)
  const percent = max > 1 ? Math.round(((shown - 1) / (max - 1)) * 100) : 100
  /**
   * Posisi thumb pada track: 0..100%. Dua ujung input range menyisihkan
   * setengah lebar thumb (12px), jadi preview dihitung pada rentang tersebut lalu
   * di-clamp ke [0, 100] — pill tidak pernah keluar dari kontainer.
   */
  const thumbPct = max > 1 ? percent : 50
  const commit = () => {
    if (preview === null) return
    onSeek?.(preview)
    setPreview(null)
  }
  const prevLabel = compactChapterLabel(prevName) ?? 'Sebelumnya'
  const nextLabel = compactChapterLabel(nextName) ?? 'Berikutnya'
  return (
    <footer
      data-reader-chrome="footer"
      className={`pointer-events-none fixed inset-x-0 bottom-0 z-30 bg-gradient-to-t from-black/95 via-black/80 to-transparent pb-[env(safe-area-inset-bottom)] reader-chrome-fade reader-hud-bottom [@media(max-height:430px)]:pb-0 ${
        visible ? 'opacity-100' : 'opacity-0'
      }`}
      data-hidden={!visible}
      aria-hidden={!visible}
      inert={!visible}
    >
      {pageCount > 1 && onSeek && (
        <div
          className="reader-scrubber-row pointer-events-auto relative flex items-center gap-3 px-4 pb-1 [@media(max-height:430px)]:pb-0 [padding-left:max(1rem,env(safe-area-inset-left))] [padding-right:max(1rem,env(safe-area-inset-right))]"
          style={{ '--scrubber-pct': `${thumbPct}%` } as React.CSSProperties}
        >
          <input
            type="range"
            min={1}
            max={max}
            step={1}
            value={shown}
            data-reader-scrubber=""
            aria-label="Pilih halaman"
            aria-valuetext={`Hal. ${shown} · ${percent}%`}
            onChange={(e) => setPreview(Number(e.target.value))}
            onPointerUp={commit}
            onPointerCancel={() => setPreview(null)}
            onKeyUp={commit}
            onBlur={commit}
            className="reader-scrubber min-h-11 flex-1 touch-manipulation"
          />
          <span
            data-reader-page-counter=""
            className="shrink-0 rounded-full bg-black/70 px-2 py-0.5 text-left text-[11px] font-semibold tabular-nums text-white"
            style={{ minWidth: `calc(${String(max).length * 2 + 1}ch + 1rem)` }}
          >
            {`${shown}/${max}`}
          </span>
          {preview !== null && (
            <span
              className="reader-scrubber-preview pointer-events-none absolute -top-8 z-10 -translate-x-1/2 whitespace-nowrap rounded-full bg-black/85 px-3 py-1 text-[11px] font-bold text-white shadow"
              style={{ left: `clamp(3.5rem, var(--scrubber-pct), calc(100% - 3.5rem))` }}
            >
              {formatPagePreview ? formatPagePreview(shown) : `Hal. ${shown} · ${percent}%`}
            </span>
          )}
        </div>
      )}
      <nav
        aria-label="Navigasi chapter"
        className="pointer-events-auto grid grid-cols-3 gap-2 px-4 py-2.5 [@media(max-height:430px)]:py-1.5 [padding-left:max(1rem,env(safe-area-inset-left))] [padding-right:max(1rem,env(safe-area-inset-right))]"
      >
        <FooterButton
          to={prevHref}
          disabled={!prevHref && !onPrev}
          onPress={onPrev}
          ariaLabel={prevName ? `Baca Chapter Sebelumnya ${prevName}` : 'Chapter Sebelumnya'}
          className="border border-white/40 bg-black/70 active:bg-black/85"
        >
          <IconArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{prevLabel}</span>
        </FooterButton>
        <button
          type="button"
          onClick={onPickChapter}
          aria-label="Pilih Chapter"
          className="pointer-events-auto flex min-h-11 min-w-0 touch-manipulation select-none [-webkit-touch-callout:none] items-center justify-center gap-2 rounded-xl border border-white/40 bg-black/70 px-2 py-3 text-[13px] font-bold text-white backdrop-blur-sm transition-transform duration-[var(--dur-press)] ease-[var(--ease-out)] active:bg-black/85 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
        >
          <IconChapterList className="size-4 shrink-0" />
          <span className="truncate">Chapter</span>
        </button>
        <FooterButton
          to={nextHref}
          disabled={!nextHref && !onNext}
          onPress={onNext}
          ariaLabel={nextHref || onNext
            ? (nextName ? `Baca Chapter Berikutnya ${nextName}` : 'Baca Chapter Berikutnya')
            : 'Chapter terbaru'}
          className={nextHref || onNext
            ? 'bg-brand-amber active:bg-brand-active'
            : 'border border-white/25 bg-black/50 text-white/70'}
        >
          <span className="truncate">{nextHref || onNext ? nextLabel : 'Terbaru'}</span>
          {nextHref || onNext ? <IconArrowRight className="size-3.5 shrink-0" aria-hidden="true" /> : null}
        </FooterButton>
      </nav>
    </footer>
  )
}

/** Link aktif, tombol aksi in-stream, atau tombol disabled dengan tinggi target sentuh yang sama. */
function FooterButton({
  to,
  disabled,
  onPress,
  ariaLabel,
  className,
  children,
}: {
  to?: string | null
  disabled?: boolean
  onPress?: () => void
  ariaLabel: string
  className: string
  children: React.ReactNode
}) {
  const base = `pointer-events-auto flex min-h-11 min-w-0 touch-manipulation select-none [-webkit-touch-callout:none] items-center justify-center gap-1.5 rounded-xl px-2 py-3 text-[13px] font-bold text-white backdrop-blur-sm transition-transform duration-[var(--dur-press)] ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white ${className}`
  if (onPress && !disabled) {
    return (
      <button type="button" onClick={onPress} aria-label={ariaLabel} className={base}>
        {children}
      </button>
    )
  }
  if (disabled || (!to && !onPress)) {
    return (
      <button
        type="button"
        disabled
        aria-label={ariaLabel}
        className={`${base} cursor-not-allowed opacity-70`}
      >
        {children}
      </button>
    )
  }
  return (
    <Link
      to={to ?? '#'}
      replace
      aria-label={ariaLabel}
      className={base}
      onClick={onPress ? (e) => { e.preventDefault(); onPress() } : undefined}
    >
      {children}
    </Link>
  )
}

/** Ikon daftar chapter — inline supaya icons.tsx (ikon APK asli) tak diubah. */
function IconChapterList({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6h16M4 12h16M4 18h10" />
    </svg>
  )
}
