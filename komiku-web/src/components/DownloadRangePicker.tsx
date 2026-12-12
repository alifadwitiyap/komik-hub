import { useCallback, useState } from 'react'
import type { ReactNode } from 'react'
import { BATCH_MAX } from '../downloadBatch'

/**
 * Range picker 2-tap (parity Komiku+ v2.3.0): tap dua baris mana pun —
 * semua chapter di ANTARA keduanya (inklusif, menurut URUTAN TAMPIL) jadi
 * terpilih. Urutan tap bebas; yang penting ujung rentangnya. TANPA centang 1-1.
 *
 * Logika murni + hook hidup di file terpisah supaya bisa dipakai halaman lain
 * (Series legacy) dan diuji tanpa React/DOM.
 */

/** Maksimal chapter per range/batch (spek user: 30). */
export const RANGE_MAX = BATCH_MAX

export interface RangeAnchor {
  /** index baris anchor awal (null = belum ada anchor) */
  start: number | null
  /** index baris anchor akhir (null = baru satu anchor) */
  end: number | null
}

export const EMPTY_RANGE: RangeAnchor = { start: null, end: null }

/** Ambang gerak (px) untuk membedakan tap nyata vs geser/scroll pada sentuhan mobile. */
export const OUTSIDE_TAP_MAX_MOVE_PX = 10

/**
 * Apakah pasangan pointerdown → pointerup layak dianggap tap di luar daftar
 * (bukan geser/scroll)? Murni — dipakai kedua halaman detail dan diuji langsung.
 */
export function isOutsideTapGesture(
  down: { x: number; y: number; pointerId: number; outside: boolean } | null,
  up: { x: number; y: number; pointerId: number; outside: boolean },
): boolean {
  if (!down || !down.outside || !up.outside) return false
  if (down.pointerId !== up.pointerId) return false
  return Math.hypot(up.x - down.x, up.y - down.y) < OUTSIDE_TAP_MAX_MOVE_PX
}

/**
 * Petakan ulang anchor rentang saat urutan daftar chapter dibalik
 * (Terbaru ↔ Ch. 1) supaya seleksi chapter yang sedang berjalan tidak hilang.
 */
export function flipRangeAnchor(state: RangeAnchor, length: number): RangeAnchor {
  if (length <= 0) return EMPTY_RANGE
  const flip = (idx: number | null): number | null =>
    idx === null ? null : idx >= 0 && idx < length ? length - 1 - idx : null
  return { start: flip(state.start), end: flip(state.end) }
}

/** Tap berikutnya: anchor pertama → anchor kedua → ketiga → mulai lagi. */
export function rangeTap(state: RangeAnchor, index: number): RangeAnchor {
  if (state.start === null) return { start: index, end: null }
  if (state.end === null) return { start: state.start, end: index }
  return { start: index, end: null }
}

export interface RangeSlice {
  /** index baris pertama yang terpilih (urutan tampil) */
  from: number
  /** index baris terakhir yang terpilih, sudah di-clamp ke RANGE_MAX */
  to: number
  /** jumlah chapter sesuai range sebelum clamp (> RANGE_MAX saat dipotong) */
  raw: number
  /** jumlah chapter yang benar-benar terpilih (<= RANGE_MAX) */
  count: number
  /** true kalau range lebih besar dari RANGE_MAX dan dipotong */
  clamped: boolean
}

/**
 * Range lengkap (dua anchor) → slice dari earliest ke latest (inklusif).
 * Dipotong ke RANGE_MAX chapter PERTAMA dari range. `length` (jumlah chapter
 * yang benar-benar tersedia) opsional: kalau diberikan, rentang juga
 * di-clamp ke daftar nyata — indeks di luar daftar tidak pernah lolos
 * (sesi sebelumnya: 99 dipilih di daftar 5 → 30 diminta, 5 valid).
 * Belum lengkap / seluruhnya di luar daftar → null.
 */
export function rangeSlice(state: RangeAnchor, length?: number): RangeSlice | null {
  if (state.start === null || state.end === null) return null
  const raw = Math.abs(state.end - state.start) + 1
  const lo = Math.min(state.start, state.end)
  if (length !== undefined && (!Number.isFinite(length) || lo >= length)) return null
  const from = Math.max(0, lo)
  const room = length === undefined ? RANGE_MAX : Math.max(0, length - from)
  const count = Math.min(raw, RANGE_MAX, room)
  if (count <= 0) return null
  return { from, to: from + count - 1, raw, count, clamped: count < raw }
}

/** True kalau baris ini salah satu ujung rentang (index anchor). */
export function isAnchorIndex(state: RangeAnchor, index: number): boolean {
  return (
    (state.start !== null && index === state.start) ||
    (state.end !== null && index === state.end)
  )
}

export interface RangeSelection {
  state: RangeAnchor
  /** daftar index baris yang terpilih (sudah clamp RANGE_MAX) */
  indices: number[]
  /** jumlah chapter terpilih (0 kalau baru satu anchor) */
  count: number
  /** jumlah chapter sesuai range sebelum clamp */
  raw: number
  /** true kalau range dipotong ke RANGE_MAX chapter pertama */
  clamped: boolean
  /** true kalau baru ada satu anchor → belum bisa diunduh */
  needEnd: boolean
  select: (index: number) => void
  reset: () => void
  flip: () => void
  isAnchor: (index: number) => boolean
  inRange: (index: number) => boolean
}

/**
 * State range untuk daftar baris (urutan tampil). Dipakai dua halaman
 * series (unified + legacy) supaya perilakunya identik. `length` = jumlah
 * chapter yang tersedia di daftar saat ini (opsional; kalau diisi, seleksi
 * selalu clamp ke batas nyata).
 */
export function useRangeSelection(length?: number): RangeSelection {
  const [state, setState] = useState<RangeAnchor>(EMPTY_RANGE)
  const select = useCallback((index: number) => setState((s) => rangeTap(s, index)), [])
  const reset = useCallback(() => setState(EMPTY_RANGE), [])
  const flip = useCallback(
    () => setState((s) => (length === undefined ? EMPTY_RANGE : flipRangeAnchor(s, length))),
    [length],
  )

  const slice = rangeSlice(state, length)
  const indices =
    slice === null ? [] : Array.from({ length: slice.count }, (_, k) => slice.from + k)

  return {
    state,
    indices,
    count: slice?.count ?? 0,
    raw: slice?.raw ?? 0,
    clamped: slice?.clamped ?? false,
    needEnd: state.start !== null && state.end === null,
    select,
    reset,
    flip,
    isAnchor: (index: number) => isAnchorIndex(state, index),
    inRange: (index: number) => (slice !== null ? index >= slice.from && index <= slice.to : false),
  }
}

interface RangeSelectBarProps {
  count: number
  clamped?: boolean
  needEnd?: boolean
  busy?: boolean
  max?: number
  /** Kedua aksi unduh (cache offline + PDF), langsung terlihat. */
  onDownloadOffline: () => void
  onDownloadPdf: () => void
  /** Keluar dari mode pilih — tombol Batal di header dock (kapan pun di-scroll). */
  onCancel?: () => void
  /** Banner tamu (mis. \"Masuk untuk mengunduh\") di atas dock supaya tidak tertimpa bar tetap. */
  guestBanner?: ReactNode
  children?: ReactNode
}

/**
 * Dock aksi seleksi (Floating Action Dock): counter "N dipilih · maks 30"
 * + dua tombol langsung (Offline di perangkat ini / PDF siap diambil).
 * Disabled kalau baru satu anchor (hint "Tap chapter kedua…"); range > 30 →
 * pesan clamp eksplisit. `children` = baris progres. `busy` menonaktifkan
 * keduanya.
 */
export function RangeSelectBar({
  count,
  clamped = false,
  needEnd = false,
  busy = false,
  max = RANGE_MAX,
  onDownloadOffline,
  onDownloadPdf,
  onCancel,
  guestBanner,
  children,
}: RangeSelectBarProps) {
  // Disabled selama busy / belum dua anchor / belum ada apa pun dipilih
  // (mencegah tombol tampak aktif padahal belum ada chapter dipilih).
  const disabled = busy || needEnd || count === 0
  return (
    <div
      role="region"
      aria-label="Pilih range unduhan"
      data-range-dock
      className="range-dock fixed inset-x-3 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-30 mx-auto max-w-3xl rounded-xl border border-ink-800 bg-ink-900/95 p-2.5 shadow-lg shadow-black/40 backdrop-blur sm:inset-x-4 sm:p-3 [@media(max-height:540px)]:py-2"
    >
      {guestBanner && (
        <div className="mb-2.5 border-b border-ink-800/80 pb-2.5">{guestBanner}</div>
      )}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[12px] font-semibold tabular-nums text-ink-200" aria-live="polite" aria-atomic="true">
            {count > 0 ? (
              <>{count} chapter dipilih <span className="text-ink-400">· maks {max}</span></>
            ) : (
              <span className="text-ink-400">Belum ada chapter dipilih</span>
            )}
          </p>
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              aria-label="Batalkan mode pilih unduh"
              className="min-h-11 min-w-11 shrink-0 rounded-lg border border-ink-600 bg-ink-850 px-3 py-2 text-[11.5px] font-semibold leading-tight text-ink-200 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 hover:text-ink-100"
            >
              Batal
            </button>
          )}
        </div>
        <div className="grid w-full grid-cols-2 gap-1.5 sm:flex sm:w-auto sm:flex-wrap" role="group" aria-label="Tipe unduhan">
          <button
            type="button"
            onClick={onDownloadOffline}
            disabled={disabled}
            aria-busy={busy}
            aria-label={busy ? 'Mengunduh chapter, mohon tunggu' : `Unduh ${count} chapter untuk baca offline di aplikasi — Offline di perangkat ini`}
            title={needEnd ? 'Tap chapter kedua untuk menyelesaikan rentang' : undefined}
            className="flex min-h-11 min-w-11 flex-col items-center justify-center rounded-lg bg-brand-amber px-2.5 py-2 text-center text-[11.5px] font-semibold leading-tight text-white transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 disabled:opacity-60 disabled:cursor-not-allowed sm:px-3"
          >
            <span className="block font-bold">{busy ? 'Mengunduh…' : 'Offline di perangkat ini'}</span>
            <span className="block text-[10px] font-normal text-white/90">baca tanpa internet</span>
          </button>
          <button
            type="button"
            onClick={onDownloadPdf}
            disabled={disabled}
            aria-busy={busy}
            aria-label={busy ? 'Menyiapkan PDF, mohon tunggu' : `Unduh ${count} chapter sebagai file PDF — PDF siap diambil`}
            className="flex min-h-11 min-w-11 flex-col items-center justify-center rounded-lg border border-ink-600 bg-ink-850 px-2.5 py-2 text-center text-[11.5px] font-semibold leading-tight text-ink-100 transition-[transform,background-color,border-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 disabled:opacity-60 disabled:cursor-not-allowed sm:px-3"
          >
            <span className="block font-bold">PDF siap diambil</span>
            <span className="block text-[10px] font-normal text-ink-300">file diunduh</span>
          </button>
        </div>
      </div>

      {/* Instruksi ringkas 1 baris — berganti ke status anchor/clamp supaya tinggi dock hemat di 360px & keyboard shrink. */}
      <div className="mt-1.5 [@media(max-height:540px)]:hidden" aria-live="polite">
        {needEnd ? (
          <p className="text-[11px] font-semibold leading-4 text-ink-300">Tap chapter kedua untuk menyelesaikan rentang</p>
        ) : clamped ? (
          <p className="text-[11px] font-semibold leading-4 text-brand-amber">Maksimal {max} chapter — {max} pertama yang diambil</p>
        ) : count === 0 ? (
          <p className="text-[11px] leading-4 text-ink-400">
            Tap dua chapter (urutan bebas) — atau tap chapter yang sama dua kali.
          </p>
        ) : null}
      </div>
      {children}
    </div>
  )
}
/**
 * Hitung berapa index seleksi rentang yang tidak lagi punya item di daftar
 * sepanjang `listLength` (daftar chapter menyusut setelah seleksi, atau
 * indeks di luar batas karena data baru). Murni — dipakai halaman untuk
 * memperingatkan user alih-alih diam-diam membuang chapter.
 */
export function outOfRangeCount(indices: readonly number[], listLength: number): number {
  if (listLength <= 0) return indices.length
  let n = 0
  for (const i of indices) if (i < 0 || i >= listLength) n += 1
  return n
}
