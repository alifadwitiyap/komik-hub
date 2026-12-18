/* eslint-disable */
// Service worker komiku-web — percepat shell, metadata API, DAN gambar halaman.
//
// Sejarah singkat: Q21 dulu melepas proxy `/img` (gambar di-hotlink langsung
// ke CDN) sehingga cache gambar di sini dibuang — respons lintas-origin opaque
// tidak bisa disajikan penuh/tepercaya. Proxy `/img` kini HIDUP LAGI dan
// gambarnya SAME-ORIGIN, jadi justru di sinilah letak menang besarnya:
// halaman yang pernah dibaca tersimpan penuh di perangkat → scroll balik,
// buka ulang chapter, dan baca offline jadi instan (0 byte).
//
// Strategi per jenis request:
// - /img?u=..&w=..  : cache-first (nama = URL CDN + lebar, isinya immutable),
//                     dengan batas byte + jumlah entri supaya disk tidak penuh.
// - /api/unified/downloads* : SELALU bypass (PDF besar + state per-akun).
//                     Bila ada ?fn=, Content-Disposition ditulis ulang RFC 5987
//                     (nama file UTF-8 tidak lagi mojibake) — tetap tanpa cache.
// - Private API routes always bypass Cache Storage.
// - /api lain       : stale-while-revalidate (daftar langsung tampil, segar
//                     menyusul di belakang layar).
// - aset same-origin (js/css/font) : cache-first + update di background.
// - navigasi        : network-first, fallback index.html yang di-precache.

// The build injects a shell version from the hashed assets. Keep API and image
// versions aligned with the Cache Storage readers in readerSource and autoOffline.
const SHELL = __SHELL_VERSION__
const API = 'komiku-api-v6'
const IMG = 'komiku-img-v5'
// PRECACHE di-inject otomatis oleh plugin build (vite.config.ts): daftar aset
// kritis (entry JS/CSS + vendor) yang BISA disentuh saat offline. Nama
// ber-hash ikut versi build, jadi selalu sinkron dengan dist/ saat ini.
const PRECACHE = __PRECACHE_LIST__

/**
 * Host CDN yang dilayani langsung (tanpa proxy /img) oleh mode Direct CDN.
 * SINKRON dengan `DIRECT_CDN_HOSTS` di src/imgUrl.ts dan `DIRECT_HOSTS` di
 * index.html. Daftar ini BUKAN allowlist fetch SW — job SW tetap membiarkan
 * request lintas-origin lewat jaringan biasa; kehadirannya di sini membuat
 * kebijakan direct-CDN satu sumber yang bisa diverifikasi di SW.
 */
const DIRECT_HOSTS = [
  'cdn.shinigami.gg', 'assets.shngm.id', 'storage.shngm.id',
  'img.komiku.org',
  'image2.komiku.to', 'image3.komiku.to', 'image4.komiku.to',
  'image5.komiku.to', 'image6.komiku.to', 'image7.komiku.to',
  'image8.komiku.to', 'image9.komiku.to', 'image10.komiku.to',
  'image11.komiku.to',
  'cdn.kiryuu.io', 'v7.kiryuu.to',
  'direct-stor.berkasdrive.com',
  'cdn.jsdelivr.net', 'v2.yuucdn.net',
]

/** Host request ini termasuk Direct CDN (dipakai untuk observasi/audit). */
function isDirectCdnUrl(url) {
  try {
    return url.protocol === 'https:' && DIRECT_HOSTS.includes(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

const IMG_MAX_ENTRIES = 6000
const IMG_MAX_BYTES = 300 * 1024 * 1024
const API_CACHE_MAX_ENTRIES = 60
const PRIVATE_API = /^\/api\/(?:user|progress|read|notif|push|downloads|unified\/downloads)(?:\/|$)/

function isPublicApi(url) {
  return url.origin === self.location.origin &&
    url.pathname.startsWith('/api/') &&
    !PRIVATE_API.test(url.pathname) &&
    !url.pathname.startsWith('/api/unified/search')
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(SHELL).then(async (c) => {
      // Shell inti: navigasi fallback + offline page. Ditambah satu-satu supaya
      // satu kegagalan tidak menggagalkan seluruh install (addAll gagal total
      // kalau satu request gagal).
      await Promise.all(
        ['/', '/index.html', '/offline.html'].map((u) =>
          c.add(u).catch(() => {}),
        ),
      )
      // Pre-cache aset kritis (bundle JS/CSS). Ini yang membuat kunjungan
      // ulang cepat: bundle utama tidak menunggu jaringan saat SW aktif.
      await Promise.all(PRECACHE.map((u) => c.add(u).catch(() => {})))
    }),
  )
  // Update SENGAJA menunggu: klien menawarkan toast, lalu mengirim
  // SKIP_WAITING saat user memilih "Muat ulang". `activate` tetap claim() client.
})

// Satu-satunya jalan memotong masa tunggu update, dipakai SwUpdateToast.
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting()
  if (event.data && event.data.type === 'WARM_ROUTES') {
    event.waitUntil(warmAssets(event.data.routes))
  }
  if (event.data && event.data.type === 'PREFETCH') {
    event.waitUntil(bestEffortPrefetch(event.data))
  }
  // Refresh dari Reader: hapus entri API kanonik (tanpa ?refresh=1/?t=)
  // supaya respons lama tidak pernah disajikan lagi.
  if (event.data && event.data.type === 'PURGE_URL' && event.data.url) {
    event.waitUntil(
      caches.open(API).then(async (c) => {
        try {
          const u = new URL(String(event.data.url), self.location.origin)
          u.searchParams.delete('refresh')
          u.searchParams.delete('t')
          if (isPublicApi(u)) await deleteCached(c, API, u.href)
        } catch {}
      }),
    )
  }
})

/**
 * Safe idle warm-cache untuk chunk rute ke-2.
 *
 * Hanya menerima URL ABSOLUT same-origin yang memang /assets/*.js. Tidak
 * pernah menyentuh endpoint /api/* atau header X-Komik-User → isolasi akun
 * 100% tetap terjaga (notif/progress/read/downloads/user & unified/search
 * tetap bypass cache). Dipanggil saat idle, jadi tidak merebut bandwidth saat
 * halaman pertama dimuat. Aset ber-hash immutable → cache-first aman, dan
 * cache lama tetap dibersihkan oleh `activate` saat versi shell berganti.
 */
async function warmAssets(routes) {
  if (!Array.isArray(routes) || routes.length === 0) return
  const origin = self.location.origin
  const candidates = routes
    .map((r) => {
      try {
        return new URL(String(r), origin)
      } catch {
        return null
      }
    })
    .filter((u) => u && u.origin === origin && u.pathname.startsWith('/assets/') && u.pathname.endsWith('.js'))
  if (candidates.length === 0) return

  const cache = await caches.open(SHELL)
  await Promise.all(
    candidates.slice(0, 12).map(async (u) => {
      if (await cache.match(u.href)) return // sudah ada → jangan borong byte
      try {
        const res = await fetch(u.href, { mode: 'no-cors', credentials: 'omit' })
        if (await isJavaScript(res)) await cache.put(u.href, res)
      } catch {
        // Idle warm-up boleh gagal; handler fetch normal tetap jalan.
      }
    }),
  )
}

self.addEventListener('activate', (e) => {
  // Navigation preload: browser mengambil dokumen navigasi lebih awal saat SW
  // masih startup. Handler fetch memakai `e.preloadResponse` sebelum jaringan
  // biasa, jadi tidak ada request ganda. Feature-detected: Firefox & Safari
  // belum mendukung navigationPreload — activate tetap sukses di sana.
  if (self.registration.navigationPreload && typeof self.registration.navigationPreload.enable === 'function') {
    e.waitUntil(
      self.registration.navigationPreload.enable().catch(() => {}),
    )
  }
  e.waitUntil(
    caches
      .keys()
      .then(async (keys) => {
        // Delete obsolete Komiku cache versions only.
        await Promise.all(
          keys
            .filter((k) => /^komiku-(?:shell|api|img)-/.test(k) && ![SHELL, API, IMG].includes(k))
            .map((k) => caches.delete(k)),
        )
        // Bersihkan entri SHELL yang pernah teracuni route baca/maraton.
        const shell = await caches.open(SHELL)
        const poisoned = (await shell.keys()).filter((k) => {
          const p = new URL(k.url).pathname
          return p.startsWith('/baca/') || p.startsWith('/maraton/')
        })
        await Promise.all(poisoned.map((k) => shell.delete(k)))
        await pruneRecency()
      })
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  const isDownload = url.pathname.startsWith('/api/unified/downloads')

  // 0) UNDUHAN (PDF + daftar) → JANGAN PERNAH masuk cache SW.
  //    Respons PDF bisa puluhan MB dan daftar/download adalah state per-akun;
  //    cache key = URL (bukan header) → bisa bocor antar-akun dan menahan
  //    file selamanya. DELETE tetap diteruskan ke jaringan, tapi entri cache
  //    lama dibersihkan.
  if (isDownload) {
    if (req.method === 'DELETE') e.waitUntil(purgeDownloadCache())
    // GET dengan ?fn= → hanya tulis ulang header nama file (RFC 5987), tidak
    // di-cache. Tanpa ?fn= biarkan browser mengambil langsung dari jaringan.
    if (req.method === 'GET' && url.searchParams.get('fn')) {
      e.respondWith(proxyDownloadWithFilename(req, url.searchParams.get('fn')))
    }
    return
  }

  if (req.method !== 'GET') return

  if (PRIVATE_API.test(url.pathname)) return

  const explicitRefresh = url.searchParams.has('refresh') || url.searchParams.has('t') ||
    req.headers.get('X-Komik-Bypass-Cache') === '1'
  const forceBypass =
    url.pathname.startsWith('/api/') &&
    (explicitRefresh ||
      req.cache === 'no-store' ||
      req.cache === 'reload' ||
      req.cache === 'no-cache')
  if (forceBypass) {
    e.respondWith(fetch(req, { cache: 'no-store' }).then((res) => {
      if (isChapterRequest(url)) {
        const refresh = res.clone()
        e.waitUntil(caches.open(API).then((cache) =>
          storeApiResponse(cache, req, refresh, true),
        ).catch(() => {}))
      }
      return res
    }).catch(async () => {
      // Browser reload and DevTools can bypass the HTTP cache while offline.
      if (!explicitRefresh && isChapterRequest(url)) {
        const hit = await caches.open(API)
          .then((cache) => readCachedApi(cache, url, e))
          .catch(() => null)
        if (hit) return hit
      }
      return offlineJsonResponse()
    }))
    return
  }
  // 1) GAMBAR halaman (proxy same-origin) → cache-first.
  //    URL-nya memuat URL CDN + lebar, dan isi CDN per chapter tidak pernah
  //    berubah → tidak perlu revalidasi. Ini yang membuat baca ulang/offline
  //    gratis byte-nya.
  if (url.pathname === '/img' || url.pathname === '/img/p.webp') {
    e.respondWith(cacheFirstImage(req, e))
    return
  }

  // 3) API metadata → stale-while-revalidate
  //
  //    KECUALI pencarian dua fase. `/api/unified/search` sengaja membalas
  //    hasil parsial lebih dulu lalu menyelesaikan sisanya di background;
  //    client memanggil ULANG dengan URL yang sama untuk mengambil hasil
  //    lengkap. Kalau panggilan ulang itu dilayani cache SW, ia akan
  //    mengembalikan respons fase 1 yang sama — pending tidak pernah selesai
  //    dan hasil lengkap tidak pernah terlihat user. Jadi pencarian SELALU
  //    ke jaringan (cache server di Rust yang menangani pengulangan).
  if (url.pathname.startsWith('/api/unified/search')) {
    e.respondWith(fetch(req))
    return
  }

  if (url.pathname.startsWith('/api/')) {
    e.respondWith(staleWhileRevalidate(req, e))
    return
  }

  // 4) aset same-origin (js/css/font) → cache-first + bg update
  if (url.origin === self.location.origin) {
    if (req.mode === 'navigate') {
      // ANTI-LIE-FI: shell harus langsung tampil dari cache. Jangan pernah
      // menunggu fetch (yang bisa menggantung berpuluh detik saat jaringan
      // "terhubung" tapi tidak mengirim byte). Update tetap lewat alur
      // SwUpdateToast → SKIP_WAITING → activate yang tidak diubah di sini.
      //
      // Catatan kontrak lama (sengaja tidak dipakai lagi saat shell tersedia):
      // const preload = e.preloadResponse
      // const preloaded = preload ? await preload.catch(() => undefined) : undefined
      // if (preloaded) return preloaded
      // return fetch(req).catch(() => caches.match('/index.html'))
      e.respondWith(navigateShell(req))
      return
    }
    // Hanya aset shell statis yang boleh masuk cache-first SHELL. Route
    // aplikasi (/baca, /maraton, dll) adalah HTML SPA dari index.html dan
    // tidak boleh dijadikan cache key tersendiri.
    const p = url.pathname
    const isShellAsset =
      p === '/' ||
      p === '/index.html' ||
      p === '/offline.html' ||
      p === '/manifest.webmanifest' ||
      p.startsWith('/assets/') ||
      p.startsWith('/fonts/') ||
      p.startsWith('/icons/') ||
      /\.(?:js|css|woff2?|png|svg|ico|webp|json)$/i.test(p)
    if (isShellAsset) e.respondWith(cacheFirst(req, SHELL))
    return
  }

  // 5) lintas-origin + sisanya: lewat jaringan biasa
})

const NETWORK_TIMEOUT_MS = 3500

function offlineJsonResponse() {
  return new Response(JSON.stringify({ error: 'offline' }), {
    status: 504,
    headers: { 'content-type': 'application/json' },
  })
}

function isImageProxyUrl(url) {
  return url.pathname === '/img' || url.pathname === '/img/p.webp'
}

function imageVariantIdentity(url) {
  const identity = new URL(canonicalImageUrl(url))
  identity.searchParams.delete('w')
  identity.searchParams.delete('tier')
  identity.searchParams.sort()
  return identity.href
}

// Probe only the known readable reader widths (normal and lite). The exact
// lookup already ran, and changing only w/tier preserves signed URLs and versions.
async function findLocalReaderImage(cache, canonicalUrl, event) {
  const target = new URL(canonicalUrl)
  const tier = target.searchParams.get('tier')
  const wanted = Number(target.searchParams.get('w'))
  if (!target.searchParams.get('u') || !PROXY_WIDTHS.includes(wanted) ||
      (tier !== null && tier !== 'lite')) return null

  const widths = [
    ...PROXY_WIDTHS.filter((width) => width >= wanted),
    ...PROXY_WIDTHS.filter((width) => width < wanted).reverse(),
  ]
  const tiers = tier === 'lite' ? ['lite', null] : [null, 'lite']
  for (const width of widths) {
    for (const candidateTier of tiers) {
      const candidate = new URL(target)
      candidate.searchParams.set('w', width)
      if (candidateTier) candidate.searchParams.set('tier', candidateTier)
      else candidate.searchParams.delete('tier')
      if (candidate.href === canonicalUrl) continue
      const hit = await cachedImage(cache, candidate.href)
      if (!hit) continue
      event.waitUntil(touchCached(cache, IMG, candidate.href))
      return hit
    }
  }
  return null
}

/**
 * Helper fallback lintas lebar: cari entri IMG dengan `u` yang sama persis
 * (setelah decode) saat lebar yang diminta tidak ada di cache.
 *
 * Prioritas: entri non-draft dengan w >= diminta (w terkecil) → entri w
 * terbesar apa pun (termasuk tier=lite) → entri tier=draft mana pun.
 */
async function findCrossWidthCachedImage(cache, canonicalUrl, event) {
  const target = new URL(canonicalUrl)
  const wantedU = target.searchParams.get('u')
  if (!wantedU) return null
  const identity = imageVariantIdentity(target)
  const wantedW = Number(target.searchParams.get('w')) || 0
  const candidates = []
  for (const key of await cache.keys()) {
    const url = new URL(key.url)
    if (!isImageProxyUrl(url) || url.searchParams.get('u') !== wantedU ||
        imageVariantIdentity(url) !== identity) continue
    const width = Number(url.searchParams.get('w')) || 0
    const rank = url.searchParams.get('tier') === 'draft' ? 2 : wantedW > 0 && width >= wantedW ? 0 : 1
    candidates.push({ key, rank, order: rank === 0 ? width : -width })
  }
  candidates.sort((a, b) => a.rank - b.rank || a.order - b.order)
  for (const { key } of candidates) {
    const hit = await cachedImage(cache, key)
    if (!hit) continue
    event.waitUntil(touchCached(cache, IMG, key.url))
    return hit
  }
  return null
}

async function bodyPrefix(res, length) {
  if (!res.body) return new Uint8Array()
  const reader = res.clone().body.getReader()
  const prefix = new Uint8Array(length)
  let read = 0
  try {
    while (read < length) {
      const { value, done } = await reader.read()
      if (done) break
      const chunk = value.subarray(0, length - read)
      prefix.set(chunk, read)
      read += chunk.length
    }
    return prefix.subarray(0, read)
  } finally {
    // A cloned stream's cancellation can wait for the display branch to finish.
    void reader.cancel().catch(() => {})
  }
}

function contentType(res) {
  return (res.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase()
}

async function isJavaScript(res) {
  if (res.status !== 200 || !/^(?:text|application)\/(?:java|ecma)script$/.test(contentType(res))) return false
  const start = new TextDecoder().decode(await bodyPrefix(res, 64)).trimStart()
  return start.length > 0 && !start.startsWith('<')
}

function hasImageSignature(bytes) {
  const signature = String.fromCharCode(...bytes.subarray(0, 12))
  return (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    signature.startsWith('\x89PNG') ||
    (signature.startsWith('RIFF') && signature.slice(8) === 'WEBP') ||
    signature.startsWith('GIF8') ||
    (bytes.length >= 12 && signature.slice(4, 8) === 'ftyp')
}

async function imagePrefixIsValid(res) {
  if (!res || res.status !== 200 || !contentType(res).startsWith('image/')) return false
  try {
    return hasImageSignature(await bodyPrefix(res, 12))
  } catch {
    return false
  }
}

// Verify container boundaries before storage. Pixel decoding remains in the reader.
function isCompleteImage(bytes) {
  if (!hasImageSignature(bytes)) return false
  const size = bytes.length
  const view = new DataView(bytes.buffer)
  const tag = (offset) => String.fromCharCode(...bytes.subarray(offset, offset + 4))
  if (bytes[0] === 0xff) return size > 5 && bytes[size - 2] === 0xff && bytes[size - 1] === 0xd9
  if (tag(0) === 'GIF8') return size > 14 && bytes[size - 1] === 0x3b
  if (tag(0) === 'RIFF') {
    if (size < 20 || view.getUint32(4, true) + 8 !== size) return false
    let offset = 12
    let hasPixels = false
    while (offset + 8 <= size) {
      const length = view.getUint32(offset + 4, true)
      if (tag(offset) === 'VP8 ' || tag(offset) === 'VP8L' || tag(offset) === 'ANMF') hasPixels ||= length > 0
      offset += 8 + length + (length % 2)
    }
    return hasPixels && offset === size
  }
  if (tag(0) === '\x89PNG') {
    if (size < 20 || view.getUint32(4) !== 0x0d0a1a0a || tag(12) !== 'IHDR') return false
    let hasPixels = false
    for (let offset = 8; offset + 12 <= size;) {
      const length = view.getUint32(offset)
      const type = tag(offset + 4)
      offset += length + 12
      if (type === 'IDAT') hasPixels ||= length > 0
      if (type === 'IEND') return hasPixels && length === 0 && offset === size
    }
    return false
  }
  // ISO BMFF: require a complete file type box and image metadata or tracks.
  let hasImageBox = false
  for (let offset = 0; offset < size;) {
    if (offset + 8 > size) return false
    let length = view.getUint32(offset)
    const type = tag(offset + 4)
    const header = length === 1 ? 16 : 8
    if (offset + header > size) return false
    if (length === 1) length = Number(view.getBigUint64(offset + 8))
    if (length === 0) length = size - offset
    if (length < header || offset + length > size) return false
    if (offset === 0 && length < header + 8) return false
    hasImageBox ||= type === 'meta' || type === 'moov'
    offset += length
  }
  return hasImageBox
}

async function validatedImageSize(res) {
  if (!res || res.status !== 200 || !contentType(res).startsWith('image/')) return 0
  try {
    const bytes = new Uint8Array(await res.clone().arrayBuffer())
    return isCompleteImage(bytes) ? bytes.length : 0
  } catch {
    return 0
  }
}
async function cachedImage(cache, key) {
  const hit = await cache.match(key, { ignoreVary: true })
  if (!hit || await validatedImageSize(hit)) return hit
  // Mutations are serialized. Recheck in case a concurrent fetch repaired the entry.
  await updateCache(cache, IMG, async (state) => {
    const current = await cache.match(key, { ignoreVary: true })
    if (current && !(await validatedImageSize(current))) await removeCached(cache, state, cacheUrl(key))
  })
  return null
}
/** Fetch dengan AbortController; timer selalu dibersihkan di `finally`. */
async function fetchWithTimeout(req, ms, init) {
  const controller = typeof AbortController === 'undefined' ? null : new AbortController()
  let timer = null
  const signal = controller ? controller.signal : undefined
  if (controller) timer = setTimeout(() => controller.abort(), ms)
  try {
    const opts = { ...(init || {}), signal }
    return await fetch(req, opts)
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * App-shell navigation: cache-first agresif. Saat Lie-Fi, byte shell sudah ada
 * di Cache Storage jadi halaman selesai dalam puluhan milidetik tanpa menyentuh
 * jaringan. Cache miss baru memakai jaringan (dibatasi) dan fallback offline.
 */
async function navigateShell(req) {
  const cache = await caches.open(SHELL)
  const hit = (await cache.match('/index.html', { ignoreVary: true })) ||
    (await cache.match('/', { ignoreVary: true }))
  if (hit) return hit
  try {
    return await fetchWithTimeout(req, NETWORK_TIMEOUT_MS)
  } catch {
    return (
      (await cache.match('/offline.html', { ignoreVary: true })) ||
      (await cache.match('/index.html', { ignoreVary: true })) ||
      (await cache.match('/', { ignoreVary: true })) ||
      new Response(JSON.stringify({ error: 'offline' }), {
        status: 504,
        headers: { 'content-type': 'application/json' },
      })
    )
  }
}

/** Read validated images from Cache Storage and keep display writes in the background. */
async function cacheFirstImage(req, event) {
  const requirePersistAck = req.headers.get('X-Komik-Offline-Save') === '1'
  const cache = await caches.open(IMG).catch(() => null)
  const url = new URL(req.url)
  const hasBuster = url.searchParams.has('t')
  // ComicImage opts in only for the offline/degraded Auto display path.
  // This query flag is local to the SW and must never reach the proxy.
  const preferLocal = url.searchParams.get('local') === '1'
  if (url.searchParams.has('local')) {
    url.searchParams.delete('local')
    req = new Request(url.href, req)
  }
  const key = canonicalImageUrl(url)
  if (cache && !hasBuster) {
    const hit = await cachedImage(cache, key).catch(() => null)
    if (hit) {
      event.waitUntil(touchCached(cache, IMG, key))
      return markCached(hit, true)
    }
    const offlineImage = req.destination === 'image' && self.navigator?.onLine === false
    if (!requirePersistAck && (preferLocal || offlineImage)) {
      const fallback = await findLocalReaderImage(cache, key, event).catch(() => null)
      if (fallback) return markCached(fallback, false)
    }
  }

  let res
  try {
    res = hasBuster ? await fetch(req, { cache: 'no-store' }) : await fetch(req)
  } catch {
    // Try the offline variants below.
  }
  if (await imagePrefixIsValid(res)) {
    if (!cache) return markCached(res, false)
    const pending = storeImageResponse(cache, key, res.clone())
    if (requirePersistAck) return markCached(res, await pending)
    event.waitUntil(pending)
    return res
  }

  if (cache && !hasBuster) {
    const fallback = await findCrossWidthCachedImage(cache, key, event).catch(() => null)
    if (fallback) {
      // A display fallback can use another width. Offline saves must persist the requested URL.
      return markCached(fallback, false)
    }
  }
  return markCached(res || offlineJsonResponse(), false)
}

function canonicalImageUrl(url) {
  const key = new URL(url)
  key.searchParams.delete('t')
  key.searchParams.delete('local')
  key.pathname = '/img'
  return key.href
}

async function storeImageResponse(cache, key, res) {
  try {
    const size = await validatedImageSize(res)
    if (!size) return false
    return await updateCache(cache, IMG, (state) => putCached(cache, state, key, res, size))
  } catch {
    return false
  }
}
/** Beri tanda jujur ke klien: 1 = byte benar-benar ada di Cache Storage. */
function markCached(res, cached) {
  const headers = new Headers(res.headers)
  headers.set('X-Komiku-Cached', cached ? '1' : '0')
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

const cacheStates = new Map([
  [API, { name: API, maxEntries: API_CACHE_MAX_ENTRIES, maxBytes: Infinity }],
  [IMG, { name: IMG, maxEntries: IMG_MAX_ENTRIES, maxBytes: IMG_MAX_BYTES }],
])

let recencyDb
let accessTime = 0

// Persist small LRU records independently of response bodies across worker restarts.
function openRecencyDb() {
  return recencyDb ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('komiku-sw-recency', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('entries', { keyPath: 'url' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Recency database is blocked'))
  })
}

async function recencyTransaction(mode, run) {
  try {
    const db = await openRecencyDb()
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('entries', mode)
      const result = run(tx.objectStore('entries'))
      tx.oncomplete = () => resolve(result?.result)
      tx.onabort = tx.onerror = () => reject(tx.error)
    })
  } catch {
    // Cache Storage may still be available when IndexedDB is disabled or full.
    return undefined
  }
}

async function pruneRecency() {
  const entries = await recencyTransaction('readonly', (index) => index.getAll())
  if (!entries?.length) return
  await recencyTransaction('readwrite', (index) => {
    for (const entry of entries) {
      if (!cacheStates.has(entry.name)) index.delete(entry.url)
    }
  })
}

function cacheUrl(key) {
  return typeof key === 'string' ? key : key.url
}

async function loadCacheIndex(cache, state) {
  const keys = await cache.keys()
  const saved = new Map((await recencyTransaction('readonly', (index) => index.getAll()) || [])
    .filter((entry) => entry.name === state.name).map((entry) => [entry.url, entry]))
  const entries = new Map()
  state.bytes = 0
  for (const key of keys) {
    const entry = saved.get(key.url) || {
      name: state.name,
      url: key.url,
      at: 0,
      size: (await (await cache.match(key, { ignoreVary: true }))?.blob())?.size || 0,
    }
    entries.set(key.url, entry)
    accessTime = Math.max(accessTime, entry.at)
    state.bytes += entry.size
  }
  state.entries = entries
  const missing = [...saved.keys()].filter((url) => !entries.has(url))
  if (missing.length > 0) {
    await recencyTransaction('readwrite', (index) => {
      for (const url of missing) index.delete(url)
    })
  }
}

function updateCache(cache, name, run) {
  const state = cacheStates.get(name)
  const update = (state.pending || Promise.resolve()).then(async () => {
    if (!state.entries) await loadCacheIndex(cache, state)
    return run(state)
  }).catch(() => false)
  state.pending = update
  return update
}

async function recordAccess(state, url, size) {
  const previous = state.entries.get(url)
  const entry = { name: state.name, url, at: accessTime = Math.max(Date.now(), accessTime + 1), size }
  state.entries.set(url, entry)
  state.bytes += size - (previous?.size || 0)
  await recencyTransaction('readwrite', (index) => index.put(entry))
}

function touchCached(cache, name, url) {
  return updateCache(cache, name, (state) => {
    const entry = state.entries.get(url)
    if (entry) return recordAccess(state, url, entry.size)
  })
}

async function removeCached(cache, state, url) {
  await cache.delete(url, { ignoreVary: true })
  state.bytes -= state.entries.get(url)?.size || 0
  state.entries.delete(url)
  await recencyTransaction('readwrite', (index) => index.delete(url))
}

function deleteCached(cache, name, url) {
  return updateCache(cache, name, (state) => removeCached(cache, state, url))
}

async function trimCache(cache, state, keep, preserve, quota = false) {
  if (!quota && state.entries.size <= state.maxEntries && state.bytes <= state.maxBytes) return
  // Other clients can clear cached downloads directly; drop missing keys first.
  const present = new Set((await cache.keys()).map((key) => key.url))
  for (const url of state.entries.keys()) {
    if (!present.has(url)) await removeCached(cache, state, url)
  }
  const oldest = [...state.entries.values()].sort((a, b) => a.at - b.at)
  let reclaim = quota ? Math.max(1, Math.ceil(oldest.length / 4)) : 0
  for (const entry of oldest) {
    if (reclaim <= 0 && state.entries.size <= state.maxEntries && state.bytes <= state.maxBytes) break
    if (entry.url === keep || entry.url === preserve) continue
    await removeCached(cache, state, entry.url)
    reclaim--
  }
}

async function putCached(cache, state, url, res, size, preserve) {
  if (size > state.maxBytes) return false
  try {
    await cache.put(url, res.clone())
  } catch (error) {
    if (error?.name !== 'QuotaExceededError') return false
    await trimCache(cache, state, url, preserve, true)
    await cache.put(url, res.clone())
  }
  await recordAccess(state, url, size)
  await trimCache(cache, state, url, preserve)
  return Boolean(await cache.match(url, { ignoreVary: true }))
}
/** Hapus semua entri unduhan lama dari cache API (dipanggil saat DELETE). */
async function purgeDownloadCache() {
  const cache = await caches.open(API)
  const keys = await cache.keys()
  await Promise.all(
    keys
      .filter((k) => new URL(k.url).pathname.startsWith('/api/unified/downloads'))
      .map((k) => cache.delete(k)),
  )
}

/**
 * Ambil PDF dari jaringan lalu tulis ulang Content-Disposition memakai
 * RFC 5987 (`filename*=UTF-8''…`). Server mengirim nama UTF-8 mentah di
 * `filename="…"`; sebagian browser men-decode-nya sebagai Latin-1 sehingga
 * nama file jadi "Iâ€™ll…". Body di-stream, tidak ditahan di memori.
 */
async function proxyDownloadWithFilename(req, filename) {
  try {
    const res = await fetch(req)
    if (!res.ok) return res
    const headers = new Headers(res.headers)
    // Body dari fetch sudah didekode; header kompresi/panjang asli tidak
    // lagi valid setelah dibungkus ulang.
    headers.delete('content-encoding')
    headers.delete('content-length')
    headers.set('Content-Disposition', contentDisposition(filename))
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  } catch {
    return new Response(JSON.stringify({ error: 'offline' }), {
      status: 504,
      headers: { 'content-type': 'application/json' },
    })
  }
}

/** `attachment` + fallback ASCII + nama UTF-8 RFC 5987. */
function contentDisposition(filename) {
  const name = String(filename || '').replace(/[\r\n]/g, ' ').trim() || 'chapter.pdf'
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName)
  const hit = await cache.match(req, { ignoreSearch: false })
  if (hit) {
    // aset shell immutable (nama file ber-hash): tak perlu revalidasi
    return hit
  }
  try {
    const res = await fetch(req)
    const p = new URL(req.url).pathname
    const isAllowedHtml = p === '/' || p === '/index.html' || p === '/offline.html'
    const isHtml = (res.headers.get('content-type') || '')
      .toLowerCase()
      .includes('text/html')
    if (res.ok && !(isHtml && !isAllowedHtml) && (!p.endsWith('.js') || await isJavaScript(res))) {
      void cache.put(req, res.clone()).catch(() => {})
    }
    return res
  } catch {
    // offline & belum pernah di-cache: balas 504 dengan JSON yang bisa dibaca UI
    return new Response(JSON.stringify({ error: 'offline' }), {
      status: 504,
      headers: { 'content-type': 'application/json' },
    })
  }
}

// ---------------------------------------------------------------------------
// Cross-source chapter lookup + offline-image guards (W3)
// ---------------------------------------------------------------------------

/** Endpoint chapter yang cache-nya boleh dipakai lintas `?source=`. */
function isUnifiedChapterRequest(url) {
  return url.pathname.startsWith('/api/unified/chapter/')
}

/** Chapter keys keep the source lock and omit transient query parameters. */
function canonicalChapterPath(url) {
  const clean = new URL(url.href)
  const source = clean.searchParams.get('source')
  clean.search = ''
  if (source) clean.searchParams.set('source', source)
  clean.hash = ''
  return clean.href
}

/** Marker on a served response: this cached chapter's images are in IMG. */
const OFFLINE_MARKER = 'X-Komiku-Offline-Source'

/** Pola cache key proxy gambar yang dipakai `chapterOffline.ts`/`autoOffline.ts`. */
const PROXY_WIDTHS = [480, 640, 900, 1280]
const PROXY_PATHS = ['/img/p.webp', '/img']
const PROXY_TIERS = ['', '&tier=lite']

/** Key kanonik yang dipakai prefetch: lebar standar di dua alias path. */
function proxyImageKeys(raw) {
  if (typeof raw !== 'string' || !raw) return []
  return PROXY_WIDTHS.flatMap((w) =>
    PROXY_PATHS.map((path) => `${path}?u=${encodeURIComponent(raw)}&w=${w}`),
  )
}

/** Semua key yang mungkin dipakai pengirim gambar (termasuk tier=lite). */
function proxyImageLookupKeys(raw) {
  const base = proxyImageKeys(raw)
  return base.flatMap((key) => PROXY_TIERS.map((tier) => `${key}${tier}`))
}

/** Ada entity gambar di `komiku-img-v5` untuk URL chapter ini? */
async function hasCachedImage(imgCache, raw) {
  if (typeof raw !== 'string' || !raw) return false
  try {
    const original = new URL(raw, self.location.origin)
    const candidates = new Set([original.href])
    if (isImageProxyUrl(original)) candidates.add(canonicalImageUrl(original))
    original.searchParams.delete('t')
    candidates.add(original.href)
    for (const key of proxyImageLookupKeys(raw)) {
      candidates.add(new URL(key, self.location.origin).href)
    }
    for (const key of candidates) {
      if (await cachedImage(imgCache, key)) return true
    }
  } catch {}
  return false
}
/**
 * Apakah respons chapter JSON ini punya gambar yang benar-benar tersimpan di
 * `komiku-img-v5`? Cek `images[0]` dulu (paling murah), lalu sampel halaman
 * tengah/terakhir (maks 3 URL) supaya chapter sebagian tidak dianggap offline.
 */
async function hasOfflineImages(data, imgCache) {
  if (!data || !Array.isArray(data.images) || data.images.length === 0) return false
  const last = data.images.length - 1
  const indexes = [0]
  if (last > 0) indexes.push(last)
  const mid = Math.floor(last / 2)
  if (mid > 0 && mid !== last) indexes.push(mid)
  let hits = 0
  for (const i of indexes) {
    if (await hasCachedImage(imgCache, data.images[i])) hits++
  }
  // One cached page can be incidental; require the sample to be mostly offline.
  return hits >= Math.min(3, data.images.length)
}

function isChapterRequest(url) {
  return isUnifiedChapterRequest(url) || url.pathname.startsWith('/api/chapter/')
}

async function parseApiJson(res) {
  if (!res || res.status !== 200 || !/^application\/(?:json|[\w.+-]+\+json)$/.test(contentType(res))) return null
  try {
    const bytes = await res.clone().arrayBuffer()
    return { data: JSON.parse(new TextDecoder().decode(bytes)), size: bytes.byteLength }
  } catch {
    return null
  }
}

function isChapterPayload(data) {
  return Array.isArray(data?.images) && data.images.length > 0 &&
    data.images.every((url) => {
      if (typeof url !== 'string' || !/^(?:https?:\/\/|\/)/i.test(url.trim())) return false
      try {
        return /^https?:$/.test(new URL(url, self.location.origin).protocol)
      } catch {
        return false
      }
    })
}

async function parseChapterJson(res) {
  const json = await parseApiJson(res)
  return isChapterPayload(json?.data) ? json.data : null
}
/**
 * Priority 1 — Auto mode (`/api/unified/chapter/…` tanpa `?source=`): bila
 * cache.match(req) miss, cari entri lain dengan pathname chapter yang sama
 * (biasanya chapter yang dulu dibuka dengan `?source=X`). Satu-satunya entri
 * yang dianggap "offline-backed" adalah yang gambarnya masih ada di IMG.
 */
async function findAutoChapterFallback(cache, url, imgCache, event) {
  if (!isUnifiedChapterRequest(url) || url.searchParams.has('source')) return null
  const keys = await cache.keys()
  let best = null
  for (const key of keys) {
    try {
      const ku = new URL(key.url)
      if (ku.origin !== url.origin || ku.pathname !== url.pathname) continue
      const hit = await cache.match(key)
      if (!hit) continue
      const data = await parseChapterJson(hit)
      if (!data) continue
      const offlineBacked = await hasOfflineImages(data, imgCache)
      if (!best || offlineBacked) best = { hit, key, offlineBacked }
      if (offlineBacked) break
    } catch {}
  }
  if (!best) return null
  event.waitUntil(touchCached(cache, API, best.key.url))
  // Keep the cached body byte-for-byte; mark the response with a header so the
  // reader can recognise an offline-backed source without a fake source ID.
  const headers = new Headers(best.hit.headers)
  if (best.offlineBacked) headers.set(OFFLINE_MARKER, '1')
  return new Response(best.hit.body, {
    status: best.hit.status,
    statusText: best.hit.statusText,
    headers,
  })
}

async function storeChapterResponse(cache, url, res, data, size) {
  const key = canonicalChapterPath(url)
  return updateCache(cache, API, async (state) => {
    if (!(await shouldPreserveOffline(cache, key, data))) {
      return putCached(cache, state, key, res, size)
    }
    if (url.searchParams.has('source') || typeof data.source !== 'string' || !data.source) return false
    // Keep the offline-backed Auto entry while storing the new source separately.
    const scoped = new URL(key)
    scoped.searchParams.set('source', data.source)
    if (await shouldPreserveOffline(cache, scoped.href, data)) return false
    return putCached(cache, state, scoped.href, res, size, key)
  })
}
/**
 * Shared guard for both SWR and forced-refresh writes: preserve a cached
 * chapter whose images are in IMG when the incoming JSON comes from a
 * different source whose images are not cached offline.
 */
async function shouldPreserveOffline(cache, key, incoming) {
  const previous = await cache.match(key)
  if (!previous) return false
  try {
    const old = await parseChapterJson(previous)
    if (!old) return false
    const oldSource = typeof old.source === 'string' ? old.source : ''
    const newSource = typeof incoming.source === 'string' ? incoming.source : ''
    if (!oldSource || !newSource || oldSource === newSource) return false
    const imgCache = await caches.open(IMG)
    if (!(await hasOfflineImages(old, imgCache))) return false
    if (await hasOfflineImages(incoming, imgCache)) return false
    return true
  } catch {
    return false
  }
}

/** Clone a Response and add the SW-cache marker without consuming its body. */
function markSwCache(res) {
  const headers = new Headers(res.headers)
  headers.set('X-Komiku-SW-Cache', 'hit')
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

async function storeApiResponse(cache, req, res, forceChapter = false) {
  const url = new URL(req.url)
  if (!isPublicApi(url) || req.method !== 'GET') return false
  const cc = (res.headers.get('cache-control') || '').toLowerCase()
  if (cc.includes('private')) return false
  if (!forceChapter && (cc.includes('no-cache') || cc.includes('no-store') ||
    req.headers.has('X-Komik-Bypass-Cache'))) return false
  const json = await parseApiJson(res)
  if (!json) return false
  if (isChapterRequest(url)) {
    if (!isChapterPayload(json.data)) return false
    return storeChapterResponse(cache, url, res, json.data, json.size)
  }
  return updateCache(cache, API, (state) => putCached(cache, state, url.href, res, json.size))
}

async function readCachedApi(cache, url, event) {
  const key = isChapterRequest(url) ? canonicalChapterPath(url) : url.href
  const hit = await cache.match(key).catch(() => null)
  if (hit) {
    event.waitUntil(touchCached(cache, API, key))
    return markSwCache(hit)
  }
  if (isUnifiedChapterRequest(url) && !url.searchParams.has('source')) {
    const fallback = await caches.open(IMG)
      .then((imgCache) => findAutoChapterFallback(cache, url, imgCache, event))
      .catch(() => null)
    if (fallback) return markSwCache(fallback)
  }
  return null
}

async function staleWhileRevalidate(req, event) {
  const cache = await caches.open(API).catch(() => null)
  const network = fetch(req).catch(() => null)
  if (!cache) return (await network) || offlineJsonResponse()

  // Keep the refresh alive independent of a warm response or a slow write.
  // The clone must happen before handing a cold response to the client.
  event.waitUntil(network.then((res) => {
    if (res) return storeApiResponse(cache, req, res.clone())
  }).catch(() => {}))

  return (await readCachedApi(cache, new URL(req.url), event)) || (await network) || offlineJsonResponse()
}
// ---------------------------------------------------------------- web push
// Tampilkan notifikasi chapter baru / panen tabungan, dan best-effort prefetch
// URL chapter/gambar bila disertakan di payload.
function resolveNotificationUrl(data) {
  if (!data || typeof data !== 'object') return '/notifikasi'
  if (typeof data.url === 'string' && data.url.startsWith('/')) return data.url
  const handle = typeof data.handle === 'string' ? data.handle : ''
  const chapter = typeof data.chapter === 'string' ? data.chapter : ''
  const count =
    typeof data.unread_chapters === 'number'
      ? data.unread_chapters
      : typeof data.count === 'number'
        ? data.count
        : 1
  const isHarvest = data.kind === 'harvest' || Boolean(data.harvest)
  if (handle && (isHarvest || count > 1)) {
    return `/manga/${encodeURIComponent(handle)}`
  }
  if (handle && chapter) {
    return `/baca/${encodeURIComponent(handle)}/${encodeURIComponent(chapter)}`
  }
  if (handle) return `/manga/${encodeURIComponent(handle)}`
  return '/notifikasi'
}

async function bestEffortPrefetch(data) {
  if (!data || typeof data !== 'object') return
  const urls = []
  if (Array.isArray(data.prefetch_urls)) urls.push(...data.prefetch_urls)
  if (Array.isArray(data.images)) urls.push(...data.images)
  const candidates = [data.chapter_url, ...urls.slice(0, 10)]
  await Promise.all([...new Set(candidates)].map(async (input) => {
    if (typeof input !== 'string' || !input.startsWith('/')) return
    try {
      const url = new URL(input, self.location.origin)
      if (url.origin !== self.location.origin) return
      const image = isImageProxyUrl(url)
      if (!image && !isPublicApi(url)) return
      if (image) url.searchParams.delete('local')
      const req = new Request(url.href)
      const res = await fetch(req)
      if (image) {
        await storeImageResponse(await caches.open(IMG), canonicalImageUrl(url), res)
      } else {
        await storeApiResponse(await caches.open(API), req, res)
      }
    } catch {
      // Prefetch should never surface a storage or network failure.
    }
  }))
}
self.addEventListener('push', (event) => {
  let data = {}
  if (event.data) {
    try {
      data = event.data.json()
    } catch {
      try {
        data = { body: event.data.text() }
      } catch {
        data = {}
      }
    }
  }
  const title = typeof data.title === 'string' && data.title ? data.title : 'Komik Hub'
  const body =
    typeof data.body === 'string' && data.body
      ? data.body
      : data.kind === 'harvest' || data.harvest
        ? 'Tabungan chapter siap dipanen!'
        : data.chapter
          ? `Chapter ${data.chapter} baru tersedia`
          : 'Chapter baru tersedia'
  const targetUrl = resolveNotificationUrl(data)

  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, {
        body,
        icon: '/favicon.ico',
        badge: '/favicon.ico',
        tag: data.title_key ? `komik-${data.title_key}` : undefined,
        data: { url: targetUrl },
      }),
      bestEffortPrefetch(data),
    ]),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const targetUrl =
    (event.notification.data && typeof event.notification.data.url === 'string'
      ? event.notification.data.url
      : null) || '/notifikasi'

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windowClients) => {
        for (const client of windowClients) {
          if ('focus' in client) {
            if ('navigate' in client) {
              return client.navigate(targetUrl).then((c) => (c ? c.focus() : client.focus()))
            }
            return client.focus()
          }
        }
        return self.clients.openWindow(targetUrl)
      }),
  )
})
