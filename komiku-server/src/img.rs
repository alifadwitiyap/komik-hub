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
    collections::{BTreeMap, HashMap},
    future::Future,
    io::{Cursor, Read},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex as StdMutex},
    time::Duration,
};
use tokio::sync::Mutex;

/// Batas atas lebar yang dilayani (di atas ini gambar dianggap sampul/hero).
const W_MAX: u32 = 1400;
const W_MIN: u32 = 96;
/// Batas ukuran gambar upstream yang mau diproses (byte).
const MAX_UPSTREAM: usize = 24 * 1024 * 1024;
const MAX_IMAGE_EDGE: u32 = 32_768;
const MAX_IMAGE_PIXELS: u32 = 16 * 1024 * 1024;
static VALIDATION_GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
/// Batas total isi cache di disk; di atas ini entri terlama dihapus.
/// 512 MB: satu chapter ≈ 5,4 MB, jadi muat ~95 chapter — jauh di atas
/// kebutuhan baca normal, tapi tak membiarkan disk membengkak tanpa batas.
const CACHE_CAP_BYTES: u64 = 512 * 1024 * 1024;
/// Pemicu evict: bersihkan bila total ≥ cap. Di bawah ini tidak usah.
const CACHE_CAP_TRIGGER_BYTES: u64 = CACHE_CAP_BYTES * 19 / 20;
/// Hot RAM cache: batas keras bawaan 64 MB (container 512 MB — jangan
/// lebih), bisa dinaikkan/diturunkan lewat `KOMIKU_HOT_CACHE_MB`.
const HOT_CACHE_DEFAULT_CAP_BYTES: u64 = 64 * 1024 * 1024;
/// Item lebih besar dari ini tidak masuk RAM. 1 MB menampung strip
/// Komikindo 514-832 KB supaya served dari RAM dalam 1-3 ms.
const HOT_CACHE_ITEM_MAX_BYTES: usize = 1024 * 1024;
const HOT_RAW_ITEM_MAX_BYTES: usize = 4 * 1024 * 1024;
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
    /// `draft` = pratinjau ringan (lebar clamp, q28, method 1);
    /// `lite` = WebP ringan untuk koneksi lambat (lebar clamp, q52, method 1).
    tier: Option<String>,
}

/// Tier varian `/img`. Diparsing dari `?tier=`; nilai tak dikenal = `Normal`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ImgTier {
    Normal,
    Draft,
    Lite,
}

impl ImgTier {
    fn parse(raw: Option<&str>) -> Self {
        match raw {
            Some("draft") => Self::Draft,
            Some("lite") => Self::Lite,
            _ => Self::Normal,
        }
    }

    /// Penanda tier untuk kunci cache disk/RAM. `Normal` memakai format lama
    /// tanpa penanda supaya kunci existing tidak berubah.
    fn cache_tag(self) -> &'static str {
        match self {
            Self::Normal => "",
            Self::Draft => "draft",
            Self::Lite => "lite",
        }
    }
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

fn parse_host_gate_permits(raw: Option<&str>) -> usize {
    raw.and_then(|v| v.trim().parse::<usize>().ok())
        .map(|n| n.clamp(2, 16))
        .unwrap_or(8)
}

fn host_gate_permits() -> usize {
    static PERMITS: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *PERMITS.get_or_init(|| {
        let val = std::env::var("KOMIKU_HOST_GATE_PERMITS").ok();
        parse_host_gate_permits(val.as_deref())
    })
}

/// Bulkhead per domain CDN: default 8 fetch dingin paralel per host (dapat
/// diatur via `KOMIKU_HOST_GATE_PERMITS`, clamp `2..=16`). Host lain memakai
/// semaphore berbeda sehingga tidak saling menunggu. Cache HIT tidak memanggil
/// ini — hanya request yang benar-benar akan ke upstream.
fn host_gate(host: &str) -> Arc<tokio::sync::Semaphore> {
    static GATES: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Semaphore>>>> =
        std::sync::OnceLock::new();
    let gates = GATES.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let key = host.to_ascii_lowercase();
    if let Some(gate) = gates.lock().ok().and_then(|m| m.get(&key).cloned()) {
        return gate;
    }
    let gate = Arc::new(tokio::sync::Semaphore::new(host_gate_permits()));
    if let Ok(mut m) = gates.lock() {
        m.entry(key).or_insert_with(|| gate.clone());
    }
    gate
}

fn is_cover_width(w: u32) -> bool {
    w > 0 && w <= COVER_W_MAX
}

fn webp_encode_method(w: u32) -> i32 {
    // w<=640 = lebar reader mobile (READER_WIDTHS 480/640): method=1
    // memangkas waktu encode cold ~30-40% dengan selisih byte kecil.
    // 641+ (900/1280 desktop) tetap method=2 untuk kualitas teks manga.
    if w <= 640 { 1 } else { 2 }
}

fn encode_gate_for(w: u32) -> &'static tokio::sync::Semaphore {
    if is_cover_width(w) {
        cover_gate()
    } else {
        encode_gate()
    }
}

fn draft_width(raw_w: u32) -> u32 {
    if raw_w == 0 { 380 } else { raw_w.clamp(240, 420) }
}

fn lite_width(raw_w: u32) -> u32 {
    if raw_w == 0 { 480 } else { raw_w.clamp(240, 640) }
}

fn resize_gate_for(tier: ImgTier, w: u32) -> &'static tokio::sync::Semaphore {
    match tier {
        ImgTier::Draft => cover_gate(),
        ImgTier::Lite if w <= 480 => cover_gate(),
        ImgTier::Lite | ImgTier::Normal => encode_gate_for(w),
    }
}

/// Kunci cache untuk satu varian. Normal sengaja mempertahankan format lama
/// `url|raw_w|ext`; draft/lite memakai lebar clamp + penanda tier.
fn cache_key_for(url: &str, raw_w: u32, target_w: u32, tier: ImgTier, fmt: ImgFormat) -> String {
    match tier {
        ImgTier::Normal => sha1_hex(&format!("{url}|{raw_w}|{}", fmt.ext())),
        ImgTier::Draft | ImgTier::Lite => sha1_hex(&format!(
            "{}|{}|{}|{}",
            url,
            target_w,
            tier.cache_tag(),
            fmt.ext()
        )),
    }
}

type FlightMap = StdMutex<HashMap<String, FlightEntry>>;

static VARIANT_FLIGHTS: LazyLock<FlightMap> = LazyLock::new(Default::default);
static RAW_FLIGHTS: LazyLock<FlightMap> = LazyLock::new(Default::default);
static MICRO_FLIGHTS: LazyLock<FlightMap> = LazyLock::new(Default::default);

#[derive(Default)]
struct FlightEntry {
    lock: Arc<Mutex<()>>,
    users: usize,
}

struct ImageFlight {
    map: &'static FlightMap,
    key: String,
}

impl ImageFlight {
    fn register(map: &'static FlightMap, key: &str) -> (Self, Arc<Mutex<()>>) {
        let lock = {
            let mut entries = map.lock().expect("image flight map poisoned");
            let entry = entries.entry(key.to_owned()).or_default();
            entry.users += 1;
            Arc::clone(&entry.lock)
        };
        let flight = Self {
            map,
            key: key.to_owned(),
        };
        (flight, lock)
    }

    async fn acquire(map: &'static FlightMap, key: &str) -> ImageFlightGuard {
        let (flight, lock) = Self::register(map, key);
        ImageFlightGuard {
            _guard: lock.lock_owned().await,
            _flight: flight,
        }
    }
}

impl Drop for ImageFlight {
    fn drop(&mut self) {
        let mut entries = self.map.lock().expect("image flight map poisoned");
        if let Some(entry) = entries.get_mut(&self.key) {
            entry.users -= 1;
            if entry.users == 0 {
                entries.remove(&self.key);
            }
        }
    }
}

struct ImageFlightGuard {
    _guard: tokio::sync::OwnedMutexGuard<()>,
    _flight: ImageFlight,
}

impl ImageFlightGuard {
    async fn blocking<T: Send + 'static>(
        self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<(Self, T), String> {
        // Blocking work can outlive its caller, so it must retain the flight.
        tokio::task::spawn_blocking(move || (self, work()))
            .await
            .map_err(|err| format!("image worker: {err}"))
    }
}

/// Decode mikro adalah kerja latar (SSE/JSON); batasi paralelismenya sampai
/// maksimal setengah core supaya tidak menyedot `encode_gate()`/`cover_gate()`
/// yang dipakai panel HD yang sedang dilihat user.
fn micro_encode_gate() -> &'static tokio::sync::Semaphore {
    static S: OnceCell<tokio::sync::Semaphore> = OnceCell::new();
    S.get_or_init(|| {
        let n = std::thread::available_parallelism()
            .map(|v| v.get())
            .unwrap_or(2)
            / 2;
        tokio::sync::Semaphore::new(n.clamp(1, 2))
    })
}

/// Encode micro preview dari byte asli yang sudah di-fetch sekali.
/// Dipakai `headstart_chapter_images` supaya tidak ada decode kedua.
fn encode_micro_preview_from_raw(src: &[u8], url: &str) -> Result<(u32, u32, String), String> {
    let img = image::load_from_memory(src).map_err(|e| format!("decode: {e}"))?;
    let (sw, sh) = (img.width(), img.height());
    if sw == 0 || sh == 0 {
        return Err("dimensi tak valid".to_string());
    }
    record_orig_dims(url, sw, sh);
    let w = 104.min(sw);
    let h = ((sh as u64 * w as u64) / sw as u64).max(1) as u32;
    const MICRO_MAX_PIXELS: u64 = 13_000;
    let (w, h) = {
        let px = w as u64 * h as u64;
        if h > w * 2 && px > MICRO_MAX_PIXELS {
            let s = (MICRO_MAX_PIXELS as f64 / px as f64).sqrt();
            (
                ((w as f64 * s).round() as u32).max(1),
                ((h as f64 * s).round() as u32).max(1),
            )
        } else {
            (w, h)
        }
    };
    let mut rgb = img.thumbnail(w, h).to_rgb8();
    neutralize_if_grayscale_manga(&mut rgb);
    let enc = webp::Encoder::from_rgb(rgb.as_raw(), rgb.width(), rgb.height());
    let mut cfg = webp::WebPConfig::new().map_err(|_| "config".to_string())?;
    cfg.quality = 12.0;
    cfg.method = 2;
    let webp = enc.encode_advanced(&cfg).map_err(|e| format!("encode: {e:?}"))?.to_vec();
    let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &webp);
    Ok((sw, sh, b64))
}

fn encode_micro_and_draft_from_raw(
    src: &[u8],
    url: &str,
) -> Result<(u32, u32, String, String), String> {
    let img = image::load_from_memory(src).map_err(|e| format!("decode: {e}"))?;
    let (sw, sh) = (img.width(), img.height());
    if sw == 0 || sh == 0 {
        return Err("dimensi tak valid".to_string());
    }
    record_orig_dims(url, sw, sh);

    let w = 104.min(sw);
    let h = ((sh as u64 * w as u64) / sw as u64).max(1) as u32;
    const MICRO_MAX_PIXELS: u64 = 13_000;
    let (w, h) = {
        let px = w as u64 * h as u64;
        if h > w * 2 && px > MICRO_MAX_PIXELS {
            let s = (MICRO_MAX_PIXELS as f64 / px as f64).sqrt();
            (
                ((w as f64 * s).round() as u32).max(1),
                ((h as f64 * s).round() as u32).max(1),
            )
        } else {
            (w, h)
        }
    };
    let mut rgb = img.thumbnail(w, h).to_rgb8();
    neutralize_if_grayscale_manga(&mut rgb);
    let mut cfg = webp::WebPConfig::new().map_err(|_| "config".to_string())?;
    cfg.method = 2;

    cfg.quality = 12.0;
    let webp = webp::Encoder::from_rgb(rgb.as_raw(), rgb.width(), rgb.height())
        .encode_advanced(&cfg)
        .map_err(|e| format!("encode: {e:?}"))?
        .to_vec();
    let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &webp);

    // Dua varian ini berasal dari DECODE yang sama. Draft memakai q28/method 1
    // sesuai kontrak `/img?tier=draft` dan lebar clamp 240..420.
    let dw = draft_width(sw);
    let dh = ((sh as u64 * dw as u64) / sw as u64).max(1) as u32;
    let draft_rgb = img.thumbnail(dw, dh).to_rgb8();
    cfg.quality = 28.0;
    cfg.method = 1;
    let draft_webp = webp::Encoder::from_rgb(draft_rgb.as_raw(), draft_rgb.width(), draft_rgb.height())
        .encode_advanced(&cfg)
        .map_err(|e| format!("encode draft: {e:?}"))?
        .to_vec();
    let draft_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &draft_webp);

    Ok((sw, sh, b64, draft_b64))
}

fn sha1_hex(s: &str) -> String {
    use sha1::{Digest, Sha1};
    let mut h = Sha1::new();
    h.update(s.as_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Format output proxy /img. WebP default; AVIF (opsional) untuk sampul/
/// thumbnail kecil via negosiasi Accept.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ImgFormat {
    WebP,
    #[cfg(test)]
    Avif,
}

impl ImgFormat {
    fn ext(self) -> &'static str {
        match self {
            Self::WebP => "webp",
            #[cfg(test)]
            Self::Avif => "avif",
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

fn validate_image(bytes: &[u8]) -> Result<(), String> {
    let format =
        image::guess_format(bytes).map_err(|err| format!("invalid image header: {err}"))?;
    match format {
        // Some decoders recover an incomplete image without its closing marker.
        image::ImageFormat::Jpeg if !bytes.ends_with(b"\xff\xd9") => {
            return Err("truncated JPEG".into());
        }
        image::ImageFormat::Avif => return validate_avif(bytes),
        image::ImageFormat::WebP => {
            let riff_size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
            if u64::from(riff_size) + 8 > bytes.len() as u64 {
                return Err("truncated WebP".into());
            }
        }
        _ => {}
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_EDGE);
    limits.max_image_height = Some(MAX_IMAGE_EDGE);
    limits.max_alloc = Some(128 * 1024 * 1024);
    let mut reader = image::ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits);
    let decoder = reader
        .into_decoder()
        .map_err(|err| format!("invalid image: {err}"))?;
    let (width, height) = image::ImageDecoder::dimensions(&decoder);
    check_image_dimensions(width, height)?;
    if image::ImageDecoder::total_bytes(&decoder) > 128 * 1024 * 1024 {
        return Err("decoded image exceeds 128 MiB".into());
    }
    image::DynamicImage::from_decoder(decoder).map_err(|err| format!("invalid image: {err}"))?;
    Ok(())
}

fn validate_avif(mut bytes: &[u8]) -> Result<(), String> {
    use avif_decode::{Decoder, Image};

    let avif = avif_parse::read_avif(&mut bytes).map_err(|err| format!("invalid AVIF: {err}"))?;
    let mut decoder =
        Decoder::new(1, MAX_IMAGE_PIXELS).map_err(|err| format!("AVIF decoder: {err}"))?;
    let image = decoder
        .decode(
            &avif.primary_item,
            avif.alpha_item.as_deref(),
            avif.premultiplied_alpha,
        )
        .map_err(|err| format!("invalid AVIF: {err}"))?;
    let (width, height) = match image {
        Image::Rgb8(image) => (image.width(), image.height()),
        Image::Rgb16(image) => (image.width(), image.height()),
        Image::Rgba8(image) => (image.width(), image.height()),
        Image::Rgba16(image) => (image.width(), image.height()),
        Image::Gray8(image) => (image.width(), image.height()),
        Image::Gray16(image) => (image.width(), image.height()),
    };
    check_image_dimensions(width as u32, height as u32)
}

fn check_image_dimensions(width: u32, height: u32) -> Result<(), String> {
    if width == 0
        || height == 0
        || width > MAX_IMAGE_EDGE
        || height > MAX_IMAGE_EDGE
        || u64::from(width) * u64::from(height) > u64::from(MAX_IMAGE_PIXELS)
    {
        return Err(format!("invalid image dimensions: {width}x{height}"));
    }
    Ok(())
}

fn read_valid_cache(path: &Path) -> Option<Vec<u8>> {
    let mut file = std::fs::File::open(path)
        .ok()?
        .take(MAX_UPSTREAM as u64 + 1);
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    drop(file);
    if bytes.len() <= MAX_UPSTREAM && validate_image(&bytes).is_ok() {
        return Some(bytes);
    }
    let _ = std::fs::remove_file(path);
    None
}

impl ImageFlightGuard {
    async fn read_cache(self, path: PathBuf) -> Result<(Self, Option<Vec<u8>>), String> {
        let permit = VALIDATION_GATE.acquire().await.ok();
        self.blocking(move || {
            let _permit = permit;
            read_valid_cache(&path)
        })
        .await
    }
}

pub async fn cached_raw_async(url: &str) -> Option<Vec<u8>> {
    let key = raw_cache_key(url);
    if let Some(hit) = hot_cache_get(&format!("raw:{key}")) {
        return Some(hit.bytes.to_vec());
    }
    // Cache-only callers should not wait for an in-progress upstream fetch.
    let (registration, lock) = ImageFlight::register(&RAW_FLIGHTS, &key);
    let flight = ImageFlightGuard {
        _guard: lock.try_lock_owned().ok()?,
        _flight: registration,
    };
    if let Some(hit) = hot_cache_get(&format!("raw:{key}")) {
        return Some(hit.bytes.to_vec());
    }
    let (_flight, bytes) = flight.read_cache(raw_cache_path(&key)).await.ok()?;
    let bytes = bytes?;
    cache_raw_in_ram(&key, &bytes);
    Some(bytes)
}

fn cache_raw_in_ram(key: &str, bytes: &[u8]) {
    if bytes.len() <= HOT_RAW_ITEM_MAX_BYTES {
        cache_variant_in_ram(&format!("raw:{key}"), Bytes::copy_from_slice(bytes));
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
        image::guess_format(b)
            .map(|format| format.to_mime_type())
            .unwrap_or("application/octet-stream")
    }
}

fn err(status: StatusCode, msg: &str) -> Response {
    // ZERO STALE: error /img TIDAK BOLEH dapat header immutable dari nginx.
    let mut resp = (status, Json(serde_json::json!({ "error": msg }))).into_response();
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, no-cache, must-revalidate"),
    );
    resp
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

fn negotiated_format(_accepts_avif: bool, _raw_w: u32, _tier: ImgTier) -> ImgFormat {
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
    /// Kunci LRU diurutkan memakai counter monotonik: O(log n) untuk insert,
    /// lookup, dan evict (bukan scan linear seperti `VecDeque::retain`).
    order: BTreeMap<u64, String>,
    seq: u64,
    total: u64,
}

impl HotCache {
    fn touch(&mut self, key: &str) {
        // Jangan pernah membiarkan dua kunci seqidentik setelah clear/put.
        self.order.retain(|_, k| k != key);
        self.seq = self.seq.wrapping_add(1);
        self.order.insert(self.seq, key.to_string());
    }

    fn remove(&mut self, key: &str) -> Option<HotEntry> {
        let entry = self.entries.remove(key)?;
        self.order.retain(|_, k| k != key);
        self.total = self.total.saturating_sub(entry.len() as u64);
        Some(entry)
    }
}

static HOT_CACHE: OnceCell<StdMutex<HotCache>> = OnceCell::new();

fn hot_cache() -> &'static StdMutex<HotCache> {
    HOT_CACHE.get_or_init(|| {
        StdMutex::new(HotCache {
            entries: HashMap::new(),
            order: BTreeMap::new(),
            seq: 0,
            total: 0,
        })
    })
}

fn hot_cache_get(key: &str) -> Option<HotEntry> {
    let mut c = hot_cache().lock().ok()?;
    let entry = c.entries.get(key)?;
    let hit = HotEntry {
        bytes: entry.bytes.clone(),
        mime: entry.mime,
        etag: entry.etag.clone(),
    };
    c.touch(key);
    Some(hit)
}

/// Batas keras hot RAM cache. Dibaca sekali dari env `KOMIKU_HOT_CACHE_MB`
/// (MB, > 0), default 64 MB.
fn hot_cache_cap_bytes() -> u64 {
    static CAP: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *CAP.get_or_init(|| {
        std::env::var("KOMIKU_HOT_CACHE_MB")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|mb| *mb > 0)
            .map(|mb| mb.saturating_mul(1024 * 1024))
            .unwrap_or(HOT_CACHE_DEFAULT_CAP_BYTES)
    })
}

fn hot_cache_put(key: &str, bytes: Bytes, mime: &'static str, etag: &str) {
    let item_limit = if key.starts_with("raw:") {
        HOT_RAW_ITEM_MAX_BYTES
    } else {
        HOT_CACHE_ITEM_MAX_BYTES
    };
    if bytes.len() > item_limit {
        return;
    }
    let size = bytes.len() as u64;
    let Ok(mut c) = hot_cache().lock() else { return };
    c.remove(key);
    c.total = c.total.saturating_add(size);
    c.entries.insert(
        key.to_string(),
        HotEntry {
            bytes,
            mime,
            etag: etag.to_string(),
        },
    );
    c.touch(key);
    while c.total > hot_cache_cap_bytes() && !c.order.is_empty() {
        let (_, oldest) = c.order.pop_first().expect("order tidak kosong");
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
        c.seq = 0;
        c.total = 0;
    }
}

#[cfg(test)]
fn hot_cache_total_bytes() -> u64 {
    hot_cache().lock().map(|c| c.total).unwrap_or(0)
}

static MICRO_CACHE: OnceCell<StdMutex<MicroCache>> = OnceCell::new();

/// Satu entri melayani dua konsumen pratinjau (`inline_micro_previews` dan
/// SSE draft). `draft` opsional supaya URL lama yang hanya butuh mikro tidak
/// perlu menghasilkan byte ekstra.
#[derive(Clone)]
struct MicroValue {
    w: u32,
    h: u32,
    b64: String,
    draft: Option<String>,
}

struct MicroCache {
    entries: HashMap<String, MicroValue>,
    order: BTreeMap<u64, String>,
    seq: u64,
}

impl MicroCache {
    fn touch(&mut self, key: &str) {
        self.seq = self.seq.wrapping_add(1);
        self.order.insert(self.seq, key.to_string());
    }

    fn get(&mut self, key: &str) -> Option<MicroValue> {
        let value = self.entries.get(key)?.clone();
        self.touch(key);
        Some(value)
    }

    fn put(&mut self, key: &str, value: MicroValue) {
        const MICRO_CACHE_CAP: usize = 2000;
        self.entries.remove(key);
        self.order.retain(|_, k| k != key);
        self.entries.insert(key.to_string(), value);
        self.touch(key);
        while self.entries.len() > MICRO_CACHE_CAP {
            if let Some((_, oldest)) = self.order.pop_first() {
                self.entries.remove(&oldest);
            } else {
                break;
            }
        }
    }
}

#[cfg(test)]
fn micro_cache_clear() {
    if let Ok(mut cache) = micro_cache().lock() {
        cache.entries.clear();
        cache.order.clear();
        cache.seq = 0;
    }
}

fn micro_cache() -> &'static StdMutex<MicroCache> {
    MICRO_CACHE.get_or_init(|| {
        StdMutex::new(MicroCache {
            entries: HashMap::new(),
            order: BTreeMap::new(),
            seq: 0,
        })
    })
}

#[cfg(test)]
pub(crate) fn micro_clear_for_test() {
    micro_cache_clear();
}

#[cfg(test)]
pub(crate) fn write_raw_for_test(url: &str, bytes: &[u8]) {
    write_atomic(&raw_cache_path(&sha1_hex(url)), bytes);
}

pub(crate) fn raw_cache_key(url: &str) -> String {
    sha1_hex(url)
}

fn micro_cache_get(url: &str) -> Option<(u32, u32, String)> {
    let mut cache = micro_cache().lock().ok()?;
    let value = cache.get(url)?;
    Some((value.w, value.h, value.b64))
}

#[allow(dead_code)]
fn micro_cache_put(url: &str, value: (u32, u32, String)) {
    micro_cache_put_with_draft(url, value, None);
}

fn micro_cache_put_with_draft(url: &str, value: (u32, u32, String), draft: Option<String>) {
    let Ok(mut cache) = micro_cache().lock() else { return };
    cache.put(
        url,
        MicroValue {
            w: value.0,
            h: value.1,
            b64: value.2,
            draft,
        },
    );
}

/// Ambil pratinjau mikro + draft dari SATU entri cache. Bila draft belum ada,
/// hasil `draft = None` dan pemanggil boleh menghasilkan byte draft dari
/// URL yang sama tanpa decode kedua (lihat `encode_micro_and_draft_from_raw`).
pub(crate) fn cached_micro_and_draft(url: &str) -> Option<(u32, u32, String, Option<String>)> {
    let mut cache = micro_cache().lock().ok()?;
    let value = cache.get(url)?;
    Some((value.w, value.h, value.b64, value.draft))
}

/// Simpan hasil sekali decode supaya konsumen mikro dan draft memakai entri
/// yang sama (O(1) lookup, bukan dua cache terpisah).
#[allow(dead_code)]
pub(crate) fn store_micro_and_draft(
    url: &str,
    micro: (u32, u32, String),
    draft: String,
) {
    micro_cache_put_with_draft(url, micro, Some(draft));
}

#[allow(dead_code)]
fn draft_preview_b64(url: &str) -> Option<String> {
    cached_micro_and_draft(url).and_then(|h| h.3)
}

async fn get_or_fetch_raw(url: &str) -> Result<Vec<u8>, String> {
    get_or_fetch_raw_with(url, fetch_upstream(url, TIMEOUT)).await
}

pub(crate) async fn get_or_fetch_raw_with(
    url: &str,
    fetch: impl Future<Output = Result<ValidatedImage, String>>,
) -> Result<Vec<u8>, String> {
    let key = raw_cache_key(url);
    if let Some(hit) = hot_cache_get(&format!("raw:{key}")) {
        return Ok(hit.bytes.to_vec());
    }
    let path = raw_cache_path(&key);
    let flight = ImageFlight::acquire(&RAW_FLIGHTS, &key).await;
    if let Some(hit) = hot_cache_get(&format!("raw:{key}")) {
        return Ok(hit.bytes.to_vec());
    }
    let (flight, cached) = flight.read_cache(path.clone()).await?;
    if let Some(bytes) = cached {
        cache_raw_in_ram(&key, &bytes);
        return Ok(bytes);
    }
    let ValidatedImage(bytes) = fetch.await?;
    let (_, bytes) = flight
        .blocking(move || {
            write_atomic(&path, &bytes);
            cache_raw_in_ram(&key, &bytes);
            bytes
        })
        .await?;
    Ok(bytes)
}

#[cfg(test)]
pub async fn get_or_create_micro_preview(url: &str) -> Result<(u32, u32, String), String> {
    get_or_create_preview(url, false)
        .await
        .map(|(w, h, b64, _)| (w, h, b64))
}

/// Entry point draft: pastikan entri cache punya byte draft. Kalau sudah ada,
/// dipakai langsung; kalau belum, satu decode menghasilkan keduanya.
pub(crate) async fn get_or_create_preview_for_draft(
    url: &str,
) -> Result<(u32, u32, String, String), String> {
    get_or_create_preview(url, true).await
}

/// Satu jalur fetch + satu decode untuk pratinjau. Bila `with_draft`, byte
/// draft ikut dihasilkan dari `DynamicImage` yang sama dan disimpan di entri
/// `MICRO_CACHE` yang sama — SSE draft tidak perlu decode kedua.
async fn get_or_create_preview(url: &str, with_draft: bool) -> Result<(u32, u32, String, String), String> {
    if let Some(hit) = cached_micro_and_draft(url) {
        if let Some(draft) = hit.3.clone() {
            return Ok((hit.0, hit.1, hit.2, draft));
        }
        if !with_draft {
            return Ok((hit.0, hit.1, hit.2, String::new()));
        }
    }
    let flight = ImageFlight::acquire(&MICRO_FLIGHTS, &sha1_hex(url)).await;
    if let Some((w, h, b64, draft)) = cached_micro_and_draft(url) {
        if draft.is_some() || !with_draft {
            return Ok((w, h, b64, draft.unwrap_or_default()));
        }
    }
    let src = get_or_fetch_raw(url).await?;
    let permit = micro_encode_gate().acquire().await.ok();
    let url = url.to_owned();
    let (_, result) = flight
        .blocking(move || {
            let _permit = permit;
            let (w, h, b64, draft) = if with_draft {
                let (w, h, b64, draft) = encode_micro_and_draft_from_raw(&src, &url)?;
                (w, h, b64, Some(draft))
            } else {
                let (w, h, b64) = encode_micro_preview_from_raw(&src, &url)?;
                (w, h, b64, None)
            };
            micro_cache_put_with_draft(&url, (w, h, b64.clone()), draft.clone());
            Ok((w, h, b64, draft.unwrap_or_default()))
        })
        .await?;
    result
}

/// Lookup instan (0 ms) untuk pratinjau yang sudah ada di MICRO_CACHE.
pub fn cached_micro_previews(urls: &[String], max_count: usize) -> Vec<Option<String>> {
    let n = max_count.min(urls.len());
    (0..n)
        .map(|i| micro_cache_get(&urls[i]).map(|(_, _, b64)| b64))
        .collect()
}

/// Ambil pratinjau mikro pertama secara konkuren dengan tenggat total.
/// Hanya `max_count` URL pertama yang diproses; yang lewat tenggat → `None`.
#[cfg(test)]
pub async fn inline_micro_previews(
    urls: &[String],
    max_count: usize,
    budget: Duration,
) -> Vec<Option<String>> {
    let mut out = vec![None; urls.len()];
    let n = max_count.min(urls.len());
    if n == 0 {
        return out;
    }
    // Hasil yang sudah selesai disimpan di Arc bersama: kalau `budget` habis,
    // future di-drop, tapi partial hasil tetap bisa dikembalikan ke pemanggil.
    let results = std::sync::Arc::new(std::sync::Mutex::new(vec![None; n]));
    let mut set = tokio::task::JoinSet::new();
    for i in 0..n {
        let url = urls[i].clone();
        let results = results.clone();
        set.spawn(async move {
            if let Ok((_, _, b64)) = get_or_create_micro_preview(&url).await {
                if let Ok(mut guard) = results.lock() {
                    guard[i] = Some(b64);
                }
            }
        });
    }
    let collect = async {
        while set.join_next().await.is_some() {}
    };
    let _ = tokio::time::timeout(budget, collect).await;
    if let Ok(mut guard) = results.lock() {
        for (slot, value) in out.iter_mut().take(n).zip(guard.iter_mut()) {
            *slot = value.take();
        }
    }
    out
}

#[cfg(test)]
pub(crate) fn seed_manga_fixture_for_test(url: &str) {
    let mut rgb = image::RgbImage::from_pixel(800, 1200, image::Rgb([250, 250, 250]));
    // Panel borders + sparse gutters (typical manga page, not high-frequency noise).
    for y in 40..1160 {
        for x in 40..760 {
            let border = !(46..=754).contains(&x) || !(46..=1154).contains(&y)
                || (x > 390 && x < 398 && y < 700)
                || (y > 700 && y < 708);
            if border {
                rgb.put_pixel(x, y, image::Rgb([25, 25, 25]));
            }
        }
    }
    // Two speech-bubble outlines.
    for (cx, cy, r) in [(200u32, 260u32, 70u32), (570, 430, 85)] {
        for y in cy.saturating_sub(r)..(cy + r).min(1200) {
            for x in cx.saturating_sub(r)..(cx + r).min(800) {
                let d = ((x as i64 - cx as i64).pow(2) + (y as i64 - cy as i64).pow(2)) as f64;
                if d <= (r as f64).powi(2) && d >= ((r - 3) as f64).powi(2) {
                    rgb.put_pixel(x, y, image::Rgb([25, 25, 25]));
                }
            }
        }
    }
    // Sparse text strokes.
    for (y, x0, x1) in [(180u32, 120u32, 300u32), (210, 140, 270), (520, 480, 680), (550, 500, 640)] {
        for x in x0..x1 {
            rgb.put_pixel(x, y, image::Rgb([30, 30, 30]));
        }
    }
    let src = webp::Encoder::from_rgb(rgb.as_raw(), 800, 1200)
        .encode(90.0)
        .to_vec();
    write_atomic(&raw_cache_path(&sha1_hex(url)), &src);
}

static MICRO_PREFETCH_GATE: OnceCell<tokio::sync::Semaphore> = OnceCell::new();

/// Host CDN langsung: browser mengambilnya langsung, jadi menghangatkan
/// proxy /img hanya membuang CPU & bandwidth server.
fn is_direct_cdn_host_for_headstart(url: &str) -> bool {
    const DIRECT_HOSTS: &[&str] = &[
        "direct-stor.berkasdrive.com",
        "cdn.shinigami.gg",
        "assets.shngm.id",
        "storage.shngm.id",
        "img.komiku.org",
        "image2.komiku.to",
        "image3.komiku.to",
        "image4.komiku.to",
        "image5.komiku.to",
        "image6.komiku.to",
        "image7.komiku.to",
        "image8.komiku.to",
        "image9.komiku.to",
        "image10.komiku.to",
        "image11.komiku.to",
        "cdn.kiryuu.io",
        "v7.kiryuu.to",
        "cdn.jsdelivr.net",
        "v2.yuucdn.net",
    ];
    let Some(host) = https_host_of(url) else { return false };
    DIRECT_HOSTS
        .iter()
        .any(|h| host.eq_ignore_ascii_case(h))
}

pub(crate) fn is_direct_cdn_url(url: &str) -> bool {
    is_direct_cdn_host_for_headstart(url)
}

/// Lebar reader yang dilayani headstart HD. Klien membulatkan `X-Komik-Width`
/// ke salah satu nilai ini, jadi warm-up mendarat di kunci cache yang sama
/// dengan permintaan `/img?w=` berikutnya.
const READER_WIDTHS: [u32; 4] = [480, 640, 900, 1280];

/// Bulatkan lebar ke lebar reader terdekat; 0/tidak valid → 640.
pub(crate) fn snap_reader_width(w: u32) -> u32 {
    if w == 0 {
        return 640;
    }
    READER_WIDTHS
        .into_iter()
        .min_by_key(|c| c.abs_diff(w))
        .unwrap_or(640)
}

/// Advisory work for one zero-based page from the resolved chapter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ReaderWarmHint {
    pub(crate) start: usize,
    width: u32,
    tier: ImgTier,
}

impl ReaderWarmHint {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        let (start, variant) = value.split_once(',')?;
        let (width, tier) = variant.split_once(',')?;
        let start = start.parse().ok()?;
        let width = width.parse().ok()?;
        let tier = match tier {
            "normal" if READER_WIDTHS.contains(&width) => ImgTier::Normal,
            "lite" if matches!(width, 480 | 640) => ImgTier::Lite,
            _ => return None,
        };
        (start <= 4095).then_some(Self { start, width, tier })
    }
}

/// This experiment spends spare CPU on a resident original. A cold original
/// is left to demand so speculative work never opens an upstream request.
pub(crate) fn warm_reader_resume_image(url: &str, hint: ReaderWarmHint) {
    if url.len() > 2048 {
        return;
    }
    static GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let Ok(slot) = GATE.try_acquire() else {
        return;
    };
    let url = url.to_owned();
    tokio::spawn(async move {
        if !crate::hosts::host_allowed(&url) || is_direct_cdn_url(&url) {
            return;
        }
        let raw_key = format!("raw:{}", raw_cache_key(&url));
        let width = hint.width;
        let tier = hint.tier;
        let format = negotiated_format(false, width, tier);
        let key = cache_key_for(&url, width, width, tier, format);
        if hot_cache_get(&key).is_some() || hot_cache_get(&raw_key).is_none() {
            return;
        }
        // Give the manifest a head start and let demand claim the flight.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = tokio::task::spawn_blocking(move || {
            let _slot = slot;
            let Some(raw) = hot_cache_get(&raw_key).map(|entry| entry.bytes) else {
                return;
            };
            let Some((w, h)) = header_dims(&raw) else {
                return;
            };
            if u64::from(w) * u64::from(h) > 12_000_000 {
                return;
            }
            let gate = resize_gate_for(tier, width);
            // Leave room for demand and never join either queue.
            if gate.available_permits() < 2 {
                return;
            }
            let Ok(_permit) = gate.try_acquire() else {
                return;
            };
            let Ok(validation_permit) = VALIDATION_GATE.try_acquire() else {
                return;
            };
            let (_flight, lock) = ImageFlight::register(&VARIANT_FLIGHTS, &key);
            let Ok(_guard) = lock.try_lock_owned() else {
                return;
            };
            if hot_cache_get(&key).is_some() {
                return;
            }
            let path = cache_path_fmt(&key, format);
            let cached = read_valid_cache(&path);
            drop(validation_permit);
            if let Some(bytes) = cached {
                cache_variant_in_ram(&key, Bytes::from(bytes));
            } else if let Ok(bytes) = resize_encode_with_tier(&raw, width, &url, tier) {
                if bytes == raw.as_ref() || validate_image(&bytes).is_ok() {
                    write_atomic(&path, &bytes);
                    cache_variant_in_ram(&key, Bytes::from(bytes));
                }
            }
        })
        .await;
    });
}

/// Varian default (`640`) — dipertahankan sebagai API lama; pemanggil baru
/// memakai `headstart_chapter_images_for_width` dengan lebar reader klien.
#[allow(dead_code)]
pub fn headstart_chapter_images(urls: &[String]) {
    headstart_chapter_images_for_width(urls, 640);
}

/// Headstart panel 0..9 dengan varian HD `target_w` (bukan selalu 640).
///
/// Panel 0..3 di-encode HD LEBIH DULU, baru micro preview: request
/// `/img?w=<target_w>` pertama user harus HIT RAM, bukan menunggu antrean
/// encode micro di belakangnya. Panel 4..9 tetap micro dulu (belum terlihat),
/// HD menyusul sebagai background warm-up.
pub fn headstart_chapter_images_for_width(urls: &[String], target_w: u32) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
    let target_w = snap_reader_width(target_w);
    // Panel 0..9 = yang dilihat user pertama kali. Host CDN langsung
    // dilewati (browser fetch langsung); host proxied (Komikindo/MGKomik)
    // dihangatkan dengan konkurensi 6 supaya tidak membanjiri upstream.
    let targets: Vec<(usize, String)> = urls
        .iter()
        .enumerate()
        .take(10)
        .filter(|(_, u)| crate::hosts::host_allowed(u) && !is_direct_cdn_host_for_headstart(u))
        .map(|(i, u)| (i, u.clone()))
        .collect();
    if targets.is_empty() {
        return;
    }
    let gate = MICRO_PREFETCH_GATE.get_or_init(|| tokio::sync::Semaphore::new(6));
    for (index, url) in targets {
        // Detached task: caller TIDAK menunggu/abort. Satu task per panel
        // supaya panel 1/2 tidak mengantre di belakang panel 0 yang lambat.
        // Panel 0..2 diprioritaskan (dimulai lebih dulu); 3..9 menyusul.
        handle.spawn(async move {
            if index >= 3 {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            let _permit = gate.acquire().await.ok();
            // Fetch RAW sekali: satu perjalanan jaringan dipakai bersama
            // untuk dimensi, micro preview, dan varian HD `target_w`.
            let raw = match get_or_fetch_raw(&url).await {
                Ok(raw) => raw,
                Err(_) => return,
            };
            if let Some((w, h)) = header_dims(&raw) {
                record_orig_dims(&url, w, h);
            }
            if index < 4 {
                warm_hd_variant(&raw, &url, target_w).await;
            }
            warm_micro_preview(&raw, &url).await;
            if index >= 4 {
                warm_hd_variant(&raw, &url, target_w).await;
            }
        });
    }
}

/// Encode micro preview ke MICRO_CACHE bila belum ada.
async fn warm_micro_preview(raw: &[u8], url: &str) {
    let flight = ImageFlight::acquire(&MICRO_FLIGHTS, &sha1_hex(url)).await;
    if cached_micro_and_draft(url).and_then(|h| h.3).is_some() {
        return;
    }
    let permit = micro_encode_gate().acquire().await.ok();
    let preview_url = url.to_string();
    let preview_raw = raw.to_vec();
    // Satu decode menghasilkan mikro (reader) DAN draft (SSE). Keduanya
    // disimpan di entri MICRO_CACHE yang sama; tidak ada decode kedua saat
    // klien membuka panel draft.
    let _ = flight
        .blocking(move || {
            let _permit = permit;
            if let Ok((w, h, b64, draft)) =
                encode_micro_and_draft_from_raw(&preview_raw, &preview_url)
            {
                store_micro_and_draft(&preview_url, (w, h, b64), draft);
            }
        })
        .await;
}

/// Pre-encode varian HD `target_w` ke hot_cache + disk cache supaya request
/// `/img?u=..&w=<target_w>` dari ComicImage langsung HIT RAM. Kunci HARUS
/// identik dengan `img_handler` (`url|w|webp`).
async fn warm_hd_variant(raw: &[u8], url: &str, target_w: u32) {
    let key = sha1_hex(&format!("{}|{}|{}", url, target_w, ImgFormat::WebP.ext()));
    if hot_cache_get(&key).is_some() {
        return;
    }
    let flight = ImageFlight::acquire(&VARIANT_FLIGHTS, &key).await;
    if hot_cache_get(&key).is_some() {
        return;
    }
    let path = cache_path_fmt(&key, ImgFormat::WebP);
    let Ok((flight, cached)) = flight.read_cache(path.clone()).await else {
        return;
    };
    if let Some(bytes) = cached {
        cache_variant_in_ram(&key, Bytes::from(bytes));
        return;
    }
    let permit = encode_gate().acquire().await.ok();
    let src = raw.to_vec();
    let url = url.to_owned();
    let _ = flight
        .blocking(move || {
            let _permit = permit;
            if let Ok(bytes) = resize_encode(&src, target_w, &url) {
                if bytes == src || validate_image(&bytes).is_ok() {
                    write_atomic(&path, &bytes);
                    cache_variant_in_ram(&key, Bytes::from(bytes));
                }
            }
        })
        .await;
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

fn resize_encode_with_tier(src: &[u8], target_w: u32, url: &str, tier: ImgTier) -> Result<Vec<u8>, String> {
    resize_encode_impl(src, target_w, url, tier)
}

fn resize_encode(src: &[u8], target_w: u32, url: &str) -> Result<Vec<u8>, String> {
    resize_encode_impl(src, target_w, url, ImgTier::Normal)
}

fn neutralize_if_grayscale_manga(rgb: &mut image::RgbImage) {
    let total = rgb.width() as usize * rgb.height() as usize;
    if total == 0 {
        return;
    }
    let step = (total / 64).max(1);
    let mut sampled = 0usize;
    let mut neutral = 0usize;
    let mut max_diff = 0u16;
    let (pixels, _) = rgb.as_raw().as_chunks::<3>();
    for i in (0..total).step_by(step).take(64) {
        let p = pixels[i];
        let diff = p[0].abs_diff(p[1]) as u16 + p[1].abs_diff(p[2]) as u16;
        sampled += 1;
        if diff <= 6 {
            neutral += 1;
        }
        max_diff = max_diff.max(diff);
    }
    if sampled == 0 || neutral * 100 < sampled * 92 || max_diff > 24 {
        return;
    }
    for p in rgb.pixels_mut() {
        let (r, g, b) = (p.0[0], p.0[1], p.0[2]);
        let gray = ((r as u16 * 77 + g as u16 * 150 + b as u16 * 29) >> 8) as u8;
        p.0 = [gray, gray, gray];
    }
}

fn resize_encode_impl(src: &[u8], target_w: u32, url: &str, tier: ImgTier) -> Result<Vec<u8>, String> {
    // Cek passthrough SEBELUM decode penuh: untuk WebP yang sudah lebar pas
    // (w>=sw), baca dimensi dari header (murah) saja. Decode `load_from_memory`
    // penuh adalah CPU sia-sia di path hangat paling umum.
    let (sw, sh) = header_dims(src).ok_or("dimensi tak valid")?;
    let w = target_w.min(sw); // jangan pernah memperbesar (byte naik, tak berguna)
    // Passthrough WebP: byte asli sudah lossy, jangan decode/Lanczos/re-encode
    // sia-sia. Izinkan downscale ringan sampai 160 px (target 640 menerima
    // sumber 720-800) dan file sampai 768 KB — 100x lebih cepat dari CPU path.
    // Draft menonaktifkan passthrough (q28/method 1 = varian visual berbeda).
    // Lite punya aturan ketat: HANYA WebP, ≤60 KB, dan lebar sumber hampir pas.
    // Passthrough JPEG ringkas: banyak CDN (Komikindo/Kiryuu) mengirim JPEG
    // ≤260 KB dengan lebar yang sudah cocok; decode+encode justru membesarkan
    // byte dan memakan CPU. Batas 260 KB menjaga teks tetap tajam.
    let sniffed = sniff_type(src);
    let passthrough = match tier {
        ImgTier::Draft => false,
        ImgTier::Lite => {
            sniffed == "image/webp"
                && sw <= target_w.saturating_add(160)
                && src.len() <= 60_000
        }
        ImgTier::Normal => {
            sw <= target_w.saturating_add(160)
                && ((sniffed == "image/webp" && src.len() <= 768_000)
                    || (sniffed == "image/jpeg" && src.len() <= 260_000))
        }
    };
    if passthrough {
        record_orig_dims(url, sw, sh);
        return Ok(src.to_vec());
    }
    let img = image::load_from_memory(src).map_err(|e| format!("decode: {e}"))?;
    let h = ((sh as u64 * w as u64) / sw as u64).max(1) as u32;
    let rgb = if tier == ImgTier::Draft || (tier == ImgTier::Normal && w <= 160) {
        // LQIP reader (96 px) — hasilnya di-blur, jadi box-filter (`thumbnail`)
        // sudah cukup: 8x lebih cepat dari Triangle (terukur 41 vs 325 ms untuk
        // banner 720x8300) tanpa beda kasat mata di 96 px.
        img.thumbnail(w, h).to_rgb8()
    } else if w == sw {
        img.to_rgb8()
    } else {
        // SIMD Lanczos3 dari fast_image_resize (AVX2/SSE4.1/NEON): ~8-15x
        // lebih cepat dari `image::resize_exact` scalar. Fallback ke `image`
        // bila pixel type tidak didukung (dimensi ganjil/kecil).
        match resize_image_fast(&img, w, h) {
            Ok(rgb) => rgb,
            Err(_) => img.resize_exact(w, h, FilterType::Lanczos3).to_rgb8(),
        }
    };
    let mut rgb = rgb;
    neutralize_if_grayscale_manga(&mut rgb);
    let q = match tier {
        ImgTier::Draft => 28.0,
        ImgTier::Lite => 52.0,
        ImgTier::Normal if w <= 520 => 72.0,
        ImgTier::Normal if w <= 720 => 75.0,
        ImgTier::Normal => 78.0,
    };
    let enc = webp::Encoder::from_rgb(rgb.as_raw(), rgb.width(), rgb.height());
    // thread_level=1: libwebp pakai multi-core (terukur encode 647→454 ms di
    // 4 core). Sama byte (172146), sekadar lebih cepat.
    let mut cfg = webp::WebPConfig::new().map_err(|_| "config".to_string())?;
    cfg.quality = q;
    cfg.thread_level = 1;
    // method=1 untuk draft/lite dan sampul kecil (w<=640): jauh lebih cepat
    // encode-nya dengan ukuran hampir identik di thumbnail; method=2 untuk
    // halaman baca HD menjaga kualitas teks manga.
    cfg.method = match tier {
        ImgTier::Draft | ImgTier::Lite => 1,
        ImgTier::Normal => webp_encode_method(w),
    };
    let out = enc.encode_advanced(&cfg).map_err(|e| format!("encode: {e:?}"))?.to_vec();
    record_orig_dims(url, sw, sh);
    Ok(out)
}

/// Decode → resize (decode/lebar/filter sama seperti `resize_encode`) → AVIF
/// lossy via `ravif` (rav1e). Kualitas 72 (rentang valid 1..=100); dipakai
/// hanya untuk sampul/thumbnail kecil (w<=320) saat klien meminta image/avif.
#[cfg(test)]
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
                .resolve_to_addrs("komikindo.ch", &addrs)
                .resolve_to_addrs("www.komikindo.ch", &addrs)
                .pool_idle_timeout(Duration::from_secs(90))
                .pool_max_idle_per_host(16)
                .tcp_keepalive(Duration::from_secs(60))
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

/// Komikindo CDN (statik + rotating `/media/` host) balas Cloudflare 403 HTML
/// tanpa `Referer: https://komikindo.ch/`. Host yang sudah masuk allowlist
/// (termasuk yang didaftarkan adapter saat runtime) dan memakai path /media/
/// ikut memakai referer ini.
fn komikindo_referer(url: &str) -> Option<&'static str> {
    let host = https_host_of(url)?;
    if host.eq_ignore_ascii_case("komikindo.ch")
        || host.eq_ignore_ascii_case("www.komikindo.ch")
        || host.eq_ignore_ascii_case("bukansiapasiapa.lol")
        || host.eq_ignore_ascii_case("amatipolanyatirudesainnya.lol")
        || host.eq_ignore_ascii_case("lms.imgsvr.my.id")
        || (crate::hosts::host_allowed(url) && url.contains("/media/"))
    {
        Some("https://komikindo.ch/")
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
        .pool_idle_timeout(Duration::from_secs(90))
        .pool_max_idle_per_host(16)
        .tcp_keepalive(Duration::from_secs(60))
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
    if let Some(r) = komikindo_referer(url) {
        return Some(r.to_string());
    }
    if status == StatusCode::FORBIDDEN && attempt == 0 {
        if url.contains("/media/") {
            return Some("https://komikindo.ch/".to_string());
        }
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

pub(crate) struct ValidatedImage(Vec<u8>);

pub(crate) async fn read_image_response(
    response: reqwest::Response,
) -> Result<ValidatedImage, String> {
    read_image_response_inner(response)
        .await
        .map_err(|err| match err {
            ImageResponseError::Transport(err) => err.to_string(),
            ImageResponseError::Invalid(err) => err,
        })
}

enum ImageResponseError {
    Transport(reqwest::Error),
    Invalid(String),
}

async fn read_image_response_inner(
    mut response: reqwest::Response,
) -> Result<ValidatedImage, ImageResponseError> {
    if !response.status().is_success() {
        return Err(ImageResponseError::Invalid(format!(
            "upstream {}",
            response.status()
        )));
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !content_type.starts_with("image/") {
        return Err(ImageResponseError::Invalid(format!(
            "bukan gambar: {content_type}"
        )));
    }
    if response
        .content_length()
        .is_some_and(|len| len > MAX_UPSTREAM as u64)
    {
        return Err(ImageResponseError::Invalid("image exceeds 24 MiB".into()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(ImageResponseError::Transport)?
    {
        if chunk.len() > MAX_UPSTREAM - bytes.len() {
            return Err(ImageResponseError::Invalid("image exceeds 24 MiB".into()));
        }
        // Cap geometric growth as well as the buffered length.
        let needed = bytes.len() + chunk.len();
        if needed > bytes.capacity() {
            let capacity = needed
                .max(bytes.capacity().saturating_mul(2))
                .min(MAX_UPSTREAM);
            bytes.reserve_exact(capacity - bytes.len());
        }
        bytes.extend_from_slice(&chunk);
    }
    let permit = VALIDATION_GATE.acquire().await.ok();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        validate_image(&bytes)?;
        Ok(ValidatedImage(bytes))
    })
    .await
    .map_err(|err| ImageResponseError::Invalid(format!("image worker: {err}")))?
    .map_err(ImageResponseError::Invalid)
}

async fn fetch_with_client(
    c: &reqwest::Client,
    url: &str,
    retries: u32,
) -> Result<ValidatedImage, String> {
    let mut last = String::from("gagal mengambil gambar");
    let default_referer = mgkomik_referer(url).or_else(|| komikindo_referer(url));
    for attempt in 0..retries.max(1) {
        if attempt > 0 {
            tokio::time::sleep(backoff_for(attempt)).await;
        }
        let mut req = c.get(url);
        if let Some(referer) = default_referer {
            req = req.header(reqwest::header::REFERER, referer);
        }
        let mut response = match req.send().await {
            Ok(response) => response,
            Err(err) => {
                last = err.to_string();
                continue;
            }
        };
        if default_referer.is_none() {
            if let Some(referer) = referer_for_attempt(url, attempt, response.status()) {
                response = match c
                    .get(url)
                    .header(reqwest::header::REFERER, referer)
                    .send()
                    .await
                {
                    Ok(response) => response,
                    Err(err) => {
                        last = err.to_string();
                        continue;
                    }
                };
            }
        }
        let status = response.status();
        if !status.is_success() {
            last = format!("upstream {status}");
            if retry_decision(status) == RetryDecision::FailFast {
                return Err(last);
            }
            continue;
        }
        match read_image_response_inner(response).await {
            Ok(image) => return Ok(image),
            Err(ImageResponseError::Transport(err)) => last = err.to_string(),
            Err(ImageResponseError::Invalid(err)) => return Err(err),
        }
    }
    Err(last)
}

async fn fetch_komikindo_candidate(target: &str) -> Result<ValidatedImage, String> {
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

async fn fetch_upstream(url: &str, budget: Duration) -> Result<ValidatedImage, String> {
    tokio::time::timeout(budget, async {
        let gate = https_host_of(url)
            .map(host_gate)
            .unwrap_or_else(|| Arc::new(tokio::sync::Semaphore::new(1)));
        let _permit = gate.acquire().await.ok();
        fetch_upstream_ungated(url).await
    })
    .await
    .map_err(|_| "image upstream deadline exceeded".to_string())?
}

async fn fetch_upstream_ungated(url: &str) -> Result<ValidatedImage, String> {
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
    if direct.is_ok() {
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
    image_response(q, headers).await
}

async fn image_response(q: ImgQuery, headers: HeaderMap) -> Response {
    let raw_w = q.w.unwrap_or(0);
    let tier = ImgTier::parse(q.tier.as_deref());
    if raw_w != 0 && !(W_MIN..=W_MAX).contains(&raw_w) {
        return err(StatusCode::BAD_REQUEST, "lebar di luar rentang");
    }
    let target_w = match tier {
        ImgTier::Draft => draft_width(raw_w),
        ImgTier::Lite => lite_width(raw_w),
        ImgTier::Normal => raw_w,
    };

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
    let fmt = negotiated_format(accepts_avif, raw_w, tier);

    // kunci cache unik per format & tier (WebP vs AVIF berbeda, tidak saling
    // timpa). Non-tier mempertahankan kunci lama persis; draft/lite memakai
    // lebar clamp dan penanda tier agar tidak menimpa varian HD.
    let key = cache_key_for(&q.u, raw_w, target_w, tier, fmt);
    let path = cache_path_fmt(&key, fmt);
    let etag = format!("\"{key}\"");

    let conditional = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| etag_matches(value, &etag));

    if let Some(hit) = hot_cache_get(&key) {
        return variant_hit(hit, conditional, true);
    }

    let flight = ImageFlight::acquire(&VARIANT_FLIGHTS, &key).await;
    if let Some(hit) = hot_cache_get(&key) {
        return variant_hit(hit, conditional, true);
    }
    let (flight, disk) = match flight.read_cache(path.clone()).await {
        Ok(result) => result,
        Err(error) => return err(StatusCode::BAD_GATEWAY, &error),
    };
    if let Some(bytes) = disk {
        let hit = cache_variant_in_ram(&key, Bytes::from(bytes));
        return variant_hit(hit, conditional, false);
    }

    let fetch_started = std::time::Instant::now();
    let upstream = match get_or_fetch_raw(&q.u).await {
        Ok(bytes) => bytes,
        Err(error) => {
            crate::resilience::stats::IMG_FAIL.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            return err(StatusCode::BAD_GATEWAY, &error);
        }
    };
    if raw_w == 0 && tier == ImgTier::Normal {
        let hit = cache_variant_in_ram(&key, Bytes::from(upstream));
        return immutable(hit.bytes, &hit.etag, "miss-passthrough", hit.mime);
    }

    let fetch_ms = fetch_started.elapsed().as_millis();
    let encode_started = std::time::Instant::now();
    let upstream_len = upstream.len();
    let permit = resize_gate_for(tier, target_w).acquire().await.ok();
    let result = flight
        .blocking(move || {
            let _permit = permit;
            let encoded = resize_encode_with_tier(&upstream, target_w, &q.u, tier);
            let bytes = match encoded {
                Ok(bytes) if bytes == upstream || validate_image(&bytes).is_ok() => {
                    write_atomic(&path, &bytes);
                    bytes
                }
                _ => upstream,
            };
            cache_variant_in_ram(&key, Bytes::from(bytes))
        })
        .await;
    let (_, hit) = match result {
        Ok(result) => result,
        Err(error) => return err(StatusCode::BAD_GATEWAY, &error),
    };
    tracing::info!(
        "img miss w={raw_w} fetch={fetch_ms}ms encode={}ms upstream={upstream_len}B out={}B mime={}",
        encode_started.elapsed().as_millis(),
        hit.bytes.len(),
        hit.mime
    );
    if fastrand_u32().is_multiple_of(512) {
        std::thread::spawn(evict_if_needed);
    }
    immutable(hit.bytes, &hit.etag, "miss", hit.mime)
}

fn cache_variant_in_ram(key: &str, bytes: Bytes) -> HotEntry {
    let mime = sniff_type(&bytes);
    let etag = format!("\"{key}\"");
    hot_cache_put(key, bytes.clone(), mime, &etag);
    HotEntry { bytes, mime, etag }
}

fn variant_hit(hit: HotEntry, conditional: bool, ram: bool) -> Response {
    let mut response = if conditional {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        let headers = response.headers_mut();
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
        headers.insert("x-img-cache", HeaderValue::from_static("hit"));
        if let Ok(value) = HeaderValue::from_str(&hit.etag) {
            headers.insert(header::ETAG, value);
        }
        response
    } else {
        immutable(hit.bytes, &hit.etag, "hit", hit.mime)
    };
    if ram {
        response
            .headers_mut()
            .insert("x-img-cache-ram", HeaderValue::from_static("1"));
    }
    response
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
    fn reader_warm_hint_accepts_only_bounded_reader_variants() {
        assert_eq!(
            ReaderWarmHint::parse("22,640,lite"),
            Some(ReaderWarmHint {
                start: 22,
                width: 640,
                tier: ImgTier::Lite,
            })
        );
        assert_eq!(
            ReaderWarmHint::parse("4095,1280,normal"),
            Some(ReaderWarmHint {
                start: 4095,
                width: 1280,
                tier: ImgTier::Normal,
            })
        );
        for invalid in [
            "skip",
            "4096,640,normal",
            "-1,640,normal",
            "1,641,normal",
            "1,1280,lite",
            "1,480,draft",
            "1,480,lite,extra",
        ] {
            assert_eq!(ReaderWarmHint::parse(invalid), None, "{invalid}");
        }
    }

    async fn serve_fixture(router: axum::Router) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (format!("http://{addr}"), task)
    }

    fn jpeg_fixture() -> Vec<u8> {
        let image = image::RgbImage::from_pixel(48, 48, image::Rgb([120, 140, 160]));
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
            .encode_image(&image)
            .unwrap();
        jpeg
    }

    fn webp_fixture() -> Vec<u8> {
        let image = image::RgbImage::from_pixel(48, 48, image::Rgb([120, 140, 160]));
        webp::Encoder::from_rgb(image.as_raw(), 48, 48)
            .encode(75.0)
            .to_vec()
    }

    fn proxy_query(url: &str, width: Option<u32>) -> ImgQuery {
        ImgQuery {
            u: url.to_owned(),
            w: width,
            tier: None,
        }
    }

    fn assert_flight_finished(map: &FlightMap, key: &str) {
        assert!(
            !map.lock().unwrap().contains_key(key),
            "flight {key} leaked"
        );
    }

    #[tokio::test]
    async fn invalid_upstream_never_reaches_raw_variant_or_preview_caches() {
        let mut jpeg = jpeg_fixture();
        jpeg.truncate(jpeg.len() - 8);
        let mut webp = webp_fixture();
        webp.truncate(webp.len() - 6);
        let invalid = Arc::new([Vec::new(), b"<html>Error</html>\n".to_vec(), jpeg, webp]);
        let (base, task) = serve_fixture(axum::Router::new().route(
            "/{case}",
            axum::routing::get(
                move |axum::extract::Path(case): axum::extract::Path<usize>| {
                    let body = invalid[case].clone();
                    async move { ([(header::CONTENT_TYPE, "image/jpeg")], body) }
                },
            ),
        ))
        .await;

        for case in 0..4 {
            let url = format!("{base}/{case}");
            let key = raw_cache_key(&url);
            for width in [None, Some(640)] {
                let variant_key = cache_key_for(
                    &url,
                    width.unwrap_or(0),
                    width.unwrap_or(0),
                    ImgTier::Normal,
                    ImgFormat::WebP,
                );
                let response = image_response(proxy_query(&url, width), HeaderMap::new()).await;
                assert_eq!(response.status(), StatusCode::BAD_GATEWAY, "fixture {case}");
                assert_eq!(
                    response.headers()[header::CACHE_CONTROL],
                    "no-store, no-cache, must-revalidate"
                );
                assert!(hot_cache_get(&variant_key).is_none());
                assert!(!cache_path_fmt(&variant_key, ImgFormat::WebP).exists());
                assert_flight_finished(&VARIANT_FLIGHTS, &variant_key);
            }
            assert!(get_or_create_preview_for_draft(&url).await.is_err());
            assert!(cached_micro_and_draft(&url).is_none());
            assert!(hot_cache_get(&format!("raw:{key}")).is_none());
            assert!(!raw_cache_path(&key).exists());
            assert_flight_finished(&RAW_FLIGHTS, &key);
            assert_flight_finished(&MICRO_FLIGHTS, &key);
        }
        task.abort();
    }

    #[tokio::test]
    async fn matching_etag_refills_corrupt_disk_variant_and_raw() {
        let jpeg = jpeg_fixture();
        let origin_jpeg = jpeg.clone();
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let origin_hits = hits.clone();
        let (base, task) = serve_fixture(axum::Router::new().route(
            "/refill",
            axum::routing::get(move || {
                origin_hits.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let body = origin_jpeg.clone();
                async move { ([(header::CONTENT_TYPE, "image/jpeg")], body) }
            }),
        ))
        .await;
        let url = format!("{base}/refill");
        let raw_path = raw_cache_path(&raw_cache_key(&url));
        let variant_key = cache_key_for(&url, 640, 640, ImgTier::Normal, ImgFormat::WebP);
        let variant_path = cache_path_fmt(&variant_key, ImgFormat::WebP);
        let leftover = variant_path.with_extension("tmp.test");
        let corrupt = b"<html>Error</html>\n";
        assert_eq!(corrupt.len(), 19);
        write_atomic(&raw_path, corrupt);
        write_atomic(&variant_path, corrupt);
        write_atomic(&leftover, b"interrupted write");

        let mut headers = HeaderMap::new();
        headers.insert(
            header::IF_NONE_MATCH,
            format!("\"{variant_key}\"").parse().unwrap(),
        );
        let response = image_response(proxy_query(&url, Some(640)), headers.clone()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "image/jpeg");
        assert_eq!(
            axum::body::to_bytes(response.into_body(), MAX_UPSTREAM)
                .await
                .unwrap(),
            jpeg
        );
        assert_eq!(std::fs::read(&raw_path).unwrap(), jpeg);
        assert_eq!(std::fs::read(&variant_path).unwrap(), jpeg);
        assert_eq!(hits.load(std::sync::atomic::Ordering::Relaxed), 1);
        assert_eq!(std::fs::read(&leftover).unwrap(), b"interrupted write");

        assert_eq!(
            image_response(proxy_query(&url, Some(640)), headers.clone())
                .await
                .status(),
            StatusCode::NOT_MODIFIED
        );
        hot_cache().lock().unwrap().remove(&variant_key);
        assert_eq!(
            image_response(proxy_query(&url, Some(640)), headers)
                .await
                .status(),
            StatusCode::NOT_MODIFIED
        );
        assert_eq!(hits.load(std::sync::atomic::Ordering::Relaxed), 1);
        for path in [raw_path, variant_path, leftover] {
            std::fs::remove_file(path).unwrap();
        }
        task.abort();
    }

    #[tokio::test]
    async fn unknown_length_image_over_limit_aborts_before_stream_ends() {
        let (base, task) = serve_fixture(axum::Router::new().route(
            "/",
            axum::routing::get(|| async {
                let chunk = Bytes::from(vec![0; 64 * 1024]);
                let chunks = futures::stream::repeat(Ok::<_, std::convert::Infallible>(chunk));
                (
                    [(header::CONTENT_TYPE, "image/webp")],
                    Body::from_stream(chunks),
                )
            }),
        ))
        .await;
        let response = client().get(&base).send().await.unwrap();
        assert_eq!(response.content_length(), None);
        let result = tokio::time::timeout(Duration::from_secs(5), read_image_response(response))
            .await
            .expect("stream cap should end a response that never completes");
        assert!(matches!(result, Err(error) if error.contains("24 MiB")));
        task.abort();
    }

    #[tokio::test]
    async fn image_upstream_deadline_includes_retries() {
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let served_hits = hits.clone();
        let (base, task) = serve_fixture(axum::Router::new().route(
            "/",
            axum::routing::get(move || {
                let attempt = served_hits.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                async move {
                    if attempt > 0 {
                        std::future::pending::<()>().await;
                    }
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }),
        ))
        .await;
        let result = fetch_upstream(&base, Duration::from_secs(1)).await;
        assert!(matches!(result, Err(error) if error.contains("deadline exceeded")));
        assert_eq!(hits.load(std::sync::atomic::Ordering::Relaxed), 2);
        task.abort();
    }

    #[tokio::test]
    async fn single_flight_cancellation_keeps_waiters_on_the_same_lock() {
        for map in [&*RAW_FLIGHTS, &*VARIANT_FLIGHTS, &*MICRO_FLIGHTS] {
            let key = "cancelled-flight";
            let owner = ImageFlight::acquire(map, key).await;
            let mut cancelled = Box::pin(ImageFlight::acquire(map, key));
            let mut survivor = Box::pin(ImageFlight::acquire(map, key));
            assert!(futures::poll!(&mut cancelled).is_pending());
            assert!(futures::poll!(&mut survivor).is_pending());
            drop(cancelled);
            assert_eq!(map.lock().unwrap().get(key).unwrap().users, 2);
            drop(owner);

            let survivor = survivor.await;
            let mut late = Box::pin(ImageFlight::acquire(map, key));
            assert!(futures::poll!(&mut late).is_pending());
            drop(survivor);
            drop(late.await);
            assert_flight_finished(map, key);
        }
    }

    #[tokio::test]
    async fn single_flight_cancelled_fetch_releases_route_for_waiter() {
        let url = "https://cancelled-flight.example/raw.png";
        let key = raw_cache_key(url);
        let (fetch_started, started) = tokio::sync::oneshot::channel();
        let mut owner = Box::pin(get_or_fetch_raw_with(url, async {
            let _ = fetch_started.send(());
            std::future::pending().await
        }));
        tokio::select! {
            _ = &mut owner => panic!("owner unexpectedly completed"),
            result = started => result.unwrap(),
        }

        let mut waiter = Box::pin(get_or_fetch_raw_with(url, async {
            Err("test upstream failure".into())
        }));
        assert!(futures::poll!(&mut waiter).is_pending());
        drop(owner);
        assert_eq!(waiter.await.unwrap_err(), "test upstream failure");
        assert_flight_finished(&RAW_FLIGHTS, &key);
    }

    #[tokio::test]
    async fn single_flight_blocking_job_retains_lock_after_caller_cancellation() {
        let key = "blocking-flight";
        let flight = ImageFlight::acquire(&VARIANT_FLIGHTS, key).await;
        let (started_sender, started) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel();
        let job = tokio::spawn(flight.blocking(move || {
            started_sender.send(()).unwrap();
            released.recv().unwrap();
        }));
        started.await.unwrap();
        job.abort();
        assert!(job.await.is_err());

        let mut waiter = Box::pin(ImageFlight::acquire(&VARIANT_FLIGHTS, key));
        assert!(futures::poll!(&mut waiter).is_pending());
        release.send(()).unwrap();
        drop(waiter.await);
        assert_flight_finished(&VARIANT_FLIGHTS, key);
    }

    #[tokio::test]
    async fn raw_cache_validates_avif_by_content() {
        let rgb = [ravif::RGB8::new(120, 140, 160); 64];
        let avif = ravif::Encoder::new()
            .with_speed(10)
            .encode_rgb(ravif::Img::new(&rgb, 8, 8))
            .unwrap()
            .avif_file;
        let url = "https://avif-cache.example/image";
        let key = raw_cache_key(url);
        let path = raw_cache_path(&key);
        write_atomic(&path, &avif);
        assert_eq!(cached_raw_async(url).await.unwrap(), avif);
        assert_eq!(sniff_type(&avif), "image/avif");
        assert!(validate_image(&avif[..avif.len() - 8]).is_err());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn tier_lite_width_clamp_dan_cache_key_isolation() {
        assert_eq!(lite_width(0), 480);
        assert_eq!(lite_width(100), 240);
        assert_eq!(lite_width(900), 640);

        let url = "https://x/tier-isolation.webp";
        let normal = cache_key_for(url, 640, 640, ImgTier::Normal, ImgFormat::WebP);
        let draft = cache_key_for(url, 420, 420, ImgTier::Draft, ImgFormat::WebP);
        let lite = cache_key_for(url, 640, 640, ImgTier::Lite, ImgFormat::WebP);
        assert_eq!(normal, sha1_hex(&format!("{url}|640|webp")));
        assert_eq!(draft, sha1_hex(&format!("{url}|420|draft|webp")));
        assert_eq!(lite, sha1_hex(&format!("{url}|640|lite|webp")));
        assert_ne!(normal, draft);
        assert_ne!(normal, lite);
        assert_ne!(draft, lite);
    }

    /// `tier=lite` harus meng-encode ulang WebP gemuk >60 KB (bukan passthrough)
    /// dan hasilnya jauh lebih ringan daripada HD.
    #[test]
    fn tier_lite_reencodes_bloated_webp_over_60kb() {
        let url = "https://x/tier-lite-bloated.webp";
        let img = image::RgbImage::from_fn(1280, 1600, |x, y| {
            let h = x.wrapping_mul(73_856_093) ^ y.wrapping_mul(19_349_663);
            image::Rgb([h as u8, (h >> 8) as u8, (h >> 16) as u8])
        });
        let src = webp::Encoder::from_rgb(img.as_raw(), 1280, 1600)
            .encode(100.0)
            .to_vec();
        assert!(src.len() > 60_000, "fixture harus >60 KB: {}", src.len());

        let hd = resize_encode(&src, 720, url).expect("hd");
        let lite = resize_encode_with_tier(&src, 640, url, ImgTier::Lite).expect("lite");
        assert_ne!(lite, src, "WebP >60 KB tidak boleh passthrough pada tier=lite");
        assert_eq!(sniff_type(&lite), "image/webp");
        assert!(
            lite.len() < hd.len() / 2,
            "lite harus jauh lebih kecil dari HD: lite={} hd={}",
            lite.len(),
            hd.len()
        );
    }

    /// WebP ringkas ≤60 KB dengan lebar yang sudah cocok harus passthrough
    /// byte-identik pada `tier=lite`.
    #[test]
    fn tier_lite_passes_through_small_webp_under_60kb() {
        let url = "https://x/tier-lite-small.webp";
        let img = image::RgbImage::from_pixel(480, 640, image::Rgb([120, 140, 160]));
        let src = webp::Encoder::from_rgb(img.as_raw(), 480, 640)
            .encode(75.0)
            .to_vec();
        assert!(src.len() <= 60_000, "fixture harus ≤60 KB: {}", src.len());

        let out = resize_encode_with_tier(&src, 480, url, ImgTier::Lite).expect("lite passthrough");
        assert_eq!(out, src, "WebP ringkas ≤60 KB harus passthrough untouched");
    }

    #[test]
    fn tier_parse_menerima_draft_dan_lite() {
        assert_eq!(ImgTier::parse(None), ImgTier::Normal);
        assert_eq!(ImgTier::parse(Some("")), ImgTier::Normal);
        assert_eq!(ImgTier::parse(Some("hd")), ImgTier::Normal);
        assert_eq!(ImgTier::parse(Some("draft")), ImgTier::Draft);
        assert_eq!(ImgTier::parse(Some("lite")), ImgTier::Lite);
        assert!(matches!(negotiated_format(true, 640, ImgTier::Lite), ImgFormat::WebP));
    }

    #[test]
    fn tier_lite_gate_memilih_gate_cepat_sampai_480() {
        assert!(std::ptr::eq(resize_gate_for(ImgTier::Lite, 480), cover_gate()));
        assert!(std::ptr::eq(resize_gate_for(ImgTier::Lite, 640), encode_gate_for(640)));
        assert!(std::ptr::eq(resize_gate_for(ImgTier::Draft, 640), cover_gate()));
    }

    #[test]
    fn tier_draft_byte_reduction_vs_hd() {
        let img = image::RgbImage::from_fn(900, 1200, |x, y| {
            image::Rgb([((x / 3) % 251) as u8, ((y / 3) % 233) as u8, ((x + y) % 199) as u8])
        });
        let mut src = Vec::new();
        image::DynamicImage::ImageRgb8(img.clone())
            .write_to(&mut std::io::Cursor::new(&mut src), image::ImageFormat::Png)
            .unwrap();
        let hd = resize_encode(&src, 900, "https://x/draft-size.webp").unwrap();
        let draft = resize_encode_with_tier(&src, 420, "https://x/draft-size.webp", ImgTier::Draft).unwrap();
        assert_eq!(image::load_from_memory(&draft).unwrap().width(), 420);
        println!("draft_bytes={} hd_bytes={}", draft.len(), hd.len());
        assert!(draft.len() < hd.len(), "draft should be smaller: {} vs {}", draft.len(), hd.len());
        assert_ne!(sha1_hex("https://x/draft-size.webp|900|webp"), sha1_hex("https://x/draft-size.webp|420|draft|webp"));
    }

    #[test]
    fn draft_width_clamp_and_gate_selection() {
        assert_eq!(draft_width(0), 380);
        assert_eq!(draft_width(96), 240);
        assert_eq!(draft_width(900), 420);
        assert_eq!(draft_width(380), 380);
        assert!(std::ptr::eq(resize_gate_for(ImgTier::Draft, 380), cover_gate()));
        assert!(std::ptr::eq(resize_gate_for(ImgTier::Normal, 900), encode_gate()));
    }

    #[test]
    fn bloated_webp_w_sama_diencode_ulang() {
        let src = {
            let w = 1200usize;
            let h = 1600usize;
            let mut pixels = vec![0u8; w * h * 3];
            for y in 0..h {
                for x in 0..w {
                    let i = (y * w + x) * 3;
                    pixels[i] = x.wrapping_mul(7).wrapping_add(y.wrapping_mul(13)) as u8;
                    pixels[i + 1] = x.wrapping_mul(31).wrapping_add(y.wrapping_mul(17)) as u8;
                    pixels[i + 2] = x.wrapping_mul(53).wrapping_add(y.wrapping_mul(29)) as u8;
                }
            }
            let mut cfg = webp::WebPConfig::new().unwrap();
            cfg.lossless = 0;
            cfg.quality = 100.0;
            cfg.method = 6;
            cfg.thread_level = 1;
            webp::Encoder::from_rgb(&pixels, w as u32, h as u32)
                .encode_advanced(&cfg)
                .unwrap()
                .to_vec()
        };
        assert!(src.len() > 85_000, "fixture must be bloated: {}", src.len());
        let out = resize_encode(&src, 1400, "https://x/bloated.webp").unwrap();
        println!("src_bytes={} out_bytes={}", src.len(), out.len());
        assert_ne!(out, src, "oversized WebP must be re-encoded");
        assert!(out.len() < src.len(), "re-encode must shrink bloated source: {} vs {}", out.len(), src.len());
        assert_eq!(sniff_type(&out), "image/webp");
    }

    #[test]
    fn netralisasi_manga_hitam_putih_tanpa_mengubah_komik_berwarna() {
        let mut bw = image::RgbImage::from_pixel(64, 64, image::Rgb([120, 120, 120]));
        for y in 0..64 {
            for x in 0..64 {
                let noise = ((x + y) % 3) as i16 - 1;
                bw.put_pixel(x, y, image::Rgb([
                    (120 + noise) as u8,
                    (120 - noise) as u8,
                    120,
                ]));
            }
        }
        neutralize_if_grayscale_manga(&mut bw);
        assert!(bw.pixels().all(|p| p.0[0] == p.0[1] && p.0[1] == p.0[2]));

        let mut color = image::RgbImage::from_pixel(64, 64, image::Rgb([200, 30, 40]));
        neutralize_if_grayscale_manga(&mut color);
        assert_eq!(color.get_pixel(0, 0).0, [200, 30, 40], "colored image must be preserved");

        let gray = image::Rgb([120, 120, 120]);
        let red = image::Rgb([200, 30, 40]);
        let mut last_sample = image::RgbImage::from_pixel(13, 10, gray);
        last_sample.put_pixel(9, 9, red); // Linear index 126, the 64th sample.
        neutralize_if_grayscale_manga(&mut last_sample);
        assert_eq!(*last_sample.get_pixel(9, 9), red);

        let mut past_sample_limit = image::RgbImage::from_pixel(13, 10, gray);
        past_sample_limit.put_pixel(11, 9, red); // Linear index 128.
        neutralize_if_grayscale_manga(&mut past_sample_limit);
        let [r, g, b] = past_sample_limit.get_pixel(11, 9).0;
        assert_eq!([r, g, b], [g; 3]);
    }

    #[tokio::test]
    async fn micro_preview_valid_webp_base64_dan_dimensi() {
        let url = "https://x/micro-preview-valid.webp";
        let rgb = image::RgbImage::from_fn(400, 600, |x, y| {
            image::Rgb([(x % 251) as u8, (y % 233) as u8, ((x + y) % 199) as u8])
        });
        let src = webp::Encoder::from_rgb(rgb.as_raw(), 400, 600).encode(75.0).to_vec();
        let key = sha1_hex(url);
        write_atomic(&raw_cache_path(&key), &src);
        micro_cache_clear();

        let (w, h, b64) = get_or_create_micro_preview(url).await.expect("micro preview");
        assert_eq!((w, h), (400, 600));
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &b64).unwrap();
        assert_eq!(sniff_type(&bytes), "image/webp");
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert_eq!(decoded.width(), 104);
        assert_eq!(decoded.height(), 156);
        assert!(bytes.len() < 2_000, "mikro WebP harus < 2 KB, dapat {}", bytes.len());
        let _ = std::fs::remove_file(raw_cache_path(&key));
        micro_cache_clear();
    }

    #[tokio::test]
    async fn micro_preview_manga_fixture_di_bawah_1800_byte() {
        let url = "https://x/micro-preview-manga-800x1200.webp";
        seed_manga_fixture_for_test(url);
        micro_cache_clear();
        let (_, _, b64) = get_or_create_micro_preview(url).await.expect("micro preview");
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &b64).unwrap();
        assert!(
            bytes.len() < 1_800,
            "mikro WebP manga harus < 1.800 B, dapat {} B",
            bytes.len()
        );
        let _ = std::fs::remove_file(raw_cache_path(&sha1_hex(url)));
        micro_cache_clear();
    }

    /// Strip panjang (720x3000, aspect 4,2:1) hanya dibatasi LEBAR 104 px, jadi
    /// tinggi ikut aspect -> 104x433 tanpa batas. Anggaran < 1,8 KB harus tetap
    /// berlaku: tinggi dipotong ke 4x lebar. Fixture bertekstur (bukan putih
    /// polos) supaya angka byte-nya jujur, bukan hasil kompresi bidang kosong.
    #[tokio::test]
    async fn micro_preview_strip_webtoon_panjang_tetap_di_bawah_1800_byte() {
        let url = "https://x/micro-preview-strip-720x3000.webp";
        let rgb = image::RgbImage::from_fn(720, 3000, |x, y| {
            let h = x.wrapping_mul(73_856_093) ^ y.wrapping_mul(19_349_663);
            if y % 300 < 2 || x % 360 < 2 {
                image::Rgb([25, 25, 25])
            } else if h % 100 < 45 {
                let v = (h % 160) as u8 + 40;
                image::Rgb([v, v, v])
            } else {
                image::Rgb([250, 250, 250])
            }
        });
        let src = webp::Encoder::from_rgb(rgb.as_raw(), 720, 3000).encode(90.0).to_vec();
        crate::img::write_raw_for_test(url, &src);
        micro_cache_clear();
        let (ow, oh, b64) = get_or_create_micro_preview(url).await.expect("micro preview");
        assert_eq!((ow, oh), (720, 3000));
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &b64).unwrap();
        println!("strip micro bytes={} b64chars={}", bytes.len(), b64.len());
        assert!(
            bytes.len() < 1_800,
            "mikro strip webtoon harus < 1.800 B, dapat {} B",
            bytes.len()
        );
        let _ = std::fs::remove_file(raw_cache_path(&sha1_hex(url)));
        micro_cache_clear();
    }

    #[tokio::test]
    async fn cached_micro_previews_hanya_mengembalikan_yang_sudah_di_cache() {
        let hot = "https://x/micro-hot.webp";
        let cold = "https://x/micro-cold.webp";
        seed_manga_fixture_for_test(hot);
        micro_cache_clear();
        let _ = get_or_create_micro_preview(hot).await.expect("hot cached");
        let urls = vec![hot.to_string(), cold.to_string(), hot.to_string()];
        let got = cached_micro_previews(&urls, 3);
        assert!(got[0].is_some() && got[2].is_some());
        assert!(got[1].is_none());
        let _ = std::fs::remove_file(raw_cache_path(&sha1_hex(hot)));
        micro_cache_clear();
    }

    #[tokio::test]
    async fn encode_micro_and_draft_from_raw_satu_decode_dua_varian() {
        let url = "https://x/one-decode-two-previews.webp";
        let rgb = image::RgbImage::from_fn(400, 600, |x, y| {
            image::Rgb([(x % 251) as u8, (y % 233) as u8, ((x + y) % 199) as u8])
        });
        let src = webp::Encoder::from_rgb(rgb.as_raw(), 400, 600).encode(75.0).to_vec();
        micro_cache_clear();

        let (w, h, micro_b64, draft_b64) =
            encode_micro_and_draft_from_raw(&src, url).expect("one decode");
        assert_eq!((w, h), (400, 600));
        let micro = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &micro_b64).unwrap();
        let draft = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &draft_b64).unwrap();
        assert_eq!(sniff_type(&micro), "image/webp");
        assert_eq!(sniff_type(&draft), "image/webp");
        assert_eq!(image::load_from_memory(&micro).unwrap().width(), 104);
        assert_eq!(image::load_from_memory(&draft).unwrap().width(), 400);

        store_micro_and_draft(url, (w, h, micro_b64), draft_b64.clone());
        let cached = cached_micro_and_draft(url).expect("draft cache hit");
        assert_eq!(cached.3.as_deref(), Some(draft_b64.as_str()));
        assert!(cached_micro_previews(&[url.to_string()], 1)[0].is_some());
        micro_cache_clear();
    }

    #[tokio::test]
    async fn encode_micro_and_draft_from_raw_invalid_bytes_gagal() {
        let err = encode_micro_and_draft_from_raw(b"not-an-image", "https://x/bad.webp")
            .expect_err("invalid image must fail");
        assert!(err.contains("decode"), "unexpected error: {err}");
    }

    #[tokio::test]
    async fn inline_micro_previews_tetap_mengembalikan_slot_selesai_saat_sebagian_timeout() {
        let fast_url = "https://x/inline-partial-fast.webp";
        let slow_url = "https://x/inline-partial-slow.webp";
        write_raw_for_test(fast_url, &webp_fixture());

        // Tahan kunci single-flight untuk `slow_url` supaya task-nya tertahan
        // melewati budget sementara `fast_url` selesai lebih dulu.
        let hold = ImageFlight::acquire(&MICRO_FLIGHTS, &sha1_hex(slow_url)).await;

        let urls = vec![fast_url.to_string(), slow_url.to_string()];
        let started = std::time::Instant::now();
        let got = inline_micro_previews(&urls, 2, Duration::from_millis(500)).await;
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "budget harus membatasi wait, dapat {:?}",
            started.elapsed()
        );
        assert!(
            got[0].is_some(),
            "slot yang selesai lebih dulu tidak boleh hilang karena task lain masih memegang Arc"
        );
        assert!(got[1].is_none(), "slot yang timeout harus tetap None");

        drop(hold);
        let _ = std::fs::remove_file(raw_cache_path(&sha1_hex(fast_url)));
        micro_cache_clear();
    }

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
        assert_eq!(p, cache_dir().join(&key[..2]).join(format!("{key}.webp")));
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
                matches!(negotiated_format(true, w, ImgTier::Draft), ImgFormat::WebP),
                "w={w} harus WebP"
            );
            assert!(matches!(negotiated_format(false, w, ImgTier::Normal), ImgFormat::WebP));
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
        assert_eq!(webp_encode_method(640), 1, "lebar mobile 640 memakai method=1");
        assert_eq!(webp_encode_method(641), 2);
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

    /// REGRESI: JPEG ringkas dengan lebar yang sudah cocok tidak boleh
    /// di-decode/di-encode ulang; MIME hasil juga harus dibaca dari magic
    /// bytes, bukan label `ImgFormat::WebP`.
    #[test]
    fn jpeg_ringkas_passthrough_dan_mime_sniff() {
        let url = "https://x/compact-passthrough.jpg";
        let rgb = image::RgbImage::from_fn(720, 960, |x, y| {
            image::Rgb([((x / 7) % 251) as u8, ((y / 11) % 233) as u8, 90])
        });
        let mut src = Vec::new();
        image::DynamicImage::ImageRgb8(rgb)
            .write_to(&mut std::io::Cursor::new(&mut src), image::ImageFormat::Jpeg)
            .unwrap();
        assert!(src.len() <= 260_000, "fixture harus ringkas: {}", src.len());
        assert_eq!(sniff_type(&src), "image/jpeg");

        let out = resize_encode(&src, 720, url).expect("passthrough JPEG");
        assert_eq!(out, src, "JPEG ringkas harus passthrough byte-identik");
        assert_eq!(sniff_type(&out), "image/jpeg");
        // `img_handler` memakai sniff_type(&encoded), bukan fmt.mime().
        assert_eq!(sniff_type(&out), "image/jpeg");

        // Lebih besar dari batas harus tetap di-encode ke WebP.
        let big = vec![0u8; 260_001];
        assert_eq!(sniff_type(&big), "application/octet-stream");
    }

    #[test]
    fn headstart_width_snap_ke_reader_widths() {
        assert_eq!(snap_reader_width(0), 640);
        assert_eq!(snap_reader_width(500), 480);
        assert_eq!(snap_reader_width(640), 640);
        assert_eq!(snap_reader_width(700), 640);
        assert_eq!(snap_reader_width(1000), 900);
        assert_eq!(snap_reader_width(1300), 1280);
        assert_eq!(snap_reader_width(9999), 1280);
    }

    #[tokio::test]
    async fn disk_hit_promosi_ke_hot_cache() {
        hot_cache_clear();
        let url = "https://img.komiku.org/disk-hit-promote.webp";
        let key = sha1_hex(&format!("{url}|640|{}", ImgFormat::WebP.ext()));
        let path = cache_path_fmt(&key, ImgFormat::WebP);
        let rgb = image::RgbImage::from_pixel(64, 64, image::Rgb([30, 60, 90]));
        let bytes = webp::Encoder::from_rgb(rgb.as_raw(), 64, 64).encode(75.0).to_vec();
        write_atomic(&path, &bytes);
        assert!(hot_cache_get(&key).is_none(), "awalnya RAM kosong");

        let res = img_handler(
            Query(ImgQuery {
                u: url.to_string(),
                w: Some(640),
                tier: None,
            }),
            HeaderMap::new(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/webp"
        );
        let hit = hot_cache_get(&key).expect("disk hit harus dipromosikan ke RAM");
        assert_eq!(hit.mime, "image/webp");
        assert_eq!(hit.bytes.as_ref(), bytes.as_slice());

        // Permintaan kedua harus benar-benar dari RAM.
        let res2 = img_handler(
            Query(ImgQuery {
                u: url.to_string(),
                w: Some(640),
                tier: None,
            }),
            HeaderMap::new(),
        )
        .await;
        assert_eq!(res2.headers()["x-img-cache-ram"], "1");
        let _ = std::fs::remove_file(&path);
        hot_cache_clear();
    }

    #[test]
    fn hot_cache_evict_sampai_batas_keras_32mb() {
        hot_cache_clear();
        let item_len = 4 * 1024 * 1024;
        let payload = bytes::Bytes::from(vec![3u8; item_len]);
        for i in 0..10 {
            hot_cache_put(&format!("bulk-{i}"), payload.clone(), "image/webp", "\"bulk\"");
        }
        assert!(hot_cache_total_bytes() <= hot_cache_cap_bytes());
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

    /// Zero-CPU WebP passthrough: sw=720, target_w=640 (downscale ringan ≤160),
    /// file ≤768 KB → byte identik, tanpa decode/encode, dimensi tetap direkam.
    #[test]
    fn webp_passthrough_downscale_ringan_tanpa_reencode() {
        let url = "https://x/komikindo-strip-720.webp";
        let img = image::RgbImage::from_fn(720, 960, |x, y| {
            image::Rgb([(x % 251) as u8, (y % 233) as u8, ((x + y) % 199) as u8])
        });
        let src = webp::Encoder::from_rgb(img.as_raw(), 720, 960)
            .encode(90.0)
            .to_vec();
        assert!(src.len() <= 768_000);
        let out = resize_encode(&src, 640, url).expect("passthrough");
        assert_eq!(out, src, "720→640 harus zero-CPU passthrough byte identik");
        assert_eq!(known_orig_dims(url), Some((720, 960)));
    }

    /// Downscale besar (>160 px) TIDAK boleh passthrough.
    #[test]
    fn webp_downscale_besar_harus_resize() {
        let url = "https://x/komikindo-big-downscale.webp";
        let img = image::RgbImage::from_pixel(900, 1200, image::Rgb([90, 80, 70]));
        let src = webp::Encoder::from_rgb(img.as_raw(), 900, 1200)
            .encode(75.0)
            .to_vec();
        let out = resize_encode(&src, 640, url).expect("resize");
        assert_ne!(out, src, "sw=900 > target 640+160 harus resize");
        assert_eq!(image::load_from_memory(&out).unwrap().width(), 640);
    }

    #[test]
    fn komikindo_referer_mencakup_cdn_dan_media_rotate() {
        let expected = Some("https://komikindo.ch/");
        for url in [
            "https://komikindo.ch/wp-content/uploads/a.webp",
            "https://www.komikindo.ch/x.webp",
            "https://bukansiapasiapa.lol/media/ch/01.webp",
            "https://amatipolanyatirudesainnya.lol/media/ch/02.webp",
            "https://lms.imgsvr.my.id/media/ch/03.webp",
            // allowed /media/ rotating host (mis. ss.*.asia dari adapter)
            "https://bukansiapasiapa.lol/media/01.webp",
        ] {
            assert_eq!(komikindo_referer(url), expected, "referer untuk {url}");
        }
        assert_eq!(komikindo_referer("https://evil.example.com/media/a.webp"), None);
        assert_eq!(komikindo_referer("https://img.komiku.org/01.webp"), None);
        assert_eq!(
            referer_for_attempt("https://evil.example.com/media/a.webp", 0, StatusCode::FORBIDDEN).as_deref(),
            Some("https://komikindo.ch/"),
            "fallback 403 /media/ harus mencoba referer komikindo lebih dulu"
        );
    }

    #[test]
    fn headstart_skip_host_cdn_langsung() {
        assert!(is_direct_cdn_host_for_headstart(
            "https://direct-stor.berkasdrive.com/ch/01.webp"
        ));
        assert!(is_direct_cdn_host_for_headstart("https://img.komiku.org/01.webp"));
        assert!(!is_direct_cdn_host_for_headstart(
            "https://bukansiapasiapa.lol/media/01.webp"
        ));
        assert!(is_direct_cdn_host_for_headstart(
            "https://cdn.jsdelivr.net/npm/pkg@1/img.webp"
        ));
        assert!(is_direct_cdn_host_for_headstart(
            "https://v2.yuucdn.net/01.webp"
        ));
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

    /// QA (ulw-qa, diperbarui): passthrough JPEG hanya untuk yang RINGKAS
    /// (<= 260 KB). JPEG besar harus tetap di-decode + re-encode ke WebP,
    /// supaya passthrough tidak jadi false-positive yang memboroskan bandwidth.
    #[test]
    fn jpeg_besar_tidak_passthrough() {
        let mut state: u32 = 0x9e37_79b9;
        let img = image::RgbImage::from_fn(720, 960, |_x, _y| {
            // Noise deterministik supaya JPEG tidak terkompresi rapat.
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            let b = state.to_le_bytes();
            image::Rgb([b[0], b[1], b[2]])
        });
        let mut src = Vec::new();
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut src), image::ImageFormat::Jpeg)
            .unwrap();
        assert!(
            src.len() > 260_000,
            "fixture harus melewati batas passthrough: {}",
            src.len()
        );
        let out = resize_encode(&src, 900, "https://x/qa-jpeg.webp").expect("encode");
        // hasil harus WebP (bukan byte JPEG asli), dan harus lebih kecil.
        assert_eq!(
            sniff_type(&out),
            "image/webp",
            "JPEG >260KB harus re-encode ke WebP"
        );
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
    fn host_gate_per_host_permit_dan_terpisah() {
        let a = host_gate("cdn-a.contoh.test");
        let b = host_gate("cdn-b.contoh.test");
        assert!(!std::sync::Arc::ptr_eq(&a, &b));
        assert_eq!(a.available_permits(), host_gate_permits());
        assert!(std::sync::Arc::ptr_eq(&a, &host_gate("CDN-A.CONTOH.TEST")));
    }

    #[test]
    fn host_gate_permits_clamp_dan_default() {
        assert_eq!(parse_host_gate_permits(None), 8);
        assert_eq!(parse_host_gate_permits(Some("")), 8);
        assert_eq!(parse_host_gate_permits(Some("bukan-angka")), 8);
        assert_eq!(parse_host_gate_permits(Some("1")), 2);
        assert_eq!(parse_host_gate_permits(Some("4")), 4);
        assert_eq!(parse_host_gate_permits(Some("8")), 8);
        assert_eq!(parse_host_gate_permits(Some("32")), 16);
    }

    #[test]
    fn mgkomik_referer_dan_doh_komikindo_terjaga() {
        assert_eq!(
            mgkomik_referer("https://id.mgkomik.cc/cover.webp"),
            Some("https://web1.mgkomik.cc/")
        );
        assert_eq!(
            mgkomik_referer("https://static1.mgis.my.id/ch/1/01.jpg"),
            Some("https://web1.mgkomik.cc/")
        );
        assert_eq!(mgkomik_referer("https://img.komiku.org/01.jpg"), None);

        assert!(is_komikindo_host("https://komikindo.ch/wp-content/uploads/a.jpg"));
        assert!(is_komikindo_host("https://www.komikindo.ch/wp-content/uploads/a.jpg"));
        assert!(!is_komikindo_host("https://komiku.id/a.jpg"));

        assert!(!is_public_doh_ip("127.0.0.1".parse().unwrap()));
        assert!(!is_public_doh_ip("10.0.0.1".parse().unwrap()));
        assert!(!is_public_doh_ip("100.64.0.1".parse().unwrap()));
        assert!(is_public_doh_ip("104.21.1.1".parse().unwrap()));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn get_or_fetch_raw_single_flight_hits_once() {
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_w = hits.clone();
        let rgb = image::RgbImage::from_pixel(32, 32, image::Rgb([120, 140, 160]));
        let webp_bytes = webp::Encoder::from_rgb(rgb.as_raw(), 32, 32).encode(75.0).to_vec();
        let body_bytes = webp_bytes.clone();

        let server = axum::Router::new().route(
            "/sf.webp",
            axum::routing::get(move || {
                let hits = hits_w.clone();
                let body = body_bytes.clone();
                async move {
                    hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    ([(header::CONTENT_TYPE, "image/webp")], body)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        let url = format!("http://{addr}/sf.webp");
        let raw_path = raw_cache_path(&sha1_hex(&url));
        let _ = std::fs::remove_file(&raw_path);

        let mut futs = Vec::new();
        for _ in 0..4 {
            let u = url.clone();
            futs.push(tokio::spawn(async move { get_or_fetch_raw(&u).await }));
        }
        for f in futs {
            let got = f.await.unwrap().expect("get_or_fetch_raw harus sukses");
            assert_eq!(got, webp_bytes);
        }
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(
            raw_path.exists(),
            "raw cache harus sudah selesai ditulis sebelum lock dilepas"
        );
        assert_flight_finished(&RAW_FLIGHTS, &raw_cache_key(&url));
        let _ = std::fs::remove_file(&raw_path);
        task.abort();
    }
}
