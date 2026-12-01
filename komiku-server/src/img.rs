//! Proxy gambar ber-resize: `GET /img?u=<url absolut>&w=<lebar px>`.
//!
//! Kenapa ada lagi (Q21 dulu membuang proxy ini): byte gambar adalah bottleneck
//! yang user rasakan saat membaca di koneksi jelek. Satu chapter = 5,4 MB
//! (rata-rata 180 KB/halaman, 900 px penuh) — di 400 kbps itu ~108 detik per
//! chapter. CDN sumber TIDAK mendukung resize (`?width=`/`?q=` diabaikan,
//! sudah diuji live: byte identik), jadi satu-satunya cara memotong byte adalah
//! decode → resize → encode ulang di server.
//
// Keuntungan lain karena gambar jadi SAME-ORIGIN:
// - service worker bisa men-cache respons penuh (bukan opaque) → baca ulang
//   dan baca offline jadi instan;
// - retry/backoff ada di server, browser cukup meminta sekali.
//
// Kontrak:
//   /img?u=<url>&w=<px>   -> WebP lossy selebar `w` (rasio asli dipertahankan)
//   /img?u=<url>          -> byte asli CDN (passthrough, tetap di-cache di disk)
// Cache: `data/imgcache/<2 huruf>/<sha1>.webp`, header `immutable` 1 tahun —
// URL CDN per chapter tidak pernah berubah, jadi cache-nya abadi.
//
// Keamanan: host di-allowlist eksplisit (`hosts::host_allowed`) → proxy ini
// BUKAN open fetch. Hanya https, hanya image/*, ukuran upstream dibatasi.

use axum::{
    body::{Body, HttpBody},
    extract::Query,
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use fast_image_resize::{
    images::Image as FirImage, FilterType as FirFilter, PixelType, ResizeAlg, ResizeOptions, Resizer,
};
use image::imageops::FilterType;
use once_cell::sync::OnceCell;
use serde::Deserialize;
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};
use tokio::sync::Mutex;

/// Batas atas lebar yang dilayani (di atas ini gambar dianggap sampul/hero).
const W_MAX: u32 = 1400;
const W_MIN: u32 = 96;
/// Batas ukuran gambar upstream yang mau diproses (byte).
const MAX_UPSTREAM: usize = 24 * 1024 * 1024;
/// Batas total isi cache di disk; di atas ini entri terlama dihapus.
/// 512 MB: satu chapter ≈ 5,4 MB, jadi muat ~95 chapter — jauh di atas
/// kebutuhan baca normal, tapi tak membiarkan disk membengkak tanpa batas.
const CACHE_CAP_BYTES: u64 = 512 * 1024 * 1024;
/// Pemicu evict: bersihkan bila total ≥ cap. Di bawah ini tidak usah.
const CACHE_CAP_TRIGGER_BYTES: u64 = CACHE_CAP_BYTES * 19 / 20;
/// Hot RAM cache: batas keras 32 MB (container 512 MB — jangan lebih).
const HOT_CACHE_CAP_BYTES: u64 = 32 * 1024 * 1024;
/// Item lebih besar dari ini tidak masuk RAM (strip 720x8300 bisa 500 KB+).
const HOT_CACHE_ITEM_MAX_BYTES: usize = 512 * 1024;
/// Lebar maksimum yang dianggap sampul/thumbnail (kartu `/cari` pakai 200/400).
const COVER_W_MAX: u32 = 420;
const TIMEOUT: Duration = Duration::from_secs(25);
const RETRIES: u32 = 3;
const RETRY_BACKOFF_MS: [u64; 2] = [300, 900];
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                  (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DOH_ENDPOINT: &str = "https://cloudflare-dns.com/dns-query";
const DOH_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Deserialize)]
pub struct ImgQuery {
    /// URL gambar absolut (`https://host/path`).
    u: String,
    /// Lebar target dalam px; kosong/0 = tanpa resize.
    w: Option<u32>,
}

fn client() -> &'static reqwest::Client {
    static C: OnceCell<reqwest::Client> = OnceCell::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(UA)
            .connect_timeout(Duration::from_secs(8))
            .timeout(TIMEOUT)
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(32)
            .tcp_keepalive(Duration::from_secs(60))
            .build()
            .unwrap_or_default()
    })
}

/// Direktori cache gambar (dibuat sekali). Default `data/imgcache`, bisa
/// diarahkan lewat `KOMIKU_IMGCACHE_DIR` (dipakai smoke test agar tidak
/// menyentuh state produksi).
fn cache_dir() -> &'static PathBuf {
    static D: OnceCell<PathBuf> = OnceCell::new();
    D.get_or_init(|| {
        let dir = std::env::var("KOMIKU_IMGCACHE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("data/imgcache"));
        let _ = std::fs::create_dir_all(&dir);
        dir
    })
}

/// Batas encode paralel. Decode+resize+encode itu CPU-bound: tanpa batas,
/// satu unduhan offline (3 lebar x 6 halaman) mengirim 18 encode sekaligus ke
/// blocking pool, 4 core berebut, tiap encode jadi 3-20 s, dan RSS membengkak
/// (tiap encode memegang buffer RGBA satu halaman). Semaphore = jumlah core
/// membuat antrean terjadi di layer async (murah) alih-alih di CPU.
/// Gate untuk halaman komik besar (w > 420): decode+resize+encode CPU-bound.
/// Batasan jumlah core membuat antrean terjadi di layer async (murah).
fn encode_gate() -> &'static tokio::sync::Semaphore {
    static S: OnceCell<tokio::sync::Semaphore> = OnceCell::new();
    S.get_or_init(|| {
        let n = std::thread::available_parallelism()
            .map(|v| v.get())
            .unwrap_or(2)
            .clamp(2, 8);
        tokio::sync::Semaphore::new(n)
    })
}

/// Gate terpisah untuk sampul/thumbnail kecil (w <= 420). Tanpa ini, 20
/// sampul `/cari` antre di belakang strip webtoon 720x8300 di `encode_gate()`
/// dan lebih dari separuhnya gagal/lambat (terukur di E2E Chrome asli).
fn cover_gate() -> &'static tokio::sync::Semaphore {
    static S: OnceCell<tokio::sync::Semaphore> = OnceCell::new();
    S.get_or_init(|| {
        let n = std::thread::available_parallelism()
            .map(|v| v.get())
            .unwrap_or(2)
            .saturating_mul(2)
            .clamp(4, 16);
        tokio::sync::Semaphore::new(n)
    })
}

/// Bulkhead per domain CDN: maksimal 4 fetch dingin paralel per host. Host lain
/// memakai semaphore berbeda sehingga tidak saling menunggu. Cache HIT tidak
/// memanggil ini — hanya request yang benar-benar akan ke upstream.
fn host_gate(host: &str) -> Arc<tokio::sync::Semaphore> {
    static GATES: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Semaphore>>>> =
        std::sync::OnceLock::new();
    let gates = GATES.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let key = host.to_ascii_lowercase();
    if let Some(gate) = gates.lock().ok().and_then(|m| m.get(&key).cloned()) {
        return gate;
    }
    let gate = Arc::new(tokio::sync::Semaphore::new(4));
    if let Ok(mut m) = gates.lock() {
        m.entry(key).or_insert_with(|| gate.clone());
    }
    gate
}

fn is_cover_width(w: u32) -> bool {
    w > 0 && w <= COVER_W_MAX
}

fn webp_encode_method(w: u32) -> i32 {
    if is_cover_width(w) { 1 } else { 2 }
}

fn encode_gate_for(w: u32) -> &'static tokio::sync::Semaphore {
    if is_cover_width(w) {
        cover_gate()
    } else {
        encode_gate()
    }
}

/// Single-flight per key: dua permintaan halaman yang sama tidak men-decode
/// dan menulis file yang sama bersamaan.
fn inflight() -> &'static Mutex<HashMap<String, Arc<Mutex<()>>>> {
    static M: OnceCell<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceCell::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sha1_hex(s: &str) -> String {
    use sha1::{Digest, Sha1};
    let mut h = Sha1::new();
    h.update(s.as_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Format output proxy /img. WebP default; AVIF (opsional) untuk sampul/
/// thumbnail kecil via negosiasi Accept. Passthrough = byte asli (tanpa resize).
#[derive(Clone, Copy, PartialEq, Eq)]
enum ImgFormat {
    WebP,
    Avif,
    Passthrough,
}

impl ImgFormat {
    fn ext(self) -> &'static str {
        match self {
            Self::WebP => "webp",
            Self::Avif => "avif",
            Self::Passthrough => "",
        }
    }

    fn mime(self) -> &'static str {
        match self {
            Self::WebP => "image/webp",
            Self::Avif => "image/avif",
            Self::Passthrough => "application/octet-stream",
        }
    }
}

/// Path cache untuk varian format tertentu — ekstensi ikut menentukan format,
/// sehingga WebP dan AVIF tidak saling menimpa di disk.
fn cache_path_fmt(key: &str, fmt: ImgFormat) -> PathBuf {
    let shard = &key[0..2];
    cache_dir().join(shard).join(format!("{key}.{}", fmt.ext()))
}

/// Path byte asli hasil fetch upstream (kunci = URL saja, bukan URL+lebar).
pub(crate) fn raw_cache_path(key: &str) -> PathBuf {
    let shard = &key[0..2];
    cache_dir().join("raw").join(shard).join(format!("{key}.bin"))
}

/// Byte ASLI satu URL yang sudah tersimpan di cache disk.
///
/// Dipakai unduhan PDF: halaman yang sudah pernah dibaca (reader selalu
/// mengisi cache raw) tidak perlu diunduh ulang dari CDN — hemat satu
/// round-trip per halaman, dan tetap benar karena kuncinya URL (byte identik
/// dengan yang diterima /img). None = belum ada di cache.
#[allow(dead_code)]
pub fn cached_raw(url: &str) -> Option<Vec<u8>> {
    let path = raw_cache_path(&sha1_hex(url));
    match std::fs::read(&path) {
        Ok(b) if !b.is_empty() => Some(b),
        _ => None,
    }
}

/// Versi async non-blocking dari `cached_raw` untuk handler runtime.
pub async fn cached_raw_async(url: &str) -> Option<Vec<u8>> {
    let path = raw_cache_path(&sha1_hex(url));
    match tokio::fs::read(&path).await {
        Ok(b) if !b.is_empty() => Some(b),
        _ => None,
    }
}

/// Tulis file lewat temp UNIK (pid + counter) lalu rename. Di Windows `rename`
/// gagal kalau tujuan sedang dibuka proses lain (GET paralel), jadi dicoba beberapa kali.
fn write_atomic(path: &Path, bytes: &[u8]) {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), seq));
    if std::fs::write(&tmp, bytes).is_ok() {
        for _ in 0..3 {
            if std::fs::rename(&tmp, path).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Tipe isi dari magic bytes (byte asli dari CDN bisa webp/jpeg/png/gif).
fn sniff_type(b: &[u8]) -> &'static str {
    if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        "image/webp"
    } else if b.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if b.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if b.starts_with(b"GIF8") {
        "image/gif"
    } else {
        "application/octet-stream"
    }
}

fn err(status: StatusCode, msg: &str) -> Response {
    (status, Json(serde_json::json!({ "error": msg }))).into_response()
}

fn immutable(bytes: impl Into<Body>, etag: &str, cache: &str, mime: &'static str) -> Response {
    let body = bytes.into();
    let len = body.size_hint().exact().unwrap_or_else(|| body.size_hint().upper().unwrap_or(0)) as usize;
    let mut resp = Response::new(body);
    let h = resp.headers_mut();
    // Eksplisit: tanpa ini respons keluar chunked dan service worker
    // (sw.js contentLength) menghitung tiap gambar 0 byte → batas 300MB mati.
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(len));
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    // Vary: Accept — respons beda per varian (webp/avif) yang dinegosiasikan.
    h.insert("vary", HeaderValue::from_static("Accept"));
    if let Ok(v) = HeaderValue::from_str(etag) {
        h.insert(header::ETAG, v);
    }
    if let Ok(v) = HeaderValue::from_str(cache) {
        h.insert("x-img-cache", v);
    }
    resp
}

/// AVIF dimatikan: klien web tidak pernah meminta lebar 160–320
/// (READER_WIDTHS=[480,640,900], LQIP kosong), dan encode AVIF mahal
/// (1.8–5.3 s/gambar, 24.8 s untuk 8 paralel). Selalu WebP. Jalan encode
/// AVIF (`resize_encode_avif`) dibiarkan utuh tapi tidak pernah dipicu.
/// Cocokkan header `If-None-Match` terhadap etag. Daftar dipisah koma,
/// boleh ber-prefix `W/` (perbandingan lemah), dan `*` cocok dengan apa pun.
fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    fn normalize(s: &str) -> &str {
        s.trim().strip_prefix("W/").unwrap_or(s.trim()).trim_matches('"')
    }
    let e = normalize(etag);
    if_none_match
        .split(',')
        .any(|part| part.trim() == "*" || normalize(part) == e)
}

fn negotiated_format(_accepts_avif: bool, _raw_w: u32) -> ImgFormat {
    ImgFormat::WebP
}

/// Dimensi asli (width×height) per URL upstream, direkam saat encode sukses.
/// Keyed by upstream URL; dipakai `unified::fetch_chapter_payload` untuk mengisi
/// `image_sizes` (BE-3) tanpa network — menggantikan probe range-GET yang
/// sia-sia (59% null untuk WebP lossy).
static ORIG_DIMS: OnceCell<std::sync::Mutex<HashMap<String, (u32, u32)>>> = OnceCell::new();

/// Hot in-memory LRU byte cache di depan disk cache. HIT = tanpa syscall dan
/// tanpa alokasi ulang: `Bytes` di-clone zero-copy langsung ke `Body`.
struct HotEntry {
    bytes: Bytes,
    mime: &'static str,
    etag: String,
}

struct HotCache {
    entries: HashMap<String, HotEntry>,
    order: VecDeque<String>,
    total: u64,
}

static HOT_CACHE: OnceCell<StdMutex<HotCache>> = OnceCell::new();

fn hot_cache() -> &'static StdMutex<HotCache> {
    HOT_CACHE.get_or_init(|| {
        StdMutex::new(HotCache {
            entries: HashMap::new(),
            order: VecDeque::new(),
            total: 0,
        })
    })
}

fn hot_cache_get(key: &str) -> Option<HotEntry> {
    let mut c = hot_cache().lock().ok()?;
    let entry = c.entries.remove(key)?;
    // Pindahkan ke belakang (paling baru) — depan = paling lama.
    c.order.retain(|k| k != key);
    c.order.push_back(key.to_string());
    c.entries.insert(key.to_string(), entry);
    let hit = c.entries.get(key)?;
    Some(HotEntry {
        bytes: hit.bytes.clone(),
        mime: hit.mime,
        etag: hit.etag.clone(),
    })
}

fn hot_cache_put(key: &str, bytes: Bytes, mime: &'static str, etag: &str) {
    if bytes.len() > HOT_CACHE_ITEM_MAX_BYTES {
        return;
    }
    let size = bytes.len() as u64;
    let Ok(mut c) = hot_cache().lock() else { return };
    if let Some(old) = c.entries.remove(key) {
        c.total = c.total.saturating_sub(old.len() as u64);
    }
    c.order.retain(|k| k != key);
    c.total = c.total.saturating_add(size);
    c.entries.insert(
        key.to_string(),
        HotEntry {
            bytes,
            mime,
            etag: etag.to_string(),
        },
    );
    c.order.push_back(key.to_string());
    while c.total > HOT_CACHE_CAP_BYTES && !c.order.is_empty() {
        let oldest = c.order.pop_front().expect("order tidak kosong");
        if let Some(old) = c.entries.remove(&oldest) {
            c.total = c.total.saturating_sub(old.len() as u64);
        }
    }
}

impl HotEntry {
    fn len(&self) -> usize {
        self.bytes.len()
    }
}

#[cfg(test)]
fn hot_cache_clear() {
    if let Ok(mut c) = hot_cache().lock() {
        c.entries.clear();
        c.order.clear();
        c.total = 0;
    }
}

#[cfg(test)]
fn hot_cache_total_bytes() -> u64 {
    hot_cache().lock().map(|c| c.total).unwrap_or(0)
}

/// Rekam dimensi asli satu URL. `pub(crate)` supaya test `unified.rs`
/// (endpoint img-dims) bisa menanam dimensi tanpa menyentuh disk.
pub(crate) fn record_orig_dims(url: &str, w: u32, h: u32) {
    if let Ok(mut m) = ORIG_DIMS.get_or_init(|| std::sync::Mutex::new(HashMap::new())).lock() {
        m.insert(url.to_string(), (w, h));
    }
}

/// Query dimensi asli untuk URL upstream.
///
/// Urutan: (1) map in-memory yang diisi `resize_encode` saat MISS; (2) kalau
/// kosong — kasus paling umum, semua `/img` HIT atau server baru restart —
/// baca HEADER byte asli yang sudah ada di cache raw disk. Itu tanpa network
/// dan tanpa decode piksel, lalu hasilnya disimpan di (1) supaya 56 halaman
/// chapter tidak membuka 56 file berulang kali. `None` = benar-benar belum
/// ada byte-nya (frontend fallback rasio 0.685).
#[allow(dead_code)]
pub fn known_orig_dims(url: &str) -> Option<(u32, u32)> {
    let map = ORIG_DIMS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(m) = map.lock() {
        if let Some(v) = m.get(url) {
            return Some(*v);
        }
    }
    let dims = dims_from_raw_cache(url)?;
    if let Ok(mut m) = map.lock() {
        m.insert(url.to_string(), dims);
    }
    Some(dims)
}

/// Query batch dimensi asli untuk daftar URL chapter: cek map in-memory dulu,
/// lalu baca header disk untuk yang miss di dalam satu `spawn_blocking`.
pub async fn known_orig_dims_batch(urls: &[String]) -> Vec<Option<[u32; 2]>> {
    let mut out = vec![None; urls.len()];
    let mut misses: Vec<(usize, String)> = Vec::new();
    let map = ORIG_DIMS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(m) = map.lock() {
        for (i, u) in urls.iter().enumerate() {
            if let Some(&(w, h)) = m.get(u.as_str()) {
                out[i] = Some([w, h]);
            } else {
                misses.push((i, u.clone()));
            }
        }
    } else {
        for (i, u) in urls.iter().enumerate() {
            misses.push((i, u.clone()));
        }
    }
    if misses.is_empty() {
        return out;
    }
    let resolved = tokio::task::spawn_blocking(move || {
        misses
            .into_iter()
            .filter_map(|(i, u)| dims_from_raw_cache(&u).map(|d| (i, u, d)))
            .collect::<Vec<_>>()
    })
    .await
    .unwrap_or_default();
    if !resolved.is_empty() {
        if let Ok(mut m) = map.lock() {
            for (i, u, (w, h)) in resolved {
                out[i] = Some([w, h]);
                m.insert(u, (w, h));
            }
        }
    }
    out
}

/// Dimensi dari byte ASLI di `data/imgcache/raw/<sha1>.bin`.
///
/// `File` dipakai langsung sebagai `Read + Seek`: `with_guessed_format()`
/// hanya membaca magic bytes lalu seek balik, dan `into_dimensions()` cuma
/// membaca header format (SOF/VP8/IHDR) — bukan seluruh 200 KB, bukan
/// decode RGBA. Menutup celah `img_handler` yang return lebih awal di HIT
/// (`src/img.rs:469`) sebelum `resize_encode` sempat merekam dimensi.
fn dims_from_raw_cache(url: &str) -> Option<(u32, u32)> {
    let file = std::fs::File::open(raw_cache_path(&sha1_hex(url))).ok()?;
    let reader = image::ImageReader::new(std::io::BufReader::new(file))
        .with_guessed_format()
        .ok()?;
    let (w, h) = reader.into_dimensions().ok()?;
    (w > 0 && h > 0).then_some((w, h))
}

/// Dimensi dari byte dalam memori, baca header SAJA (tanpa decode piksel).
/// Dipakai `resize_encode` untuk memutuskan passthrough WebP sebelum
/// `load_from_memory` yang mahal.
fn header_dims(src: &[u8]) -> Option<(u32, u32)> {
    let reader = image::ImageReader::new(std::io::Cursor::new(src))
        .with_guessed_format()
        .ok()?;
    let (w, h) = reader.into_dimensions().ok()?;
    (w > 0 && h > 0).then_some((w, h))
}

/// Decode → resize SIMD (lebar `w`, rasio dipertahankan) → WebP lossy.
/// Kualitas diturunkan untuk gambar kecil: di 480 px q72 sudah tak terbedakan
/// dari aslinya di layar HP, dan selisih byte-nya besar.
fn resize_image_fast(img: &image::DynamicImage, w: u32, h: u32) -> Result<image::RgbImage, String> {
    // fast_image_resize punya kernel SIMD (AVX2/SSE4.1/NEON) untuk U8x3 (RGB8).
    // Normalisasi ke RGB8 dulu — output WebP memang RGB, jadi tidak ada biaya
    // tambahan dan path SIMD selalu terpakai (bukan jatuh ke fallback scalar).
    let rgb = img.to_rgb8();
    let (sw, sh) = (rgb.width(), rgb.height());
    let src = FirImage::from_vec_u8(sw, sh, rgb.into_raw(), PixelType::U8x3)
        .map_err(|e| format!("fir src: {e:?}"))?;
    let mut dst = FirImage::new(w, h, PixelType::U8x3);
    let opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FirFilter::Lanczos3));
    Resizer::new()
        .resize(&src, &mut dst, &opts)
        .map_err(|e| format!("fir resize: {e:?}"))?;
    image::RgbImage::from_raw(w, h, dst.into_vec())
        .ok_or_else(|| "buffer rgb tidak valid".to_string())
}

fn resize_encode(src: &[u8], target_w: u32, url: &str) -> Result<Vec<u8>, String> {
    // Cek passthrough SEBELUM decode penuh: untuk WebP yang sudah lebar pas
    // (w>=sw), baca dimensi dari header (murah) saja. Decode `load_from_memory`
    // penuh adalah CPU sia-sia di path hangat paling umum.
    let (sw, sh) = header_dims(src).ok_or("dimensi tak valid")?;
    let w = target_w.min(sw); // jangan pernah memperbesar (byte naik, tak berguna)
    if w == sw && sniff_type(src) == "image/webp" {
        // R3-#1: sumber SUDAH WebP lossy & tidak perlu resize → kirim byte asli
        // apa adanya. Dimensi tetap direkam supaya `image_sizes` terisi.
        record_orig_dims(url, sw, sh);
        return Ok(src.to_vec());
    }
    let img = image::load_from_memory(src).map_err(|e| format!("decode: {e}"))?;
    let h = ((sh as u64 * w as u64) / sw as u64).max(1) as u32;
    let rgb = if w == sw {
        img.to_rgb8()
    } else if w <= 160 {
        // LQIP reader (96 px) — hasilnya di-blur, jadi box-filter (`thumbnail`)
        // sudah cukup: 8x lebih cepat dari Triangle (terukur 41 vs 325 ms untuk
        // banner 720x8300) tanpa beda kasat mata di 96 px.
        img.thumbnail(w, h).to_rgb8()
    } else {
        // SIMD Lanczos3 dari fast_image_resize (AVX2/SSE4.1/NEON): ~8-15x
        // lebih cepat dari `image::resize_exact` scalar. Fallback ke `image`
        // bila pixel type tidak didukung (dimensi ganjil/kecil).
        match resize_image_fast(&img, w, h) {
            Ok(rgb) => rgb,
            Err(_) => img.resize_exact(w, h, FilterType::Lanczos3).to_rgb8(),
        }
    };
    let q = if w <= 520 {
        72.0
    } else if w <= 720 {
        75.0
    } else {
        78.0
    };
    let enc = webp::Encoder::from_rgb(rgb.as_raw(), rgb.width(), rgb.height());
    // thread_level=1: libwebp pakai multi-core (terukur encode 647→454 ms di
    // 4 core). Sama byte (172146), sekadar lebih cepat.
    let mut cfg = webp::WebPConfig::new().map_err(|_| "config".to_string())?;
    cfg.quality = q;
    cfg.thread_level = 1;
    // method=2 (bukan default 4): libwebp quality/speed tradeoff. Terukur di
    // gambar chapter nyata (720x8300): 480px encode 1093→210ms (~5x lebih
    // cepat) dengan hanya +3% byte (172→177KB); 900px netral. Di 4 core inilah
    // bottleneck cold encode /img — method=2 menghapus mayoritas waktu tunggu
    // halaman pertama tanpa menurunkan kualitas (q tetap 72/75/78).
    // method=1 untuk sampul kecil (w<=420): jauh lebih cepat encode-nya dengan
    // ukuran hampir identik di thumbnail; method=2 untuk halaman baca menjaga
    // kualitas teks manga.
    cfg.method = webp_encode_method(w);
    let out = enc.encode_advanced(&cfg).map_err(|e| format!("encode: {e:?}"))?.to_vec();
    record_orig_dims(url, sw, sh);
    Ok(out)
}

/// Decode → resize (decode/lebar/filter sama seperti `resize_encode`) → AVIF
/// lossy via `ravif` (rav1e). Kualitas 72 (rentang valid 1..=100); dipakai
/// hanya untuk sampul/thumbnail kecil (w<=320) saat klien meminta image/avif.
fn resize_encode_avif(src: &[u8], target_w: u32) -> Result<Vec<u8>, String> {
    let img = image::load_from_memory(src).map_err(|e| format!("decode: {e}"))?;
    let (sw, sh) = (img.width(), img.height());
    if sw == 0 || sh == 0 {
        return Err("dimensi tak valid".into());
    }
    let w = target_w.min(sw); // jangan pernah memperbesar
    let h = ((sh as u64 * w as u64) / sw as u64).max(1) as u32;
    // Filter sama dengan resize_encode: Lanczos3 untuk line-art, Triangle untuk
    // gambar besar agar CPU tidak meledak.
    let filter = if (sw as u64 * sh as u64) > 12_000_000 {
        FilterType::Triangle
    } else {
        FilterType::Lanczos3
    };
    let small = if w == sw {
        img
    } else {
        img.resize_exact(w, h, filter)
    };
    let rgb = small.to_rgb8();
    // Kualitas AVIF: thumbnail kecil, 72 sudah tak terbedakan.
    let q = 72.0;
    // ravif butuh &[RGB8]; bangun dari byte RGB mentah.
    let pixels: Vec<ravif::RGB8> = rgb
        .as_raw()
        .as_chunks::<3>()
        .0
        .iter()
        .map(|c| ravif::RGB8::new(c[0], c[1], c[2]))
        .collect();
    let img = ravif::Img::new(&pixels[..], rgb.width() as usize, rgb.height() as usize);
    let enc = ravif::Encoder::new().with_quality(q);
    let res = enc.encode_rgb(img).map_err(|e| format!("encode avif: {e}"))?;
    Ok(res.avif_file)
}

fn https_host_of(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("https://")?;
    let host = rest.split(['/', '?', '#']).next()?;
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

fn is_komikindo_host(url: &str) -> bool {
    https_host_of(url)
        .is_some_and(|h| h.eq_ignore_ascii_case("komikindo.ch") || h.eq_ignore_ascii_case("www.komikindo.ch"))
}

/// Hilangkan sufiks ukuran WordPress (`-220x319.jpg`) pada sampul Komikindo
/// agar Hero Banner dan kartu memakai gambar resolusi penuh jika tersedia.
fn wp_fullres_url(url: &str) -> Option<String> {
    if !is_komikindo_host(url) || !url.contains("/wp-content/uploads/") {
        return None;
    }
    let (path, query) = match url.find('?') {
        Some(i) => (&url[..i], &url[i..]),
        None => (url, ""),
    };
    let lower = path.to_ascii_lowercase();
    let ext_len = [".jpeg", ".webp", ".jpg", ".png"]
        .into_iter()
        .find(|ext| lower.ends_with(ext))?
        .len();
    let split_ext = path.len() - ext_len;
    let stem = &path[..split_ext];
    let ext = &path[split_ext..];
    let dash = stem.rfind('-')?;
    if dash == 0 || stem.as_bytes()[dash - 1] == b'/' {
        return None;
    }
    let dim = &stem[dash + 1..];
    let (w_str, h_str) = dim.split_once('x')?;
    if !(2..=4).contains(&w_str.len())
        || !(2..=4).contains(&h_str.len())
        || !w_str.bytes().all(|b| b.is_ascii_digit())
        || !h_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let w: u32 = w_str.parse().ok()?;
    let h: u32 = h_str.parse().ok()?;
    if !(100..=4000).contains(&w) || !(100..=4000).contains(&h) {
        return None;
    }
    Some(format!("{}{}{}", &stem[..dash], ext, query))
}

/// Mirror Jetpack/WordPress Photon untuk fallback saat origin Cloudflare
/// menolak IP server.
fn wp_photon_url(url: &str) -> Option<String> {
    if !is_komikindo_host(url) {
        return None;
    }
    let rest = url.strip_prefix("https://")?;
    Some(format!("https://i0.wp.com/{rest}"))
}

fn is_public_doh_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            let o = v4.octets();
            !v4.is_unspecified()
                && !v4.is_loopback()
                && !v4.is_private()
                && !v4.is_link_local()
                && !v4.is_multicast()
                && !v4.is_broadcast()
                && !(o[0] == 100 && (0x40..=0x7f).contains(&o[1]))
                && !(o[0] >= 240)
        }
        std::net::IpAddr::V6(v6) => {
            let s = v6.segments();
            !v6.is_unspecified()
                && !v6.is_loopback()
                && !v6.is_multicast()
                && !(s[0] & 0xfe00 == 0xfc00)
                && !(s[0] & 0xffc0 == 0xfe80)
                && !(s[0] == 0
                    && s[1] == 0
                    && s[2] == 0
                    && s[3] == 0
                    && s[4] == 0
                    && s[5] == 0xffff
                    && !is_public_doh_ip(std::net::IpAddr::V4(std::net::Ipv4Addr::from([
                        (s[6] >> 8) as u8,
                        s[6] as u8,
                        (s[7] >> 8) as u8,
                        s[7] as u8,
                    ]))))
        }
    }
}

async fn komikindo_pinned_client() -> Result<&'static reqwest::Client, String> {
    static PINNED: tokio::sync::OnceCell<reqwest::Client> = tokio::sync::OnceCell::const_new();
    PINNED
        .get_or_try_init(|| async {
            let url = format!("{DOH_ENDPOINT}?name=komikindo.ch&type=A");
            let resp = client()
                .get(&url)
                .header("accept", "application/dns-json")
                .timeout(DOH_TIMEOUT)
                .send()
                .await
                .map_err(|e| format!("DoH komikindo gagal: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("DoH komikindo HTTP {}", resp.status()));
            }
            let v: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("DoH komikindo bukan JSON: {e}"))?;
            let mut addrs = Vec::new();
            if let Some(ans) = v["Answer"].as_array() {
                for a in ans {
                    if a["type"].as_u64() == Some(1) {
                        if let Some(d) = a["data"].as_str() {
                            if let Ok(ip) = d.parse::<std::net::IpAddr>() {
                                if is_public_doh_ip(ip) {
                                    addrs.push(std::net::SocketAddr::new(ip, 0));
                                }
                            }
                        }
                    }
                }
            }
            if addrs.is_empty() {
                return Err("DoH komikindo tidak mengembalikan IP publik".to_string());
            }
            reqwest::Client::builder()
                .user_agent(UA)
                .no_proxy()
                .connect_timeout(Duration::from_secs(6))
                .timeout(TIMEOUT)
                .resolve_to_addrs("komikindo.ch:443", &addrs)
                .resolve_to_addrs("www.komikindo.ch:443", &addrs)
                .build()
                .map_err(|e| format!("client DoH komikindo gagal: {e}"))
        })
        .await
}

/// Host gambar MGKomik (cover di `id.mgkomik.cc`, halaman chapter di
/// `static*.mgis.my.id`) menolak request tanpa `Referer: https://web1.mgkomik.cc/`
/// dengan HTTP 403. Pencocokan EKSAK selaras dengan `hosts::ALLOWED_HOSTS`.
fn mgkomik_referer(url: &str) -> Option<&'static str> {
    let rest = url.strip_prefix("https://")?;
    let host = rest.split(['/', '?', '#']).next()?;
    if host.eq_ignore_ascii_case("id.mgkomik.cc")
        || host.eq_ignore_ascii_case("web1.mgkomik.cc")
        || host.eq_ignore_ascii_case("static2.mgis.my.id")
        || host.eq_ignore_ascii_case("static1.mgis.my.id")
        || host.eq_ignore_ascii_case("static.mgis.my.id")
    {
        Some("https://web1.mgkomik.cc/")
    } else {
        None
    }
}

/// Bangun & cache client reqwest dengan IP hasil Cloudflare DoH untuk satu host.
async fn doh_pinned_client_for(host: &str) -> Result<reqwest::Client, String> {
    static CACHE: std::sync::OnceLock<
        tokio::sync::RwLock<std::collections::HashMap<String, reqwest::Client>>,
    > = std::sync::OnceLock::new();
    let map = CACHE.get_or_init(|| tokio::sync::RwLock::new(std::collections::HashMap::new()));
    if let Some(c) = map.read().await.get(host) {
        return Ok(c.clone());
    }
    let url = format!("{DOH_ENDPOINT}?name={host}&type=A");
    let resp = client()
        .get(&url)
        .header("accept", "application/dns-json")
        .timeout(DOH_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("DoH {host} gagal: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("DoH {host} HTTP {}", resp.status()));
    }
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("DoH {host} bukan JSON: {e}"))?;
    let mut addrs: Vec<std::net::SocketAddr> = Vec::new();
    if let Some(ans) = v["Answer"].as_array() {
        for a in ans {
            if a["type"].as_u64() == Some(1) {
                if let Some(d) = a["data"].as_str() {
                    if let Ok(ip) = d.parse::<std::net::IpAddr>() {
                        if is_public_doh_ip(ip) {
                            addrs.push(std::net::SocketAddr::new(ip, 0));
                        }
                    }
                }
            }
        }
    }
    if addrs.is_empty() {
        return Err(format!("DoH {host} tidak mengembalikan IP publik"));
    }
    let built = reqwest::Client::builder()
        .user_agent(UA)
        .no_proxy()
        .connect_timeout(Duration::from_secs(6))
        .timeout(TIMEOUT)
        .resolve_to_addrs(host, &addrs)
        .build()
        .map_err(|e| format!("client DoH {host} gagal: {e}"))?;
    map.write().await.insert(host.to_string(), built.clone());
    Ok(built)
}

/// Klasifikasi status upstream: 404/410 permanen (fail-fast), error server/
/// rate-limit/403 transien (retry). 400 juga permanen — request kita cacat.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum RetryDecision {
    Retry,
    FailFast,
}

fn retry_decision(status: StatusCode) -> RetryDecision {
    if matches!(status, StatusCode::NOT_FOUND | StatusCode::GONE | StatusCode::BAD_REQUEST) {
        return RetryDecision::FailFast;
    }
    if status.is_server_error()
        || matches!(status, StatusCode::TOO_MANY_REQUESTS | StatusCode::REQUEST_TIMEOUT | StatusCode::FORBIDDEN)
    {
        return RetryDecision::Retry;
    }
    RetryDecision::FailFast
}

/// Referer yang dipakai attempt ini. MGKomik punya referer khusus sejak awal.
/// Host lain yang mendapat 403 mencoba `https://<host>/` tepat satu kali.
fn referer_for_attempt(url: &str, attempt: u32, status: StatusCode) -> Option<String> {
    if let Some(r) = mgkomik_referer(url) {
        return Some(r.to_string());
    }
    if status == StatusCode::FORBIDDEN && attempt == 0 {
        return https_host_of(url).map(|host| format!("https://{host}/"));
    }
    None
}

fn backoff_for(attempt: u32) -> Duration {
    let ms = RETRY_BACKOFF_MS
        .get(attempt.saturating_sub(1) as usize)
        .copied()
        .unwrap_or(900);
    let jitter = (fastrand_u32() % (ms / 3) as u32) as u64;
    Duration::from_millis(ms + jitter)
}

async fn fetch_with_client(
    c: &reqwest::Client,
    url: &str,
    retries: u32,
) -> Result<(String, Vec<u8>), String> {
    let mut last = String::from("gagal mengambil gambar");
    for attempt in 0..retries.max(1) {
        if attempt > 0 {
            tokio::time::sleep(backoff_for(attempt)).await;
        }
        let mut req = c.get(url);
        if let Some(referer) = mgkomik_referer(url) {
            req = req.header(reqwest::header::REFERER, referer);
        }
        match req.send().await {
            Ok(r) => {
                let status = r.status();
                let ctype = r
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("application/octet-stream")
                    .to_string();
                if !status.is_success() {
                    last = format!("upstream {status}");
                    if retry_decision(status) == RetryDecision::FailFast {
                        return Err(last);
                    }
                    if let Some(referer) = referer_for_attempt(url, attempt + 1, status) {
                        match c.get(url).header(reqwest::header::REFERER, referer).send().await {
                            Ok(r2) => {
                                let status2 = r2.status();
                                if status2.is_success() {
                                    let ctype2 = r2
                                        .headers()
                                        .get(header::CONTENT_TYPE)
                                        .and_then(|v| v.to_str().ok())
                                        .unwrap_or("application/octet-stream")
                                        .to_string();
                                    if !ctype2.starts_with("image/") {
                                        return Err(format!("bukan gambar: {ctype2}"));
                                    }
                                    match r2.bytes().await {
                                        Ok(b) if b.len() <= MAX_UPSTREAM => {
                                            return Ok((ctype2, b.to_vec()));
                                        }
                                        Ok(_) => return Err("gambar terlalu besar".into()),
                                        Err(e) => last = e.to_string(),
                                    }
                                } else {
                                    last = format!("upstream {status2}");
                                    if retry_decision(status2) == RetryDecision::FailFast {
                                        return Err(last);
                                    }
                                }
                            }
                            Err(e) => last = e.to_string(),
                        }
                    }
                    continue;
                }
                if !ctype.starts_with("image/") {
                    return Err(format!("bukan gambar: {ctype}"));
                }
                match r.content_length() {
                    Some(n) if n as usize > MAX_UPSTREAM => {
                        return Err(format!("gambar terlalu besar: {n} B"))
                    }
                    _ => {}
                }
                match r.bytes().await {
                    Ok(b) => {
                        if b.len() > MAX_UPSTREAM {
                            return Err("gambar terlalu besar".into());
                        }
                        return Ok((ctype, b.to_vec()));
                    }
                    Err(e) => last = e.to_string(),
                }
            }
            Err(e) => last = e.to_string(),
        }
    }
    Err(last)
}

async fn fetch_komikindo_candidate(target: &str) -> Result<(String, Vec<u8>), String> {
    if let Ok(pinned) = komikindo_pinned_client().await {
        if let Ok(res) = fetch_with_client(pinned, target, 1).await {
            return Ok(res);
        }
    }
    match fetch_with_client(client(), target, 1).await {
        Ok(res) => Ok(res),
        Err(last) => {
            if let Some(photon) = wp_photon_url(target) {
                if let Ok(res) = fetch_with_client(client(), &photon, 1).await {
                    return Ok(res);
                }
            }
            Err(last)
        }
    }
}

async fn fetch_upstream(url: &str) -> Result<(String, Vec<u8>), String> {
    let gate = https_host_of(url)
        .map(host_gate)
        .unwrap_or_else(|| Arc::new(tokio::sync::Semaphore::new(1)));
    let _permit = gate.acquire().await.ok();
    let result = fetch_upstream_ungated(url).await;
    // Permit dilepas segera setelah fetch selesai, sebelum resize/encode.
    drop(_permit);
    result
}

async fn fetch_upstream_ungated(url: &str) -> Result<(String, Vec<u8>), String> {
    if is_komikindo_host(url) {
        if let Some(full) = wp_fullres_url(url) {
            if let Ok(res) = fetch_komikindo_candidate(&full).await {
                return Ok(res);
            }
        }
        return fetch_komikindo_candidate(url).await;
    }
    // Fallback DoH umum: host HTTPS valid mana pun. 404/410 tidak usah
    // diteruskan ke DoH (gambar memang tidak ada di origin).
    let direct = fetch_with_client(client(), url, RETRIES).await;
    if matches!(direct, Ok(_)) {
        return direct;
    }
    let doh_err = match direct {
        Err(e) if !e.contains("upstream 404") && !e.contains("upstream 410 Gone") && !e.contains("bukan gambar") => e,
        other => return other,
    };
    if let Some(host) = https_host_of(url) {
        if crate::hosts::host_allowed(url) {
            if let Ok(pinned) = doh_pinned_client_for(&host.to_ascii_lowercase()).await {
                if let Ok(res) = fetch_with_client(&pinned, url, 1).await {
                    return Ok(res);
                }
            }
        }
    }
    Err(doh_err)
}

/// Hapus entri cache terlama sampai total di bawah `cap`. Dipanggil sesekali
/// (bukan tiap request) supaya tidak ada pengembaraan disk tiap gambar.
///
/// Rekursif satu tingkat: cache raw (`raw/<2 hex>/<sha>.bin`) bersarang lebih
/// dalam dari shard biasa (`<2 hex>/<sha>.webp`). Tanpa rekursi, file raw
/// lolos dari penghitungan & evict — 66 MB dari 75 MB baseline ada di sana.
fn evict_if_needed() {
    fn collect(
        dir: &Path,
        entries: &mut Vec<(std::time::SystemTime, u64, PathBuf)>,
        total: &mut u64,
    ) {
        let Ok(children) = std::fs::read_dir(dir) else {
            return;
        };
        for c in children.flatten() {
            let p = c.path();
            let Ok(md) = c.metadata() else {
                continue;
            };
            if md.is_dir() {
                collect(&p, entries, total);
            } else {
                let t = md.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                *total += md.len();
                entries.push((t, md.len(), p));
            }
        }
    }

    let dir = cache_dir();
    let mut entries: Vec<(std::time::SystemTime, u64, PathBuf)> = Vec::new();
    let mut total: u64 = 0;
    collect(dir, &mut entries, &mut total);
    if total < CACHE_CAP_TRIGGER_BYTES {
        return;
    }
    entries.sort_by_key(|e| e.0);
    let mut freed = 0u64;
    for (_, len, path) in entries {
        if total - freed <= CACHE_CAP_BYTES * 9 / 10 {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            freed += len;
        }
    }
    tracing::info!("imgcache: bersihkan {freed} byte (total {total})");
}

/// Handler `/img`. Isi cache di disk; miss → ambil dari CDN, resize, simpan.
pub async fn img_handler(Query(q): Query<ImgQuery>, headers: HeaderMap) -> Response {
    if q.u.len() > 2048 || !crate::hosts::host_allowed(&q.u) {
        return err(StatusCode::FORBIDDEN, "host gambar tidak diizinkan");
    }
    let raw_w = q.w.unwrap_or(0);
    if raw_w != 0 && !(W_MIN..=W_MAX).contains(&raw_w) {
        return err(StatusCode::BAD_REQUEST, "lebar di luar rentang");
    }

    // Negosiasi AVIF (opsional): hanya bila klien menerima `image/avif` DAN
    // lebar thumbnail sungguhan (160–320). WebP tetap default untuk yang lain.
    //
    // LQIP reader memakai lebar MINIMUM (96 px) dan di-blur. AVIF di ukuran itu
    // tidak terlihat bedanya, tapi encode-nya jauh lebih mahal: terukur 32 s vs
    // 4,3 s untuk satu halaman (cold, debug). Setiap halaman memicu satu LQIP,
    // jadi seluruh CPU server habis untuk placeholder dan halaman yang sedang
    // dibaca ikut tertunda. WebP sudah lebih dari cukup untuk blur 96 px.
    let accepts_avif = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(',').any(|t| t.trim_start().starts_with("image/avif")))
        .unwrap_or(false);
    let fmt = negotiated_format(accepts_avif, raw_w);

    // kunci cache unik per format (WebP vs AVIF berbeda, tidak saling timpa).
    let key = sha1_hex(&format!("{}|{}|{}", q.u, raw_w, fmt.ext()));
    let path = cache_path_fmt(&key, fmt);
    let etag = format!("\"{key}\"");

    // 304: cek If-None-Match di memori lebih dulu, baru cek disk bila cocok —
    // request normal tanpa If-None-Match tidak membayar syscall exists() ekstra.
    if let Some(inm) = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
        if etag_matches(inm, &etag) {
            if let Some(hit) = hot_cache_get(&key) {
                let mut resp = (StatusCode::NOT_MODIFIED, Body::empty()).into_response();
                let h = resp.headers_mut();
                h.insert(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("public, max-age=31536000, immutable"),
                );
                h.insert("vary", HeaderValue::from_static("Accept"));
                h.insert("x-img-cache", HeaderValue::from_static("hit"));
                h.insert("x-img-cache-ram", HeaderValue::from_static("1"));
                h.insert(header::ETAG, HeaderValue::from_str(&hit.etag).unwrap());
                return resp;
            }
            if tokio::fs::try_exists(&path).await.unwrap_or(false) {
                let mut resp = (StatusCode::NOT_MODIFIED, Body::empty()).into_response();
                let h = resp.headers_mut();
                h.insert(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("public, max-age=31536000, immutable"),
                );
                h.insert("vary", HeaderValue::from_static("Accept"));
                h.insert("x-img-cache", HeaderValue::from_static("hit"));
                h.insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
                return resp;
            }
        }
    }

    // Hot RAM cache: HIT = balas tanpa syscall disk & tanpa alokasi ulang.
    if let Some(hit) = hot_cache_get(&key) {
        let mut resp = immutable(
            hit.bytes,
            &hit.etag,
            "hit",
            hit.mime,
        );
        resp.headers_mut().insert("x-img-cache-ram", HeaderValue::from_static("1"));
        return resp;
    }

    if let Ok(bytes) = tokio::fs::read(&path).await {
        return immutable(bytes, &etag, "hit", fmt.mime());
    }

    // single-flight: kunci per key supaya decode/encode tidak dobel
    let lock = {
        let mut map = inflight().lock().await;
        map.entry(key.clone())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    };
    let guard = lock.lock().await;

    // re-cek setelah dapat lock: mungkin permintaan lain barusan mengisi cache
    if let Some(hit) = hot_cache_get(&key) {
        drop(guard);
        inflight_release(&key).await;
        return immutable(hit.bytes, &hit.etag, "hit", hit.mime);
    }

    if let Ok(bytes) = tokio::fs::read(&path).await {
        hot_cache_put(&key, Bytes::from(bytes.clone()), fmt.mime(), &etag);
        drop(guard);
        inflight_release(&key).await;
        return immutable(bytes, &etag, "hit", fmt.mime());
    }

    // --- byte ASLI di-cache terpisah, dipakai bersama semua lebar ---
    // Kenapa: satu halaman bisa diminta di 480 (HP 1x), 640 (HP retina) dan
    // 900 (desktop). Tanpa cache raw, tiap lebar memicu fetch upstream ulang
    // (2-3 s per halaman di jaringan rumah). Dengan cache raw, upstream sekali.
    let raw_path = raw_cache_path(&sha1_hex(&q.u));
    let t_fetch = std::time::Instant::now();
    let upstream = match tokio::fs::read(&raw_path).await {
        Ok(b) if !b.is_empty() => b,
        _ => match fetch_upstream(&q.u).await {
            Ok((_ct, bytes)) => {
                let raw_path_w = raw_path.clone();
                let bytes_w = bytes.clone();
                tokio::task::spawn_blocking(move || write_atomic(&raw_path_w, &bytes_w));
                bytes
            }
            Err(e) => {
                drop(guard);
                inflight_release(&key).await;
                crate::resilience::stats::IMG_FAIL
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                return err(StatusCode::BAD_GATEWAY, &e);
            }
        },
    };

    // Tanpa `w`: layani byte asli apa adanya (dipakai cover/unduhan bila perlu).
    if raw_w == 0 {
        drop(guard);
        inflight_release(&key).await;
        let mime = sniff_type(&upstream);
        hot_cache_put(&key, Bytes::from(upstream.clone()), mime, &etag);
        return immutable(upstream.clone(), &etag, "miss-passthrough", mime);
    }

    let fetch_ms = t_fetch.elapsed().as_millis() as u64;
    // Decode + encode di blocking pool (CPU-bound, jangan menahan worker async).
    let t_enc = std::time::Instant::now();
    let target = raw_w;
    let fallback = upstream.clone();

    // Slot encode (lihat `encode_gate_for`). Diambil SETELAH fetch: fetch itu IO,
    // tidak boleh memakan slot CPU. Sampul (w<=420) pakai `cover_gate`
    // terpisah sehingga 20 cover `/cari` tidak antre di belakang strip besar.
    let _permit = encode_gate_for(target).acquire().await.ok();

    // Encode sesuai format yang dinegosiasikan; bila encoder gagal, turun ke
    // WebP lalu ke byte asli — jangan pernah 500. Penulisan cache disk
    // dilakukan di dalam spawn_blocking yang sama agar worker async bebas blokir.
    let (encoded, out_fmt): (Vec<u8>, ImgFormat) = if fmt == ImgFormat::Avif {
        let avif_path = cache_path_fmt(&key, ImgFormat::Avif);
        let r = tokio::task::spawn_blocking({
            let src = upstream.clone();
            move || {
                let v = resize_encode_avif(&src, target)?;
                write_atomic(&avif_path, &v);
                Ok::<Vec<u8>, String>(v)
            }
        })
        .await;
        match r {
            Ok(Ok(v)) => (v, ImgFormat::Avif),
            _ => {
                tracing::warn!("img avif gagal — fallback WebP");
                let write_key = sha1_hex(&format!("{}|{}|{}", q.u, raw_w, ImgFormat::WebP.ext()));
                let webp_path = cache_path_fmt(&write_key, ImgFormat::WebP);
                match tokio::task::spawn_blocking({
                    let src = upstream.clone();
                    let u = q.u.clone();
                    move || {
                        let v = resize_encode(&src, target, &u)?;
                        write_atomic(&webp_path, &v);
                        Ok::<Vec<u8>, String>(v)
                    }
                })
                .await
                {
                    Ok(Ok(v)) => (v, ImgFormat::WebP),
                    _ => {
                        tracing::warn!("img webp fallback juga gagal — kirim byte asli");
                        (fallback, ImgFormat::Passthrough)
                    }
                }
            }
        }
    } else {
        let webp_path = cache_path_fmt(&key, ImgFormat::WebP);
        let r = tokio::task::spawn_blocking({
            let src = upstream.clone();
            let u = q.u.clone();
            move || {
                let v = resize_encode(&src, target, &u)?;
                write_atomic(&webp_path, &v);
                Ok::<Vec<u8>, String>(v)
            }
        })
        .await;
        match r {
            Ok(Ok(v)) => (v, ImgFormat::WebP),
            _ => {
                tracing::warn!("img resize gagal — kirim byte asli");
                (fallback, ImgFormat::Passthrough)
            }
        }
    };

    tracing::info!(
        "img miss w={raw_w} fetch={fetch_ms}ms encode={}ms upstream={}B out={}B fmt={}",
        t_enc.elapsed().as_millis(),
        upstream.len(),
        encoded.len(),
        out_fmt.ext()
    );

    drop(guard);
    inflight_release(&key).await;

    // sesekali bersihkan cache (murah: 1/512 penulisan)
    if fastrand_u32().is_multiple_of(512) {
        std::thread::spawn(evict_if_needed);
    }

    let mime = if out_fmt == ImgFormat::Passthrough {
        sniff_type(&encoded)
    } else {
        out_fmt.mime()
    };
    hot_cache_put(&key, Bytes::from(encoded.clone()), mime, &etag);
    immutable(encoded, &etag, "miss", mime)
}

async fn inflight_release(key: &str) {
    let mut map = inflight().lock().await;
    if let Some(entry) = map.get(key) {
        // hanya hapus kalau tidak ada yang sedang menunggu (strong_count == 1)
        if Arc::strong_count(entry) <= 1 {
            map.remove(key);
        }
    }
}

fn fastrand_u32() -> u32 {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    n ^ (std::process::id().rotate_left(7))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn etag_matches_cocok_persis_dan_lebar() {
        let etag = "\"abc123\"";
        // cocok persis
        assert!(etag_matches("\"abc123\"", etag));
        // daftar dipisah koma — salah satu cocok
        assert!(etag_matches("\"zzz\", \"abc123\"", etag));
        assert!(etag_matches("\"zzz\",\"abc123\"", etag));
        // prefix W/ (lemah) tetap cocok
        assert!(etag_matches("W/\"abc123\"", etag));
        assert!(etag_matches("W/\"zzz\", W/\"abc123\"", etag));
        // bintang cocok dengan apa pun
        assert!(etag_matches("*", etag));
        // tidak cocok
        assert!(!etag_matches("\"lalala\"", etag));
        assert!(!etag_matches("W/\"lalala\"", etag));
    }

    #[test]
    fn kunci_cache_beda_per_lebar() {
        assert_ne!(sha1_hex("https://x/1.webp|480"), sha1_hex("https://x/1.webp|640"));
        assert_eq!(sha1_hex("https://x/1.webp|480").len(), 40);
    }

    #[test]
    fn path_cache_ter_shard() {
        let key = sha1_hex("https://x/1.webp|480");
        let p = cache_path_fmt(&key, ImgFormat::WebP);
        let s = p.to_string_lossy().replace('\\', "/");
        assert!(s.contains("/imgcache/"), "path: {s}");
        assert!(s.ends_with(&format!("{key}.webp")), "path: {s}");
    }

    #[test]
    fn resize_memperkecil_dan_mempertahankan_rasio() {
        // gambar 900x1200 solid: decode->resize 480 harus jadi 480x640 WebP
        let mut buf = Vec::new();
        let img = image::RgbImage::from_pixel(900, 1200, image::Rgb([200, 200, 200]));
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
            .unwrap();
        let out = resize_encode(&buf, 480, "https://x/1.webp").expect("encode");
        let back = image::load_from_memory(&out).expect("decode hasil");
        assert_eq!((back.width(), back.height()), (480, 640));
        assert!(out.len() < buf.len(), "hasil harus lebih kecil dari PNG sumber");
    }

    #[test]
    fn resize_tidak_memperbesar() {
        let mut buf = Vec::new();
        let img = image::RgbImage::from_pixel(300, 400, image::Rgb([10, 10, 10]));
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
            .unwrap();
        let out = resize_encode(&buf, 900, "https://x/2.webp").expect("encode");
        let back = image::load_from_memory(&out).expect("decode hasil");
        assert_eq!((back.width(), back.height()), (300, 400));
    }

    #[test]
    fn resize_lqip_96_memakai_thumbnail_dan_menghasilkan_dimensi_benar() {
        // LQIP 96 px: box-filter (thumbnail) tetap harus menjaga rasio.
        let mut buf = Vec::new();
        let img = image::RgbImage::from_pixel(900, 1200, image::Rgb([200, 200, 200]));
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
            .unwrap();
        let out = resize_encode(&buf, 96, "https://x/3.webp").expect("encode");
        let back = image::load_from_memory(&out).expect("decode hasil");
        assert_eq!((back.width(), back.height()), (96, 128));
        assert!(out.len() < buf.len());
    }

    #[test]
    fn record_query_orig_dims_roundtrip() {
        // BE-3: encode sukses merekam dimensi asli; query mengembalikannya.
        let mut buf = Vec::new();
        let img = image::RgbImage::from_pixel(900, 1200, image::Rgb([200, 200, 200]));
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
            .unwrap();
        let url = "https://x/rt.webp";
        assert_eq!(known_orig_dims(url), None, "belum direkam");
        resize_encode(&buf, 480, url).expect("encode");
        assert_eq!(known_orig_dims(url), Some((900, 1200)));
    }

    #[test]
    fn resize_avif_menghasilkan_bytes() {
        let mut buf = Vec::new();
        let img = image::RgbImage::from_pixel(300, 400, image::Rgb([10, 10, 10]));
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
            .unwrap();
        let out = resize_encode_avif(&buf, 200).expect("encode avif");
        assert!(!out.is_empty());
        // AVIF/HEIF wajib memuat box "ftyp" di awal file.
        assert!(
            out.windows(4).any(|w| w == b"ftyp"),
            "output bukan AVIF: len={}",
            out.len()
        );
    }

    #[test]
    fn avif_dimatikan_selalu_webp() {
        // AVIF mati: semua kombinasi (termasuk klien yang minta image/avif di
        // lebar 160–320) harus WebP.
        for w in [0, 96, 160, 320, 321, 200] {
            assert!(
                matches!(negotiated_format(true, w), ImgFormat::WebP),
                "w={w} harus WebP"
            );
            assert!(matches!(negotiated_format(false, w), ImgFormat::WebP));
        }
    }

    #[test]
    fn kunci_cache_beda_per_format() {
        let k_webp = sha1_hex("https://x/1.webp|200|webp");
        let k_avif = sha1_hex("https://x/1.webp|200|avif");
        assert_ne!(k_webp, k_avif, "WebP dan AVIF harus punya kunci cache beda");
        assert!(cache_path_fmt(&k_avif, ImgFormat::Avif)
            .to_string_lossy()
            .ends_with(".avif"));
    }

    #[test]
    fn sampul_memakai_gate_terpisah_dan_webp_method_cepat() {
        assert!(is_cover_width(200));
        assert!(is_cover_width(400));
        assert!(!is_cover_width(421));
        assert_eq!(webp_encode_method(200), 1);
        assert_eq!(webp_encode_method(900), 2);
    }

    #[test]
    fn hot_cache_menyimpan_byte_kecil_dan_mempertahankan_urutan_lru() {
        let key = "hot-cache-lru-test";
        hot_cache_clear();
        hot_cache_put(key, bytes::Bytes::from_static(b"first"), "image/webp", "\"first\"");
        hot_cache_put(key, bytes::Bytes::from_static(b"second"), "image/webp", "\"second\"");
        let hit = hot_cache_get(key).expect("entri harus ada");
        assert_eq!(hit.bytes.as_ref(), b"second");
        assert_eq!(hit.mime, "image/webp");
        assert_eq!(hit.etag, "\"second\"");
        hot_cache_clear();
        assert!(hot_cache_get(key).is_none());
    }

    #[test]
    fn hot_cache_menolak_item_lebih_besar_dari_batas() {
        let key = "hot-cache-too-large-test";
        hot_cache_clear();
        let big = bytes::Bytes::from(vec![7u8; HOT_CACHE_ITEM_MAX_BYTES + 1]);
        hot_cache_put(key, big, "image/webp", "\"big\"");
        assert!(hot_cache_get(key).is_none());
    }

    #[test]
    fn hot_cache_evict_sampai_batas_keras_32mb() {
        hot_cache_clear();
        let item_len = 4 * 1024 * 1024;
        let payload = bytes::Bytes::from(vec![3u8; item_len]);
        for i in 0..10 {
            hot_cache_put(&format!("bulk-{i}"), payload.clone(), "image/webp", "\"bulk\"");
        }
        assert!(hot_cache_total_bytes() <= HOT_CACHE_CAP_BYTES);
        hot_cache_clear();
    }

    /// R3-#1 (RED): sumber SUDAH WebP lossy & tidak perlu resize (w>=sw) →
    /// harus dikirim apa adanya tanpa decode + re-encode WebP→WebP.
    #[test]
    fn webp_lossy_tanpa_resize_tidak_reencode() {
        // gradient non-trivial → re-encode lossy→lossy TIDAK akan byte-identical
        let img = image::RgbImage::from_fn(720, 960, |x, y| {
            image::Rgb([(x % 251) as u8, (y % 233) as u8, ((x + y) % 199) as u8])
        });
        let src = webp::Encoder::from_rgb(img.as_raw(), 720, 960).encode(75.0).to_vec();
        let out = resize_encode(&src, 900, "https://x/r3-pass.webp").expect("encode");
        assert_eq!(out, src, "WebP sudah lossy + tidak resize → passthrough byte asli");
        assert_eq!(known_orig_dims("https://x/r3-pass.webp"), Some((720, 960)));
    }

    /// R2-#1 (RED): proses BARU (ORIG_DIMS kosong) tapi byte asli sudah ada di
    /// cache raw disk. Ini skenario paling umum: buka ulang chapter / restart
    /// server → semua `/img` HIT, jadi `resize_encode` tidak pernah jalan dan
    /// `image_sizes` di respons chapter jadi semua null.
    #[test]
    fn known_orig_dims_dari_raw_cache_saat_hit() {
        let url = "https://x/r2-hit-jpeg-891x1300.webp";
        let mut buf = Vec::new();
        let img = image::RgbImage::from_pixel(891, 1300, image::Rgb([12, 34, 56]));
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Jpeg)
            .unwrap();
        let path = raw_cache_path(&sha1_hex(url));
        write_atomic(&path, &buf);
        // simulasi restart: entri in-memory sengaja dibuang
        ORIG_DIMS
            .get_or_init(|| std::sync::Mutex::new(HashMap::new()))
            .lock()
            .unwrap()
            .remove(url);
        let got = known_orig_dims(url);
        let _ = std::fs::remove_file(&path);
        assert_eq!(
            got,
            Some((891, 1300)),
            "HIT harus tetap tahu dimensi asli dari cache raw"
        );
    }

    /// QA (ulw-qa): JPEG dengan w==sw TIDAK boleh passthrough — harus tetap
    /// di-decode + re-encode ke WebP. Fix header_dims tidak boleh membuat
    /// passthrough false-positive untuk format non-WebP.
    #[test]
    fn jpeg_w_sama_tidak_passthrough() {
        let mut src = Vec::new();
        let img = image::RgbImage::from_fn(720, 960, |x, y| {
            image::Rgb([(x % 251) as u8, (y % 233) as u8, ((x + y) % 199) as u8])
        });
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut src), image::ImageFormat::Jpeg)
            .unwrap();
        let out = resize_encode(&src, 900, "https://x/qa-jpeg.webp").expect("encode");
        // hasil harus WebP (bukan byte JPEG asli), dan harus lebih kecil.
        assert_eq!(sniff_type(&out), "image/webp", "JPEG w==sw harus re-encode ke WebP");
        assert!(out.len() < src.len(), "re-encode harus lebih kecil dari JPEG sumber");
    }

    /// QA (ulw-qa): WebP dengan w<sw harus resize, BUKAN passthrough. Kalau
    /// passthrough salah nyala saat perlu resize, klien dapet gambar lebih besar
    /// dari minta (boros bandwidth).
    #[test]
    fn webp_w_kecil_harus_resize() {
        let img = image::RgbImage::from_fn(720, 960, |x, y| {
            image::Rgb([(x % 251) as u8, (y % 233) as u8, ((x + y) % 199) as u8])
        });
        let src = webp::Encoder::from_rgb(img.as_raw(), img.width(), img.height())
            .encode(75.0)
            .to_vec();
        let out = resize_encode(&src, 360, "https://x/qa-resize.webp").expect("encode");
        assert_ne!(out, src, "w<sw harus resize, bukan passthrough byte asli");
        let back = image::load_from_memory(&out).expect("decode hasil");
        assert_eq!((back.width(), back.height()), (360, 480));
    }

    #[test]
    fn known_orig_dims_dari_raw_cache_vp8_lossy() {
        let url = "https://x/r2-hit-vp8lossy-640x960.webp";
        let rgb = image::RgbImage::from_pixel(640, 960, image::Rgb([90, 80, 70]));
        let buf = webp::Encoder::from_rgb(rgb.as_raw(), rgb.width(), rgb.height())
            .encode(75.0)
            .to_vec();
        assert!(buf.len() > 20 && &buf[12..16] == b"VP8 ", "harus VP8 lossy");
        let path = raw_cache_path(&sha1_hex(url));
        write_atomic(&path, &buf);
        ORIG_DIMS
            .get_or_init(|| std::sync::Mutex::new(HashMap::new()))
            .lock()
            .unwrap()
            .remove(url);
        let got = known_orig_dims(url);
        let _ = std::fs::remove_file(&path);
        assert_eq!(
            got,
            Some((640, 960)),
            "VP8 lossy harus terbaca dari cache raw"
        );
    }

    #[test]
    fn wp_fullres_url_menghapus_sufiks_dimensi_wordpress() {
        assert_eq!(
            wp_fullres_url("https://komikindo.ch/wp-content/uploads/2024/07/Komik-Solo-Leveling-Ragnarok-223x319.jpg").as_deref(),
            Some("https://komikindo.ch/wp-content/uploads/2024/07/Komik-Solo-Leveling-Ragnarok.jpg")
        );
        assert_eq!(
            wp_fullres_url("https://www.komikindo.ch/wp-content/uploads/2026/11/masterimage-series/461784/5932adfc/komik-temporarily-fostering-a-demon-220x319.jpg?v=1").as_deref(),
            Some("https://www.komikindo.ch/wp-content/uploads/2026/11/masterimage-series/461784/5932adfc/komik-temporarily-fostering-a-demon.jpg?v=1")
        );
        assert_eq!(
            wp_fullres_url("https://komikindo.ch/wp-content/uploads/2024/07/Komik-Solo-Leveling-Ragnarok.jpg"),
            None
        );
        assert_eq!(
            wp_fullres_url("https://img.komiku.org/wp-content/uploads/2024/07/a-220x319.jpg"),
            None
        );
    }

    #[test]
    fn wp_photon_url_membentuk_mirror_jetpack() {
        assert_eq!(
            wp_photon_url("https://komikindo.ch/wp-content/uploads/2024/07/a.jpg").as_deref(),
            Some("https://i0.wp.com/komikindo.ch/wp-content/uploads/2024/07/a.jpg")
        );
        assert_eq!(
            wp_photon_url("https://img.komiku.org/a.jpg"),
            None
        );
    }

    #[test]
    fn status_permanen_tidak_diretry() {
        assert_eq!(retry_decision(StatusCode::NOT_FOUND), RetryDecision::FailFast);
        assert_eq!(retry_decision(StatusCode::GONE), RetryDecision::FailFast);
        assert_eq!(retry_decision(StatusCode::TOO_MANY_REQUESTS), RetryDecision::Retry);
        assert_eq!(retry_decision(StatusCode::INTERNAL_SERVER_ERROR), RetryDecision::Retry);
        assert_eq!(retry_decision(StatusCode::BAD_GATEWAY), RetryDecision::Retry);
        assert_eq!(retry_decision(StatusCode::SERVICE_UNAVAILABLE), RetryDecision::Retry);
        assert_eq!(retry_decision(StatusCode::GATEWAY_TIMEOUT), RetryDecision::Retry);
        assert_eq!(retry_decision(StatusCode::from_u16(520).unwrap()), RetryDecision::Retry);
        assert_eq!(retry_decision(StatusCode::from_u16(524).unwrap()), RetryDecision::Retry);
        assert_eq!(retry_decision(StatusCode::FORBIDDEN), RetryDecision::Retry);
        assert_eq!(retry_decision(StatusCode::BAD_REQUEST), RetryDecision::FailFast);
    }

    #[test]
    fn coba_referer_host_saat_403_tanpa_referer() {
        let url = "https://cdn.contoh.test/gambar.webp";
        assert_eq!(
            referer_for_attempt(url, 0, StatusCode::FORBIDDEN).as_deref(),
            Some("https://cdn.contoh.test/")
        );
        // Setelah referer host dipakai, jangan memutar ke referer lain.
        assert_eq!(referer_for_attempt(url, 1, StatusCode::FORBIDDEN), None);
        // UPSTREAM 404 tetap tidak boleh memicu percobaan referer.
        assert_eq!(referer_for_attempt(url, 0, StatusCode::NOT_FOUND), None);
        // MGKomik sudah punya referer khusus sejak attempt pertama.
        assert_eq!(
            referer_for_attempt("https://id.mgkomik.cc/cover.webp", 0, StatusCode::FORBIDDEN).as_deref(),
            Some("https://web1.mgkomik.cc/")
        );
    }

    #[tokio::test]
    async fn http_404_gagal_seketika_tanpa_mengulang_request() {
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_w = hits.clone();
        let server = axum::Router::new().route(
            "/missing.webp",
            axum::routing::get(move || {
                let hits = hits_w.clone();
                async move {
                    hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    (StatusCode::NOT_FOUND, "missing")
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        let url = format!("http://{addr}/missing.webp");
        // fetch_with_client bekerja pada client reqwest biasa; helper klasifikasi
        // yang dipakainya tidak bergantung pada skema URL.
        let started = std::time::Instant::now();
        let result = fetch_with_client(client(), &url, 3).await;
        assert!(result.is_err());
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(started.elapsed() < Duration::from_millis(500), "404 tidak boleh menunggu backoff");
        task.abort();
    }

    #[test]
    fn host_gate_per_host_empat_permit_dan_terpisah() {
        let a = host_gate("cdn-a.contoh.test");
        let b = host_gate("cdn-b.contoh.test");
        assert!(!std::sync::Arc::ptr_eq(&a, &b));
        assert_eq!(a.available_permits(), 4);
        assert!(std::sync::Arc::ptr_eq(&a, &host_gate("CDN-A.CONTOH.TEST")));
    }
}
