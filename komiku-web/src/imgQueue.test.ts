import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  acquireImageSlot,
  EAGER_WATCHDOG_MS,
  EAGER_WATCHDOG_SLOW_MS,
  isLagMode,
  recordImageError,
  recordImageSettle,
  resetImageQueue,
} from './imgQueue'

beforeEach(() => {
  resetImageQueue()
  vi.stubGlobal('navigator', { connection: undefined })
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetImageQueue()
})

function collect() {
  const calls: string[] = []
  let n = 0
  return {
    calls,
    acquire: (p: 0 | 1 | 2, label = `img${n++}`) =>
      acquireImageSlot(p, () => void calls.push(label)),
  }
}

describe('panel-0 eager watchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('auto-demotes a hung priority-0 slot, unblocks waiters, and invokes onTimeout', () => {
    const c = collect()
    const onTimeout = vi.fn()
    const rel0 = acquireImageSlot(0, () => void c.calls.push('panel0'), { onTimeout })
    const rel1 = c.acquire(2, 'panel1')
    const rel2 = c.acquire(2, 'panel2')
    expect(c.calls).toEqual(['panel0', 'panel1'])

    vi.advanceTimersByTime(EAGER_WATCHDOG_MS)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(isLagMode()).toBe(true)
    // markPendingSlow + recordImageError make the queue narrow (cap 1), but
    // pump() still grants one waiter immediately after the demotion.
    expect(c.calls).toEqual(['panel0', 'panel1', 'panel2'])

    rel0() // late release must not underflow eagerActive
    rel1()
    rel2()
    const after = collect()
    const held: Array<() => void> = []
    for (let i = 0; i < 4; i++) held.push(after.acquire(1))
    expect(after.calls).toHaveLength(2) // eagerActive is exactly 0, not negative
    held.forEach((r) => r())
  })

  it('uses the slow-link watchdog delay while still unblocking waiters', () => {
    vi.stubGlobal('navigator', { connection: { effectiveType: '2g' }, onLine: true })
    const c = collect()
    const onTimeout = vi.fn()
    const rel0 = acquireImageSlot(0, () => void c.calls.push('panel0'), { onTimeout })
    c.acquire(2, 'panel1')

    vi.advanceTimersByTime(EAGER_WATCHDOG_MS)
    expect(onTimeout).not.toHaveBeenCalled()
    expect(c.calls).toEqual(['panel0'])

    vi.advanceTimersByTime(EAGER_WATCHDOG_SLOW_MS - EAGER_WATCHDOG_MS)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(c.calls).toEqual(['panel0', 'panel1'])
    rel0()
  })

  it('a release after watchdog demotion does not decrement eagerActive twice', () => {
    const c = collect()
    const rel0 = acquireImageSlot(0, () => void c.calls.push('panel0'))
    vi.advanceTimersByTime(EAGER_WATCHDOG_MS)
    rel0()
    rel0()

    const after = collect()
    const held: Array<() => void> = []
    for (let i = 0; i < 4; i++) held.push(after.acquire(1))
    // error cooldown keeps cap at 2; a negative eagerActive would have left
    // the queue permanently blocked, so seeing any grant proves no underflow.
    expect(after.calls).toHaveLength(2)
    held.forEach((r) => r())
  })

  it('normal release before timeout cancels the watchdog cleanly', () => {
    const c = collect()
    const onTimeout = vi.fn()
    const rel0 = acquireImageSlot(0, () => void c.calls.push('panel0'), { onTimeout })
    rel0()
    vi.advanceTimersByTime(EAGER_WATCHDOG_SLOW_MS)
    expect(onTimeout).not.toHaveBeenCalled()
    expect(isLagMode()).toBe(false)
  })

  it('resetImageQueue clears pending watchdogs', () => {
    const c = collect()
    const onTimeout = vi.fn()
    acquireImageSlot(0, () => void c.calls.push('panel0'), { onTimeout })
    // Deliberately do NOT release: resetImageQueue() must cancel the timer
    // even when the eager slot is never released normally.

    resetImageQueue()
    vi.advanceTimersByTime(EAGER_WATCHDOG_SLOW_MS)
    expect(onTimeout).not.toHaveBeenCalled()
    expect(c.calls).toEqual(['panel0'])
  })
})

describe('imgQueue', () => {
  it('eager (priority 0) langsung dapat slot', () => {
    const c = collect()
    const rel = c.acquire(0)
    expect(c.calls).toHaveLength(1)
    rel()
    rel() // idempotent
  })

  it('eager memblokir permintaan lain sampai dilepas', () => {
    const c = collect()
    const relEager = c.acquire(0)
    const relA = c.acquire(1)
    const relB = c.acquire(1)
    expect(c.calls).toHaveLength(1) // hanya eager
    relEager()
    expect(c.calls).toHaveLength(3) // pump membebaskan keduanya (cap 2)
    relA()
    relB()
  })

  it('cap normal = 2; antrean ketiga menunggu', () => {
    const c = collect()
    const relA = c.acquire(1)
    const relB = c.acquire(1)
    const relC = c.acquire(1)
    expect(c.calls).toHaveLength(2)
    relA()
    expect(c.calls).toHaveLength(3)
    expect(relC).toBeTypeOf('function')
    relB()
  })

  it('release sebelum granted menghapus dari antrean', () => {
    const c = collect()
    const relA = c.acquire(1)
    const relB = c.acquire(1)
    const relC = c.acquire(1)
    relC() // belum dapat slot → dibatalkan
    relA()
    expect(c.calls).toHaveLength(2) // C tidak pernah dijalankan
    relB()
  })

  it('recordImageSettle lambat (>2500) menyempit ke cap 1', () => {
    recordImageSettle(3000)
    const c = collect()
    const relA = c.acquire(1)
    const relB = c.acquire(1)
    expect(c.calls).toHaveLength(1) // cap slow = 1
    relA()
    expect(c.calls).toHaveLength(2)
    relB()
  })

  it('recordImageSettle cepat tidak menurunkan cap', () => {
    recordImageSettle(500)
    const c = collect()
    const relA = c.acquire(1)
    const relB = c.acquire(1)
    expect(c.calls).toHaveLength(2)
    relA()
    relB()
  })

  it('near viewport (2) mendahului normal (1) walau normals lebih dulu antre', () => {
    const c = collect()
    // Penuh dulu slotnya supaya A/B/near benar-benar mengantre (bukan langsung jalan).
    const block1 = c.acquire(1, 'block1')
    const block2 = c.acquire(1, 'block2')
    c.acquire(1, 'A') // chapter berikutnya, antre lebih dulu
    c.acquire(1, 'B')
    const near = c.acquire(2, 'near') // halaman panel yang sedang dibaca
    expect(c.calls).toEqual(['block1', 'block2'])
    block1() // satu slot kosong → harusnya near yang jalan, bukan A
    expect(c.calls).toEqual(['block1', 'block2', 'near'])
    block2()
    near()
  })

  it('recordImageSettle cepat (<250) membuka cap 6', () => {
    recordImageSettle(50)
    const c = collect()
    const rel: Array<() => void> = []
    for (let i = 0; i < 8; i++) rel.push(c.acquire(1))
    expect(c.calls).toHaveLength(6) // CAP_FAST = 6
    rel.forEach((r) => r())
    expect(c.calls).toHaveLength(8)
  })

  it('recordImageError menurunkan cap 6 ke 2 saat cooldown dan pulih setelah 15 detik', () => {
    const now = { value: 1000 }
    vi.spyOn(Date, 'now').mockImplementation(() => now.value)
    recordImageSettle(50, now.value)
    recordImageError(now.value)
    const during = collect()
    const held: Array<() => void> = []
    for (let i = 0; i < 8; i++) held.push(during.acquire(1))
    expect(during.calls).toHaveLength(2) // CAP_NORMAL selama cooldown
    held.forEach((r) => r())

    // 15 detik tanpa error baru + settle cepat → CAP_FAST pulih
    now.value = 31000
    recordImageSettle(50)
    const after = collect()
    const fast: Array<() => void> = []
    for (let i = 0; i < 8; i++) fast.push(after.acquire(1))
    expect(after.calls).toHaveLength(6) // CAP_FAST = 6
    fast.forEach((r) => r())
    vi.restoreAllMocks()
  })

  it('recordImageSettle 600 tidak boleh masuk mode cepat (boundary FAST_SETTLE_MS)', () => {
    recordImageSettle(600)
    const c = collect()
    const relA = c.acquire(1)
    const relB = c.acquire(1)
    const relC = c.acquire(1)
    expect(c.calls).toHaveLength(2) // masih CAP_NORMAL
    relA(); relB(); relC()
  })

  it('FAST_SETTLE_MS = 600: settle 500ms sudah membuka cap 6', () => {
    recordImageSettle(500)
    const c = collect()
    const rel: Array<() => void> = []
    for (let i = 0; i < 8; i++) rel.push(c.acquire(1))
    expect(c.calls).toHaveLength(6)
    rel.forEach((r) => r())
    expect(c.calls).toHaveLength(8)
  })

  it('Panel 0 + Panel 1: satu near-viewport boleh menumpang saat eager di koneksi normal', () => {
    const c = collect()
    const rel0 = c.acquire(0, 'panel0')
    c.acquire(2, 'panel1')
    c.acquire(2, 'panel2')
    expect(c.calls).toEqual(['panel0', 'panel1']) // hanya SATU yang menumpang
    rel0()
    expect(c.calls).toEqual(['panel0', 'panel1', 'panel2'])
  })

  it('Panel 0 tetap eksklusif saat slowLink (Panel 1 menunggu)', () => {
    vi.stubGlobal('navigator', { connection: { effectiveType: '2g' } })
    const c = collect()
    const rel0 = c.acquire(0, 'panel0')
    c.acquire(2, 'panel1')
    expect(c.calls).toEqual(['panel0'])
    rel0()
    expect(c.calls).toEqual(['panel0', 'panel1'])
  })

  it('Direct CDN: jalur cepat sampai CAP_FAST walau belum ada bukti kecepatan', () => {
    const c = collect()
    const rel: Array<() => void> = []
    for (let i = 0; i < 8; i++) {
      rel.push(acquireImageSlot(1, () => void c.calls.push(`d${i}`), { directCdn: true }))
    }
    expect(c.calls).toHaveLength(6) // CAP_FAST, bukan CAP_NORMAL=2
    rel.forEach((r) => r())
    expect(c.calls).toHaveLength(8)
  })

  it('Direct CDN tidak membuka jalur cepat saat slowLink', () => {
    vi.stubGlobal('navigator', { connection: { saveData: true } })
    const c = collect()
    const relA = acquireImageSlot(1, () => void c.calls.push('d0'), { directCdn: true })
    const relB = acquireImageSlot(1, () => void c.calls.push('d1'), { directCdn: true })
    expect(c.calls).toEqual(['d0']) // CAP_SLOW = 1
    relA()
    expect(c.calls).toEqual(['d0', 'd1'])
    relB()
  })

  it('recordImageSettle cepat tapi slowLink aktif tetap cap 1', () => {
    vi.stubGlobal('navigator', { connection: { saveData: true } })
    recordImageSettle(50)
    const c = collect()
    const relA = c.acquire(1)
    const relB = c.acquire(1)
    expect(c.calls).toHaveLength(1)
    relA(); relB()
  })

  it('EWMA: satu cache hit (<30ms) tidak membuka cap 6 saat sampel lain lambat', () => {
    // 3 sampel lambat dulu → rata-rata jauh di atas FAST_SETTLE_MS.
    recordImageSettle(1200)
    recordImageSettle(1200)
    recordImageSettle(1200)
    // Satu memory-cache hit tidak boleh langsung membuka CAP_FAST.
    recordImageSettle(5)
    const c = collect()
    const rel: Array<() => void> = []
    for (let i = 0; i < 8; i++) rel.push(c.acquire(1))
    expect(c.calls).toHaveLength(2) // masih CAP_NORMAL, bukan 6
    rel.forEach((r) => r())
  })

  it('EWMA: beberapa sampel cepat bertahap membuka cap 6', () => {
    // Rata-rata perlu beberapa sampel cepat sebelum CAP_FAST aktif.
    recordImageSettle(1200)
    // Buang satu slot dulu supaya tidak mengganggu pengukuran di bawah.
    const warm = collect().acquire(1)
    warm()
    recordImageSettle(180)
    recordImageSettle(180)
    recordImageSettle(180)
    recordImageSettle(180)
    const c = collect()
    const rel: Array<() => void> = []
    for (let i = 0; i < 8; i++) rel.push(c.acquire(1))
    expect(c.calls).toHaveLength(6) // EWMA sekarang di bawah 250ms
    rel.forEach((r) => r())
  })

  it('EWMA: satu sampel lambat setelah sampel cepat tidak langsung menyempit ke cap 1', () => {
    for (let i = 0; i < 4; i++) recordImageSettle(100)
    recordImageSettle(3000)
    const c = collect()
    const rel: Array<() => void> = []
    for (let i = 0; i < 8; i++) rel.push(c.acquire(1))
    expect(c.calls.length).toBeGreaterThan(1) // smoothing menahan lonjakan satu sampel
    rel.forEach((r) => r())
  })

  it('error-skip: error path (settle(false)) tidak mencatat settle → tidak membuka cap 6', () => {
    // Simulasi error path ComicImage: hanya recordImageError, TANPA recordImageSettle.
    recordImageError()
    const c = collect()
    const rel: Array<() => void> = []
    for (let i = 0; i < 8; i++) rel.push(c.acquire(1))
    expect(c.calls).toHaveLength(2) // cooldown → CAP_NORMAL, bukan CAP_FAST
    rel.forEach((r) => r())
  })

  it('near viewport tidak membalik urutan antrean dalam kelasnya', () => {
    const c = collect()
    const relA = c.acquire(2, 'A2')
    const relB = c.acquire(2, 'B2')
    const relC = c.acquire(2, 'C2')
    expect(c.calls).toEqual(['A2', 'B2'])
    relA()
    expect(c.calls).toEqual(['A2', 'B2', 'C2']) // C yang terakhir jalan
    relB()
    relC()
  })
})
