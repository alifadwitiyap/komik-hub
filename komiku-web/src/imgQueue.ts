/**
 * Antrean muat gambar HALAMAN (khusus reader; cover di halaman lain tidak
 * lewat sini).
 *
 * Kenapa modul ini ada — terukur di 400 kbps, bukan dugaan: saat reader
 * dibuka, IntersectionObserver melepas halaman 1 DAN 3 halaman berikutnya
 * hampir bersamaan (detik 5,58 vs 5,61). Keempatnya berbagi bandwidth yang
 * sama, jadi 538 KB tetangga ikut berebut dengan 71,8 KB halaman yang SEDANG
 * DILIHAT — halaman 1 baru selesai di detik 11,6 padahal sendirian butuh
 * ~1,4 detik. Inilah "lemot"-nya yang user rasakan.
 *
 * Aturan yang dipaksakan di sini:
 * 1. Halaman EAGER (halaman pertama chapter) tidak pernah antre.
 * 2. Selama halaman eager masih memuat, halaman lain MENUNGGU. Byte yang
 *    datang harus byte yang berguna sekarang.
 * 3. Sesudah itu paling banyak 2 permintaan bersamaan — atau 1 kalau koneksi
 *    terbukti lambat (Save-Data/2G, atau gambar yang baru selesai butuh
 *    >2,5 detik). Adaptif, bukan menebak dari tipe koneksi saja.
 *
 * Konsekuensi yang disengaja: scroll sangat cepat bisa membuat halaman yang
 * belum termuat menunggu lebih lama daripada browser biasa. Itu pilihan sadar
 * — halaman yang sedang dibaca tidak boleh kalah rebutan.
 */

import { slowLink } from './imgUrl'
import {
  recordEmpiricalImageSettle,
  recordEmpiricalStall,
} from './networkMode'

/** Dianggap "lambat" kalau satu gambar butuh lebih dari ini. */
const SLOW_SETTLE_MS = 2500
/** Permintaan bersamaan pada koneksi normal (belum ada bukti kecepatan). */
const CAP_NORMAL = 2
/** Permintaan bersamaan pada koneksi lambat. */
const CAP_SLOW = 1
/**
 * Permintaan bersamaan setelah gambar pertama terbukti cepat (<250ms) dan
 * koneksi tidak lambat. Wi-Fi/4G/5G atau gambar yang sudah di-cache SW
 * sekarang bisa memuat 6 slot sekaligus — tidak lagi dicekik 2 slot.
 */
const CAP_FAST = 6
/**
 * Batas atas dianggap cepat; di bawah ini antrean membuka CAP_FAST.
 * 600ms = 4G/Wi-Fi normal; 250ms terlalu ketat sehingga mayoritas panel
 * sehat tidak pernah menaikkan antrean ke 6 slot.
 */
const FAST_SETTLE_MS = 600
/** Ambang lag untuk draft-first: 1200ms, bukan 400 — 450..1000ms itu HD
 *  normal di 4G, bukan alasan memutar draft buram lebih dulu. */
const LAG_SETTLE_MS = 1200
/** After an image error, keep the queue narrow for this long. */
const ERROR_COOLDOWN_MS = 15_000
/** Panel-0 may hold the eager slot this long before it is auto-demoted. */
export const EAGER_WATCHDOG_MS = 10_000
/** Same watchdog on a proven/signalised slow link. */
export const EAGER_WATCHDOG_SLOW_MS = 16_000

interface Waiter {
  seq: number
  /** 2 = dekat viewport, 1 = normal. */
  priority: 1 | 2
  onReady: () => void
  /** false = masih di antrean, true = slot sudah diberikan. */
  granted: boolean
  /** true = URL Direct CDN (tidak lewat VPS) → boleh pakai jalur cepat. */
  directCdn?: boolean
}

let eagerActive = 0
let otherActive = 0
let hdActive = 0
let seq = 0
/**
 * Estimasi waktu settle memakai EWMA 4 sampel, BUKAN satu sampel terakhir.
 * Satu gambar 40ms dari cache memory tidak boleh langsung membuka 6 slot
 * saat jaringan sedang lambat (single-sample thrashing), dan satu gambar
 * 3 detik tidak boleh mengunci antrean selamanya setelah koneksi membaik.
 */
const SETTLE_SAMPLES = 4
/** Sampel <30ms berasal dari cache memory → bukan bukti kecepatan jaringan. */
const MEMORY_CACHE_MS = 30
const settleSamples: number[] = []
/** Rata-rata ter-smoothing dari sampel yang ada; null = belum ada bukti. */
let ewmaSettleMs: number | null = null
let errorCooldownUntil = 0
/** Mode lag diaktifkan manual (lonjakan lag tiba-tiba) — lihat markPendingSlow. */
let pendingSlow = false
/** Active panel-0 watchdog timers; resetImageQueue() clears all of them. */
const eagerWatchdogs = new Set<ReturnType<typeof setTimeout>>()
const waiters: Waiter[] = []
/** Idle subscribers — dipanggil sekali setiap kali antrean drain ke idle. */
const idleSubscribers = new Set<() => void>()
let wasIdle = true
interface HdWaiter {
  seq: number
  /** true = panel di dekat viewport, boleh mendahului waiter latar belakang. */
  near: boolean
  onReady: () => void
  granted: boolean
}
const hdWaiters: HdWaiter[] = []

function cap(): number {
  if (slowLink()) return CAP_SLOW
  if (ewmaSettleMs !== null && ewmaSettleMs > SLOW_SETTLE_MS) return CAP_SLOW
  // A recent image error means the CDN may be rate-limiting or flaky; keep
  // the queue narrow until the cooldown expires.
  if (errorCooldownUntil > Date.now()) return CAP_NORMAL
  // Bukti empiris dari beberapa gambar cepat → buka antrean lebar. Default
  // (null / 600..2500ms) sengaja tetap CAP_NORMAL supaya test lama identik.
  if (ewmaSettleMs !== null && ewmaSettleMs < FAST_SETTLE_MS) return CAP_FAST
  return CAP_NORMAL
}

/** Batas slot untuk satu waiter; Direct CDN punya jalur sendiri (tanpa VPS). */
function capFor(w: Waiter): number {
  if (w.directCdn && !slowLink() && !isLagMode()) return CAP_FAST
  return cap()
}

/** Ada slot antrean yang aktif atau menunggu? */
export function isQueueIdle(): boolean {
  return eagerActive === 0 && otherActive === 0 && waiters.length === 0
}

/**
 * Dengar transisi antrean ke idle. Callback dipanggil sekali per transisi
 * (idle → aktif → idle), bukan setiap kali pump() dijalankan.
 */
export function onQueueIdle(cb: () => void): () => void {
  idleSubscribers.add(cb)
  return () => idleSubscribers.delete(cb)
}

function notifyIdleIfNeeded(): void {
  const idle = isQueueIdle()
  if (idle === wasIdle) return
  wasIdle = idle
  if (!idle) return
  idleSubscribers.forEach((fn) => {
    try {
      fn()
    } catch {
      /* subscriber rusak jangan menghentikan antrean */
    }
  })
}

/** Beri slot ke sebanyak mungkin penunggu yang boleh jalan sekarang. */
function pump(): void {
  pumpInner()
  notifyIdleIfNeeded()
}

function pumpInner(): void {
  // Halaman eager masih memuat. Jalur lambat/lag: Panel 0 eksklusif — jangan
  // kirim byte lain ke jalur yang sama. Jalur cepat: SATU panel near-viewport
  // boleh menumpang lewat multiplexing HTTP/2-3 tanpa mencuri prioritas Panel 0.
  if (eagerActive > 0) {
    if (slowLink() || isLagMode()) return
    if (otherActive < 1) {
      const i = waiters.findIndex((w) => w.priority === 2)
      if (i >= 0) {
        const [w] = waiters.splice(i, 1)
        w.granted = true
        otherActive += 1
        w.onReady()
      }
    }
    return
  }
  // Upgrade HD untuk panel yang sedang/akan dibaca lebih penting daripada
  // prefetch latar belakang — TAPI masih kalah dari slot near-viewport (2)
  // maupun eager (0). Yang jauh (`near === false`) tetap memakai blok bawah.
  if (
    !waiters.some((w) => w.priority === 2) &&
    hdWaiters.some((w) => w.near)
  ) {
    while (
      hdWaiters.some((w) => w.near) &&
      otherActive + hdActive < (isLagMode() ? 2 : cap())
    ) {
      let pick = -1
      for (let i = 0; i < hdWaiters.length; i++) {
        if (!hdWaiters[i].near) continue
        if (pick === -1 || hdWaiters[i].seq < hdWaiters[pick].seq) pick = i
      }
      const [w] = hdWaiters.splice(pick, 1)
      w.granted = true
      hdActive += 1
      w.onReady()
    }
  }
  while (waiters.length > 0) {
    // Marathon memuat banyak chapter sekaligus: tanpa ini halaman yang
    // diprefetch lebih dulu menyita slot sementara panel yang sedang dibaca
    // masih menunggu. Dekat viewport (2) didahulukan; seq jaga urutan antrean
    // di kelas yang sama. Waiter Direct CDN punya batas sendiri (CAP_FAST),
    // jadi cari kandidat pertama yang MASIH boleh jalan, bukan berhenti di
    // waiter berprioritas tertinggi yang kebetulan sudah kena cap.
    let pick = -1
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i]
      if (otherActive >= capFor(w)) continue
      if (pick === -1) {
        pick = i
        continue
      }
      const a = w
      const b = waiters[pick]
      if (a.priority > b.priority || (a.priority === b.priority && a.seq < b.seq)) pick = i
    }
    if (pick === -1) break
    const [w] = waiters.splice(pick, 1)
    w.granted = true
    otherActive += 1
    w.onReady()
  }
  // HD (draft → upgrade) hanya berjalan saat tidak ada lagi slot baca panel
  // yang menganggur — upgrade latar belakang tidak boleh mencuri bandwidth
  // dari halaman yang belum dibaca.
  if (eagerActive === 0 && waiters.length === 0) {
    while (hdWaiters.length > 0 && otherActive + hdActive < (isLagMode() ? 1 : cap())) {
      const pick = hdWaiters.reduce((best, w, i) =>
        w.seq < hdWaiters[best].seq ? i : best, 0)
      const [w] = hdWaiters.splice(pick, 1)
      w.granted = true
      hdActive += 1
      w.onReady()
    }
  }
}

/**
 * Minta izin mulai memuat satu gambar.
 *
 * @param priority 0 = eager (langsung), 2 = dekat viewport (didahulukan),
 *                 1 = normal (FIFO). Urutan antrean: 2 sebelum 1, dengan seq
 *                 sebagai tie-break agar tidak membalik urutan dalam kelas.
 * @param onReady dipanggil saat boleh memasang `src` (langsung, atau nanti)
 * @returns fungsi pembatalan/pelepasan yang IDEMPOTEN: aman dipanggil dari
 *          pembersihan efek React maupun dari handler `onLoad`/`onError`.
 */
export function acquireImageSlot(
  priority: 0 | 1 | 2,
  onReady: () => void,
  opts?: { directCdn?: boolean; onTimeout?: () => void },
): () => void {
  if (priority === 0) {
    eagerActive += 1
    onReady()
    let done = false
    let demoted = false
    const watchdogDelay = slowLink() ? EAGER_WATCHDOG_SLOW_MS : EAGER_WATCHDOG_MS
    const watchdog = setTimeout(() => {
      eagerWatchdogs.delete(watchdog)
      if (done || demoted) return
      // Hung panel-0 must not hold every other panel hostage. Drop its eager
      // slot once, mark slow so following panels use the draft-first path,
      // and pump immediately so queued waiters can start.
      demoted = true
      eagerActive = Math.max(0, eagerActive - 1)
      markPendingSlow()
      recordImageError()
      opts?.onTimeout?.()
      pump()
    }, watchdogDelay)
    eagerWatchdogs.add(watchdog)
    return () => {
      if (done) return
      done = true
      eagerWatchdogs.delete(watchdog)
      clearTimeout(watchdog)
      // The watchdog already released this eager slot; release() stays
      // idempotent and must not decrement eagerActive a second time.
      if (demoted) return
      demoted = true
      eagerActive = Math.max(0, eagerActive - 1)
      pump()
    }
  }

  const w: Waiter = {
    seq: seq++,
    priority: priority === 2 ? 2 : 1,
    onReady,
    granted: false,
    directCdn: !!opts?.directCdn,
  }
  waiters.push(w)
  pump()

  let done = false
  return () => {
    if (done) return
    done = true
    if (w.granted) {
      otherActive = Math.max(0, otherActive - 1)
      pump()
      return
    }
    const i = waiters.indexOf(w)
    if (i >= 0) waiters.splice(i, 1)
  }
}

/**
 * Mode lag: koneksi lambat (slowLink), atau flag pendingSlow (lonjakan lag
 * tiba-tiba), atau gambar sebelumnya settle > 1200ms. Dipakai menentukan kapan
 * draft readable (layer 2) diaktifkan sebelum HD.
 */
export function isLagMode(): boolean {
  if (slowLink()) return true
  if (pendingSlow) return true
  if (ewmaSettleMs !== null && ewmaSettleMs > LAG_SETTLE_MS) return true
  return false
}

/**
 * Tandai mode lag: dipanggil saat HD belum `shown` 300ms setelah mulai —
 * lonjakan lag. Setel `pendingSlow = true` supaya draft diputar paralel.
 */
export function markPendingSlow(): void {
  pendingSlow = true
}

/**
 * Minta izin upgrade HD (draft → HD) di latar belakang. Low-priority: hanya
 * dipompa saat tidak ada eager/waiter aktif dan masih ada slot. Mengembalikan
 * fungsi pembatalan idempoten (sama seperti acquireImageSlot).
 */
export function acquireHdUpgradeSlot(
  onReady: () => void,
  nearViewport = false,
): () => void {
  const w: HdWaiter = { seq: seq++, near: nearViewport, onReady, granted: false }
  hdWaiters.push(w)
  pump()

  let done = false
  return () => {
    if (done) return
    done = true
    if (w.granted) {
      hdActive = Math.max(0, hdActive - 1)
      pump()
      return
    }
    const i = hdWaiters.indexOf(w)
    if (i >= 0) hdWaiters.splice(i, 1)
  }
}

/**
 * Catat berapa lama satu gambar selesai (dipanggil ComicImage saat
 * load/error). Dipakai membuat antrean menyempit sendiri di koneksi lambat.
 */
export function recordImageSettle(ms: number, now?: number): void {
  // Feed detector jaringan: EWMA settle di sini juga dipakai networkMode.
  recordEmpiricalImageSettle(ms)
  // Sampel <30ms dari cache memory di-cap ke 30ms supaya satu gambar cached
  // tidak membuka CAP_FAST di tengah koneksi lambat (bobotsnya dibatasi).
  const sample = ms < MEMORY_CACHE_MS ? MEMORY_CACHE_MS : ms
  settleSamples.push(sample)
  if (settleSamples.length > SETTLE_SAMPLES) settleSamples.shift()
  // EWMA ringan: bobot eksponensial 2/(n+1) untuk sampel terbaru
  // (0.4..1.0 untuk jendela 1–4 sampel), dihitung ulang tiap kedatangan.
  const alpha = 2 / (settleSamples.length + 1)
  ewmaSettleMs = settleSamples.reduce(
    (avg, value) => avg === null ? value : avg + alpha * (value - avg),
    null as number | null,
  )
  if (ewmaSettleMs !== null && ewmaSettleMs < 600) pendingSlow = false
  if (errorCooldownUntil !== 0 && errorCooldownUntil <= (now ?? Date.now())) {
    errorCooldownUntil = 0
  }
  pump()
}

/**
 * Catat kegagalan gambar (error jaringan / 429 / 502). Selama 15 detik
 * berikutnya antrean dibatasi CAP_NORMAL (atau CAP_SLOW pada slowLink)
 * supaya tidak membanjiri CDN yang sedang sensitif.
 */
export function recordImageError(now?: number): void {
  errorCooldownUntil = (now ?? Date.now()) + ERROR_COOLDOWN_MS
  // Error gambar = stall/timeout dari sudut pandang detector jaringan.
  recordEmpiricalStall()
  pump()
}

/** Reset state antrean — untuk unit test / pindah halaman penuh. */
export function resetImageQueue(): void {
  eagerWatchdogs.forEach((timer) => clearTimeout(timer))
  eagerWatchdogs.clear()
  waiters.length = 0
  hdWaiters.length = 0
  eagerActive = 0
  otherActive = 0
  hdActive = 0
  settleSamples.length = 0
  ewmaSettleMs = null
  errorCooldownUntil = 0
  pendingSlow = false
  wasIdle = true
}
