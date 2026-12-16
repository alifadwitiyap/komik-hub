/**
 * Streaming micro-draft readable (layer 1/2) dari server.
 *
 * Endpoint: POST /api/unified/img-drafts-stream { urls, start, skip? }
 * Respon SSE text/event-stream, satu frame per baris `data: {...}`:
 *   data: {"i":0,"w":420,"h":620,"b64":"..."}\n\n
 *   data: {"done":true}\n\n   (akhir; atau stream tertutup)
 *
 * Modul ini murni I/O: tidak menyentuh React. Error jaringan/abort ditelan
 * supaya offline/fallback tidak pernah merusak tampilan reader.
 */

import { canDirectCdn, isDirectCdnEnabled, slowLink } from './imgUrl'
import { getReaderSettings } from './readerSettings'
import { getNetworkQualityPref, isEffectiveHemat } from './networkMode'
import { isLagMode } from './imgQueue'

/** New Auto panels can choose lite before the first image timing sample. */
export function isConstrainedAuto(quality = getNetworkQualityPref()): boolean {
  if (quality !== 'auto' || typeof navigator === 'undefined' || navigator.onLine === false) {
    return false
  }
  if ((getNetworkQualityPref() === 'auto' && isEffectiveHemat()) || isLagMode()) return true

  // A coarse 3G classification alone is insufficient. Require a measured
  // latency or downlink hint and ignore zero (often an unavailable estimate).
  const { connection } = navigator as Navigator & {
    connection?: { effectiveType?: string; rtt?: number; downlink?: number }
  }
  if (connection?.effectiveType !== '3g') return false
  const { downlink, rtt } = connection
  return (typeof rtt === 'number' && rtt >= 350) ||
    (typeof downlink === 'number' && downlink > 0 && downlink <= 1)
}

export type DraftPreviewFrame = { i: number; w: number; h: number; b64: string }

/**
 * Normalisasi payload SSE menjadi `src` yang bisa dipasang <img>.
 * Server mengirim base64 WebP mentah; tanpa prefix data-URL, browser
 * mengira itu path relatif dan membanjiri GET /baca/.../UklGR... .
 */
export function toMicroDataUrl(b64: string | null | undefined): string {
  if (!b64) return ''
  return b64.startsWith('data:') ? b64 : `data:image/webp;base64,${b64}`
}

/**
 * Stream draft chapter. `onFrame` dipanggil segera per frame yang tiba.
 * Mengembalikan Promise yang resolve saat selesai/abort/error (ditelan).
 */
export async function streamChapterDrafts(
  urls: string[],
  startIndex: number,
  onFrame: (f: DraftPreviewFrame) => void,
  signal?: AbortSignal,
  skip?: number[],
): Promise<void> {
  if (urls.length === 0 || signal?.aborted) return
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  // Mode hemat memakai satu permintaan tier=lite per panel — SSE draft
  // (tier=draft) hanya menambah RTT tanpa pernah dipakai ComicImage.
  if (isEffectiveHemat() || isConstrainedAuto()) return
  // Direct CDN (mis. Komikcast R2) tidak lewat proxy `/img`, jadi draft SSE
  // `tier=draft` tidak pernah dipakai ComicImage. Jangan buang bandwidth/RTT
  // untuk stream yang hasilnya dibuang — berlaku untuk Reader /baca DAN
  // ReaderMarathon /maraton (keduanya memanggil helper ini).
  if (
    isDirectCdnEnabled() &&
    canDirectCdn(urls[0]) &&
    !slowLink() &&
    getReaderSettings().prefetchMode !== 'hemat'
  ) {
    return
  }

  try {
    const body: { urls: string[]; start: number; skip?: number[] } = {
      urls,
      start: Math.max(0, startIndex),
    }
    if (skip && skip.length > 0) body.skip = skip
    const res = await fetch('/api/unified/img-drafts-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
    if (!res.body) return

    const reader = res.body.getReader()
    // `stream:true` dipakai di `decoder.decode(..., { stream: true })`; opsi
    // konstruktor TextDecoder tidak punya `stream` di lib.dom TypeScript 6.
    const decoder = new TextDecoder()
    let buffer = ''

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let nl: number
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line.startsWith('data: ')) continue
        const raw = line.slice('data: '.length)
        let payload: { i?: unknown; w?: unknown; h?: unknown; b64?: unknown; done?: unknown }
        try {
          payload = JSON.parse(raw)
        } catch {
          continue
        }
        if (payload.done === true) return
        if (
          typeof payload.i === 'number' &&
          typeof payload.w === 'number' &&
          typeof payload.h === 'number' &&
          typeof payload.b64 === 'string'
        ) {
          onFrame({ i: payload.i, w: payload.w, h: payload.h, b64: payload.b64 })
        }
      }
    }
  } catch {
    /* swallow network/abort errors: offline/fallback never breaks */
  }
}
