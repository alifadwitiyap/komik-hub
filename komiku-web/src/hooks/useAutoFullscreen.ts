/**
 * useAutoFullscreen — masuk/keluar layar penuh HANYA lewat tombol manual
 * (ReaderFullscreenButton).
 *
 * Per feedback (2026-10-26): auto-fullscreen dihapus —
 * - flick/scroll TIDAK lagi meng-arm niat fullscreen;
 * - tap pada halaman bacaan TIDAK toggle fullscreen (cuma toggle chrome);
 * - scroll ke atas TIDAK keluar dari fullscreen.
 * Jadi requestEnter/reset hanya dipanggil dari tombol.
 *
 * Tetap dua output: native Fullscreen API (termasuk prefix webkit untuk
 * iPadOS/Safari), dan fallback "immersive" (sembunyikan chrome) saat API tak
 * tersedia/ditolak.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { showToast } from '../components/Toast'

/** Metal type supply — property webkit ada di Safari tapi tidak di TS DOM lib. */
type WebkitDocument = Document & {
  webkitFullscreenElement?: Element | null
  webkitExitFullscreen?: () => Promise<void>
  webkitfullscreenchange?: string
}
type WebkitElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void>
}

const IMMERSIVE_TOAST = 'Mode layar penuh aktif · Ketuk layar untuk kontrol'

function currentFullscreenElement(): Element | null {
  const doc = document as WebkitDocument
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null
}

export interface AutoFullscreenControl {
  /** immersive (pseudo-fullscreen) aktif — chrome disembunyikan via CSS/state */
  active: boolean
  /** native Fullscreen API aktif (beneran full layar) */
  nativeActive: boolean
  /** panggil sinkron dari onClick tombol untuk masuk fullscreen */
  requestEnter: () => void
  /** paksa keluar + reset state */
  reset: () => void
}

export function useAutoFullscreen(): AutoFullscreenControl {
  const [immersive, setImmersive] = useState(false)
  const [nativeActive, setNativeActive] = useState(false)
  const busyRef = useRef(false)
  const immersiveToastRef = useRef(false)

  const enterImmersive = useCallback(() => {
    setImmersive(true)
    if (!immersiveToastRef.current) {
      immersiveToastRef.current = true
      showToast(IMMERSIVE_TOAST)
    }
  }, [])

  const requestEnter = useCallback(() => {
    if (busyRef.current) return
    // Sudah fullscreen (native) → jangan minta lagi; state diselaraskan.
    if (currentFullscreenElement()) {
      setNativeActive(true)
      setImmersive(false)
      return
    }
    const el = document.documentElement as WebkitElement
    const request: (() => Promise<unknown>) | null =
      typeof el.requestFullscreen === 'function'
        ? () => el.requestFullscreen()
        : typeof el.webkitRequestFullscreen === 'function'
          ? () => Promise.resolve(el.webkitRequestFullscreen!())
          : null
    if (!request) {
      enterImmersive()
      return
    }
    busyRef.current = true
    Promise.resolve()
      .then(request)
      .then(
        () => {
          busyRef.current = false
          setNativeActive(true)
          setImmersive(false)
        },
        () => {
          busyRef.current = false
          enterImmersive() // ditolak → fallback immersive
        },
      )
  }, [enterImmersive])

  const reset = useCallback(() => {
    busyRef.current = false
    const doc = document as WebkitDocument
    if (doc.fullscreenElement && typeof doc.exitFullscreen === 'function') {
      void doc.exitFullscreen().catch(() => {})
    } else if (doc.webkitFullscreenElement && typeof doc.webkitExitFullscreen === 'function') {
      void doc.webkitExitFullscreen().catch(() => {})
    }
    setNativeActive(false)
    setImmersive(false)
  }, [])

  // Sinkron dengan state fullscreen asli browser — DUA ARAH:
  // - keluar (Esc / F11): kosongkan native + immersive
  // - masuk dari jalur lain (F11): `nativeActive` ikut menyala.
  useEffect(() => {
    const onChange = () => {
      if (currentFullscreenElement()) {
        setNativeActive(true)
        setImmersive(false)
        return
      }
      busyRef.current = false
      setNativeActive(false)
      // Esc/F11 keluar dari native: ikut tutup immersive (pseudo-fullscreen).
      // clearImmersive() di reset() sudah menutupnya lewat jalur tombol.
      setImmersive(false)
    }
    document.addEventListener('fullscreenchange', onChange)
    document.addEventListener('webkitfullscreenchange', onChange)
    onChange() // halaman dibuka saat sudah fullscreen (reload / deep-link)
    return () => {
      document.removeEventListener('fullscreenchange', onChange)
      document.removeEventListener('webkitfullscreenchange', onChange)
    }
  }, [])

  return {
    active: immersive,
    nativeActive,
    requestEnter,
    reset,
  }
}
