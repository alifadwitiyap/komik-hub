import { useCallback, useEffect, useRef, useState } from 'react'
import { getUser } from '../account'
import { progressApi } from '../api'
import { toChapterId } from '../readerSource'
import { usePerAccountLocalStorage } from './usePerAccountLocalStorage'
import type { ReadingStatus } from '../readingStatus'

export interface ProgressEntry {
  seriesId: number | string
  seriesTitle: string | null
  /** Identitas chapter = string. "0" dan "00.1" adalah dua chapter berbeda. */
  chapterId: string
  chapterName: string
  /** Nomor halaman (0-based) — 0 kalau data lama tidak punya pageId. */
  page: number
  /** 0..1 — posiasi halaman terakhir yang terbaca */
  progress: number
  /**
   * Lane A — posisi baca presisi: id halaman (URL gambar dari API) yang
   * sedang ditatap pembaca. Opsional; entri lama hanya punya `page`.
   */
  pageId?: string
  /**
   * Lane B — unified: sumber yang melayani chapter ini + handle sumbernya.
   * Dipakai series page mengirim `last_source` supaya server coba sumber
   * yang sama dulu, dan dipakai reader untuk RESET posisi pindah sumber.
   */
  source?: string | null
  handle?: string | null
  /**
   * Lane A — 0..1: seberapa jauh "posisi mata" (tengah viewport) menembus
   * halaman `pageId`. Digunakan memulihkan posisi baca ke piksel, bukan
   * cuma ke atas halaman.
   */
  offsetRatio?: number
  /** Mode baca sesi terakhir. Entri lama tanpa mode dianggap 'normal'. */
  mode?: 'normal' | 'marathon'
  /** Status baca eksplisit. Entri lama tanpa status dianggap dibuka. */
  status?: ReadingStatus
  /**
   * Identitas series lintas-sumber (title_key dari server). Entri dengan
   * titleKey sama dari sumber berbeda dedup jadi SATU entri (at terbaru
   * menang); entri lama tanpa titleKey tetap dicocokkan lewat
   * seriesId/handle.
   */
  titleKey?: string | null
  at: number
}

const KEY = 'komiku.web.progress.v1'

/**
 * 401 = server tidak mengenali akun aktif (belum masuk, sesi kedaluwarsa, atau
 * username lama yang sudah tidak ada). Itu BUKAN gangguan jaringan: tidak perlu
 * `console.warn` tiap kali — kalau di-log, boot tanpa akun menghasilkan burst
 * warning di console yang menutupi error sungguhan. Dipakai semua catch di file
 * ini (push & pull). Helper lokal supaya modul store ini tetap tanpa dependensi
 * silang ke modul lain.
 */
function isUnauthorized(err: unknown): boolean {
  return (err as { status?: number } | null)?.status === 401
}

const MAX = 24
const PUSH_DEBOUNCE_MS = 2000
const PROGRESS_EVENT = 'komik-progress-change'

type ProgressPullResult = Awaited<ReturnType<typeof progressApi.get>>

/**
 * Single-flight GET /api/progress. Boot hook, visibilitychange dan pergantian
 * akun bisa memicu pull beberapa kali dalam satu frame (dua hook useProgress
 * aktif berdampingan di /baca). Tanpa dedup, request yang sama ditembak 2×
 * dalam <1ms. Promise modul-level dipakai bersama semua instance hook:
 * pemanggil berikutnya menunggu hasil yang sudah berjalan (bukan fetch baru).
 */
let inFlightPull: Promise<ProgressPullResult> | null = null

function pullProgress(): Promise<ProgressPullResult> {
  if (inFlightPull) return inFlightPull
  const started: Promise<ProgressPullResult> = progressApi.get()
  const tracked = started.finally(() => {
    // Hanya hapus promise yang masih aktif — jangan menimpa pull baru yang
    // dimulai tepat setelah pull lama selesai.
    if (inFlightPull === tracked) inFlightPull = null
  })
  inFlightPull = tracked
  return tracked
}

function emitProgressChange(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(PROGRESS_EVENT))
  }
}

export interface MarkFinishedMeta {
  seriesTitle?: string | null
  chapterId?: string
  chapterName?: string
  source?: string | null
  /** Identitas lintas-sumber — menjaga dedup titleKey saat tandai selesai. */
  titleKey?: string | null
}

function progressTitleKey(e: Pick<ProgressEntry, 'titleKey'>): string {
  return String(e.titleKey ?? '').trim()
}

/**
 * Kunci dedup satu entri progres — cermin `entry_key` di server
 * (komiku-server/src/progress.rs): titleKey non-kosong (di-trim) menang,
 * fallback `seriesId` (angka dari sumber lain diberi prefix sumbernya). Entri dengan kunci sama lintas sumber adalah
 * SATU series → satu entri, `at` terbaru menang.
 */
export function canonicalProgressKey(e: Pick<ProgressEntry, 'titleKey' | 'seriesId' | 'source'>): string {
  const tk = progressTitleKey(e)
  if (tk) return tk
  return e.source && e.source !== 'komiku'
    ? progressSeriesIdentity(e.seriesId, e.source)
    : String(e.seriesId)
}

function progressSeriesIdentity(id: number | string, source?: string | null): string {
  const value = String(id)
  return /^\d+$/.test(value) ? `${source || 'komiku'}:${value}` : value
}

function sameSeriesIdentity(
  a: Pick<ProgressEntry, 'source' | 'seriesId' | 'handle'>,
  b: Pick<ProgressEntry, 'source' | 'seriesId' | 'handle'>,
): boolean {
  if (progressSeriesIdentity(a.seriesId, a.source) === progressSeriesIdentity(b.seriesId, b.source)) return true
  const ha = String(a.handle ?? '').trim()
  const hb = String(b.handle ?? '').trim()
  return ha !== '' && hb !== '' && progressSeriesIdentity(ha, a.source) === progressSeriesIdentity(hb, b.source)
}

function matchesProgressTarget(p: ProgressEntry, handleOrSeriesId: string): boolean {
  const needle = String(handleOrSeriesId ?? '').trim()
  if (!needle) return false
  // needle juga bisa title_key (identitas lintas-sumber dari rak history).
  const tk = progressTitleKey(p)
  if (tk && tk === needle) return true
  const h = String(p.handle ?? '')
  const identity = progressSeriesIdentity(needle)
  return progressSeriesIdentity(p.seriesId, p.source) === identity ||
    progressSeriesIdentity(h, p.source) === identity ||
    h.startsWith(`${identity}:`) || String(p.chapterId).startsWith(`${identity}:`)
}

function removeProgressEntry(list: ProgressEntry[], handleOrSeriesId: string): ProgressEntry[] {
  const matched = list.filter((p) => matchesProgressTarget(p, handleOrSeriesId))
  if (matched.length === 0) return list
  // Dedup lintas sumber: entri lain yang berbagi titleKey dengan entri yang
  // cocok ikut terhapus (needle tak menjangkau seriesId sumber lain).
  const titleKeys = new Set(matched.map(progressTitleKey).filter(Boolean))
  return list.filter((p) => !matched.includes(p) && !titleKeys.has(progressTitleKey(p)))
}

function markProgressFinished(
  list: ProgressEntry[],
  handleOrSeriesId: string,
  meta?: MarkFinishedMeta,
  now = Date.now(),
): ProgressEntry[] {
  const existing = list.find((p) => matchesProgressTarget(p, handleOrSeriesId))
  const rest = removeProgressEntry(list, handleOrSeriesId)
  if (existing) {
    return [{ ...existing, status: 'Selesai' as const, progress: 1, at: now }, ...rest].slice(0, MAX)
  }
  const hasColon = handleOrSeriesId.includes(':')
  const created: ProgressEntry = {
    seriesId: handleOrSeriesId,
    seriesTitle: meta?.seriesTitle ?? null,
    chapterId: toChapterId(meta?.chapterId ?? ''),
    chapterName: meta?.chapterName ?? 'Selesai',
    page: 0,
    progress: 1,
    source: meta?.source ?? (hasColon ? handleOrSeriesId.split(':')[0] : null),
    handle: hasColon ? handleOrSeriesId : null,
    titleKey: meta?.titleKey ?? null,
    status: 'Selesai',
    at: now,
  }
  return [created, ...rest].slice(0, MAX)
}

/** Key localStorage per-akun: akun beda dapat riwayat baca terpisah. */
function progressKey(): string {
  const u = getUser()
  return u ? `${KEY}:${u}` : KEY
}

/** Parse blob localStorage menuju daftar entri (toleran terhadap rusak). */
function parse(raw: string | null): ProgressEntry[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    // kompatibilitas: buang entri legacy berkunci judul ("t:<judul>") yang
    // bikin duplikat di riwayat — series sekarang selalu pakai id numerik.
    const list = (parsed as ProgressEntry[]).filter(
      (e) => e && !String(e.seriesId).startsWith('t:'),
    )
    return mergeProgress(list, [])
  } catch {
    return []
  }
}

/** Opsi `deleted` untuk PUT /api/progress: kunci entri yang hilang antara
 *  before → next (kunci = canonicalProgressKey, cermin entry_key server). */
function deletedOpts(
  before: ProgressEntry[],
  next: ProgressEntry[],
): { deleted: string[] } | undefined {
  const removed = before.filter((entry) => {
    const title = progressTitleKey(entry)
    return !next.some((kept) => {
      const keptTitle = progressTitleKey(kept)
      return title || keptTitle ? title === keptTitle : sameSeriesIdentity(entry, kept)
    })
  }).map(canonicalProgressKey)
  return removed.length > 0 ? { deleted: [...new Set(removed)] } : undefined
}

/**
 * Adopsi `entries` hasil merge server (PUT /api/progress → {entries}) supaya
 * state lokal = state server — LWW sudah diterapkan di kedua sisi. Basis
 * merge dibaca ulang dari storage supaya selalu terhadap state terbaru;
 * entri lokal yang lebih baru tetap menang lewat mergeProgress.
 */
function adoptServerEntriesInto(apply: (list: ProgressEntry[]) => void, raw: unknown): void {
  const list = Array.isArray(raw) ? asEntries(raw) : []
  if (list.length === 0) return
  apply(mergeProgress(parse(localStorage.getItem(progressKey())), list))
}

/**
 * Merge dua daftar per identitas series: entri dengan titleKey sama lintas
 * sumber menyatu jadi SATU entri (`at` terbesar menang), entri lama tanpa
 * titleKey tetap bergabung lewat seriesId/handle. Hasilnya diurutkan
 * terbaru-dulu dan dipotong `MAX`. Dipakai untuk menggabungkan progres lokal
 * dengan progres server tanpa kehilangan posisi yang lebih baru dari sisi
 * mana pun (spec §5: pull → merge → push).
 */
export function mergeProgress(a: ProgressEntry[], b: ProgressEntry[]): ProgressEntry[] {
  const entries = [...a, ...b]
  const titled = entries.filter(progressTitleKey)
  const groups: ProgressEntry[] = []
  for (const entry of entries) {
    const e = { ...entry, chapterId: toChapterId(entry.chapterId) }
    let titleKey = progressTitleKey(e)
    if (!titleKey) {
      const matches = new Set(titled.filter((p) => sameSeriesIdentity(p, e)).map(progressTitleKey))
      // A newer legacy row can keep its position and inherit an unambiguous title.
      if (matches.size === 1) {
        titleKey = [...matches][0]
        e.titleKey = titleKey
      }
    }
    const idx = groups.findIndex((g) => {
      const groupTitle = progressTitleKey(g)
      return titleKey || groupTitle ? titleKey === groupTitle : sameSeriesIdentity(g, e)
    })
    if (idx === -1) groups.push(e)
    else if (e.at > groups[idx].at) groups[idx] = e
  }
  return groups.sort((x, y) => y.at - x.at).slice(0, MAX)
}

/** Server mengembalikan blob JSON opaque — bentuknya `ProgressEntry`. */
function asEntries(raw: unknown[]): ProgressEntry[] {
  return (raw as ProgressEntry[])
    .filter((e) => e && e.seriesId !== undefined && typeof e.at === 'number')
    .map((e) => ({ ...e, chapterId: toChapterId(e.chapterId) }))
}

/**
 * Riwayat "lanjut baca" per manga. Satu entri per manga (yang terbaru menang),
 * supaya daftar tidak banjir chapter dari serial yang sama.
 *
 * Sinkron per-akun (spec §5): kalau `getUser()` tidak null, saat boot dan saat
 * ganti akun kita pull progres server, merge dengan lokal (max `at` menang),
 * lalu push hasilnya (debounce, non-blocking). Kalau belum masuk, perilaku
 * lama (murni localStorage) tidak berubah.
 */
export function useProgress(trackInitialPull = false) {
  const [initialPullPending, setInitialPullPending] = useState(() => trackInitialPull && getUser() !== null)
  const { entries, apply, entriesRef } = usePerAccountLocalStorage<ProgressEntry[]>({
    readKey: progressKey,
    parse,
    serialize: (list) => JSON.stringify(list),
    onAccountChange: (e) => {
      // akun berganti → cache lokal akun lama tidak relevan; kosongkan dulu
      // supaya merge dengan server akun baru tidak mencampur.
      if (e.username === null) return
      apply([])
      if (e.created === true) {
        push([])
        return
      }
      void syncFromServer()
    },
  })

  const pushTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // true = sudah ada `save()` yang belum sempat ter-flush ke server.
  const dirtyPushRef = useRef(false)

  const flushDirty = useCallback(() => {
    if (!dirtyPushRef.current || getUser() === null) return
    if (pushTimer.current) clearTimeout(pushTimer.current)
    pushTimer.current = null
    dirtyPushRef.current = false
    void progressApi
      .put(entriesRef.current as unknown as Record<string, unknown>[])
      .catch((err) => {
        if (!isUnauthorized(err)) console.warn('useProgress: gagal flush progres', err)
      })
  }, [entriesRef])

  const push = useCallback((list: ProgressEntry[]) => {
    if (getUser() === null) return
    if (pushTimer.current) clearTimeout(pushTimer.current)
    dirtyPushRef.current = true
    pushTimer.current = setTimeout(() => {
      pushTimer.current = null
      dirtyPushRef.current = false
      void progressApi
        .put(list as unknown as Record<string, unknown>[])
        .then((res) => adoptServerEntriesInto(apply, res.entries))
        .catch((err) => {
          // 401 senyap: tanpa akun aktif, ini kondisi normal — bukan error.
          if (!isUnauthorized(err)) console.warn('useProgress: gagal push progres', err)
        })
    }, PUSH_DEBOUNCE_MS)
  }, [apply])

  // pull → merge → push. Dipakai saat boot dan saat PULL (akun lama/ganti akun).
  const syncFromServer = useCallback(async () => {
    if (getUser() === null) return
    try {
      const res = await pullProgress()
      const merged = mergeProgress(entriesRef.current, asEntries(res.entries))
      apply(merged)
      // push hasil merge supaya server punya posisi terbaru dari device ini
      push(merged)
    } catch (err) {
      // endpoint belum ada / jaringan mati: pertahankan progres lokal apa adanya.
      // 401 senyap: pull tanpa akun aktif bukan kegagalan yang perlu dilaporkan.
      if (!isUnauthorized(err)) console.warn('useProgress: gagal pull progres', err)
    }
  }, [apply, push, entriesRef])

  // boot: akun yang sedang aktif → PULL.
  useEffect(() => {
    let active = true
    void syncFromServer().finally(() => {
      if (active && trackInitialPull) setInitialPullPending(false)
    })
    const onVisible = () => {
      if (document.visibilityState === 'visible') void syncFromServer()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      active = false
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [syncFromServer, trackInitialPull])

  // Flush debounce saat halaman ditutup / disembunyikan / hook unmount. Tanpa
  // ini, posisi terakhir maraton (Ch 4) bisa hilang saat keluar <2 detik.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushDirty()
    }
    window.addEventListener('pagehide', flushDirty)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('pagehide', flushDirty)
      document.removeEventListener('visibilitychange', onHide)
      flushDirty()
    }
  }, [flushDirty])

  useEffect(() => {
    const onProgress = () => {
      try {
        const raw = localStorage.getItem(progressKey())
        const next = parse(raw)
        if (JSON.stringify(entriesRef.current) !== JSON.stringify(next)) {
          apply(next)
        }
      } catch {
        /* ignore */
      }
    }
    window.addEventListener(PROGRESS_EVENT, onProgress)
    return () => {
      window.removeEventListener(PROGRESS_EVENT, onProgress)
      if (pushTimer.current) clearTimeout(pushTimer.current)
    }
  }, [apply, entriesRef])

  const pushNow = useCallback(
    (list: ProgressEntry[], opts?: { deleted?: string[]; replace?: boolean }) => {
      if (getUser() === null) return
      if (pushTimer.current) {
        clearTimeout(pushTimer.current)
        pushTimer.current = null
      }
      dirtyPushRef.current = false
      void progressApi
        .put(list as unknown as Record<string, unknown>[], opts)
        .then((res) => adoptServerEntriesInto(apply, res.entries))
        .catch((err) => {
          // 401 senyap: tanpa akun aktif, ini kondisi normal — bukan error.
          if (!isUnauthorized(err)) console.warn('useProgress: gagal push progres', err)
        })
    },
    [apply],
  )

  const save = useCallback(
    (entry: Omit<ProgressEntry, 'at'>) => {
      const next = mergeProgress([{ ...entry, at: Date.now() }], entriesRef.current)
      apply(next)
      emitProgressChange()
      push(next)
    },
    [apply, push, entriesRef],
  )

  const clear = useCallback(() => {
    apply([])
    emitProgressChange()
    // Hapus semua: jalur replace-all server (LWW tidak relevan untuk wipe).
    pushNow([], { replace: true })
  }, [apply, pushNow])

  const removeProgressFn = useCallback(
    (handleOrSeriesId: string) => {
      const before = entriesRef.current
      const next = removeProgressEntry(before, handleOrSeriesId)
      if (next === before) return
      apply(next)
      emitProgressChange()
      pushNow(next, deletedOpts(before, next))
    },
    [apply, entriesRef, pushNow],
  )

  const markSeriesFinishedFn = useCallback(
    (handleOrSeriesId: string, meta?: MarkFinishedMeta) => {
      const before = entriesRef.current
      const next = markProgressFinished(before, handleOrSeriesId, meta)
      apply(next)
      emitProgressChange()
      pushNow(next, deletedOpts(before, next))
    },
    [apply, entriesRef, pushNow],
  )

  return {
    recent: entries,
    initialPullPending,
    save,
    clear,
    removeProgress: removeProgressFn,
    markSeriesFinished: markSeriesFinishedFn,
  }
}

export function removeProgress(handleOrSeriesId: string): void {
  try {
    const before = parse(localStorage.getItem(progressKey()))
    const next = removeProgressEntry(before, handleOrSeriesId)
    if (next === before) return
    localStorage.setItem(progressKey(), JSON.stringify(next))
    emitProgressChange()
    if (getUser() !== null) {
      void progressApi
        .put(next as unknown as Record<string, unknown>[], deletedOpts(before, next))
        .then((res) => {
          // Adopsi hasil merge server supaya device ini melihat state terbaru.
          if (!Array.isArray(res.entries) || res.entries.length === 0) return
          const merged = mergeProgress(
            parse(localStorage.getItem(progressKey())),
            asEntries(res.entries),
          )
          localStorage.setItem(progressKey(), JSON.stringify(merged))
          emitProgressChange()
        })
        .catch((err) => {
          // 401 senyap: tanpa akun aktif, ini kondisi normal — bukan error.
          if (!isUnauthorized(err)) console.warn('useProgress: gagal push progres', err)
        })
    }
  } catch {
    /* storage penuh / mode privat */
  }
}

export function markSeriesFinished(handleOrSeriesId: string, meta?: MarkFinishedMeta): void {
  try {
    const before = parse(localStorage.getItem(progressKey()))
    const next = markProgressFinished(before, handleOrSeriesId, meta)
    localStorage.setItem(progressKey(), JSON.stringify(next))
    emitProgressChange()
    if (getUser() !== null) {
      void progressApi
        .put(next as unknown as Record<string, unknown>[], deletedOpts(before, next))
        .then((res) => {
          if (!Array.isArray(res.entries) || res.entries.length === 0) return
          const merged = mergeProgress(
            parse(localStorage.getItem(progressKey())),
            asEntries(res.entries),
          )
          localStorage.setItem(progressKey(), JSON.stringify(merged))
          emitProgressChange()
        })
        .catch((err) => {
          // 401 senyap: tanpa akun aktif, ini kondisi normal — bukan error.
          if (!isUnauthorized(err)) console.warn('useProgress: gagal push progres', err)
        })
    }
  } catch {
    /* storage penuh / mode privat */
  }
}

/** Entri untuk satu manga (dipakai tombol "Lanjut"). */
export function findProgress(
  entries: ProgressEntry[],
  seriesId: number | string | undefined,
  titleKey?: string | null,
): ProgressEntry | undefined {
  if (seriesId === undefined) return undefined
  const title = progressTitleKey({ titleKey })
  return (title ? entries.find((e) => progressTitleKey(e) === title) : undefined) ??
    entries.find((e) => (!title || !progressTitleKey(e)) && matchesProgressTarget(e, String(seriesId)))
}
