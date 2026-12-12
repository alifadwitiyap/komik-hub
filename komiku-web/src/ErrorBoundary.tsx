import { Component, type ErrorInfo, type ReactNode } from 'react'
import { adalahKegagalanChunk, cobaReloadChunkSekali, pulihkanDariChunkGagal } from './chunkRecovery'

interface Props {
  children: ReactNode
  /** Label konteks untuk pesan, mis. "halaman ini". */
  what?: string
}

interface State {
  error: Error | null
}

/**
 * Menangkap error render — termasuk chunk `React.lazy` yang gagal diambil.
 *
 * Kenapa ini wajib ada: `Suspense` hanya menangani status *pending*, BUKAN
 * *error*. Kalau `import()` chunk reject (deploy baru menghapus hash lama,
 * atau jaringan putus), React 19 melempar ulang error itu saat render dan —
 * tanpa boundary — meng-unmount SELURUH pohon ke root container. Hasilnya
 * `#root` kosong total, tanpa pesan apa pun, dan pohon React-nya mati permanen
 * (history.back() dan popstate tidak memulihkan; hanya full reload).
 *
 * Terukur: dengan chunk `Reader-*.js` diblokir, `#root.innerHTML.length` = 0
 * dan `document.querySelectorAll('a').length` = 0.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Diagnosis tetap lengkap di console; UI tidak pernah menampilkan error mentah.
    console.error('ErrorBoundary:', error, info.componentStack)
    // Chunk lama hilang setelah deploy: auto-reload sekali dari sini juga, bukan
    // hanya dari event vite:preloadError (event tidak selalu muncul untuk lazy import).
    if (adalahKegagalanChunk(error)) {
      cobaReloadChunkSekali()
    }
  }

  private reload = () => {
    // Selalu pemulihan keras, bukan reload biasa: reload polos mengulang
    // persis jalur yang gagal — SW/cache shell basi bisa menyajikan
    // kegagalan yang sama terus-menerus ("Coba lagi" tidak pernah pulih).
    // Cache gambar offline dipertahankan; SW terdaftar ulang otomatis di
    // load berikutnya. Error app asli akan muncul lagi setelah reload —
    // tidak lebih buruk dari sekarang.
    void pulihkanDariChunkGagal()
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children

    const what = this.props.what ?? 'halaman ini'
    const chunkFailure = adalahKegagalanChunk(error)
    return (
      <div className="mx-auto max-w-3xl px-4 py-16 text-center">
        <p className="text-base font-semibold text-ink-200">
          {chunkFailure ? 'Aplikasi sedang diperbarui' : `Gagal memuat ${what}`}
        </p>
        <p className="mt-1 text-sm text-ink-400">
          {chunkFailure
            ? 'Sebagian berkas aplikasi sedang diambil ulang. Coba lagi dalam sebentar.'
            : 'Terjadi kendala saat menampilkan halaman. Coba lagi.'}
        </p>
        <button
          type="button"
          onClick={this.reload}
          className="mt-5 rounded-full bg-brand-amber px-5 py-2.5 text-sm font-bold text-white transition-colors [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-amber-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2"
        >
          Coba lagi
        </button>
      </div>
    )
  }
}
