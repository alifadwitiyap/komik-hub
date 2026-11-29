/**
 * Deteksi dan pemulihan sekali untuk kegagalan memuat chunk/JS dinamis.
 *
 * Dipisah sebagai helper murni agar aturan guard bisa diuji tanpa React/DOM.
 * Guard sessionStorage sengaja tidak pernah dihapus: membersihkannya saat App
 * mount dulu menyebabkan 265 reload dalam ~20 detik (App tetap mount walaupun
 * route chunk gagal dan ditangkap ErrorBoundary). Satu reload per tab session
 * sudah cukup; kegagalan berikutnya harus ditangani manual oleh user.
 */
import { preloadReloadSudahDicoba, tandaiPreloadReload } from './preloadGuard'

const POLA_CHUNK = [
  "reading 'default'",
  'chunkloaderror',
  'failed to fetch dynamically imported module',
  'importing a module script failed',
  'error loading dynamically imported module',
  'vite:preloaderror',
]

function textFrom(value: unknown, level: number): string {
  if (level > 4 || value == null) return ''
  if (typeof value === 'string') return value
  if (value instanceof Error) {
    return `${value.name} ${value.message} ${textFrom((value as Error & { cause?: unknown }).cause, level + 1)}`
  }
  if (typeof value === 'object') {
    const o = value as { name?: unknown; message?: unknown; type?: unknown }
    return `${String(o.name ?? '')} ${String(o.message ?? '')} ${String(o.type ?? '')}`
  }
  return String(value)
}

/** Apakah error/event ini kemungkinan besar kegagalan chunk JS, bukan error app. */
export function adalahKegagalanChunk(value: unknown): boolean {
  const teks = textFrom(value, 0).toLowerCase()
  return POLA_CHUNK.some((pola) => teks.includes(pola))
}

/**
 * Coba auto-reload sekali per sesi tab. Mengembalikan true bila reload dipicu;
 * false bila guard sudah terpasang (atau storage tidak bisa dipakai).
 */
export function cobaReloadChunkSekali(reload: () => void = () => window.location.reload()): boolean {
  if (preloadReloadSudahDicoba()) return false
  tandaiPreloadReload()
  reload()
  return true
}
