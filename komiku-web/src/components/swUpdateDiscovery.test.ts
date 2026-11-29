import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { SwUpdateDiscovery } from './swUpdateDiscovery'

describe('SwUpdateDiscovery', () => {
  it('menjalankan update pada trigger awal, fokus, visibilitas, dan lokasi', () => {
    const update = vi.fn()
    let now = 0
    const d = new SwUpdateDiscovery(() => now, update)

    for (const reason of ['initial', 'focus', 'visibility', 'location'] as const) {
      expect(d.trigger(reason)).toBe(true)
      now += 60_000
    }
    expect(update).toHaveBeenCalledTimes(4)
  })

  it('menekan trigger yang terlalu dekat dan tetap mengizinkan setelah jeda', () => {
    const update = vi.fn()
    let now = 1_000
    const d = new SwUpdateDiscovery(() => now, update)

    d.trigger('initial')
    d.trigger('focus')
    d.trigger('visibility')
    d.trigger('location')
    expect(update).toHaveBeenCalledTimes(1)

    now += 59_999
    expect(d.trigger('focus')).toBe(false)
    expect(update).toHaveBeenCalledTimes(1)

    now += 1
    expect(d.trigger('focus')).toBe(true)
    expect(update).toHaveBeenCalledTimes(2)
  })

  it('membiarkan update() gagal tanpa mengubah state discovery', () => {
    const update = vi.fn(() => {
      throw new Error('offline')
    })
    let now = 0
    const d = new SwUpdateDiscovery(() => now, update)

    expect(() => d.trigger('initial')).toThrow('offline')
    expect(d.trigger('focus')).toBe(false)
  })
})

describe('route gating contract', () => {
  it('toast source tetap menahan /baca/* dan /maraton/*', () => {
    const toastSrc = readFileSync(new URL('./SwUpdateToast.tsx', import.meta.url), 'utf8')
    expect(toastSrc).toContain("pathname.startsWith('/baca/')")
    expect(toastSrc).toContain("pathname.startsWith('/maraton/')")
  })
})
