/**
 * Pure, framework-neutral tap tracker shared by Reader & ReaderMarathon.
 *
 * A "tap" toggles reader chrome; scroll and pinch must never count as taps.
 * - scroll/drag: start-to-click displacement > 12px or held > 400ms
 * - scroll cancel: pointercancel invalidates the gesture
 * - pinch: >1 simultaneous touch invalidates the gesture
 * - double tap: two center taps within 220ms toggle zoom at the touch point
 * - tap-to-scroll: left/right 20% zones (when enabled) take priority over
 *   double-tap zoom so rapid edge taps scroll cleanly
 *
 * Kept free of React types so it is unit-testable under the node vitest env.
 */
export type TapPoint = { x: number; y: number; t: number }

export type TapDirection = 'ltr' | 'rtl'

export type TapAction =
  | { type: 'none' }
  | { type: 'hud' }
  | { type: 'zoom'; x: number; y: number }
  | { type: 'scroll'; direction: -1 | 1 }

const DOUBLE_TAP_MS = 220
const DOUBLE_TAP_SLOP = 32
const TAP_HOLD_MS = 400
const EDGE_ZONE_RATIO = 0.2

export function createTapTracker(isControl?: (x: number, y: number) => boolean) {
  const activeTouches = new Set<number>()
  let start: TapPoint | null = null
  let invalid = false
  let lastTap: TapPoint | null = null

  function finish(x: number, y: number, now: number): boolean {
    const s = start
    const wasInvalid = invalid
    start = null
    invalid = false
    if (!s || wasInvalid) {
      lastTap = null
      return false
    }
    const moved = Math.hypot(x - s.x, y - s.y)
    if (moved > 12 || now - s.t > TAP_HOLD_MS) {
      lastTap = null
      return false
    }
    return !(isControl?.(x, y) ?? false)
  }

  return {
    down(
      id: number,
      type: string,
      x: number,
      y: number,
      now: number,
      button?: number,
    ) {
      // Ignore non-primary mouse buttons (right/middle click is not a tap).
      if (type === 'mouse' && button !== undefined && button !== 0) return
      if (type === 'touch') {
        activeTouches.add(id)
        if (activeTouches.size > 1) invalid = true
      }
      // Only the first pointer defines the tap origin.
      if (activeTouches.size <= 1) start = { x, y, t: now }
    },
    cancel(id: number) {
      activeTouches.delete(id)
      start = null
      invalid = true
      lastTap = null
    },
    up(id: number) {
      activeTouches.delete(id)
    },
    /** Legacy HUD-only check; kept for callers/tests that only need chrome. */
    shouldToggle(x: number, y: number, now: number): boolean {
      return finish(x, y, now)
    },
    /**
     * Zone-aware resolution. `width` is viewport width; `tapScroll` opts into
     * the left/right 20% tap-to-scroll zones (default OFF). `direction`
     * defaults to 'ltr': right edge scrolls down (+1), left edge scrolls up
     * (-1). Pass 'rtl' to flip the mapping for right-to-left reading.
     *
     * Edge tap-scroll is evaluated BEFORE double-tap zoom: rapid taps in a
     * scroll zone must scroll cleanly instead of zooming on the second tap.
     *
     * Saat `tapScroll` OFF, tap di zona tepi tetap mengembalikan `{ type: 'hud' }`
     * — BUKAN `{ type: 'none' }`. Dulu tepi kiri/kanan benar-benar mati: user
     * yang mengetuk 1–2 cm dari tepi layar (sangat wajar di HP) tidak mendapat
     * reaksi apa pun dan mengira reader hang. "Tap anywhere men-toggle HUD"
     * adalah janji yang lebih mudah ditebak daripada peta zona tak terlihat.
     */
    resolve(
      x: number,
      y: number,
      now: number,
      width: number,
      tapScroll = false,
      direction: TapDirection = 'ltr',
    ): TapAction {
      if (!finish(x, y, now)) return { type: 'none' }
      const ratio = width > 0 ? x / width : 0.5
      const inLeftEdge = ratio < EDGE_ZONE_RATIO
      const inRightEdge = ratio > 1 - EDGE_ZONE_RATIO
      // Scroll edges take priority over double-tap: consecutive taps in the
      // same zone should keep scrolling, never trigger zoom.
      if (tapScroll && (inLeftEdge || inRightEdge)) {
        lastTap = null
        const scrollDown = direction === 'ltr' ? inRightEdge : inLeftEdge
        return { type: 'scroll', direction: scrollDown ? 1 : -1 }
      }
      const double =
        lastTap !== null &&
        now - lastTap.t <= DOUBLE_TAP_MS &&
        Math.hypot(x - lastTap.x, y - lastTap.y) <= DOUBLE_TAP_SLOP
      const current = { x, y, t: now }
      lastTap = double ? null : current
      if (double) return { type: 'zoom', x, y }
      if (inLeftEdge || inRightEdge) return { type: 'hud' }
      return { type: 'hud' }
    },
  }
}
