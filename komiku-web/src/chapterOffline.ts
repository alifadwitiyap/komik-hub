/**
 * chapterOffline — "Unduh offline" di reader: simpan byte chapter ke Cache
 * Storage via service worker.
 *
 * Service worker (`sw.js`) sudah cache-first untuk `/img/p.webp?u=…&w=…`
 * (same-origin, proxy server). Jadi cukup me-request SATU URL proxy optimal
 * per halaman, dan SW otomatis menyimpannya. Baca ulang saat internet/server
 * mati tinggal dilayani dari cache tanpa menyentuh jaringan.
 *
 * Satu lebar per halaman (= 1 request, bukan 4) sengaja dipilih: unduh 4
 * lebar responsive memakan 4x kuota & 4x CPU encode server, dan di koneksi
 * jelek antrean encode itulah yang membuat `/img` mulai membalas 504. Mode
 * hemat/slow memakai tier `lite` (480w, byte paling kecil); mode normal
 * memakai 640w di HP (≤520px) atau 900w di layar lebih besar.
 */

import { imgSrc, isProxyable, slowLink } from './imgUrl'
import { getReaderSettings } from './readerSettings'

export interface OfflineDownloadResult {
  /** jumlah halaman yang berhasil di-cache (1 URL optimal per halaman). */
  ok: number
  /** jumlah halaman yang gagal (URL optimal gagal / byte bukan gambar). */
  fail: number
}

/**
 * Hemat/slow? Dipakai untuk memilih 1 URL unduhan paling ringan.
 *
 * Helper lokal yang sengaja mudah ditukar dengan `networkMode.ts` / helper
 * `imgUrl.ts` pada langkah integrasi berikutnya: sumber kebenarannya adalah
 * `getReaderSettings()` (`networkQuality`, `prefetchMode`) + `slowLink()`.
 */
function isHematDownload(): boolean {
  let hemat = false
  try {
    const s = getReaderSettings() as { networkQuality?: string; prefetchMode?: string }
    hemat =
      s.networkQuality === 'hemat' ||
      (s.networkQuality !== 'hd' && s.prefetchMode === 'hemat')
  } catch {
    /* localStorage tertutup — jangan menganggap hemat */
  }
  return hemat || slowLink()
}

/**
 * Halaman yang diproses bersamaan. Tiap halaman = 1 permintaan `/img`, jadi
 * 2 halaman = 2 encode paralel: cukup memakai core server tanpa membuat
 * antrean encode meledak (dulu 4 lebar/halaman = 8 encode per batch).
 */
const CONCURRENCY = 2

/**
 * Gambar minimal: tubuh respons < 12 byte atau tanpa magic bytes yang dikenal
 * = 0-byte/truncated/HTML-error-page-di-balik-status-200/Bukan gambar.
 * Tanpa pemeriksaan ini, byte kosong dianggap sukses dan halaman "tersimpan"
 * di cache padahal tidak bisa dibaca saat offline.
 */
export function isImageBytes(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 12) return false
  const b = new Uint8Array(buf, 0, 12)
  const eq = (a: number[], offset = 0) => a.every((v, i) => b[offset + i] === v)
  if (eq([0xff, 0xd8, 0xff])) return true                      // JPEG
  if (eq([0x89, 0x50, 0x4e, 0x47])) return true                // PNG
  if (eq([0x47, 0x49, 0x46, 0x38])) return true                // GIF8
  if (eq([0x52, 0x49, 0x46, 0x46]) && eq([0x57, 0x45, 0x42, 0x50], 8)) return true // WebP (RIFF....WEBP)
  if (eq([0x66, 0x74, 0x79, 0x70], 4)) return true             // AVIF/HEIC/MP4 ftyp
  return false
}

/**
 * Gabungkan signal pemanggil dengan timeout 15s per fetch. Tanpa
 * AbortSignal.any/timeout (engine lama) fallback: signal pemanggil atau
 * timeout polos.
 */
function composeSignal(signal?: AbortSignal): AbortSignal {
  const canAny = typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
  if (canAny) {
    return AbortSignal.any(signal ? [signal, AbortSignal.timeout(15_000)] : [AbortSignal.timeout(15_000)])
  }
  // ponytail: fallback tanpa AbortSignal.any — signal pemanggil menang, atau timeout polos
  return signal ?? AbortSignal.timeout(15_000)
}

/**
 * `onProgress(done, total)` dipanggil setelah tiap halaman selesai diproses.
 * `signal` opsional: diteruskan ke fetch tiap halaman (dikomposisi dengan
 * timeout 15s); batch berikutnya tidak dimulai setelah abort.
 *
 * `opts.widths` dipertahankan sebagai seam kompatibilitas (auto-offline dulu
 * memakainya). Sekarang cachePage memilih SATU URL optimal sendiri, jadi lebar
 * yang diberikan pemanggil tidak lagi menggandakan request.
 *
 * Implementasi lama (DIHAPUS — 4 request/halaman, terlalu berat di poor net):
 *   const srcSet = imgSrcSet(raw, widths)
 *   ? widths.map((w) => imgSrc(raw, w))   // ← jangan dipakai lagi
 *   : raw ? [raw] : []
 */
export async function downloadChapterImages(
  images: string[],
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
  _opts?: { widths?: readonly number[] },
): Promise<OfflineDownloadResult> {
  // `opts` sengaja tidak dibaca: tepat 1 URL optimal/halaman (lihat cachePage).
  void _opts
  let ok = 0
  let fail = 0
  const total = images.length
  let cursor = 0

  // proses dalam batch paralel (concurrency terbatas: 1 request/halaman)
  while (cursor < total) {
    if (signal?.aborted) break
    const batch = images.slice(cursor, cursor + CONCURRENCY)
    const results = await Promise.all(batch.map((raw) => cachePage(raw, signal)))
    for (const success of results) {
      if (success) ok++
      else fail++
    }
    cursor += batch.length
    onProgress?.(cursor, total)
  }

  return { ok, fail }
}

/** Satu URL optimal untuk halaman ini (1 request, bukan 4 lebar). */
function offlineImageUrl(raw: string): string {
  if (!raw) return ''
  if (isProxyable(raw)) {
    if (isHematDownload()) {
      return `/img/p.webp?u=${encodeURIComponent(raw)}&w=480&tier=lite`
    }
    const viewportW = typeof window !== 'undefined' && window.innerWidth <= 520 ? 640 : 900
    return imgSrc(raw, viewportW)
  }
  // Host tak diizinkan proxy → pakai URL asli (fail-open).
  return raw
}

/** Fetch SATU URL optimal; benar kalau byte gambar valid & tersimpan di cache. */
async function cachePage(
  raw: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const url = offlineImageUrl(raw)
  if (!url) return false
  try {
    const headers = { 'Cache-Control': 'no-cache', 'X-Komik-Offline-Save': '1' }
    const res = await fetch(url, { cache: 'no-cache', signal: composeSignal(signal), headers })
    // SW menandai `X-Komiku-Cached: 0` kalau cache.put GAGAL (kuota penuh).
    // Respons jaringan tetap ok supaya gambar tampil, tapi byte-nya TIDAK
    // tersimpan — tanpa cek ini halaman dihitung sukses palsu.
    if (res.headers.get('x-komiku-cached') === '0') return false
    if (!res.ok) return false
    // Verifikasi BYTE, bukan status: SW bisa melayani 200 dengan tubuh
    // kosong/terpotong/HTML error page → hitung sebagai gagal.
    const buf = await res.arrayBuffer()
    return isImageBytes(buf)
  } catch {
    return false
  }
}
