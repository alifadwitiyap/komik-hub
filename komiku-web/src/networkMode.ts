/**
 * Single source of truth untuk status jaringan "sedang jelek" di reader.
 *
 * Tiga lapisan bukti yang digabung di sini:
 *  1. Preferensi user: `hemat` selalu hemat, `hd` selalu HD, `auto` = deteksi.
 *  2. Sinyal statis Network Information API (Save-Data, 2G, downlink, RTT).
 *  3. Bukti empiris (EWMA image settle, API timing, stall beruntun).
 *
 * Auto-hemat punya hysteresis: sekali aktif, tetap aktif minimal 60 detik DAN
 * baru mati setelah 3 sampal cepat beruntun. Tanpa itu koneksi yang naik-turun
 * bikin panel bolak-balik tier=lite ↔ HD (dua unduhan per panel).
 */

import { getReaderSettings, type NetworkQuality } from './readerSettings'

/** Ambang lambat untuk sinyal statis Network Information API. */
const SLOW_EFFECTIVE_TYPES: ReadonlySet<string> = new Set(['2g', 'slow-2g'])
const SLOW_DOWNLINK_MBPS = 0.8
const SLOW_RTT_MS = 450

/** Pemicu empiris auto-hemat. */
const EWMA_HEMAT_MS = 2500
const API_HEMAT_MS = 2000
const STALL_HEMAT_COUNT = 2
const FAST_SAMPLE_MS = 400
const FAST_SAMPLES_TO_RECOVER = 3

/** Hysteresis: minimal 60 detik sebelum auto-hemat boleh mati. */
export const AUTO_HEMAT_HOLD_MS = 60_000

interface NetworkInformationLike {
  saveData?: boolean
  effectiveType?: string
  downlink?: number
  rtt?: number
}

const subscribers = new Set<() => void>()

let autoHematActive = false
let autoHematSince = 0
let consecutiveFastSamples = 0
let consecutiveStalls = 0
let apiTimingListenerInstalled = false

function notify(): void {
  subscribers.forEach((fn) => {
    try {
      fn()
    } catch {
      /* subscriber yang rusak tidak boleh menghentikan detector */
    }
  })
}

function activateAutoHemat(now: number): void {
  if (autoHematActive) {
    consecutiveFastSamples = 0
    return
  }
  autoHematActive = true
  autoHematSince = now
  consecutiveFastSamples = 0
  notify()
}

/**
 * Preferensi kualitas jaringan tersimpan. `undefined` storage → `auto`.
 */
export function getNetworkQualityPref(): NetworkQuality {
  try {
    return getReaderSettings().networkQuality ?? 'auto'
  } catch {
    return 'auto'
  }
}

/** Sinyal statis lambat dari Network Information API (saveData/2G/downlink/rtt). */
function isStaticallySlow(): boolean {
  if (typeof navigator === 'undefined') return false
  const c = (navigator as Navigator & { connection?: NetworkInformationLike }).connection
  if (!c) return false
  if (c.saveData === true) return true
  if (c.effectiveType && SLOW_EFFECTIVE_TYPES.has(c.effectiveType)) return true
  if (typeof c.downlink === 'number' && c.downlink > 0 && c.downlink < SLOW_DOWNLINK_MBPS) {
    return true
  }
  if (typeof c.rtt === 'number' && c.rtt > SLOW_RTT_MS) return true
  return false
}

/** Setiap sampel cepat bisa memulihkan auto-hemat — tapi hanya setelah hold. */
function recordFastSample(now: number): void {
  if (!autoHematActive) return
  if (now - autoHematSince < AUTO_HEMAT_HOLD_MS) return
  consecutiveFastSamples += 1
  if (consecutiveFastSamples >= FAST_SAMPLES_TO_RECOVER) {
    autoHematActive = false
    autoHematSince = 0
    consecutiveFastSamples = 0
    consecutiveStalls = 0
    notify()
  }
}

/** Ambil nilai EWMA settle yang dipakai imgQueue (tanpa impor siklik). */
function imageEwmaMs(): number | null {
  // imgQueue adalah pemilik EWMA; networkMode menyimpan salinan ringan dari
  // hasil yang diumpan lewat recordEmpiricalImageSettle() supaya modul ini
  // tidak bergantung pada internal imgQueue.
  return ewmaImageSettleMs
}
let ewmaImageSettleMs: number | null = null

/**
 * Apakah reader saat ini harus memakai jalur hemat (tier=lite, satu request)?
 */
export function isEffectiveHemat(): boolean {
  const pref = getNetworkQualityPref()
  if (pref === 'hemat') return true
  if (pref === 'hd') return false
  if (isStaticallySlow()) return true
  return autoHematActive
}

/** Auto-hemat aktif HANYA pada preferensi `auto` (bukan paksaan user). */
export function isAutoHematActive(): boolean {
  return getNetworkQualityPref() === 'auto' && autoHematActive
}

/** Dengar perubahan status jaringan (banner / ComicImage). Return = unsubscribe. */
export function subscribeNetworkMode(fn: () => void): () => void {
  subscribers.add(fn)
  return () => subscribers.delete(fn)
}

/** Catat waktu settle satu gambar; EWMA > 2,5 dtk memicu auto-hemat. */
export function recordEmpiricalImageSettle(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return
  const now = Date.now()
  // EWMA ringan, bobot 0.25 untuk sampel terbaru.
  ewmaImageSettleMs = ewmaImageSettleMs === null
    ? ms
    : ewmaImageSettleMs + 0.25 * (ms - ewmaImageSettleMs)
  if (getNetworkQualityPref() !== 'auto') return
  if (imageEwmaMs() !== null && imageEwmaMs()! > EWMA_HEMAT_MS) {
    activateAutoHemat(now)
    return
  }
  if (ms < FAST_SAMPLE_MS) recordFastSample(now)
}

/** Catat stall/timeout. Dua kejadian beruntun memicu auto-hemat. */
export function recordEmpiricalStall(): void {
  const now = Date.now()
  consecutiveStalls += 1
  if (getNetworkQualityPref() === 'auto' && consecutiveStalls >= STALL_HEMAT_COUNT) {
    activateAutoHemat(now)
  }
}

/**
 * Catat timing permintaan API. `timedOut` dihitung sebagai stall;
 * >2 detik dengan pref `auto` memicu auto-hemat; sukses <400ms = sampel cepat.
 */
export function recordEmpiricalApiTiming(ms: number, ok: boolean, timedOut = false): void {
  const now = Date.now()
  if (timedOut) {
    recordEmpiricalStall()
    return
  }
  if (!ok) return
  if (!Number.isFinite(ms) || ms < 0) return
  if (getNetworkQualityPref() !== 'auto') return
  if (ms > API_HEMAT_MS) {
    activateAutoHemat(now)
  } else if (ms < FAST_SAMPLE_MS) {
    recordFastSample(now)
  }
}

/** Pasang listener `'komik:api-timing'` sekali (idempoten). */
function ensureApiTimingListener(): void {
  if (apiTimingListenerInstalled || typeof window === 'undefined') return
  if (typeof window.addEventListener !== 'function') return
  apiTimingListenerInstalled = true
  window.addEventListener('komik:api-timing', (event: Event) => {
    const detail = (event as CustomEvent<{
      ms?: number
      durationMs?: number
      ok?: boolean
      timedOut?: boolean
    }>).detail
    const ms = typeof detail?.ms === 'number' ? detail.ms : detail?.durationMs
    if (typeof ms !== 'number') return
    recordEmpiricalApiTiming(ms, detail?.ok !== false, detail?.timedOut === true)
  })
}

ensureApiTimingListener()

/** Reset seluruh state detector — untuk unit test antar kasus. */
export function resetNetworkModeForTest(): void {
  autoHematActive = false
  autoHematSince = 0
  consecutiveFastSamples = 0
  consecutiveStalls = 0
  ewmaImageSettleMs = null
  notify()
}
