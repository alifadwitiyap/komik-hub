import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { coverWidth, imgSrc } from '../../imgUrl'
import { genreHref } from '../../pages/Series'
import SourceBadge from '../SourceBadge'

/**
 * Header hero detail yang seragam untuk Series.tsx (legacy komiku) dan
 * SeriesUnified.tsx (multi-sumber): tombol Kembali, salin tautan dengan
 * konfirmasi, sampul + latar blur, judul, badge sumber, metadata, dan
 * genre chips.
 *
 * Komponen ini MEMILIKI state lokal yang hanya memengaruhi tampilan hero:
 * kegagalan muat sampul (judul sebagai fallback) dan status salin tautan
 * (cek ✓ 1.5 dtk, pola Akun.tsx). Halaman tak perlu menyimpannya lagi.
 */
export interface DetailHeroProps {
  title: string
  titleAlt?: string | null
  /** Sampul depan (3:4). Kosong → judul sebagai placeholder. */
  thumbnail?: string | null
  /** Sampul lebar untuk latar blur di belakang hero. */
  cover?: string | null
  /** Badge sumber (mis. komiku / mangaku). Null → tanpa badge. */
  source?: string | null
  /** Catatan kecil di bawah metadata, mis. "Terbaru dari komiku". */
  sourceNote?: string | null
  /**
   * Pemilih sumber progresif. Bila diberikan, menggantikan pill `sourceNote`
   * di posisi yang sama (hero tetap ringkas di mobile). Tanpa ini — mis.
   * halaman Series.tsx legacy — pill lama tampil apa adanya.
   */
  sourcePicker?: ReactNode
  /** Tanggal update (epoch ms) — ditampilkan kalau valid. */
  updatedAt?: number | null
  /** Baris metadata (Penulis/Status/Tipe/Skor); nilai kosong dilewati. */
  meta: { label: string; value?: string | null }[]
  /** Genre chips; kosong/tanpa data → tidak dirender (jangan mengarang). */
  genres?: readonly { id?: string; name: string }[] | null
  onBack: () => void
}

const ERROR_COPY = 'Gagal menyalin — salin manual dari address bar.'

export default function DetailHero({
  title,
  titleAlt,
  thumbnail,
  cover,
  source,
  sourceNote,
  sourcePicker,
  updatedAt,
  meta,
  genres,
  onBack,
}: DetailHeroProps) {
  // Cover gagal dimuat (host mati / 403 / DNS hilang) → tampilkan judul,
  // bukan ikon gambar rusak.
  const [coverFailed, setCoverFailed] = useState(false)
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)

  // Salin URL kanonik halaman series (pola Akun.tsx: clipboard + reset 1500ms)
  async function copySeriesLink() {
    try {
      await navigator.clipboard.writeText(window.location.href)
      setCopied(true)
      setCopyError(null)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopyError(ERROR_COPY)
    }
  }

  const front = thumbnail ?? cover

  return (
    <div className="relative">
      {cover && !coverFailed && (
        <div className="absolute inset-0 h-56 overflow-hidden">
          {/* Latar blur: ≤320px lewat proxy /img cukup di mode hemat (fast
              path AVIF/WebP server); di mode normal 400px sudah di-blur 12px
              + opacity 25%, jadi detail tak terlihat. Dulu URL CDN mentah
              203KB terunduh DUA kali — sekali di sini, sekali untuk sampul. */}
          <img referrerPolicy="no-referrer" src={imgSrc(cover, coverWidth(400))} alt="" loading="eager" decoding="async" width={225} height={300} onError={() => setCoverFailed(true)} className="size-full object-cover opacity-25 blur-md" />
          <div className="absolute inset-0 bg-gradient-to-b from-ink-950/60 to-ink-950" />
        </div>
      )}

      <div className="relative px-4 pb-4 pt-3">
        <div className="flex items-center justify-between">
          {/* py-3.5 memperluas area sentuh ke >=44px; font 13px agar setara halaman unified. */}
          <button
            type="button"
            onClick={onBack}
            className="-my-1 inline-flex min-h-11 items-center py-2.5 text-[13px] font-medium text-ink-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-200"
          >
            ← Kembali
          </button>
          {/* Ikon inline — icons.tsx (ikon APK asli) tak diubah. -mr-3 menarik glyph sejajar tepi konten 16px. */}
          <button
            type="button"
            onClick={copySeriesLink}
            aria-label={copied ? 'Tautan tersalin' : 'Salin tautan series'}
            className="-mr-3 -my-1 flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-xl text-ink-400 transition-transform duration-150 [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-100 active:scale-[0.97] active:duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2"
          >
            {copied ? (
              <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M20 6 9 17l-5-5" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
              </svg>
            )}
          </button>
        </div>
        {copyError && <p className="mt-1 text-right text-[11px] text-brand-red">{copyError}</p>}

        <div className="mt-1.5 flex gap-3.5">
          <div className="w-24 shrink-0 sm:w-32">
            <div className="aspect-[3/4] overflow-hidden rounded-xl border border-ink-700 bg-ink-850 shadow-lg">
              {front && !coverFailed ? (
                // Sampul depan: lebar render maks 128px (w-32) di desktop, jadi
                // 400px sudah 3x DPR — tanpa perlu menarik file CDN mentah
                // (203KB) yang sama dengan latar blur.
                <img referrerPolicy="no-referrer" src={imgSrc(front, coverWidth(400))} alt={title} onError={() => setCoverFailed(true)} className="size-full object-cover" />
              ) : (
                <span className="grid size-full place-items-center p-2 text-center text-[11px] text-ink-500">
                  {title}
                </span>
              )}
            </div>
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-start gap-x-1.5 gap-y-1">
              <h1 className="min-w-0 text-lg font-bold leading-tight text-ink-100 [overflow-wrap:anywhere]">{title}</h1>
              {source && <SourceBadge source={source} className="mt-1 shrink-0" />}
            </div>
            {titleAlt && titleAlt !== title && (
              <p className="mt-0.5 text-[12px] text-ink-400">{titleAlt}</p>
            )}

            <dl className="mt-2 space-y-0.5 text-[12px]">
              {meta.map(({ label, value }) =>
                value ? (
                  <div key={label} className="flex gap-2">
                    <dt className="w-16 shrink-0 text-ink-500">{label}</dt>
                    <dd className="min-w-0 flex-1 truncate text-ink-200">{value}</dd>
                  </div>
                ) : null,
              )}
            </dl>

            {sourcePicker != null ? (
              sourcePicker
            ) : sourceNote ? (
              <p className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-ink-700 bg-ink-900 px-1.5 py-0.5 text-[10.5px] font-medium text-ink-400">
                {sourceNote}
              </p>
            ) : null}

            {updatedAt != null && (
              <p className="mt-1 text-[11px] text-ink-500">
                Update {new Date(updatedAt).toLocaleDateString('id-ID')}
              </p>
            )}
          </div>
        </div>

        {genres && genres.length > 0 && (
          <div className="mt-1 flex gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {genres.map((g, i) => (
              <Link
                key={`${g.id ?? g.name}-${i}`}
                to={genreHref(g.id, g.name)}
                className="inline-flex min-h-11 shrink-0 items-center rounded-full text-[11px] font-semibold text-brand-amber focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
              >
                <span className="rounded-full bg-brand-amber/10 px-3 py-1.5 transition-colors duration-150 active:bg-brand-amber/20 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-amber/20">{g.name}</span>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
