import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'

/**
 * Bar CTA detail seragam: sticky 2 tombol (Baca/Lanjut + Terbaru/Maraton)
 * diikuti baris aksi sekunder NON-sticky (toggle Unduh, HeartButton, pill
 * "Buka di sumber asal" bila progres datang dari sumber lain).
 *
 * Label & href dihitung di HALAMAN (kontrak detailBrowse.test.ts mem-pin
 * literal fallback `Baca ${oldest.name}` dsb. di source halaman); komponen
 * ini hanya menyusun tata letak yang sama di kedua halaman detail.
 */
export interface DetailCtaBarProps {
  /** href CTA utama (Baca / Lanjut Chapter). Null → sticky bar tidak dirender. */
  primaryHref: string | null
  primaryLabel: string
  /** Sub-label utama, mis. "Hal. 56 · 64%". */
  primarySub?: string | null
  /** Catatan sumber di bawah sub-label, mis. "dari sumber X" (beda sumber). */
  sourceNotice?: string | null
  /** href CTA sekunder (Terbaru · Ch. X / Maraton). Null → slot kosong. */
  secondaryHref?: string | null
  secondaryLabel?: string
  secondaryTitle?: string | null
  /** Baris ekstra di dalam sticky bar (mis. "Lanjut dari Ch. X · halaman N"). */
  resumeLine?: ReactNode
  /** Baris aksi sekunder non-sticky hanya dirender bila ini true. */
  hasSecondary?: boolean
  /** Isi baris sekunder: toggle Unduh, HeartButton, node tambahan halaman. */
  secondaryActions?: ReactNode
  /** Tampilkan pill "Buka di sumber asal" (hanya bila progres beda sumber). */
  showSourcePill?: boolean
  /** URL halaman asal di situs sumber untuk pill di atas. */
  originalUrl?: string | null
}

export default function DetailCtaBar({
  primaryHref,
  primaryLabel,
  primarySub,
  sourceNotice,
  secondaryHref,
  secondaryLabel = 'Maraton',
  secondaryTitle,
  resumeLine,
  hasSecondary = false,
  secondaryActions,
  showSourcePill = false,
  originalUrl,
}: DetailCtaBarProps) {
  return (
    <>
      {primaryHref && primaryLabel && (
        <div className="sm:sticky sm:top-[calc(3.5rem+env(safe-area-inset-top))] z-30 border-y border-ink-800 bg-ink-950/95 px-4 py-2 backdrop-blur">
          <div className="grid grid-cols-2 gap-2.5">
            <Link
              to={primaryHref}
              className="flex min-h-11 flex-1 items-center justify-center rounded-xl bg-brand-amber py-2 text-center text-[13px] font-bold text-white transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-amber-soft"
            >
              <span className="flex flex-col items-center">
                <span>{primaryLabel}</span>
                {primarySub && (
                  <span className="mt-0.5 text-[10.5px] font-medium text-white/85">
                    {primarySub}
                  </span>
                )}
                {sourceNotice && (
                  <span className="mt-0.5 text-[10px] font-medium text-white/80">
                    {sourceNotice}
                  </span>
                )}
              </span>
            </Link>
            {secondaryHref ? (
              <Link
                to={secondaryHref}
                title={secondaryTitle ?? undefined}
                className="flex min-h-11 items-center justify-center rounded-xl border border-brand-amber-dim px-3.5 py-2 text-center text-[13px] font-semibold text-brand-amber transition-colors active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-amber-dim/20"
              >
                {secondaryLabel}
              </Link>
            ) : (
              <span aria-hidden className="min-h-11 rounded-xl border border-ink-800" />
            )}
          </div>
          {resumeLine}
        </div>
      )}

      {hasSecondary && (
        <div className="scroll-mb-[calc(5.5rem+env(safe-area-inset-bottom))] border-b border-ink-800/70 px-4 pb-[calc(4.25rem+env(safe-area-inset-bottom))] pt-2 lg:pb-2">
          <div className="grid grid-cols-2 gap-2">
            {secondaryActions}
            {showSourcePill && originalUrl && (
              <a
                href={originalUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="col-span-2 inline-flex min-h-11 items-center justify-center gap-1 rounded-xl border border-ink-700 px-3.5 py-2 text-center text-[13px] font-medium text-brand-amber transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-850"
              >
                Buka di sumber asal ↗
              </a>
            )}
          </div>
        </div>
      )}
    </>
  )
}
