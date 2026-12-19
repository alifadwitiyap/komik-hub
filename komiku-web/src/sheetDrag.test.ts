/** Logika dismiss murni — tanpa DOM, jalan di vitest env node. */
import { describe, it, expect } from 'vitest'
import { decideDismiss, releaseVelocity } from './hooks/useSheetDrag'
import { SHEET_DISMISS_DISTANCE_PX, SHEET_DISMISS_VELOCITY_PX_S } from './lib/motion'

const FLICK = SHEET_DISMISS_VELOCITY_PX_S / 1000 // 0.11 px/ms = 110 px/s

describe('useSheetDrag.decideDismiss', () => {
  it('flick ke bawah > 110 px/s menutup walau jaraknya pendek', () => {
    expect(decideDismiss(12, FLICK + 0.01)).toBe(true)
  })

  it('tarik pelan menutup hanya setelah > 100px', () => {
    expect(decideDismiss(SHEET_DISMISS_DISTANCE_PX - 1, 0)).toBe(false)
    expect(decideDismiss(SHEET_DISMISS_DISTANCE_PX + 1, 0)).toBe(true)
  })

  it('diam atau geser naik tidak menutup', () => {
    expect(decideDismiss(20, 0)).toBe(false)
    expect(decideDismiss(40, -FLICK * 2)).toBe(false)
  })

  it('ambang bersifat strict (sama persis dengan ambang = tidak dismiss)', () => {
    expect(decideDismiss(SHEET_DISMISS_DISTANCE_PX, FLICK)).toBe(false)
  })
})

describe('useSheetDrag.releaseVelocity', () => {
  it('counts a short downward flick even when pointermove samples are sparse', () => {
    const samples = [{ y: 0, t: 0 }, { y: 14, t: 120 }]
    const velocity = releaseVelocity(samples, 14, 130)
    expect(velocity).toBeGreaterThan(0.11)
    expect(decideDismiss(14, velocity)).toBe(true)
  })

  it('ignores motion that stops before the user releases the handle', () => {
    const samples = [{ y: 0, t: 0 }, { y: 14, t: 120 }]
    expect(releaseVelocity(samples, 14, 221)).toBe(0)
  })
})
