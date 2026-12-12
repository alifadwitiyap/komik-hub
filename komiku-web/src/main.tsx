import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import './index.css'
import App from './App'
import { ErrorBoundary } from './ErrorBoundary'
import { cobaReloadChunkSekali } from './chunkRecovery'
import { bootstrapTheme } from './theme'

// Pasang tema SEBELUM render (class `dark` di <html> + token ikut) supaya
// halaman tidak kedip terang dulu saat user sebelumnya memilih gelap.
bootstrapTheme()

// Chunk lazy yang gagal diambil (deploy baru / jaringan putus) TIDAK ditangkap
// Suspense — promise-nya reject saat render dan meng-unmount seluruh pohon.
// Reload sekali adalah pemulihan yang benar: chunk ber-hash lama sudah tidak ada
// di server, jadi hanya build terbaru yang bisa menyelamatkan.
window.addEventListener('vite:preloadError', (e) => {
  // Cegah Vite melempar error sekunder; ErrorBoundary tetap menampilkan fallback.
  // Guard sessionStorage membatasi ini jadi maksimal satu reload per tab session.
  e.preventDefault()
  cobaReloadChunkSekali()
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      {/* Boundary membungkus App, BUKAN di dalamnya: App menjalankan tiga
          initializer di body render (captureFromUrl / startFavoritesSync /
          startReadMarksSync), dan throw di sana membuat App sendiri gagal —
          boundary internal tidak akan pernah melihatnya. Terbukti: boundary di
          dalam App -> caught: false; membungkus App -> caught: true. */}
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </BrowserRouter>
  </StrictMode>,
)

// ── Service worker: daftar SEDINI MUNGKIN (Wave 2) ──────────────────────────
// Dulu pendaftaran menunggu event `load`, sehingga SW baru aktif SETELAH semua
// gambar/font selesai — terlambat untuk Precache & navigationPreload. Sekarang
// register segera saat modul entry dieksekusi; masih aman karena only HTTPS &
// localhost dianggap secure context. Caching tetap best-effort: aplikasi jalan
// walau SW gagal dipasang.
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  if (import.meta.env.DEV) {
    // ponytail: SW tidak bisa jalan di dev — public/sw.js memuat placeholder
    // __SHELL_VERSION__/__PRECACHE_LIST__ yang hanya disubstitusi plugin build
    // (dist/sw.js), jadi install selalu throw. Lebih buruk: SW build lama di
    // origin yang sama bisa tetap mengontrol halaman dev dan menyajikan chunk
    // basi → ErrorBoundary "Gagal memuat" berulang. Lepas registrasi yang ada
    // supaya origin dev bersih; halaman yang sedang dikontrol SW lama pulih
    // lewat tombol Coba lagi di ErrorBoundary (pemulihan keras + reload).
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => Promise.all(regs.map((r) => r.unregister().catch(() => false))))
      .catch(() => {})
  } else {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* SW gagal (mis. browser lama): aplikasi tetap jalan tanpa cache offline */
    })
  }
}

// Hangatkan chunk rute ke-2 (reader/maraton) saat browser idle. URL berasal dari
// manifest `window.__KOMIK_READER_ASSETS__` yang di-inject Vite di index.html
// (placeholder diganti saat build), jadi selalu nama hash yang benar dan tidak
// perlu menebak nama file. SW memfilter sendiri hanya /assets/*.js same-origin.
// requestIdleCallback tidak ada di Safari → fallback setTimeout.
function warmReaderRoutes(): void {
  const manifest = (window as Window & {
    __KOMIK_READER_ASSETS__?: Record<string, string[]>
  }).__KOMIK_READER_ASSETS__
  if (!manifest) return
  const routes = [
    ...(manifest.reader ?? []),
    ...(manifest.marathon ?? []),
  ]
  if (routes.length === 0) return
  const send = () =>
    navigator.serviceWorker.controller?.postMessage({ type: 'WARM_ROUTES', routes })
  // SW belum mengontrol halaman pertama (claim() di activate); kirim ulang
  // setelah controller berubah supaya warm-up tetap jalan di kunjungan pertama.
  send()
  navigator.serviceWorker.addEventListener('controllerchange', send, { once: true })
}

if ('serviceWorker' in navigator) {
  const idle = (window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
  }).requestIdleCallback
  if (typeof idle === 'function') {
    idle(warmReaderRoutes, { timeout: 3000 })
  } else {
    window.setTimeout(warmReaderRoutes, 1200)
  }
}
