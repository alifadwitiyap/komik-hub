/**
 * useSourceHealth — state pill source-health di TopBar.
 *
 * Satu state + SATU setInterval 30 detik untuk SELURUH aplikasi: TopBar badge
 * dan SourceHealthPanel (sheet) keduanya berlangganan store modul yang sama.
 * Sebelum ini tiap consumer punya state+interval sendiri → membuka sheet
 * menjalankan dua probe paralel tiap 30 detik.
 *
 * GET /api/unified/health saat konsumen pertama mount, lalu poll tiap 30 detik;
 * interval dijeda selama tab disembunyikan dan probe langsung jalan lagi saat
 * tab kembali terlihat (kontrak plan source-health-badge.md, risk 1).
 *
 * Disiplin sama dengan useNotifications: satu AbortController per request,
 * di-abort saat request lebih baru menimpa, dan TIDAK ada update setelah
 * consumer terakhir unmount.
 *
 * Kegagalan (endpoint belum di-integrasikan lane server → 404, atau jaringan
 * mati) TIDAK menghapus baris terakhir: state jadi `stale` supaya pill tetap
 * tampil dengan angka terakhir yang diketahui (risk 4).
 */

import { useCallback, useSyncExternalStore } from 'react'
import { unifiedApi } from '../api'
import type { SourceHealthRow } from '../types'

const POLL_MS = 30_000

/** `loading` = belum pernah ada balasan, `live` = balasan sukses terakhir,
 *  `stale` = balasan terakhir diketahui, pemeriksaan terbaru gagal. */
export type HealthStatus = 'loading' | 'live' | 'stale'

export interface SourceHealthState {
  rows: SourceHealthRow[]
  healthy: number
  total: number
  checkedAtMs: number | null
  status: HealthStatus
  /** true HANYA saat probe manual (force=1) berjalan — dipakai UI sweep. */
  probing: boolean
  /** paksa probe ulang sekarang (mis. setelah tab kembali fokus). */
  refresh: () => void
}

type StoreState = Omit<SourceHealthState, 'refresh'>

const INITIAL: StoreState = {
  rows: [],
  healthy: 0,
  total: 0,
  checkedAtMs: null,
  status: 'loading',
  probing: false,
}

/* ------------------------------------------------------------------ *
 * Store modul — satu-satunya sumber kebenaran untuk health.           *
 * ------------------------------------------------------------------ */

let state: StoreState = INITIAL
const listeners = new Set<() => void>()
let subscriberCount = 0
const inFlight: { current: AbortController | null } = { current: null }
const mounted = {
  get current() {
    return subscriberCount > 0
  },
}
let timer: ReturnType<typeof setInterval> | null = null
let visibilityBound = false

function emit(): void {
  for (const listener of listeners) listener()
}

function update(patch: Partial<StoreState>): void {
  state = { ...state, ...patch }
  emit()
}

function onVisibilityChange(): void {
  // Probe langsung sekali saat tab kembali terlihat; jangan tunggu sisa timer.
  if (document.visibilityState === 'visible') void load()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  subscriberCount += 1

  if (subscriberCount === 1) {
    // Konsumen pertama: satu fetch awal + SATU interval untuk semuanya.
    void load()
    timer = setInterval(() => {
      if (document.visibilityState === 'hidden') return
      void load()
    }, POLL_MS)
    if (!visibilityBound) {
      document.addEventListener('visibilitychange', onVisibilityChange)
      visibilityBound = true
    }
  }

  return () => {
    listeners.delete(listener)
    subscriberCount -= 1
    if (subscriberCount !== 0) return

    // Konsumen terakhir: hentikan probe & timer, dan batalkan request yang
    // sedang berjalan supaya tidak ada setState tersisa.
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    document.removeEventListener('visibilitychange', onVisibilityChange)
    visibilityBound = false
    inFlight.current?.abort()
    inFlight.current = null
  }
}

function getSnapshot(): StoreState {
  return state
}

async function load(force = false): Promise<void> {
  inFlight.current?.abort()
  const ctrl = new AbortController()
  inFlight.current = ctrl
  // Poll/visibilitychange TIDAK menyalakan animasi — hanya klik Cek ulang.
  if (force && mounted.current && inFlight.current === ctrl && !ctrl.signal.aborted) {
    update({ probing: true })
  }
  try {
    const data = await unifiedApi.health(ctrl.signal, force)
    if (!mounted.current || ctrl.signal.aborted) return
    const rows = Array.isArray(data.sources) ? data.sources : []
    // total/healthy dipercaya dari server; kalau absen, hitung dari baris.
    const healthy =
      typeof data.healthy === 'number' ? data.healthy : rows.filter((r) => r.ok).length
    const total = typeof data.total === 'number' ? data.total : rows.length
    update({
      rows,
      healthy,
      total,
      checkedAtMs: data.checked_at_ms ?? null,
      status: 'live',
    })
  } catch {
    // 404 (endpoint belum ada) / offline: jumlah terakhir dipertahankan.
    if (!mounted.current || ctrl.signal.aborted) return
    update({ status: 'stale' })
  } finally {
    // Klik cepat berturut-turut: hanya controller terakhir yang boleh
    // mematikan probing; request lama yang di-abort tidak ikut menimpa.
    if (mounted.current && inFlight.current === ctrl) {
      update({ probing: false })
    }
  }
}

/** refresh MANUAL (tombol "periksa ulang") → force=1: lewati cache server,
 *  jadi user benar-benar dapat hasil probe baru, bukan stale ≤30s. */
function refresh(): void {
  void load(true)
}

export function useSourceHealth(): SourceHealthState {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const stableRefresh = useCallback(() => refresh(), [])
  return { ...snapshot, refresh: stableRefresh }
}
