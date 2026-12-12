import { useCallback, useEffect, useMemo, useState } from 'react'
import { unifiedApi } from '../api'
import { compareChapterNumber } from '../chapterOrder'
import {
  getSourceOverride,
  setSourceOverride,
  SOURCE_OVERRIDE_EVENT,
  toChapterId,
} from '../readerSource'
import type { SeriesSourceOption, UnifiedSeries } from '../types'

const CACHE_TTL_MS = 120_000
const PHASE2_RETRY_MS = 3500
const MAX_PHASE2_ATTEMPTS = 2

interface CachedSeriesEntry {
  at: number
  data: UnifiedSeries
}

interface CachedChaptersEntry {
  at: number
  numbers: Set<string>
}

const seriesCache = new Map<string, CachedSeriesEntry>()
const sourceChaptersCache = new Map<string, CachedChaptersEntry>()

/**
 * Cek apakah sebuah sumber belum memiliki nomor chapter yang sedang dibaca.
 * Dipakai untuk menonaktifkan opsi sumber di ReaderSettingsSheet dengan label
 * "Belum ada Ch. <nomor>".
 */
export function isSourceMissingChapter(
  opt: SeriesSourceOption,
  currentNumber: string | null,
  unavailableSources?: ReadonlySet<string>,
): boolean {
  if (unavailableSources?.has(opt.source)) return true
  if (opt.chapters_count <= 0 || !opt.last_chapter) return true
  if (currentNumber && compareChapterNumber(currentNumber, opt.last_chapter) > 0) return true
  return false
}

/**
 * Tentukan handle seri target saat user memilih sumber baru (atau null = Otomatis).
 */
export function resolveSwapHandle(
  targetSource: string | null,
  availableSources: readonly SeriesSourceOption[],
  currentNumber: string | null,
  representativeSource: string | null,
  fallbackHandle: string,
  unavailableSources?: ReadonlySet<string>,
): string {
  // Auto (null) sengaja memakai handle `representativeSource` — sumber ceiling
  // leader dari server — BUKAN sumber override lama. Fungsi ini hanya memilih
  // handle: pemanggil (Reader/ReaderMarathon) yang menghapus `?source=` dari
  // URL saat null, jadi mode Auto tetap tanpa lock sumber.
  if (targetSource === null) {
    if (representativeSource) {
      const rep = availableSources.find(
        (s) =>
          s.source === representativeSource &&
          !isSourceMissingChapter(s, currentNumber, unavailableSources),
      )
      if (rep?.handle) return rep.handle
    }
    const firstValid = availableSources.find(
      (s) => !isSourceMissingChapter(s, currentNumber, unavailableSources),
    )
    return firstValid?.handle || fallbackHandle
  }
  const picked = availableSources.find((s) => s.source === targetSource)
  return picked?.handle || fallbackHandle
}

function buildFallbackSources(r: UnifiedSeries, fallbackHandle: string): SeriesSourceOption[] {
  if (Array.isArray(r.available_sources) && r.available_sources.length > 0) {
    // Deduplikasi berdasarkan id sumber (backend kadang mengembalikan entri
    // sumber ganda seperti dua baris Komiku).
    const seen = new Set<string>()
    return r.available_sources.filter((opt) => {
      const key = (opt.source || '').trim().toLowerCase()
      if (!key || seen.has(key)) return false
      seen.add(key)
      return true
    })
  }
  const chapters = r.chapters ?? []
  const source = r.source || chapters[0]?.source || ''
  if (!source) return []
  return [
    {
      source,
      label: source,
      handle: chapters[0]?.handle || fallbackHandle,
      chapters_count: chapters.length,
      last_chapter: chapters[0]?.number ?? null,
      updated_at: chapters[0]?.updated_at ?? null,
    },
  ]
}

export interface UseReaderSourceSwapOptions {
  handle: string | null
  titleKey?: string | null
  currentNumber: string | null
  enabled: boolean
  sheetOpen: boolean
}

/**
 * Muat daftar `available_sources` seri aktif, cek ketersediaan chapter aktif
 * per sumber, dan sinkronkan override sumber dengan halaman detail.
 *
 * `error`, `checkingSources` & `retry` diekspos supaya UI bisa menampilkan
 * status/gagal dengan jelas tanpa mengganti bentuk return lama.
 */
export function useReaderSourceSwap({
  handle,
  titleKey,
  currentNumber,
  enabled,
  sheetOpen,
}: UseReaderSourceSwapOptions) {
  const [overrideTick, setOverrideTick] = useState(0)
  const [retryTick, setRetryTick] = useState(0)
  const [availableSources, setAvailableSources] = useState<SeriesSourceOption[]>([])
  const [representativeSource, setRepresentativeSource] = useState<string | null>(null)
  const [unavailableSources, setUnavailableSources] = useState<Set<string>>(() => new Set())
  const [checkingSources, setCheckingSources] = useState<Set<string>>(() => new Set())
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const retry = useCallback(() => setRetryTick((t) => t + 1), [])

  // Chapter/sumber baru → buang cache ketersediaan lama supaya tidak
  // mewarisi status "Belum ada Ch." dari chapter sebelumnya.
  useEffect(() => {
    setUnavailableSources(new Set())
    setCheckingSources(new Set())
  }, [handle, currentNumber])

  useEffect(() => {
    const onOverride = () => setOverrideTick((t) => t + 1)
    window.addEventListener(SOURCE_OVERRIDE_EVENT, onOverride)
    return () => window.removeEventListener(SOURCE_OVERRIDE_EVENT, onOverride)
  }, [])

  const selectedSource = useMemo(
    () => (enabled ? getSourceOverride(handle, titleKey) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enabled, handle, titleKey, overrideTick],
  )

  const saveOverride = useCallback(
    (nextSource: string | null, extraHandle?: string | null) => {
      setSourceOverride(nextSource, [handle, extraHandle], titleKey)
    },
    [handle, titleKey],
  )

  useEffect(() => {
    if (!enabled || !handle || !sheetOpen) return
    let cancelled = false
    const ctrls: AbortController[] = []
    const timers: ReturnType<typeof setTimeout>[] = []

    const markChecking = (source: string) => {
      setCheckingSources((prev) => {
        if (prev.has(source)) return prev
        const next = new Set(prev)
        next.add(source)
        return next
      })
    }
    const markUnavailable = (source: string) => {
      setUnavailableSources((prev) => {
        if (prev.has(source)) return prev
        const next = new Set(prev)
        next.add(source)
        return next
      })
    }

    const checkPerSourceChapters = (sources: SeriesSourceOption[]) => {
      const targetNum = toChapterId(currentNumber)
      if (!targetNum) return
      for (const opt of sources) {
        if (opt.chapters_count <= 0 || !opt.last_chapter) continue
        if (compareChapterNumber(targetNum, opt.last_chapter) > 0) continue

        const targetHandle = opt.handle || handle
        const cacheKey = `${targetHandle}:${opt.source}`
        const cached = sourceChaptersCache.get(cacheKey)
        if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
          if (!cached.numbers.has(targetNum)) markUnavailable(opt.source)
          continue
        }

        markChecking(opt.source)
        const ctrl = new AbortController()
        ctrls.push(ctrl)
        unifiedApi
          .series(targetHandle, { signal: ctrl.signal, source: opt.source })
          .then((res) => {
            if (cancelled) return
            const numbers = new Set((res.chapters ?? []).map((c) => toChapterId(c.number)))
            sourceChaptersCache.set(cacheKey, { at: Date.now(), numbers })
            if (!numbers.has(targetNum)) markUnavailable(opt.source)
          })
          .catch(() => {
            /* kegagalan cek latar belakang tidak memblokir UI */
          })
          .finally(() => {
            if (cancelled) return
            setCheckingSources((prev) => {
              if (!prev.has(opt.source)) return prev
              const next = new Set(prev)
              next.delete(opt.source)
              return next
            })
          })
      }
    }

    const applySeries = (r: UnifiedSeries) => {
      const sources = buildFallbackSources(r, handle)
      setAvailableSources(sources)
      setRepresentativeSource(r.representative_source ?? null)
      checkPerSourceChapters(sources)
    }

    setError(null)
    const cached = seriesCache.get(handle)
    if (cached && Date.now() - cached.at < CACHE_TTL_MS && !(cached.data.pending?.length)) {
      applySeries(cached.data)
      setLoading(false)
      return () => {
        cancelled = true
        ctrls.forEach((c) => c.abort())
      }
    }

    setLoading(true)
    const run = (attempt: number) => {
      const ctrl = new AbortController()
      ctrls.push(ctrl)
      unifiedApi
        .series(handle, { signal: ctrl.signal })
        .then((r) => {
          if (cancelled) return
          seriesCache.set(handle, { at: Date.now(), data: r })
          applySeries(r)
          setLoading(false)
          setError(null)
          if ((r.pending?.length ?? 0) > 0 && attempt < MAX_PHASE2_ATTEMPTS) {
            timers.push(
              setTimeout(() => {
                if (!cancelled) run(attempt + 1)
              }, PHASE2_RETRY_MS),
            )
          }
        })
        .catch(() => {
          if (cancelled) return
          setLoading(false)
          setError('Gagal memuat daftar sumber. Coba lagi.')
        })
    }

    run(0)
    return () => {
      cancelled = true
      timers.forEach(clearTimeout)
      ctrls.forEach((c) => c.abort())
    }
  }, [enabled, handle, sheetOpen, currentNumber, retryTick])

  const resolveTargetHandle = useCallback(
    (targetSource: string | null): string => {
      if (!handle) return ''
      return resolveSwapHandle(
        targetSource,
        availableSources,
        currentNumber,
        representativeSource,
        handle,
        unavailableSources,
      )
    },
    [handle, availableSources, currentNumber, representativeSource, unavailableSources],
  )

  return {
    selectedSource,
    saveOverride,
    availableSources,
    representativeSource,
    unavailableSources,
    checkingSources,
    error,
    retry,
    loading,
    resolveTargetHandle,
  }
}
