import { useEffect } from 'react'
import type { RefObject } from 'react'

const FOCUSABLE =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'

function visibleFocusables(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.hasAttribute('disabled') && el.offsetParent !== null,
  )
}

/**
 * Kunci scroll halaman di belakang sheet/dialog overlay.
 *
 * Model: ChapterPickerSheet.tsx — `overflow: hidden` di <html> DAN <body>,
 * `overscroll-behavior: none`, plus kompensasi padding-right selebar scrollbar
 * supaya layout desktop tidak bergeser saat scrollbar hilang. Semua style
 * dikembalikan persis ke nilai sebelumnya saat sheet ditutup atau unmount.
 */
export function useBodyScrollLock(open: boolean) {
  useEffect(() => {
    if (!open) return
    const html = document.documentElement
    const body = document.body
    const prev = {
      htmlOverflow: html.style.overflow,
      htmlOverscroll: html.style.overscrollBehavior,
      bodyOverflow: body.style.overflow,
      bodyPaddingRight: body.style.paddingRight,
    }
    // Diukur SEBELUM overflow disembunyikan.
    const scrollbar = window.innerWidth - html.clientWidth
    html.style.overflow = 'hidden'
    html.style.overscrollBehavior = 'none'
    body.style.overflow = 'hidden'
    if (scrollbar > 0) body.style.paddingRight = `${scrollbar}px`
    return () => {
      html.style.overflow = prev.htmlOverflow
      html.style.overscrollBehavior = prev.htmlOverscroll
      body.style.overflow = prev.bodyOverflow
      body.style.paddingRight = prev.bodyPaddingRight
    }
  }, [open])
}

/**
 * Perangkap fokus untuk panel dialog: Tab/Shift+Tab berputar hanya di elemen
 * yang terlihat (offsetParent !== null), fokus awal masuk ke panel setelah
 * mount, dan fokus dikembalikan ke elemen pembuka saat dialog ditutup.
 *
 * Dipakai bersama `useSheetPresence`: `open` berubah lebih dulu, panel baru
 * ada di DOM satu render kemudian — jadi fokus awal dijadwalkan via rAF.
 */
export function useDialogFocusTrap(
  open: boolean,
  panelRef: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (!open) return
    const active = document.activeElement
    const opener =
      active instanceof HTMLElement && active !== document.body ? active : null

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const panel = panelRef.current
      if (!panel) return
      const focusables = visibleFocusables(panel)
      if (focusables.length === 0) {
        e.preventDefault()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const current = document.activeElement
      if (e.shiftKey && (current === first || current === panel)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && current === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)

    // Panel tersedia setelah useSheetPresence menyalakan mounted; rAF memberi
    // satu frame supaya close button / first button sudah terpasang di DOM.
    const raf = requestAnimationFrame(() => {
      const panel = panelRef.current
      const target =
        panel?.querySelector<HTMLElement>('[data-autofocus]') ??
        panel?.querySelector<HTMLElement>('button') ??
        panel
      target?.focus({ preventScroll: true })
    })

    return () => {
      document.removeEventListener('keydown', onKey)
      cancelAnimationFrame(raf)
      // Kembalikan fokus ke pembuka tanpa menggulir halaman reader.
      opener?.focus({ preventScroll: true })
    }
  }, [open, panelRef])
}
