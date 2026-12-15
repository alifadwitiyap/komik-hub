/**
 * chapterOffline — persists chapter images into Service Worker Cache Storage
 * using the same-origin `/img/p.webp` proxy URLs displayed by the reader.
 *
 * Manual downloads (`downloadChapterImages`) and opportunistic active-chapter
 * buffering (`startActiveChapterBuffer`) both send `X-Komik-Offline-Save: 1`
 * and verify image magic bytes plus truthful `X-Komiku-Cached: 1` SW
 * acknowledgments so quota/network failures are never reported as persisted.
 */

import { isQueueIdle, onQueueIdle } from './imgQueue'
import { imgLiteSrc, isProxyable, pickOfflineImageUrl } from './imgUrl'
import { isEffectiveHemat, subscribeNetworkMode } from './networkMode'
import type { NetworkQuality } from './readerSettings'

export interface OfflineDownloadResult {
  /** Number of pages confirmed persisted (one optimal URL per page). */
  ok: number
  /** Number of pages that failed validation, network fetch, or SW persistence. */
  fail: number
}

export interface DownloadChapterOptions {
  /** Compatibility seam retained for older callers; one optimal URL is always used. */
  widths?: readonly number[]
  /** Require explicit `X-Komiku-Cached: 1` ack from the SW on same-origin proxy saves. */
  requireCacheAck?: boolean
  /** Max concurrent page saves per batch (clamped to 1..2). */
  concurrency?: number
  /** Prefer lite 480w variant (used when reader is in hemat/data-saving mode). */
  preferLite?: boolean
  /** Per-page settlement callback with 0-based index into `images`. */
  onPageResult?: (index: number, ok: boolean) => void
}

export interface ActiveChapterBufferOptions {
  chapterKey: string
  source?: string | null
  images: readonly string[]
  /** Returns the 0-based index of the currently visible page. */
  getActiveIndex: () => number
  /**
   * Returns true once the visible page and its predictive window
   * `[activeIndex .. min(activeIndex + 5, total - 1)]` have settled.
   */
  isPriorityWindowSettled?: (activeIndex: number, priorityEnd: number) => boolean
  prefetchMode?: 'hemat' | 'seimbang' | 'siapkan'
  networkQuality?: NetworkQuality
  forceHd?: boolean
  signal?: AbortSignal
  /** Max pages fetched per background step (default 1, clamped 1..2). */
  concurrency?: number
  /** Idle settle delay before starting a background step (ms). */
  idleDelayMs?: number
  /** Injectable backoff calculator for deterministic testing. */
  backoffFn?: (attempt: number) => number
  /** Injectable queue-idle probe (defaults to `imgQueue.isQueueIdle`). */
  isQueueIdleFn?: () => boolean
  /** Injectable queue-idle subscriber (defaults to `imgQueue.onQueueIdle`). */
  onQueueIdleFn?: (cb: () => void) => () => void
  /** Invoked whenever a page is truthfully persisted into Cache Storage. */
  onPageBuffered?: (index: number) => void
}

export interface ActiveChapterBufferHandle {
  /** Re-evaluate readiness after scroll or priority-window settlement. */
  kick: () => void
  /** Abort any in-flight save and detach all listeners/timers. */
  stop: () => void
}

/** Max parallel page saves for manual download (1 `/img` request per page). */
const CONCURRENCY = 2
const PREDICTIVE_WINDOW_AHEAD = 5
const DEFAULT_IDLE_DELAY_MS = 200
const HEMAT_IDLE_DELAY_MS = 600
const BACKOFF_BASE_MS = 1000
const BACKOFF_MAX_MS = 30_000
const MAX_TRACKED_CHAPTER_SCOPES = 64

/** Persisted 0-based page indices keyed by `${chapterKey}::${source}`. */
const persistedPagesByScope = new Map<string, Set<number>>()

export function chapterBufferScopeKey(chapterKey: string, source?: string | null): string {
  return `${chapterKey}::${source ?? ''}`
}

function getOrCreateScopeSet(scopeKey: string): Set<number> {
  let set = persistedPagesByScope.get(scopeKey)
  if (set) {
    // Refresh insertion order for simple LRU bounding.
    persistedPagesByScope.delete(scopeKey)
    persistedPagesByScope.set(scopeKey, set)
    return set
  }
  set = new Set<number>()
  persistedPagesByScope.set(scopeKey, set)
  while (persistedPagesByScope.size > MAX_TRACKED_CHAPTER_SCOPES) {
    const oldest = persistedPagesByScope.keys().next().value
    if (oldest === undefined) break
    persistedPagesByScope.delete(oldest)
  }
  return set
}

/** Return the set of 0-based page indices already persisted for `(chapterKey, source)`. */
export function getBufferedPages(
  chapterKey: string,
  source?: string | null,
): ReadonlySet<number> {
  return persistedPagesByScope.get(chapterBufferScopeKey(chapterKey, source)) ?? new Set<number>()
}

/** Record truthfully persisted page indices for `(chapterKey, source)`. */
export function markChapterPagesPersisted(
  chapterKey: string,
  source: string | null | undefined,
  indices: Iterable<number>,
): void {
  if (!chapterKey) return
  const set = getOrCreateScopeSet(chapterBufferScopeKey(chapterKey, source))
  for (const idx of indices) {
    if (Number.isInteger(idx) && idx >= 0) set.add(idx)
  }
}

/** Clear module-level persistence ledger (for unit tests). */
export function resetActiveChapterBufferLedgerForTest(): void {
  persistedPagesByScope.clear()
}

/** True when the browser/OS explicitly signals metered Save-Data mode. */
export function isSaveDataEnabled(): boolean {
  if (typeof navigator === 'undefined') return false
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
  return conn?.saveData === true
}

/** Exponential backoff with jitter (`0.75x..1.25x`), capped at 30 seconds. */
export function computeBufferBackoffMs(attempt: number, rng: () => number = Math.random): number {
  const safeAttempt = Math.max(0, Math.floor(attempt))
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** safeAttempt)
  const jitterFactor = 0.75 + Math.min(1, Math.max(0, rng())) * 0.5
  return Math.round(base * jitterFactor)
}

/**
 * Validate image magic bytes (JPEG, PNG, GIF8, WebP, AVIF/HEIC/MP4 ftyp).
 * Rejects 0-byte, truncated (< 12 bytes), or HTML error responses behind HTTP 200.
 */
export function isImageBytes(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 12) return false
  const b = new Uint8Array(buf, 0, 12)
  const eq = (a: number[], offset = 0) => a.every((v, i) => b[offset + i] === v)
  if (eq([0xff, 0xd8, 0xff])) return true // JPEG
  if (eq([0x89, 0x50, 0x4e, 0x47])) return true // PNG
  if (eq([0x47, 0x49, 0x46, 0x38])) return true // GIF8
  if (eq([0x52, 0x49, 0x46, 0x46]) && eq([0x57, 0x45, 0x42, 0x50], 8)) return true // WebP
  if (eq([0x66, 0x74, 0x79, 0x70], 4)) return true // AVIF/HEIC/MP4 ftyp
  return false
}

/** Combine caller signal with a 15s per-fetch timeout. */
function composeSignal(signal?: AbortSignal): AbortSignal {
  const canAny = typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
  if (canAny) {
    return AbortSignal.any(signal ? [signal, AbortSignal.timeout(15_000)] : [AbortSignal.timeout(15_000)])
  }
  return signal ?? AbortSignal.timeout(15_000)
}

function isSameOriginProxyUrl(url: string): boolean {
  return url.startsWith('/img?') || url.startsWith('/img/p.webp?')
}

function hasActiveServiceWorker(): boolean {
  return typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller)
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false
}

/** Select one optimal same-origin proxy URL per page (matching reader & SW cache). */
export function offlineImageUrl(raw: string, preferLite = false): string {
  if (!raw) return ''
  if ((preferLite || isEffectiveHemat()) && isProxyable(raw)) return imgLiteSrc(raw, 480)
  return pickOfflineImageUrl(raw)
}

/**
 * Fetch one optimal URL with `X-Komik-Offline-Save: 1`.
 * Returns true only when bytes are a valid image AND the Service Worker
 * truthfully acknowledged persistence (`X-Komiku-Cached: 1` when required or SW-controlled).
 */
export async function cachePage(
  raw: string,
  signal?: AbortSignal,
  opts?: { requireCacheAck?: boolean; preferLite?: boolean },
): Promise<boolean> {
  const url = offlineImageUrl(raw, opts?.preferLite)
  if (!url) return false
  try {
    const headers = { 'Cache-Control': 'no-cache', 'X-Komik-Offline-Save': '1' }
    const res = await fetch(url, { cache: 'no-cache', signal: composeSignal(signal), headers })
    const cachedHeader = res.headers.get('x-komiku-cached')
    if (cachedHeader === '0') return false
    const mustAck = (opts?.requireCacheAck === true || hasActiveServiceWorker()) && isSameOriginProxyUrl(url)
    if (mustAck && cachedHeader !== '1') return false
    if (!res.ok) return false
    const buf = await res.arrayBuffer()
    return isImageBytes(buf)
  } catch {
    return false
  }
}

/**
 * Persist chapter images into Cache Storage using one optimal URL per page.
 * `onProgress(done, total)` fires after each batch completes.
 */
export async function downloadChapterImages(
  images: readonly string[],
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
  opts?: DownloadChapterOptions,
): Promise<OfflineDownloadResult> {
  let ok = 0
  let fail = 0
  const total = images.length
  const batchSize = Math.min(CONCURRENCY, Math.max(1, Math.floor(opts?.concurrency ?? CONCURRENCY)))
  let cursor = 0

  while (cursor < total) {
    if (signal?.aborted) break
    const start = cursor
    const batch = images.slice(start, start + batchSize)
    const results = await Promise.all(
      batch.map((raw) =>
        cachePage(raw, signal, {
          requireCacheAck: opts?.requireCacheAck,
          preferLite: opts?.preferLite,
        }),
      ),
    )
    for (let i = 0; i < results.length; i++) {
      const success = results[i]
      if (success) ok++
      else fail++
      opts?.onPageResult?.(start + i, success)
    }
    cursor += batch.length
    onProgress?.(cursor, total)
  }

  return { ok, fail }
}

/**
 * Pick the next unpersisted page indices in priority order:
 *  1. Pages strictly ahead of the predictive window (`active + 6 .. total - 1`)
 *  2. Visible + predictive window (`active .. min(active + 5, total - 1)`)
 *  3. Earlier pages scrolled past (`0 .. active - 1`)
 */
function pickNextUnpersistedBatch(
  activeIndex: number,
  total: number,
  persisted: ReadonlySet<number>,
  batchSize: number,
): number[] {
  if (total <= 0) return []
  const clamped = Math.min(Math.max(0, activeIndex), total - 1)
  const aheadStart = Math.min(total, clamped + PREDICTIVE_WINDOW_AHEAD + 1)
  const picked: number[] = []

  const collect = (from: number, toExclusive: number) => {
    for (let i = from; i < toExclusive && picked.length < batchSize; i++) {
      if (!persisted.has(i)) picked.push(i)
    }
  }

  collect(aheadStart, total)
  collect(clamped, aheadStart)
  collect(0, clamped)
  return picked
}

/**
 * Opportunistically buffer the active chapter in the background.
 *
 * Guarantees:
 * - Never competes with visible page `N` or predictive window `N+1..N+5`
 *   (waits for both `imgQueue` idle and priority window settlement).
 * - Deduplicates persisted pages per `(chapterKey, source)` across scrolls.
 * - Respects `saveData` (skips background saves) and hemat preferences (lite tier + slower cadence).
 * - Halts immediately on `offline` and resumes automatically on `online`.
 * - Retries transient/quota failures with exponential backoff + jitter.
 * - Aborts cleanly on `stop()` or `signal` abort (chapter/source switch or unmount).
 */
export function startActiveChapterBuffer(
  opts: ActiveChapterBufferOptions,
): ActiveChapterBufferHandle {
  const {
    chapterKey,
    source,
    images,
    getActiveIndex,
    isPriorityWindowSettled,
    prefetchMode,
    networkQuality,
    forceHd = false,
    signal,
    backoffFn = computeBufferBackoffMs,
    isQueueIdleFn = isQueueIdle,
    onQueueIdleFn = onQueueIdle,
    onPageBuffered,
  } = opts

  const total = images.length
  if (!chapterKey || total === 0 || signal?.aborted) {
    return { kick: () => {}, stop: () => {} }
  }

  const scopeKey = chapterBufferScopeKey(chapterKey, source)
  const persisted = getOrCreateScopeSet(scopeKey)
  const isHemat = () =>
    !forceHd &&
    (networkQuality === 'hemat' ||
      (networkQuality !== 'hd' && (prefetchMode === 'hemat' || isEffectiveHemat())))

  const baseBatchSize = Math.min(CONCURRENCY, Math.max(1, Math.floor(opts.concurrency ?? 1)))

  let stopped = false
  let inFlight = false
  let inFlightCtrl: AbortController | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let failAttempt = 0

  const clearTimers = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const canRunNow = (): boolean => {
    if (stopped || signal?.aborted) return false
    if (isOffline()) return false
    if (isSaveDataEnabled()) return false
    if (!isQueueIdleFn()) return false
    const active = Math.min(Math.max(0, getActiveIndex()), total - 1)
    const priorityEnd = Math.min(total - 1, active + PREDICTIVE_WINDOW_AHEAD)
    if (isPriorityWindowSettled && !isPriorityWindowSettled(active, priorityEnd)) return false
    return true
  }

  const scheduleNext = () => {
    if (stopped || signal?.aborted || inFlight || retryTimer !== null || idleTimer !== null) return
    if (!canRunNow()) return
    const active = Math.min(Math.max(0, getActiveIndex()), total - 1)
    const batchSize = isHemat() ? 1 : baseBatchSize
    if (pickNextUnpersistedBatch(active, total, persisted, batchSize).length === 0) return

    const delay = opts.idleDelayMs ?? (isHemat() ? HEMAT_IDLE_DELAY_MS : DEFAULT_IDLE_DELAY_MS)
    idleTimer = setTimeout(() => {
      idleTimer = null
      void runStep()
    }, delay)
  }

  const runStep = async () => {
    if (inFlight || !canRunNow()) return
    const active = Math.min(Math.max(0, getActiveIndex()), total - 1)
    const batchSize = isHemat() ? 1 : baseBatchSize
    const batchIndices = pickNextUnpersistedBatch(active, total, persisted, batchSize)
    if (batchIndices.length === 0) return

    inFlight = true
    const stepCtrl = new AbortController()
    inFlightCtrl = stepCtrl
    const batchUrls = batchIndices.map((idx) => images[idx])
    const preferLite = isHemat()

    let anyFailed = false
    try {
      await downloadChapterImages(batchUrls, undefined, stepCtrl.signal, {
        requireCacheAck: true,
        concurrency: batchIndices.length,
        preferLite,
        onPageResult: (localIdx, ok) => {
          const pageIdx = batchIndices[localIdx]
          if (ok) {
            persisted.add(pageIdx)
            onPageBuffered?.(pageIdx)
          } else {
            anyFailed = true
          }
        },
      })
    } finally {
      inFlight = false
      if (inFlightCtrl === stepCtrl) inFlightCtrl = null
    }

    if (stopped || signal?.aborted) return
    if (isOffline() || stepCtrl.signal.aborted) {
      // Halted cleanly on disconnect or abort; `online` will resume automatically.
      return
    }

    if (anyFailed) {
      const waitMs = Math.max(0, backoffFn(failAttempt))
      failAttempt += 1
      retryTimer = setTimeout(() => {
        retryTimer = null
        scheduleNext()
      }, waitMs)
      return
    }

    failAttempt = 0
    scheduleNext()
  }

  const onOffline = () => {
    clearTimers()
    inFlightCtrl?.abort()
    inFlightCtrl = null
  }

  const onOnline = () => {
    if (stopped || signal?.aborted) return
    failAttempt = 0
    clearTimers()
    scheduleNext()
  }

  const kick = () => {
    if (stopped || signal?.aborted) return
    scheduleNext()
  }

  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimers()
    inFlightCtrl?.abort()
    inFlightCtrl = null
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('online', onOnline)
    }
    unsubQueueIdle()
    unsubNetworkMode()
    signal?.removeEventListener('abort', stop)
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('offline', onOffline)
    window.addEventListener('online', onOnline)
  }
  const unsubQueueIdle = onQueueIdleFn(kick)
  const unsubNetworkMode = subscribeNetworkMode(kick)
  signal?.addEventListener('abort', stop, { once: true })

  scheduleNext()

  return { kick, stop }
}
