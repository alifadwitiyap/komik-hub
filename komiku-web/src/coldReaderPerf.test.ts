import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadChapter, clearEarlyChapter } from './readerSource'
import { pickHeadstartWidth, READER_WIDTHS } from './imgUrl'
import { canDirectCdn } from './imgUrl'
import { slowLink } from './imgUrl'

const root = join(__dirname, '..')

function stubNet(saveData = false, effectiveType = '4g'): void {
  vi.stubGlobal('navigator', {
    connection: { saveData, effectiveType },
  })
}

describe('Cold reader early-fetch & zero-stale-cache contract', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal('window', {})
    clearEarlyChapter()
  })

  afterEach(() => {
    clearEarlyChapter()
    vi.unstubAllGlobals()
  })

  it('loadChapter consumes window.__KOMIK_EARLY_CHAPTER__ on cold load', async () => {
    const mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)
    ;(window as unknown as Record<string, unknown>).__KOMIK_EARLY_CHAPTER__ = {
      key: 'komiku:688:84',
      url: '/api/unified/chapter/komiku%3A688/84',
      startedAt: Date.now(),
      promise: Promise.resolve({
        title: 'Chapter 84',
        number: '84',
        source: 'komiku',
        series_title: 'Test Series',
        title_key: 'test-series',
        images: ['https://img.komiku.org/1.webp'],
        prev: null,
        next: null,
        direct_cdn_enabled: true,
      }),
    }

    const res = await loadChapter('komiku:688:84')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(res.images).toEqual(['https://img.komiku.org/1.webp'])
    expect(res.direct_cdn_enabled).toBe(true)
  })

  it('loadChapter falls back to network if early promise rejects', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          title: 'Chapter 1',
          number: '1',
          source: 'mgkomik',
          images: ['https://static1.mgis.my.id/p1.jpg'],
          prev: null,
          next: null,
          direct_cdn_enabled: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', mockFetch)
    ;(window as unknown as Record<string, unknown>).__KOMIK_EARLY_CHAPTER__ = {
      key: 'mgkomik:test:1',
      url: '/api/unified/chapter/mgkomik%3Atest/1',
      startedAt: Date.now(),
      promise: Promise.reject(new Error('HTTP 502')),
    }

    const res = await loadChapter('mgkomik:test:1')
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(res.source).toBe('mgkomik')
    expect(res.images).toEqual(['https://static1.mgis.my.id/p1.jpg'])
  })

  it('loadChapter bypasses early entry and sends ?refresh=1 + X-Komik-Bypass-Cache on forceRefresh', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          title: 'Chapter 165',
          number: '165',
          source: 'komikindo',
          images: ['https://bukansiapasiapa.lol/1.jpg'],
          prev: null,
          next: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', mockFetch)
    ;(window as unknown as Record<string, unknown>).__KOMIK_EARLY_CHAPTER__ = {
      key: 'komikindo:abc:165',
      url: '/api/unified/chapter/komikindo%3Aabc/165',
      startedAt: Date.now(),
      promise: Promise.resolve({ images: ['https://stale.invalid/old.jpg'] }),
    }

    const res = await loadChapter('komikindo:abc:165', undefined, { forceRefresh: true })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [reqUrl, reqInit] = mockFetch.mock.calls[0]
    expect(String(reqUrl)).toContain('?refresh=1')
    expect((reqInit as RequestInit).cache).toBe('no-store')
    expect(((reqInit as RequestInit).headers as Record<string, string>)['X-Komik-Bypass-Cache']).toBe('1')
    expect(res.images).toEqual(['https://bukansiapasiapa.lol/1.jpg'])
  })

  it('ComicImage uses imgDirect(url, buster) on Direct CDN and falls back to proxy on manual reload', () => {
    const comicImgSrc = readFileSync(join(root, 'src/components/ComicImage.tsx'), 'utf8')
    expect(comicImgSrc).toContain('imgDirect(url, buster || undefined)')
    expect(comicImgSrc).toContain('if (useDirectCdn) setForceProxyFallback(true)')
  })

  it('nginx.conf /img passes through backend Cache-Control without forcing immutable on errors', () => {
    const nginx = readFileSync(join(root, 'nginx.conf'), 'utf8')
    const imgBlock = nginx.slice(nginx.indexOf('location ~ ^/img(/|$)'))
    const endIdx = imgBlock.indexOf('\n    }')
    const block = imgBlock.slice(0, endIdx)
    expect(block).not.toContain('proxy_hide_header Cache-Control')
    expect(block).not.toContain('add_header Cache-Control "public, max-age=31536000, immutable" always')
  })

  it('sw.js checks GET before forceBypass and supports PURGE_URL', () => {
    const sw = readFileSync(join(root, 'public/sw.js'), 'utf8')
    const methodIdx = sw.indexOf("if (req.method !== 'GET') return")
    const bypassIdx = sw.indexOf('const forceBypass =')
    expect(methodIdx).toBeGreaterThan(-1)
    expect(bypassIdx).toBeGreaterThan(methodIdx)
    expect(sw).toContain("event.data.type === 'PURGE_URL'")
  })

  it('pickHeadstartWidth: DPR-aware, pageWidth-aware, capped on small screens', () => {
    stubNet()
    // Mobile ≤520px CSS never selects above 640 even at DPR 3 (matches
    // ComicImage.tsx:478-480): need = 390*2 = 780 → capped to 640.
    expect(pickHeadstartWidth(390, 3, 'penuh')).toBe(640)
    expect(pickHeadstartWidth(390, 3, 'standar')).toBe(640)
    expect(pickHeadstartWidth(390, 3, 'kompak')).toBe(640)
    expect(pickHeadstartWidth(390, 1, 'kompak')).toBe(480)
    // Wide desktop, DPR 1: standar → 768→900, lebar → 1024→1280, penuh→1280.
    expect(pickHeadstartWidth(1440, 1, 'standar')).toBe(900)
    expect(pickHeadstartWidth(1440, 1, 'lebar')).toBe(1280)
    expect(pickHeadstartWidth(1440, 1, 'penuh')).toBe(1280)
    // DPR is clamped to [1,2]; 3x on desktop asks for 2*cssW at most.
    expect(pickHeadstartWidth(1280, 3, 'lebar')).toBe(1280)
    expect(pickHeadstartWidth(1280, 0.5, 'kompak')).toBe(640)
    // Defaults come from window when arguments are omitted.
    vi.stubGlobal('window', {
      innerWidth: 1440, devicePixelRatio: 2,
      localStorage: {
        getItem: (k: string) =>
          k === 'komiku.web.reader.settings.v1'
            ? JSON.stringify({ pageWidth: 'lebar', prefetchMode: 'seimbang' })
            : null,
      },
    })
    expect(pickHeadstartWidth()).toBe(1280)
    expect(READER_WIDTHS).toEqual([480, 640, 900, 1280])
  })

  it('pickHeadstartWidth forces 480 on a slow link regardless of DPR/pageWidth', () => {
    stubNet(false, 'slow-2g')
    expect(slowLink()).toBe(true)
    expect(pickHeadstartWidth(1440, 3, 'penuh')).toBe(480)
    stubNet(true, '4g')
    expect(slowLink()).toBe(true)
    expect(pickHeadstartWidth(1920, 2, 'lebar')).toBe(480)
  })

  it('index.html inline DIRECT_HOSTS matches DIRECT_CDN_HOSTS and syncs headstart fetch', () => {
    const boot = readFileSync(join(root, 'index.html'), 'utf8')
    // Parse the inline DIRECT_HOSTS object literal (JS, not JSON) — keys are
    // single-quoted with a trailing `: 1`.
    const hostBlock = boot.slice(boot.indexOf('var DIRECT_HOSTS = {'), boot.indexOf('var p0 = fetch'))
    const inlineHosts = Array.from(hostBlock.matchAll(/'([a-z0-9.-]+)'\s*:\s*1/g), (m) => m[1])
    // The real source of truth is exported from imgUrl.ts.
    const imgUrlSrc = readFileSync(join(root, 'src/imgUrl.ts'), 'utf8')
    const cdnBlock = imgUrlSrc.slice(
      imgUrlSrc.indexOf('DIRECT_CDN_HOSTS: ReadonlySet<string> = new Set(['),
      imgUrlSrc.indexOf('export function canDirectCdn'),
    )
    const sourceHosts = Array.from(cdnBlock.matchAll(/'([a-z0-9.-]+)'/g), (m) => m[1])

    expect(inlineHosts).toContain('direct-stor.berkasdrive.com')
    // Wave 2: host direct-CDN baru wajib dikenali di dua tempat (inline & source).
    expect(inlineHosts).toContain('cdn.jsdelivr.net')
    expect(inlineHosts).toContain('v2.yuucdn.net')
    expect(sourceHosts).toContain('cdn.jsdelivr.net')
    expect(sourceHosts).toContain('v2.yuucdn.net')
    expect(new Set(inlineHosts)).toEqual(new Set(sourceHosts))
    expect(inlineHosts).toHaveLength(sourceHosts.length)

    // Settings key real (dengan fallback lama), lebar DPR-aware, preload 3 panel.
    expect(boot).toContain("localStorage.getItem('komiku.web.reader.settings.v1')")
    expect(boot).toContain("localStorage.getItem('komik-reader-settings')")
    expect(boot).toMatch(/'X-Komik-Width'\]\s*=\s*String\(headstartW\)/)
    expect(boot).toContain('var candidates = vw <= 520 ? [480, 640] : [480, 640, 900, 1280]')
    expect(boot).toContain("var need = Math.ceil(cssW * Math.min(Math.max(dpr, 1), 2))")
    expect(boot).toContain("i === 0 ? 'high' : 'auto'")
    expect(boot).toContain("var eagerCount = slow || prefetchMode === 'hemat' ? 1 : 3")
  })

  it('canDirectCdn recognizes cdn.jsdelivr.net & v2.yuucdn.net (https only, exact host)', () => {
    expect(canDirectCdn('https://cdn.jsdelivr.net/npm/pkg/file.webp')).toBe(true)
    expect(canDirectCdn('https://v2.yuucdn.net/chapter/1.webp')).toBe(true)
    expect(canDirectCdn('https://cdn.jsdelivr.net.evil.com/x.webp')).toBe(false)
    expect(canDirectCdn('http://cdn.jsdelivr.net/x.webp')).toBe(false)
    expect(canDirectCdn('https://bukansiapasiapa.lol/x.webp')).toBe(false)
  })
})
