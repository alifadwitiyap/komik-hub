import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { getUser } from '../account'
import { notifApi } from '../api'
import { imgSrc } from '../imgUrl'
import * as rakStore from '../rakStore'
import type { CalendarItem } from '../types'

export const OVERDUE_THRESHOLD_MS = 86_400_000

export interface CalendarDayBucket {
  dayIndex: number
  label: string
  dateMs: number
  items: CalendarItem[]
}

export interface GroupedCalendar {
  days: CalendarDayBucket[]
  uncertain: CalendarItem[]
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

const DAY_FMT = new Intl.DateTimeFormat('id-ID', {
  weekday: 'long',
  day: 'numeric',
  month: 'short',
})

export function isCalendarOverdue(item: Pick<CalendarItem, 'overdue_ms'>): boolean {
  return typeof item.overdue_ms === 'number' && item.overdue_ms > OVERDUE_THRESHOLD_MS
}

/**
 * Kelompokkan item kalender menjadi tepat 7 hari mulai dari Hari ini,
 * ditambah bagian terpisah "Jadwal belum ditentukan" untuk item tanpa estimasi
 * (atau di luar rentang 7 hari). Item terlambat (>24 jam) tetap tampil di
 * Hari ini dengan flag overdue.
 */
export function groupCalendarItems(
  items: CalendarItem[],
  nowMs: number = Date.now(),
): GroupedCalendar {
  const todayStart = startOfLocalDay(nowMs)
  const days: CalendarDayBucket[] = Array.from({ length: 7 }, (_, i) => {
    const dateMs = todayStart + i * OVERDUE_THRESHOLD_MS
    const label =
      i === 0 ? 'Hari ini' : i === 1 ? 'Besok' : DAY_FMT.format(new Date(dateMs))
    return { dayIndex: i, label, dateMs, items: [] }
  })
  const uncertain: CalendarItem[] = []

  for (const item of items) {
    const est = item.next_estimate_at
    if (est == null || !Number.isFinite(est)) {
      uncertain.push(item)
      continue
    }
    const estDay = startOfLocalDay(est)
    const diffDays = Math.round((estDay - todayStart) / OVERDUE_THRESHOLD_MS)
    if (diffDays <= 0) {
      // Sudah lewat atau jatuh hari ini → tampilkan di Hari ini
      days[0].items.push(item)
    } else if (diffDays < 7) {
      days[diffDays].items.push(item)
    } else {
      uncertain.push(item)
    }
  }

  for (const d of days) {
    d.items.sort((a, b) => (a.next_estimate_at ?? 0) - (b.next_estimate_at ?? 0))
  }

  return { days, uncertain }
}

function fallbackFromFavorites(favorites: rakStore.FavoriteEntry[]): CalendarItem[] {
  return favorites.map((f) => ({
    title_key: f.title_key,
    title: f.title,
    handle: f.handle,
    cover_url: f.cover_url,
    source: f.source,
    next_estimate_at: null,
    interval_ms: null,
    confidence: null,
    last_updated_at: null,
    overdue_ms: null,
  }))
}

export default function ReleaseCalendar({
  favorites,
}: {
  favorites: rakStore.FavoriteEntry[]
}) {
  const [items, setItems] = useState<CalendarItem[] | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const controller = new AbortController()
    let active = true

    async function load() {
      if (!getUser()) {
        if (active) {
          setItems(fallbackFromFavorites(favorites))
          setLoading(false)
        }
        return
      }
      try {
        const res = await notifApi.calendar(controller.signal)
        if (active) {
          setItems(res.items.length > 0 ? res.items : fallbackFromFavorites(favorites))
          setLoading(false)
        }
      } catch {
        if (active && !controller.signal.aborted) {
          setItems(fallbackFromFavorites(favorites))
          setLoading(false)
        }
      }
    }

    void load()
    return () => {
      active = false
      controller.abort()
    }
  }, [favorites])

  const grouped = useMemo(
    () => groupCalendarItems(items ?? fallbackFromFavorites(favorites)),
    [items, favorites],
  )

  if (loading && !items) {
    return (
      <div className="rounded-xl border border-ink-800 bg-ink-900 p-6 text-center text-[12.5px] text-ink-400">
        Memuat jadwal rilis…
      </div>
    )
  }

  if (favorites.length === 0 && (items?.length ?? 0) === 0) {
    return (
      <div className="rounded-xl border border-ink-800 bg-ink-900 p-6 text-center text-[12.5px] text-ink-400">
        Belum ada komik favorit untuk ditampilkan di kalender rilis.
      </div>
    )
  }

  // Seluruh minggu kosong (tidak ada satu pun item ber-estimasi, dan tidak ada
  // bagian "belum ditentukan"): satu kalimat ringkas menggantikan 7 kotak
  // "Tidak ada perkiraan rilis." yang isinya sama semua.
  const weekEmpty =
    grouped.days.every((d) => d.items.length === 0) && grouped.uncertain.length === 0

  if (weekEmpty) {
    return (
      <div className="rounded-xl border border-ink-800 bg-ink-900 p-6 text-center text-[12.5px] text-ink-400">
        Tidak ada perkiraan rilis dalam 7 hari ke depan.
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
        {grouped.days.map((day) => (
          <section
            key={day.dayIndex}
            aria-label={`Jadwal ${day.label}`}
            className="h-fit rounded-xl border border-ink-800 bg-ink-900/70 p-3"
          >
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-[12.5px] font-bold text-ink-100">{day.label}</h3>
              {day.items.length > 0 && (
                <span className="rounded-full bg-ink-850 px-2 py-0.5 text-[10.5px] font-semibold text-ink-300">
                  {day.items.length} seri
                </span>
              )}
            </div>

            {day.items.length === 0 ? (
              // Hari kosong di tengah minggu yang tidak kosong: cukup strip
              // netral, bukan kalimat penuh yang berulang di tiap kolom.
              <p className="text-[11.5px] text-ink-500" aria-label="Tidak ada perkiraan rilis">
                —
              </p>
            ) : (
              <ul className="space-y-2">
                {day.items.map((item) => (
                  <CalendarRow key={item.title_key} item={item} />
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>

      {grouped.uncertain.length > 0 && (
        <section
          aria-label="Jadwal belum ditentukan"
          className="rounded-xl border border-ink-800 bg-ink-900/50 p-3"
        >
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-[12.5px] font-bold text-ink-300">Jadwal belum ditentukan</h3>
            <span className="rounded-full bg-ink-850 px-2 py-0.5 text-[10.5px] font-semibold text-ink-400">
              {grouped.uncertain.length} seri
            </span>
          </div>
          <ul className="space-y-2">
            {grouped.uncertain.map((item) => (
              <CalendarRow key={item.title_key} item={item} />
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

function CalendarRow({ item }: { item: CalendarItem }) {
  const overdue = isCalendarOverdue(item)
  return (
    <li>
      <Link
        to={`/manga/${item.handle}`}
        className="flex min-h-11 items-center gap-3 rounded-xl border border-ink-800 bg-ink-950/70 p-2 transition-colors active:scale-[0.98] [@media(hover:hover)_and_(pointer:fine)]:hover:border-ink-700"
      >
        <div className="h-12 w-9 shrink-0 overflow-hidden rounded-lg bg-ink-850">
          {item.cover_url ? (
            <img
              src={imgSrc(item.cover_url, 180)}
              alt=""
              loading="lazy"
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="grid h-full w-full place-items-center text-[10px] font-bold text-ink-500">
              {item.title.slice(0, 2).toUpperCase()}
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold text-ink-100">{item.title}</p>
          <p className="truncate text-[11px] text-ink-400">
            {item.source}
            {item.next_estimate_at
              ? ` · Perkiraan ${new Date(item.next_estimate_at).toLocaleDateString('id-ID', {
                  day: 'numeric',
                  month: 'short',
                })}`
              : ' · Menunggu data rilis'}
          </p>
        </div>
        {overdue && (
          <span className="shrink-0 rounded-full border border-brand-amber/40 bg-brand-amber/15 px-2 py-0.5 text-[10.5px] font-bold text-brand-amber">
            Terlambat dari jadwal biasa
          </span>
        )}
      </Link>
    </li>
  )
}
