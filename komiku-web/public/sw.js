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
// - /api/notif/..   : network-first — badge unread HARUS segar.
// - /api lain       : stale-while-revalidate (daftar langsung tampil, segar
//                     menyusul di belakang layar).
// - aset same-origin (js/css/font) : cache-first + update di background.
// - navigasi        : network-first, fallback index.html yang di-precache.
// - request ber-header X-Komik-User : SELALU ke jaringan (state per-akun).

// WAJIB di-bump setiap deploy yang mengubah daftar precache. Nama cache adalah
// satu-satunya cara membersihkan aset ber-hash lama: `activate` menghapus semua
// cache yang tidak ada di daftar, jadi naikkan versi = buang aset build lama.
// VERSI SHELL di-inject otomatis oleh plugin build (vite.config.ts) memakai
// hash nama-nama aset build saat ini. Naiknya versi = activate menghapus cache
// lama → aset ber-hash usang tidak pernah numpuk (skill: stale chunk 404).
const SHELL = __SHELL_VERSION__
// API cache: nama statis. v5 = buang JSON chapter yang teracuni bug alias
// `known_title_key` di v4 (activate menghapus cache yang tak dikenal).
const API = 'komiku-api-v5'
// v4: strategi batas gambar berubah (byte + entri), cache v3 lama dibuang.
const IMG = 'komiku-img-v4'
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

/**
 * Batas cache gambar.
 *
 * BATCH_MAX = 30 chapter × ~40 halaman × 3 lebar proxy ≈ 3.600 entri. Batas
 * lama 400 entri hanya menampung ~2 chapter, jadi batch 30 chapter dilaporkan
 * "sukses" padahal sebagian besar langsung tergusur. Batas sekarang:
 *   - 6.000 entri (jaring pengaman jumlah),
 *   - 300 MB byte (batas sebenarnya; respons proxy punya Content-Length).
 * Kalau `cache.put` tetap gagal (kuota browser penuh), respons ditandai
 * `X-Komiku-Cached: 0` → klien menghitung halaman itu GAGAL, bukan sukses.
 */
const IMG_MAX_ENTRIES = 6000
const IMG_MAX_BYTES = 300 * 1024 * 1024

/**
 * Batas entri cache API metadata publik. Tanpa batas ini `komiku-api-v5`
 * tumbuh terus seiring daftar chapter/series yang dibuka. Eviksi FIFO ringan:
 * `cache.keys()` berurutan berdasarkan waktu penyisipan, jadi entri terlama
 * dibuang dulu. Tidak menyimpan respons per-akun (lihat PRIVATE_PREFIXES).
 */
const API_CACHE_MAX_ENTRIES = 60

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
  // Refresh dari Reader: hapus entri API kanonik (tanpa ?refresh=1/?t=)
  // supaya respons lama tidak pernah disajikan lagi.
  if (event.data && event.data.type === 'PURGE_URL' && event.data.url) {
    event.waitUntil(
      caches.open(API).then(async (c) => {
        try {
          const u = new URL(String(event.data.url), self.location.origin)
          u.searchParams.delete('refresh')
          u.searchParams.delete('t')
          await c.delete(u.href)
          await c.delete(u.toString())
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
        if (res.ok) await cache.put(u.href, res)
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
        // Buang cache non-shell yang tidak dikenal (versi lama, dll).
        await Promise.all(
          keys
            .filter((k) => ![SHELL, API, IMG].includes(k))
            .map((k) => caches.delete(k)),
        )
        // Bersihkan entri SHELL yang pernah teracuni route baca/maraton.
        const shell = await caches.open(SHELL)
        const poisoned = (await shell.keys()).filter((k) => {
          const p = new URL(k.url).pathname
          return p.startsWith('/baca/') || p.startsWith('/maraton/')
        })
        await Promise.all(poisoned.map((k) => shell.delete(k)))
      })
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  const url = new URL(req.url)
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

  // 0) ZERO STALE: refresh eksplisit / permintaan no-cache → network-only.
  //    Jangan pernah baca atau tulis cache API untuk request ini.
  const forceBypass =
    url.pathname.startsWith('/api/') &&
    (url.searchParams.has('refresh') ||
      url.searchParams.has('t') ||
      req.headers.get('X-Komik-Bypass-Cache') === '1' ||
      req.cache === 'no-store' ||
      req.cache === 'reload' ||
      req.cache === 'no-cache')
  if (forceBypass) {
    e.respondWith(
      fetch(req, { cache: 'no-store' })
        .then(async (res) => {
          const isChapter =
            url.pathname.startsWith('/api/unified/chapter/') ||
            url.pathname.startsWith('/api/chapter/')
          if (isChapter) {
            const canonical = new URL(url.href)
            canonical.searchParams.delete('refresh')
            canonical.searchParams.delete('t')
            const c = await caches.open(API)
            if (!res.ok) {
              await c.delete(canonical.href)
            } else {
              try {
                const j = await res.clone().json()
                if (Array.isArray(j.images) && j.images.length > 0) {
                  // W3: a forced refresh that silently switches source must
                  // not poison an API entry whose images are stored offline.
                  if (!(await shouldPreserveOffline(c, canonical.href, j))) {
                    const cleanHeaders = new Headers()
                    cleanHeaders.set('content-type', 'application/json')
                    await c.put(
                      canonical.href,
                      new Response(JSON.stringify(j), {
                        status: res.status,
                        statusText: res.statusText,
                        headers: cleanHeaders,
                      }),
                    )
                  }
                } else {
                  await c.delete(canonical.href)
                }
              } catch {
                await c.delete(canonical.href)
              }
            }
          }
          return res
        })
        .catch(
          () =>
            new Response(JSON.stringify({ error: 'offline' }), {
              status: 504,
              headers: {
                'content-type': 'application/json',
                'cache-control': 'no-store, no-cache, must-revalidate',
              },
            }),
        ),
    )
    return
  }

  // 1) STATE PER-AKUN → JANGAN PERNAH lewat cache SW.
  //    Cache `API` di bawah ini dipakai BERSAMA semua akun (cache key = URL,
  //    bukan header), jadi respons `/api/progress`, `/api/read`,
  //    `/api/notif/favorites` milik akun A bisa dilayani ke akun B. Itu bocor
  //    state antar-orang. Request yang bawa header `X-Komik-User` DAN
  //    menyentuh state per-akun → selalu ke jaringan.
  //    Konten PUBLIK (chapter/series metadata, gambar) TETAP di-cache walau
  //    ada header — metadata chapter perlu cache supaya baca offline tetap
  //    jalan saat login, dan tidak mengandung state akun.
  //
  //    `/api/push/` adalah PENGECUALIAN: meski isinya publik secara metadata,
  //    endpoint ini mengembalikan preferensi per-akun (jam tenang, status
  //    langganan) dan WAJIB selalu bypass cache. Daftar ini dipakai dua kali:
  //    saat request ber-header X-Komik-User dan ( sebagai jaring pengaman )
  //    untuk semua request /api/push/ di bawah.
  const PRIVATE_PREFIXES = [
    '/api/notif/',
    '/api/progress',
    '/api/read',
    '/api/user/',
    '/api/push/',
  ]
  if (req.headers.get('X-Komik-User')) {
    const p = url.pathname
    const isPrivate = PRIVATE_PREFIXES.some((pre) => p.startsWith(pre))
    if (isPrivate) return
  }
  // Preferensi push bersifat per-akun walau header X-Komik-User tidak dikirim
  // (mis. fetch credentialless) — jangan pernah masuk cache API.
  if (url.pathname.startsWith('/api/push/')) return

  // 1) GAMBAR halaman (proxy same-origin) → cache-first.
  //    URL-nya memuat URL CDN + lebar, dan isi CDN per chapter tidak pernah
  //    berubah → tidak perlu revalidasi. Ini yang membuat baca ulang/offline
  //    gratis byte-nya.
  if (url.pathname === '/img' || url.pathname === '/img/p.webp') {
    e.respondWith(cacheFirstImage(req, e))
    return
  }

  // 2) state notifikasi → network-first: badge unread HARUS segar.
  // Cache hanya fallback saat offline (SWR membuat badge basi sampai poll 60s).
  if (url.pathname.startsWith('/api/notif/')) {
    e.respondWith(networkFirst(req, API))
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
    e.respondWith(staleWhileRevalidate(req, API))
    return
  }

  // 4) aset same-origin (js/css/font) → cache-first + bg update
  if (url.origin === self.location.origin) {
    // Chunk rute ke-2 (/assets/*.js) dihangatkan diam-diam saat pertama kali
    // di-fetch. Tidak berlaku untuk /api/* atau request ber-header akun.
    if (!req.headers.has('X-Komik-User') && url.pathname.startsWith('/assets/') && url.pathname.endsWith('.js')) {
      e.waitUntil(
        caches.open(SHELL).then(async (c) => {
          if (await c.match(req)) return
          try {
            const res = await fetch(req)
            if (res.ok) await c.put(req, res.clone())
          } catch {
            // fetch utama tetap dilanjutkan ke respondWith di bawah.
          }
        }),
      )
    }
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

/**
 * Helper fallback lintas lebar: cari entri IMG dengan `u` yang sama persis
 * (setelah decode) saat lebar yang diminta tidak ada di cache.
 *
 * Prioritas: entri non-draft dengan w >= diminta (w terkecil) → entri w
 * terbesar apa pun (termasuk tier=lite) → entri tier=draft mana pun.
 */
async function findCrossWidthCachedImage(cache, canonicalUrl) {
  try {
    const target = new URL(canonicalUrl, self.location.origin)
    if (!isImageProxyUrl(target) || !target.searchParams.has('u')) return null
    const wantedU = target.searchParams.get('u')
    const wantedW = Number(target.searchParams.get('w')) || 0
    let smallest = null
    let smallestW = Infinity
    let largest = null
    let largestW = -Infinity
    let draft = null
    for (const key of await cache.keys()) {
      let u
      let w
      let tier
      try {
        const ku = new URL(key.url, self.location.origin)
        if (!isImageProxyUrl(ku) || ku.searchParams.get('u') !== wantedU) continue
        w = Number(ku.searchParams.get('w')) || 0
        tier = ku.searchParams.get('tier')
      } catch {
        continue
      }
      if (tier === 'draft') {
        draft = draft || key
        continue
      }
      if (w >= wantedW && wantedW > 0 && w < smallestW) {
        smallest = key
        smallestW = w
      }
      if (w > largestW) {
        largest = key
        largestW = w
      }
    }
    const chosen = smallest || largest || draft
    if (!chosen) return null
    return (await cache.match(chosen, { ignoreVary: true })) || null
  } catch {
    return null
  }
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

/** cache-first untuk gambar, dengan pemangkasan byte/entri terlama. */
async function cacheFirstImage(req, event) {
  const requirePersistAck = req.headers.get('X-Komik-Offline-Save') === '1'
  const cache = await caches.open(IMG)
  // Manual retry memakai ?t=<buster> supaya server/proxy tidak menyajikan
  // byte lama. Cache key tetap URL KANONIK (tanpa t) supaya load normal
  // berikutnya bisa langsung hit entri segar ini.
  const url = new URL(req.url)
  const hasBuster = url.searchParams.has('t')
  const isAliasPath = url.pathname === '/img/p.webp'
  let canonicalReq = req
  if (hasBuster || isAliasPath) {
    if (hasBuster) url.searchParams.delete('t')
    if (isAliasPath) url.pathname = '/img'
    canonicalReq = new Request(url.href, req)
  }
  const canonicalUrl = new URL(canonicalReq.url)
  // ignoreVary: gambar same-origin immutable — varian mime (WebP/AVIF) tidak
  // relevan untuk cache SW; match cukup berdasar URL. Tanpa ini, `Vary:
  // Accept` dari server bikin miss saat offline (Accept <img> ≠ Accept fetch).
  let networkError = false
  if (!hasBuster) {
    const hit = await cache.match(canonicalReq, { ignoreVary: true })
    if (hit) return markCached(hit, true)
  }
  try {
    const res = hasBuster
      ? await fetch(req, { cache: 'no-store' })
      : await fetch(req)
    // Hanya simpan respons sukses yang benar-benar gambar; 403/502 jangan
    // di-cache, kalau kegagalan sesaat jadi permanen di perangkat.
    if (!res.ok || !(res.headers.get('content-type') || '').startsWith('image/')) {
      if (!hasBuster && isImageProxyUrl(canonicalUrl)) {
        const cross = await findCrossWidthCachedImage(cache, canonicalUrl.href)
        if (cross) return markCached(cross, true)
      }
    }
    if (!res.ok || !(res.headers.get('content-type') || '').startsWith('image/')) {
      return markCached(res, requirePersistAck ? false : true)
    }
    if (!requirePersistAck) {
      // Display images must reach <img> immediately. Persist best-effort in
      // the background so cache.put/trimCache (and quota errors) never block
      // the response; readers already tolerate a cache miss on the next load.
      const toCache = res.clone()
      if (event && typeof event.waitUntil === 'function') {
        event.waitUntil(
          (async () => {
            let stored = true
            try {
              await cache.put(canonicalReq, toCache)
              if (imgBytes !== null) imgBytes += contentLength(toCache)
              await trimCache(cache)
              stored =
                (await cache.match(canonicalReq, { ignoreVary: true })) !== undefined
            } catch {
              stored = false
            }
            if (!stored) imgBytes = null
          })().catch(() => {}),
        )
      }
      return markCached(res, true)
    }
    // Explicit offline saves keep the SYNCHRONOUS contract: X-Komiku-Cached
    // must say 0 when quota/trim prevents persistence, never a false success.
    let stored = true
    try {
      // AWAIT put: kegagalan kuota harus ketahuan sekarang, bukan ditelan.
      await cache.put(canonicalReq, res.clone())
      if (imgBytes !== null) imgBytes += contentLength(res)
      await trimCache(cache)
      // trim bisa mengusir entri baru kalau anggaran < ukuran satu gambar;
      // pastikan klien tidak mengira byte-nya tersimpan.
      stored = (await cache.match(canonicalReq, { ignoreVary: true })) !== undefined
    } catch {
      stored = false
    }
    return markCached(res, stored)
  } catch {
    networkError = true
  }
  if (networkError && !hasBuster && isImageProxyUrl(canonicalUrl)) {
    const hit = await findCrossWidthCachedImage(cache, canonicalUrl.href)
    if (hit) return markCached(hit, true)
  }
  return offlineJsonResponse()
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

function contentLength(res) {
  const n = Number(res && res.headers.get('content-length'))
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** Estimasi byte cache gambar; null = belum diukur (diukur malas saat perlu). */
let imgBytes = null

async function measureImgBytes(cache) {
  let total = 0
  for (const key of await cache.keys()) {
    total += contentLength(await cache.match(key, { ignoreVary: true }))
  }
  imgBytes = total
  return total
}

/**
 * Pangkas cache gambar: batas BYTE diutamakan, jumlah entri hanya jaring
 * pengaman. Urutan keys = urutan penyisipan → yang paling lama dihapus dulu.
 * Pengukuran byte dilakukan malas (sekali per umur SW) supaya tidak memindai
 * ribuan entri pada setiap gambar.
 */
async function trimCache(cache) {
  const keys = await cache.keys()
  let total = imgBytes
  // Di bawah 400 entri byte belum mungkin jadi masalah; hindari scan mahal.
  if (total === null && keys.length > 400) total = await measureImgBytes(cache)
  if (keys.length <= IMG_MAX_ENTRIES && (total === null || total <= IMG_MAX_BYTES)) return
  if (total === null) total = await measureImgBytes(cache)

  let excess = Math.max(0, keys.length - IMG_MAX_ENTRIES)
  for (const key of keys) {
    if (excess <= 0 && total <= IMG_MAX_BYTES) break
    total -= contentLength(await cache.match(key, { ignoreVary: true }))
    await cache.delete(key)
    excess--
  }
  imgBytes = Math.max(0, total)
}

/**
 * Pangkas cache API: batas jumlah entri agar tidak tumbuh tanpa batas.
 * Urutan keys = urutan penyisipan → yang terlama dihapus dulu. Tidak
 * menunda respons (dipanggil tanpa await di jalur respons).
 */
async function trimApiCache(cache) {
  const target = cache || (await caches.open(API))
  const keys = await target.keys()
  const excess = keys.length - API_CACHE_MAX_ENTRIES
  if (excess <= 0) return
  // Urutan keys = urutan penyisipan → FIFO, entri terlama dibuang dulu.
  await Promise.all(keys.slice(0, excess).map((k) => target.delete(k)))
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
    if (res.ok && !(isHtml && !isAllowedHtml)) cache.put(req, res.clone())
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

/**
 * URL chapter kanonik = pathnya saja, tanpa query (`?source=`, `?refresh=`,
 * `?t=`). Satu chapter punya satu entri API di cache; sumber yang dipilih
 * server ada di field `source` di dalam JSON.
 */
function canonicalChapterPath(url) {
  const clean = new URL(url.href)
  clean.search = ''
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

/** Ada entity gambar di `komiku-img-v4` untuk URL chapter ini? */
async function hasCachedImage(imgCache, raw) {
  if (typeof raw !== 'string' || !raw) return false
  try {
    // Bentuk asli (URL CDN langsung, mis. dari push-prefetch) atau tanpa buster.
    // Cache Storage normalises a relative key against the SW scope origin.
    const origin = self.location.origin
    const rawAbs = new URL(raw, origin).href
    if (await imgCache.match(rawAbs, { ignoreVary: true })) return true
    // Handle both /img and /img/p.webp keys (proxy alias), with and without ?t=.
    const candidates = []
    try {
      const clean = new URL(rawAbs)
      if (clean.pathname === '/img' || clean.pathname === '/img/p.webp') {
        const withAlias = clean.href
        clean.pathname = '/img'
        candidates.push(clean.href)
        const busted = new URL(withAlias)
        if (busted.searchParams.has('t')) {
          busted.searchParams.delete('t')
          busted.pathname = '/img'
          candidates.push(busted.href)
          candidates.push(withAlias)
        }
      } else if (clean.searchParams.has('t')) {
        clean.searchParams.delete('t')
        candidates.push(clean.href)
      }
    } catch {}
    for (const candidate of candidates) {
      if (await imgCache.match(candidate, { ignoreVary: true })) return true
    }
    // Bentuk proxy same-origin Immutable: /img?u=…&w=… dan /img/p.webp?u=…&w=…
    // (dengan atau tanpa `&tier=lite`).
    for (const key of proxyImageLookupKeys(raw)) {
      const proxied = new URL(key, self.location.origin)
      if (await imgCache.match(proxied.href, { ignoreVary: true })) return true
      proxied.pathname = '/img'
      if (await imgCache.match(proxied.href, { ignoreVary: true })) return true
    }
  } catch {}
  return false
}

/**
 * Apakah respons chapter JSON ini punya gambar yang benar-benar tersimpan di
 * `komiku-img-v4`? Cek `images[0]` dulu (paling murah), lalu sampel halaman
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

async function parseChapterJson(res) {
  if (!res || !res.ok) return null
  try {
    const data = await res.clone().json()
    return data && typeof data === 'object' && Array.isArray(data.images) ? data : null
  } catch {
    return null
  }
}

/**
 * Priority 1 — Auto mode (`/api/unified/chapter/…` tanpa `?source=`): bila
 * cache.match(req) miss, cari entri lain dengan pathname chapter yang sama
 * (biasanya chapter yang dulu dibuka dengan `?source=X`). Satu-satunya entri
 * yang dianggap "offline-backed" adalah yang gambarnya masih ada di IMG.
 */
async function findAutoChapterFallback(cache, req, url, imgCache) {
  if (!isUnifiedChapterRequest(url) || url.searchParams.has('source')) return null
  const keys = await cache.keys()
  let best = null
  let bestOffline = false
  for (const key of keys) {
    try {
      const ku = new URL(key.url)
      if (ku.origin !== url.origin || ku.pathname !== url.pathname) continue
      const hit = await cache.match(key)
      if (!hit) continue
      const data = await parseChapterJson(hit)
      if (!data) continue
      const offlineBacked = await hasOfflineImages(data, imgCache)
      if (!best) best = { hit, data }
      if (offlineBacked) { best = { hit, data }; bestOffline = true; break }
    } catch {}
  }
  if (!best) return null
  // Keep the cached body byte-for-byte; mark the response with a header so the
  // reader can recognise an offline-backed source without a fake source ID.
  const headers = new Headers(best.hit.headers)
  if (bestOffline) headers.set(OFFLINE_MARKER, '1')
  return new Response(JSON.stringify(best.data), {
    status: best.hit.status,
    statusText: best.hit.statusText,
    headers,
  })
}

/**
 * Revalidasi chapter: jangan pernah menimpa entri kanonik yang masih punya
 * gambar offline dengan respons sumber lain yang gambarnya belum di-cache.
 * Bila sumber berubah DAN gambar lama offline, simpan payload baru di entri
 * `?source=`-nya sendiri; entri kanonik tetap dipakai reader saat offline.
 */
async function storeChapterResponse(cache, req, res, previous) {
  const url = new URL(req.url)
  const canonical = canonicalChapterPath(url)
  const data = await parseChapterJson(res)
  if (!data) return false

  const newSource = typeof data.source === 'string' ? data.source : ''
  const preserve = await shouldPreserveOffline(cache, canonical, data)

  // Same source atau gambar baru sudah offline → aman ditimpa.
  if (!preserve) {
    try {
      await cache.put(canonical, res.clone())
      return true
    } catch {
      return false
    }
  }

  // Jangan overwrite: simpan sumber baru di URL source-spesifik supaya
  // revalidasi berikutnya tidak mengulang fetch yang sama, dan entri kanonik
  // (offline-backed) tetap utuh.
  if (newSource && !url.searchParams.has('source')) {
    try {
      const scoped = new URL(canonical)
      scoped.searchParams.set('source', newSource)
      await cache.put(scoped.href, res.clone())
    } catch {}
  }
  return false
}

/**
 * Shared guard for both SWR and forced-refresh writes: preserve a cached
 * chapter whose images are in IMG when the incoming JSON comes from a
 * different source whose images are not cached offline.
 */
async function shouldPreserveOffline(cache, key, incoming) {
  if (!incoming || !Array.isArray(incoming.images) || incoming.images.length === 0) return false
  const previous = await cache.match(key)
  if (!previous) return false
  try {
    const old = await previous.clone().json()
    if (!old || !Array.isArray(old.images) || old.images.length === 0) return false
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

async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName)
  const hit = await cache.match(req)
  const url = new URL(req.url)
  let imgCache = null
  if (isUnifiedChapterRequest(url)) {
    try {
      imgCache = await caches.open(IMG)
    } catch {}
  }
  // Prioritas 1: canonical hit kalau cache.match(req) meleset (Auto mode yang
  // sebelumnya diisi lewat `?source=X`).
  const canonicalHit =
    hit || (imgCache ? await findAutoChapterFallback(cache, req, url, imgCache) : null)
  const network = fetch(req)
    .then(async (res) => {
      const cc = (res.headers.get('cache-control') || '').toLowerCase()
      const canStore =
        res.ok &&
        !cc.includes('no-cache') &&
        !cc.includes('no-store') &&
        !req.headers.has('X-Komik-Bypass-Cache')
      if (canStore) {
        // ZERO STALE: chapter dengan images kosong TIDAK PERNAH disimpan.
        if (req.url.includes('/api/unified/chapter/') || req.url.includes('/api/chapter/')) {
          try {
            const j = await res.clone().json()
            if (!Array.isArray(j.images) || j.images.length === 0) return res
          } catch {
            return res
          }
          await storeChapterResponse(cache, req, res, hit || canonicalHit)
        } else {
          await cache.put(req, res.clone())
        }
        // EVTIKSI: jalankan sebelum SW menganggur supaya entri baru tidak
        // ikut terbuang saat jendela cache penuh.
        await trimApiCache(cache)
      }
      return res
    })
    .catch(() => null)
  if (canonicalHit) return markSwCache(canonicalHit)
  const res = await network
  return (
    res ||
    markSwCache(new Response(JSON.stringify({ error: 'offline' }), {
      status: 504,
      headers: { 'content-type': 'application/json' },
    }))
  )
}

// network-first: selalu coba jaringan; cache hanya dipakai saat offline.
// Untuk state yang harus segar (notifikasi) — BUKAN untuk konten baca.
// Lie-Fi tidak boleh menggantung selamanya: fetch dipotong pada 3,5 detik.
async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName)
  try {
    const res = await fetchWithTimeout(req, NETWORK_TIMEOUT_MS)
    if (res.ok) {
      cache.put(req, res.clone())
      trimApiCache()
    }
    return res
  } catch {
    const hit = await cache.match(req)
    return hit || offlineJsonResponse()
  }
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
  const tasks = []
  if (typeof data.chapter_url === 'string' && data.chapter_url.startsWith('/')) {
    tasks.push(
      caches.open(API).then((cache) =>
        fetch(data.chapter_url).then((res) => {
          if (res.ok) return cache.put(data.chapter_url, res)
        }),
      ).catch(() => {}),
    )
  }
  const urls = []
  if (Array.isArray(data.prefetch_urls)) urls.push(...data.prefetch_urls)
  if (Array.isArray(data.images)) urls.push(...data.images)
  for (const u of urls.slice(0, 10)) {
    if (typeof u !== 'string' || !u.startsWith('/')) continue
    tasks.push(
      caches.open(u.startsWith('/img') ? IMG : API).then((cache) =>
        fetch(u).then((res) => {
          if (res.ok) return cache.put(u, res)
        }),
      ).catch(() => {}),
    )
  }
  await Promise.all(tasks)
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
