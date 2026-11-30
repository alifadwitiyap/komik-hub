import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

function installLocalStorage() {
  const store = new Map<string, string>()
  const mock: Storage = {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (k) => store.get(k) ?? null,
    key: (i) => Array.from(store.keys())[i] ?? null,
    removeItem: (k) => {
      store.delete(k)
    },
    setItem: (k, v) => {
      store.set(k, v)
    },
  }
  Object.defineProperty(globalThis, 'localStorage', {
    value: mock,
    configurable: true,
    writable: true,
  })
}

describe('Fase 2: Nabung Chapter (rakStore + readingQueue)', () => {
  beforeEach(() => {
    installLocalStorage()
    vi.resetModules()
  })

  it('menyimpan preset snooze 0/3/5/10 dan sinkronisasi meta panen', async () => {
    const rakStore = await import('./rakStore')
    rakStore.toggleFavorite({
      title_key: 'solo-leveling',
      title: 'Solo Leveling',
      cover_url: null,
      handle: 'komiku:1',
      source: 'komiku',
    })

    rakStore.setFavoriteSnooze('solo-leveling', 5)
    let fav = rakStore.listFavorites().find((f) => f.title_key === 'solo-leveling')
    expect(fav?.snooze_target).toBe(5)
    expect(fav?.harvest_ready).toBe(false)

    rakStore.syncFavoriteSnoozeMeta([
      { title_key: 'solo-leveling', snooze_target: 5, snoozed_count: 5, harvest_ready: true },
    ])
    fav = rakStore.listFavorites().find((f) => f.title_key === 'solo-leveling')
    expect(fav?.snoozed_count).toBe(5)
    expect(fav?.harvest_ready).toBe(true)

    rakStore.setFavoriteSnooze('solo-leveling', 0)
    fav = rakStore.listFavorites().find((f) => f.title_key === 'solo-leveling')
    expect(fav?.snooze_target).toBe(0)
    expect(fav?.snoozed_count).toBe(0)
    expect(fav?.harvest_ready).toBe(false)
  })

  it('collectQueueItems mengenali notifikasi panen tabungan', async () => {
    const { collectQueueItems, harvestMarathonHref, isHarvestNotif } = await import('./readingQueue')
    const now = Date.now()
    const items = collectQueueItems(
      [
        {
          title_key: 'one-piece',
          title: 'One Piece',
          cover_url: null,
          handle: 'komiku:99',
          source: 'komiku',
          loved_at: now - 1000,
        },
      ],
      { 'one-piece': 1 },
      {
        'one-piece': {
          id: 'h1',
          title_key: 'one-piece',
          title: 'One Piece',
          handle: 'komiku:99',
          chapter: '1120',
          sources: ['komiku'],
          at: now,
          read: false,
          kind: 'harvest',
          unread_chapters: 5,
        },
      },
    )

    expect(items).toHaveLength(1)
    expect(items[0].isHarvest).toBe(true)
    expect(items[0].unreadCount).toBe(5)
    expect(isHarvestNotif({ kind: 'harvest' })).toBe(true)
    expect(harvestMarathonHref('komiku:99', '1120')).toBe('/maraton/komiku%3A99/1120')
  })
})

describe('Fase 3: Kalender Rilis Mingguan (ReleaseCalendar)', () => {
  it('mengelompokkan 7 hari dari Hari ini + Jadwal belum menentu + badge terlambat >24 jam', async () => {
    const { groupCalendarItems, isCalendarOverdue, OVERDUE_THRESHOLD_MS } = await import(
      './components/ReleaseCalendar'
    )
    const now = new Date(2026, 10, 30, 12, 0, 0).getTime()
    const dayMs = 86_400_000

    const grouped = groupCalendarItems(
      [
        {
          title_key: 'a',
          title: 'Seri Hari Ini',
          handle: 'komiku:1',
          cover_url: null,
          source: 'komiku',
          next_estimate_at: now + 3600_000,
          interval_ms: 7 * dayMs,
          confidence: 'high',
          last_updated_at: now - 7 * dayMs,
          overdue_ms: null,
        },
        {
          title_key: 'b',
          title: 'Seri Terlambat',
          handle: 'komiku:2',
          cover_url: null,
          source: 'komiku',
          next_estimate_at: now - 2 * dayMs,
          interval_ms: 7 * dayMs,
          confidence: 'medium',
          last_updated_at: now - 9 * dayMs,
          overdue_ms: OVERDUE_THRESHOLD_MS + 1000,
        },
        {
          title_key: 'c',
          title: 'Seri Besok',
          handle: 'komiku:3',
          cover_url: null,
          source: 'komiku',
          next_estimate_at: now + dayMs,
          interval_ms: 7 * dayMs,
          confidence: 'high',
          last_updated_at: now - 6 * dayMs,
          overdue_ms: null,
        },
        {
          title_key: 'd',
          title: 'Seri Belum Menentu',
          handle: 'komiku:4',
          cover_url: null,
          source: 'komiku',
          next_estimate_at: null,
          interval_ms: null,
          confidence: null,
          last_updated_at: null,
          overdue_ms: null,
        },
      ],
      now,
    )

    expect(grouped.days).toHaveLength(7)
    expect(grouped.days[0].label).toBe('Hari ini')
    expect(grouped.days[1].label).toBe('Besok')
    expect(grouped.days[0].items.map((i) => i.title_key)).toEqual(['b', 'a'])
    expect(grouped.days[1].items.map((i) => i.title_key)).toEqual(['c'])
    expect(grouped.uncertain.map((i) => i.title_key)).toEqual(['d'])

    expect(isCalendarOverdue({ overdue_ms: OVERDUE_THRESHOLD_MS + 1 })).toBe(true)
    expect(isCalendarOverdue({ overdue_ms: OVERDUE_THRESHOLD_MS })).toBe(false)
    expect(isCalendarOverdue({ overdue_ms: null })).toBe(false)
  })
})

describe('Fase 4: Auto-Offline & Service Worker Push', () => {
  beforeEach(() => {
    installLocalStorage()
    vi.resetModules()
  })

  it('opt-in Auto-Offline per title_key dan cleanup chapter yang sudah dibaca', async () => {
    const autoOffline = await import('./autoOffline')
    const readMarks = await import('./readMarks')

    expect(autoOffline.MAX_AUTO_OFFLINE_CHAPTERS).toBe(10)
    expect(autoOffline.isAutoOffline('solo-leveling')).toBe(false)

    expect(autoOffline.toggleAutoOffline('solo-leveling')).toBe(true)
    expect(autoOffline.isAutoOffline('solo-leveling')).toBe(true)
    expect(autoOffline.listAutoOfflineKeys()).toEqual(['solo-leveling'])

    // Simulasikan cache 2 chapter, lalu tandai 1 sudah dibaca
    localStorage.setItem(
      'komik-auto-offline-v1',
      JSON.stringify({
        enabled: { 'solo-leveling': true },
        cached: {
          'solo-leveling': [
            { number: '10', handle: 'komiku:1', images: ['https://cdn.example/1.jpg'], cachedAt: 1000 },
            { number: '11', handle: 'komiku:1', images: ['https://cdn.example/2.jpg'], cachedAt: 2000 },
          ],
        },
      }),
    )

    readMarks.markChapterRead('solo-leveling', '10')
    const removed = await autoOffline.cleanupReadAutoOfflineChapters()
    expect(removed).toBe(1)
    expect(autoOffline.getAutoOfflineCached('solo-leveling').map((c) => c.number)).toEqual(['11'])
  })

  it('public/sw.js memiliki listener push dan notificationclick', () => {
    const swSrc = readFileSync(resolve(__dirname, '../public/sw.js'), 'utf8')
    expect(swSrc).toContain("addEventListener('push'")
    expect(swSrc).toContain("addEventListener('notificationclick'")
    expect(swSrc).toContain('bestEffortPrefetch')
    expect(swSrc).toContain('/manga/')
    expect(swSrc).toContain('/baca/')
  })
})
