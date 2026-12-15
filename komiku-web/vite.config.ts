import { defineConfig, minifySync } from 'vite'
import type { ResolvedConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { transform as minifyCss } from 'lightningcss'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

/**
 * Minify a service worker without changing how it runs. `public/sw.js` is a
 * classic (non-module) script: default `minifySync` keeps top-level names and
 * never emits `export`, so the worker keeps running under `register('/sw.js')`.
 * Vite/rolldown + lightningcss are already build dependencies — no new package.
 */
function minifyServiceWorker(source: string): string {
  const result = minifySync('sw.js', source)
  if (result.errors.length) {
    throw new Error(`sw.js minification failed: ${result.errors.map(String).join(', ')}`)
  }
  return result.code
}

/**
 * Build-time minifier for the finished `dist/index.html`:
 * - strip HTML comments (including the reader-assets placeholder once filled),
 * - minify the inline boot <style> with lightningcss,
 * - minify each inline classic <script> with rolldown's OXC minifier.
 *
 * The source `index.html` is deliberately left readable: tests assert on it
 * via `?raw`, and the reader-assets plugin must still find its placeholder.
 */
function minifyBuiltHtml(source: string): string {
  // Comments never affect the DOM here (no conditional comments / IE markup).
  let html = source.replace(/<!--([\s\S]*?)-->/g, '')
  html = html.replace(/<style(?:\s[^>]*)?>([\s\S]*?)<\/style>/gi, (_match, css: string) => {
    try {
      const result = minifyCss({ filename: 'inline.css', code: Buffer.from(css), minify: true })
      return `<style>${Buffer.from(result.code).toString('utf8')}</style>`
    } catch (error) {
      // A malformed inline style is a build bug, not something to ship silently.
      throw new Error(`inline CSS minification failed: ${String(error)}`)
    }
  })
  html = html.replace(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi, (match, script: string) => {
    if (!script.trim()) return match
    // Inline scripts have no type=module attribute → classic scripts. Default
    // OXC options preserve globals (window/localStorage/etc.) and string
    // literals such as selector attributes and localStorage keys.
    const result = minifySync('inline.js', script)
    if (result.errors.length) {
      throw new Error(`inline script minification failed: ${result.errors.map(String).join(', ')}`)
    }
    return match.replace(script, result.code)
  })
  // The JS minifier escapes `</script>` if it ever appears in a string.
  return html
}

/** Final build-only plugin: runs after readerAssetsPlugin (declaration order). */
function minifyBuiltHtmlPlugin() {
  let outDir = 'dist'
  return {
    name: 'komiku-minify-built-html',
    apply: 'build' as const,
    configResolved(config: ResolvedConfig) {
      outDir = config.build.outDir
    },
    closeBundle() {
      const indexPath = join(outDir, 'index.html')
      let html: string
      try {
        html = readFileSync(indexPath, 'utf8')
      } catch {
        return
      }
      writeFileSync(indexPath, minifyBuiltHtml(html))
    },
  }
}

// Dev: Vite (5173) mem-proxy /api ke server Rust (8788).
// Prod: build di sini, lalu server Rust menyajikan folder `dist/`.
// Di container dev (docker compose --profile dev), target di-override lewat
// VITE_API_TARGET=http://server:8788 (service name compose). Native dev
// tanpa env var tetap 127.0.0.1:8788.
const apiTarget = process.env.VITE_API_TARGET ?? 'http://127.0.0.1:8788'

/**
 * Inject daftar aset build ke `dist/sw.js` (salinan dari `public/sw.js`).
 *
 * `public/` disalin verbatim tanpa transformasi, jadi placeholder di sw.js
 * (`__SHELL_VERSION__`, `__PRECACHE_LIST__`) tidak akan terisi sendiri. Plugin
 * ini membaca manifest aset yang baru dihasilkan dan menimpanya di `dist/sw.js`.
 * Hasil: precache selalu sinkron dengan bundle kali ini, dan SHELL version
 * naik otomatis per build → cache lama dibuang (skill: stale chunk 404).
 */
/**
 * Inject manifests `window.__KOMIK_READER_ASSETS__` ke dist/index.html.
 *
 * Script inline di <head> butuh URL chunk Reader/ReaderMarathon/readerWindow
 * yang baru diketahui setelah build. Plugin ini mengganti placeholder comment
 * dengan <script> sinkron berisi daftar aset hasil scan dist/assets/.
 */
function readerAssetsPlugin() {
  let outDir = 'dist'
  return {
    name: 'komiku-reader-assets',
    apply: 'build',
    configResolved(cfg: ResolvedConfig) { outDir = cfg.build.outDir },
    closeBundle() {
      const htmlPath = join(outDir, 'index.html')
      let html
      try { html = readFileSync(htmlPath, 'utf8') } catch { return }
      if (!html.includes('__KOMIK_READER_ASSETS__')) return
      const files = readdirSync(join(outDir, 'assets'))
      const pick = (re: RegExp) => files.filter((f) => re.test(f)).map((f) => `/assets/${f}`).sort()
      const manifest = {
        reader: pick(/^(Reader|readerWindow)-.*\.js$/),
        marathon: pick(/^(ReaderMarathon|readerWindow)-.*\.js$/),
        css: pick(/^readerWindow-.*\.css$/),
      }
      const script =
        '<script>window.__KOMIK_READER_ASSETS__=' + JSON.stringify(manifest) + '</script>'
      writeFileSync(htmlPath, html.replace('<!-- __KOMIK_READER_ASSETS__ -->', script))
    },
  }
}

export interface PrecacheBundleChunk {
  type: 'chunk'
  fileName: string
  isEntry?: boolean
  imports?: string[]
  viteMetadata?: {
    importedCss?: Set<string> | string[]
  }
}

export interface PrecacheBundleAsset {
  type: 'asset'
  fileName: string
}

export type PrecacheBundle = Record<string, PrecacheBundleChunk | PrecacheBundleAsset>

const PRECACHE_ROOT_CHUNK = /^assets\/(Reader|ReaderMarathon|SwUpdateToast|notifStore)-.*\.js$/

/**
 * Collect the complete transitive static JS and CSS dependency graph for entry
 * chunks, both reader route chunks, and unconditional shell lazy chunks
 * (SwUpdateToast, notifStore), excluding unrelated lazy routes.
 */
export function collectPrecacheAssets(bundle: PrecacheBundle): string[] {
  const chunksByFile = new Map<string, PrecacheBundleChunk>()
  const queue: PrecacheBundleChunk[] = []
  const visitedChunks = new Set<string>()
  const precache = new Set<string>()

  for (const item of Object.values(bundle)) {
    if (item.type !== 'chunk') continue
    chunksByFile.set(item.fileName, item)
    if (item.isEntry || PRECACHE_ROOT_CHUNK.test(item.fileName)) {
      queue.push(item)
    }
  }

  while (queue.length > 0) {
    const chunk = queue.shift()!
    if (visitedChunks.has(chunk.fileName)) continue
    visitedChunks.add(chunk.fileName)
    precache.add(`/${chunk.fileName}`)

    const importedCss = chunk.viteMetadata?.importedCss
    if (importedCss) {
      for (const cssFile of importedCss) {
        precache.add(`/${cssFile}`)
      }
    }

    for (const imp of chunk.imports ?? []) {
      const target = chunksByFile.get(imp)
      if (target && !visitedChunks.has(target.fileName)) {
        queue.push(target)
      }
    }
  }

  return Array.from(precache).sort((a, b) => {
    if (a.includes('react-vendor') && !b.includes('react-vendor')) return -1
    if (!a.includes('react-vendor') && b.includes('react-vendor')) return 1
    return a.localeCompare(b)
  })
}

function precacheInjectPlugin() {
  let outDir = 'dist'
  let precacheList: string[] | null = null
  return {
    name: 'komiku-precache-inject',
    apply: 'build' as const,
    configResolved(cfg: ResolvedConfig) {
      outDir = cfg.build.outDir
    },
    generateBundle(_options: unknown, bundle: PrecacheBundle) {
      precacheList = collectPrecacheAssets(bundle)
    },
    closeBundle() {
      const swPath = join(outDir, 'sw.js')
      let sw
      try {
        sw = readFileSync(swPath, 'utf8')
      } catch {
        // sw.js is absent in non-web builds; skip.
        return
      }
      if (!sw.includes('__SHELL_VERSION__') || !sw.includes('__PRECACHE_LIST__')) {
        // Plugin already ran (e.g. closeBundle invoked twice); avoid double-minifying.
        return
      }
      const allFiles = []
      for (const f of readdirSync(join(outDir, 'assets'))) {
        if (/\.(js|css)$/.test(f) && !/_\.(mjs|js)$/.test(f)) allFiles.push(f)
      }
      allFiles.sort()
      const precache = precacheList ?? []
      const version = 'v' + createHash('sha1').update(allFiles.join('|')).digest('hex').slice(0, 8)
      const injected = sw
        .replace('__SHELL_VERSION__', JSON.stringify(`komiku-shell-${version}`))
        .replace('__PRECACHE_LIST__', JSON.stringify(precache, null, 2))
      writeFileSync(swPath, minifyServiceWorker(injected))
    },
  }
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    precacheInjectPlugin(),
    readerAssetsPlugin(),
    // Must run last in closeBundle: readerAssetsPlugin's injected manifest is
    // already present, so we can safely strip every comment afterwards.
    minifyBuiltHtmlPlugin(),
  ],
  server: {
    port: 5173,
    // HMR lintas bind-mount Windows (Docker Desktop) butuh polling.
    watch: { usePolling: !!process.env.CHOKIDAR_USEPOLLING },
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
      },
      // /img (proxy gambar komik) juga harus ke server Rust di dev —
      // tanpa ini Vite balas index.html -> semua <img> gagal decode (F-1 QA).
      '/img': {
        target: apiTarget,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    chunkSizeWarningLimit: 900,
    // Code-splitting (Vite 8 = rolldown). Sebelumnya SELURUH app + lib jadi SATU
    // chunk 385 KB (`index-*.js`), jadi tiap deploy men-invalidate semuanya.
    // Di sini runtime vendor dipisah dari kode app supaya chunk vendor
    // (hash stabil) tetap ter-cache di browser saat hanya app yang berubah.
    //
    // Catatan: entry tetap satu dan semua import statis, jadi semua chunk
    // dimuat saat load pertama — ini menang di CACHING, bukan mengurangi byte
    // awal. Lazy per-route butuh `React.lazy`/dynamic import di src/ (di luar
    // scope lane ini; lane lain memegang src/).
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // React runtime + router: satu grup, jarang berubah.
            {
              name: 'react-vendor',
              // `[\\/]` (bukan `/`) supaya separator Windows cocok.
              test: /[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler)[\\/]/,
              priority: 20,
            },
            // Sisa dependency pihak ketiga (kalau ada) → chunk vendor sendiri.
            {
              name: 'vendor',
              test: /[\\/]node_modules[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
})
