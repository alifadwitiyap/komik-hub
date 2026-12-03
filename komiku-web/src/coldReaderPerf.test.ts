import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadChapter, clearEarlyChapter } from './readerSource'

const root = join(__dirname, '..')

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
})
