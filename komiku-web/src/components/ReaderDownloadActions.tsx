import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { IconXmark } from '../icons'
import { Row } from './ReaderSettingsSheet'
import { saveGeneratedPdf } from '../downloadBatch'

/** Awan dengan panah ke bawah — aksi simpan untuk baca offline. */
function IconDownloadCloud(p: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
      <path d="M7 18a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 11.2a3.5 3.5 0 0 1 .5 6.8" />
      <path d="M12 12v8m0 0-3-3m3 3 3-3" />
    </svg>
  )
}

/** Lembar dokumen bertanda PDF — aksi ekspor berkas. */
function IconFilePdf(p: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M9 15h1.2a1 1 0 0 1 0 2H9v-2Zm0 0v4" />
      <path d="M14 19v-4h2.2a1.4 1.4 0 0 1 0 2.8H14m3.2-2.8 1.8 4" />
    </svg>
  )
}

interface ReaderDownloadActionsProps {
  /** true = kanvas reader gelap (default); false = kertas terang. */
  dark?: boolean
  /** true = aksi PDF sedang berjalan (disable tombol). */
  exportingPdf?: boolean
  /** true = aksi unduh offline sedang berjalan (disable tombol). */
  downloading?: boolean
  /** Ekspor chapter saat ini sebagai PDF (server-side → tab Unduhan). */
  onExportPdf?: () => void
  /** Simpan chapter saat ini ke cache offline (service worker). */
  onOfflineDownload?: () => void
  /** PDF sudah dibuat di server tapi serah-file ke perangkat gagal — tampilkan blok persisten. */
  pdfResult?: { id: string; filename: string } | null
  /** Alasan saat Ekspor PDF tidak tersedia (mis. chapter legacy) supaya tidak hilang diam-diam. */
  pdfUnavailableReason?: string
  /** Bersihkan blok pdfResult (sukses Ambil PDF atau tombol tutup). */
  onPdfResultDismiss?: () => void
}

export default function ReaderDownloadActions({
  dark = true,
  exportingPdf,
  downloading,
  onExportPdf,
  onOfflineDownload,
  pdfResult,
  pdfUnavailableReason,
  onPdfResultDismiss,
}: ReaderDownloadActionsProps) {
  // Kegagalan retry "Ambil PDF" — teks kecil di blok hasil. Direset saat
  // pdfResult berganti (ekspor baru) supaya pesan basi tidak menempel.
  const [retryFailed, setRetryFailed] = useState(false)
  const [retrying, setRetrying] = useState(false)
  useEffect(() => {
    setRetryFailed(false)
    setRetrying(false)
  }, [pdfResult?.id])

  if (!onExportPdf && !onOfflineDownload && !pdfResult && !pdfUnavailableReason) return null

  const busy = Boolean(downloading || exportingPdf)
  const busyLabel = downloading ? 'Menyimpan chapter untuk baca offline' : exportingPdf ? 'Menyiapkan PDF chapter' : ''
  const divider = dark ? 'bg-white/10' : 'bg-ink-300/60'
  const label = dark ? 'text-zinc-400' : 'text-ink-500'
  const card = dark
    ? 'border-white/10 bg-white/5'
    : 'border-ink-800/20 bg-ink-850/5'
  const bodyText = dark ? 'text-zinc-200' : 'text-ink-300'
  const subtleText = dark ? 'text-zinc-400' : 'text-ink-500'
  const hoverBg = dark ? 'active:bg-white/10' : 'active:bg-ink-800/10'

  const handleFetchPdf = async () => {
    if (!pdfResult || retrying) return
    setRetrying(true)
    setRetryFailed(false)
    const ok = await saveGeneratedPdf(pdfResult.id, pdfResult.filename)
    setRetrying(false)
    if (ok) {
      onPdfResultDismiss?.()
    } else {
      setRetryFailed(true)
    }
  }

  return (
    <>
      {/* State sibuk diumumkan via live region — tombol Row hanya mengganti teks,
          tanpa ini screen reader diam saja saat proses berjalan. */}
      {busy && (
        <span role="status" aria-live="polite" className="sr-only">
          {busyLabel}, mohon tunggu
        </span>
      )}
      {/* Section header */}
      <div className="mt-3 flex items-center gap-2 px-4">
        <span className={`h-px flex-1 ${divider}`} />
        <span className={`text-[10.5px] font-semibold uppercase tracking-wide ${label}`}>Unduhan</span>
        <span className={`h-px flex-1 ${divider}`} />
      </div>

      {/* Offline — PRIMARY (aksi utama, tampil pertama + helper). */}
      {onOfflineDownload && (
        <Row
          icon={<IconDownloadCloud className="size-4 text-brand-amber-soft" />}
          label={downloading ? 'Menyimpan…' : 'Unduh Offline'}
          value={downloading ? 'Mohon tunggu' : 'Baca tanpa internet'}
          disabled={downloading}
          onClick={onOfflineDownload}
          dark={dark}
        />
      )}

      {/* PDF — SECONDARY (aksi alternatif, ikon berbeda dari Unduh Offline). */}
      {onExportPdf ? (
        <Row
          icon={<IconFilePdf className="size-4" />}
          label={exportingPdf ? 'Menyiapkan…' : 'Ekspor PDF'}
          value={exportingPdf ? 'Mohon tunggu' : 'File diunduh'}
          disabled={exportingPdf}
          onClick={onExportPdf}
          dark={dark}
        />
      ) : pdfUnavailableReason ? (
        <Row
          icon={<IconFilePdf className="size-4" />}
          label="Ekspor PDF"
          value={pdfUnavailableReason}
          disabled
          dark={dark}
        />
      ) : null}

      {/* Hasil ekspor yang serah-filenya gagal — blok persisten sampai sukses/ditutup */}
      {pdfResult && (
        <div className={`mx-4 mb-2 rounded-xl border px-3 py-2 ${card}`}>
          <div className="flex items-center gap-2">
            <p className={`min-w-0 flex-1 truncate text-[11.5px] ${bodyText}`}>
              PDF siap · {pdfResult.filename}
            </p>
            <button
              type="button"
              onClick={onPdfResultDismiss}
              aria-label="Tutup pemberitahuan PDF"
              className={`grid size-11 shrink-0 place-items-center rounded-lg ${subtleText} ${hoverBg} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber`}
            >
              <IconXmark className="size-4" />
            </button>
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <button
              type="button"
              onClick={handleFetchPdf}
              disabled={retrying}
              className={`min-h-11 rounded-lg border border-brand-amber/40 bg-brand-amber/10 px-3 text-[11.5px] font-semibold text-brand-amber-soft active:scale-[0.97] disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber`}
            >
              {retrying ? 'Mengambil…' : 'Ambil PDF'}
            </button>
            <Link
              to="/rak?tab=unduhan"
              className={`grid min-h-11 place-items-center rounded-lg px-3 text-[11.5px] font-semibold ${bodyText} ${hoverBg} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber`}
            >
              Lihat di Rak
            </Link>
          </div>
          {retryFailed && (
            <p className="mt-1 text-[10.5px] text-red-400">Masih gagal — coba nanti dari Rak</p>
          )}
        </div>
      )}
    </>
  )
}
