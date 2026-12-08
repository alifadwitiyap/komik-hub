/**
 * offlineFeedPoorNet.test.ts — regresi jaringan jelek / hemat data:
 *  1. chapterOffline: tepat SATU request per halaman, dengan URL optimal
 *     (640w di HP normal, 900w di desktop normal, `w=480&tier=lite` di hemat).
 *  2. autoOffline.purgeChapterImagesFromCache: menghapus lebar standar DAN
 *     kunci `tier=lite` supaya tidak ada entri yatim di Cache Storage.
 *  3. Home.tsx: mode hemat melewati fetch legacy `/api/homepage` dan
 *     menampilkan banner non-blocking saat feed tersimpan dipakai ulang
 *     (diverifikasi lewat source contract — render DOM butuh environment jsdom).
 *
 * Run: npx vitest run src/offlineFeedPoorNet.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6]
const RAW = 'https://img.komiku.org/p/01.png'
const ENC = encodeURIComponent(RAW)

function pngResponse() {
  return {
    ok: true,
    headers: { get: () => null },
    arrayBuffer: async () => new Uint8Array(PNG).buffer,
  } as unknown as Response
}

function memStorage() {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  }
}

/** Pasang navigator/window sebelum modul di-import (helper baca settle-time). */
function stubEnv(opts: { hemat?: boolean; mobile?: boolean; saveData?: boolean }) {
  localStorage.clear()
  if (opts.hemat) {
    localStorage.setItem('komiku.web.reader.settings.v1', JSON.stringify({ networkQuality: 'hemat' }))
  }
  vi.stubGlobal('navigator', {
    onLine: true,
    connection: { saveData: !!opts.saveData, effectiveType: opts.saveData ? '2g' : '4g' },
  })
  vi.stubGlobal('window', {
    innerWidth: opts.mobile ? 390 : 1280,
    dispatchEvent: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memStorage())
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('chapterOffline — 1-width download di poor net', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => pngResponse()))
  })

  it('normal desktop: tepat 1 request per halaman memakai w=900', async () => {
    stubEnv({})
    const { downloadChapterImages } = await import('./chapterOffline')
    const res = await downloadChapterImages([RAW, 'https://img.komiku.org/p/02.png'])
    expect(res).toEqual({ ok: 2, fail: 0 })
    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledTimes(2) // 1 per halaman, bukan 4
    expect(String(fetchMock.mock.calls[0][0])).toContain('&w=900')
  })

  it('normal mobile (≤520px): 1 request per halaman memakai w=640', async () => {
    stubEnv({ mobile: true })
    const { downloadChapterImages } = await import('./chapterOffline')
    await downloadChapterImages([RAW])
    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`/img/p.webp?u=${ENC}&w=640`)
  })

  it('hemat (prefetchMode=hemat): 1 request memakai w=480&tier=lite', async () => {
    stubEnv({ hemat: true })
    const { downloadChapterImages } = await import('./chapterOffline')
    await downloadChapterImages([RAW])
    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`/img/p.webp?u=${ENC}&w=480&tier=lite`)
  })

  it('slow link (Save-Data) juga memakai tier=lite walaupun prefetch normal', async () => {
    stubEnv({ saveData: true, mobile: true })
    const { downloadChapterImages } = await import('./chapterOffline')
    await downloadChapterImages([RAW])
    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toContain('tier=lite')
  })

  it('networkQuality=hd mengalahkan prefetchMode=hemat (tetap normal)', async () => {
    localStorage.setItem(
      'komiku.web.reader.settings.v1',
      JSON.stringify({ networkQuality: 'hd', prefetchMode: 'hemat' }),
    )
    stubEnv({ mobile: true })
    // stubEnv membersihkan storage: set ulang setelah stubEnv.
    localStorage.setItem(
      'komiku.web.reader.settings.v1',
      JSON.stringify({ networkQuality: 'hd', prefetchMode: 'hemat' }),
    )
    const { downloadChapterImages } = await import('./chapterOffline')
    await downloadChapterImages([RAW])
    const fetchMock = vi.mocked(fetch)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`/img/p.webp?u=${ENC}&w=640`)
  })

  it('host non-proxyable: fallback ke 1 URL asli', async () => {
    stubEnv({})
    const outside = 'https://example.com/page.png'
    const { downloadChapterImages } = await import('./chapterOffline')
    await downloadChapterImages([outside])
    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(outside)
  })

  it('x-komiku-cached=0 tetap gagal walaupun byte gambar valid', async () => {
    stubEnv({})
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      headers: { get: (k: string) => (k.toLowerCase() === 'x-komiku-cached' ? '0' : null) },
      arrayBuffer: async () => new Uint8Array(PNG).buffer,
    } as unknown as Response)))
    const { downloadChapterImages } = await import('./chapterOffline')
    expect(await downloadChapterImages([RAW])).toEqual({ ok: 0, fail: 1 })
  })
})

describe('autoOffline.purgeChapterImagesFromCache — bersihkan tier=lite', () => {
  it('menghapus 4 lebar standar DAN kunci 480/640 tier=lite', async () => {
    stubEnv({})
    const deleted: string[] = []
    const fakeCache = {
      delete: async (u: string) => {
        deleted.push(u)
        return true
      },
    }
    vi.stubGlobal('caches', {
      open: async () => fakeCache,
    })
    const { purgeChapterImagesFromCache } = await import('./autoOffline')
    await purgeChapterImagesFromCache([RAW])
    for (const w of [480, 640, 900, 1280]) {
      expect(deleted).toContain(`/img/p.webp?u=${ENC}&w=${w}`)
    }
    expect(deleted).toContain(`/img/p.webp?u=${ENC}&w=480&tier=lite`)
    expect(deleted).toContain(`/img/p.webp?u=${ENC}&w=640&tier=lite`)
  })

  it('array kosong → tidak menyentuh Cache Storage', async () => {
    stubEnv({})
    const open = vi.fn()
    vi.stubGlobal('caches', { open })
    const { purgeChapterImagesFromCache } = await import('./autoOffline')
    await purgeChapterImagesFromCache([])
    expect(open).not.toHaveBeenCalled()
  })
})

describe('Home.tsx — lean feed kontrak source', () => {
  const here = join(fileURLToPath(new URL('.', import.meta.url)))
  const root = join(here, '..')
  const homeSrc = readFileSync(join(root, 'src/pages/Home.tsx'), 'utf8')

  it('mode hemat melewati /api/homepage (legacy fetch di-gate)', () => {
    expect(homeSrc).toMatch(/const hemat = useEffectiveHemat\(\)/)
    expect(homeSrc).toMatch(/if \(!hemat && !ctrl\.signal\.aborted\) void load\(ctrl\.signal\)/)
    expect(homeSrc).toMatch(/if \(!hemat\) legacyTimer = setTimeout\(startLegacy, 120\)/)
    // unified home tetap dijalankan (satu-satunya jalur feed saat hemat).
    expect(homeSrc).toMatch(/\.home\(ctrl\.signal\)/)
  })

  it('menggunakan isEffectiveHemat + subscribeNetworkMode + coverWidth (tanpa helper lokal)', async () => {
    // Set preferensi lewat readerSettings: coverWidth membaca networkMode.
    const { READER_SETTINGS_KEY } = await import('./readerSettings')
    localStorage.setItem(READER_SETTINGS_KEY, JSON.stringify({ networkQuality: 'hemat' }))
    const { resetNetworkModeForTest } = await import('./networkMode')
    resetNetworkModeForTest()
    expect(homeSrc).toContain("import { isEffectiveHemat, subscribeNetworkMode } from '../networkMode'")
    expect(homeSrc).toContain("import { coverWidth, imgSrc, imgUrl } from '../imgUrl'")
    expect(homeSrc).not.toContain('function isHematNetwork')
    expect(homeSrc).not.toContain('function effectiveCoverWidth')
    const { coverWidth } = await import('./imgUrl')
    expect(coverWidth(640)).toBe(320)
    expect(coverWidth(400)).toBe(200)
    expect(coverWidth(200)).toBe(160)
  })

  it('banner cached non-blocking hadir, bukan layar error penuh', () => {
    expect(homeSrc).toContain('Menampilkan data tersimpan · Coba lagi')
    expect(homeSrc).toMatch(/showCachedBanner/)
    expect(homeSrc).toMatch(/error && !showCachedBanner/)
  })
})
