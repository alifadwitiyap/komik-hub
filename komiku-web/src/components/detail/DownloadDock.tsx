import type { ReactNode } from 'react'

/**
 * Dock unduhan seragam di daftar chapter kedua halaman detail: wadah kartu
 * seleksi rentang + kartu progres run + banner offline + tombol coba lagi.
 *
 * Kontrak downloadA11y.test.ts mem-pin literal `role="progressbar"`,
 * `aria-valuemin={0}`, `role="status"` dst. di SOURCE pages/Series.tsx dan
 * pages/SeriesUnified.tsx — jadi kartu progres/`dlMsg` tetap ditulis di
 * halaman dan dikirim sebagai `children` dock. Dock menyatukan wadah, banner
 * offline, dan retry yang sebelumnya di-copy dua kali.
 */
export interface DownloadDockProps {
  /** false → dock tidak dirender sama sekali. */
  show: boolean
  offline?: boolean
  /** Tampilkan tombol "Coba lagi chapter gagal". */
  showRetry?: boolean
  onRetry?: () => void
  children?: ReactNode
}

export default function DownloadDock({
  show,
  offline = false,
  showRetry = false,
  onRetry,
  children,
}: DownloadDockProps) {
  if (!show) return null
  return (
    <div data-download-dock className="mb-3 rounded-xl border border-ink-800 bg-ink-900 p-3">
      {offline && (
        <p
          role="alert"
          className="mb-1 flex items-center gap-1 text-[11px] font-medium text-warn"
        >
          <span aria-hidden>⚠</span> Tidak ada koneksi internet — unduhan akan gagal
        </p>
      )}
      {children}
      {showRetry && onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-1.5 inline-flex min-h-11 items-center text-[11px] font-semibold text-brand-amber underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
        >
          Coba lagi chapter gagal
        </button>
      )}
    </div>
  )
}

/**
 * Banner offline berdiri sendiri (dipakai SeriesUnified di luar dock —
 * unduhan bisa macet walau mode pilih sudah tertutup).
 */
export function OfflineDownloadAlert({ className = '' }: { className?: string }) {
  return (
    <div
      role="alert"
      className={`flex items-start gap-1.5 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-[11.5px] text-warn ${className}`}
    >
      <span aria-hidden>⚠</span>
      <span>Tidak ada koneksi internet — unduhan akan gagal</span>
    </div>
  )
}
