import { useEffect, useState } from 'react'
import { getUser } from '../account'
import { notifApi } from '../api'
import {
  AUTO_OFFLINE_EVENT,
  AUTO_OFFLINE_PROGRESS_EVENT,
  getAutoOfflineProgress,
  isAutoOffline,
  toggleAutoOffline,
  type AutoOfflineProgress,
} from '../autoOffline'
import { listFavorites, setFavoriteSnooze } from '../rakStore'
import type { SnoozeTarget } from '../types'

const SNOOZE_PRESETS: readonly { value: SnoozeTarget; label: string }[] = [
  { value: 0, label: 'Mati' },
  { value: 3, label: '+3 ch' },
  { value: 5, label: '+5 ch' },
  { value: 10, label: '+10 ch' },
]

function readFavMeta(titleKey: string): {
  snoozeTarget: SnoozeTarget
  snoozedCount: number
  harvestReady: boolean
} {
  const fav = listFavorites().find((f) => f.title_key === titleKey)
  return {
    snoozeTarget: fav?.snooze_target ?? 0,
    snoozedCount: fav?.snoozed_count ?? 0,
    harvestReady: Boolean(fav?.harvest_ready),
  }
}

/** Subtitle ringkas: status background auto-offline, tanpa angka berlebih. */
export function autoOfflineSubtitle(p: AutoOfflineProgress, enabled: boolean): string {
  if (!enabled) return 'Unduh otomatis nonaktif.'
  switch (p.status) {
    case 'blocked':
      return p.reason === 'offline'
        ? 'Ditunda: perangkat offline.'
        : p.reason === 'slow'
          ? 'Ditunda: koneksi lambat.'
          : 'Ditunda: mode hemat data.'
    case 'running':
      return p.active + p.queued > 0
        ? `Mengunduh ${p.active} chapter · ${p.queued} antrean`
        : 'Menyiapkan unduhan…'
    case 'failed':
      return 'Unduhan gagal. Akan dicoba lagi.'
    case 'partial':
      return `${p.completed} tersimpan · ${p.failed} gagal`
    case 'completed':
      return p.completed > 0 ? `${p.completed} chapter tersimpan` : 'Belum ada chapter baru.'
    default:
      return 'Siap mengunduh otomatis.'
  }
}

export function updateSnoozeTarget(titleKey: string, target: SnoozeTarget): void {
  setFavoriteSnooze(titleKey, target)
  if (getUser()) {
    void notifApi.setSnooze(titleKey, target).catch(() => {})
  }
}

/**
 * Kontrol preferensi per favorit:
 * 1. Pemilih preset "Tabung Chapter" (Mati / +3 ch / +5 ch / +10 ch)
 * 2. Toggle "Auto-Offline" (unduh otomatis maks 10 chapter terbaru)
 */
export default function FavoritePrefsControl({
  titleKey,
  compact = false,
  className = '',
}: {
  titleKey: string
  compact?: boolean
  className?: string
}) {
  const [meta, setMeta] = useState(() => readFavMeta(titleKey))
  const [autoOff, setAutoOff] = useState(() => isAutoOffline(titleKey))
  const [progress, setProgress] = useState<AutoOfflineProgress>(() => getAutoOfflineProgress())

  useEffect(() => {
    const syncFav = () => setMeta(readFavMeta(titleKey))
    const syncOff = () => setAutoOff(isAutoOffline(titleKey))
    const syncProgress = (e: Event) => {
      const detail = (e as CustomEvent<AutoOfflineProgress>).detail
      if (detail) setProgress(detail)
    }
    syncFav()
    syncOff()
    setProgress(getAutoOfflineProgress())
    window.addEventListener('rak-change', syncFav)
    window.addEventListener('rak-snooze-sync', syncFav)
    window.addEventListener(AUTO_OFFLINE_EVENT, syncOff)
    window.addEventListener(AUTO_OFFLINE_PROGRESS_EVENT, syncProgress)
    return () => {
      window.removeEventListener('rak-change', syncFav)
      window.removeEventListener('rak-snooze-sync', syncFav)
      window.removeEventListener(AUTO_OFFLINE_EVENT, syncOff)
      window.removeEventListener(AUTO_OFFLINE_PROGRESS_EVENT, syncProgress)
    }
  }, [titleKey])

  return (
    <div
      className={`rounded-xl border border-ink-800 bg-ink-900/80 ${compact ? 'px-2.5 py-2' : 'px-3.5 py-3'} ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11.5px] font-semibold text-ink-300">Tabung Chapter</span>
          <span className="text-[11px] text-ink-500">Tahan notifikasi sampai terkumpul beberapa chapter baru untuk baca maraton.</span>
          {meta.snoozeTarget > 0 && (
            meta.harvestReady ? (
              <span className="rounded-full bg-brand-amber px-2 py-0.5 text-[10.5px] font-bold text-white">
                Siap Panen!
              </span>
            ) : (
              <span className="rounded-full border border-ink-700 bg-ink-850 px-2 py-0.5 text-[10.5px] font-medium text-ink-400">
                Tabungan {meta.snoozedCount}/{meta.snoozeTarget}
              </span>
            )
          )}
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={autoOff}
          onClick={() => setAutoOff(toggleAutoOffline(titleKey))}
          className={`inline-flex min-h-9 touch-manipulation items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber ${
            autoOff
              ? 'border-brand-amber/60 bg-brand-amber/15 text-brand-amber'
              : 'border-ink-700 bg-ink-850 text-ink-400'
          }`}
        >
          <span
            aria-hidden="true"
            className={`size-2 rounded-full ${autoOff ? 'bg-brand-amber' : 'bg-ink-600'}`}
          />
          Auto-Offline
        </button>
      </div>

      <p
        role="status"
        aria-live="polite"
        className={`mt-1.5 text-[10.5px] ${autoOff ? 'text-ink-400' : 'text-ink-600'}`}
      >
        {autoOfflineSubtitle(progress, autoOff)}
      </p>

      <div
        role="group"
        aria-label="Preset Tabung Chapter"
        className="mt-2 flex flex-wrap gap-1.5"
      >
        {SNOOZE_PRESETS.map((p) => {
          const active = meta.snoozeTarget === p.value
          return (
            <button
              key={p.value}
              type="button"
              aria-pressed={active}
              onClick={() => updateSnoozeTarget(titleKey, p.value)}
              className={`min-h-9 touch-manipulation rounded-lg px-2.5 py-1 text-[11.5px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber ${
                active
                  ? 'bg-brand-amber text-white'
                  : 'border border-ink-700 bg-ink-850 text-ink-300 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-800'
              }`}
            >
              {p.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}
