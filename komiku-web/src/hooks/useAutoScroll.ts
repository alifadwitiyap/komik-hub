import { useEffect, useRef } from 'react'
import { showToast } from '../components/Toast'

/** Kecepatan Putar Otomatis ala Komiku+: "Pertama" (lambat) & "Kedua" (cepat). */
export const SPEED_PERTAMA = 1
export const SPEED_KEDUA = 2

/** Lima level kecepatan (px/detik). 1 & 2 tetap kompatibel dengan nilai lama. */
export const AUTO_SCROLL_SPEEDS = [45, 75, 120, 180, 260] as const
const PX_PER_SEC: Record<number, number> = {
  1: AUTO_SCROLL_SPEEDS[0],
  2: AUTO_SCROLL_SPEEDS[1],
  3: AUTO_SCROLL_SPEEDS[2],
  4: AUTO_SCROLL_SPEEDS[3],
  5: AUTO_SCROLL_SPEEDS[4],
}
const MAX_FRAME_MS = 100
const RESUME_DELAY_MS = 800

export interface AutoScrollOptions {
  /** Jeda sementara (mis. sheet parser sedang terbuka). */
  paused?: boolean
  /** Dipanggil sekali saat gulir mencapai dasar dokumen. */
  onReachEnd?: () => void
}

function pxPerSecFor(speed: number): number {
  if (Number.isFinite(speed)) {
    if (PX_PER_SEC[speed]) return PX_PER_SEC[speed]
    // Ni values di luar 1..5 tetap diterima sebagai kecepatan eksplisit.
    if (speed > 0) return speed
  }
  return PX_PER_SEC[SPEED_PERTAMA]
}

/**
 * Putar Otomatis — scroll halaman terus-menerus tanpa sentuhan.
 * Pakai requestAnimationFrame + delta-time (di-cap 100 ms) dan akumulator
 * sub-piksel supaya kecepatan stabil walau frame rate turun. Berhenti saat
 * tab tersembunyi, opsi `paused`, atau interaksi pengguna; otomatis lanjut
 * 800 ms setelah interaksi selesai.
 *
 * `prefers-reduced-motion: reduce` mem-blokir auto-scroll dan menampilkan
 * toast satu kali per sesi (bukan toast tiap kali tombol ditekan).
 */
export function useAutoScroll(
  enabled: boolean,
  speed: number,
  options: AutoScrollOptions = {},
): void {
  const { paused = false, onReachEnd } = options
  const reducedMotionToastShownRef = useRef(false)
  const onReachEndRef = useRef(onReachEnd)
  onReachEndRef.current = onReachEnd

  useEffect(() => {
    if (!enabled) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      if (!reducedMotionToastShownRef.current) {
        reducedMotionToastShownRef.current = true
        showToast('Putar otomatis dijeda karena preferensi gerak dikurangi')
      }
      return
    }

    let rafId = 0
    let lastTs: number | null = null
    let acc = 0
    let userPaused = false
    let resumeTimer: ReturnType<typeof setTimeout> | undefined
    let ended = false

    const clearResumeTimer = () => {
      if (resumeTimer !== undefined) {
        clearTimeout(resumeTimer)
        resumeTimer = undefined
      }
    }
    const scheduleResume = () => {
      clearResumeTimer()
      resumeTimer = setTimeout(() => {
        resumeTimer = undefined
        userPaused = false
      }, RESUME_DELAY_MS)
    }

    const onPointerDown = () => {
      userPaused = true
      clearResumeTimer()
    }
    const onPointerUp = () => scheduleResume()
    const onWheel = () => {
      userPaused = true
      scheduleResume()
    }
    window.addEventListener('pointerdown', onPointerDown, { passive: true })
    window.addEventListener('pointerup', onPointerUp, { passive: true })
    window.addEventListener('pointercancel', onPointerUp, { passive: true })
    window.addEventListener('wheel', onWheel, { passive: true })

    const tick = (ts: number) => {
      if (lastTs === null) lastTs = ts
      const dt = Math.min(MAX_FRAME_MS, Math.max(0, ts - lastTs))
      lastTs = ts

      if (!paused && !userPaused && !document.hidden) {
        acc += pxPerSecFor(speed) * (dt / 1000)
        const step = Math.trunc(acc)
        if (step > 0) {
          acc -= step
          window.scrollBy({ top: step, behavior: 'instant' })
          if (
            !ended &&
            window.scrollY + window.innerHeight >=
              document.documentElement.scrollHeight - 2
          ) {
            ended = true
            onReachEndRef.current?.()
          }
        }
      }
      rafId = window.requestAnimationFrame(tick)
    }
    rafId = window.requestAnimationFrame(tick)

    return () => {
      window.cancelAnimationFrame(rafId)
      clearResumeTimer()
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      window.removeEventListener('wheel', onWheel)
    }
  }, [enabled, speed, paused])
}
