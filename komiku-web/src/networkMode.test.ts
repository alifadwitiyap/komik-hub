import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  AUTO_HEMAT_HOLD_MS,
  isAutoHematActive,
  isEffectiveHemat,
  recordEmpiricalApiTiming,
  recordEmpiricalImageSettle,
  recordEmpiricalStall,
  resetNetworkModeForTest,
  subscribeNetworkMode,
} from './networkMode'
import { READER_SETTINGS_KEY } from './readerSettings'

const STORE = new Map<string, string>()
const storage: Storage = {
  get length() { return STORE.size },
  clear: () => STORE.clear(),
  getItem: (k: string) => STORE.get(k) ?? null,
  key: (i: number) => [...STORE.keys()][i] ?? null,
  removeItem: (k: string) => { STORE.delete(k) },
  setItem: (k: string, v: string) => { STORE.set(k, v) },
}
const setPref = (networkQuality: 'auto' | 'hemat' | 'hd') =>
  STORE.set(READER_SETTINGS_KEY, JSON.stringify({ networkQuality }))

beforeEach(() => {
  STORE.clear()
  setPref('auto')
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('navigator', { connection: undefined, onLine: true, addEventListener() {} })
  vi.useFakeTimers()
  resetNetworkModeForTest()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resetNetworkModeForTest()
})

describe('networkMode — preferensi pengguna', () => {
  it('hemat memaksa hemat, hd memaksa HD, auto mengikuti deteksi', () => {
    setPref('hemat'); expect(isEffectiveHemat()).toBe(true)
    setPref('hd'); expect(isEffectiveHemat()).toBe(false)
    setPref('auto'); expect(isEffectiveHemat()).toBe(false)
    recordEmpiricalApiTiming(2500, true)
    expect(isAutoHematActive()).toBe(true)
    setPref('hd'); expect(isEffectiveHemat()).toBe(false)
    setPref('hemat'); expect(isEffectiveHemat()).toBe(true)
  })
})

describe('networkMode — pemicu auto-hemat', () => {
  it('API > 2000ms langsung mengaktifkan auto-hemat', () => {
    recordEmpiricalApiTiming(2001, true)
    expect(isAutoHematActive()).toBe(true)
    expect(isEffectiveHemat()).toBe(true)
  })
  it('API tepat 2000ms tidak memicu', () => {
    recordEmpiricalApiTiming(2000, true)
    expect(isAutoHematActive()).toBe(false)
  })
  it('dua stall beruntun memicu auto-hemat', () => {
    recordEmpiricalStall()
    expect(isAutoHematActive()).toBe(false)
    recordEmpiricalStall()
    expect(isAutoHematActive()).toBe(true)
  })
  it('EWMA image settle > 2500ms memicu auto-hemat', () => {
    for (let i = 0; i < 10; i++) recordEmpiricalImageSettle(3000)
    expect(isAutoHematActive()).toBe(true)
  })
})

describe('networkMode — hysteresis pemulihan', () => {
  it('3 sampel cepat <400ms baru mematikan auto-hemat, setelah hold 60 detik', () => {
    const fn = vi.fn()
    const off = subscribeNetworkMode(fn)
    recordEmpiricalApiTiming(2500, true)
    expect(fn).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(AUTO_HEMAT_HOLD_MS - 1)
    recordEmpiricalApiTiming(100, true)
    recordEmpiricalApiTiming(100, true)
    recordEmpiricalApiTiming(100, true)
    expect(isAutoHematActive()).toBe(true)
    vi.advanceTimersByTime(1)
    recordEmpiricalApiTiming(100, true)
    recordEmpiricalApiTiming(100, true)
    expect(isAutoHematActive()).toBe(true)
    recordEmpiricalApiTiming(100, true)
    expect(isAutoHematActive()).toBe(false)
    expect(isEffectiveHemat()).toBe(false)
    expect(fn).toHaveBeenCalledTimes(2)
    off()
  })
  it('sampel 400ms tidak dihitung cepat', () => {
    recordEmpiricalApiTiming(2500, true)
    vi.advanceTimersByTime(AUTO_HEMAT_HOLD_MS)
    for (let i = 0; i < 5; i++) recordEmpiricalApiTiming(400, true)
    expect(isAutoHematActive()).toBe(true)
  })
})
