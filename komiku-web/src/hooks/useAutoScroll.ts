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
const SMOOTH_SCROLL_TIMEOUT_MS = 1500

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
 * sub-piksel supaya kecepatan stabil walau frame rate turun. Loop RAF benar-
 * benar berhenti saat tab tersembunyi atau `paused`, lalu mulai lagi saat
 * kondisi memungkinkan. Geometri di-cache dan disegarkan saat layout berubah.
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
    let running = false
    let lastTs: number | null = null
    let acc = 0
    let userPaused = false
    let smoothActive = false
    const originalScrollBy = window.scrollBy.bind(window)
    const originalScrollTo = window.scrollTo.bind(window)
    let resumeTimer: ReturnType<typeof setTimeout> | undefined
    let smoothTimer: ReturnType<typeof setTimeout> | undefined
    let ended = false
    let cachedScrollHeight = document.documentElement.scrollHeight
    let cachedInnerHeight = window.innerHeight
    let resizeObserver: ResizeObserver | undefined

    const canRun = () => !paused && !userPaused && !document.hidden
    const updateGeometry = () => {
      cachedScrollHeight = document.documentElement.scrollHeight
      cachedInnerHeight = window.innerHeight
    }

    const clearResumeTimer = () => {
      if (resumeTimer !== undefined) {
        clearTimeout(resumeTimer)
        resumeTimer = undefined
      }
    }
    const clearSmoothTimer = () => {
      if (smoothTimer !== undefined) {
        clearTimeout(smoothTimer)
        smoothTimer = undefined
      }
    }

    const scheduleResume = () => {
      clearResumeTimer()
      resumeTimer = setTimeout(() => {
        resumeTimer = undefined
        userPaused = false
        if (canRun()) start()
      }, RESUME_DELAY_MS)
    }

    const endSmoothScroll = () => {
      if (!smoothActive) return
      smoothActive = false
      clearSmoothTimer()
      lastTs = null
      if (canRun() && !ended) start()
    }
    const onScrollEnd = () => endSmoothScroll()
    const onScroll = () => {
      if (!smoothActive) return
      clearSmoothTimer()
      smoothTimer = setTimeout(endSmoothScroll, SMOOTH_SCROLL_TIMEOUT_MS)
    }
    const beginSmoothScroll = () => {
      smoothActive = true
      clearSmoothTimer()
      smoothTimer = setTimeout(endSmoothScroll, SMOOTH_SCROLL_TIMEOUT_MS)
    }
    const patchedScrollBy = ((...args: [ScrollToOptions?] | [number, number]) => {
      const options = args[0]
      if (typeof options === 'object' && options !== null && options.behavior === 'smooth') {
        beginSmoothScroll()
      }
      return (originalScrollBy as (...a: unknown[]) => void)(...args)
    }) as typeof window.scrollBy
    const patchedScrollTo = ((...args: [ScrollToOptions?] | [number, number]) => {
      const options = args[0]
      if (typeof options === 'object' && options !== null && options.behavior === 'smooth') {
        beginSmoothScroll()
      }
      return (originalScrollTo as (...a: unknown[]) => void)(...args)
    }) as typeof window.scrollTo

    const onPointerDown = () => {
      userPaused = true
      clearResumeTimer()
      stop()
    }
    const onPointerUp = () => scheduleResume()
    const onWheel = () => {
      userPaused = true
      scheduleResume()
      stop()
    }
    const onVisibility = () => {
      if (document.hidden) stop()
      else start()
    }
    window.addEventListener('pointerdown', onPointerDown, { passive: true })
    window.addEventListener('pointerup', onPointerUp, { passive: true })
    window.addEventListener('pointercancel', onPointerUp, { passive: true })
    window.addEventListener('wheel', onWheel, { passive: true })
    window.scrollBy = patchedScrollBy
    window.scrollTo = patchedScrollTo
    document.addEventListener('visibilitychange', onVisibility)
    document.documentElement.addEventListener('scrollend', onScrollEnd, { passive: true })
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', updateGeometry, { passive: true })
    window.addEventListener('load', updateGeometry)
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(updateGeometry)
      resizeObserver.observe(document.documentElement)
    }

    const tick = (ts: number) => {
      if (!canRun()) {
        stop()
        return
      }
      if (lastTs === null) lastTs = ts
      const dt = Math.min(MAX_FRAME_MS, Math.max(0, ts - lastTs))
      lastTs = ts

      // Jangan potong smooth scroll yang sedang berjalan (tap/anchor) sampai
      // `scrollend`, dengan timeout sebagai fallback browser lama.
      if (smoothActive) {
        rafId = window.requestAnimationFrame(tick)
        return
      }
      acc += pxPerSecFor(speed) * (dt / 1000)
      const step = Math.trunc(acc)
      if (step > 0) {
        acc -= step
        const maxScroll = Math.max(0, cachedScrollHeight - cachedInnerHeight)
        const currentY = window.scrollY
        const nextY = Math.min(currentY + step, maxScroll)
        if (nextY !== currentY) {
          window.scrollBy({ top: nextY - currentY, behavior: 'instant' })
        }
        if (!ended && nextY + cachedInnerHeight >= cachedScrollHeight - 2) {
          ended = true
          onReachEndRef.current?.()
          stop()
          return
        }
      }
      rafId = window.requestAnimationFrame(tick)
    }

    function stop() {
      if (!running) return
      running = false
      window.cancelAnimationFrame(rafId)
      rafId = 0
      lastTs = null
    }

    function start() {
      if (running || ended || !canRun()) return
      running = true
      lastTs = null
      updateGeometry()
      rafId = window.requestAnimationFrame(tick)
    }

    start()

    return () => {
      stop()
      clearResumeTimer()
      clearSmoothTimer()
      resizeObserver?.disconnect()
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      window.removeEventListener('wheel', onWheel)
      window.scrollBy = originalScrollBy
      window.scrollTo = originalScrollTo
      document.removeEventListener('visibilitychange', onVisibility)
      document.documentElement.removeEventListener('scrollend', onScrollEnd)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', updateGeometry)
      window.removeEventListener('load', updateGeometry)
    }
  }, [enabled, speed, paused])
}
