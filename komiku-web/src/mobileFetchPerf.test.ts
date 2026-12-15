/** Kontrak mobile first-load + cache hygiene + SSE/nginx/docker persistence.
 *
 * Assertion `?raw` mengunci literal sumber (Vitest env = 'node') — pola yang
 * sama dipakai pwaInstall/chunkRecovery/mobileShellA/audit2HomeSearch.
 */
import { describe, expect, it } from 'vitest'
import apiSrc from './api.ts?raw'
import readerSourceSrc from './readerSource.ts?raw'
import autoOfflineSrc from './autoOffline.ts?raw'
import homeSrc from './pages/Home.tsx?raw'
import healthHookSrc from './hooks/useSourceHealth.ts?raw'
import swSrc from '../public/sw.js?raw'
import mainSrc from './main.tsx?raw'
import viteConfigSrc from '../vite.config.ts?raw'
import chapterOfflineSrc from './chapterOffline.ts?raw'
import nginxSrc from '../nginx.conf?raw'
import composeSrc from '../infra/docker-compose.yml?raw'

describe('mobile startup — satu round-trip /unified/home', () => {
  it('unifiedApi.home memanggil /api/unified/home dengan signal', () => {
    expect(apiSrc).toContain('home: (signal?: AbortSignal) =>')
    expect(apiSrc).toContain("'/unified/home',")
    expect(apiSrc).toContain(
      "get<{ popular: UnifiedListResult; latest: UnifiedListResult; health: SourceHealth }>(",
    )
  })

  it('Home memakai home() lalu seedSourceHealth, fallback popular/latest tetap pin', () => {
    expect(homeSrc).toContain('unifiedApi')
    expect(homeSrc).toContain('.home(ctrl.signal)')
    expect(homeSrc).toContain('seedSourceHealth(r.health)')
    expect(homeSrc).toContain('.catch(fallback)')
    // Legacy "Pilihan Komiku" ditunda, tidak lagi dijalankan di effect awal.
    expect(homeSrc).toContain('legacyTimer = setTimeout(startLegacy, 120)')
    // Raw-source pins pwaInstall.test.ts:81-84 harus tetap utuh.
    expect(homeSrc).toContain('.latest(1, ctrl.signal)')
    expect(homeSrc).toContain('.map(toMangaCard).filter((m) => Boolean(m.cover))')
    expect(homeSrc).toContain('hideIfNoCover />')
    expect(homeSrc).toContain('if (hide) return null')
  })

  it('hook seed health langsung live dan tunda probe awal di beranda', () => {
    expect(healthHookSrc).toContain('export function seedSourceHealth(res: SourceHealth): void')
    expect(healthHookSrc).toContain('checkedAtMs: res.checked_at_ms ?? seededAtMs')
    expect(healthHookSrc).toContain("status: 'live'")
    expect(healthHookSrc).toContain('probing: false')
    expect(healthHookSrc).toContain('window.location?.pathname === \'/\'')
    expect(healthHookSrc).toContain('setTimeout(start, 120)')
    expect(healthHookSrc).toContain('const SEED_FRESH_MS = 15_000')
    expect(healthHookSrc).toContain('if (freshSeed()) return')
    // Unit test lama sourceHealth.test.ts tetap mengunci bentuk ini.
    expect(healthHookSrc).toContain('unifiedApi.health(ctrl.signal, force)')
  })
})

describe('service worker cache hygiene', () => {
  it('only offline chapter downloads request strict image persistence', () => {
    expect(chapterOfflineSrc).toContain("'X-Komik-Offline-Save': '1'")
    expect(chapterOfflineSrc).toContain('signal: composeSignal(signal), headers })')
  })
  it('cacheFirst(req, SHELL) hanya untuk aset shell, bukan /baca/ atau /maraton/', () => {
    expect(swSrc).toContain('const isShellAsset =')
    expect(swSrc).toContain("p === '/index.html' ||")
    expect(swSrc).toContain("p === '/offline.html' ||")
    expect(swSrc).toContain("p === '/manifest.webmanifest' ||")
    expect(swSrc).toContain("p.startsWith('/assets/') ||")
    expect(swSrc).toContain("p.startsWith('/fonts/') ||")
    expect(swSrc).toContain("p.startsWith('/icons/') ||")
    expect(swSrc).toContain('/\\.(?:js|css|woff2?|png|svg|ico|webp|json)$/i.test(p)')
    expect(swSrc).toContain('if (isShellAsset) e.respondWith(cacheFirst(req, SHELL))')
    expect(swSrc).toContain("const isAllowedHtml = p === '/' || p === '/index.html' || p === '/offline.html'")
    expect(swSrc).toContain('p.startsWith(\'/baca/\') || p.startsWith(\'/maraton/\')')
    // Pin pwaInstall.test.ts:106.
    expect(swSrc).toContain("event.data.type === 'SKIP_WAITING'")
  })

  it('uses matching cache versions in Cache Storage readers', () => {
    expect(swSrc).toContain("const API = 'komiku-api-v6'")
    expect(readerSourceSrc).toContain("const API_CACHE_NAME = 'komiku-api-v6'")
    expect(swSrc).toContain("const IMG = 'komiku-img-v5'")
    expect(autoOfflineSrc).toContain("const IMG_CACHE_NAME = 'komiku-img-v5'")
  })
  it('navigationPreload diaktifkan saat activate dan dipakai sebelum fetch/cache di navigasi', () => {
    // Feature-detected enable() di activate; WebKit/Firefox tanpa API tetap aktif.
    expect(swSrc).toContain(
      "if (self.registration.navigationPreload && typeof self.registration.navigationPreload.enable === 'function') {",
    )
    expect(swSrc).toContain('self.registration.navigationPreload.enable().catch(() => {})')
    // Navigation fetch handler: await preloadResponse dulu sebelum network/cache.
    const activateIdx = swSrc.indexOf("self.addEventListener('activate'")
    const navIdx = swSrc.indexOf("if (req.mode === 'navigate')")
    expect(activateIdx).toBeGreaterThan(-1)
    expect(navIdx).toBeGreaterThan(activateIdx)
    expect(swSrc).toContain('const preload = e.preloadResponse')
    expect(swSrc).toContain('await preload.catch(() => undefined)')
    expect(swSrc).toContain('if (preloaded) return preloaded')
    // PreloadResponse dipakai SEBELUM fallback jaringan biasa.
    expect(swSrc.indexOf('const preload = e.preloadResponse')).toBeLessThan(
      swSrc.indexOf('return fetch(req).catch(() =>'),
    )
  })

  it('SW direct-host list sinkron dengan cdn.jsdelivr.net & v2.yuucdn.net', () => {
    expect(swSrc).toContain('const DIRECT_HOSTS = [')
    expect(swSrc).toContain("'cdn.jsdelivr.net', 'v2.yuucdn.net',")
    expect(swSrc).toContain("function isDirectCdnUrl(url) {")
    expect(swSrc).toContain("url.protocol === 'https:' && DIRECT_HOSTS.includes(url.hostname.toLowerCase())")
  })

  it('main.tsx daftar SW lebih awal (tanpa event load) & hangatkan WARM_ROUTES dari manifest build', () => {
    expect(mainSrc).toContain('navigator.serviceWorker.register(\'/sw.js\').catch(')
    // Tidak boleh lagi menunggu event load untuk register.
    expect(mainSrc).not.toMatch(/addEventListener\(\s*'load'\s*,\s*\(\)\s*=>\s*\{\s*navigator\.serviceWorker\.register/)
    expect(mainSrc).toContain('__KOMIK_READER_ASSETS__')
    expect(mainSrc).toContain("type: 'WARM_ROUTES', routes")
    expect(mainSrc).toContain('requestIdleCallback')
  })

  it('vite.config.ts memasukkan chunk Reader ke precache SW hasil build', () => {
    expect(viteConfigSrc).toContain(
      'const PRECACHE_ROOT_CHUNK = /^assets\\/(Reader|ReaderMarathon|SwUpdateToast|notifStore)-.*\\.js$/',
    )
    expect(viteConfigSrc).toContain('item.isEntry || PRECACHE_ROOT_CHUNK.test(item.fileName)')
    expect(viteConfigSrc).toContain('__PRECACHE_LIST__')
  })

  it('handles the image proxy alias before the shell asset route', () => {
    const imgIdx = swSrc.indexOf("if (url.pathname === '/img' || url.pathname === '/img/p.webp')")
    const shellIdx = swSrc.indexOf('const isShellAsset =')
    expect(imgIdx).toBeGreaterThan(-1)
    expect(shellIdx).toBeGreaterThan(imgIdx)
    expect(swSrc).toContain("key.pathname = '/img'")

    // Verifikasi normalisasi URL /img/p.webp?u=...&w=640&t=999 → /img?u=...&w=640
    const u = new URL('https://example.com/img/p.webp?u=https%3A%2F%2Fimg.komiku.org%2F1.jpg&w=640&t=999')
    if (u.searchParams.has('t')) u.searchParams.delete('t')
    if (u.pathname === '/img/p.webp') u.pathname = '/img'
    expect(u.pathname).toBe('/img')
    expect(u.searchParams.has('t')).toBe(false)
    expect(u.searchParams.get('w')).toBe('640')
  })
})

describe('nginx SSE zero-buffer + docker disk cache', () => {
  it('nginx punya location SSE exact-match tanpa buffer/gzip', () => {
    expect(nginxSrc).toContain('location = /api/unified/img-drafts-stream {')
    expect(nginxSrc).toContain('gzip off;')
    expect(nginxSrc).toContain('proxy_buffering off;')
    expect(nginxSrc).toContain('proxy_request_buffering off;')
    expect(nginxSrc).toContain('proxy_cache off;')
    expect(nginxSrc).toContain('chunked_transfer_encoding on;')
    expect(nginxSrc).toContain('proxy_set_header Connection "";')
    expect(nginxSrc).toContain('text/plain application/manifest+json')
    expect(nginxSrc.indexOf('location = /api/unified/img-drafts-stream {'))
      .toBeLessThan(nginxSrc.indexOf('location ~ ^/api(/|$) {'))
  })

  it('docker-compose mempertahankan cache gambar & agregator di /data', () => {
    expect(composeSrc).toContain('KOMIKU_IMGCACHE_DIR: /data/imgcache')
    expect(composeSrc).toContain('KOMIKU_CACHE_DIR: /data/cache')
    expect(composeSrc).toContain('- ../komiku-server/data:/data')
  })
})
