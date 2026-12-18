/**
 * URL gambar komik (halaman manga & sampul).
 *
 * DUA jalur yang sengaja dipisah — jangan digabung:
 *
 * 1. `imgUrl(u)` = IDENTITAS halaman, yaitu URL CDN apa adanya. Dipakai
 *    `pageMemory` + anchor posisi baca (`imgUrl(s) === anchor.pageId`). Kalau
 *    bentuk nilainya berubah (mis. ikut jadi URL proxy), semua posisi baca
 *    yang tersimpan user lama tidak ketemu dan pembaca dilempar ke atas.
 *
 * 2. `imgSrc(u,w)` / `imgSrcSet(u)` = nilai untuk atribut `src`/`srcset`,
 *    yaitu lewat proxy `/img` server (same-origin, di-resize, WebP lossy).
 *    Byte gambar inilah bottleneck yang user rasakan di koneksi jelek: satu
 *    chapter 5,4 MB (180 KB/halaman, 900 px penuh) ≈ 108 detik di 400 kbps.
 *    Hasil ukur proxy: 480 px → −74%, 640 px → −59%, 900 px → −14%.
 *
 * Same-origin juga membuat service worker bisa men-cache hasilnya (baca ulang
 * dan baca offline jadi instan) — lihat `public/sw.js`.
 */

import { getReaderSettings, type PageWidth } from './readerSettings'
import { isEffectiveHemat } from './networkMode'

/** Berapa banyak gambar dihangatkan lebih awal per mode preferensi. */
const PREFETCH_LIMITS = {
  hemat: 1,
  seimbang: 3,
  siapkan: 8,
} as const



interface NetworkInformationLike {
  saveData?: boolean
  effectiveType?: string
}

/**
 * Host yang di-proxy. KONTRAK: daftar ini WAJIB identik dengan ALLOWED_HOSTS
 * di `komiku-server/src/hosts.rs` — host yang tak ada di sana dijawab 403
 * server, jadi host baru harus ditambahkan di DUA tempat.
 */
export const IMG_HOSTS = [
  'img.komiku.org',
  'thumbnail.komiku.org',
  'thumbnail.komiku.to',
  'image2.komiku.to',
  'image3.komiku.to',
  'image4.komiku.to',
  'image5.komiku.to',
  'image6.komiku.to',
  'image7.komiku.to',
  'image8.komiku.to',
  'image9.komiku.to',
  'image10.komiku.to',
  'image11.komiku.to',
  'assets.shngm.id',
  'storage.shngm.id',
  'cdn.shinigami.gg',
  'cdnkuma.my.id',
  'cdn.jsdelivr.net',
  'v2.yuucdn.net',
  'v7.kiryuu.to',
  'v8.kiryuu.to',
  'cdn.kiryuu.io',
  // Komikindo: host HTML + 2 CDN gambar — samakan dengan ALLOWED_HOSTS
  // komiku-server/src/hosts.rs (kontrak allowlist klien ↔ server).
  'komikindo.ch',
  'bukansiapasiapa.lol',
  'amatipolanyatirudesainnya.lol',
  'lms.imgsvr.my.id',
  'www.komikindo.ch',
  'direct-stor.berkasdrive.com',
  'komikcast.info',
  // MGKomik: cover (id.mgkomik.cc) + reader CDN (*.mgis.my.id) — samakan
  // dengan ALLOWED_HOSTS komiku-server/src/hosts.rs.
  'id.mgkomik.cc',
  'web1.mgkomik.cc',
  'one.mgkomik.to',
  'static.downloader-app.eu.org',
  'static2.downloader-app.eu.org',
  'static2.mgis.my.id',
  'static1.mgis.my.id',
  'static.mgis.my.id',
] as const

/**
 * Lebar yang dilayani proxy `/img` (px). Harus di dalam rentang server
 * 96..1400 (`W_MAX` di komiku-server). `1280` ditambahkan supaya mode
 * Lebar/Penuh di layar besar tidak dipaksa turun ke 900 px (upscale 1,4–2,0×
 * = gambar buram di monitor/tablet ber-DPR tinggi).
 */
export const READER_WIDTHS = [480, 640, 900, 1280] as const

/** Alias publik untuk lebar responsif yang didukung proxy (kelipatan READER_WIDTHS). */
export const RESPONSIVE_WIDTHS = READER_WIDTHS

/** `sizes` halaman reader: kontainer `max-w-3xl` (768 px) di layar lebar. */
export const READER_SIZES = '(min-width: 800px) 768px, 100vw'

/**
 * `sizes` mengikuti lebar kanvas pilihan user (`PAGE_WIDTH_CLASS` di
 * `readerSettings.ts`): kompak `max-w-xl` = 576 px, standar `max-w-3xl` =
 * 768 px, lebar `max-w-5xl` = 1024 px, penuh = selebar viewport.
 *
 * Kenapa ini penting: `sizes` satu-satunya petunjuk browser memilih kandidat
 * `srcset`. Dengan satu nilai 768 px untuk semua mode, mode Penuh di layar
 * 1440 px tetap meminta 900 px lalu di-upscale ~1,6× (buram), sementara mode
 * Kompak tetap meminta 768 px padahal kotaknya hanya 576 px (byte terbuang).
 */
const READER_SIZES_BY_WIDTH: Record<PageWidth, string> = {
  kompak: '(min-width: 640px) 576px, 100vw',
  standar: READER_SIZES,
  lebar: '(min-width: 1080px) 1024px, 100vw',
  penuh: '100vw',
}

/** `sizes` srcset sesuai lebar kanvas reader terpilih (default: standar). */
export function readerSizesForWidth(pageWidth?: PageWidth | null): string {
  return (pageWidth && READER_SIZES_BY_WIDTH[pageWidth]) || READER_SIZES
}

/**
 * Jarak (kelipatan tinggi viewport) untuk MULAI memuat gambar di luar layar.
 * Ini pengungkit terbesar untuk koneksi jelek: dengan `loading="lazy"` bawaan
 * browser, Chrome memuat ~1250 px + margin adaptif ke bawah, sehingga satu
 * kunjungan reader langsung meminta 9 gambar / 1,7 MB — dan halaman yang
 * SEDANG DILIHAT ikut antre di belakangnya. Terukur di 400 kbps: halaman 1
 * baru tampil 53 detik; 12 detik kalau tidak ada yang berebut.
 */
const MOUNT_AHEAD = {
  hemat: 2,
  seimbang: 3,
  siapkan: 6,
} as const

/** URL halaman/sampul → URL CDN apa adanya (idempoten, IDENTITAS). */
export function imgUrl(u: string | null | undefined): string {
  return u ?? ''
}

/**
 * Host proxy yang ditemukan dinamis dari respons chapter (CDN Komikindo
 * berputar, mis. `ss.*.asia`). Cuma host HTTPS yang sudah tervalidasi yang
 * masuk — jangan pernah mendaftarkan URL `http://`, localhost, atau IP literal.
 * Diisi `registerProxyableUrls()` tepat sebelum `ChapterResponse` dipakai,
 * supaya Normal `/baca` dan Maraton `/maraton` sama-sama bisa memakai
 * `/img/p.webp` (host ini TIDAK boleh masuk DIRECT_CDN_HOSTS: Cloudflare
 * mengembalikan 403 HTML tanpa `Referer: https://komikindo.ch/` → ORB).
 */
const dynamicProxyHosts = new Set<string>()
const MAX_DYNAMIC_PROXY_HOSTS = 256

/** Ambil hostname HTTPS yang aman diproksikan; `null` kalau bukan. */
function safeProxyHost(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('https://')) return null
  let host: string
  try {
    host = new URL(raw).hostname.toLowerCase()
  } catch {
    return null
  }
  // URL('https://u:p@host:8443/...') → hostname sudah tanpa userinfo & port,
  // tapi tetap dicek supaya host aneh tak lolos dari parser.
  if (!host || !host.includes('.') || host.includes(':') || host.includes('@')) return null
  if (!/^[a-z0-9.-]+$/.test(host)) return null
  if (host === 'localhost' || /\.(localhost|local|internal|arpa)$/.test(host)) return null
  // IPv4 literal (juga bentuk desimal/octal) dan IPv6 literal (URL memberi
  // '[::1]' pada hostname) bukan hostname yang boleh diproksikan.
  if (/^\[|^[0-9.]+$/.test(host) || /^[0-9]+$/.test(host.replace(/\./g, ''))) return null
  return host
}

/**
 * Daftarkan host gambar dari respons chapter ke allowlist proxy dinamis.
 * Host Komikindo yang berputar tidak ada di `IMG_HOSTS` statis (kontrak
 * klien ↔ server), tetapi server `/img` menerimanya lewat aturan host
 * dinamis; tanpa pendaftaran ini gambar jatuh ke CDN langsung dan kena ORB.
 */
export function registerProxyableUrls(urls: readonly (string | null | undefined)[]): void {
  if (!Array.isArray(urls)) return
  for (const raw of urls) {
    const host = safeProxyHost(raw)
    if (!host || dynamicProxyHosts.has(host)) continue
    if (dynamicProxyHosts.size >= MAX_DYNAMIC_PROXY_HOSTS) {
      // Bounded: host lama di-evict (FIFO) supaya chapter baru tetap terdaftar.
      const oldest = dynamicProxyHosts.values().next().value
      if (oldest !== undefined) dynamicProxyHosts.delete(oldest)
    }
    dynamicProxyHosts.add(host)
  }
}

/** Bersihkan registry dinamis (dipakai unit test antar kasus). */
export function resetDynamicProxyHostsForTest(): void {
  dynamicProxyHosts.clear()
}

/** Host gambar ini boleh lewat proxy `/img`? (allowlist klien ↔ server) */
export function isProxyable(raw: string | null | undefined): boolean {
  const host = safeProxyHost(raw)
  if (!host) return false
  return (
    dynamicProxyHosts.has(host) ||
    (IMG_HOSTS as readonly string[]).some((h) => h.toLowerCase() === host)
  )
}

/**
 * Host CDN yang aman untuk Direct CDN baca online (lolos `referrerPolicy="no-referrer"`).
 * Host wajib-Referer (MGKomik) & DoH/Photon (Komikindo) DILARANG masuk daftar ini.
 */
export const DIRECT_CDN_HOSTS: ReadonlySet<string> = new Set([
  'cdn.shinigami.gg',
  'assets.shngm.id',
  'storage.shngm.id',
  'img.komiku.org',
  'image2.komiku.to',
  'image3.komiku.to',
  'image4.komiku.to',
  'image5.komiku.to',
  'image6.komiku.to',
  'image7.komiku.to',
  'image8.komiku.to',
  'image9.komiku.to',
  'image10.komiku.to',
  'image11.komiku.to',
  'cdn.kiryuu.io',
  'v7.kiryuu.to',
  // Komikcast R2: host terverifikasi tanpa syarat Referer (bukan Komikindo).
  'direct-stor.berkasdrive.com',
  // Wave 2: Host tanpa syarat Referer. Sinkron dengan DIRECT_HOSTS di
  // index.html dan tes coldReaderPerf (contract source of truth di sini).
  'cdn.jsdelivr.net',
  'v2.yuucdn.net',
])

export function canDirectCdn(raw: string | null | undefined): boolean {
  if (!raw) return false
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && DIRECT_CDN_HOSTS.has(u.hostname.toLowerCase())
  } catch {
    return false
  }
}

/** Origin yang sudah di-preconnect — dedup lintas pemanggil (Reader & Seri). */
const preconnectedOrigins = new Set<string>()

/**
 * URL untuk MENGHANGATKAN panel (prefetch/intent), bukan `src` yang tampil.
 * Direct CDN dipakai bila jalur itu aktif (byte tidak menyentuh VPS); selain
 * itu proxy `/img` di lebar yang akan dipakai reader — supaya yang dihangatkan
 * benar-benar URL yang nanti diminta, bukan lebar lain yang bikin cache meleset.
 */
export function warmPanelUrl(raw: string | null | undefined, viewportW?: number): string {
  if (!raw) return ''
  // Auto-hemat/forced-hemat hangatkan byte tier=lite yang SAMA dengan panel.
  if (isEffectiveHemat()) return imgLiteSrc(raw, 480)
  if (
    isDirectCdnEnabled() &&
    !slowLink() &&
    getReaderSettings().prefetchMode !== 'hemat' &&
    canDirectCdn(raw)
  ) {
    return imgDirect(raw)
  }
  return imgSrc(
    raw,
    pickHeadstartWidth(viewportW),
  )
}

/**
 * Preconnect ke origin HTTPS Direct-CDN panel pertama: TLS/HTTP-2 handshake
 * selesai sebelum `<img>` pertama minta byte. Sekali per origin; no-op di
 * SSR/test tanpa `document.head`.
 */
export function preconnectImageOrigin(raw: string | null | undefined): void {
  if (!raw || typeof document === 'undefined' || !document.head) return
  if (!canDirectCdn(raw)) return
  let origin: string
  try {
    origin = new URL(raw).origin
  } catch {
    return
  }
  if (!origin.startsWith('https://') || preconnectedOrigins.has(origin)) return
  preconnectedOrigins.add(origin)
  const link = document.createElement('link')
  link.rel = 'preconnect'
  link.href = origin
  link.crossOrigin = 'anonymous'
  document.head.appendChild(link)
}

let cachedDirectCdnEnabled = true
let directCdnChecked = false

/**
 * Seed status Direct CDN dari respons chapter. Dipanggil Reader SEKETIKA data
 * tiba supaya `isDirectCdnEnabled()` tidak perlu menembak GET /api/health
 * (satu RTT ekstra saat cold load). Menandai checked menghentikan fetch health.
 */
export function seedDirectCdnEnabled(v: boolean): void {
  cachedDirectCdnEnabled = !!v
  directCdnChecked = true
}

export function isDirectCdnEnabled(): boolean {
  if (!directCdnChecked && typeof fetch === 'function' && typeof window !== 'undefined') {
    directCdnChecked = true
    fetch('/api/health')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { direct_cdn_enabled?: boolean } | null) => {
        if (d && typeof d.direct_cdn_enabled === 'boolean') {
          cachedDirectCdnEnabled = d.direct_cdn_enabled
        }
      })
      .catch(() => {})
  }
  return cachedDirectCdnEnabled
}

/**
 * URL untuk atribut `src` di READER: langsung ke CDN, tanpa proxy `/img`.
 *
 * Kenapa: proxy `/img` memangkas byte user (480px → −74%) tapi server yang
 * membayar — decode + encode CPU-bound, ~3 MB RAM per gambar in-flight, dan
 * puncaknya +20 MB per batch. Di VPS kecil itu yang bikin sumber "mati" karena
 * request lain kehabisan waktu. Langsung CDN = server tidak menyentuh byte
 * gambar sama sekali; beban pindah ke perangkat user (kuota ~3-4x lebih besar).
 *
 * Konsekuensi yang diterima: gambar reader tidak lagi same-origin, jadi TIDAK
 * bisa di-cache service worker. Fitur unduh-offline tetap memakai [`imgSrc`]
 * (proxy) — lihat `chapterOffline.ts`.
 */
export function imgDirect(raw: string | null | undefined, buster?: number): string {
  if (!raw) return ''
  if (!buster) return raw
  const sep = raw.includes('?') ? '&' : '?'
  return `${raw}${sep}t=${buster}`
}

/**
 * URL untuk atribut `src`: lewat proxy `/img?u=…&w=…` bila host diizinkan,
 * selain itu URL asli (fail-open: host baru tetap tampil, hanya tanpa resize).
 *
 * Dipakai untuk UNDUH OFFLINE (byte harus same-origin supaya bisa masuk Cache
 * Storage). Tampilan reader memakai [`imgDirect`].
 */
export function imgSrc(
  raw: string | null | undefined,
  width: number = 640,
  buster?: number,
): string {
  if (!raw) return ''
  if (!isProxyable(raw)) {
    // Fail-open: URL asli. Cache-buster tetap dilekatkan supaya refresh
    // manual bisa memaksa re-fetch dari server (bukan cache rusak).
    if (!buster) return raw
    const sep = raw.includes('?') ? '&' : '?'
    return `${raw}${sep}t=${buster}`
  }
  const base = `/img/p.webp?u=${encodeURIComponent(raw)}&w=${width}`
  return buster ? `${base}&t=${buster}` : base
}

/**
 * URL satu permintaan untuk mode hemat: proxy `/img` dengan `tier=lite`.
 * Tidak ada srcset/draft HD — panel cukup satu byte kecil, dengan tombol HD
 * on-demand kalau user mau tajam. Fail-open ke `imgSrc`/raw untuk host yang
 * tidak bisa diproksikan.
 */
export function imgLiteSrc(
  raw: string | null | undefined,
  width = 480,
  buster?: number,
): string {
  if (!raw) return ''
  if (!isProxyable(raw)) {
    if (!buster) return raw
    const sep = raw.includes('?') ? '&' : '?'
    return `${raw}${sep}t=${buster}`
  }
  const base = `/img/p.webp?u=${encodeURIComponent(raw)}&w=${width}&tier=lite`
  return buster ? `${base}&t=${buster}` : base
}

/**
 * Lebar sampul kartu (Home/Rak/Search): mode hemat memaksa 320/200/160,
 * selain itu lebar asli yang diminta pemanggil.
 */
export function coverWidth(baseW: number): number {
  if (!isEffectiveHemat()) return baseW
  return baseW >= 500 ? 320 : baseW >= 300 ? 200 : 160
}

/**
 * URL gambar unduhan/offline: `tier=lite` pada mode hemat, proxy biasa pada
 * mode normal. `viewportW` menentukan 640 vs 900 px.
 */
export function pickOfflineImageUrl(raw: string, viewportW?: number): string {
  if (!raw) return ''
  if (isEffectiveHemat()) return imgLiteSrc(raw, 480)
  const vw = viewportW ?? (typeof window !== 'undefined' ? window.innerWidth : 390)
  return imgSrc(raw, vw <= 520 ? 640 : 900)
}

/**
 * `srcset` untuk proxy. `undefined` kalau host tidak bisa di-proxy → pemanggil
 * memakai `src` biasa.
 */
export function imgSrcSet(
  raw: string | null | undefined,
  widths: readonly number[] = READER_WIDTHS,
  buster?: number,
): string | undefined {
  if (!raw || !isProxyable(raw)) return undefined
  return widths.map((w) => `${imgSrc(raw, w, buster)} ${w}w`).join(', ')
}

/**
 * Koneksi lambat terdeteksi? Save-Data menyala, atau effectiveType 2g/slow-2g.
 * `3g` sengaja TIDAK dihitung lambat: mayoritas pembaca di 3G wajar, dan kalau
 * semua dianggap lambat fitur prefetch tak pernah jalan.
 */
export function slowLink(): boolean {
  if (typeof navigator === 'undefined') return false
  const c = (navigator as Navigator & { connection?: NetworkInformationLike }).connection
  if (!c) return false
  if (c.saveData) return true
  return c.effectiveType === 'slow-2g' || c.effectiveType === '2g'
}

/**
 * Pilih lebar gambar utama berdasarkan lebar viewport + kondisi koneksi.
 * Jaringan lambat (Save-Data/2G) dipaksa lebar terkecil (480px) untuk hemat
 * data; selain itu senada dengan kontainer reader (`max-w-3xl` = 768px):
 * viewport ≤ 768px cukup 640px, sedangkan layar lebar memakai 900px.
 */
export function pickWidth(viewportW: number): number {
  if (slowLink()) return READER_WIDTHS[0]
  if (viewportW <= 480) return READER_WIDTHS[0]
  if (viewportW <= 768) return READER_WIDTHS[1]
  return READER_WIDTHS[2]
}

/**
 * Lebar "head start" yang dipakai sebelum React sempat memilih `srcset`:
 * server chapter, `/img` prewarm, dan early-fetch di `<head>` harus meminta
 * kandidat yang SAMA dengan yang akan dipilih browser (ComicImage.tsx:477-480).
 *
 * Beda dengan `pickWidth`: ini memperhitungkan DPR (diclamp 1..2) dan lebar
 * kanvas pilihan user (`pageWidth`). Tanpa itu, HP DPR=3 salah mengira cukup
 * 640w padahal `sizes=100vw` memilih 1280w—preview HD tiba di lebar yang
 * berbeda dari URL yang akhirnya dipakai, jadi cache meleset dan panel muncul
 * dua kali.
 */
export function pickHeadstartWidth(
  viewportW?: number,
  dpr?: number,
  pageWidth?: PageWidth | null,
): number {
  if (slowLink()) return READER_WIDTHS[0]
  const vw = viewportW ?? (typeof window !== 'undefined' ? window.innerWidth : 640) ?? 640
  const ratio = dpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio : 1) ?? 1
  const chosen =
    pageWidth ?? (typeof window !== 'undefined' ? (getReaderSettings() as { pageWidth?: PageWidth }).pageWidth : null)
  const containerMax: number =
    chosen === 'kompak' ? 576 : chosen === 'lebar' ? 1024 : chosen === 'penuh' ? vw : 768
  const cssW = Math.min(vw, containerMax)
  // Sama persis dengan ComicImage.tsx:478-480 (HP ≤520px CSS hanya 480/640).
  const candidates = vw <= 520 ? READER_WIDTHS.filter((w) => w <= 640) : READER_WIDTHS
  const need = Math.ceil(cssW * Math.min(Math.max(ratio, 1), 2))
  return candidates.find((w) => w >= need) ?? candidates[candidates.length - 1]
}

/**
 * URL draft readable (readable draft) untuk tampilan progresif: lewat proxy
 * `/img` dengan `tier=draft` (server merender versi kecil ~10 KB). Dipakai
 * layer 2 sebelum HD (layer 3) tiba. Kontrak URL persis `imgSrc` tapi dengan
 * `tier=draft`.
 */
export function imgDraftSrc(
  raw: string | null | undefined,
  width = 380,
  buster?: number,
): string {
  if (!raw || !isProxyable(raw)) return ''
  const base = `/img/p.webp?u=${encodeURIComponent(raw)}&w=${width}&tier=draft`
  return buster ? `${base}&t=${buster}` : base
}

/**
 * Kandidat srcset untuk HD. Saat mode lag (atau slow link) kembali 480/640
 * supaya HP DPR=3 tidak menarik `1280w` selama lag — draft tipis yang dipakai,
 * bukan piksel penuh.
 */
export function effectiveSrcSetWidths(lagMode: boolean): readonly number[] {
  if (lagMode || slowLink()) return [480, 640]
  return READER_WIDTHS
}

/**
 * Lebar HD efektif. Mode lag / slow link dipaksa 480; selain itu ke `pickWidth`.
 */
export function pickEffectiveWidth(viewportW: number, lagMode: boolean): number {
  if (lagMode || slowLink()) return 480
  return pickWidth(viewportW)
}

/** Mode pembaca tersimpan; `undefined` = belum pernah memilih (default). */
export function readerMode(): string | undefined {
  return getReaderSettings().prefetchMode
}

/**
 * Seberapa jauh (px) di luar layar sebuah gambar boleh mulai dimuat.
 * `hemat` → 2 viewport, `seimbang` → 3 viewport, `siapkan` → 6 viewport
 * (nyaris tanpa jeda saat scroll cepat), Save-Data/2G dipaksa hemat.
 */
export function mountAheadPx(viewportHeight: number): number {
  if (typeof window === 'undefined') return 1200
  const mode = slowLink() ? 'hemat' : readerMode()
  const factor = MOUNT_AHEAD[mode as keyof typeof MOUNT_AHEAD] ?? MOUNT_AHEAD.seimbang
  return Math.round(Math.max(200, viewportHeight * factor))
}

/**
 * Batas prefetch aktif: prefetchMode dari preferensi reader, dipaksa `hemat`
 * ketika pengguna menyala Save-Data (Network Information API). Nol/gagal parse
 * → `seimbang`.
 */
export function prefetchLimit(): number {
  if (slowLink()) return PREFETCH_LIMITS.hemat
  const mode = readerMode()
  return PREFETCH_LIMITS[mode as keyof typeof PREFETCH_LIMITS] ?? PREFETCH_LIMITS.seimbang
}

/**
 * Hangatkan cache gambar perangkat — NO-OP sejak proxy `/img` dipakai lagi.
 *
 * Dengan proxy, gambar same-origin dan service worker-lah yang menyimpannya;
 * menghangatkan manual di sini hanya menggandakan permintaan. Fungsi
 * dipertahankan (mengembalikan 0) supaya kontrak pemanggil (reader & maraton)
 * stabil tanpa import yang rusak. Untuk memanaskan halaman tertentu, pakai
 * `new Image().src = imgSrc(url, w)` — itu masuk ke cache SW yang sama.
 */
export function warmCache(_urls: (string | null | undefined)[]): number {
  return 0
}
