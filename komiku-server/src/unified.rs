//! Route `/api/unified/*` — pembungkus tipis `komik-core` (4 sumber manga:
//! komiku/mangaku/shinigami/kiryuu) untuk frontend. Route Komiku existing
//! (`/api/*` lain) TIDAK disentuh — file ini hanya menambah.
//!
//! Kontrak JSON (frontend + CLI memakai bentuk yang sama):
//! - GET /api/unified/search?q=&page= -> {items:[MangaOut], failed_sources:[string]}
//! - GET /api/unified/popular?page=   -> sama
//! - GET /api/unified/latest?page=    -> sama
//! - GET /api/unified/genres          -> {items:[{slug,name,sources:[string]}]}
//! - GET /api/unified/series/{handle} -> {manga:MangaOut, chapters:[ChapterRow],
//!   source:string, representative_source:string|null, failed_sources:[string],
//!   from_cache:bool}
//!   `representative_source` = sumber dengan chapter numerik utama terbesar
//!   (tie-break SOURCE_PRIORITY); null kalau tak ada chapter numerik.
//!   PENGECUALIAN `?source=<id>`: proyeksi menyetel `representative_source`
//!   ke `<id>` itu sendiri (bukan pemenang union), karena `chapters` yang
//!   dikirim juga milik sumber itu — kalau tidak, klien menampilkan "terbaru
//!   dari <sumber lain>" untuk daftar chapter yang bukan miliknya.
//!   `failed_sources` TIDAK berubah oleh proyeksi: selalu kegagalan union.
//!   `available_sources` = daftar sumber yang sudah masuk union (minimal 1
//!   sumber primary saat Fase-1 `pending`, lengkap setelah merge latar):
//!   [{source,label,handle,chapters_count,last_chapter,updated_at}],
//!   urut last_chapter numerik desc + tie-break SOURCE_PRIORITY.
//!   CATATAN `from_cache`: hanya melacak cache DETAIL PRIMARY.
//!   dari sumber lain punya cache sendiri (kunci "series-union:{title_key}")
//!   yang status hit-nya tidak diekspos — jadi `from_cache:true` tak
//!   menjamin seluruh respons dari cache, dan `false` tak berarti seluruh
//!   respons fresh. Jangan pakai field ini sebagai proxy efektivitas cache
//!   tanpa memakai `failed_sources` juga.
//!   handle = "sumber:native_id" (URL-encoded oleh klien, mis. "komiku%3A6426")
//!   `chapters` = UNION lintas sumber: semua episode dari semua sumber yang
//!   punya series dengan judul sama (episode eksklusif sumber lain ikut).
//!   Tiap ChapterRow += `source` + `handle` (sumber + handle series PEMILIK
//!   chapter itu, bisa beda dari sumber manga primary).
//! - GET /api/unified/chapter/{handle}/{number}
//!   -> {title, number, source, images:[url],
//!   prev:{number,source,handle}|null, next:{...}|null,
//!   switched_from: sumber|null, note: string|null}
//!   (fallback lintas sumber: kalau chapter tidak ada di sumber handle, core
//!   ambil dari sumber lain berjudul sama — cross-source chapter fallback)
//! - GET /api/unified/series/{handle}?last_source=kiryuu (opsional)
//!   -> sumber terakhir dibaca dicoba LEBIH DULU (sticky source)
//! - GET /api/unified/series/{handle}?source=mgkomik (opsional)
//!   -> `chapters` diproyeksikan ke sumber itu; `available_sources` TETAP
//!   lengkap. Kosong / "auto" / "semua" = union default.
//! - GET /api/unified/chapter-map?title_key=&number=
//!   -> {title_key, number, matches:[{source,handle,number,chapter_id}]}
//!   CACHE-ONLY (tanpa fan-out upstream): 400 jika parameter kosong, 404
//!   jika title_key belum ada di union series cache.
//! - GET /api/unified/img-dims?u=<url> (alias `url=`)
//!   -> 200 {w,h} | 404 {error:"dimensi belum tersedia"} | 403 (host tak
//!   diizinkan / URL > 2048) | 400 (param kosong). Sumber: cache /img.
//! - GET /api/unified/health
//!   -> {total, healthy, checked_at_ms,
//!   sources:[{source,label,ok,latency_ms,error}]}
//!   Liveness PER SUMBER, bukan liveness server: SELALU 200 selama ada
//!   baris (sumber mati = DATA, bukan galat). `label` dipetakan sisi SERVER;
//!   probe jalan lewat `komik_core::probe` (kiryuu = Cloudflare DoH internal).
//!   Di-cache dengan stale-while-revalidate (TTL 30 detik, single-flight) —
//!   lihat tradeoff di doc `u_health`; `checked_at_ms` tetap waktu probe
//!   ASLI, bukan waktu cache hit. `?force=1` = probe inline (tombol refresh).
//!
//! Model core (model.rs) sengaja tanpa Serialize, jadi bentuk keluar dibentuk
//! via DTO di file ini — file core tidak diubah. Aggregator core sudah punya
//! timeout per sumber + cache memory TTL 10 menit; di sini hanya dipakai.

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures::Stream;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use komik_core::adapters::all_sources;
use komik_core::aggregator::{Aggregator, SortMode};
use komik_core::cache::Cache;
use komik_core::model::{title_key, Manga, SourceId};
use komik_core::source::Source;

use crate::downloads::{self, DownloadEntry, DownloadJobQueue, DownloadStore, PdfMeta};
use crate::pdf;
use crate::routes::{AppError, Res};
use crate::user::{require_user, users_dir};

/// UA Android: adapter komiku/mangaku/shinigami WAJIB UA mobile (kalau tidak,
/// host balas halaman/error tanpa data). Adapter kiryuu membuat client
/// pinned DoH sendiri secara internal, jadi client ini cukup untuk 3 sumber.
pub(crate) const UA_MOBILE: &str = "Mozilla/5.0 (Linux; Android 13; SM-S908B) AppleWebKit/537.36 \
                          (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
/// Batas panjang daftar chapter yang di-fetch (dan di-cache core) supaya
/// navigasi prev/next tetap jalan untuk manga panjang (One Piece dst).
const SERIES_CHAPTER_LIMIT: u32 = 2000;

// ------------------------------------------------------------------ agregator

/// Batas total satu request unified yang punya fallback berurutan
/// (series/chapter). Fan-out daftar sudah dibatasi timeout per sumber;
/// angka ini mencegah fallback 4 sumber × 6 s menahan koneksi user ~24 s.
const UNIFIED_REQUEST_BUDGET: std::time::Duration = std::time::Duration::from_secs(15);

/// Direktori disk cache aggregator: env var `KOMIKU_CACHE_DIR` bila diset,
/// selain itu fallback `users_dir()/cache` (perilaku lama). Pemisahan ini
/// supaya cache (data turunan yang boleh hilang) bisa dipindah ke volume
/// lain dari data user (`index/`, `downloads/`).
pub(crate) fn aggregator_cache_dir() -> std::path::PathBuf {
    resolve_cache_dir(std::env::var("KOMIKU_CACHE_DIR").ok().as_deref())
}

/// Resolver MURNI (dapat diuji tanpa mengubah env proses): env diset
/// (bahkan hanya spasi) -> dipakai; kosong/tak diset -> fallback lama.
fn resolve_cache_dir(env: Option<&str>) -> std::path::PathBuf {
    match env.map(str::trim) {
        Some(v) if !v.is_empty() => std::path::PathBuf::from(v),
        _ => users_dir().join("cache"),
    }
}

/// Batas keras entri cache aggregator (LRU): key upstream tak terbatas
/// (search/series/chapter per key), jadi cap mencegah memory tumbuh tanpa
/// batas pada server yang lama hidup. 4096 entri `serde_json::Value` ≈
/// puluhan MB paling jauh — jauh di bawah RSS 44 MB yang pernah diukur.
const AGGREGATOR_CACHE_MAX_ENTRIES: usize = 4096;

/// Bangun satu instance Aggregator (pola OnceCell seperti `api::CLIENT` —
/// client & cache dipakai bersama semua request).
///
/// Sumber dibungkus [`crate::resilience::ResilientSource`] supaya sumber yang
/// timeout tidak ditembak ulang setiap request (cache core sengaja tidak
/// menyimpan hasil yang sebagian gagal). Timeout per sumber 6 s, bukan 10 s
/// default core: satu sumber mati tidak boleh menahan request user lama.
fn build_aggregator() -> Aggregator {
    let client = reqwest::Client::builder()
        .user_agent(UA_MOBILE)
        .timeout(std::time::Duration::from_secs(
            2 * crate::resilience::SOURCE_TIMEOUT_SECS,
        ))
        .build()
        .unwrap_or_default();
    let sources = crate::resilience::ResilientSource::wrap_all(
        all_sources(client),
        crate::resilience::SOURCE_COOLDOWN,
        crate::resilience::SOURCE_INNER_TIMEOUT,
    );
    Aggregator::with_cache(
        sources,
        Cache::with_disk(
            komik_core::cache::DEFAULT_TTL,
            aggregator_cache_dir(),
        )
        .with_max_entries(AGGREGATOR_CACHE_MAX_ENTRIES),
    )
    .with_timeout(std::time::Duration::from_secs(
        crate::resilience::SOURCE_TIMEOUT_SECS,
    ))
    .with_speed_oracle(Arc::new(crate::resilience::stats::source_speed))
}

/// Interval proactive feed warmer: 4 menit < TTL cache 10 menit, supaya
/// halaman pertama popular/latest SELALU fresh (2–3 ms, 0 cold miss).
const FEED_WARMER_INTERVAL: Duration = Duration::from_secs(4 * 60);

/// Proactive Background Feed Warmer. Dipanggil sekali dari
/// `UnifiedState::new` saat Tokio runtime aktif. Tick pertama langsung
/// di-skip (cache sudah dihangatkan `warm_up` saat startup); setelah itu
/// setiap 4 menit segarkan halaman 1 `popular` + `latest` di background.
/// Fan-out tidak menahan request user — cache aggregator yang ditulis.
/// Yang dipegang task hanya `Arc<Aggregator>` (bukan `UnifiedState`), jadi
/// tidak ada siklus Arc dan task ikut berhenti saat runtime dimatikan.
fn spawn_feed_warmer(aggregator: Arc<Aggregator>) {
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(FEED_WARMER_INTERVAL);
        ticker.tick().await; // pertama langsung selesai (warm_up sudah jalan)
        loop {
            ticker.tick().await;
            let agg = aggregator.clone();
            tokio::spawn(async move {
                let (p, l) = tokio::join!(
                    agg.popular(1, 20, None, SortMode::Latest),
                    agg.latest(1, 20, None, SortMode::Latest)
                );
                tracing::debug!(
                    "feed warmer: popular {} item, latest {} item",
                    p.items.len(),
                    l.items.len()
                );
            });
        }
    });
}

/// State terpusat untuk semua handler `/api/unified/*`. Dulu tiap resource
/// (aggregator, cache, gerbang, semaphore, store) hidup sebagai OnceLock
/// statis — state bocor lintas test dan handler sulit diuji. Sekarang semua
/// dipegang di sini dan di-inject via axum `State` extractor.
pub struct UnifiedState {
    /// Aggregator BERSAMA proses ini (`Arc` supaya bisa dibagikan ke modul
    /// lain — mis. `notif` — tanpa menduplikasi circuit breaker/cache).
    pub aggregator: Arc<Aggregator>,
    pub search_cache: SearchCache,
    pub search_gate: tokio::sync::Mutex<()>,
    pub health_cache: tokio::sync::Mutex<Option<(std::time::Instant, HealthOut)>>,
    pub health_refresh_gate: tokio::sync::Mutex<()>,
    pub series_cache: std::sync::Mutex<SeriesCache>,
    pub series_gates: std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub series_fanout_permits: tokio::sync::Semaphore,
    pub similar_cache: std::sync::Mutex<SimilarCache>,
    pub similar_gates: std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Single-flight PER CHAPTER (`handle` + nomor ternormalisasi) untuk
    /// `/api/unified/chapter/*`. Terpisah dari `series_gates`: request chapter
    /// TIDAK boleh ikut mengantre di gerbang series (fan-out series jauh lebih
    /// mahal dan sudah punya semaphore sendiri).
    pub chapter_gates: ChapterGates,
    pub chapter_cache: std::sync::Mutex<ChapterCache>,
    pub synopsis_cache: std::sync::Mutex<std::collections::HashMap<String, Option<String>>>,
    pub image_client: reqwest::Client,
    pub download_store: anyhow::Result<Arc<DownloadStore>, String>,
    /// Antrian job unduhan PDF ASYNC (Gelombang 4): in-memory, dibagikan
    /// semua handler via `Arc`. Jalur sinkron `download-pdf` tidak menyentuh
    /// ini — 100% kompatibel dengan client lama.
    pub download_jobs: Arc<DownloadJobQueue>,
}

impl UnifiedState {
    pub fn new() -> Self {
        // Anti-pola: sekali init, tiap request baca dari state (bukan static).
        let download_store = DownloadStore::open(download_dir()).map_err(|e| {
            tracing::error!("store unduhan gagal dibuka: {e:#}");
            e.to_string()
        });
        let st = UnifiedState {
            aggregator: Arc::new(build_aggregator()),
            search_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            search_gate: tokio::sync::Mutex::new(()),
            health_cache: tokio::sync::Mutex::new(None),
            health_refresh_gate: tokio::sync::Mutex::new(()),
            series_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            series_gates: std::sync::Mutex::new(std::collections::HashMap::new()),
            series_fanout_permits: tokio::sync::Semaphore::new(3),
            similar_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            similar_gates: std::sync::Mutex::new(std::collections::HashMap::new()),
            chapter_gates: ChapterGates::default(),
            chapter_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            synopsis_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            image_client: reqwest::Client::builder()
                .user_agent(UA_MOBILE)
                .pool_idle_timeout(std::time::Duration::from_secs(90))
                .build()
                .unwrap_or_default(),
            download_store,
            download_jobs: Arc::new(DownloadJobQueue::new()),
        };
        // Sapu TTL store: spawn sekali (setiap proses bikin state sekali).
        // Hanya bila runtime tokio aktif (di luar runtime, mis. test sinkron,
        // tak perlu sapu — biar tidak panic).
        if let Ok(store) = st.download_store.as_ref() {
            if tokio::runtime::Handle::try_current().is_ok() {
                let store = store.clone();
                tokio::spawn(async move {
                    let mut ticker = tokio::time::interval(SWEEP_INTERVAL);
                    ticker.tick().await;
                    loop {
                        let n = store.sweep_expired().await;
                        if n > 0 {
                            tracing::info!("sweep unduhan: {n} entri kedaluwarsa dibuang");
                        }
                        ticker.tick().await;
                    }
                });
            }
        }
        // Proactive feed warmer: jaga popular/latest halaman 1 tetap fresh.
        // Task hanya memegang Arc<Aggregator> (sudah dimiliki state), jadi
        // tidak menahan UnifiedState dan tidak membentuk siklus Arc.
        spawn_feed_warmer(st.aggregator.clone());
        st
    }

    /// Aggregator BERSAMA untuk konsumen di luar handler unified — mis. scan
    /// notifikasi (`notif::notif_routes`). `Arc`-clone murah: request user dan
    /// scan notif lalu memakai SATU set circuit breaker `ResilientSource`
    /// (timeout/cooldown per sumber) dan statistik resiliensi yang sama,
    /// bukan dua instance yang menghitung gagal terpisah.
    pub fn shared_aggregator(&self) -> Arc<Aggregator> {
        Arc::clone(&self.aggregator)
    }
}

impl Default for UnifiedState {
    fn default() -> Self {
        Self::new()
    }
}

/// Pre-fetch health + feed latest/popular saat startup. Urutan sengaja:
/// health DULU dan sendirian — probe health adalah pintu pertama (poll
/// container/bench), jadi jangan berebut sumber dengan warm-up feed yang bisa
/// memperlambat request /health pertama. Setelah health, feed latest/popular
/// dipanaskan untuk user pertama (cache hit alih-alih fan-out dingin 2-5s).
/// Semua async & non-blocking — dipanggil via `tokio::spawn` dari main
/// supaya TIDAK menunda bind/`serve`.
pub async fn warm_up(state: std::sync::Arc<UnifiedState>) {
    let t0 = std::time::Instant::now();
    match probe_health_and_store(&state, HEALTH_CACHE_TTL).await {
        Ok(out) => tracing::info!(
            "warm-up health: {}/{} sehat dalam {:?}",
            out.healthy, out.total, t0.elapsed()
        ),
        Err(e) => tracing::warn!("warm-up health gagal: {e:#}"),
    }

    let (m, ()) = tokio::join!(
        async {
            let started = std::time::Instant::now();
            let latest = state.aggregator.latest(1, 20, None, SortMode::Latest).await;
            tracing::info!(
                "warm-up latest: {} item dalam {:?}",
                latest.items.len(),
                started.elapsed()
            );
            latest
        },
        async {
            let started = std::time::Instant::now();
            let popular = state.aggregator.popular(1, 20, None, SortMode::Latest).await;
            tracing::info!(
                "warm-up popular: {} item dalam {:?}",
                popular.items.len(),
                started.elapsed()
            );
        },
    );

    // Panaskan subset series top agar request series pertama user = cache hit.
    // Ambil handle dari hasil latest (segar) → kunci series_key(handle, None).
    // Ambil N kecil (8) supaya tidak menahan boot; kegagalan satu series
    // di-toleransi (cache tetap terisi untuk yang sukses).
    let handles: Vec<String> = m
        .items
        .iter()
        .filter_map(|it| {
            let h = it.handle();
            (!h.is_empty()).then_some(h)
        })
        .take(8)
        .collect();
    let t3 = std::time::Instant::now();
    let mut warmed = 0usize;
    for handle in handles {
        let key = series_key(&handle, None);
        // Hanya isi kalau belum ada cache segar (jangan timpa/duplikat).
        if let Some((CacheAge::Fresh, _)) = series_cache_read(&state.series_cache, &key) {
            continue;
        }
        let _permit = match state.series_fanout_permits.acquire().await {
            Ok(p) => p,
            Err(_) => break,
        };
        match compute_series(&state, &handle, None).await {
            Ok(out) => {
                series_cache_put(&state.series_cache, key, out);
                warmed += 1;
            }
            Err(_) => tracing::debug!("warm-up series {handle} gagal, dilewati"),
        }
    }
    tracing::info!("warm-up series: {warmed} handle dalam {:?}", t3.elapsed());
}

// ------------------------------------------------------------------ DTO

#[derive(serde::Serialize, Clone, PartialEq, Eq, Debug)]
pub struct GenreChipOut {
    pub id: String,
    pub name: String,
}

/// Kartu manga lintas sumber. Persis kontrak frontend.
///
/// `title_key` DITAMBAH (kontrak lane rak-buku): judul ternormalisasi supaya
/// web bisa bikin favorit/sejarah lintas sumber tanpa reimplement normalisasi
/// di JS.
#[derive(serde::Serialize, Clone)]
pub struct MangaOut {
    pub source: String,
    pub native_id: String,
    pub handle: String,
    pub title: String,
    pub title_key: String,
    pub cover_url: Option<String>,
    pub author: Option<String>,
    pub status: Option<String>,
    pub manga_type: Option<String>,
    pub rating: Option<String>,
    pub last_chapter: Option<String>,
    pub updated_at: Option<i64>,
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synopsis: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub genre: Vec<GenreChipOut>,
}

impl From<&Manga> for MangaOut {
    fn from(m: &Manga) -> Self {
        // Allowlist dinamis (hosts.rs): cover dari adapter (feed/search/
        // series) boleh mendaftar host-nya sendiri — CDN Komikindo yang
        // berputar tidak butuh edit kode. Validasi ketat ada di sisi register.
        if let Some(u) = m.cover_url.as_deref() {
            crate::hosts::register_trusted_image_url(u);
        }
        MangaOut {
            source: m.source.as_str().to_string(),
            native_id: m.native_id.clone(),
            handle: m.handle(),
            title: m.title.clone(),
            title_key: m.title_key.clone(),
            cover_url: m.cover_url.clone(),
            author: m.author.clone(),
            status: m.status.clone(),
            manga_type: m.manga_type.clone(),
            rating: m.rating.clone(),
            last_chapter: m.last_chapter.clone(),
            updated_at: m.updated_at,
            url: m.url.clone(),
            // Sinopsis dari union (fallback metadata lintas sumber); biasanya
            // None — diisi `build_series_json` dari fetch khusus komiku atau
            // union.
            synopsis: m.synopsis.clone(),
            genre: Vec::new(),
        }
    }
}

/// Baris daftar chapter di respons series (urut sesuai sumber: terbaru dulu).
///
/// `source` + `handle` (DITAMBAH, lane union chapter): chapter bisa datang
/// dari sumber BERBEDA dari manga primary, jadi client perlu tahu handle
/// series di sumber pemilik chapter itu untuk membacanya.
#[derive(serde::Serialize)]
pub struct ChapterRow {
    pub number: String,
    pub title: String,
    pub native_id: String,
    pub updated_at: Option<i64>,
    /// Sumber yang benar-benar punya chapter ini.
    pub source: String,
    /// Handle series di sumber itu ("shinigami:3b1eab91").
    pub handle: String,
}

impl From<&komik_core::union::MergedChapter> for ChapterRow {
    fn from(c: &komik_core::union::MergedChapter) -> Self {
        ChapterRow {
            number: c.number.clone(),
            title: c.title.clone(),
            native_id: c.native_id.clone(),
            updated_at: c.updated_at,
            source: c.source.as_str().to_string(),
            handle: c.handle.clone(),
        }
    }
}

/// Baris sumber yang tersedia untuk series (Progressive Manual Source Pick
/// List). Field mengikuti kontrak frontend: `source`, `label`, `handle`,
/// `chapters_count`, `last_chapter`, `updated_at`.
#[derive(serde::Serialize, Clone, PartialEq, Eq, Debug)]
pub struct AvailableSourceOut {
    pub source: String,
    pub label: String,
    /// Handle kanonik series di sumber itu ("mgkomik:the-villain-of-destiny").
    pub handle: String,
    pub chapters_count: usize,
    /// Nomor numerik tertinggi sumber (atau chapter pertama jika non-numerik).
    pub last_chapter: Option<String>,
    /// Timestamp terbaru (epoch ms) dari chapter sumber.
    pub updated_at: Option<i64>,
}

/// Respons daftar merged lintas sumber + laporan partial failure.
#[derive(serde::Serialize, Clone)]
pub struct ListOut {
    pub items: Vec<MangaOut>,
    pub failed_sources: Vec<String>,
    pub from_cache: bool,
    /// Jumlah sumber yang digabung server pada panggilan ini. Dikirim supaya
    /// client TIDAK perlu hardcode `TOTAL_SOURCES = 4` — tambah sumber ke-5
    /// di Rust dan chip "n/m sumber gagal" di web tetap benar.
    pub sources_total: usize,
    /// Berapa sumber yang berhasil. `failed_sources.len()` + ini = total.
    pub sources_ok: usize,
    /// Apakah masih ada item berikutnya setelah `limit` yang diminta.
    /// Server yang menghitung (bukan `items.len() < 20` di client — itu
    /// patah kalau limit != 20). Dikirim supaya tombol "Berikutnya" mati
    /// hanya ketika memang sudah habis.
    #[serde(default)]
    pub has_more: bool,
    /// Sumber yang BELUM selesai saat respons ini dikirim (mode dua fase).
    /// Kosong = semua sumber sudah dilaporkan. Client boleh memanggil ulang
    /// dengan kunci sama; hasil lengkap biasanya sudah ada di cache.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending: Vec<String>,
}

impl From<komik_core::aggregator::Merged<Manga>> for ListOut {
    fn from(m: komik_core::aggregator::Merged<Manga>) -> Self {
        ListOut {
            pending: Vec::new(),
            items: m.items.iter().map(MangaOut::from).collect(),
            failed_sources: m
                .failures
                .iter()
                .map(|(s, _)| s.as_str().to_string())
                .collect(),
            from_cache: m.from_cache,
            sources_total: m.sources_total,
            sources_ok: m.sources_ok,
            has_more: false,
        }
    }
}

// ------------------------------------------------------------------ handler lintas sumber

#[derive(Deserialize)]
pub struct ListQuery {
    page: Option<u32>,
    /// batas jumlah item (default 20; 0 = tanpa batas)
    limit: Option<u32>,
    /// filter sumber tunggal (komiku|mangaku|shinigami|kiryuu); kosong = semua
    source: Option<String>,
    /// mode urutan: latest|rating|trending (default latest)
    sort: Option<String>,
}

/// Query `GET /api/unified/catalogue` — katalog (bukan search) + filter
/// tipe/status/genre. TIDAK ada `q` (catalogue = jelajah, bukan pencarian).
#[derive(Deserialize)]
pub struct CatalogueQuery {
    page: Option<u32>,
    limit: Option<u32>,
    tipe: Option<String>,
    status: Option<String>,
    /// slug/nama genre dari union `/genres`. SUMBER HANYA MENYARING SEBAGIAN:
    /// lihat `genre_coverage` — setiap respons membawa laporan jujur.
    genre: Option<String>,
    /// filter sumber tunggal; kosong = semua
    source: Option<String>,
    /// mode urutan: latest|rating|trending (default latest)
    sort: Option<String>,
    /// minimal chapter (0/absent = tanpa filter, >5000 di-clamp ke 5000)
    min_ch: Option<u32>,
}

#[derive(Deserialize)]
pub struct SearchQuery {
    q: Option<String>,
    page: Option<u32>,
    /// batas jumlah item (default 20; 0 = tanpa batas)
    limit: Option<u32>,
    /// filter tipe server-side (Manga|Manhwa|Manhua, case-insensitive)
    tipe: Option<String>,
    /// filter status server-side (Ongoing|Completed, case-insensitive)
    status: Option<String>,
    /// filter genre server-side — slug/nama dari union `/genres`. Aktif:
    /// diteruskan ke tiap adapter lewat `search_in_genre`.
    genre: Option<String>,
    /// filter sumber tunggal; kosong = semua
    source: Option<String>,
    /// mode urutan: latest|rating|trending (default latest)
    sort: Option<String>,
    /// minimal chapter (0/absent = tanpa filter, >5000 di-clamp ke 5000)
    min_ch: Option<u32>,
}

/// Normalisasi param `?source=`: trim, kosong / tak dikenal -> None (semua).
fn norm_source(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|s| !s.is_empty())
}

/// Filter tipe/status SERVER-SIDE (setelah merge 4 sumber). Fungsi murni
/// (tanpa I/O) supaya bisa diuji tanpa jaringan.
///
/// - Kedua filter `None` = tidak memfilter (katalog polos).
/// - Item tanpa `manga_type`/`status` (None) GUGUR kalau filter itu aktif —
///   jangan pura-pura cocok; web lane pakai chip sebagai tanda ketersediaan.
/// - Perbandingan case-insensitive di nilai (mis. "MANHWA" == "Manhwa").
fn match_filters(m: &Manga, tipe: Option<&str>, status: Option<&str>) -> bool {
    let eq_ci = |field: &Option<String>, want: Option<&str>| match want {
        Some(w) => field.as_deref().is_some_and(|v| v.eq_ignore_ascii_case(w)),
        None => true,
    };
    eq_ci(&m.manga_type, tipe) && eq_ci(&m.status, status)
}

/// Ambil angka chapter pertama dari teks bebas ("Ch. 170", "170.5", "170").
/// Murni, tanpa I/O. Koma desimal lebih dari satu membuat parsing gagal ->
/// None, sesuai aturan "jangan pura-pura tahu".
fn parse_chapter_num(raw: Option<&str>) -> Option<f64> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    let num_str: String = s
        .chars()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    num_str.parse::<f64>().ok()
}

/// Akumulator internal untuk [`build_available_sources`].
#[derive(Default)]
struct AvailableSourceAcc {
    handle: String,
    count: usize,
    best_numeric: Option<String>,
    first_number: Option<String>,
    updated_at: Option<i64>,
    /// Nomor chapter per sumber (dipakai `effective_source_ceilings` supaya
    /// peringkat sumber memakai guard outlier yang SAMA dengan reader).
    numbers: Vec<String>,
}

/// Bangun `available_sources` dari baris chapter (tuple: source, handle,
/// number, updated_at). Murni — dipakai baik dari `ChapterRow` maupun dari
/// JSON cache lama yang belum punya field ini.
fn available_sources_from_rows<'a, I>(rows: I) -> Vec<AvailableSourceOut>
where
    I: IntoIterator<Item = (&'a str, &'a str, &'a str, Option<i64>)>,
{
    let mut acc: std::collections::BTreeMap<String, AvailableSourceAcc> =
        std::collections::BTreeMap::new();

    for (source, handle, number, updated) in rows {
        if source.trim().is_empty() {
            continue;
        }
        let e = acc.entry(source.to_string()).or_insert_with(|| AvailableSourceAcc {
            handle: handle.to_string(),
            first_number: (!number.trim().is_empty()).then(|| number.to_string()),
            ..Default::default()
        });
        e.count += 1;
        e.numbers.push(number.to_string());
        if e.handle.is_empty() && !handle.is_empty() {
            e.handle = handle.to_string();
        }
        if parse_chapter_num(Some(number)).is_some() {
            let better = match e.best_numeric.as_deref() {
                None => true,
                Some(cur) => {
                    komik_core::union::cmp_chapter_number(number, cur)
                        == std::cmp::Ordering::Greater
                }
            };
            if better {
                e.best_numeric = Some(number.to_string());
            }
        }
        if let Some(ts) = updated {
            e.updated_at = Some(e.updated_at.map_or(ts, |old| old.max(ts)));
        }
    }

    let ranked = acc
        .into_iter()
        .map(|(source, e)| {
            let last_chapter = e.best_numeric.or(e.first_number);
            let oracle: komik_core::speed::SourceSpeedOracle =
                Arc::new(crate::resilience::stats::source_speed);
            let speed_rank = komik_core::speed::source_speed_rank(&source, Some(&oracle));
            (
                source.clone(),
                e.numbers,
                speed_rank,
                AvailableSourceOut {
                    label: source_label(&source),
                    source,
                    handle: e.handle,
                    chapters_count: e.count,
                    last_chapter,
                    updated_at: e.updated_at,
                },
            )
        })
        .collect::<Vec<_>>();
    // Pakai ceiling EFEKTIF yang sama dengan reader: spike bogus (mis.
    // 26596 vs 280) diredam supaya urutan sumber di halaman series tidak
    // bertentangan dengan routing chapter.
    let lists = ranked
        .iter()
        .map(|(source, numbers, _, _)| komik_core::union::SourceChapterList {
            source: SourceId::from(source.as_str()),
            handle: String::new(),
            chapters: numbers
                .iter()
                .map(|number| komik_core::model::Chapter {
                    source: SourceId::from(source.as_str()),
                    native_id: String::new(),
                    title: String::new(),
                    number: number.clone(),
                    updated_at: None,
                    url: None,
                })
                .collect(),
            manga: None,
        })
        .collect::<Vec<_>>();
    let ceilings = komik_core::union::effective_source_ceilings(&lists)
        .into_iter()
        .map(|(sid, ceiling)| (sid.as_str().to_string(), ceiling.to_string()))
        .collect::<std::collections::HashMap<_, _>>();
    let mut ranked = ranked
        .into_iter()
        .map(|(source, _numbers, speed_rank, row)| (ceilings.get(&source).cloned(), speed_rank, row))
        .collect::<Vec<_>>();
    ranked.sort_by(|a, b| {
        // Ceiling efektif tertinggi tetap menang; kecepatan hanya tie-break
        // saat ceiling numeriknya sama.
        match (&a.0, &b.0) {
            (Some(x), Some(y)) => {
                komik_core::union::cmp_chapter_number(y, x)
                    .then(a.1.cmp(&b.1))
            }
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a.1.cmp(&b.1),
        }
    });
    ranked.into_iter().map(|(_, _, row)| row).collect()
}

/// Shortcut dari chapter UNION yang sudah dikonversi ke `ChapterRow`.
fn build_available_sources(chapters: &[ChapterRow]) -> Vec<AvailableSourceOut> {
    available_sources_from_rows(
        chapters
            .iter()
            .map(|c| (c.source.as_str(), c.handle.as_str(), c.number.as_str(), c.updated_at)),
    )
}

/// 0/absent = tanpa filter; nilai di atas batas di-clamp (kunci cache tetap
/// terikat, tidak meledak dengan URL buatan).
fn norm_min_ch(raw: Option<u32>) -> u32 {
    raw.unwrap_or(0).min(5000)
}

/// Batas fan-out internal: core `search`/`list` SUDAH merge+dedup 4 sumber;
/// di sini kita ambil lebih banyak dari yang ditampilkan supaya filter
/// tipe/status + rank relevansi bisa jalan pada set yang cukup (kalau hanya
/// sebesar `limit`, filter bisa menyisakan sangat sedikit). Murni konstanta
/// internal — `limit` respons tetap menghormati parameter client.
const FILTER_FANOUT_CAP: u32 = 240;

/// Urutkan dan saring noise pada hasil pencarian. Seluruh logika scoring
/// (tier Exact/Phrase/AllTokens/Partial, batas kata), filter kanonik
/// (multi-kata buang Partial/NoMatch; fallback typo pertahankan semua), dan
/// tie-break (recency desc + `SOURCE_PRIORITY`) kini tinggal DI CORE:
/// `komik_core::rank::rank_search_results` — satu sumber kebenaran yang diuji
/// golden-snapshot di core, bukan duplikat di sini.
fn rank_and_filter_search_results(items: Vec<Manga>, query: &str) -> Vec<Manga> {
    komik_core::rank::rank_search_results(items, query)
}

/// Paketkan hasil ke `ListOut` SETELAH rank (kalau ada kueri) + filter
/// tipe/status, lalu potong ke `limit` yang diminta client. `max` = cap
/// hilang: `None` = "semua yang lolos". Jumlah item yang dikembalikan JUJUR
/// terhadap filter (bukan jumlah pra-filter).
fn list_out_filtered(
    merged: komik_core::aggregator::Merged<Manga>,
    query: Option<&str>,
    tipe: Option<&str>,
    status: Option<&str>,
    min_ch: u32,
    sort: SortMode,
    max: Option<usize>,
) -> ListOut {
    // Jumlah item SEBELUM filter relevansi. Dipakai untuk `has_more`: setelah
    // filter relevansi membuang noise/NoMatch, `items.len()` menyusut dan halaman bisa
    // terlihat "terakhir" padahal upstream masih punya halaman berikutnya
    // (terukur: "one piece" hal.1 = 27 item mentah -> 15 relevan; tanpa ini
    // tombol "Berikutnya" mati di halaman 1 dan hal.2 tak pernah terjangkau).
    let pre_filter_len = merged.items.len();
    // Query kosong = no-op (urut recency dari core).
    // Sort diterapkan SETELAH rank relevansi supaya `?sort=rating` tidak
    // ditimpa urutan tier relevansi.
    let items: Vec<Manga> = match query {
        Some(q) => rank_and_filter_search_results(merged.items, q),
        None => merged.items,
    }
    .into_iter()
    .filter(|m| {
        match_filters(m, tipe, status)
            && (min_ch == 0
                || parse_chapter_num(m.last_chapter.as_deref())
                    .is_some_and(|n| n >= min_ch as f64))
    })
    .collect();
    let items = komik_core::aggregator::apply_sort(items, sort);
    let mut out = ListOut::from(komik_core::aggregator::Merged { items, ..merged });
    if let Some(max) = max {
        // Heuristik standar infinite-scroll: halaman penuh (=limit) berarti
        // kemungkinan besar masih ada isi. Bukan kebenaran mutlak (server
        // over-fetch bisa membuat halaman terakhir tetap penuh), tapi jauh
        // lebih baik daripada membandingkan dengan konstanta ajaib di client.
        //
        // Diukur dari jumlah SEBELUM filter relevansi, supaya pembuangan
        // NoMatch tidak memalsukan "sudah habis".
        out.has_more = pre_filter_len.max(out.items.len()) >= max;
        out.items.truncate(max);
    }
    out
}

// ------------------------------------------------------- cache pencarian (SWR)

/// TTL hasil pencarian. Cukup pendek: katalog sumber berubah lambat, tapi
/// query yang sama berulang (klik chip, back/forward, retry) tak perlu
/// menembak upstream 3-4 detik lagi. Diukur: cold 3.6 s, cache-hit 0.005 s.
/// Deadline fase 1 pencarian dua fase. Sumber yang belum selesai dalam
/// waktu ini dilaporkan lewat `pending` dan diselesaikan di background.
/// 1.5 s: di atas latensi shinigami (~1 s) dan komiku (~1.6 s) yang
/// memberi mayoritas item; mangaku (~3.2 s) & kiryuu (~2.8 s) menunggu
/// fase 2. Diukur: sumber cepat selesai <1.6 s (lihat [perf] log).
const SEARCH_PHASE1_MILLIS: u64 = 1500;

const SEARCH_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(120);
/// Batas jumlah query yang disimpan (LRU kasar: buang yang paling lama dipakai
/// saat penuh). Pencarian = kunci tak terbatas, jadi cap wajib.
///
/// 512 (bukan 128): filter `tipe`/`status` kini ikut jadi bagian kunci, jadi
/// satu kueri populer melahirkan matriks kombinasi (tipe × status × sort ×
/// page). Cap kecil membuat entri panas saling mengusir (thrash) dan setiap
/// klik chip kembali menembak upstream 3-4 s.
const SEARCH_CACHE_MAX: usize = 512;

type SearchCache = std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, ListOut)>>;

/// Normalisasi nilai filter: trim + lowercase ASCII, kosong -> None.
/// Dipakai BAIK oleh kunci cache maupun oleh filter aktual, supaya
/// `?tipe= Novel ` dan `?tipe=novel` pasti menunjuk hasil yang sama.
fn norm_filter_opt(v: Option<&str>) -> Option<String> {
    v.map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
}

/// Bentuk string normalisasi filter untuk KUNCI cache (None -> "").
fn norm_filter_key(v: Option<&str>) -> String {
    norm_filter_opt(v).unwrap_or_default()
}

/// Kunci cache pencarian. SEMUA parameter yang mengubah hasil WAJIB masuk
/// kunci — kalau tidak, respons satu filter disajikan untuk filter lain
/// (cache poisoning). Itu termasuk `tipe` & `status` yang difilter
/// server-side di `list_out_filtered`.
///
/// 9 argumen posisional: sengaja. Mengelompokkannya jadi struct hanya
/// menambah lapisan tanpa manfaat — fungsi ini murni (tanpa I/O, tanpa state)
/// dan setiap parameter adalah bagian kunci cache yang berbeda.
#[allow(clippy::too_many_arguments)]
fn search_key(
    query: &str,
    genre: Option<&str>,
    page: u32,
    limit: u32,
    source: Option<&str>,
    sort: SortMode,
    min_ch: u32,
    tipe: Option<&str>,
    status: Option<&str>,
) -> String {
    format!(
        "{query}\u{1}{}\u{1}{page}\u{1}{limit}\u{1}{}\u{1}{}\u{1}{min_ch}\u{1}{}\u{1}{}",
        genre.unwrap_or(""),
        source.unwrap_or("*"),
        sort.as_str(),
        norm_filter_key(tipe),
        norm_filter_key(status)
    )
}

/// Ambil hasil dari cache kalau masih segar. `None` = harus fetch upstream.
/// Setiap baca tercatat di `/api/stats` (`caches.search`): entri absen ATAU
/// kedaluwarsa keduanya = miss (keduanya memaksa fetch).
fn search_cache_get(cache: &SearchCache, key: &str) -> Option<ListOut> {
    let hit = (|| {
        let guard = cache.lock().ok()?;
        let (at, out) = guard.get(key)?;
        if at.elapsed() < SEARCH_CACHE_TTL {
            Some(out.clone())
        } else {
            None
        }
    })();
    crate::resilience::stats::record_cache("search", hit.is_some());
    hit
}

fn search_cache_put(cache: &SearchCache, key: String, out: ListOut) {
    if let Ok(mut guard) = cache.lock() {
        // Cap kasar: buang satu entri paling tua kalau sudah penuh. HashMap
        // tak berurutan, jadi cari min-by-instant (N = SEARCH_CACHE_MAX, murah).
        if guard.len() >= SEARCH_CACHE_MAX && !guard.contains_key(&key) {
            if let Some(old) = guard
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&old);
            }
        }
        guard.insert(key, (std::time::Instant::now(), out));
    }
}

async fn u_search(
    State(state): State<Arc<crate::routes::AppState>>,
    Query(q): Query<SearchQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let state = &state.unified;
    let query = q.q.unwrap_or_default();
    if query.trim().is_empty() {
        return Err(AppError::bad_request("parameter q wajib diisi"));
    }
    let query = query.trim().to_string();
    if query.chars().count() > 200 {
        return Err(AppError::bad_request(
            "kueri pencarian terlalu panjang (maks 200 karakter)",
        ));
    }
    let genre = q
        .genre
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let source = norm_source(q.source.as_deref());
    let sort = SortMode::parse(q.sort.as_deref());
    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(20);
    let min_ch = norm_min_ch(q.min_ch);
    // Filter tipe/status WAJIB ikut kunci cache: keduanya menyaring hasil
    // server-side di `list_out_filtered`, jadi kalau tidak masuk kunci,
    // `?tipe=Manhua` akan menyajikan entri `?tipe=Novel` (poisoning).
    let tipe = norm_filter_opt(q.tipe.as_deref());
    let status = norm_filter_opt(q.status.as_deref());
    let key = search_key(
        &query,
        genre.as_deref(),
        page,
        limit,
        source,
        sort,
        min_ch,
        tipe.as_deref(),
        status.as_deref(),
    );
    if let Some(hit) = search_cache_get(&state.search_cache, &key) {
        return Ok(crate::routes::json_with_etag(
            &hit,
            "public, max-age=15",
            crate::routes::if_none_match(&headers),
        ));
    }
    // Cache kosong: satu request per key yang menembak upstream, sisanya
    // menunggu gerbang lalu membaca cache.
    let _gate = state.search_gate.lock().await;
    if let Some(hit) = search_cache_get(&state.search_cache, &key) {
        return Ok(crate::routes::json_with_etag(
            &hit,
            "public, max-age=15",
            crate::routes::if_none_match(&headers),
        ));
    }
    // Over-fetch: rank relevansi + filter tipe/status bekerja pada set yang
    // lebih besar dari `limit` tampilan, supaya "30 hasil" tidak diam-diam
    // menyusut jadi 6 (bug chip client-side yang direncanakan diganti).
    // DUA FASE hanya untuk pencarian biasa (tanpa filter genre, yang butuh
    // satu panggilan per adapter dan tidak punya jalur fan-out yang sama).
    // Deadline 3 s: cukup untuk sumber cepat (shinigami ~60 ms, mangaku
    // ~1,3 s), sementara komiku (TTFB 5-9 s) diselesaikan di background.
    let (merged, pending) = match &genre {
        // Filter genre aktif: satu panggilan per adapter yang menerima
        // genre + judul bersamaan (bukan menyaring sisa halaman di client).
        Some(g) => (
            state
                .aggregator
                .search_in_genre(&query, g, page, FILTER_FANOUT_CAP, source, sort)
                .await,
            Vec::new(),
        ),
        None => {
            state
                .aggregator
                .search_dua_fase(
                    &query,
                    page,
                    FILTER_FANOUT_CAP,
                    source,
                    std::time::Duration::from_millis(SEARCH_PHASE1_MILLIS),
                    sort,
                )
                .await
        }
    };
    let mut out = list_out_filtered(
        merged,
        Some(&query),
        // Pakai nilai yang SUDAH dinormalisasi (sama persis dengan yang masuk
        // kunci cache). Kalau di sini masih `q.tipe` mentah, `?tipe=%20Novel`
        // lolos ke `match_filters` yang TIDAK trim → semua item gugur → hasil
        // kosong ditulis ke kunci "novel", lalu `?tipe=Novel` yang bersih
        // membaca hasil kosong itu. Itu poisoning yang sama, lewat pintu lain.
        tipe.as_deref(),
        status.as_deref(),
        min_ch,
        sort,
        Some(limit as usize),
    );
    out.pending = pending.iter().map(|s| s.as_str().to_string()).collect();
    // JANGAN cache kalau masih ada sumber pending: fase 2 yang akan mengisi
    // cache dengan hasil lengkap. Menyimpan hasil separuh di sini membuat
    // panggilan berikutnya menyajikan daftar tidak lengkap selama TTL.
    if out.pending.is_empty() {
        search_cache_put(&state.search_cache, key, out.clone());
        Ok(crate::routes::json_with_etag(
            &out,
            "public, max-age=15",
            crate::routes::if_none_match(&headers),
        ))
    } else {
        // Fase 2 masih jalan: JANGAN beri max-age — browser akan menyimpan
        // hasil separuh 15 detik dan polling fase-2 klien macet.
        Ok(Json(out).into_response())
    }
}

/// Katalog: `Aggregator::list` (katalog LEBIH LUAS dari search) + filter
/// tipe/status server-side. Tanpa kueri: urutan recency core apa adanya.
///
/// `genre` (kalau ada) diteruskan ke `list()` — SAMA dengan mode search,
/// jadi filternya menyaring sungguhan, bukan cuma menyediakan daftar.
async fn u_catalogue(
    State(state): State<Arc<crate::routes::AppState>>,
    Query(q): Query<CatalogueQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let state = &state.unified;
    let genre = q.genre.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let source = norm_source(q.source.as_deref());
    let sort = SortMode::parse(q.sort.as_deref());
    let merged = state
        .aggregator
        .list(genre, q.page.unwrap_or(1).max(1), FILTER_FANOUT_CAP, source, sort)
        .await;
    let limit = q.limit.unwrap_or(20);
    let min_ch = norm_min_ch(q.min_ch);
    // Normalisasi yang SAMA dengan `/search` (dan dengan kunci cache di sana):
    // `?tipe= Novel ` harus berarti "Novel", bukan "tidak ada hasil". Tanpa
    // ini dua endpoint memberi jawaban berbeda untuk parameter yang sama.
    let tipe = norm_filter_opt(q.tipe.as_deref());
    let status = norm_filter_opt(q.status.as_deref());
    Ok(crate::routes::json_with_etag(
        &list_out_filtered(
            merged,
            None,
            tipe.as_deref(),
            status.as_deref(),
            min_ch,
            sort,
            Some(limit as usize),
        ),
        "public, max-age=15",
        crate::routes::if_none_match(&headers),
    ))
}

async fn u_popular(State(state): State<Arc<crate::routes::AppState>>, Query(q): Query<ListQuery>, headers: HeaderMap) -> Response {
    let state = &state.unified;
    let source = norm_source(q.source.as_deref());
    let sort = SortMode::parse(q.sort.as_deref());
    let merged = match tokio::time::timeout(
        UNIFIED_REQUEST_BUDGET,
        state.aggregator.popular(q.page.unwrap_or(1).max(1), q.limit.unwrap_or(20), source, sort),
    )
    .await
    {
        Ok(m) => m,
        Err(_) => komik_core::aggregator::Merged {
            items: Vec::new(),
            failures: vec![(
                komik_core::model::SourceId::from("timeout"),
                "unified request timeout".to_string(),
            )],
            from_cache: false,
            sources_total: 0,
            sources_ok: 0,
        },
    };
    let mut out: ListOut = merged.into();
    // has_more jujur (sama seperti u_latest): hasil penuh = limit → masih ada
    // halaman berikutnya. `From<Merged>` hardcode false.
    let limit = q.limit.unwrap_or(20) as usize;
    out.has_more = limit > 0 && out.items.len() >= limit;
    crate::routes::json_with_etag(&out, "public, max-age=15", crate::routes::if_none_match(&headers))
}

async fn u_latest(State(state): State<Arc<crate::routes::AppState>>, Query(q): Query<ListQuery>, headers: HeaderMap) -> Response {
    let state = &state.unified;
    let source = norm_source(q.source.as_deref());
    let sort = SortMode::parse(q.sort.as_deref());
    let merged = match tokio::time::timeout(
        UNIFIED_REQUEST_BUDGET,
        state.aggregator.latest(q.page.unwrap_or(1).max(1), q.limit.unwrap_or(20), source, sort),
    )
    .await
    {
        Ok(m) => m,
        Err(_) => komik_core::aggregator::Merged {
            items: Vec::new(),
            failures: vec![(
                komik_core::model::SourceId::from("timeout"),
                "unified request timeout".to_string(),
            )],
            from_cache: false,
            sources_total: 0,
            sources_ok: 0,
        },
    };
    let mut out: ListOut = merged.into();
    // has_more jujur: kalau hasil penuh = limit, kemungkinan masih ada halaman
    // berikutnya (infinite-scroll butuh ini; `From<Merged>` hardcode false).
    let limit = q.limit.unwrap_or(20) as usize;
    out.has_more = limit > 0 && out.items.len() >= limit;
    crate::routes::json_with_etag(&out, "public, max-age=15", crate::routes::if_none_match(&headers))
}

/// Payload `GET /api/unified/home`: popular + latest + health dalam SATU
/// request (parallel via `tokio::join!`) — memangkas waterfall beranda.
#[derive(serde::Serialize)]
struct HomeOut {
    popular: ListOut,
    latest: ListOut,
    health: HealthOut,
}

/// Handler gabungan beranda. Memanggil helper yang sama dengan endpoint
/// lama (kontrak 100% identik), tapi menjalankannya paralel. ETag dihitung
/// dari payload lengkap supaya 304 bekerja seperti endpoint lainnya.
async fn time_catalog_stage<T>(stage: &'static str, work: impl std::future::Future<Output = T>) -> T {
    let started = std::time::Instant::now();
    let result = work.await;
    tracing::debug!(stage, elapsed_ms = started.elapsed().as_millis() as u64, "catalog stage");
    result
}

async fn u_home(
    State(state): State<Arc<crate::routes::AppState>>,
    headers: HeaderMap,
) -> Response {
    let unified = state.unified.clone();
    let (popular, latest, health) = tokio::join!(
        time_catalog_stage("home_popular", async {
            let merged = match tokio::time::timeout(
                UNIFIED_REQUEST_BUDGET,
                unified.aggregator.popular(1, 20, None, SortMode::Latest),
            )
            .await
            {
                Ok(m) => m,
                Err(_) => komik_core::aggregator::Merged {
            items: Vec::new(),
            failures: vec![(
                komik_core::model::SourceId::from("timeout"),
                "unified request timeout".to_string(),
            )],
            from_cache: false,
            sources_total: 0,
            sources_ok: 0,
        },
            };
            let mut out: ListOut = merged.into();
            out.has_more = out.items.len() >= 20;
            out
        }),
        time_catalog_stage("home_latest", async {
            let merged = match tokio::time::timeout(
                UNIFIED_REQUEST_BUDGET,
                unified.aggregator.latest(1, 20, None, SortMode::Latest),
            )
            .await
            {
                Ok(m) => m,
                Err(_) => komik_core::aggregator::Merged {
            items: Vec::new(),
            failures: vec![(
                komik_core::model::SourceId::from("timeout"),
                "unified request timeout".to_string(),
            )],
            from_cache: false,
            sources_total: 0,
            sources_ok: 0,
        },
            };
            let mut out: ListOut = merged.into();
            out.has_more = out.items.len() >= 20;
            out
        }),
        time_catalog_stage("home_health", async {
            // Sama seperti u_health: cache SWR 30 dtk, stale 10 mnt.
            let snapshot = {
                let cache = unified.health_cache.lock().await;
                cache
                    .as_ref()
                    .map(|(at, out)| (classify_age(at.elapsed()), out.clone()))
            };
            match snapshot {
                Some((CacheAge::Fresh, out)) => Some(out),
                Some((CacheAge::Stale, out)) => {
                    spawn_health_refresh(unified.clone());
                    Some(out)
                }
                _ => probe_health_and_store(&unified, HEALTH_CACHE_MAX_STALE)
                    .await
                    .ok(),
            }
        }),
    );
    let payload = HomeOut {
        popular,
        latest,
        health: health.unwrap_or_else(|| HealthOut {
            total: 0,
            healthy: 0,
            checked_at_ms: now_millis(),
            sources: vec![],
        }),
    };
    crate::routes::json_with_etag(
        &payload,
        "public, max-age=15",
        crate::routes::if_none_match(&headers),
    )
}

/// Union genre semua sumber: {items:[{slug,name,sources}]}.
async fn u_genres(State(state): State<Arc<crate::routes::AppState>>, headers: HeaderMap) -> Result<Response, AppError> {
    let state = &state.unified;
    let merged = state.aggregator.genres(None).await;
    Ok(crate::routes::json_with_etag(
        &json!({
            "items": merged.items,
            "failed_sources": merged.failures.iter().map(|(s, _)| s.as_str().to_string()).collect::<Vec<_>>(),
        }),
        "public, max-age=15",
        crate::routes::if_none_match(&headers),
    ))
}

/// Label tampilan per sumber. PEMETAAN SISI SERVER (kontrak lane web):
/// `komik_core::model` sengaja tidak tahu nama tampilan. Sumber di luar
/// daftar dibawa apa adanya supaya sumber baru tidak hilang dari laporan.
fn source_label(source: &str) -> String {
    let label = match source {
        "komiku" => "Komiku",
        "mangaku" => "Mangaku",
        "shinigami" => "Shinigami",
        "kiryuu" => "Kiryuu",
        "komikindo" => "Komikindo",
        "lumos" => "Lumos",
        "komikcast" => "Komikcast",
        "mgkomik" => "MGKomik",
        other => other,
    };
    label.to_string()
}

/// Baris health satu sumber. Urutan field DECLARATION = urutan JSON (serde
/// struct) = kontrak web lane (lane web baca: source, label, ok, latency_ms,
/// error — `komiku-web/src/types.ts::SourceHealthRow`).
#[derive(serde::Serialize, Clone)]
pub struct HealthRow {
    pub source: String,
    pub label: String,
    pub ok: bool,
    pub latency_ms: u64,
    /// `null` saat sehat; pesan galat sumber saat mati.
    pub error: Option<String>,
    /// Rata-rata latensi panggilan sumber (ms) dari statistik circuit
    /// breaker (`resilience::stats`), ADITIF: `None` TIDAK di-emit sehingga
    /// consumer lama melihat JSON yang sama persis dengan sebelumnya.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avg_latency_ms: Option<u64>,
    /// EWMA latensi panggilan sumber (ms) dari statistik circuit breaker.
    /// ADITIF: `None` TIDAK di-emit supaya consumer lama tetap valid.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ewma_ms: Option<u64>,
}

/// Payload `GET /api/unified/health`.
#[derive(serde::Serialize, Clone)]
pub struct HealthOut {
    pub total: usize,
    pub healthy: usize,
    pub checked_at_ms: i64,
    pub sources: Vec<HealthRow>,
}

/// Probe SATU sumber: core `probe_source_with_timeout` (lewat `Source::ping`
/// = jalur adapter asli, jadi kiryuu tetap lewat Cloudflare DoH internal;
/// tidak menyentuh cache daftar), lalu latensi diukur di server karena
/// `probe.rs` sengaja tidak mengembalikannya.
async fn probe_one(src: std::sync::Arc<dyn Source>) -> HealthRow {
    let source = src.id().as_str().to_string();
    let started = std::time::Instant::now();
    let h = komik_core::probe::probe_source_with_timeout(
        src,
        std::time::Duration::from_secs(komik_core::probe::PROBE_TIMEOUT_SECS),
    )
    .await;
    let ok = h.health == komik_core::probe::Health::Alive;
    // Probe lewat `Source::ping` = jalur `ResilientSource::record`, jadi
    // durasi panggilan sumber sudah masuk tabel statistik di atas; baca
    // rata-ratanya untuk baris health (None bila sumber belum pernah dicatat).
    let avg_latency_ms =
        crate::resilience::stats::source_avg_latency_ms(&source);
    let ewma_ms = crate::resilience::stats::source_ewma_ms(&source);
    HealthRow {
        label: source_label(&source),
        source,
        ok,
        latency_ms: started.elapsed().as_millis() as u64,
        // `detail` core kosong saat hidup -> `null` (kontrak web: `error`
        // null saat sehat); mati -> pesan galat core apa adanya.
        error: if ok { None } else { Some(h.detail.clone()) },
        avg_latency_ms,
        ewma_ms,
    }
}

/// Bentuk payload health dari baris hasil probe. FUNGSI MURNI (tanpa I/O)
/// supaya bisa diuji tanpa jaringan; handler hanya memanggilnya sekali.
///
/// Sumber MATI adalah DATA, bukan galat server: baris tetap keluar dengan
/// `ok:false` sehingga `healthy < total` (endpoint tetap 200). Nol baris =
/// agregator tanpa sumber sama sekali = kegagalan internal TOTAL — itu
/// yang jadi error di handler, bukan fungsi ini.
fn health_payload(rows: &[HealthRow], checked_at_ms: i64) -> HealthOut {
    let sources: Vec<HealthRow> = rows
        .iter()
        .map(|r| HealthRow {
            source: r.source.clone(),
            label: r.label.clone(),
            ok: r.ok,
            latency_ms: r.latency_ms,
            error: r.error.clone(),
            avg_latency_ms: r.avg_latency_ms,
            ewma_ms: r.ewma_ms,
        })
        .collect();
    HealthOut {
        total: rows.len(),
        healthy: sources.iter().filter(|r| r.ok).count(),
        checked_at_ms,
        sources,
    }
}

/// TTL cache health (soft). KEPUTUSAN DESAIN yang diubah (dulu: sengaja TANPA
/// cache supaya "alive" bukan artefak cache).
///
/// Skema: **stale-while-revalidate**. Umur < TTL = segar (sajikan cache).
/// Umur >= TTL = basi TAPI masih disajikan seketika, sambil SATU refresh
/// latar dijalankan (single-flight) supaya request berikutnya dapat hasil
/// baru. Ini yang membuat latensi steady-state ~2 ms, bukan ~1 s: klien web
/// poll tiap 30 s (`useSourceHealth.ts::POLL_MS`) dan tidak pernah lagi
/// menunggu probe penuh, kecuali saat cache benar-benar dingin.
///
/// Kenapa TTL = 30 s (bukan 5 s seperti draft pertama): dengan poll klien
/// 30 s, TTL 5 s hampir selalu sudah basi saat poll berikutnya tiba, jadi
/// tiap poll tetap menunggu probe penuh (~1 s) — cache-nya nyaris tak
/// berguna untuk latensi (hanya meredam burst). SWR memutus tradeoff itu:
/// permintaan selalu dilayani dari cache seketika, dan probe tetap jalan di
/// latar, jadi kesegaran tidak dikorbankan demi kecepatan.
const HEALTH_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(30);

/// Batas keras staleness: kalau snapshot lebih tua dari ini (mis. server
/// baru bangun lalu tak ada request selama lama), JANGAN sajikan stale —
/// probe inline (blokir) supaya klien tak pernah melihat data sangat basi.
/// 10 menit ≫ TTL, jadi hanya terpicu pada kasus tepi (idle panjang).
const HEALTH_CACHE_MAX_STALE: std::time::Duration = std::time::Duration::from_secs(600);

/// Klasifikasi umur snapshot terhadap TTL/STALE (FUNGSI MURNI → mudah diuji).
#[derive(Debug, PartialEq, Eq)]
enum CacheAge {
    /// umur < TTL: sajikan langsung, tanpa refresh.
    Fresh,
    /// TTL <= umur < MAX_STALE: sajikan langsung + refresh latar (SWR).
    Stale,
    /// umur >= MAX_STALE: terlalu basi, probe inline (blokir).
    Expired,
}

/// Umur snapshot → [`CacheAge`] untuk batas TTL/MAX_STALE eksplisit. Murni
/// (durasi masuk) supaya batas bisa diuji tanpa jam/jaringan.
fn classify_age_with(
    age: std::time::Duration,
    ttl: std::time::Duration,
    max_stale: std::time::Duration,
) -> CacheAge {
    if age < ttl {
        CacheAge::Fresh
    } else if age < max_stale {
        CacheAge::Stale
    } else {
        CacheAge::Expired
    }
}

/// Umur snapshot → [`CacheAge`] memakai batas SEM health (SWR).
fn classify_age(age: std::time::Duration) -> CacheAge {
    classify_age_with(age, HEALTH_CACHE_TTL, HEALTH_CACHE_MAX_STALE)
}

/// Query `GET /api/unified/health`. `force=1` = lewati cache, probe inline
/// (dipakai tombol "periksa ulang" di badge supaya user dapat hasil segar
/// sekarang, bukan stale-while-revalidate).
#[derive(Deserialize)]
pub struct HealthQuery {
    #[serde(default)]
    force: Option<u8>,
}

/// Probe SEMUA sumber sekarang (JoinSet paralel) dan bentuk payload-nya.
/// Dipakai baik oleh jalur inline maupun refresh latar SWR — satu sumber
/// kebenaran, tak ada duplikasi logika probe.
async fn probe_health_now(state: &UnifiedState) -> anyhow::Result<HealthOut> {
    let sources = state.aggregator.sources.clone();
    let mut set = tokio::task::JoinSet::new();
    for src in sources {
        set.spawn(probe_one(src));
    }
    let mut by_source: std::collections::HashMap<String, HealthRow> =
        std::collections::HashMap::new();
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok(row) => {
                by_source.insert(row.source.clone(), row);
            }
            Err(e) => tracing::warn!("task probe health gagal: {e}"),
        }
    }
    // Kembalikan ke urutan `all_sources()` supaya payload stabil antar request.
    let rows: Vec<HealthRow> = state
        .aggregator
        .sources
        .iter()
        .filter_map(|s| by_source.remove(s.id().as_str()))
        .collect();
    if rows.is_empty() {
        // Nol baris = kegagalan internal TOTAL (agregator tanpa sumber).
        anyhow::bail!("tidak ada baris health: agregator tanpa sumber");
    }
    Ok(health_payload(&rows, now_millis()))
}

/// Cek ulang cache setelah menunggu probe yang sedang berjalan.
async fn probe_health_and_store(
    state: &UnifiedState,
    max_age: Duration,
) -> anyhow::Result<HealthOut> {
    let _gate = state.health_refresh_gate.lock().await;
    if let Some((at, out)) = state.health_cache.lock().await.as_ref() {
        if at.elapsed() < max_age {
            return Ok(out.clone());
        }
    }
    let out = probe_health_now(state).await?;
    *state.health_cache.lock().await = Some((std::time::Instant::now(), out.clone()));
    Ok(out)
}

/// Jalankan SATU refresh latar (single-flight): ambil gerbang, double-check
/// cache (request lain mungkin sudah me-refresh), lalu probe + simpan.
/// Kegagalan probe hanya di-log — pemanggil sudah melayani stale, jadi
/// endpoint tetap responsif; permintaan berikutnya akan mencoba lagi.
fn spawn_health_refresh(state: Arc<UnifiedState>) {
    tokio::spawn(async move {
        if let Err(e) = probe_health_and_store(&state, HEALTH_CACHE_TTL).await {
            tracing::warn!("refresh health latar gagal: {e:#}");
        }
    });
}

/// GET /api/unified/health — liveness PER SUMBER (bukan liveness server).
///
/// Probe paralel (`JoinSet`) semua sumber, SATU probe per sumber, tanpa
/// fan-out tambahan. DULU tanpa cache (core `probe.rs` sengaja tak menyentuh
/// cache supaya "alive" bukan artefak cache lama); sekarang payload di-cache
/// dengan **stale-while-revalidate** ([`HEALTH_CACHE_TTL`] /
/// [`HEALTH_CACHE_MAX_STALE`]) — lihat tradeoff di doc konstanta itu.
/// `probe.rs`/core tetap tak di-cache: yang di-cache adalah SNAPSHOT HASIL
/// PROBE di server, bukan liveness adapter. Urutan keluaran = urutan
/// `all_sources()` = `SOURCE_PRIORITY` (JoinSet selesai tak berurut).
///
/// Alur: cache SEGAR → sajikan langsung; cache BASI (≥ TTL) → sajikan stale
/// seketika + refresh latar (single-flight, dedupe lewat gerbang); cache
/// sangat basi (≥ MAX_STALE) atau kosong → probe inline (blokir) supaya klien
/// tak pernah melihat data tua. `?force=1` memaksa probe inline.
///
/// Status: SELALU 200 selama ada baris — partial health (sebagian sumber
/// mati) tetap 200 dengan `healthy < total`. Sumber mati BUKAN 502. Hanya
/// nol baris yang error.
async fn u_health(State(state): State<Arc<crate::routes::AppState>>, Query(q): Query<HealthQuery>) -> Res<HealthOut> {
    let state = state.unified.clone();
    let force = q.force.is_some_and(|v| v != 0);
    if !force {
        // Jalur cepat: baca cache sekali.
        let snapshot = {
            let cache = state.health_cache.lock().await;
            cache
                .as_ref()
                .map(|(at, out)| (classify_age(at.elapsed()), out.clone()))
        };
        match snapshot {
            Some((CacheAge::Fresh, out)) => return Ok(Json(out)),
            Some((CacheAge::Stale, out)) => {
                // Serve-stale: balas SEGERA, refresh di latar. Gerbang
                // single-flight mencegah N request basi = N probe.
                spawn_health_refresh(state);
                return Ok(Json(out));
            }
            // Expired atau belum ada: jatuh ke probe inline di bawah.
            _ => {}
        }
    }
    // Probe inline (blokir): cache kosong / sangat basi / `?force=1`.
    // Gerbang tetap dipakai supaya burst bersamaan tidak menumpuk probe.
    let max_age = if force {
        Duration::ZERO
    } else {
        HEALTH_CACHE_MAX_STALE
    };
    match probe_health_and_store(&state, max_age).await {
        Ok(out) => Ok(Json(out)),
        Err(e) => Err(AppError::new(e)),
    }
}

/// epoch millis sekarang (0 kalau jam sistem sebelum UNIX_EPOCH).
fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Validasi bentuk handle "sumber:id" SEBELUM panggil adapter: handle salah
/// bentuk = galat klien (400), bukan sumber mati (502). QA batch a1a095e3.
fn validate_handle(handle: &str) -> Result<(), AppError> {
    let (src, rest) = handle.split_once(':').ok_or_else(|| {
        AppError::bad_request(format!("handle '{handle}' harus format sumber:id"))
    })?;
    if rest.is_empty() {
        return Err(AppError::bad_request(format!(
            "handle '{handle}': id sumber kosong"
        )));
    }
    if src == "komiku" && rest.parse::<i64>().is_err() {
        return Err(AppError::bad_request(format!(
            "id komiku harus integer, dapat '{rest}'"
        )));
    }
    Ok(())
}

/// Detail series + daftar chapter UNION lintas sumber. `handle` =
/// "sumber:native_id".
/// Query opsional `last_source` (mis. "kiryuu") = sumber terakhir yang dibaca
/// client: dicoba LEBIH DULU sebelum sumber dari handle (sticky source,
/// keputusan Q4/8 plan cross-source fallback) — core `series_resolve_pref`.
///
/// Daftar chapter = UNION semua sumber yang punya series dengan judul sama
/// (core `series_merged`), jadi episode eksklusif sumber lain ikut tampil.
/// Tiap baris membawa `source` + `handle` sumber PEMILIK chapter itu.
#[derive(Deserialize)]
pub struct SeriesQuery {
    last_source: Option<String>,
    /// Proyeksi sumber manual: kosong/`auto`/`semua` = union default;
    /// `<id>` = chapters[] hanya sumber itu (available_sources tetap penuh).
    source: Option<String>,
}

/// Cache respons `/api/unified/series/{handle}`.
///
/// Yang di-cache adalah **respons JSON final** (bukan potongan), jadi
/// `representative_source`, `manga.last_chapter` (ceiling), dan daftar union
/// tersimpan PERSIS seperti yang dihitung dari 4 sumber. Ceiling tetap
/// dipertahankan: nilai lama disajikan maksimal `SERIES_CACHE_TTL`, lalu
/// dihitung ulang penuh (union 4 sumber) saat refresh.
///
/// Kenapa perlu: `series_merged` = resolve primary (fase A) + fan-out 3 sumber
/// (fase B) berurutan. Di host kecil, 12 request bersamaan untuk handle sama
/// = 12 fan-out identik → semua saling rebut CPU → melewati budget 15 s → 502.
/// Dengan cache + single-flight, burst itu jadi SATU fan-out.
const SERIES_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(300);
/// Batas keras staleness: kalau snapshot lebih tua dari ini (mis. server baru
/// bangun lalu tak ada request selama lama), JANGAN sajikan stale — hitung
/// inline (blokir) supaya klien tak pernah melihat data sangat basi.
/// 10 menit ≫ TTL, jadi hanya terpicu pada kasus tepi (idle panjang).
const SERIES_CACHE_MAX_STALE: std::time::Duration = std::time::Duration::from_secs(600);
const SERIES_CACHE_MAX: usize = 256;

type SeriesCache = std::collections::HashMap<String, (std::time::Instant, serde_json::Value)>;

/// Final similar summaries only; target details and chapters never enter this cache.
const SIMILAR_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(21600);
const SIMILAR_CACHE_MAX: usize = 128;
type SimilarCache = std::collections::HashMap<String, (std::time::Instant, Value)>;

fn similar_gate(
    gates: &std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    key: &str,
) -> Arc<tokio::sync::Mutex<()>> {
    let mut guard = gates.lock().unwrap_or_else(|e| e.into_inner());
    guard.entry(key.to_owned()).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))).clone()
}

fn similar_cache_read(cache: &std::sync::Mutex<SimilarCache>, key: &str) -> Option<Value> {
    let hit = (|| {
        let guard = cache.lock().ok()?;
        guard
            .get(key)
            .and_then(|(at, value)| (at.elapsed() < SIMILAR_CACHE_TTL).then(|| value.clone()))
    })();
    crate::resilience::stats::record_cache("similar", hit.is_some());
    hit
}

fn similar_cache_put(cache: &std::sync::Mutex<SimilarCache>, key: String, value: Value) {
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= SIMILAR_CACHE_MAX && !guard.contains_key(&key) {
            if let Some(old) = guard.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) {
                guard.remove(&old);
            }
        }
        guard.insert(key, (std::time::Instant::now(), value));
    }
}


/// Kunci cache: handle + last_source (sticky source mengubah hasil union
/// primary, jadi tidak boleh berbagi entri).
fn series_key(handle: &str, last_source: Option<&str>) -> String {
    format!("{handle}\u{1}{}", last_source.unwrap_or(""))
}

/// Apakah query `?source=` meminta proyeksi sumber tertentu? Kosong, "auto",
/// dan "semua" berarti union default (perilaku existing 100% identik).
fn series_source_override(source: Option<&str>) -> Option<String> {
    source
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|s| !s.eq_ignore_ascii_case("auto") && !s.eq_ignore_ascii_case("semua"))
        .map(|s| norm_source(Some(s)).unwrap_or(s).to_ascii_lowercase())
}

/// Proyeksikan respons UNION yang sudah di-cache ke satu sumber tanpa
/// fan-out/network: dipakai saat `?source=<id>` supaya pindah sumber terasa
/// ~ms. `available_sources` sengaja DIPERTAHANKAN penuh (bisa langsung pindah
/// lagi), sementara `chapters` difilter ke pemilik sumber itu. Sumber yang
/// tidak ada / gagal jujur menghasilkan `chapters: []` (bukan 500).
///
/// `representative_source` IKUT DIPROYEKSIKAN: kalau klien minta
/// `?source=mangaku`, sumber representatif adalah mangaku — bukan pemenang
/// union (komiku). Kalau tidak, UI membaca "terbaru dari komiku" padahal
/// daftar chapter yang ditampilkan milik mangaku, dan `useSeriesResume`
/// membuka chapter di sumber yang salah.
/// `failed_sources` diteruskan apa adanya dari union (kegagalan sumber tidak
/// berubah oleh proyeksi); field-nya dijamin ADA supaya kontrak respons tidak
/// berubah bentuk pada entri cache lama yang belum menyimpannya.
fn series_project_source(out: &Value, wanted: Option<&str>) -> Value {
    let mut out = out.clone();
    // Entri cache dari versi lama mungkin belum punya field additive ini;
    // turunkan dari `chapters` supaya kontrak respons tetap lengkap.
    if out.get("available_sources").is_none() {
        let rows = out
            .get("chapters")
            .and_then(Value::as_array)
            .map(|rows| {
                rows.iter()
                    .filter_map(|r| {
                        Some((
                            r.get("source")?.as_str()?,
                            r.get("handle")?.as_str()?,
                            r.get("number")?.as_str()?,
                            r.get("updated_at").and_then(Value::as_i64),
                        ))
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let sources = available_sources_from_rows(rows);
        if let Some(obj) = out.as_object_mut() {
            obj.insert("available_sources".to_string(), serde_json::to_value(sources).unwrap_or(Value::Null));
        }
    }
    let per_source = out
        .as_object_mut()
        .and_then(|obj| obj.remove("_source_chapters"));
    let Some(wanted) = wanted else { return out };
    let chapters = per_source
        .as_ref()
        .and_then(|m| m.get(wanted))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_else(|| {
            out.get("chapters")
                .and_then(Value::as_array)
                .map(|rows| {
                    rows.iter()
                        .filter(|row| row.get("source").and_then(Value::as_str) == Some(wanted))
                        .cloned()
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        });
    if let Some(obj) = out.as_object_mut() {
        obj.insert("chapters".to_string(), Value::Array(chapters));
        // Proyeksi = sudut pandang sumber yang diminta: sumber representatif
        // HARUS sumber itu, bukan pemenang union (komiku). Tanpa ini UI
        // menampilkan "terbaru dari komiku" untuk daftar chapter mangaku.
        obj.insert(
            "representative_source".to_string(),
            Value::String(wanted.to_string()),
        );
        // Kegagalan union tetap berlaku pada proyeksi; jamin field ADA
        // (entri cache lama bisa belum punya) supaya kontrak respons stabil.
        if obj.get("failed_sources").is_none() {
            obj.insert("failed_sources".to_string(), Value::Array(Vec::new()));
        }
    }
    out
}

/// Gerbang single-flight PER HANDLE: N request bersamaan pada handle sama
/// hanya menembak fan-out SEKALI; sisanya menunggu lalu membaca cache.
fn series_gate(
    gates: &std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    key: &str,
) -> Arc<tokio::sync::Mutex<()>> {
    let mut guard = gates.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(key.to_string())
        .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

/// Baca cache + klasifikasi umur (SWR). `None` = belum ada entri.
/// Miss memory → fallback disk (`epp-series/`): hit disk dipromosikan ke
/// memory (biaya berikutnya ~0) dan langsung dilayani (Fresh/Stale) — hanya
/// radioired/absen yang dipaksa hitung inline. Urutan: memory dulu (50x lebih
/// cepat dari fs), lalu disk.
fn series_cache_read(cache: &std::sync::Mutex<SeriesCache>, key: &str) -> Option<(CacheAge, serde_json::Value)> {
    let out = (|| {
        {
            let guard = cache.lock().ok()?;
            if let Some((at, out)) = guard.get(key) {
                let age = classify_age_with(at.elapsed(), SERIES_CACHE_TTL, SERIES_CACHE_MAX_STALE);
                return Some((age, out.clone()));
            }
        }
        let (age, out) = series_disk_read(key)?;
        if let Ok(mut guard) = cache.lock() {
            guard.insert(key.to_string(), (std::time::Instant::now(), out.clone()));
        }
        Some((age, out))
    })();
    // Hit = entri ditemukan (memory maupun disk, segar maupun stale yang
    // masih dilayani); `Expired`/absen = miss. Termasuk bacaan refresh
    // background (single-flight) — semuanya trafik cache.
    crate::resilience::stats::record_cache("series", out.is_some());
    out
}

/// Direktori persistensi disk respons series FINAL. Subdir sendiri (`epp-series/`)
/// supaya tidak bercampur file cache core (`series___...json`) yang dikelola
/// aggregator dengan format/umur berbeda. Tujuan: setelah restart server (cache
/// memory kosong), hit pertama sebuah handle dibalas dari disk (~ms) alih-alih
/// mengulang union 4-sumber penuh (2-5s).
fn series_disk_dir() -> std::path::PathBuf {
    users_dir().join("cache").join("epp-series")
}

fn series_disk_path(key: &str) -> std::path::PathBuf {
    let safe: String = key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    series_disk_dir().join(safe)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Tulis respons series final ke disk (atomic tmp+rename). Best-effort:
/// kegagalan disk dibuang — cache memory tetap berfungsi tanpa itu.
///
/// I/O dipindah ke `spawn_blocking` saat dipanggil dari dalam runtime Tokio
/// supaya `create_dir_all`/`write`/`rename` tidak mem-blok worker thread.
/// Di luar runtime (unit test sinkron) langsung jalan di thread pemanggil.
fn series_disk_write(key: &str, out: &serde_json::Value) {
    let owned_key = key.to_string();
    let owned_out = out.clone();
    let write = move || series_disk_write_blocking(&owned_key, &owned_out);
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            // `spawn_blocking` butuh 'static; jalankanClosure yang sudah memiliki data.
            handle.spawn_blocking(write);
        }
        Err(_) => write(),
    }
}

fn series_disk_write_blocking(key: &str, out: &serde_json::Value) {
    let dir = series_disk_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = series_disk_path(key);
    let tmp = dir.join(format!(".tmp-{}-{}", std::process::id(), now_ms()));
    let payload = (now_ms(), out);
    let r = std::fs::write(&tmp, serde_json::to_vec(&payload).unwrap_or_default())
        .and_then(|_| std::fs::rename(&tmp, &path));
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Baca respons series dari disk. `None` = tidak ada / korup / terlalu basi
/// (Expired → biarkan hitung inline). Fresh/Stale dipromosikan ke memory.
fn series_disk_read(key: &str) -> Option<(CacheAge, serde_json::Value)> {
    let raw = std::fs::read_to_string(series_disk_path(key)).ok()?;
    let (at_ms, out): (u64, serde_json::Value) = serde_json::from_str(&raw).ok()?;
    let age = std::time::Duration::from_millis(now_ms().saturating_sub(at_ms));
    match classify_age_with(age, SERIES_CACHE_TTL, SERIES_CACHE_MAX_STALE) {
        CacheAge::Expired => None,
        a => Some((a, out)),
    }
}

fn series_cache_put(cache: &std::sync::Mutex<SeriesCache>, key: String, out: serde_json::Value) {
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= SERIES_CACHE_MAX && !guard.contains_key(&key) {
            if let Some(old) = guard
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&old);
            }
        }
        guard.insert(key.clone(), (std::time::Instant::now(), out.clone()));
    }
    series_disk_write(&key, &out);
}

// ------------------------------------------- single-flight PER CHAPTER (baca)

/// Gerbang single-flight per CHAPTER: `handle` + nomor ternormalisasi.
type ChapterGates =
    std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>;

/// Cache respons chapter FINAL per key. Tanpa ini single-flight hanya
/// mendedupe request yang TUMPANG WAKTU: request ke-17 yang datang 1 ms
/// setelah fan-out pertama selesai akan menghitung ulang. Cache pendek ini
/// yang membuat burst beruntun tetap satu fan-out, dan juga yang membuat
/// double-check setelah gerbang bermakna.
type ChapterCache =
    std::collections::HashMap<String, (std::time::Instant, serde_json::Value)>;

/// TTL respons chapter. Pendek dengan sengaja: halaman chapter nyaris statis
/// (gambar + prev/next), tapi chapter yang baru terbit bisa berubah susunan
/// halamannya dalam hitungan menit — 120 s cukup untuk meredam burst tanpa
/// membuat user melihat daftar gambar basi.
const CHAPTER_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(1800);
const CHAPTER_EMPTY_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(60);
const CHAPTER_CACHE_MAX: usize = 512;

fn chapter_cache_ttl_for(out: &serde_json::Value) -> std::time::Duration {
    let empty = out
        .get("images")
        .and_then(Value::as_array)
        .is_some_and(|a| a.is_empty());
    if empty {
        CHAPTER_EMPTY_CACHE_TTL
    } else {
        CHAPTER_CACHE_TTL
    }
}

/// Kunci gerbang/cache: handle series + nomor yang sudah dinormalkan
/// (`chapter_number_key`), supaya "04" dan "4" = SATU chapter. Handle ikut
/// jadi bagian kunci: series berbeda boleh punya nomor sama.
fn chapter_gate_key(handle: &str, number: &str) -> String {
    format!("{handle}\u{1}{}", komik_core::model::chapter_number_key(number))
}

/// Kunci gerbang/cache yang TIDAK boleh bertabrakan antara Auto dan kunci
/// sumber manual (`?source=`). `chapter_gate_key` sengaja dipertahankan apa
/// adanya untuk pemanggil/test lama.
fn chapter_gate_key_for(handle: &str, number: &str, locked_source: Option<&str>) -> String {
    let base = chapter_gate_key(handle, number);
    match locked_source {
        Some(s) if !s.trim().is_empty() => format!("{base}@src={s}"),
        _ => base,
    }
}

/// Ambil gerbang untuk satu chapter — cermin `series_gate`.
#[cfg_attr(not(test), allow(dead_code))]
fn chapter_gate(gates: &ChapterGates, handle: &str, number: &str) -> Arc<tokio::sync::Mutex<()>> {
    let key = chapter_gate_key(handle, number);
    let mut guard = gates.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(key)
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

fn chapter_cache_get(
    cache: &std::sync::Mutex<ChapterCache>,
    key: &str,
) -> Option<Value> {
    let guard = cache.lock().ok()?;
    let (at, out) = guard.get(key)?;
    (at.elapsed() < chapter_cache_ttl_for(out)).then(|| out.clone())
}

fn chapter_cache_put(
    cache: &std::sync::Mutex<ChapterCache>,
    key: String,
    out: serde_json::Value,
) {
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= CHAPTER_CACHE_MAX && !guard.contains_key(&key) {
            if let Some(old) = guard
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&old);
            }
        }
        guard.insert(key, (std::time::Instant::now(), out));
    }
}

/// Ambil `title_key` seri untuk `handle` tanpa network: dari cache series di
/// server, lalu dari judul yang pernah diingat aggregator (`title-of:`).
///
/// WAJIB cocok dengan `handle`: entri cache series lain TIDAK boleh dipinjam.
/// Dulu fungsi ini memindai `guard.values()` tanpa mencocokkan handle, jadi
/// `komiku:200` bisa mewarisi `title_key` seri lain (`komiku:100`) dan
/// cross-handle lookup lalu menyajikan gambar seri yang salah.
fn known_title_key(state: &UnifiedState, handle: &str) -> Option<String> {
    fn title_key_of(v: &Value) -> Option<String> {
        v.get("manga")
            .and_then(|m| m.get("title_key"))
            .and_then(Value::as_str)
            .filter(|tk| !tk.is_empty())
            .map(str::to_string)
    }
    fn rows_own_handle(rows: Option<&Value>, handle: &str) -> bool {
        rows.and_then(Value::as_array).is_some_and(|rows| {
            rows.iter()
                .any(|r| r.get("handle").and_then(Value::as_str) == Some(handle))
        })
    }
    /// Entri ini benar-benar milik `handle` (bukan kebetulan ada di cache).
    fn owns_handle(v: &Value, handle: &str) -> bool {
        v.get("manga").and_then(|m| m.get("handle")).and_then(Value::as_str)
            == Some(handle)
            || rows_own_handle(v.get("available_sources"), handle)
            || rows_own_handle(v.get("chapters"), handle)
    }

    if let Ok(guard) = state.series_cache.lock() {
        // 1. Kunci cache yang memang milik handle ini (sticky-source apa pun).
        let exact = series_key(handle, None);
        let prefix = format!("{handle}\u{1}");
        if let Some(v) = guard.iter().find_map(|(k, (_at, v))| {
            (k.as_str() == exact || k.starts_with(&prefix)).then_some(v)
        }) {
            if let Some(tk) = title_key_of(v) {
                return Some(tk);
            }
        }
        // 2. Entri handle lain hanya bila eksplisit memiliki `handle` ini.
        if let Some(v) = guard
            .values()
            .find_map(|(_at, v)| owns_handle(v, handle).then_some(v))
        {
            if let Some(tk) = title_key_of(v) {
                return Some(tk);
            }
        }
    }
    state.aggregator.recall_title_public(handle).map(|(_, tkey)| tkey)
}

/// Cari cache chapter lintas-handle di mode Auto (Priority 1). Kunci cache
/// manual (`@src=`) TIDAK pernah dipindai: `locked_source.is_some()` tetap
/// 100% terisolasi. Hanya entri Fresh dengan gambar non-kosong yang boleh
/// dipakai; pemenangnya adalah ceiling efektif tertinggi lalu kecepatan
/// sumber terbaik (subseteq dari aturan `rank_chapter_candidates`).
async fn chapter_cache_cross_handle_get(
    state: &UnifiedState,
    handle: &str,
    number: &str,
    tkey: &str,
) -> Option<serde_json::Value> {
    // `title_key` kosong/blank bukan identitas seri: tanpa ini SEMUA entri
    // ber-title_key kosong dianggap seri yang sama dan saling bocor.
    if tkey.trim().is_empty() {
        return None;
    }
    let wanted = komik_core::model::chapter_number_key(number);
    let manual_prefix = "@src=";
    let candidates = {
        let guard = state.chapter_cache.lock().ok()?;
        guard
            .iter()
            .filter(|(key, (at, out))| {
                // Manual/source-locked entries are never eligible.
                if key.contains(manual_prefix) {
                    return false;
                }
                if classify_age_with(
                    at.elapsed(),
                    chapter_cache_ttl_for(out),
                    chapter_cache_ttl_for(out),
                ) != CacheAge::Fresh
                {
                    return false;
                }
                let Some(num) = out.get("number").and_then(Value::as_str) else {
                    return false;
                };
                if komik_core::model::chapter_number_key(num) != wanted {
                    return false;
                }
                out.get("title_key").and_then(Value::as_str) == Some(tkey)
                    && out
                        .get("images")
                        .and_then(Value::as_array)
                        .is_some_and(|imgs| !imgs.is_empty())
            })
            .filter_map(|(key, (_at, out))| {
                let cached_handle = key.split_once('\u{1}').map(|(h, _)| h)?;
                // Same handle + same number already handled by the exact lookup.
                if cached_handle == handle {
                    return None;
                }
                let source = out.get("source")?.as_str()?.to_string();
                Some((source, out.clone()))
            })
            .take(512)
            .collect::<Vec<_>>()
    };
    // Pemenang: panel pertama yang langsung dari CDN (browser fetch sendiri,
    // tanpa proxy) atau yang byte mentahnya sudah hangat di cache — itu yang
    // paling cepat tampil. Sisanya diurutkan kecepatan sumber terukur.
    // `effective_source_ceilings` tidak dipakai lagi: satu chapter per sumber
    // tidak punya ceiling bermakna, dan ceiling gabungan bisa menang atas
    // kecepatan nyata.
    let oracle: komik_core::speed::SourceSpeedOracle =
        Arc::new(crate::resilience::stats::source_speed);
    let mut best = None;
    for (source, out) in candidates {
        let first_image = out
            .get("images")
            .and_then(Value::as_array)
            .and_then(|images| images.first())
            .and_then(Value::as_str);
        let preferred = match first_image {
            Some(url) => {
                crate::img::is_direct_cdn_url(url)
                    || crate::img::cached_raw_async(url).await.is_some()
            }
            None => false,
        };
        let speed = komik_core::speed::source_speed_rank(&source, Some(&oracle));
        let rank = (!preferred, speed);
        if best.as_ref().is_none_or(|(best_rank, _)| rank < *best_rank) {
            best = Some((rank, out));
        }
    }
    let (_, mut hit) = best?;
    if let Some(obj) = hit.as_object_mut() {
        obj.insert("from_cache".to_string(), json!(true));
        obj.insert("routing_reason".to_string(), json!("cached"));
    }
    Some(hit)
}

struct ChapterResponse {
    payload: Value,
    cache_hit: bool,
}

/// Jalankan `fanout` SEKALI untuk N request paralel pada chapter yang sama.
///
/// Pola sama dengan `series_gate`: ambil gerbang per key, lock, lalu
/// double-check cache (request yang menunggu mungkin mendapat hasil dari
/// pemenang gerbang). Kegagalan tidak di-cache — gerbang dilepas oleh drop
/// guard sehingga request berikutnya boleh mencoba lagi.
///
/// Double-check WAJIB ada di DALAM helper ini, bukan hanya di closure
/// pemanggil: mutex hanya MENYERIALKAN, ia tidak mendedupe. Tanpa cek di sini,
/// 16 task yang menunggu gerbang akan tetap menjalankan `fanout` satu per satu
/// setelah gerbang bebas (terbukti: test `chapter_paralel_sama_hanya_satu_fanout`
/// membaca 16, bukan 1). Karena itu `cached` disuntikkan sebagai parameter:
/// helper membaca ulang cache setelah memperoleh gerbang, sebelum memutuskan
/// memanggil `fanout`.
async fn chapter_single_flight<F, Fut, C>(
    gates: &ChapterGates,
    handle: &str,
    number: &str,
    locked_source: Option<&str>,
    cached: C,
    fanout: F,
) -> Result<ChapterResponse, AppError>
where
    C: Fn() -> Option<Value>,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Value, AppError>>,
{
    let key = chapter_gate_key_for(handle, number, locked_source);
    let gate = {
        let mut guard = gates.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    let _guard = gate.lock().await;
    // Request yang menunggu gerbang: kalau pemenang sudah mengisi cache,
    // pakai hasilnya dan JANGAN fan-out lagi. Inilah dedup sesungguhnya.
    if let Some(hit) = cached() {
        return Ok(ChapterResponse {
            payload: hit,
            cache_hit: true,
        });
    }
    fanout().await.map(|payload| ChapterResponse {
        payload,
        cache_hit: false,
    })
}

fn genre_slug(name: &str) -> String {
    let mut slug = String::with_capacity(name.len());
    let mut prev_dash = false;
    for ch in name.trim().to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    slug
}

fn manga_genre_chips(genres: &[String]) -> Vec<GenreChipOut> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for raw in genres {
        let name = raw.trim();
        if name.is_empty() {
            continue;
        }
        let id = genre_slug(name);
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        out.push(GenreChipOut {
            id,
            name: name.to_string(),
        });
    }
    out
}

fn extract_komiku_synopsis(raw: &Value) -> Option<String> {
    let series = raw.get("series")?;
    if let Some(s) = series.get("synopsis").and_then(Value::as_str) {
        let trimmed = s.trim();
        if !trimmed.is_empty() && trimmed != "-" {
            return Some(trimmed.to_string());
        }
    }
    if let Some(arr) = series.get("summary").and_then(Value::as_array) {
        let joined: Vec<&str> = arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "-")
            .collect();
        if !joined.is_empty() {
            return Some(joined.join("\n\n"));
        }
    }
    None
}

fn komiku_id_from_handle_or_merged(
    handle: &str,
    merged: Option<&komik_core::aggregator::MergedSeries>,
) -> Option<i64> {
    if let Some(id) = handle.strip_prefix("komiku:").and_then(|s| s.parse::<i64>().ok()) {
        return Some(id);
    }
    let m = merged?;
    if m.manga.source.as_str() == "komiku" {
        if let Ok(id) = m.manga.native_id.parse::<i64>() {
            return Some(id);
        }
    }
    m.chapters
        .iter()
        .find(|c| c.source.as_str() == "komiku")
        .and_then(|c| c.handle.strip_prefix("komiku:"))
        .and_then(|s| s.parse::<i64>().ok())
}

fn synopsis_cache_read(state: &UnifiedState, key: &str) -> Option<Option<String>> {
    state
        .synopsis_cache
        .lock()
        .ok()
        .and_then(|g| g.get(key).cloned())
}

async fn fetch_komiku_synopsis_cached(state: &UnifiedState, id: i64) -> Option<String> {
    let key = format!("komiku:{id}");
    if let Some(cached) = synopsis_cache_read(state, &key) {
        return cached;
    }
    let Ok(Ok(raw)) = time_catalog_stage(
        "series_synopsis_upstream",
        tokio::time::timeout(std::time::Duration::from_millis(1800), crate::api::series(id)),
    )
    .await
    else {
        return None;
    };
    let syn = extract_komiku_synopsis(&raw);
    if let Ok(mut guard) = state.synopsis_cache.lock() {
        if guard.len() >= SERIES_CACHE_MAX && !guard.contains_key(&key) {
            if let Some(old) = guard.keys().next().cloned() {
                guard.remove(&old);
            }
        }
        guard.insert(key, syn.clone());
    }
    syn
}

/// Bentuk JSON final respons series dari hasil union (dipakai jalur inline
/// dan refresh latar SWR — satu sumber kebenaran, tak ada duplikasi logika).
fn build_series_json(
    merged: &komik_core::aggregator::MergedSeries,
    pending: &[String],
    synopsis: Option<String>,
) -> serde_json::Value {
    let mut manga = MangaOut::from(&merged.manga);
    manga.genre = manga_genre_chips(&merged.manga.genres);
    // Sinopsis: hasil fetch khusus komiku MENANG (teks lebih lengkap); kalau
    // tidak ada, pakai sinopsis dari metadata union (adapter lain yang
    // menyediakan: shinigami `description`, mangaku `synopsis`, kiryuu/
    // komikindo meta description) — agar tampilan series seragam.
    manga.synopsis = synopsis.or(manga.synopsis);
    let chapters: Vec<ChapterRow> = merged.chapters.iter().map(ChapterRow::from).collect();
    // Bangun peta chapter PENUH per sumber (sebelum dedup union) untuk
    // `available_sources` yang akurat dan proyeksi override `?source=<id>`.
    let mut per_source_map = serde_json::Map::new();
    let mut all_source_rows: Vec<(String, String, String, Option<i64>)> = Vec::new();
    for sc in &merged.source_chapters {
        let mut rows: Vec<ChapterRow> = sc
            .chapters
            .iter()
            .map(|c| ChapterRow {
                number: c.number.clone(),
                title: c.title.clone(),
                native_id: c.native_id.clone(),
                updated_at: c.updated_at,
                source: sc.source.as_str().to_string(),
                handle: sc.handle.clone(),
            })
            .collect();
        // Terbaru dulu (konsisten dengan urutan daftar chapter union).
        rows.sort_by(|a, b| komik_core::union::cmp_chapter_number(&b.number, &a.number));
        for r in &rows {
            all_source_rows.push((
                r.source.clone(),
                r.handle.clone(),
                r.number.clone(),
                r.updated_at,
            ));
        }
        per_source_map.insert(
            sc.source.as_str().to_string(),
            serde_json::to_value(&rows).unwrap_or(Value::Null),
        );
    }
    let available_sources = if all_source_rows.is_empty() {
        build_available_sources(&chapters)
    } else {
        available_sources_from_rows(all_source_rows.iter().map(|(s, h, n, u)| {
            (s.as_str(), h.as_str(), n.as_str(), *u)
        }))
    };
    let mut body = json!({
        "manga": manga,
        "chapters": chapters,
        // Pick-list sumber yang tersedia (Fase-1 parsial / Fase-2 lengkap,
        // dihitung dari daftar chapter PENUH tiap sumber sebelum dedup).
        "available_sources": available_sources,
        // Internal cache-only: daftar chapter penuh per sumber untuk proyeksi
        // `?source=<id>` tanpa kehilangan chapter yang dimenangkan sumber lain
        // di union. Selalu dibuang oleh `series_project_source` sebelum dikirim.
        "_source_chapters": Value::Object(per_source_map),
        // Sumber manga PRIMARY (metadata tidak berubah oleh union).
        "source": merged.manga.source.as_str(),
        // Sumber representatif: chapter numerik utama terbesar (tie
        // SOURCE_PRIORITY); null kalau tak ada chapter numerik.
        "representative_source": merged
            .representative_source
            .as_ref()
            .map(|s| s.as_str().to_string()),
        // Sumber yang gagal saat pengumpulan union (partial failure).
        "failed_sources": merged
            .failed
            .iter()
            .map(|(s, _)| s.as_str().to_string())
            .collect::<Vec<_>>(),
        // Sumber lain yang BELUM tercermin (masih di-merge di background).
        // Respons dua-fase: non-empty berarti masih parsial — pemanggil
        // jangan cache & jangan beri Cache-Control max-age (teladani search).
        "pending": pending,
        "from_cache": merged.from_cache,
    });
    // Estimasi ritme rilis per sumber + sumber tercepat (fitur baru). Field
    // ADDITIVE: hanya disisipkan kalau ada datanya — payload lama (tanpa
    // estimasi) tetap identik byte-per-byte.
    if let Some(est) = &merged.release_estimates {
        crate::notif::cache_release_estimate(
            &komik_core::model::title_key(&merged.manga.title),
            est.clone(),
        );
        if let Ok(v) = serde_json::to_value(est) {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("release_estimates".to_string(), v);
            }
        }
    }
    body
}

/// Hitung union penuh 4 sumber dengan pagar budget total. Dipakai jalur inline
/// (Expired/kosong) dan refresh latar SWR.
async fn compute_series(
    state: &UnifiedState,
    handle: &str,
    last_source: Option<&str>,
) -> Result<serde_json::Value, AppError> {
    let direct_komiku_id = komiku_id_from_handle_or_merged(handle, None);
    let series_fut = tokio::time::timeout(
        UNIFIED_REQUEST_BUDGET,
        state.aggregator.series_merged(
            handle,
            SERIES_CHAPTER_LIMIT,
            None,
            last_source,
        ),
    );
    let (series_res, mut synopsis) = if let Some(id) = direct_komiku_id {
        let (r, syn) = tokio::join!(series_fut, fetch_komiku_synopsis_cached(state, id));
        (r, syn)
    } else {
        (series_fut.await, None)
    };
    let merged = match series_res {
        Ok(r) => r.map_err(classify_core_err)?,
        Err(_) => return Err(budget_err("series")),
    };
    if synopsis.is_none() {
        if let Some(id) = komiku_id_from_handle_or_merged(handle, Some(&merged)) {
            if Some(id) != direct_komiku_id {
                synopsis = fetch_komiku_synopsis_cached(state, id).await;
            }
        }
    }
    Ok(build_series_json(&merged, &[], synopsis))
}

/// Versi dua-fase `compute_series`: sajikan manga + daftar chapter SUMBER
/// PELAYAN seketika, sementara union lintas sumber di-merge di background.
/// Sumber yang belum tercermin dilaporkan via `pending` (field JSON non-empty).
async fn compute_series_dua_fase(
    state: &UnifiedState,
    handle: &str,
    last_source: Option<&str>,
) -> Result<serde_json::Value, AppError> {
    let direct_komiku_id = komiku_id_from_handle_or_merged(handle, None);
    let series_fut = time_catalog_stage(
        "series_primary",
        tokio::time::timeout(
            UNIFIED_REQUEST_BUDGET,
            state.aggregator.series_dua_fase(handle, SERIES_CHAPTER_LIMIT, None, last_source),
        ),
    );
    let (series_res, mut synopsis) = if let Some(id) = direct_komiku_id {
        let (r, syn) = tokio::join!(series_fut, fetch_komiku_synopsis_cached(state, id));
        (r, syn)
    } else {
        (series_fut.await, None)
    };
    let (merged, pending) = match series_res {
        Ok(r) => r.map_err(classify_core_err)?,
        Err(_) => return Err(budget_err("series")),
    };
    let pending: Vec<String> = pending.iter().map(|s| s.as_str().to_string()).collect();
    if synopsis.is_none() {
        if let Some(id) = komiku_id_from_handle_or_merged(handle, Some(&merged)) {
            if Some(id) != direct_komiku_id {
                if pending.is_empty() {
                    synopsis = fetch_komiku_synopsis_cached(state, id).await;
                } else {
                    synopsis = synopsis_cache_read(state, &format!("komiku:{id}")).flatten();
                }
            }
        }
    }
    Ok(build_series_json(&merged, &pending, synopsis))
}

/// Jalankan SATU refresh latar per handle (single-flight): ambil gerbang,
/// double-check (request lain mungkin sudah me-refresh), lalu hitung ulang
/// union + simpan ke cache. Kegagalan hanya di-log — pemanggil sudah
/// melayani stale, jadi endpoint tetap responsif.
fn spawn_series_refresh(state: Arc<UnifiedState>, handle: String, last_source: Option<String>, key: String) {
    tokio::spawn(async move {
        let gate = series_gate(&state.series_gates, &key);
        let _guard = gate.lock().await;
        {
            if let Some((CacheAge::Fresh, _)) = series_cache_read(&state.series_cache, &key) {
                return; // sudah di-refresh request lain saat menunggu gerbang
            }
        }
        let _permit = match state.series_fanout_permits.acquire().await {
            Ok(p) => p,
            Err(_) => return,
        };
        match compute_series(&state, &handle, last_source.as_deref()).await {
            Ok(out) => series_cache_put(&state.series_cache, key, out),
            Err(_) => tracing::warn!("refresh series latar gagal (dibiarkan, stale tetap dilayani)"),
        }
    });
}

/// GET /api/unified/series/{handle}/similar — one source-local candidate pool,
/// ranked by the core similarity scorer and cached as a final summary.
#[derive(Serialize)]
struct SimilarItemOut {
    handle: String,
    title: String,
    cover_url: Option<String>,
    manga_type: Option<String>,
    last_chapter: Option<String>,
    reason: String,
    score: u32,
}

async fn u_similar(
    State(state): State<Arc<crate::routes::AppState>>,
    Path(handle): Path<String>,
) -> Result<Json<Value>, AppError> {
    validate_handle(&handle)?;
    let unified = state.unified.clone();
    if let Some(items) = similar_cache_read(&unified.similar_cache, &handle) {
        return Ok(Json(json!({"handle": handle, "from_cache": true, "items": items})));
    }
    let gate = similar_gate(&unified.similar_gates, &handle);
    let _guard = gate.lock().await;
    if let Some(items) = similar_cache_read(&unified.similar_cache, &handle) {
        return Ok(Json(json!({"handle": handle, "from_cache": true, "items": items})));
    }

    let outcome = unified
        .aggregator
        .series_resolve_pref(&handle, SERIES_CHAPTER_LIMIT, None, None)
        .await
        .map_err(classify_core_err)?;
    let target = outcome.detail.manga;
    let source = unified
        .aggregator
        .sources
        .iter()
        .find(|source| source.id() == target.source)
        .ok_or_else(|| AppError::internal(format!("sumber {} tidak tersedia", target.source.as_str())))?;
    let candidates = if let Some(genre) = target.genres.first() {
        source.list(Some(genre), 1).await
    } else {
        source.popular(1).await
    }
    .map_err(|e| AppError::new(anyhow::anyhow!("gagal memuat kandidat serupa: {e:#}")))?;
    let items: Vec<SimilarItemOut> = komik_core::similar::rank(&target, candidates, 10)
        .into_iter()
        .map(|hit| SimilarItemOut {
            handle: hit.handle,
            title: hit.title,
            cover_url: hit.cover_url,
            manga_type: hit.manga_type,
            last_chapter: hit.last_chapter,
            reason: hit.reason,
            score: hit.score,
        })
        .collect();
    let items = serde_json::to_value(items)
        .map_err(|e| AppError::internal(format!("gagal membentuk similar: {e}")))?;
    similar_cache_put(&unified.similar_cache, handle.clone(), items.clone());
    Ok(Json(json!({"handle": handle, "from_cache": false, "items": items})))
}


/// umur < TTL → sajikan cache seketika; ≥ TTL dan < MAX_STALE → sajikan
/// stale seketika + refresh latar (single-flight); ≥ MAX_STALE / kosong →
/// hitung inline. Ini yang membuat kunjungan ulang series ~milidetik,
/// bukan 8-12 s (union 4 sumber, ~86% biaya untuk <1% chapter ekstra).
async fn u_series(
    State(state): State<Arc<crate::routes::AppState>>,
    Path(handle): Path<String>,
    Query(q): Query<SeriesQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let (value, has_pending) = u_series_inner(state, handle, q).await?;
    // Respons dua-fase (masih ada sumber di-merge di background): tanpa
    // max-age supaya browser/tidak disimpan — teladani, fase-2 search.
    let cache_control = if has_pending { "no-cache" } else { "public, max-age=15" };
    Ok(crate::routes::json_with_etag(
        &value,
        cache_control,
        crate::routes::if_none_match(&headers),
    ))
}

/// Isi penuh `u_series` (SWR + single-flight + fan-out). Dipisah jadi fungsi
/// dalam supaya handler tipis tinggal menempelkan ETag/Cache-Control.
/// Mengembalikan `(json, has_pending)`: `has_pending` = masih ada sumber lain
/// yang di-merge di background (respons parsial → jangan cache).
async fn u_series_inner(
    state: Arc<crate::routes::AppState>,
    handle: String,
    q: SeriesQuery,
) -> Result<(Value, bool), AppError> {
    validate_handle(&handle)?;
    let unified = state.unified.clone();
    let key = series_key(&handle, q.last_source.as_deref());
    // `?source=<id>` adalah proyeksi dari respons UNION yang sama — cache
    // tidak dipecah: pindah sumber dibaca dari satu entri (milliseconds).
    let wanted = series_source_override(q.source.as_deref());
    let project = |v: Value| series_project_source(&v, wanted.as_deref());

    // 1. SWR: segar -> seketika; basi -> sajikan stale + refresh latar;
    //    sangat basi / belum ada -> hitung inline di bawah.
    if let Some((age, hit)) = series_cache_read(&unified.series_cache, &key) {
        match age {
            CacheAge::Fresh => return Ok((project(hit), false)),
            CacheAge::Stale => {
                spawn_series_refresh(unified, handle, q.last_source, key);
                return Ok((project(hit), false));
            }
            CacheAge::Expired => {}
        }
    }

    // 2. Single-flight per handle: yang menang gerbang menghitung, sisanya
    //    menunggu lalu membaca cache yang baru diisi (bukan fan-out sendiri).
    let gate = series_gate(&unified.series_gates, &key);
    let _guard = gate.lock().await;

    // Double-check: bisa jadi request lain mengisi cache saat kita menunggu.
    if let Some((CacheAge::Fresh, hit)) = series_cache_read(&unified.series_cache, &key) {
        return Ok((project(hit), false));
    }

    // 3. Batasi fan-out serentak lintas handle (antre, bukan tolak).
    let _permit = unified
        .series_fanout_permits
        .acquire()
        .await
        .map_err(|_| AppError::new(anyhow::anyhow!("gerbang fan-out series ditutup")))?;

    // 4. Dua-fase: sajikan primary seketika, union di-merge di background.
    //    Kalau masih ada `pending` (sumber belum tercermin) → JANGAN cache
    //    hasil separuh; panggilan berikutnya menghitung ulang sampai penuh.
    let out = compute_series_dua_fase(&unified, &handle, q.last_source.as_deref()).await?;
    let has_pending = out["pending"].as_array().map(|a| !a.is_empty()).unwrap_or(false);
    if !has_pending {
        // Cache union tanpa proyeksi ?source — switching sumber instan.
        series_cache_put(&unified.series_cache, key, out.clone());
    }
    Ok((project(out), has_pending))
}

/// Klasifikasi galat core: "tidak ditemukan"/"tidak ada" = entitas absen
/// (404), sisanya upstream (502). JANGAN balas 502 untuk yang tidak ada
/// (plan cross-source A4: kegagalan jaringan ≠ chapter hilang).
fn classify_core_err(e: anyhow::Error) -> AppError {
    let msg = format!("{e:#}");
    if msg.contains("tidak ditemukan") || msg.contains("tidak ada") {
        AppError::not_found(msg)
    } else {
        AppError::new(anyhow::anyhow!(msg))
    }
}

/// Galat saat budget request unified habis. Sengaja 502 (upstream), bukan
/// 504: kontrak frontend sudah mengenal 502 + hint "sumber lambat".
fn budget_err(op: &str) -> AppError {
    AppError::new(anyhow::anyhow!(
        "permintaan {op} melebihi batas {} detik (sumber lambat/tidak merespons)",
        UNIFIED_REQUEST_BUDGET.as_secs()
    ))
}

/// Halaman chapter lintas sumber: {title, number, source, images, prev, next,
/// switched_from, note}. SATU panggilan `read_chapter_any`: kalau chapter
/// tidak ada di sumber handle (atau gambarnya kosong), core ambil dari sumber
/// lain yang punya judul sama; `prev`/`next` objek {number,source,handle}
/// selalu dari sumber yang MELAYANI.
/// Header `Link: rel=preload` sengaja DIHAPUS. A/B kontrol-valid di Chromium
/// membuktikan header pada respons `fetch()` JSON itu INERT: selisih
/// first-img-minus-API 43.5 ms (tanpa) vs 44 ms (dengan), semua `/img`
/// ber-initiator `img`. Kontrak handler kembali `Res<Value>` seperti lainnya.
#[derive(Deserialize, Default)]
struct ChapterQuery {
    refresh: Option<String>,
    /// Kunci sumber manual dari `?source=`. Core TIDAK akan meng-override
    /// kunci ini dengan routing kecepatan; hanya dipakai untuk isolasi cache.
    source: Option<String>,
}

async fn u_chapter(
    State(state): State<Arc<crate::routes::AppState>>,
    Path((handle, number)): Path<(String, String)>,
    Query(q): Query<ChapterQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    validate_handle(&handle)?;
    let refresh = q
        .refresh
        .as_deref()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let requested_source = series_source_override(q.source.as_deref());
    // `None` = mode Auto: core boleh melakukan speed routing. `Some(...)` =
    // kunci manual: core tidak boleh meng-override sumber pilihan user.
    let locked_source = match requested_source {
        Some(s) if s != "auto" && s != "semua" => Some(s),
        _ => None,
    };
    let state = state.unified.clone();
    // Lebar reader yang diminta klien (`X-Komik-Width`), dibulatkan ke
    // {480,640,900,1280}: warm-up HD memakai angka yang SAMA dengan `/img?w=`
    // berikutnya, jadi panel pertama mendarat di RAM bukan di antrean encode.
    let target_w = headers
        .get("x-komik-width")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u32>().ok())
        .map_or(640, crate::img::snap_reader_width);
    let value = u_chapter_request(
        state,
        handle,
        number,
        refresh,
        locked_source.as_deref(),
        target_w,
    )
    .await?;
    let images_empty = value
        .get("images")
        .and_then(Value::as_array)
        .is_none_or(Vec::is_empty);
    // refresh / payload kosong TIDAK BOLEH di-cache (implisit maupun SW).
    let cache_control = if refresh || images_empty {
        "no-store, no-cache, must-revalidate"
    } else {
        "public, max-age=15, stale-while-revalidate=30"
    };
    Ok(crate::routes::json_with_etag(
        &value,
        cache_control,
        crate::routes::if_none_match(&headers),
    ))
}

async fn u_chapter_request(
    state: Arc<UnifiedState>,
    handle: String,
    number: String,
    refresh: bool,
    locked_source: Option<&str>,
    target_w: u32,
) -> Result<Value, AppError> {
    // Budget total: series_resolve + read_chapter_any berurutan, masing-masing
    // bisa fallback antar sumber. Tanpa batas, dua jalur ini bisa menumpuk
    // timeout jauh melewati 6 s per sumber.
    let res = match tokio::time::timeout(
        UNIFIED_REQUEST_BUDGET,
        u_chapter_inner(state, handle, number, refresh, locked_source, target_w),
    )
    .await
    {
        Ok(r) => r,
        Err(_) => Err(budget_err("chapter")),
    };
    if !refresh {
        // The payload's `from_cache` also includes hits in the aggregator.
        crate::resilience::stats::record_cache(
            "chapter",
            res.as_ref().is_ok_and(|response| response.cache_hit),
        );
    }
    res.map(|response| response.payload)
}

async fn u_chapter_inner(
    state: Arc<UnifiedState>,
    handle: String,
    number: String,
    refresh: bool,
    locked_source: Option<&str>,
    target_w: u32,
) -> Result<ChapterResponse, AppError> {
    // Next-chapter prediction is driven by the client's reading progress.
    let key = chapter_gate_key_for(&handle, &number, locked_source);
    // Auto-only: manual (`?source=`) TIDAK boleh menyentuh cache Auto atau
    // cache milik sumber lain.
    let auto = locked_source.is_none();

    // 1a. Exact key fresh -> seketika.
    if !refresh {
        if let Some(mut hit) = chapter_cache_get(&state.chapter_cache, &key) {
            if let Some(images) = hit.get("images").and_then(Value::as_array) {
                let urls: Vec<String> = images
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
                crate::img::headstart_chapter_images_for_width(&urls, target_w);
                // 0ms: hanya baca MICRO_CACHE yang sudah ada. Jangan tunggu
                // 50ms/90ms saat cold — headstart di atas yang mengerjakan
                // fetch upstream secara detached, tanpa abort.
                let previews = crate::img::cached_micro_previews(&urls, 3);
                if let Some(obj) = hit.as_object_mut() {
                    obj.insert("micro_previews".to_string(), json!(previews));
                }
            }
            if let Some(obj) = hit.as_object_mut() {
                obj.insert("from_cache".to_string(), json!(true));
                let reason = if auto { "cached" } else { "manual" };
                obj.insert("routing_reason".to_string(), json!(reason));
            }
            return Ok(ChapterResponse {
                payload: hit,
                cache_hit: true,
            });
        }
        // 1b. Priority 1 lintas-handle: handle lain pada seri yang sama.
        if auto {
            if let Some(tkey) = known_title_key(&state, &handle) {
                if let Some(mut hit) =
                    chapter_cache_cross_handle_get(&state, &handle, &number, &tkey).await
                {
                    if let Some(images) = hit.get("images").and_then(Value::as_array) {
                        let urls: Vec<String> = images
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect();
                        // Warm current-chapter images, as on an exact cache hit.
                        crate::img::headstart_chapter_images_for_width(&urls, target_w);
                        let previews = crate::img::cached_micro_previews(&urls, 3);
                        if let Some(obj) = hit.as_object_mut() {
                            obj.insert("micro_previews".to_string(), json!(previews));
                        }
                    }
                    return Ok(ChapterResponse {
                        payload: hit,
                        cache_hit: true,
                    });
                }
            }
        }
    }

    // 2. Single-flight per chapter. Pemenang gerbang menghitung; sisanya
    //    menunggu, lalu `chapter_single_flight` membaca ulang cache SEBELUM
    //    memutuskan fan-out (itu dedup sesungguhnya — mutex hanya menyerialkan).
    //    Tanpa ini 16 request paralel = 16 fan-out: terukur komiku +32 /
    //    kiryuu +16 untuk satu chapter.
    chapter_single_flight(
        &state.chapter_gates,
        &handle,
        &number,
        locked_source,
        || {
            if refresh {
                return None;
            }
            chapter_cache_get(&state.chapter_cache, &key).map(|mut hit| {
                if let Some(obj) = hit.as_object_mut() {
                    obj.insert("from_cache".to_string(), json!(true));
                    obj.insert(
                        "routing_reason".to_string(),
                        json!(if auto { "cached" } else { "manual" }),
                    );
                }
                hit
            })
        },
        || {
            let state = state.clone();
            let key = key.clone();
            let handle = handle.clone();
            let number = number.clone();
            async move {
                let out = fetch_chapter_payload(
                    &state, &handle, &number, refresh, locked_source, target_w,
                )
                .await?;
                // refresh sukses mengganti entri lama; refresh gagal TIDAK
                // menimpa cache (error dilempar sebelum `chapter_cache_put`).
                chapter_cache_put(&state.chapter_cache, key, out.clone());
                Ok(out)
            }
        },
    )
    .await
}

/// Fan-out chapter sesungguhnya: SATU `read_chapter_any` + bentuk JSON final.
/// Dipisah dari `u_chapter_inner` supaya cache/gerbang di atasnya tidak
/// menduplikasi logika bentuk respons.
///
/// Mengembalikan `Value` MENTAH (bukan `Res<Value>` = `Result<Json<Value>, _>`)
/// karena pemanggilnya membungkus sendiri: lapisan cache menyimpan `Value` dan
/// handler membalas `Json`. Mengembalikan `Json` di sini membuat pemanggil
/// membungkus dua kali (`Json(Json(..))`) — itu error tipe yang sudah terjadi.
async fn fetch_chapter_payload(
    state: &UnifiedState,
    handle: &str,
    number: &str,
    refresh: bool,
    locked_source: Option<&str>,
    target_w: u32,
) -> Result<Value, AppError> {
    let out = if refresh {
        state
            .aggregator
            .read_chapter_any_fresh(handle, number, locked_source, SERIES_CHAPTER_LIMIT)
            .await
            .map_err(classify_core_err)?
    } else {
        state
            .aggregator
            .read_chapter_any(handle, number, locked_source, SERIES_CHAPTER_LIMIT)
            .await
            .map_err(classify_core_err)?
    };
    register_image_urls(&out.pages.images);
    // Panel 0..5 di-headstart dari index 0 (task detached, tidak di-abort).
    // TIDAK ada lagi tunggu 90ms saat cold: micro preview dibaca 0ms dari
    // cache; panel 0..2 diprioritaskan HEADSTART di sini.
    crate::img::headstart_chapter_images_for_width(&out.pages.images, target_w);
    // title_key + judul SERIES sudah diperoleh `read_chapter_any` saat resolve
    // (tanpa round-trip upstream tambahan). Sebelumnya kita `series_resolve`
    // dulu hanya untuk metadata ini — itu SATU resolve upstream penuh yang
    // redundan karena `read_chapter_any` resolve lagi di dalamnya. Kalau
    // gagal kosong, fallback ke judul chapter seperti sebelumnya.
    let key = match out.series_title_key.as_deref() {
        Some(k) if !k.is_empty() => k.to_string(),
        _ => title_key(&out.pages.title),
    };
    let series_title = out.series_title.as_deref().filter(|t| !t.is_empty());
    // `image_sizes` diisi dari cache /img yang sudah ada (BE-3): dimensi asli
    // direkam `img::resize_encode` saat encode sukses, keyed by upstream URL.
    // HIT → Some((w,h)); MISS → None (frontend fallback rasio 0.685). Ini
    // memperbaiki CLS residual tanpa biaya network (probe range-GET upstream
    // yang dulu sia-sia dihapus).
    let image_sizes = crate::img::known_orig_dims_batch(&out.pages.images).await;
    let micro_previews = crate::img::cached_micro_previews(&out.pages.images, 3);
    // `direct_cdn_enabled` + cover dikirim dari server supaya Reader tidak
    // perlu extra RTT `/api/health` / `/api/unified/series` saat cold.
    let direct_cdn_enabled = crate::routes::direct_cdn_enabled();
    let cover_url = state
        .series_cache
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .values()
                .find_map(|(_at, v)| {
                    v.get("manga")
                        .and_then(|m| m.get("title_key"))
                        .and_then(Value::as_str)
                        .filter(|tk| *tk == key)
                        .and_then(|_| v.get("manga")?.get("cover_url")?.as_str())
                        .map(str::to_string)
                })
        });
    let images_empty = out.pages.images.is_empty();
    Ok(json!({
        "title": out.pages.title,
        "number": out.pages.number,
        "source": out.pages.source.as_str(),
        "title_key": key,
        "series_title": series_title,
        "cover_url": cover_url,
        "direct_cdn_enabled": direct_cdn_enabled,
        "images": out.pages.images,
        "image_sizes": image_sizes,
        "micro_previews": micro_previews,
        "images_empty": images_empty,
        "prev": out.prev,
        "next": out.next,
        "switched_from": out.switched_from.as_ref().map(|s| s.as_str()),
        "routed_by_speed": out.routed_by_speed,
        "from_cache": out.from_cache,
        "routing_reason": out.routing_reason,
        "note": out.note,
    }))
}

/// Warm-up SPESULATIF saat server mengirim HTML reader: jalankan jalur chapter
/// yang SAMA (single-flight + cache) secara detached supaya upstream + Panel
/// 0..2 mulai diunduh SELAMA HTML melintasi Cloudflare Tunnel. Tidak menunda
/// respons HTML dan tidak pernah mengembalikan error ke request halaman.
pub fn speculative_warm_chapter(state: Arc<UnifiedState>, handle: String, number: String) {
    tokio::spawn(async move {
        let start = std::time::Instant::now();
        match u_chapter_inner(state, handle.clone(), number.clone(), false, None, 640).await {
            Ok(_) => tracing::info!(
                "speculative warm chapter {handle}/{number} selesai dalam {:?}",
                start.elapsed()
            ),
            Err(e) => tracing::debug!(
                "speculative warm chapter {handle}/{number} gagal: {e:?}"
            ),
        }
    });
}

// ------------------------------------- P0.3 chapter-map & img-dims (reader)

#[derive(Deserialize)]
struct ChapterMapQuery {
    title_key: Option<String>,
    number: Option<String>,
}

/// Cari entri series di union series cache berdasarkan `title_key`, lalu
/// kumpulkan chapter yang nomornya cocok dengan `number` (perbandingan via
/// `chapter_number_key`, jadi "04" == "4" == "4.0").
///
/// CACHE-ONLY: memindai cache union series MEMORI saja, tanpa fan-out
/// upstream — cache dingin = `None` (404). Entri disk (`epp-series/`)
/// dipromosikan ke memori oleh `series_cache_read` saat halaman series
/// dibuka, jadi reader selalu menemukan series yang baru dilihat user.
///
/// `None` = title_key belum ada di cache; `Some(vec)` = entri ketemu (vec
/// bisa kosong kalau nomor tidak cocok). Dedup per `(source, handle, nomor
/// ternormalisasi)` supaya beberapa key cache untuk series yang sama (handle
/// + sticky source) tidak menggandakan match yang identik.
fn chapter_map_lookup(
    cache: &std::sync::Mutex<SeriesCache>,
    title_key: &str,
    number: &str,
) -> Option<Vec<Value>> {
    let guard = cache.lock().ok()?;
    let wanted = komik_core::model::chapter_number_key(number);
    let mut matches: Vec<Value> = Vec::new();
    let mut seen: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
    let mut found_series = false;
    for (_at, out) in guard.values() {
        let cached_key = out
            .get("manga")
            .and_then(|m| m.get("title_key"))
            .and_then(Value::as_str);
        if cached_key != Some(title_key) {
            continue;
        }
        found_series = true;
        let Some(chapters) = out.get("chapters").and_then(Value::as_array) else {
            continue;
        };
        for c in chapters {
            let num = c.get("number").and_then(Value::as_str).unwrap_or("");
            if komik_core::model::chapter_number_key(num) != wanted {
                continue;
            }
            let source = c.get("source").and_then(Value::as_str).unwrap_or("");
            let handle = c.get("handle").and_then(Value::as_str).unwrap_or("");
            // chapter_id = native_id chapter di sumber pemiliknya.
            let chapter_id = c.get("native_id").and_then(Value::as_str).unwrap_or("");
            if seen.insert((source.to_string(), handle.to_string())) {
                matches.push(json!({
                    "source": source,
                    "handle": handle,
                    "number": num,
                    "chapter_id": chapter_id,
                }));
            }
        }
    }
    found_series.then_some(matches)
}

/// GET /api/unified/chapter-map?title_key=&number=
/// -> 200 {title_key, number, matches:[{source,handle,number,chapter_id}]}
///
/// P0.3 reader: mapping SATU nomor chapter ke semua sumber yang punya nomor
/// sama untuk series identik (`title_key`). Tanpa fan-out upstream: 400
/// kalau parameter kosong, 404 kalau `title_key` belum ada di cache union
/// series (frontend selalu membuka halaman series dulu, jadi cache-nya
/// hangat ketika endpoint ini dipanggil).
async fn u_chapter_map(
    State(state): State<Arc<crate::routes::AppState>>,
    Query(q): Query<ChapterMapQuery>,
) -> Res<Value> {
    let title_key = q.title_key.unwrap_or_default();
    let number = q.number.unwrap_or_default();
    if title_key.trim().is_empty() || number.trim().is_empty() {
        return Err(AppError::bad_request(
            "parameter title_key dan number wajib diisi (query string)",
        ));
    }
    let title_key = title_key.trim().to_string();
    let number = number.trim().to_string();
    let Some(matches) = chapter_map_lookup(&state.unified.series_cache, &title_key, &number)
    else {
        return Err(AppError::not_found(format!(
            "title_key '{title_key}' belum ada di cache (buka /series dulu)"
        )));
    };
    Ok(Json(json!({
        "title_key": title_key,
        "number": number,
        "matches": matches,
    })))
}

pub(crate) async fn draft_preview_frame(i: usize, url: &str) -> String {
    match crate::img::get_or_create_preview_for_draft(url).await {
        Ok((w, h, _b64, draft)) => format!("data: {{\"i\":{i},\"w\":{w},\"h\":{h},\"b64\":\"{draft}\"}}\n\n"),
        Err(_) => format!("data: {{\"i\":{i},\"error\":\"preview failed\"}}\n\n"),
    }
}

pub(crate) async fn img_draft_frames(
    urls: Vec<String>,
    start: Option<usize>,
    skip: Vec<usize>,
    tx: tokio::sync::mpsc::Sender<Result<axum::body::Bytes, std::convert::Infallible>>,
) -> usize {
    let len = urls.len();
    if len == 0 || tx.is_closed() {
        return 0;
    }
    let start = start.unwrap_or(0).min(len.saturating_sub(1));
    let mut skipped = std::collections::HashSet::with_capacity(skip.len());
    for i in skip {
        if i < len {
            skipped.insert(i);
        }
    }
    // Jendela fokus ±8 panel (maks 16 frame dari `start`): `start` diprioritaskan
    // lebih dulu, lalu panel setelahnya hingga `hi`, lalu panel sebelumnya mundur.
    let lo = start.saturating_sub(8);
    let hi = (lo + 16).min(len);
    let ordered: Vec<usize> = (start..hi)
        .chain((lo..start).rev())
        .filter(|i| !skipped.contains(i))
        .take(16)
        .collect();
    let mut set = tokio::task::JoinSet::new();
    let mut sent = 0usize;
    for (seq, i) in ordered.iter().enumerate() {
        if tx.is_closed() {
            set.abort_all();
            return sent;
        }
        if !crate::hosts::host_allowed(&urls[*i]) {
            continue;
        }
        let limit = if seq < 4 { 2 } else { 1 };
        while set.len() >= limit {
            tokio::select! {
                _ = tx.closed() => {
                    set.abort_all();
                    return sent;
                }
                res = set.join_next() => {
                    if let Some(Ok(Some(frame))) = res {
                        if tx.send(Ok(axum::body::Bytes::from(frame))).await.is_err() {
                            set.abort_all();
                            return sent;
                        }
                        sent += 1;
                    }
                }
            }
        }
        let url = urls[*i].clone();
        let idx = *i;
        set.spawn(async move { Some(draft_preview_frame(idx, &url).await) });
    }
    while !set.is_empty() {
        tokio::select! {
            _ = tx.closed() => {
                set.abort_all();
                return sent;
            }
            res = set.join_next() => {
                match res {
                    Some(Ok(Some(frame))) => {
                        if tx.send(Ok(axum::body::Bytes::from(frame))).await.is_err() {
                            set.abort_all();
                            return sent;
                        }
                        sent += 1;
                    }
                    Some(_) => {}
                    None => break,
                }
            }
        }
    }
    sent
}

pub(crate) struct ChannelStream {
    rx: tokio::sync::mpsc::Receiver<Result<axum::body::Bytes, std::convert::Infallible>>,
}

impl Stream for ChannelStream {
    type Item = Result<axum::body::Bytes, std::convert::Infallible>;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        std::pin::Pin::new(&mut self.rx).poll_recv(cx)
    }
}

pub(crate) async fn u_img_drafts_stream(Json(body): Json<Value>) -> Response {
    let urls: Vec<String> = body.get("urls")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    if urls.len() > 250 {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "urls terlalu banyak (maks 250)" }))).into_response();
    }
    let start = body.get("start").and_then(Value::as_u64).map(|v| v as usize);
    let skip: Vec<usize> = body
        .get("skip")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_u64).map(|v| v as usize).collect())
        .unwrap_or_default();
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<axum::body::Bytes, std::convert::Infallible>>(8);
    tokio::spawn(async move {
        img_draft_frames(urls, start, skip, tx.clone()).await;
        let _ = tx
            .send(Ok(axum::body::Bytes::from_static(
                b"data: {\"done\":true}\n\n",
            )))
            .await;
    });
    let mut resp = Body::from_stream(ChannelStream { rx }).into_response();
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache, no-transform"));
    h.insert("x-accel-buffering", HeaderValue::from_static("no"));
    resp
}

#[derive(Deserialize)]
struct ImgDimsQuery {
    u: Option<String>,
    url: Option<String>,
}

/// GET /api/unified/img-dims?u=<url> (alias `url=`)
/// -> 200 {w,h} | 404 {error:"dimensi belum tersedia"} | 403 | 400
///
/// P0.3 reader: dimensi asli gambar dari cache `/img` (tanpa network) supaya
/// frontend bisa reserve tinggi halaman SEBELUM decode (CLS). Guard SSRF
/// sama dengan proxy `/img`: hanya host yang lolos `host_allowed`, URL >
/// 2048 byte ditolak 403.
async fn u_img_dims(Query(q): Query<ImgDimsQuery>) -> Response {
    let u = q.u.or(q.url).unwrap_or_default();
    img_dims_response(&u)
}

/// Inti `u_img_dims` tanpa extractor — bisa diuji langsung.
fn img_dims_response(u: &str) -> Response {
    if u.trim().is_empty() {
        return AppError::bad_request("parameter u (atau url) kosong").into_response();
    }
    if u.len() > 2048 || !crate::hosts::host_allowed(u) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "host/URL gambar tidak diizinkan" })),
        )
            .into_response();
    }
    match crate::img::known_orig_dims(u) {
        Some((w, h)) => (StatusCode::OK, Json(json!({ "w": w, "h": h }))).into_response(),
        None => AppError::not_found("dimensi belum tersedia").into_response(),
    }
}

// --------------------------------------------------- unduhan PDF (rak buku)

/// Daftarkan URL gambar ke allowlist dinamis `hosts.rs` (CDN yang berputar,
/// mis. Komikindo). Dipanggil untuk cover adapter (via `MangaOut::from`) dan
/// URL halaman chapter sebelum dipakai proxy `/img`/PDF/`img-dims` — semua
/// jalur fetch server-side wajib host-nya lolos `host_allowed`.
fn register_image_urls(urls: &[String]) {
    for u in urls {
        crate::hosts::register_trusted_image_url(u);
    }
}

/// Direktori unduhan: default `<users_dir>/downloads` (relatif ke CWD server =
/// D:/project/komiku-server), bisa dioverride lewat env `KOMIKU_DOWNLOADS_DIR`.
/// Di bawah `users_dir()` supaya state per-akun (`index/<username>.json`)
/// hidup berdampingan dengan `users/<username>.json`.
fn download_dir() -> std::path::PathBuf {
    std::env::var_os("KOMIKU_DOWNLOADS_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| users_dir().join("downloads"))
}

/// Selang sapu TTL: tiap 1 jam. Entri yang lebih tua dari 24 jam dibuang
/// (lihat `downloads::TTL_SECS`).
const SWEEP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60 * 60);

/// Satu instance store untuk seluruh proses (pola sama seperti `aggregator()`).
///
/// Tidak lagi OnceLock statis — store dipegang di [`UnifiedState`]. Sapu TTL
/// (TTL 24 jam) di-spawn sekali saat state dibuat (lihat [`UnifiedState::new`]).
fn store(state: &UnifiedState) -> anyhow::Result<Arc<DownloadStore>> {
    state
        .download_store
        .as_ref()
        .cloned()
        .map_err(|e| anyhow::anyhow!("store unduhan tidak tersedia: {e}"))
}

/// Cek boot: buka store unduhan sekali supaya direktori yang tidak bisa
/// ditulis ketahuan SAAT START, bukan saat user pertama menekan "Unduh PDF".
/// Galat dikembalikan apa adanya (tidak ditelan) agar log boot menunjuk path
/// penyebabnya. Sengaja TIDAK mematikan proses: gangguan disk unduhan tidak
/// boleh ikut mematikan fitur baca; endpoint unduhan akan membalas 500 jelas.
pub fn init_download_store(state: &UnifiedState) -> anyhow::Result<()> {
    store(state).map(|_| ())
}

/// Konkurensi pengambilan gambar per chapter (chapter biasanya 10-60 halaman).
/// Berapa gambar chapter diambil PARALEL saat merakit PDF. Kecil = puncak RAM
/// lebih rendah (byte in-flight sedikit) dengan tukar waktu. 6 → 3 menghemat
/// puncak ~separuh; di VPS kecil itu lebih berharga daripada beberapa detik.
const PAGE_CONCURRENCY: usize = 3;

/// Batas TOTAL satu unduhan PDF (resolve series + ambil semua gambar +
/// encode). Timeout per gambar tetap ada, ini pagar keseluruhan.
const DOWNLOAD_PDF_BUDGET: std::time::Duration = std::time::Duration::from_secs(120);

/// Pagar konkurensi generate PDF (disk-exhaustion / DoS): tanpa ini N tab
/// bisa memicu N generate_pdf paralel (gambar + encode + tulis disk).
const MAX_CONCURRENT_PDF: usize = 2;

/// Semaphore statis bersama untuk semua unduhan PDF. OnceLock karena
/// Semaphore tidak bisa const-construct.
fn pdf_permits() -> &'static tokio::sync::Semaphore {
    static PERMITS: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    PERMITS.get_or_init(|| tokio::sync::Semaphore::new(MAX_CONCURRENT_PDF))
}

#[derive(Deserialize)]
struct DownloadPdfReq {
    handle: String,
    number: String,
}

/// Query `POST /api/unified/download-pdf`: `?async=1` memilih jalur job
/// async (202 + job latar), tanpa itu (atau dengan `?sync=1`) jalur sinkron
/// lama dipertahankan 100%.
#[derive(Deserialize, Default)]
struct DownloadPdfQuery {
    /// `?async=1` → mode async. Nilai lain ("0", "true", ...) tetap sinkron.
    #[serde(rename = "async")]
    async_mode: Option<String>,
    /// `?sync=1` memaksa jalur sinkron — MENANG atas `async=1`, jadi client
    /// lama bisa selalu memaksa jalur lama tanpa peduli flag lain.
    sync: Option<String>,
}

/// Pemilih mode: async HANYA bila `?async=1` PAS dipasang dan `?sync=1`
/// TIDAK ada. Semua bentuk lain = jalur sinkron lama (kompatibilitas penuh).
fn wants_async(q: &DownloadPdfQuery) -> bool {
    q.sync.is_none() && q.async_mode.as_deref() == Some("1")
}

/// Referer paling generik untuk host gambar: `https://host/`. Adapter sumber
/// (shinigami) sudah pakai pola ini; gambar komiku/mangaku/kiryuu tidak
/// memverifikasi nilai spesifik.
fn referer_for(url: &str) -> String {
    if let Some(rest) = url.strip_prefix("https://") {
        if let Some(host) = rest.split(['/', '?', '#']).next() {
            if host.eq_ignore_ascii_case("id.mgkomik.cc")
                || host.eq_ignore_ascii_case("web1.mgkomik.cc")
                || host.eq_ignore_ascii_case("static2.mgis.my.id")
                || host.eq_ignore_ascii_case("static1.mgis.my.id")
                || host.eq_ignore_ascii_case("static.mgis.my.id")
            {
                return "https://web1.mgkomik.cc/".to_string();
            }
        }
    }
    match url.find("://").and_then(|i| url[i + 3..].find('/')) {
        Some(rel) => {
            let end = url.find("://").unwrap() + 3 + rel;
            format!("{}/", &url[..end])
        }
        None => format!("{url}/"),
    }
}

/// Klien bersama untuk gambar chapter. Dulu satu Client dibuat PER GAMBAR
/// (10-60 halaman = 10-60 handshake + connection pool baru) — penyebab utama
/// PDF lambat (P1-4a). Satu client = keep-alive & pool dipakai ulang; timeout
/// tetap PER REQUEST supaya satu host macet tidak menahan seluruh batch.
/// Klien ini dipegang di [`UnifiedState::image_client`] (bukan OnceLock).
/// Batas satu gambar (termasuk baca body).
const IMAGE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Ambil satu gambar chapter server-side. Host WAJIB di allowlist `hosts.rs`
/// (guard SSRF) + UA mobile + Referer host.
async fn fetch_image(client: &reqwest::Client, url: &str) -> anyhow::Result<Vec<u8>> {
    if !crate::hosts::host_allowed(url) {
        anyhow::bail!("host gambar tidak diizinkan ({url})");
    }
    crate::img::get_or_fetch_raw_with(url, async {
        let response = client
            .get(url)
            .timeout(IMAGE_TIMEOUT)
            .header(reqwest::header::REFERER, referer_for(url))
            .send()
            .await
            .map_err(|err| err.to_string())?;
        crate::img::read_image_response(response).await
    })
    .await
    .map_err(anyhow::Error::msg)
}

/// Ukuran asli (width×height) satu gambar chapter. Dibaca dari byte pertama
/// (range GET), tanpa decode penuh — murah untuk semua CDN. Dipakai reader
/// untuk reserve tinggi halaman SEBELUM decode (perbaikan CLS). `None` kalau
/// gagal dibaca (mis. host tidak diizinkan / bukan gambar).
#[allow(dead_code)]
async fn probe_image_dim(client: &reqwest::Client, url: &str) -> Option<(u32, u32)> {
    // Reuse byte mentah cache /img kalau halaman ini pernah diminta reader —
    // nol round-trip ke CDN. Kalau belum, range GET kecil.
    if let Some(bytes) = crate::img::cached_raw_async(url).await {
        return parse_img_dims(&bytes);
    }
    if !crate::hosts::host_allowed(url) {
        return None;
    }
    let mut resp = client
        .get(url)
        .timeout(IMAGE_TIMEOUT)
        .header(reqwest::header::REFERER, referer_for(url))
        .header(reqwest::header::RANGE, "bytes=0-255")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let mut prefix = Vec::with_capacity(256);
    while let Some(chunk) = resp.chunk().await.ok()? {
        prefix.extend_from_slice(&chunk[..chunk.len().min(256 - prefix.len())]);
        if prefix.len() == 256 {
            break;
        }
    }
    parse_img_dims(&prefix)
}

/// Parse dimensi dari header gambar (tanpa decode penuh). Mendukung JPEG
/// (SOF0/1/2), PNG (IHDR), WebP (VP8X), dan GIF.
fn parse_img_dims(b: &[u8]) -> Option<(u32, u32)> {
    if b.starts_with(b"\xff\xd8") {
        // JPEG: scan marker sampai SOF; skip panjang segmen lain.
        let mut i = 2usize;
        while i + 9 <= b.len() {
            if b[i] != 0xff {
                i += 1;
                continue;
            }
            let m = b[i + 1];
            if (0xc0..=0xcf).contains(&m) && m != 0xc4 && m != 0xc8 && m != 0xcc {
                let h = u16::from_be_bytes([b[i + 5], b[i + 6]]) as u32;
                let w = u16::from_be_bytes([b[i + 7], b[i + 8]]) as u32;
                return Some((w, h));
            }
            if m == 0xda {
                break; // SOS: header selesai
            }
            let seg = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
            if seg < 2 {
                break;
            }
            i += 2 + seg;
        }
        None
    } else if b.starts_with(b"\x89PNG\r\n\x1a\n") && b.len() >= 24 {
        let w = u32::from_be_bytes([b[16], b[17], b[18], b[19]]);
        let h = u32::from_be_bytes([b[20], b[21], b[22], b[23]]);
        Some((w, h))
    } else if b.starts_with(b"RIFF")
        && b.get(8..12) == Some(b"WEBP")
        && b.len() >= 30
        && b.get(12..16) == Some(b"VP8X")
    {
        let w = 1 + u32::from_le_bytes([b[24], b[25], b[26], 0]);
        let h = 1 + u32::from_le_bytes([b[27], b[28], b[29], 0]);
        Some((w, h))
    } else if b.starts_with(b"GIF8") && b.len() >= 10 {
        let w = u16::from_le_bytes([b[6], b[7]]) as u32;
        let h = u16::from_le_bytes([b[8], b[9]]) as u32;
        Some((w, h))
    } else {
        None
    }
}

/// Probe dimensi untuk SEMUA halaman chapter, konkuren per batch, urutan
/// dipertahankan. `None` per-halaman = tidak diketahui.
///
/// Tidak lagi dipanggil dari respons chapter (lihat `u_chapter_inner`): probe
/// ini satu range-GET upstream per halaman dan 59% hasilnya `null` untuk WebP
/// lossy. Disimpan (bukan dihapus) karena masih bisa dipakai kalau `image_sizes`
/// nanti di-cache per chapter (Fix B).
#[allow(dead_code)]
async fn probe_dims(client: &reqwest::Client, urls: &[String]) -> Vec<Option<(u32, u32)>> {
    const PROBE_CONCURRENCY: usize = 8;
    let mut slots: Vec<Option<Option<(u32, u32)>>> = vec![None; urls.len()];
    for (bi, chunk) in urls.chunks(PROBE_CONCURRENCY).enumerate() {
        let mut set = tokio::task::JoinSet::new();
        for (i, url) in chunk.iter().enumerate() {
            let url = url.clone();
            let client = client.clone();
            set.spawn(async move {
                (bi * PROBE_CONCURRENCY + i, probe_image_dim(&client, &url).await)
            });
        }
        while let Some(j) = set.join_next().await {
            if let Ok((idx, dim)) = j {
                slots[idx] = Some(dim);
            }
        }
    }
    slots.into_iter().map(|s| s.unwrap_or(None)).collect()
}

/// Ambil semua gambar chapter secara konkuren, dengan urutan dipertahankan.
///
/// Memori: SEMUA byte halaman ditahan sampai PDF dirakit — itu tak terhindarkan
/// karena `write_pdf_bytes` butuh seluruh set sekaligus. Yang bisa ditekan
/// adalah puncak sementara: `PAGE_CONCURRENCY` kecil membatasi berapa byte
/// in-flight pada satu waktu (terukur: 6 → +27 MB puncak di chapter 18 halaman).
async fn fetch_pages<F>(
    urls: &[String],
    mut fetch: impl FnMut(String) -> F,
    mut progress: impl FnMut(usize) -> anyhow::Result<()>,
) -> anyhow::Result<Vec<pdf::Page>>
where
    F: std::future::Future<Output = anyhow::Result<Vec<u8>>> + Send + 'static,
{
    progress(0)?;
    let mut slots: Vec<Option<Vec<u8>>> = vec![None; urls.len()];
    let mut pending = urls.iter().enumerate();
    let mut set = tokio::task::JoinSet::new();
    let mut start_page = |set: &mut tokio::task::JoinSet<_>| {
        if let Some((idx, url)) = pending.next() {
            let fetch = fetch(url.clone());
            set.spawn(async move { (idx, fetch.await) });
        }
    };
    for _ in 0..PAGE_CONCURRENCY {
        start_page(&mut set);
    }
    let mut done = 0;
    while let Some(joined) = set.join_next().await {
        let (idx, res) = joined.map_err(|e| anyhow::anyhow!("task gambar gagal: {e}"))?;
        let bytes = res.map_err(|e| anyhow::anyhow!("halaman {}: {e}", idx + 1))?;
        slots[idx] = Some(bytes);
        done += 1;
        progress(done)?;
        start_page(&mut set);
    }
    let mut pages = Vec::with_capacity(urls.len());
    for (url, slot) in urls.iter().zip(slots) {
        pages.push(pdf::Page {
            url: url.clone(),
            bytes: slot
                .ok_or_else(|| anyhow::anyhow!("gambar halaman {} hilang", pages.len() + 1))?,
        });
    }
    Ok(pages)
}

/// Orkestrasi generate+simpan PDF: resolve chapter lintas sumber via
/// `read_chapter_any` (gambar = `outcome.pages.images`), judul series dari
/// `series_resolve` (untuk `series_title` + `title_key`), tulis PDF ke store.
async fn generate_pdf(
    state: &UnifiedState,
    username: &str,
    handle: &str,
    number: &str,
) -> Result<DownloadEntry, AppError> {
    let series = state
        .aggregator
        .series_resolve(handle, SERIES_CHAPTER_LIMIT, None)
        .await
        .map_err(classify_core_err)?;
    let series_title = series.detail.manga.title.clone();
    let series_key = series.detail.manga.title_key.clone();

    let out = state
        .aggregator
        .read_chapter_any(handle, number, None, SERIES_CHAPTER_LIMIT)
        .await
        .map_err(classify_core_err)?;
    if out.pages.images.is_empty() {
        return Err(AppError::bad_request(format!(
            "chapter {number} tidak punya gambar"
        )));
    }
    if out.pages.images.len() > downloads::MAX_PAGES {
        return Err(AppError::bad_request(format!(
            "chapter {number} punya {} halaman — terlalu banyak (maks {})",
            out.pages.images.len(),
            downloads::MAX_PAGES
        )));
    }
    // Unduhan bisa terjadi tanpa chapter pernah dibuka reader → daftarkan
    // host halaman di sini juga, jangan andalkan urutan baca dulu.
    register_image_urls(&out.pages.images);
    let t_fetch0 = std::time::Instant::now();
    let pages = fetch_pages(
        &out.pages.images,
        |url| {
            let client = state.image_client.clone();
            async move { fetch_image(&client, &url).await }
        },
        |_| Ok(()),
    )
    .await
    .map_err(AppError::new)?;
    let t_fetch = t_fetch0.elapsed();
    // Encode PDF itu CPU-bound: jalankan di blocking pool supaya pagar waktu
    // DOWNLOAD_PDF_BUDGET di u_download_pdf tetap bisa memutus request,
    // bukan tertahan worker async.
    let t_enc0 = std::time::Instant::now();
    let (bytes, report) = tokio::task::spawn_blocking(move || pdf::write_pdf_bytes(&pages))
        .await
        .map_err(|e| AppError::internal(format!("task PDF gagal: {e}")))?
        .map_err(|e| AppError::internal(format!("gagal membentuk PDF: {e:#}")))?;
    let store = store(state).map_err(|e| AppError::internal(format!("{e:#}")))?;
    let entry = store
        .store_pdf(
            PdfMeta { username, handle, number, title: &out.pages.title, series_title: &series_title, title_key: &series_key, },
            bytes,
        )
        .await
        .map_err(|e| AppError::internal(format!("gagal menyimpan PDF: {e:#}")))?;
    let t_enc = t_enc0.elapsed();
    tracing::info!(
        "unduhan {} {} selesai: {} halaman ({} lossless, {} re-encode), {} byte, fetch={:?} encode={:?}",
        series_title,
        number,
        report.pages,
        report.passthrough,
        report.reencoded,
        entry.size_bytes,
        t_fetch,
        t_enc
    );
    Ok(entry)
}

/// POST /api/unified/download-pdf {handle, number}
/// -> {id, filename, title, series_title, size_bytes} (+title_key)
///
/// Butuh akun: file PDF dibagi, tapi entri index masuk ke akun pemanggil.
///
/// ## Mode (Gelombang 4)
/// - default / `?sync=1`: jalur SINKRON lama (balas JSON hasil setelah PDF
///   jadi) — 100% kompatibel dengan client & test lama.
/// - `?async=1`: jalur job ASYNC (202 + job latar, lihat
///   [`start_download_job`]) — kontrak balas berbeda (job_id, bukan file).
async fn u_download_pdf(
    State(state): State<Arc<crate::routes::AppState>>,
    headers: HeaderMap,
    Query(q): Query<DownloadPdfQuery>,
    Json(req): Json<DownloadPdfReq>,
) -> Result<Response, AppError> {
    if !wants_async(&q) {
        return download_pdf_sync(&state.unified, &headers, req).await;
    }
    // async=1 (tanpa sync=1): enqueu job latar, balas 202 segera.
    let out = start_download_job(&state, &headers, req).await?;
    Ok((StatusCode::ACCEPTED, Json(out)).into_response())
}

/// Jalur sinkron lama `download-pdf` — dipindah apa adanya dari
/// `u_download_pdf` supaya mode async tidak menyentuh perilaku ini.
async fn download_pdf_sync(
    state: &UnifiedState,
    headers: &HeaderMap,
    req: DownloadPdfReq,
) -> Result<Response, AppError> {
    let username = require_user(headers)?;
    validate_handle(&req.handle)?;
    let number = req.number.trim();
    if number.is_empty() {
        return Err(AppError::bad_request("parameter number wajib diisi"));
    }
    // Fail-fast sebelum kerja berat: kalau store tidak siap (disk tidak
    // writable), balas 500 yang jelas SEKARANG - bukan setelah fetch + encode
    // puluhan detik, dan bukan 502 "sumber lambat".
    store(state).map_err(|e| AppError::internal(format!("{e:#}")))?;
    // Pagar konkurensi (sa-2: disk-exhaustion/DoS): antre di sini SEBELUM
    // budget 120 detik mulai, jadi budget hanya mengatur waktu generate —
    // bukan waktu menunggu permit. Permit dipegang sampai generate_pdf
    // (termasuk store_pdf) selesai.
    let _pdf_permit = pdf_permits()
        .acquire()
        .await
        .map_err(|_| AppError::internal("gerbang PDF ditutup"))?;
    // Pagar TOTAL (P1-4b): timeout per gambar saja tidak cukup — chapter
    // panjang bisa menumpuk puluhan batch. Batas ini mencakup resolve series,
    // semua gambar, dan encode.
    let entry = tokio::time::timeout(
        DOWNLOAD_PDF_BUDGET,
        generate_pdf(state, &username, &req.handle, number),
    )
    .await
    .map_err(|_| {
        AppError::new(anyhow::anyhow!(
            "unduhan PDF melebihi batas {} detik",
            DOWNLOAD_PDF_BUDGET.as_secs()
        ))
    })??;
    // generate_pdf (termasuk store_pdf) sudah selesai di titik ini — lepaskan
    // permit sebelum merakit response.
    drop(_pdf_permit);
    Ok(Json(json!({
        "id": entry.id,
        "filename": entry.filename,
        "title": entry.title,
        "series_title": entry.series_title,
        "size_bytes": entry.size_bytes,
        // tambahan (aditif): web pakai untuk kunci rak lintas sumber
        "title_key": entry.title_key,
        "handle": entry.handle,
        "number": entry.number,
    }))
    .into_response())
}

// ---------------------------------------- job unduhan PDF async (Gelombang 4)

/// Validasi (identik jalur sinkron) + enqueue job + spawn runner latar.
/// Dipakai `POST /download-pdf?async=1` dan `POST /download-jobs`.
///
/// Validasi di depan SENGAJA sama persis dengan jalur sinkron: input salah
/// tetap 400 dengan pesan sama SEBELUM job dibuat, dan store yang tidak siap
/// tetap 500 sekarang (bukan job yang gagal diam-diam nanti).
async fn start_download_job(
    state: &Arc<crate::routes::AppState>,
    headers: &HeaderMap,
    req: DownloadPdfReq,
) -> Result<Value, AppError> {
    let username = require_user(headers)?;
    validate_handle(&req.handle)?;
    let number = req.number.trim().to_string();
    if number.is_empty() {
        return Err(AppError::bad_request("parameter number wajib diisi"));
    }
    store(&state.unified).map_err(|e| AppError::internal(format!("{e:#}")))?;
    let (job_id, _cancel) = state
        .unified
        .download_jobs
        .enqueue(&username, &req.handle, &number);
    spawn_download_job(
        Arc::clone(state),
        username,
        req.handle.clone(),
        number.clone(),
        job_id.clone(),
    );
    Ok(json!({
        "job_id": job_id,
        "status": "queued",
        "handle": req.handle,
        "number": number,
    }))
}

/// POST /api/unified/download-jobs {handle, number} (alias async dari
/// `download-pdf?async=1`) -> 202 {job_id, status:"queued", handle, number}.
/// Job berjalan di latar di bawah semaphore PDF yang sama dengan jalur
/// sinkron (maks 2 PDF serentak proses ini).
async fn u_download_jobs(
    State(state): State<Arc<crate::routes::AppState>>,
    headers: HeaderMap,
    Json(req): Json<DownloadPdfReq>,
) -> Result<Response, AppError> {
    let out = start_download_job(&state, &headers, req).await?;
    Ok((StatusCode::ACCEPTED, Json(out)).into_response())
}

/// Jalankan job unduhan di latar. Tahapan (permit → klaim running →
/// generate+simpan → done/failed) diperbarui ke queue; flag batal dicek
/// antar halaman di [`generate_pdf_job`]. Pembatalan sticky di
/// [`DownloadJobQueue`] membuat hasil late (batal menang dari selesai).
fn spawn_download_job(
    state: Arc<crate::routes::AppState>,
    username: String,
    handle: String,
    number: String,
    job_id: String,
) {
    tokio::spawn(async move {
        run_download_job(&state, &username, &handle, &number, &job_id).await;
    });
}

async fn run_download_job(
    state: &crate::routes::AppState,
    username: &str,
    handle: &str,
    number: &str,
    job_id: &str,
) {
    let queue = &state.unified.download_jobs;
    // Pagar konkurensi SAMA dengan jalur sinkron: job mengantre di sini dengan
    // status tetap "queued"; jumlah PDF serentak proses ini tetap maks 2
    // (sync + async digabung) — async tidak boleh lolos pagarnya.
    let permit = match pdf_permits().acquire().await {
        Ok(p) => p,
        Err(_) => {
            queue.fail(job_id, "gerbang PDF ditutup");
            return;
        }
    };
    // Batal selagi mengantre? claim_running menolak (job sudah cancelled)
    // dan runner berhenti tanpa kerja sama sekali.
    let Some(cancel) = queue.claim_running(job_id) else {
        return;
    };
    let res = tokio::time::timeout(
        DOWNLOAD_PDF_BUDGET,
        generate_pdf_job(&state.unified, username, handle, number, job_id, queue, &cancel),
    )
    .await;
    // generate selesai (atau timeout) — permit dilepas untuk job berikutnya.
    drop(permit);
    match res {
        Ok(Ok(entry)) => {
            queue.finish(job_id, &entry.id);
            tracing::info!(
                "job unduhan {job_id} selesai: {} hal. ({} byte) → {}",
                entry.title,
                entry.size_bytes,
                entry.id
            );
        }
        Ok(Err(e)) => {
            // Job yang sudah dibatalkan tidak ditimpa (sticky di queue).
            queue.fail(job_id, &e.to_string());
            tracing::warn!("job unduhan {job_id} gagal: {e}");
        }
        Err(_) => {
            queue.fail(job_id, &format!(
                "unduhan PDF melebihi batas {} detik",
                DOWNLOAD_PDF_BUDGET.as_secs()
            ));
        }
    }
}

/// `generate_pdf` versi job: alur sama persis (resolve series → ambil gambar
/// → encode → simpan), tapi (1) `total_pages` diisi setelah chapter
/// ter-resolve, (2) `progress_pages` dinaikkan per halaman oleh
/// [`fetch_pages_job`], (3) flag batal dicek antar halaman dan sebelum
/// encode/simpan — batal = berhenti tanpa menyimpan apa pun.
async fn generate_pdf_job(
    state: &UnifiedState,
    username: &str,
    handle: &str,
    number: &str,
    job_id: &str,
    queue: &DownloadJobQueue,
    cancel: &AtomicBool,
) -> Result<DownloadEntry, AppError> {
    let series = state
        .aggregator
        .series_resolve(handle, SERIES_CHAPTER_LIMIT, None)
        .await
        .map_err(classify_core_err)?;
    let series_title = series.detail.manga.title.clone();
    let series_key = series.detail.manga.title_key.clone();

    let out = state
        .aggregator
        .read_chapter_any(handle, number, None, SERIES_CHAPTER_LIMIT)
        .await
        .map_err(classify_core_err)?;
    if out.pages.images.is_empty() {
        return Err(AppError::bad_request(format!(
            "chapter {number} tidak punya gambar"
        )));
    }
    if out.pages.images.len() > downloads::MAX_PAGES {
        return Err(AppError::bad_request(format!(
            "chapter {number} punya {} halaman — terlalu banyak (maks {})",
            out.pages.images.len(),
            downloads::MAX_PAGES
        )));
    }
    queue.set_total(job_id, out.pages.images.len());
    // Unduhan bisa terjadi tanpa chapter pernah dibuka reader → daftarkan
    // host halaman di sini juga (sama dengan jalur sinkron).
    register_image_urls(&out.pages.images);
    let pages = fetch_pages_job(&state.image_client, &out.pages.images, cancel, queue, job_id)
        .await
        .map_err(AppError::new)?;
    // Batal saat/tepat setelah fetch terakhir? Jangan buang waktu encode.
    if cancel.load(Ordering::Relaxed) {
        return Err(AppError::new(anyhow::anyhow!("unduhan dibatalkan")));
    }
    let (bytes, report) = tokio::task::spawn_blocking(move || pdf::write_pdf_bytes(&pages))
        .await
        .map_err(|e| AppError::internal(format!("task PDF gagal: {e}")))?
        .map_err(|e| AppError::internal(format!("gagal membentuk PDF: {e:#}")))?;
    if cancel.load(Ordering::Relaxed) {
        return Err(AppError::new(anyhow::anyhow!("unduhan dibatalkan")));
    }
    let dl_store = store(state).map_err(|e| AppError::internal(format!("{e:#}")))?;
    let entry = dl_store
        .store_pdf(
            PdfMeta { username, handle, number, title: &out.pages.title, series_title: &series_title, title_key: &series_key, },
            bytes,
        )
        .await
        .map_err(|e| AppError::internal(format!("gagal menyimpan PDF: {e:#}")))?;
    tracing::info!(
        "job {job_id}: {} {} encode selesai: {} halaman ({} lossless, {} re-encode), {} byte",
        series_title,
        number,
        report.pages,
        report.passthrough,
        report.reencoded,
        entry.size_bytes
    );
    Ok(entry)
}

/// Catat progres job dan hentikan fetch sebelum slot kosong diisi lagi.
async fn fetch_pages_job(
    client: &reqwest::Client,
    urls: &[String],
    cancel: &AtomicBool,
    queue: &DownloadJobQueue,
    job_id: &str,
) -> anyhow::Result<Vec<pdf::Page>> {
    fetch_pages(
        urls,
        |url| {
            let client = client.clone();
            async move { fetch_image(&client, &url).await }
        },
        |done| {
            if done > 0 {
                queue.set_progress(job_id, done);
            }
            if cancel.load(Ordering::Relaxed) {
                anyhow::bail!("unduhan dibatalkan (halaman {}/{})", done, urls.len());
            }
            Ok(())
        },
    )
    .await
}

/// POST /api/unified/download-cancel { job_id }
/// -> 200 {ok:true, job_id, status:"cancelled"} untuk job queued/running
/// MILIK akun; 404 bila tidak ada / milik akun lain / sudah terminal
/// (done/failed/cancelled tidak punya apa pun untuk dibatalkan).
#[derive(Deserialize)]
struct DownloadCancelReq {
    job_id: String,
}

async fn u_download_cancel(
    State(state): State<Arc<crate::routes::AppState>>,
    headers: HeaderMap,
    Json(req): Json<DownloadCancelReq>,
) -> Result<Response, AppError> {
    let state = &state.unified;
    let username = require_user(&headers)?;
    match state.download_jobs.cancel_job(&username, &req.job_id) {
        Some(_) => Ok((
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "job_id": req.job_id,
                "status": "cancelled",
            })),
        )
            .into_response()),
        None => Err(AppError::not_found(format!(
            "job {} tidak ditemukan (atau sudah selesai/batal)",
            req.job_id
        ))),
    }
}

/// GET /api/unified/download-jobs/{job_id} -> JSON job milik akun.
/// 404 bila tidak ada / milik akun lain (isolasi: keberadaan job akun lain
/// tidak bocor).
async fn u_download_job_get(
    State(state): State<Arc<crate::routes::AppState>>,
    headers: HeaderMap,
    Path(job_id): Path<String>,
) -> Result<Response, AppError> {
    let state = &state.unified;
    let username = require_user(&headers)?;
    let job = state
        .download_jobs
        .get(&username, &job_id)
        .ok_or_else(|| AppError::not_found(format!("job {job_id} tidak ditemukan")))?;
    Ok((StatusCode::OK, Json(job)).into_response())
}

/// GET /api/unified/downloads
/// -> {items:[...], total_bytes, ttl_ms, jobs:[...]} MILIK akun.
///
/// Tidak ada `limit_bytes` lagi (limit byte dihapus, diganti TTL 24 jam).
/// `expires_at` (aditif) = epoch millis `downloaded_at + TTL`, biar web bisa
/// menampilkan sisa waktu tanpa menghitung sendiri.
///
/// ## Gelombang 4 (aditif, backward-compatible)
/// - `ttl_ms` — TTL retensi dalam millis (informasi, klien tidak perlu tahu
///   konstanta server).
/// - `jobs` — job unduhan async milik akun (terbaru dulu, maks 50): status
///   `queued`/`running` untuk dipoll, `done` berisi `download_id` yang bisa
///   langsung dibuka via `GET /downloads/{id}`. Field lama
///   `items`/`total_bytes` TIDAK berubah.
async fn u_downloads(State(state): State<Arc<crate::routes::AppState>>, headers: HeaderMap) -> Res<Value> {
    let state = &state.unified;
    let username = require_user(&headers)?;
    let store = store(state).map_err(|e| AppError::internal(format!("{e:#}")))?;
    let (items, total) = store.list(&username).await;
    let ttl_ms = downloads::TTL_SECS * 1000;
    let items: Vec<Value> = items
        .into_iter()
        .map(|e| {
            let mut v = serde_json::to_value(&e).unwrap_or(Value::Null);
            if let Some(obj) = v.as_object_mut() {
                obj.insert("expires_at".into(), json!(e.downloaded_at + ttl_ms));
            }
            v
        })
        .collect();
    // Job unduhan async milik akun ini SAJA (queue sudah strict per-user).
    let jobs: Vec<Value> = state
        .download_jobs
        .list(&username)
        .into_iter()
        .map(|j| serde_json::to_value(&j).unwrap_or(Value::Null))
        .collect();
    Ok(Json(json!({
        "items": items,
        "total_bytes": total,
        "ttl_ms": ttl_ms,
        "jobs": jobs,
    })))
}

/// GET /api/unified/downloads/{id} -> byte PDF + Content-Disposition
/// attachment.
///
/// ## Wajib akun (P1-5)
/// Sebelumnya request TANPA header dilayani selama file ada di disk — siapa
/// pun yang tahu/pewarisi id bisa mengunduh PDF akun lain. Sekarang sama
/// seperti route ber-scope akun lain: header `X-Komik-User` valid WAJIB (401
/// kalau hilang/invalid/belum terdaftar), dan id harus milik akun itu (404
/// kalau bukan) supaya keberadaan file akun lain tidak bocor.
///
/// Tidak ada lagi update LRU (`last_opened_at` dihapus; satu-satunya cap
/// waktu = `downloaded_at`, dasar TTL).
async fn u_download_file(State(state): State<Arc<crate::routes::AppState>>, headers: HeaderMap, Path(id): Path<String>) -> Result<Response, AppError> {
    let state = &state.unified;
    let username = require_user(&headers)?;
    let store = store(state).map_err(|e| AppError::internal(format!("{e:#}")))?;
    let not_found = || AppError::not_found(format!("unduhan {id} tidak ditemukan"));
    // Isolasi akun: id akun lain -> 404 (bukan 403) supaya tidak membocorkan
    // bahwa file itu ada.
    let entry = store.get(&username, &id).await.ok_or_else(not_found)?;
    let path = store.pdf_path(&id);
    let bytes = tokio::fs::read(&path).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AppError::not_found(format!("file unduhan {id} tidak ada di disk"))
        } else {
            // Galat disk NYATA (izin/IO) = 500, bukan 502 "sumber lambat".
            AppError::internal(format!("gagal membaca {}: {e}", path.display()))
        }
    })?;
    Response::builder()
        .header(header::CONTENT_TYPE, "application/pdf")
        .header(
            header::CONTENT_DISPOSITION,
            format!(
                "attachment; filename=\"{}\"",
                entry.filename.replace('"', "")
            ),
        )
        .header(header::CONTENT_LENGTH, bytes.len())
        .body(Body::from(bytes))
        .map_err(|e| AppError::new(anyhow::anyhow!("gagal membentuk respons PDF: {e}")))
}

/// DELETE /api/unified/downloads/{id} -> {deleted:true}
/// Menghapus entri MILIK akun; file fisik hilang hanya saat tak ada akun lain
/// yang menunjuknya.
async fn u_download_delete(State(state): State<Arc<crate::routes::AppState>>, headers: HeaderMap, Path(id): Path<String>) -> Res<Value> {
    let state = &state.unified;
    let username = require_user(&headers)?;
    let store = store(state).map_err(|e| AppError::internal(format!("{e:#}")))?;
    if store.delete(&username, &id).await {
        Ok(Json(json!({ "deleted": true })))
    } else {
        Err(AppError::not_found(format!("unduhan {id} tidak ditemukan")))
    }
}

/// DELETE /api/unified/downloads -> hapus SEMUA MILIK akun (modal "hapus semua").
async fn u_download_delete_all(State(state): State<Arc<crate::routes::AppState>>, headers: HeaderMap) -> Res<Value> {
    let state = &state.unified;
    let username = require_user(&headers)?;
    let store = store(state).map_err(|e| AppError::internal(format!("{e:#}")))?;
    let before = store.list(&username).await.0.len();
    let changed = store.clear_all(&username).await;
    Ok(Json(json!({ "deleted": if changed { before } else { 0 } })))
}

// ------------------------------------------------------------------ router

/// Sub-router /api/unified. Handler memakai `State<Arc<AppState>>` dan membaca
/// `state.unified` (bukan static global) — router utama menyuntikkan state
/// via `.with_state()`.
pub fn unified_routes() -> Router<Arc<crate::routes::AppState>> {
    Router::new()
        .route("/api/unified/health", get(u_health))
        .route("/api/unified/home", get(u_home))
        .route("/api/unified/search", get(u_search))
        .route("/api/unified/catalogue", get(u_catalogue))
        .route("/api/unified/popular", get(u_popular))
        .route("/api/unified/latest", get(u_latest))
        .route("/api/unified/genres", get(u_genres))
        .route("/api/unified/series/:handle/similar", get(u_similar))
        .route("/api/unified/series/:handle", get(u_series))
        .route("/api/unified/chapter/:handle/:number", get(u_chapter))
        // P0.3 reader: mapping chapter lintas sumber (cache-only) + dimensi
        // asli gambar dari cache /img (tanpa network).
        .route("/api/unified/chapter-map", get(u_chapter_map))
        .route("/api/unified/img-dims", get(u_img_dims))
        .route("/api/unified/img-drafts-stream", post(u_img_drafts_stream))
        // Rak buku: unduhan PDF (kontrak lane rak-buku). Limit byte +
        // eviction + settings DIHAPUS, diganti retensi TTL 24 jam.
        .route("/api/unified/download-pdf", post(u_download_pdf))
        // Job unduhan async (Gelombang 4): enqueue, poll status, batal.
        .route("/api/unified/download-jobs", post(u_download_jobs))
        .route(
            "/api/unified/download-jobs/:job_id",
            get(u_download_job_get),
        )
        .route("/api/unified/download-cancel", post(u_download_cancel))
        .route(
            "/api/unified/downloads",
            get(u_downloads).delete(u_download_delete_all),
        )
        .route(
            "/api/unified/downloads/:id",
            get(u_download_file).delete(u_download_delete),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    // ------------------------------------- P0.3: chapter-map & img-dims

    /// Cache union series dengan SATU entri berisi `chapters` yang diberikan.
    fn cache_with_series(
        title_key: &str,
        chapters: &[Value],
    ) -> std::sync::Mutex<SeriesCache> {
        let out = json!({
            "manga": { "handle": "komiku:1", "title_key": title_key },
            "chapters": chapters,
        });
        let mut cache: SeriesCache = std::collections::HashMap::new();
        cache.insert(
            "komiku:1\u{1}".to_string(),
            (std::time::Instant::now(), out),
        );
        std::sync::Mutex::new(cache)
    }

    /// Chapter row union dalam bentuk JSON respons series.
    fn ch(number: &str, source: &str, handle: &str, native_id: &str) -> Value {
        json!({
            "number": number,
            "source": source,
            "handle": handle,
            "native_id": native_id,
        })
    }

    /// Helper test: tanam byte WebP untuk setiap URL di raw cache supaya
    /// `img_draft_frames` tidak menyentuh network (deterministik & cepat).
    fn seed_draft_urls(urls: &[String]) {
        for url in urls {
            let rgb = image::RgbImage::from_pixel(400, 600, image::Rgb([180, 180, 180]));
            let src = webp::Encoder::from_rgb(rgb.as_raw(), 400, 600)
                .encode(75.0)
                .to_vec();
            crate::img::write_raw_for_test(url, &src);
        }
        crate::img::micro_clear_for_test();
    }

    struct RxStream(axum::body::BodyDataStream);
    impl Stream for RxStream {
        type Item = Result<axum::body::Bytes, axum::Error>;
        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            std::pin::Pin::new(&mut self.0).poll_next(cx)
        }
    }

    fn draft_urls(n: usize) -> Vec<String> {
        (0..n)
            .map(|i| format!("https://img.komiku.org/seed-{i}.webp"))
            .collect()
    }

    async fn collect_sse(resp: Response) -> String {
        let h = resp.headers().clone();
        assert_eq!(h[header::CONTENT_TYPE], "text/event-stream");
        assert_eq!(h[header::CACHE_CONTROL], "no-cache, no-transform");
        assert_eq!(h["x-accel-buffering"], "no");
        let mut stream = RxStream(Body::into_data_stream(resp.into_body()));
        let mut body = String::new();
        loop {
            let item = std::future::poll_fn(|cx| {
                std::pin::Pin::new(&mut stream).poll_next(cx)
            })
            .await;
            let Some(Ok(chunk)) = item else { break };
            body.push_str(std::str::from_utf8(&chunk).unwrap());
        }
        body
    }

    #[tokio::test]
    async fn img_drafts_stream_memulai_dari_start_dan_headers_benar() {
        let urls = draft_urls(4);
        seed_draft_urls(&urls);
        let body = json!({ "urls": urls, "start": 2 });
        let resp = u_img_drafts_stream(Json(body)).await;
        let body = collect_sse(resp).await;
        assert!(body.contains("\"i\":2"), "stream should start at index 2: {body}");
        assert!(body.contains("\"done\":true"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn img_drafts_stream_20_url_tanpa_deadlock() {
        let urls = draft_urls(20);
        seed_draft_urls(&urls);
        let body = json!({ "urls": urls });
        let fut = u_img_drafts_stream(Json(body));
        let resp = tokio::time::timeout(std::time::Duration::from_secs(10), fut)
            .await
            .expect("handler harus return seketika (tidak await semua frame)");
        let body = collect_sse(resp).await;
        for i in 0..16 {
            assert!(body.contains(&format!("\"i\":{i}")), "frame {i} hilang");
        }
        for i in 16..20 {
            assert!(!body.contains(&format!("\"i\":{i}")), "frame {i} di luar jendela 16");
        }
        assert!(body.contains("\"done\":true"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn img_draft_frames_abort_saat_receiver_putus_dan_maks_16() {
        let urls = draft_urls(30);
        seed_draft_urls(&urls);

        // 1. Batas maks 16 frame di jendela ±8 sekitar start=15.
        let (tx, mut rx) = tokio::sync::mpsc::channel(32);
        let sent = img_draft_frames(urls.clone(), Some(15), vec![], tx).await;
        assert!(sent <= 16 && sent > 0, "sent harus 1..=16, dapat {sent}");
        let mut count = 0usize;
        while let Some(Ok(_)) = rx.recv().await {
            count += 1;
        }
        assert_eq!(count, sent);

        // 2. Abort cepat saat receiver putus.
        let (tx2, rx2) = tokio::sync::mpsc::channel(1);
        drop(rx2);
        let started = std::time::Instant::now();
        let sent2 = img_draft_frames(urls, Some(0), vec![], tx2).await;
        assert_eq!(sent2, 0, "receiver sudah putus sebelum kirim");
        assert!(started.elapsed() < std::time::Duration::from_millis(500));
    }

    #[test]
    fn chapter_cache_ttl_dan_empty_ttl() {
        assert_eq!(CHAPTER_CACHE_TTL, std::time::Duration::from_secs(1800));
        assert_eq!(CHAPTER_CACHE_MAX, 512);
        assert_eq!(
            chapter_cache_ttl_for(&json!({ "images": [] })),
            std::time::Duration::from_secs(60)
        );
        assert_eq!(
            chapter_cache_ttl_for(&json!({ "images": ["https://img.komiku.org/1.webp"] })),
            std::time::Duration::from_secs(1800)
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn img_drafts_stream_skip_tiga_panel_pertama() {
        let urls = draft_urls(8);
        seed_draft_urls(&urls);
        let body = json!({ "urls": urls, "skip": [0, 1, 2] });
        let resp = u_img_drafts_stream(Json(body)).await;
        let body = collect_sse(resp).await;
        for i in 0..3 {
            assert!(!body.contains(&format!("\"i\":{i}")), "skip {i} masih terkirim");
        }
        for i in 3..8 {
            assert!(body.contains(&format!("\"i\":{i}")), "frame {i} hilang");
        }
        assert!(body.contains("\"done\":true"));
    }

    #[tokio::test]
    async fn chapter_payload_mengandung_micro_previews_dan_ukuran_kecil() {
        let url = "https://x/chapter-micro.webp";
        crate::img::seed_manga_fixture_for_test(url);
        crate::img::micro_clear_for_test();

        let urls = vec![url.to_string()];
        let previews = crate::img::inline_micro_previews(&urls, 3, Duration::from_millis(250)).await;
        let b64 = previews[0].as_ref().expect("micro preview harus tersedia");
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64).unwrap();
        assert!(bytes.len() < 1_800, "mikro WebP chapter harus < 1.800 B, dapat {}", bytes.len());

        let payload = json!({
            "images": urls,
            "image_sizes": json!([null]),
            "micro_previews": previews,
        });
        assert!(payload.get("micro_previews").is_some());
        assert_eq!(payload["micro_previews"][0], Value::String(b64.clone()));
    }

    #[tokio::test]
    async fn draft_preview_frame_memakai_url_mentah() {
        let url = "https://img.komiku.org/raw-panel.webp";
        let rgb = image::RgbImage::from_pixel(400, 600, image::Rgb([180, 180, 180]));
        let src = webp::Encoder::from_rgb(rgb.as_raw(), 400, 600).encode(75.0).to_vec();
        crate::img::write_raw_for_test(url, &src);
        crate::img::micro_clear_for_test();
        let frame = draft_preview_frame(0, url).await;
        assert!(frame.contains("\"b64\""), "frame harus sukses untuk URL mentah: {frame}");
        let key = crate::img::raw_cache_key(&format!("{url}?w=420&tier=draft"));
        let path = crate::img::raw_cache_path(&key);
        assert!(!path.exists(), "draft tidak boleh menulis varian URL bersuffix: {}", path.display());
        let _ = std::fs::remove_file(crate::img::raw_cache_path(&crate::img::raw_cache_key(url)));
    }

    #[test]
    fn chapter_map_menemukan_nomor_di_semua_sumber() {
        let cache = cache_with_series(
            "one piece",
            &[
                ch("1195", "komiku", "komiku:1308", "1308"),
                ch("1195", "kiryuu", "kiryuu:one-piece", "op-1195"),
                ch("1196", "komiku", "komiku:1308", "1308"),
            ],
        );
        let m = chapter_map_lookup(&cache, "one piece", "1195").expect("series ada");
        assert_eq!(m.len(), 2);
        assert_eq!(m[0]["source"], "komiku");
        assert_eq!(m[0]["chapter_id"], "1308");
        assert_eq!(m[1]["source"], "kiryuu");
        assert_eq!(m[1]["handle"], "kiryuu:one-piece");
        // Dedup: nomor sama dari key cache lain (series sama via handle +
        // sticky source) tidak menggandakan match.
        let mut cache2: SeriesCache = std::collections::HashMap::new();
        let out = json!({
            "manga": { "title_key": "one piece" },
            "chapters": [ch("1195", "komiku", "komiku:1308", "1308")],
        });
        cache2.insert("komiku:1\u{1}".to_string(), (std::time::Instant::now(), out.clone()));
        cache2.insert("komiku:1\u{1}kiryuu".to_string(), (std::time::Instant::now(), out));
        let m2 = chapter_map_lookup(&std::sync::Mutex::new(cache2), "one piece", "1195")
            .expect("series ada");
        assert_eq!(m2.len(), 1, "match identik dari 2 key cache tidak digandakan");
    }

    #[test]
    fn chapter_map_normalisasi_nomor_04_eq_4() {
        let cache = cache_with_series(
            "one piece",
            &[ch("04", "komiku", "komiku:1", "4")],
        );
        let m = chapter_map_lookup(&cache, "one piece", "4").expect("series ada");
        assert_eq!(m.len(), 1);
        // Nomor asli (bukan ternormalisasi) yang dikembalikan.
        assert_eq!(m[0]["number"], "04");
    }

    #[test]
    fn chapter_map_title_key_belum_ada_none() {
        let cache = cache_with_series("one piece", &[ch("1", "komiku", "komiku:1", "1")]);
        // title_key lain → None (404 di handler).
        assert!(chapter_map_lookup(&cache, "naruto", "1").is_none());
        // Series ada, nomor tidak cocok → Some kosong (200, matches []).
        let m = chapter_map_lookup(&cache, "one piece", "999").expect("series ada");
        assert!(m.is_empty());
    }

    #[tokio::test]
    async fn img_dims_guard_dan_hit() {
        // 400: parameter kosong / whitespace.
        assert_eq!(
            img_dims_response("").status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            img_dims_response("   ").status(),
            StatusCode::BAD_REQUEST
        );

        // 403: host tidak diizinkan.
        assert_eq!(
            img_dims_response("https://evil.example.com/a.jpg").status(),
            StatusCode::FORBIDDEN
        );
        // 403: URL > 2048 byte meski host-nya diizinkan.
        let panjang = format!("https://img.komiku.org/{}", "a".repeat(2100));
        assert_eq!(
            img_dims_response(&panjang).status(),
            StatusCode::FORBIDDEN
        );

        // 404: host diizinkan tapi dimensi belum terekam.
        let res404 = img_dims_response("https://img.komiku.org/g1w1-belum-ada.jpg");
        assert_eq!(res404.status(), StatusCode::NOT_FOUND);
        let body404 = axum::body::to_bytes(res404.into_body(), usize::MAX)
            .await
            .unwrap();
        let v404: Value = serde_json::from_slice(&body404).unwrap();
        assert_eq!(v404["error"], "dimensi belum tersedia");

        // 200: dimensi terekam di cache /img (dipanggil resize_encode saat
        // reader mengunduh halaman).
        let u = "https://komikindo.ch/g1w1-dims/1.webp";
        crate::img::record_orig_dims(u, 800, 1200);
        let res200 = img_dims_response(u);
        assert_eq!(res200.status(), StatusCode::OK);
        let body200 = axum::body::to_bytes(res200.into_body(), usize::MAX)
            .await
            .unwrap();
        let v200: Value = serde_json::from_slice(&body200).unwrap();
        assert_eq!(v200["w"], 800);
        assert_eq!(v200["h"], 1200);
    }

    /// Dimensi JPEG dibaca dari SOF header tanpa decode penuh.
    #[test]
    fn parse_dims_jpeg_sof() {
        // SOF2 (progressive) 720x997
        let mut b = vec![0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46];
        b.extend_from_slice(b"IF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00");
        b.extend_from_slice(&[0xff, 0xc2, 0x00, 0x11, 0x08, 0x03, 0xe5, 0x02, 0xd0]);
        assert_eq!(parse_img_dims(&b), Some((720, 997)));
    }

    /// Dimensi PNG dibaca dari IHDR.
    #[test]
    fn parse_dims_png() {
        let mut b = b"\x89PNG\r\n\x1a\n".to_vec();
        b.extend_from_slice(&[0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
        b.extend_from_slice(&[0, 0, 2, 0, 0, 0, 3, 0, 8, 6, 0, 0, 0]);
        assert_eq!(parse_img_dims(&b), Some((512, 768)));
    }

    /// Bukan gambar → None.
    #[test]
    fn parse_dims_bukan_gambar() {
        assert_eq!(parse_img_dims(b"<html>"), None);
        assert_eq!(parse_img_dims(&[]), None);
    }

    /// ChapterRef harus keluar sebagai objek {number,source,handle} — kontrak
    /// prev/next cross-source (plan keputusan 7).
    #[test]
    fn chapter_ref_json_bentuk_objek() {
        let r = komik_core::aggregator::ChapterRef {
            number: "179.5".into(),
            source: komik_core::model::SourceId::from("kiryuu"),
            handle: "kiryuu:slug-judul".into(),
        };
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["number"], "179.5");
        assert_eq!(v["source"], "kiryuu");
        assert_eq!(v["handle"], "kiryuu:slug-judul");
    }

    /// handle kanonik "sumber:id" yang dipakai frontend sebagai URL.
    #[test]
    fn manga_out_handle_dan_field() {
        let mut m = komik_core::model::Manga::new(
            komik_core::model::SourceId::from("komiku"),
            "6426",
            "One Piece",
        );
        m.rating = Some("9".into());
        let out = MangaOut::from(&m);
        assert_eq!(out.handle, "komiku:6426");
        assert_eq!(out.source, "komiku");
        assert_eq!(out.title, "One Piece");
        assert_eq!(out.rating.as_deref(), Some("9"));
    }

    /// Kontrak error: "tidak ditemukan"/"tidak ada" -> 404 (entitas absen);
    /// sisanya -> 502 (upstream). JANGAN 502 untuk yang tidak ada.
    #[test]
    fn classify_core_err_status() {
        use axum::response::IntoResponse;
        let nf = classify_core_err(anyhow::anyhow!(
            "chapter 179.6 tidak ditemukan di sumber mana pun untuk komiku:1308"
        ));
        assert_eq!(nf.into_response().status(), 404);
        let miss = classify_core_err(anyhow::anyhow!(
            "gagal ambil series komiku:6426 (komiku: tidak ada)"
        ));
        assert_eq!(miss.into_response().status(), 404);
        let upstream = classify_core_err(anyhow::anyhow!(
            "gagal memuat chapter 9 untuk komiku:6426 (semua sumber gagal diakses): kiryuu=timeout"
        ));
        assert_eq!(upstream.into_response().status(), 502);
    }

    /// Kontrak rak-buku: `MangaOut` membawa `title_key` ternormalisasi dari
    /// core (web pakai utk favorit/sejarah lintas sumber).
    #[test]
    fn manga_out_membawa_title_key() {
        let m = komik_core::model::Manga::new(
            komik_core::model::SourceId::from("komiku"),
            "6426",
            "One Piece: Romance Dawn!",
        );
        let out = MangaOut::from(&m);
        assert_eq!(
            out.title_key,
            komik_core::model::title_key("One Piece: Romance Dawn!")
        );
        assert_eq!(out.title_key, "one piece romance dawn");
    }

    /// Referer per-host: `https://host/path/img.jpg` -> `https://host/`.
    #[test]
    fn referer_for_host() {
        assert_eq!(
            referer_for("https://img.komiku.org/a/b.jpg"),
            "https://img.komiku.org/"
        );
        assert_eq!(
            referer_for("https://cdn.jsdelivr.net/x.jpg"),
            "https://cdn.jsdelivr.net/"
        );
        assert_eq!(referer_for("https://host"), "https://host/");
        assert_eq!(
            referer_for("https://id.mgkomik.cc/wp-content/uploads/a.webp"),
            "https://web1.mgkomik.cc/"
        );
        assert_eq!(
            referer_for("https://static2.mgis.my.id/data/m/ch/01.webp"),
            "https://web1.mgkomik.cc/"
        );
    }

    /// Gambar chapter hanya boleh dari host di allowlist `hosts.rs` (SSRF).
    #[test]
    fn host_gambar_di_allowlist() {
        assert!(crate::hosts::host_allowed("https://image2.komiku.to/a.jpg"));
        assert!(!crate::hosts::host_allowed("https://127.0.0.1/a.jpg"));
        assert!(!crate::hosts::host_allowed(
            "https://evil.example.com/a.jpg"
        ));
        assert!(
            !crate::hosts::host_allowed("http://image2.komiku.to/a.jpg"),
            "bukan https"
        );
    }

    // ------------------------------------------------------- health per sumber

    /// Label tampilan dipetakan SISI SERVER (bukan dikirim core): 4 sumber
    /// punya label tetap, sumber tak dikenal dibawa apa adanya supaya sumber
    /// baru tidak hilang dari laporan.
    #[test]
    fn health_label_pemetaan_server_side() {
        assert_eq!(source_label("komiku"), "Komiku");
        assert_eq!(source_label("mangaku"), "Mangaku");
        assert_eq!(source_label("shinigami"), "Shinigami");
        assert_eq!(source_label("kiryuu"), "Kiryuu");
        // sumber di luar daftar: jangan invent label — pakai id mentah
        assert_eq!(source_label("sumber-baru"), "sumber-baru");
    }

    /// `healthy` = jumlah baris `ok`, `total` = semua baris. Partial health
    /// (sebagian sumber mati) HARUS menghasilkan `healthy < total` — endpoint
    /// tetap 200, bukan 502.
    #[test]
    fn health_payload_hitung_total_dan_healthy() {
        let rows = vec![
            HealthRow {
                source: "komiku".into(),
                label: "Komiku".into(),
                ok: true,
                latency_ms: 812,
                error: None,
                avg_latency_ms: Some(402),
                ewma_ms: Some(401),
            },
            HealthRow {
                source: "kiryuu".into(),
                label: "Kiryuu".into(),
                ok: false,
                latency_ms: 5001,
                error: Some("timeout 5s".into()),
                avg_latency_ms: None,
                ewma_ms: None,
            },
        ];
        let out = health_payload(&rows, 1_760_000_000_000);
        assert_eq!(out.total, 2);
        assert_eq!(out.healthy, 1);
        assert_eq!(out.checked_at_ms, 1_760_000_000_000);
        // urutan & isi baris dipertahankan (server sudah urut SOURCE_PRIORITY)
        assert_eq!(out.sources[0].source, "komiku");
        assert_eq!(out.sources[0].label, "Komiku");
        assert_eq!(out.sources[0].avg_latency_ms, Some(402));
        assert_eq!(out.sources[0].ewma_ms, Some(401));
        assert_eq!(out.sources[1].label, "Kiryuu");
        assert_eq!(out.sources[1].error.as_deref(), Some("timeout 5s"));
        assert_eq!(out.sources[1].avg_latency_ms, None);
        assert_eq!(out.sources[1].ewma_ms, None);
    }

    /// Semua sumber mati = data, bukan galat: nol `healthy` tetap punya
    /// `total` penuh, dan `error` tiap baris ikut keluar.
    #[test]
    fn health_payload_semua_mati_masih_data() {
        let rows = vec![HealthRow {
            source: "mangaku".into(),
            label: "Mangaku".into(),
            ok: false,
            latency_ms: 430,
            error: Some("gagal konek".into()),
            avg_latency_ms: None,
            ewma_ms: None,
        }];
        let out = health_payload(&rows, 0);
        assert_eq!(out.total, 1);
        assert_eq!(out.healthy, 0);
        assert!(out.sources[0].error.is_some());
    }

    /// Kontrak JSON persis yang dibaca lane web (`types.ts::SourceHealthRow` +
    /// `SourceHealth`): `total`, `healthy`, `checked_at_ms`, `sources[]` dengan
    /// `source`, `label`, `ok`, `latency_ms`, `error`. Seam rule repo: nama
    /// field yang di-emit server harus sama dengan yang dibaca client.
    #[test]
    fn health_payload_kontrak_json_web() {
        let row = HealthRow {
            source: "komiku".into(),
            label: "Komiku".into(),
            ok: true,
            latency_ms: 812,
            error: None,
            avg_latency_ms: None,
            ewma_ms: None,
        };
        let v = serde_json::to_value(&HealthOut {
            total: 4,
            healthy: 4,
            checked_at_ms: 1_760_000_000_000,
            sources: vec![row],
        })
        .unwrap();
        assert_eq!(v["total"], 4);
        assert_eq!(v["healthy"], 4);
        assert_eq!(v["checked_at_ms"], 1_760_000_000_000_i64);
        let src = &v["sources"][0];
        assert_eq!(src["source"], "komiku");
        assert_eq!(src["label"], "Komiku");
        assert_eq!(src["ok"], true);
        assert_eq!(src["latency_ms"], 812);
        // sehat -> `error` null (bukan string kosong): web baca `error == null`
        assert!(src["error"].is_null());
        // ADITIF: `avg_latency_ms` None TIDAK di-emit — JSON lama utuh.
        assert!(
            src.get("avg_latency_ms").is_none(),
            "field opsional harus absen bila None, bukan null"
        );
    }

    /// `avg_latency_ms` di-emit HANYA bila ada (Some), berupa angka, dan
    /// diteruskan utuh lewat `health_payload` (aditif, backward-compatible).
    #[test]
    fn health_row_avg_latency_ms_diemit_saat_ada() {
        let row = HealthRow {
            source: "shinigami".into(),
            label: "Shinigami".into(),
            ok: true,
            latency_ms: 60,
            error: None,
            avg_latency_ms: Some(123),
            ewma_ms: Some(120),
        };
        let out = health_payload(&[row], 7);
        let v = serde_json::to_value(&out).unwrap();
        let src = &v["sources"][0];
        assert_eq!(src["avg_latency_ms"], 123);
        assert_eq!(src["ewma_ms"], 120);
        // Baris lama (None) di payload yang sama tetap tanpa field.
        let row_lama = HealthRow {
            source: "kiryuu".into(),
            label: "Kiryuu".into(),
            ok: true,
            latency_ms: 30,
            error: None,
            avg_latency_ms: None,
            ewma_ms: None,
        };
        let out2 = health_payload(&[row_lama], 7);
        let v2 = serde_json::to_value(&out2).unwrap();
        assert!(v2["sources"][0].get("avg_latency_ms").is_none());
    }

    // -------------------------------------------------- KOMIKU_CACHE_DIR

    /// Resolver direktori disk cache aggregator: env diset -> dipakai apa
    /// adanya; kosong/spasi/tak diset -> fallback `users_dir()/cache` (lama).
    /// Diuji lewat resolver murni supaya tidak merubah env proses test
    /// (test paralel berbagi env).
    #[test]
    fn resolve_cache_dir_env_dan_fallback() {
        let fallback = users_dir().join("cache");
        assert_eq!(resolve_cache_dir(None), fallback);
        assert_eq!(resolve_cache_dir(Some("")), fallback, "env kosong = tak diset");
        assert_eq!(resolve_cache_dir(Some("   ")), fallback, "env spasi = tak diset");
        assert_eq!(
            resolve_cache_dir(Some("D:/tmp/komiku-cache")),
            std::path::PathBuf::from("D:/tmp/komiku-cache")
        );
        assert_eq!(
            resolve_cache_dir(Some("  /var/cache/komiku  ")),
            std::path::PathBuf::from("/var/cache/komiku"),
            "trim spasi pinggir sebelum dipakai"
        );
    }

    /// KAP aggregator dipasang di `build_aggregator` — konstanta dipaku di
    /// sini supaya angka 4096 tidak berubah diam-diam (kontrak memory).
    #[test]
    fn aggregator_cache_cap_konstanta() {
        assert_eq!(AGGREGATOR_CACHE_MAX_ENTRIES, 4096);
    }

    /// Jalur baca cache search tercatat di `/api/stats` (`caches.search`):
    /// baca cache kosong/kedaluwarsa = miss, set lalu baca = hit. Pemakaian
    /// DELTA (baca sebelum/sesudah) supaya kebal test paralel lain yang
    /// mungkin menyentuh counter global yang sama.
    #[test]
    fn search_cache_hit_miss_tercatat_di_stats() {
        fn counter() -> (u64, u64) {
            let snap = crate::resilience::stats::snapshot();
            let c = &snap["caches"]["search"];
            (
                c["hits"].as_u64().unwrap_or(0),
                c["misses"].as_u64().unwrap_or(0),
            )
        }
        let cache: SearchCache =
            std::sync::Mutex::new(std::collections::HashMap::new());
        let (h0, m0) = counter();
        assert!(search_cache_get(&cache, "kunci-ut-g5w2").is_none(), "cache kosong = miss");
        let (h1, m1) = counter();
        assert_eq!(h1 - h0, 0);
        assert_eq!(m1 - m0, 1, "satu baca gagal = satu miss tercatat");
        search_cache_put(
            &cache,
            "kunci-ut-g5w2".to_string(),
            ListOut {
                items: vec![],
                failed_sources: vec![],
                from_cache: false,
                sources_total: 4,
                sources_ok: 4,
                has_more: false,
                pending: vec![],
            },
        );
        assert!(
            search_cache_get(&cache, "kunci-ut-g5w2").is_some(),
            "entri segar = hit"
        );
        let (h2, m2) = counter();
        assert_eq!(h2 - h0, 1, "satu baca berhasil = satu hit tercatat");
        assert_eq!(m2 - m0, 1);
    }

    // ------------------------------------------------------- cache TTL health

    /// Batas klasifikasi umur (SWR): < TTL = Fresh; [TTL, MAX_STALE) = Stale
    /// (sajikan + refresh latar); >= MAX_STALE = Expired (probe inline).
    /// Uji batas persis supaya semantik `<` terkunci (umur == TTL = basi).
    #[test]
    fn classify_age_batas_ttl_dan_max_stale() {
        use std::time::Duration;
        assert_eq!(classify_age(Duration::ZERO), CacheAge::Fresh);
        assert_eq!(
            classify_age(HEALTH_CACHE_TTL - Duration::from_millis(1)),
            CacheAge::Fresh
        );
        assert_eq!(
            classify_age(HEALTH_CACHE_TTL),
            CacheAge::Stale,
            "umur persis TTL = basi (masuk jalur SWR)"
        );
        assert_eq!(
            classify_age(HEALTH_CACHE_MAX_STALE - Duration::from_millis(1)),
            CacheAge::Stale
        );
        assert_eq!(
            classify_age(HEALTH_CACHE_MAX_STALE),
            CacheAge::Expired,
            "umur persis MAX_STALE = terlalu basi (probe inline)"
        );
        assert_eq!(
            classify_age(HEALTH_CACHE_MAX_STALE + Duration::from_secs(60)),
            CacheAge::Expired
        );
    }

    /// Kontrak SWR: MAX_STALE HARUS > TTL (kalau tidak, jalur Stale tak pernah
    /// tercapai dan SWR mati). Dan TTL >= interval poll klien (30s) supaya
    /// poll rutin dilayani dari cache (Fresh/Stale), bukan menunggu probe.
    #[test]
    fn health_cache_ttl_mendukung_swr_pada_poll_30s() {
        use std::time::Duration;
        assert!(
            HEALTH_CACHE_MAX_STALE > HEALTH_CACHE_TTL,
            "MAX_STALE {HEALTH_CACHE_MAX_STALE:?} harus > TTL {HEALTH_CACHE_TTL:?} (jalur SWR)"
        );
        assert!(
            HEALTH_CACHE_TTL >= Duration::from_secs(30),
            "TTL {HEALTH_CACHE_TTL:?} harus >= interval poll klien 30s supaya poll rutin dilayani cache (bukan menunggu probe ~1s)"
        );
    }

    /// Kontrak SWR series: MAX_STALE HARUS > TTL (jalur Stale tak pernah
    /// tercapai kalau tidak), dan TTL 300 s ≪ MAX_STALE 600 s supaya stale
    /// hanya disajikan pada jeda re-visit normal, bukan data sangat basi.
    #[test]
    fn series_cache_ttl_mendukung_swr() {
        use std::time::Duration;
        assert!(SERIES_CACHE_MAX_STALE > SERIES_CACHE_TTL);
        assert_eq!(classify_age_with(Duration::ZERO, SERIES_CACHE_TTL, SERIES_CACHE_MAX_STALE), CacheAge::Fresh);
        assert_eq!(classify_age_with(SERIES_CACHE_TTL, SERIES_CACHE_TTL, SERIES_CACHE_MAX_STALE), CacheAge::Stale);
        assert_eq!(classify_age_with(SERIES_CACHE_MAX_STALE, SERIES_CACHE_TTL, SERIES_CACHE_MAX_STALE), CacheAge::Expired);
    }

    // ------------------------------------------------- filter tipe/status

    /// Manga sintetis untuk filter (manga_type/status diatur eksplisit).
    fn sample(tag: &str, tipe: Option<&str>, status: Option<&str>) -> Manga {
        let mut m =
            komik_core::model::Manga::new(komik_core::model::SourceId::from("komiku"), tag, tag);
        m.manga_type = tipe.map(|s| s.to_string());
        m.status = status.map(|s| s.to_string());
        m
    }

    /// Tanpa filter = semua lolos.
    #[test]
    fn match_filters_tanpa_filter_semua_lolos() {
        let a = sample("a", Some("Manga"), Some("Ongoing"));
        let b = sample("b", Some("Manhwa"), None);
        assert!(match_filters(&a, None, None));
        assert!(match_filters(&b, None, None));
    }

    /// Filter tipe CASE-INSENSITIVE pasang nilai; status ikut diuji.
    #[test]
    fn match_filters_tipe_status_case_insensitive() {
        let a = sample("a", Some("Manhwa"), Some("Completed"));
        assert!(match_filters(&a, Some("MANHWA"), None));
        assert!(match_filters(&a, Some("manhwa"), Some("COMPLETED")));
        assert!(
            !match_filters(&a, Some("Manhua"), None),
            "tipe beda gugur"
        );
        assert!(
            !match_filters(&a, None, Some("Ongoing")),
            "status beda gugur"
        );
    }

    /// Item dengan field None GUGUR saat filter itu aktif — jangan pura-pura
    /// cocok (chip web = penanda ketersediaan, bukan janji isi).
    #[test]
    fn match_filters_field_none_gugur_saat_filter_aktif() {
        let m = sample("m", None, Some("Ongoing"));
        assert!(!match_filters(&m, Some("Manga"), None));
        assert!(match_filters(&m, None, Some("Ongoing")));
        let s = sample("s", Some("Manhua"), None);
        assert!(!match_filters(&s, None, Some("Ongoing")));
        assert!(match_filters(&s, Some("Manhua"), None));
    }

    /// Kedua filter aktif sekaligus = AND. Yang lolos harus keduanya cocok.
    #[test]
    fn match_filters_dua_duanya_and() {
        let hit = sample("hit", Some("Manga"), Some("Ongoing"));
        let miss_tipe = sample("mt", Some("Manhua"), Some("Ongoing"));
        let miss_status = sample("ms", Some("Manga"), Some("Completed"));
        assert!(match_filters(&hit, Some("Manga"), Some("Ongoing")));
        assert!(!match_filters(&miss_tipe, Some("Manga"), Some("Ongoing")));
        assert!(!match_filters(&miss_status, Some("Manga"), Some("Ongoing")));
    }

    /// Payload count JUJUR terhadap filter: item dikembalikan = jumlah yang
    /// lolos filter (bukan pra-filter), dan `failed_sources`/`from_cache`
    /// diteruskan apa adanya. Ini yang membuat chip tipe tidak lagi
    /// "30 hasil -> 6".
    #[test]
    fn list_out_filtered_hitung_jujur() {
        let merged = komik_core::aggregator::Merged {
            items: vec![
                sample("a", Some("Manga"), Some("Ongoing")),
                sample("b", Some("Manhwa"), Some("Ongoing")),
                sample("c", Some("Manga"), Some("Completed")),
                sample("d", Some("Manhwa"), None),
            ],
            failures: vec![(
                komik_core::model::SourceId::from("kiryuu"),
                "timeout".into(),
            )],
            sources_total: 4,
            sources_ok: 3,
            from_cache: false,
        };
        // Filter tipe=Manga -> 2 item (a, c), status Ongoing -> ya.
        let out = list_out_filtered(merged.clone(), None, Some("Manga"), None, 0, SortMode::Latest, None);
        assert_eq!(out.items.len(), 2, "count harus jujur terhadap filter");
        assert!(out
            .items
            .iter()
            .all(|i| i.manga_type.as_deref() == Some("Manga")));
        // partial failure diteruskan apa adanya (bukan disembunyikan filter)
        assert_eq!(out.failed_sources, vec!["kiryuu".to_string()]);

        // Tanpa filter = semua item (recency core apa adanya, tidak di-rank).
        let all = list_out_filtered(merged.clone(), None, None, None, 0, SortMode::Latest, None);
        assert_eq!(all.items.len(), 4);

        // AND: tipe=Manga + status=Ongoing -> 1 item.
        let both = list_out_filtered(merged.clone(), None, Some("manga"), Some("ongoing"), 0, SortMode::Latest, None);
        assert_eq!(both.items.len(), 1);
        assert_eq!(both.items[0].native_id, "a");

        // `max` memotong HASIL terfilter, bukan input.
        let capped = list_out_filtered(merged.clone(), None, None, None, 0, SortMode::Latest, Some(2));
        assert_eq!(capped.items.len(), 2);
    }

    /// `from_cache` diteruskan dari merge (search/catalogue yang dilayani dari
    /// cache tetap jujur melaporkannya setelah filter).
    #[test]
    fn list_out_filtered_teruskan_from_cache() {
        let merged = komik_core::aggregator::Merged {
            items: vec![sample("a", Some("Manga"), Some("Ongoing"))],
            failures: vec![],
            sources_total: 4,
            sources_ok: 4,
            from_cache: true,
        };
        let out = list_out_filtered(merged, None, Some("Manga"), None, 0, SortMode::Latest, None);
        assert!(out.from_cache);
        assert_eq!(out.items.len(), 1);

        // Filter yang menyisakan 0 TETAP 200 (data, bukan galat).
        let out0 = list_out_filtered(
            komik_core::aggregator::Merged {
                items: vec![sample("a", Some("Manhua"), Some("Ongoing"))],
                failures: vec![],
                sources_total: 4,
                sources_ok: 4,
                from_cache: false,
            },
            None,
            Some("Manga"),
            None,
            0,
            SortMode::Latest,
            None,
        );
        assert_eq!(out0.items.len(), 0);
    }


    /// Parsing chapter dari teks bebas: None/kosong/non-numeric/double-dot
    /// tidak boleh mengarang angka.
    #[test]
    fn parse_chapter_num_kasus_pinggir() {
        assert_eq!(parse_chapter_num(None), None);
        assert_eq!(parse_chapter_num(Some("")), None);
        assert_eq!(parse_chapter_num(Some("   ")), None);
        assert_eq!(parse_chapter_num(Some("Ch. 170")), Some(170.0));
        assert_eq!(parse_chapter_num(Some("170.5")), Some(170.5));
        assert_eq!(parse_chapter_num(Some("bukan angka")), None);
        assert_eq!(parse_chapter_num(Some("170.5.2")), None);
    }

    /// min_ch menyaring setelah dedup/ceiling (Merged dari core) dan sebelum
    /// truncate, supaya halaman tetap terisi dari set over-fetch.
    #[test]
    fn list_out_filtered_min_ch_strict() {
        let mut none = sample("none", None, None);
        none.last_chapter = None;
        let mut low = sample("low", None, None);
        low.last_chapter = Some("169.9".into());
        let mut exact = sample("exact", None, None);
        exact.last_chapter = Some("Ch. 170".into());
        let mut high = sample("high", None, None);
        high.last_chapter = Some("170.5".into());
        let mut garbage = sample("garbage", None, None);
        garbage.last_chapter = Some("ongoing".into());
        let merged = || komik_core::aggregator::Merged {
            items: vec![
                none.clone(),
                low.clone(),
                exact.clone(),
                high.clone(),
                garbage.clone(),
            ],
            failures: vec![],
            sources_total: 4,
            sources_ok: 4,
            from_cache: false,
        };

        let all = list_out_filtered(merged(), None, None, None, 0, SortMode::Latest, None);
        assert_eq!(all.items.len(), 5, "0 = tanpa filter");

        let out = list_out_filtered(merged(), None, None, None, 170, SortMode::Latest, None);
        let mut ids: Vec<&str> = out.items.iter().map(|m| m.native_id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, vec!["exact", "high"]);
    }

    /// Clamp batas atas + min_ch WAJIB mengubah kunci cache (kalau tidak,
    /// halaman dengan min berbeda menyajikan hasil cache yang salah).
    #[test]
    fn min_ch_normalisasi_dan_kunci_cache() {
        assert_eq!(norm_min_ch(None), 0);
        assert_eq!(norm_min_ch(Some(0)), 0);
        assert_eq!(norm_min_ch(Some(50)), 50);
        assert_eq!(norm_min_ch(Some(5001)), 5000);
        assert_ne!(
            search_key(
                "q",
                None,
                1,
                48,
                None,
                SortMode::Latest,
                norm_min_ch(None),
                None,
                None
            ),
            search_key(
                "q",
                None,
                1,
                48,
                None,
                SortMode::Latest,
                norm_min_ch(Some(50)),
                None,
                None
            )
        );
        assert_eq!(
            search_key(
                "q",
                None,
                1,
                48,
                None,
                SortMode::Latest,
                norm_min_ch(Some(5001)),
                None,
                None
            ),
            search_key(
                "q",
                None,
                1,
                48,
                None,
                SortMode::Latest,
                norm_min_ch(Some(5000)),
                None,
                None
            )
        );
    }

    /// [P0] Cache poisoning lintas filter: `tipe` & `status` menyaring hasil
    /// di server, jadi keduanya WAJIB memecah kunci. Test ini gagal kalau
    /// seseorang menghapus salah satu parameter dari `search_key` — gejalanya
    /// di produksi adalah `?tipe=Manhua` menyajikan item Novel dari cache.
    #[test]
    fn search_key_memecah_tipe_dan_status() {
        let key = |tipe: Option<&str>, status: Option<&str>| {
            search_key("one piece", None, 1, 20, None, SortMode::Latest, 0, tipe, status)
        };
        let tanpa_filter = key(None, None);
        let novel = key(Some("Novel"), None);
        let manhua = key(Some("Manhua"), None);

        // tipe: None vs Some(Novel) vs Some(Manhua) = TIGA kunci berbeda.
        assert_ne!(tanpa_filter, novel, "tipe=None vs tipe=Novel harus beda kunci");
        assert_ne!(tanpa_filter, manhua, "tipe=None vs tipe=Manhua harus beda kunci");
        assert_ne!(novel, manhua, "tipe=Novel vs tipe=Manhua harus beda kunci");

        // status: None vs Some(ongoing) harus beda kunci.
        assert_ne!(
            tanpa_filter,
            key(None, Some("ongoing")),
            "status=None vs status=ongoing harus beda kunci"
        );
        // Dua filter sekaligus juga memecah kunci (bukan cuma salah satu).
        assert_ne!(novel, key(Some("Novel"), Some("ongoing")));
        assert_ne!(key(None, Some("ongoing")), key(Some("Novel"), Some("ongoing")));

        // Case-insensitive: nilai sama setelah trim+lowercase HARUS satu kunci
        // (kalau tidak, cache terpecah sia-sia dan hit-rate jatuh).
        assert_eq!(novel, key(Some("novel"), None));
        assert_eq!(novel, key(Some("  Novel  "), None));
        assert_eq!(key(None, Some("ongoing")), key(None, Some("ONGOING")));
        assert_eq!(
            key(Some("Manhua"), Some("Ongoing")),
            key(Some("manhua"), Some("ongoing"))
        );

        // Normalisasi kosong = tanpa filter (bukan kunci unik tersendiri).
        assert_eq!(tanpa_filter, key(Some(""), None));
        assert_eq!(tanpa_filter, key(Some("   "), Some("")));
        assert_eq!(norm_filter_opt(Some("  ")), None);
        assert_eq!(norm_filter_opt(None), None);
        assert_eq!(norm_filter_opt(Some(" Ongoing ")).as_deref(), Some("ongoing"));
    }

    // ------------------------------------------------ akses file PDF (P1-5)

    fn status(err: AppError) -> u16 {
        use axum::response::IntoResponse;
        err.into_response().status().as_u16()
    }

    /// GET /downloads/{id} TANPA header WAJIB 401. Dulu cabang ini melayani
    /// file apa pun yang masih ada di disk (P1-5). Handler dipanggil langsung
    /// supaya tes tidak butuh jaringan.
    #[tokio::test]
    async fn download_file_tanpa_header_401() {
        let state = State(Arc::new(crate::routes::AppState::new()));
        let res = u_download_file(state, HeaderMap::new(), Path("0123456789abcdef".into())).await;
        let err = res.expect_err("tanpa header harus galat, bukan 200");
        assert_eq!(status(err), 401);
    }

    /// Header ada tapi tidak valid / akun belum terdaftar tetap 401.
    #[tokio::test]
    async fn download_file_header_tidak_valid_401() {
        let state = State(Arc::new(crate::routes::AppState::new()));
        let mut h = HeaderMap::new();
        h.insert("x-komik-user", "Bukan Valid!".parse().unwrap());
        let res = u_download_file(state, h, Path("0123456789abcdef".into())).await;
        let err = res.expect_err("header invalid harus galat, bukan 200");
        assert_eq!(status(err), 401);
    }

    // ------------------------- job unduhan PDF async (Gelombang 4)

    /// Serialisasi antar test yang menyentuh `KOMIKU_USERS_DIR` (env proses).
    static USERS_DIR_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Akun test di `KOMIKU_USERS_DIR` sementara; env DIPULIHKAN saat drop.
    /// Mutex guard (dilepas setelah env dipulihkan) membuat test-test yang
    /// butuh akun valid tidak saling menginjak env proses bersama.
    struct TestUsers {
        _lock: std::sync::MutexGuard<'static, ()>,
        dir: std::path::PathBuf,
        prev: Option<std::ffi::OsString>,
    }

    impl TestUsers {
        fn new(names: &[&str]) -> Self {
            let _lock = USERS_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let dir = std::env::temp_dir().join(format!(
                "komiku-jusers-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::create_dir_all(dir.join("users")).unwrap();
            for n in names {
                std::fs::write(dir.join("users").join(format!("{n}.json")), b"{}").unwrap();
            }
            let prev = std::env::var_os("KOMIKU_USERS_DIR");
            std::env::set_var("KOMIKU_USERS_DIR", &dir);
            TestUsers { _lock, dir, prev }
        }

        fn header(&self, name: &str) -> HeaderMap {
            let mut h = HeaderMap::new();
            h.insert("x-komik-user", name.parse().unwrap());
            h
        }
    }

    impl Drop for TestUsers {
        fn drop(&mut self) {
            match self.prev.take() {
                Some(v) => std::env::set_var("KOMIKU_USERS_DIR", v),
                None => std::env::remove_var("KOMIKU_USERS_DIR"),
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    async fn body_json(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    /// Pemilih mode: async HANYA saat `?async=1` pas & `?sync=1` tidak ada.
    #[test]
    fn mode_download_pdf_async_hanya_dengan_async_1() {
        let q = |a: Option<&str>, s: Option<&str>| DownloadPdfQuery {
            async_mode: a.map(str::to_string),
            sync: s.map(str::to_string),
        };
        assert!(!wants_async(&q(None, None)), "tanpa query = sinkron lama");
        assert!(wants_async(&q(Some("1"), None)), "async=1 = async");
        assert!(!wants_async(&q(Some("0"), None)), "async=0 tetap sinkron");
        assert!(!wants_async(&q(None, Some("1"))), "sync=1 eksplisit = sinkron");
        assert!(
            !wants_async(&q(Some("1"), Some("1"))),
            "sync=1 MENANG atas async=1"
        );
    }

    /// Semua endpoint job butuh akun valid: tanpa header = 401 SEBELUM apa
    /// pun (tidak ada job dibuat, tidak ada eksekusi latar).
    #[tokio::test]
    async fn download_job_endpoints_butuh_auth() {
        let arc = Arc::new(crate::routes::AppState::new());
        let state = || State(Arc::clone(&arc));
        let h = HeaderMap::new();

        let err = u_download_jobs(
            state(),
            h.clone(),
            Json(DownloadPdfReq {
                handle: "komiku:1".into(),
                number: "1".into(),
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err), 401);

        let err = u_download_job_get(state(), h.clone(), Path("abc".into()))
            .await
            .unwrap_err();
        assert_eq!(status(err), 401);

        let err = u_download_cancel(
            state(),
            h.clone(),
            Json(DownloadCancelReq {
                job_id: "abc".into(),
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err), 401);

        // Mode async di download-pdf juga lewat gerbang auth yang sama.
        let err = u_download_pdf(
            state(),
            h,
            Query(DownloadPdfQuery {
                async_mode: Some("1".into()),
                sync: None,
            }),
            Json(DownloadPdfReq {
                handle: "komiku:1".into(),
                number: "1".into(),
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err), 401);
    }

    /// Siklus penuh endpoint job: 202 enqueue → GET milik pemilik → isolasi
    /// akun (404) → cancel (200, cancelled) → GET ikut cancelled → cancel
    /// lagi 404 (terminal). Asersi sengaja tahan balapan: runner latar boleh
    /// saja sempat jalan (status sebelum batal = queued/running), dan
    /// pembatalan sticky di queue menjamin status akhir = cancelled.
    #[tokio::test]
    async fn download_jobs_siklus_202_get_cancel_dan_isolasi() {
        let users = TestUsers::new(&["alifjob", "budijob"]);
        let arc = Arc::new(crate::routes::AppState::new());
        let state = || State(Arc::clone(&arc));

        // 1. POST /download-jobs (alif) → 202 + kontrak balas.
        let res = u_download_jobs(
            state(),
            users.header("alifjob"),
            Json(DownloadPdfReq {
                handle: "komiku:1".into(),
                number: "1".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.status(), StatusCode::ACCEPTED);
        let v = body_json(res).await;
        assert_eq!(v["status"], "queued");
        assert_eq!(v["handle"], "komiku:1");
        assert_eq!(v["number"], "1");
        let job_id = v["job_id"].as_str().unwrap().to_string();
        assert!(!job_id.is_empty());

        // 2. GET milik pemilik: 200, job milik alif, belum terminal.
        let res = u_download_job_get(
            state(),
            users.header("alifjob"),
            Path(job_id.clone()),
        )
        .await
        .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let j = body_json(res).await;
        assert_eq!(j["job_id"], job_id);
        assert_eq!(j["username"], "alifjob");
        assert_eq!(j["handle"], "komiku:1");
        assert_eq!(j["progress_pages"], 0);
        let st_job: downloads::DownloadJobStatus = serde_json::from_value(j["status"].clone())
            .expect("status harus serialisasi snake_case");
        assert!(matches!(
            st_job,
            downloads::DownloadJobStatus::Queued | downloads::DownloadJobStatus::Running
        ));

        // 3. Isolasi akun: budi GET/cancel job alif = 404 (tidak bocor).
        let err = u_download_job_get(
            state(),
            users.header("budijob"),
            Path(job_id.clone()),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err), 404);
        let err = u_download_cancel(
            state(),
            users.header("budijob"),
            Json(DownloadCancelReq {
                job_id: job_id.clone(),
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err), 404);

        // 4. Cancel milik sendiri: 200 + kontrak; GET ikut cancelled.
        let res = u_download_cancel(
            state(),
            users.header("alifjob"),
            Json(DownloadCancelReq {
                job_id: job_id.clone(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let v = body_json(res).await;
        assert_eq!(v["ok"], true);
        assert_eq!(v["job_id"], job_id);
        assert_eq!(v["status"], "cancelled");
        let res = u_download_job_get(
            state(),
            users.header("alifjob"),
            Path(job_id.clone()),
        )
        .await
        .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let j = body_json(res).await;
        assert_eq!(j["status"], "cancelled");

        // 5. Cancel lagi (job sudah terminal) & job tak dikenal = 404.
        let err = u_download_cancel(
            state(),
            users.header("alifjob"),
            Json(DownloadCancelReq {
                job_id: job_id.clone(),
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err), 404);
        let err = u_download_job_get(
            state(),
            users.header("alifjob"),
            Path("tidak-ada".into()),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err), 404);

        // GET /downloads memuat job di "jobs" (aditif; field lama tetap ada).
        let res = u_downloads(state(), users.header("alifjob")).await.unwrap();
        let v = res.0;
        assert!(v["items"].as_array().unwrap().is_empty(), "belum ada PDF");
        assert_eq!(v["jobs"].as_array().unwrap().len(), 1);
        assert_eq!(v["jobs"][0]["job_id"], job_id);
        assert_eq!(v["jobs"][0]["status"], "cancelled");
        assert_eq!(v["ttl_ms"], (downloads::TTL_SECS * 1000) as u64);
        assert!(v["total_bytes"].is_u64());
    }

    /// `?async=1` di download-pdf: balas 202 + job (bukan menunggu PDF).
    #[tokio::test]
    async fn download_pdf_async_1_balas_202_dan_buat_job() {
        let users = TestUsers::new(&["alifjob2"]);
        let arc = Arc::new(crate::routes::AppState::new());
        let state = || State(Arc::clone(&arc));

        let res = u_download_pdf(
            state(),
            users.header("alifjob2"),
            Query(DownloadPdfQuery {
                async_mode: Some("1".into()),
                sync: None,
            }),
            Json(DownloadPdfReq {
                handle: "komiku:2".into(),
                number: "3".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.status(), StatusCode::ACCEPTED);
        let v = body_json(res).await;
        assert_eq!(v["status"], "queued");
        assert_eq!(v["handle"], "komiku:2");
        assert_eq!(v["number"], "3");
        let job_id = v["job_id"].as_str().unwrap().to_string();

        let res = u_downloads(state(), users.header("alifjob2")).await.unwrap();
        let jobs = res.0["jobs"].as_array().unwrap().clone();
        assert_eq!(jobs.len(), 1, "tepat satu job milik akun ini");
        assert_eq!(jobs[0]["job_id"].as_str().unwrap(), job_id);
    }

    /// Kompatibilitas mode sinkron: tanpa `async=1` (dan dengan `sync=1`),
    /// permintaan TIDAK membuat job sama sekali. Validasi input jalan duluan
    /// (400) tanpa jaringan — persis perilaku sebelum fitur job ada.
    #[tokio::test]
    async fn download_pdf_mode_sinkron_tidak_membuat_job() {
        let users = TestUsers::new(&["alifjob3"]);
        let arc = Arc::new(crate::routes::AppState::new());
        let state = || State(Arc::clone(&arc));
        // handle komiku harus integer → "komiku:abc" = 400 (validasi).
        let req = || {
            Json(DownloadPdfReq {
                handle: "komiku:abc".into(),
                number: "1".into(),
            })
        };

        let err = u_download_pdf(
            state(),
            users.header("alifjob3"),
            Query(DownloadPdfQuery::default()),
            req(),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err), 400);

        let err = u_download_pdf(
            state(),
            users.header("alifjob3"),
            Query(DownloadPdfQuery {
                async_mode: Some("1".into()),
                sync: Some("1".into()),
            }),
            req(),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err), 400, "sync=1 menang: tetap jalur sinkron");

        let err = u_download_pdf(
            state(),
            users.header("alifjob3"),
            Query(DownloadPdfQuery {
                async_mode: Some("1".into()),
                sync: None,
            }),
            req(),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err), 400, "validasi jalan duluan walau async");

        let res = u_downloads(state(), users.header("alifjob3")).await.unwrap();
        let v = res.0;
        assert!(
            v["jobs"].as_array().unwrap().is_empty(),
            "tidak ada job yang tercipta di jalur manapun"
        );
    }

    // ------------------------------------- W7: cross-handle cache & metadata

    fn seed_chapter_cache(
        tkey: &str,
        entries: &[(&str, &str, &str, &str)],
    ) -> std::sync::Mutex<ChapterCache> {
        let mut cache = ChapterCache::new();
        for (handle, number, source, marker) in entries {
            let key = chapter_gate_key_for(handle, number, None);
            cache.insert(
                key,
                (
                    std::time::Instant::now(),
                    json!({
                        "source": source,
                        "number": number,
                        "title_key": tkey,
                        "images": [format!("https://img.test/{marker}.webp")],
                    }),
                ),
            );
        }
        std::sync::Mutex::new(cache)
    }

    fn empty_state(
        series_cache: std::sync::Mutex<SeriesCache>,
        chapter_cache: std::sync::Mutex<ChapterCache>,
    ) -> UnifiedState {
        let agg = Aggregator::with_cache(Vec::new(), Cache::memory(Duration::from_secs(60)));
        UnifiedState {
            aggregator: Arc::new(agg),
            search_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            search_gate: tokio::sync::Mutex::new(()),
            health_cache: tokio::sync::Mutex::new(None),
            health_refresh_gate: tokio::sync::Mutex::new(()),
            series_cache,
            series_gates: std::sync::Mutex::new(std::collections::HashMap::new()),
            series_fanout_permits: tokio::sync::Semaphore::new(3),
            similar_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            similar_gates: std::sync::Mutex::new(std::collections::HashMap::new()),
            chapter_gates: ChapterGates::default(),
            chapter_cache,
            synopsis_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            image_client: reqwest::Client::new(),
            download_store: Err("test".to_string()),
            download_jobs: Arc::new(DownloadJobQueue::new()),
        }
    }

    #[tokio::test]
    async fn startup_shares_health_probe_and_warms_feeds_concurrently() {
        use komik_core::model::{Chapter, ChapterPages, Manga, SeriesDetail, SourceId};
        use komik_core::source::SourceResult;
        use std::sync::atomic::AtomicUsize;
        use tokio::sync::Barrier;

        struct StartupSource {
            probes: AtomicUsize,
            feeds: Barrier,
        }

        #[async_trait::async_trait]
        impl Source for StartupSource {
            fn id(&self) -> SourceId {
                SourceId::from("komiku")
            }
            async fn ping(&self) -> SourceResult<()> {
                self.probes.fetch_add(1, Ordering::Relaxed);
                Ok(())
            }
            async fn popular(&self, _: u32) -> SourceResult<Vec<Manga>> {
                assert_eq!(self.probes.load(Ordering::Relaxed), 1);
                self.feeds.wait().await;
                Ok(vec![])
            }
            async fn latest(&self, _: u32) -> SourceResult<Vec<Manga>> {
                assert_eq!(self.probes.load(Ordering::Relaxed), 1);
                self.feeds.wait().await;
                Ok(vec![])
            }
            async fn search(&self, _: &str, _: u32) -> SourceResult<Vec<Manga>> {
                unreachable!()
            }
            async fn list(&self, _: Option<&str>, _: u32) -> SourceResult<Vec<Manga>> {
                unreachable!()
            }
            async fn genres(&self) -> SourceResult<Vec<(String, String)>> {
                unreachable!()
            }
            async fn series(&self, _: &str) -> SourceResult<SeriesDetail> {
                unreachable!()
            }
            async fn chapter_pages(&self, _: &Manga, _: &Chapter) -> SourceResult<ChapterPages> {
                unreachable!()
            }
        }

        let source = Arc::new(StartupSource {
            probes: AtomicUsize::new(0),
            feeds: Barrier::new(2),
        });
        let mut state = empty_state(Default::default(), Default::default());
        state.aggregator = Arc::new(Aggregator::with_cache(
            vec![source.clone()],
            Cache::memory(Duration::from_secs(60)),
        ));
        let state = Arc::new(state);
        let ((), first, second) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(
                warm_up(state.clone()),
                probe_health_and_store(&state, HEALTH_CACHE_MAX_STALE),
                probe_health_and_store(&state, HEALTH_CACHE_MAX_STALE),
            )
        })
        .await
        .expect("both feed warm-ups should reach the barrier");
        assert_eq!(first.unwrap().healthy, 1);
        assert_eq!(second.unwrap().healthy, 1);
        assert_eq!(source.probes.load(Ordering::Relaxed), 1);

        let forced = probe_health_and_store(&state, Duration::ZERO).await.unwrap();
        assert_eq!(forced.healthy, 1);
        assert_eq!(source.probes.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn cross_handle_chapter_cache_hit_di_auto_mode() {
        let tkey = "series unik";
        let state = empty_state(
            cache_with_series(tkey, &[]),
            seed_chapter_cache(
                tkey,
                &[("shinigami:9", "42", "shinigami", "cross")],
            ),
        );
        let hit = chapter_cache_cross_handle_get(&state, "komiku:1", "42", tkey)
            .await
            .expect("auto mode harus menemukan cache chapter handle lain");
        assert_eq!(hit["source"], "shinigami");
        assert_eq!(hit["from_cache"], true);
        assert_eq!(hit["routing_reason"], "cached");
        assert_eq!(hit["images"][0], "https://img.test/cross.webp");
        // Manual key TIDAK boleh ikut tersapu lintas-handle.
        {
            let mut cache = state.chapter_cache.lock().unwrap();
            cache.insert(
                chapter_gate_key_for("mangaku:2", "42", Some("mangaku")),
                (
                    std::time::Instant::now(),
                    json!({
                        "source": "mangaku",
                        "number": "42",
                        "title_key": tkey,
                        "images": ["https://img.test/manual.webp"],
                    }),
                ),
            );
        }
        let hit = chapter_cache_cross_handle_get(&state, "komiku:1", "42", tkey)
            .await
            .unwrap();
        assert_ne!(hit["source"], "mangaku", "kunci manual harus terisolasi");
    }

    #[tokio::test]
    async fn chapter_cache_stats_record_one_outcome_per_request() {
        fn counts() -> (u64, u64) {
            let snapshot = crate::resilience::stats::snapshot();
            let chapter = &snapshot["caches"]["chapter"];
            (
                chapter["hits"].as_u64().unwrap_or(0),
                chapter["misses"].as_u64().unwrap_or(0),
            )
        }

        let title_key = "chapter cache stats fixture";
        let state = Arc::new(empty_state(
            cache_with_series(title_key, &[]),
            seed_chapter_cache(
                title_key,
                &[
                    ("komiku:1", "1", "komiku", "exact"),
                    ("shinigami:9", "2", "shinigami", "cross"),
                ],
            ),
        ));
        let request = |number: &str, refresh| {
            u_chapter_request(
                state.clone(),
                "komiku:1".into(),
                number.into(),
                refresh,
                None,
                640,
            )
        };

        let (hits, misses) = counts();
        let exact = request("1", false).await.unwrap();
        assert_eq!(exact["images"][0], "https://img.test/exact.webp");
        assert_eq!(counts(), (hits + 1, misses));

        let cross = request("2", false).await.unwrap();
        assert_eq!(cross["images"][0], "https://img.test/cross.webp");
        assert_eq!(counts(), (hits + 2, misses));

        let key = chapter_gate_key("komiku:1", "3");
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        state
            .chapter_gates
            .lock()
            .unwrap()
            .insert(key.clone(), gate.clone());
        let guard = gate.lock().await;
        let waiting = request("3", false);
        tokio::pin!(waiting);
        assert!(futures::poll!(waiting.as_mut()).is_pending());
        chapter_cache_put(&state.chapter_cache, key, json!({"number": "3"}));
        drop(guard);
        assert_eq!(waiting.await.unwrap()["from_cache"], true);
        assert_eq!(counts(), (hits + 3, misses));

        assert!(
            request("4", false).await.is_err(),
            "fixture has no upstream"
        );
        assert_eq!(counts(), (hits + 3, misses + 1));

        assert!(
            request("1", true).await.is_err(),
            "refresh bypasses the exact hit"
        );
        assert_eq!(counts(), (hits + 3, misses + 1));
    }

    #[tokio::test]
    async fn manual_source_tidak_menyentuh_chapter_cache_auto_atau_sumber_lain() {
        let tkey = "series manual";
        let state = empty_state(
            cache_with_series(tkey, &[]),
            seed_chapter_cache(
                tkey,
                &[
                    ("komiku:1", "7", "komiku", "auto"),
                    ("shinigami:9", "7", "shinigami", "other"),
                ],
            ),
        );
        let lock = Some("mangaku");
        let manual_key = chapter_gate_key_for("komiku:1", "7", lock);
        assert!(
            state.chapter_cache.lock().unwrap().get(&manual_key).is_none(),
            "kunci manual harus benar-benar berbeda dari kunci Auto"
        );
        // Entri cache `komiku:1` memang milik handle ini (bukan tebakan):
        // handle lain TIDAK boleh mewarisi title_key-nya.
        assert!(known_title_key(&state, "komiku:1").is_some());
        assert_eq!(
            known_title_key(&state, "komiku:99"),
            None,
            "handle lain tidak boleh meminjam title_key seri ini"
        );
        assert!(
            chapter_cache_cross_handle_get(&state, "komiku:1", "7", "series lain")
                .await
                .is_none(),
            "title_key berbeda tidak boleh di-cache lintas-handle"
        );
        assert!(
            chapter_cache_cross_handle_get(&state, "komiku:1", "7", "  ")
                .await
                .is_none(),
            "title_key kosong/blank bukan identitas seri"
        );
        // Manual path uses chapter_gate_key_for with source suffix; the exact
        // Auto cache entry is never a hit there.
        assert_ne!(manual_key, chapter_gate_key("komiku:1", "7"));
    }

    #[tokio::test]
    async fn opening_chapter_does_not_fetch_following_chapters() {
        use komik_core::model::{Chapter, ChapterPages, Manga, SeriesDetail, SourceId};
        use komik_core::source::{Source, SourceResult};

        #[derive(Default)]
        struct CountingSource(std::sync::Mutex<Vec<String>>);

        #[async_trait::async_trait]
        impl Source for CountingSource {
            fn id(&self) -> SourceId {
                SourceId::from("komiku")
            }
            async fn popular(&self, _: u32) -> SourceResult<Vec<Manga>> {
                Ok(vec![])
            }
            async fn latest(&self, _: u32) -> SourceResult<Vec<Manga>> {
                Ok(vec![])
            }
            async fn search(&self, _: &str, _: u32) -> SourceResult<Vec<Manga>> {
                Ok(vec![])
            }
            async fn list(&self, _: Option<&str>, _: u32) -> SourceResult<Vec<Manga>> {
                Ok(vec![])
            }
            async fn genres(&self) -> SourceResult<Vec<(String, String)>> {
                Ok(vec![])
            }

            async fn series(&self, native_id: &str) -> SourceResult<SeriesDetail> {
                Ok(SeriesDetail {
                    manga: Manga::new(self.id(), native_id, "Chapter prediction fixture"),
                    chapters: ["3", "2", "1"]
                        .into_iter()
                        .map(|number| Chapter {
                            source: self.id(),
                            native_id: number.to_owned(),
                            title: format!("Chapter {number}"),
                            number: number.to_owned(),
                            updated_at: None,
                            url: None,
                        })
                        .collect(),
                })
            }

            async fn chapter_pages(
                &self,
                _: &Manga,
                chapter: &Chapter,
            ) -> SourceResult<ChapterPages> {
                self.0.lock().unwrap().push(chapter.number.clone());
                Ok(ChapterPages {
                    source: self.id(),
                    number: chapter.number.clone(),
                    title: chapter.title.clone(),
                    images: vec!["https://img.example.test/chapter-panel.webp".into()],
                })
            }
        }

        let source = Arc::new(CountingSource::default());
        let mut state = empty_state(Default::default(), Default::default());
        state.aggregator = Arc::new(Aggregator::with_cache(
            vec![source.clone()],
            Cache::memory(Duration::from_secs(60)),
        ));
        let state = Arc::new(state);
        // Exercise both the fresh fetch and the exact cache hit.
        for _ in 0..2 {
            let chapter = u_chapter_inner(
                state.clone(),
                "komiku:123".into(),
                "1".into(),
                false,
                Some("komiku"),
                640,
            )
            .await
            .expect("chapter 1 is available");
            assert_eq!(chapter.payload["next"]["number"], "2");
        }

        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(*source.0.lock().unwrap(), ["1"]);
    }

    /// REGRESI bocor lintas-seri: `known_title_key` dulu memindai SEMUA nilai
    /// `series_cache` tanpa mencocokkan handle, jadi `komiku:200` mewarisi
    /// `title_key` seri `komiku:100` dan pembacaan chapter lintas-handle
    /// menyajikan gambar seri yang salah.
    #[tokio::test]
    async fn known_title_key_dan_chapter_inner_tidak_bocor_lintas_seri() {
        let mut series = SeriesCache::new();
        series.insert(
            series_key("komiku:100", None),
            (
                std::time::Instant::now(),
                json!({
                    "manga": { "handle": "komiku:100", "title_key": "comic a" },
                    "chapters": [ch("1", "komiku", "komiku:100", "100")],
                }),
            ),
        );
        let state = Arc::new(empty_state(
            std::sync::Mutex::new(series),
            seed_chapter_cache("comic a", &[("komiku:100", "1", "komiku", "a")]),
        ));

        assert_eq!(
            known_title_key(&state, "komiku:100").as_deref(),
            Some("comic a")
        );
        assert_eq!(
            known_title_key(&state, "komiku:200"),
            None,
            "komiku:200 tidak boleh mewarisi title_key Comic A"
        );

        // Tanpa title_key sendiri, `u_chapter_inner` tidak pernah memanggil
        // jalur lintas-handle: ia jatuh ke fan-out (gagal, karena tak ada
        // sumber) — bukan menyajikan gambar Comic A.
        let res = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            u_chapter_inner(state, "komiku:200".into(), "1".into(), false, None, 640),
        )
        .await
        .expect("u_chapter_inner tidak boleh menggantung");
        if let Ok(response) = res {
            assert_ne!(
                response.payload["images"][0], "https://img.test/a.webp",
                "gambar Comic A tidak boleh muncul untuk komiku:200"
            );
        }
    }

    #[test]
    fn from_cache_dan_routing_reason_hadir_di_payload_chapter() {
        use komik_core::aggregator::ReadOutcomeX;
        use komik_core::model::{ChapterPages, SourceId};

        let outcome = ReadOutcomeX {
            pages: ChapterPages {
                images: vec!["https://img.test/1.webp".into()],
                title: "Chapter 1".into(),
                number: "1".into(),
                source: SourceId::from("komiku"),
            },
            prev: None,
            next: None,
            switched_from: None,
            note: None,
            series_title_key: None,
            series_title: None,
            routed_by_speed: true,
            from_cache: true,
            routing_reason: Some("cached".to_string()),
        };
        let payload = json!({
            "from_cache": outcome.from_cache,
            "routing_reason": outcome.routing_reason,
        });
        assert_eq!(payload["from_cache"], true);
        assert_eq!(payload["routing_reason"], "cached");

        let mut hit = json!({ "images": ["https://img.test/x.webp"] });
        let obj = hit.as_object_mut().unwrap();
        obj.insert("from_cache".to_string(), json!(true));
        obj.insert("routing_reason".to_string(), json!("cached"));
        assert_eq!(hit["from_cache"], true);
        assert_eq!(hit["routing_reason"], "cached");
    }

    #[test]
    fn available_sources_memakai_ceiling_efektif_bukan_spike_bogus() {
        let rows = [
            ("komiku", "komiku:1", "280", Some(1)),
            ("shinigami", "shinigami:1", "26596", Some(2)),
        ];
        let out = available_sources_from_rows(rows);
        assert_eq!(out[0].source, "komiku", "spike 26596 harus diredam");
        assert_eq!(out[0].last_chapter.as_deref(), Some("280"));
    }

    // ------------------------------------- single-flight chapter per-chapter

    /// Field `routed_by_speed` dari `ReadOutcomeX` wajib ikut ke payload JSON
    /// (kontrak reader/observabilitas). Diuji dengan payload buatan yang
    /// berasal dari struktur core sungguhan, tanpa network.
    #[test]
    fn routed_by_speed_terdapat_di_payload_chapter() {
        use komik_core::aggregator::ReadOutcomeX;
        use komik_core::model::{ChapterPages, SourceId};

        let outcome = ReadOutcomeX {
            pages: ChapterPages {
                images: vec!["https://img.test/1.webp".into()],
                title: "Chapter 1".into(),
                number: "1".into(),
                source: SourceId::from("komiku"),
            },
            prev: None,
            next: None,
            switched_from: None,
            note: None,
            series_title_key: None,
            series_title: None,
            routed_by_speed: true,
            from_cache: false,
            routing_reason: None,
        };
        assert!(outcome.routed_by_speed);
        let payload = json!({ "routed_by_speed": outcome.routed_by_speed });
        assert_eq!(payload["routed_by_speed"], true);
        assert!(serde_json::to_string(&payload).unwrap().contains("routed_by_speed"));
    }

    /// Gerbang chapter = PER CHAPTER, bukan per handle series: dua nomor
    /// berbeda pada series yang sama TIDAK boleh berbagi gerbang (kalau
    /// berbagi, chapter 2 harus menunggu chapter 1 selesai — antre palsu).
    #[test]
    fn chapter_gate_terpisah_per_nomor_chapter() {
        let gates = ChapterGates::default();
        let a = chapter_gate(&gates, "komiku:398792", "4");
        let b = chapter_gate(&gates, "komiku:398792", "5");
        let c = chapter_gate(&gates, "komiku:398792", "4");
        assert!(!Arc::ptr_eq(&a, &b), "chapter 4 dan 5 harus gerbang BERBEDA");
        assert!(Arc::ptr_eq(&a, &c), "chapter sama harus gerbang SAMA (single-flight)");
    }

    /// Key gerbang memakai `chapter_number_key` (normalisasi leading/trailing
    /// zero) supaya "04" dan "4" = SATU chapter, bukan dua fan-out. Handle
    /// series tetap dibedakan: series lain boleh punya nomor sama.
    #[test]
    fn chapter_gate_key_for_mengisolasi_sumber_terkunci() {
        let auto = chapter_gate_key("komiku:398792", "04");
        assert_eq!(chapter_gate_key_for("komiku:398792", "04", None), auto);
        assert_eq!(chapter_gate_key_for("komiku:398792", "04", Some("")), auto);
        let locked = chapter_gate_key_for("komiku:398792", "04", Some("shinigami"));
        assert_ne!(locked, auto);
        assert_eq!(locked, format!("{auto}@src=shinigami"));
        assert_ne!(locked, chapter_gate_key_for("komiku:398792", "04", Some("mangaku")));
    }

    #[test]
    fn chapter_gate_key_menormalkan_nomor() {
        assert_eq!(
            chapter_gate_key("komiku:398792", "04"),
            chapter_gate_key("komiku:398792", "4")
        );
        assert_eq!(
            chapter_gate_key("komiku:398792", "179.60"),
            chapter_gate_key("komiku:398792", "179.6")
        );
        assert_ne!(
            chapter_gate_key("komiku:398792", "4"),
            chapter_gate_key("komiku:999", "4")
        );
    }

    /// INTI single-flight: 16 request paralel ke chapter yang SAMA harus
    /// menghasilkan SATU fan-out. Pembeda "fan-out" vs "cache-hit" adalah
    /// panggilan upstream per request — bukan latensi (cache core bisa
    /// membuat request kedua murah walau tetap ada call).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn chapter_paralel_sama_hanya_satu_fanout() {
        let gates = Arc::new(ChapterGates::default());
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        // Cache bersama: meniru `chapter_cache` sungguhan. Inilah yang membuat
        // task ke-2..16 (yang menunggu gerbang) berhenti tanpa fan-out.
        let cache = Arc::new(std::sync::Mutex::new(None::<Value>));

        let mut tasks = Vec::new();
        for _ in 0..16 {
            let gates = gates.clone();
            let hits = hits.clone();
            let cache = cache.clone();
            tasks.push(tokio::spawn(async move {
                let cache_read = cache.clone();
                chapter_single_flight(
                    &gates,
                    "komiku:398792",
                    "4",
                    None,
                    move || cache_read.lock().unwrap().clone(),
                    || {
                        let hits = hits.clone();
                        let cache = cache.clone();
                        async move {
                            hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            // Tahan gerbang supaya 16 task benar-benar menumpuk.
                            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                            let v = serde_json::json!({"number": "4"});
                            *cache.lock().unwrap() = Some(v.clone());
                            Ok::<Value, AppError>(v)
                        }
                    },
                )
                .await
            }));
        }
        for t in tasks {
            t.await.unwrap().expect("semua request harus dapat hasil");
        }

        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "16 request paralel ke chapter SAMA harus SATU fan-out upstream"
        );
        let v = cache.lock().unwrap().clone().expect("fan-out harus jalan sekali");
        assert_eq!(v["number"], "4");
    }

    /// Chapter BERBEDA tidak boleh saling mengunci: 8 nomor berbeda, masing-
    /// masing 2 request paralel → 8 fan-out (bukan 1, bukan 16).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn chapter_paralel_beda_nomor_tetap_fanout_sendiri() {
        let gates = Arc::new(ChapterGates::default());
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let cache = Arc::new(std::sync::Mutex::new(
            std::collections::HashMap::<String, Value>::new(),
        ));

        let mut tasks = Vec::new();
        for n in 0..8u32 {
            for _ in 0..2 {
                let gates = gates.clone();
                let hits = hits.clone();
                let cache = cache.clone();
                tasks.push(tokio::spawn(async move {
                    let num = n.to_string();
                    let cache_read = cache.clone();
                    let key = num.clone();
                    chapter_single_flight(
                        &gates,
                        "komiku:398792",
                        &num,
                        None,
                        move || cache_read.lock().unwrap().get(&key).cloned(),
                        || {
                            let hits = hits.clone();
                            let cache = cache.clone();
                            let num = num.clone();
                            async move {
                                hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                                let v = serde_json::json!({"number": num});
                                cache.lock().unwrap().insert(num, v.clone());
                                Ok::<Value, AppError>(v)
                            }
                        },
                    )
                    .await
                }));
            }
        }
        for t in tasks {
            t.await.unwrap().expect("semua request harus dapat hasil");
        }
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            8,
            "8 chapter berbeda x 2 request = 8 fan-out (per-chapter, bukan global)"
        );
    }

    /// Kegagalan fan-out tidak boleh "membekukan" gerbang: request berikutnya
    /// tetap boleh mencoba lagi (gerbang dilepas oleh drop guard, bukan cache
    /// error permanen).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn chapter_gate_lepas_setelah_galat() {
        let gates = Arc::new(ChapterGates::default());
        let first = chapter_single_flight(
            &gates,
            "komiku:398792",
            "4",
            None,
            || None,
            || async {
                Err::<Value, AppError>(AppError::new(anyhow::anyhow!("upstream mati")))
            },
        )
        .await;
        assert!(first.is_err(), "fan-out gagal harus diteruskan sebagai galat");

        let second = chapter_single_flight(
            &gates,
            "komiku:398792",
            "4",
            None,
            || None,
            || async { Ok::<Value, AppError>(serde_json::json!({"number": "4"})) },
        )
        .await;
        assert!(second.is_ok(), "gerbang harus dilepas setelah galat, bukan deadlock");
    }

    #[tokio::test]
    async fn pdf_fetch_refills_before_slow_page_and_preserves_order() {
        use tokio::sync::Notify;

        let urls: Vec<_> = (0..=PAGE_CONCURRENCY).map(|idx| idx.to_string()).collect();
        let release_first = Arc::new(Notify::new());
        let mut progress = Vec::new();
        let pages = tokio::time::timeout(
            Duration::from_secs(2),
            fetch_pages(
                &urls,
                |url| {
                    let release_first = release_first.clone();
                    async move {
                        let idx: usize = url.parse()?;
                        if idx == 0 {
                            release_first.notified().await;
                        } else if idx == PAGE_CONCURRENCY {
                            release_first.notify_one();
                        }
                        Ok(vec![idx as u8])
                    }
                },
                |done| {
                    progress.push(done);
                    Ok(())
                },
            ),
        )
        .await
        .expect("later pages should start while page 1 is pending")
        .unwrap();
        assert_eq!(progress, (0..=urls.len()).collect::<Vec<_>>());
        for (idx, (page, url)) in pages.iter().zip(&urls).enumerate() {
            assert_eq!(&page.url, url);
            assert_eq!(page.bytes, [idx as u8]);
        }
    }

    #[tokio::test]
    async fn pdf_fetch_cancellation_prevents_refill() {
        let urls = vec![String::new(); PAGE_CONCURRENCY + 1];
        let mut started = 0;
        let result = fetch_pages(
            &urls,
            |_| {
                started += 1;
                std::future::ready(Ok(vec![1]))
            },
            |done| {
                anyhow::ensure!(done == 0, "unduhan dibatalkan");
                Ok(())
            },
        )
        .await;
        assert_eq!(result.err().unwrap().to_string(), "unduhan dibatalkan");
        assert_eq!(started, PAGE_CONCURRENCY);
    }

    /// Pagar konkurensi PDF: `pdf_permits()` harus mengembalikan semaphore
    /// bersama (bukan instance baru per panggilan) dengan MAX_CONCURRENT_PDF
    /// permit, dan acquire benar-benar mengurangi sisa permit.
    #[tokio::test]
    async fn pdf_permits_gate() {
        let s = pdf_permits();
        assert_eq!(s.available_permits(), MAX_CONCURRENT_PDF);
        let _p = s.acquire().await.expect("semaphore tidak boleh tertutup");
        assert_eq!(s.available_permits(), MAX_CONCURRENT_PDF - 1);
    }

    // ----------------------------------------- relevansi pencarian multi-kata

    fn search_sample(id: &str, title: &str, updated_at: Option<i64>) -> Manga {
        let mut m = komik_core::model::Manga::new(
            komik_core::model::SourceId::from("komiku"),
            id,
            title,
        );
        m.updated_at = updated_at;
        m
    }

    #[test]
    fn search_multi_kata_one_piece_prioritas_dan_saring_noise() {
        let items = vec![
            search_sample("chaebol", "I Alone Am the True Chaebol", Some(9_000)),
            search_sample("shamoney", "Shamoneyism", Some(8_500)),
            search_sample("punch", "One Punch Man", Some(8_000)),
            search_sample("cake", "Piece of Cake", Some(7_500)),
            search_sample("all_tokens", "The Piece of One", Some(7_000)),
            search_sample("mid_phrase", "Episode of One Piece", Some(6_500)),
            search_sample("academy", "One Piece Academy", Some(5_000)),
            search_sample("ace", "One Piece: Ace Story", Some(6_000)),
            search_sample("exact", "One Piece", Some(1_000)),
        ];

        let ranked = rank_and_filter_search_results(items.clone(), "one piece");
        let ids: Vec<&str> = ranked.iter().map(|m| m.native_id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["exact", "ace", "academy", "mid_phrase", "all_tokens"]
        );

        let merged = komik_core::aggregator::Merged {
            items,
            failures: vec![],
            sources_total: 4,
            sources_ok: 4,
            from_cache: false,
        };
        let out = list_out_filtered(
            merged,
            Some("  ONE   Piece! "),
            None,
            None,
            0,
            SortMode::Latest,
            Some(20),
        );
        let out_ids: Vec<&str> = out.items.iter().map(|m| m.native_id.as_str()).collect();
        assert_eq!(
            out_ids,
            vec!["exact", "ace", "academy", "mid_phrase", "all_tokens"]
        );
    }

    #[test]
    fn search_satu_kata_tetap_bekerja_dan_buang_substring_noise() {
        let one_items = vec![
            search_sample("chaebol", "I Alone Am the True Chaebol", Some(9_000)),
            search_sample("shamoney", "Shamoneyism", Some(8_500)),
            search_sample("the_one", "The One", Some(7_000)),
            search_sample("one_piece", "One Piece", Some(6_000)),
            search_sample("exact", "One", Some(1_000)),
        ];
        let one_ranked = rank_and_filter_search_results(one_items, "one");
        let one_ids: Vec<&str> = one_ranked.iter().map(|m| m.native_id.as_str()).collect();
        assert_eq!(one_ids, vec!["exact", "one_piece", "the_one"]);

        let naruto_items = vec![
            search_sample("unrelated", "Bleach", Some(9_000)),
            search_sample("boruto", "Boruto: Naruto Next Generations", Some(8_000)),
            search_sample("shippuden", "Naruto Shippuden", Some(7_000)),
            search_sample("naruto", "Naruto", Some(1_000)),
        ];
        let naruto_ranked = rank_and_filter_search_results(naruto_items, "naruto");
        let naruto_ids: Vec<&str> = naruto_ranked.iter().map(|m| m.native_id.as_str()).collect();
        assert_eq!(naruto_ids, vec!["naruto", "shippuden", "boruto"]);
    }

    #[test]
    fn search_multi_kata_fallback_typo_tidak_kosong() {
        let partial_typo_items = vec![
            search_sample("shamoney", "Shamoneyism", Some(9_000)),
            search_sample("exact", "One Piece", Some(1_000)),
            search_sample("ace", "One Piece: Ace Story", Some(2_000)),
        ];
        let ranked_partial = rank_and_filter_search_results(partial_typo_items, "one peice");
        let partial_ids: Vec<&str> = ranked_partial.iter().map(|m| m.native_id.as_str()).collect();
        assert_eq!(partial_ids, vec!["ace", "exact", "shamoney"]);

        let full_typo_items = vec![
            search_sample("exact", "One Piece", Some(2_000)),
            search_sample("academy", "One Piece Academy", Some(1_000)),
        ];
        let ranked_full = rank_and_filter_search_results(full_typo_items, "wan pis");
        assert_eq!(ranked_full.len(), 2);
    }

    #[test]
    fn series_detail_genre_chips_dan_synopsis() {
        assert_eq!(genre_slug("Slice of Life"), "slice-of-life");
        assert_eq!(genre_slug("Boys' Love"), "boys-love");
        let chips = manga_genre_chips(&[
            "Action".into(),
            "Slice of Life".into(),
            "Action".into(),
            "  ".into(),
        ]);
        assert_eq!(
            chips,
            vec![
                GenreChipOut {
                    id: "action".into(),
                    name: "Action".into(),
                },
                GenreChipOut {
                    id: "slice-of-life".into(),
                    name: "Slice of Life".into(),
                },
            ]
        );

        let raw_syn = serde_json::json!({
            "series": { "synopsis": "  Cerita bajak laut.  " }
        });
        assert_eq!(
            extract_komiku_synopsis(&raw_syn).as_deref(),
            Some("Cerita bajak laut.")
        );
        let raw_sum = serde_json::json!({
            "series": { "synopsis": "-", "summary": ["Paragraf 1", "Paragraf 2"] }
        });
        assert_eq!(
            extract_komiku_synopsis(&raw_sum).as_deref(),
            Some("Paragraf 1\n\nParagraf 2")
        );

        let mut manga = komik_core::model::Manga::new(
            komik_core::model::SourceId::from("komiku"),
            "6426",
            "One Piece",
        );
        manga.genres = vec!["Action".into()];
        let merged = komik_core::aggregator::MergedSeries {
            manga,
            chapters: vec![],
            failed: vec![],
            from_cache: false,
            representative_source: None,
            release_estimates: None,
            source_chapters: vec![],
        };
        let with_meta = build_series_json(&merged, &[], Some("Sinopsis".into()));
        assert_eq!(with_meta["manga"]["synopsis"], "Sinopsis");
        assert_eq!(with_meta["manga"]["genre"][0]["id"], "action");
        assert_eq!(with_meta["manga"]["genre"][0]["name"], "Action");

        let bare = MangaOut::from(&merged.manga);
        let bare_json = serde_json::to_value(bare).unwrap();
        assert!(bare_json.get("synopsis").is_none());
        assert!(bare_json.get("genre").is_none());
    }

    #[test]
    fn series_detail_release_estimates_additive() {
        let manga = komik_core::model::Manga::new(
            komik_core::model::SourceId::from("komiku"),
            "6426",
            "One Piece",
        );
        // Tanpa estimasi: field TIDAK muncul sama sekali (payload lama tetap
        // identik byte-per-byte).
        let merged = komik_core::aggregator::MergedSeries {
            manga: manga.clone(),
            chapters: vec![],
            failed: vec![],
            from_cache: false,
            representative_source: None,
            release_estimates: None,
            source_chapters: vec![],
        };
        let bare = build_series_json(&merged, &[], None);
        assert!(bare.get("release_estimates").is_none());

        // Dengan estimasi: embed utuh di top level, bentuk sesuai struct core.
        let estimates = komik_core::estimate::ReleaseEstimates {
            sources: vec![komik_core::estimate::SourceReleaseEstimate {
                source: "komiku".into(),
                last_chapter: Some(komik_core::estimate::EstimateChapter {
                    number: "12".into(),
                    updated_at: 1_700_000_000_000,
                }),
                median_interval_ms: Some(604_800_000),
                samples: 10,
                next_chapter_estimate_at: Some(1_700_604_800_000),
                precision: komik_core::estimate::TimestampPrecision::DateOrRelative,
                mad_ms: Some(0),
            }],
            fastest: None,
            consensus: Some(komik_core::estimate::ConsensusEstimate {
                estimate_at: 1_700_604_800_000,
                interval_ms: 604_800_000,
                window_start_at: 1_700_597_200_000,
                window_end_at: 1_700_612_400_000,
                confidence: komik_core::estimate::EstimateConfidence::High,
                anchor_chapter: "12".into(),
                anchor_at: 1_700_000_000_000,
                sources_used: 1,
            }),
        };
        let merged = komik_core::aggregator::MergedSeries {
            manga,
            chapters: vec![],
            failed: vec![],
            from_cache: false,
            representative_source: None,
            release_estimates: Some(estimates),
            source_chapters: vec![],
        };
        let with_est = build_series_json(&merged, &[], None);
        let est = with_est.get("release_estimates").expect("field harus ada");
        assert_eq!(est["sources"][0]["source"], "komiku");
        assert_eq!(est["sources"][0]["last_chapter"]["number"], "12");
        assert_eq!(est["sources"][0]["last_chapter"]["updated_at"], 1_700_000_000_000i64);
        assert_eq!(est["sources"][0]["median_interval_ms"], 604_800_000);
        assert_eq!(est["sources"][0]["samples"], 10);
        assert_eq!(est["sources"][0]["next_chapter_estimate_at"], 1_700_604_800_000i64);
        assert_eq!(est["fastest"], serde_json::Value::Null);
        assert_eq!(est["sources"][0]["precision"], "date_or_relative");
        assert_eq!(est["sources"][0]["mad_ms"], 0);
        assert_eq!(est["consensus"]["estimate_at"], 1_700_604_800_000i64);
        assert_eq!(est["consensus"]["interval_ms"], 604_800_000);
        assert_eq!(est["consensus"]["confidence"], "high");
        assert_eq!(est["consensus"]["anchor_chapter"], "12");
    }

    #[test]
    fn series_detail_release_estimates_consensus_none_omitted() {
        let manga = komik_core::model::Manga::new(
            komik_core::model::SourceId::from("komiku"),
            "6426",
            "One Piece",
        );
        let estimates = komik_core::estimate::ReleaseEstimates {
            sources: vec![komik_core::estimate::SourceReleaseEstimate {
                source: "komiku".into(),
                last_chapter: None,
                median_interval_ms: Some(604_800_000),
                samples: 1,
                next_chapter_estimate_at: None,
                precision: komik_core::estimate::TimestampPrecision::Exact,
                mad_ms: None,
            }],
            fastest: None,
            consensus: None,
        };
        let merged = komik_core::aggregator::MergedSeries {
            manga,
            chapters: vec![],
            failed: vec![],
            from_cache: false,
            representative_source: None,
            release_estimates: Some(estimates),
            source_chapters: vec![],
        };
        let json = build_series_json(&merged, &[], None);
        let est = &json["release_estimates"];
        assert!(est.get("consensus").is_none(), "consensus None harus di-omit");
        assert!(est["sources"][0].get("mad_ms").is_none());
    }

    #[test]
    fn series_detail_synopsis_union_fallback_dan_prioritas_komiku() {
        // Sinopsis dari metadata union (shinigami/mangaku/kiryuu/komikindo)
        // dipakai kalau fetch khusus komiku tidak tersedia — tampilan series
        // seragam di semua sumber; kalau fetch komiku ADA, teksnya menang.
        let mut manga = komik_core::model::Manga::new(
            komik_core::model::SourceId::from("shinigami"),
            "abc",
            "Judul",
        );
        manga.synopsis = Some("sinopsis dari union".into());
        let merged = komik_core::aggregator::MergedSeries {
            manga,
            chapters: vec![],
            failed: vec![],
            from_cache: false,
            representative_source: None,
            release_estimates: None,
            source_chapters: vec![],
        };
        let bare = build_series_json(&merged, &[], None);
        assert_eq!(bare["manga"]["synopsis"], "sinopsis dari union");
        let with = build_series_json(&merged, &[], Some("sinopsis komiku".into()));
        assert_eq!(with["manga"]["synopsis"], "sinopsis komiku");
    }

    #[test]
    fn series_project_source_mengembalikan_chapter_penuh_per_sumber() {
        let ch = |src: &str, num: &str| komik_core::model::Chapter {
            source: komik_core::model::SourceId::from(src),
            native_id: num.into(),
            number: num.into(),
            title: format!("Chapter {num}"),
            updated_at: Some(1_700_000_000_000),
            url: None,
        };
        let mch = |src: &str, handle: &str, num: &str| komik_core::union::MergedChapter {
            number: num.into(),
            title: format!("Chapter {num}"),
            native_id: num.into(),
            updated_at: Some(1_700_000_000_000),
            source: komik_core::model::SourceId::from(src),
            handle: handle.into(),
        };
        let manga = komik_core::model::Manga::new(
            komik_core::model::SourceId::from("komiku"),
            "10",
            "Spare Me Great Lord",
        );
        // Di union: komiku menang ch 1..3, mangaku cuma menang ch 2.5.
        // Tapi di `source_chapters`, mangaku punya PENUH [1, 2, 2.5, 3].
        let merged = komik_core::aggregator::MergedSeries {
            manga,
            chapters: vec![
                mch("komiku", "komiku:10", "3"),
                mch("mangaku", "mangaku:spare", "2.5"),
                mch("komiku", "komiku:10", "2"),
                mch("komiku", "komiku:10", "1"),
            ],
            failed: vec![],
            from_cache: false,
            representative_source: Some(komik_core::model::SourceId::from("komiku")),
            release_estimates: None,
            source_chapters: vec![
                komik_core::aggregator::SourceChapters {
                    source: komik_core::model::SourceId::from("komiku"),
                    handle: "komiku:10".into(),
                    chapters: vec![ch("komiku", "3"), ch("komiku", "2"), ch("komiku", "1")],
                },
                komik_core::aggregator::SourceChapters {
                    source: komik_core::model::SourceId::from("mangaku"),
                    handle: "mangaku:spare".into(),
                    chapters: vec![
                        ch("mangaku", "3"),
                        ch("mangaku", "2.5"),
                        ch("mangaku", "2"),
                        ch("mangaku", "1"),
                    ],
                },
            ],
        };
        let cached = build_series_json(&merged, &[], None);
        // Mode otomatis: kembalikan union 4 chapter, buang _source_chapters,
        // tapi available_sources tetap mencatat jumlah chapter PENUH mangaku = 4.
        let auto_out = series_project_source(&cached, None);
        assert!(auto_out.get("_source_chapters").is_none());
        assert_eq!(auto_out["chapters"].as_array().unwrap().len(), 4);
        // Union: pemenang representative_source = komiku (chapter 3 numerik
        // terbesar, tie-break prioritas). Mode tanpa `?source=` TIDAK berubah.
        assert_eq!(auto_out["representative_source"], "komiku");
        let mangaku_opt = auto_out["available_sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["source"] == "mangaku")
            .expect("mangaku harus ada");
        assert_eq!(mangaku_opt["chapters_count"], 4);

        // Mode override ?source=mangaku: kembalikan SEMUA 4 chapter mangaku
        // (bukan hanya 1 chapter 2.5 yang menang di union!).
        let over_out = series_project_source(&cached, Some("mangaku"));
        assert!(over_out.get("_source_chapters").is_none());
        let over_chs = over_out["chapters"].as_array().unwrap();
        assert_eq!(over_chs.len(), 4);
        assert!(over_chs.iter().all(|c| c["source"] == "mangaku"));
        assert_eq!(over_out["available_sources"].as_array().unwrap().len(), 2);
        // [P1] Proyeksi ?source= HARUS melaporkan sumber yang diproyeksikan
        // sebagai representative_source — bukan pemenang union (komiku).
        // Tanpa ini UI menulis "Terbaru dari komiku" di atas chapter mangaku
        // dan `useSeriesResume` membuka chapter di sumber yang salah.
        assert_eq!(
            over_out["representative_source"], "mangaku",
            "proyeksi ?source=mangaku harus set representative_source=mangaku"
        );
        // failed_sources ikut diteruskan (kontrak sama dengan union); di sini
        // union-nya sukses semua, jadi bentuknya array kosong — yang penting
        // field ADA dan tipenya array, bukan hilang/None.
        assert!(
            over_out.get("failed_sources").is_some_and(Value::is_array),
            "proyeksi wajib membawa failed_sources berupa array"
        );
    }

    /// [P1] `failed_sources` pada proyeksi `?source=` harus MENCERMINKAN
    /// kegagalan union apa adanya (bukan dikosongkan), dan
    /// `representative_source` harus sumber yang diproyeksikan.
    #[test]
    fn series_project_source_meneruskan_failed_sources() {
        let manga = komik_core::model::Manga::new(
            komik_core::model::SourceId::from("komiku"),
            "77",
            "Judul Uji",
        );
        let merged = komik_core::aggregator::MergedSeries {
            manga,
            chapters: vec![komik_core::union::MergedChapter {
                number: "5".into(),
                title: "Chapter 5".into(),
                native_id: "5".into(),
                updated_at: Some(1_700_000_000_000),
                source: komik_core::model::SourceId::from("komiku"),
                handle: "komiku:77".into(),
            }],
            // Dua sumber gagal saat fan-out: kiryuu & shinigami.
            failed: vec![
                (
                    komik_core::model::SourceId::from("kiryuu"),
                    "timeout".to_string(),
                ),
                (
                    komik_core::model::SourceId::from("shinigami"),
                    "timeout".to_string(),
                ),
            ],
            from_cache: false,
            representative_source: Some(komik_core::model::SourceId::from("komiku")),
            release_estimates: None,
            source_chapters: vec![komik_core::aggregator::SourceChapters {
                source: komik_core::model::SourceId::from("komiku"),
                handle: "komiku:77".into(),
                chapters: vec![komik_core::model::Chapter {
                    source: komik_core::model::SourceId::from("komiku"),
                    native_id: "5".into(),
                    number: "5".into(),
                    title: "Chapter 5".into(),
                    updated_at: Some(1_700_000_000_000),
                    url: None,
                }],
            }],
        };
        let cached = build_series_json(&merged, &[], None);
        let mut want: Vec<String> = vec!["kiryuu".into(), "shinigami".into()];
        want.sort();

        // Union (tanpa ?source=): failed_sources jujur berisi dua sumber gagal.
        let union_out = series_project_source(&cached, None);
        let mut got: Vec<String> = union_out["failed_sources"]
            .as_array()
            .expect("union wajib punya failed_sources")
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        got.sort();
        assert_eq!(got, want);

        // Proyeksi ?source=komiku: failed_sources TETAP sama (kegagalan sumber
        // tidak berubah oleh proyeksi) dan representative_source = komiku.
        let proj = series_project_source(&cached, Some("komiku"));
        let mut got_proj: Vec<String> = proj["failed_sources"]
            .as_array()
            .expect("proyeksi wajib meneruskan failed_sources")
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        got_proj.sort();
        assert_eq!(got_proj, want, "failed_sources proyeksi harus sama dengan union");
        assert_eq!(proj["representative_source"], "komiku");

        // Proyeksi ke sumber yang GAGAL: chapters kosong (jujur, bukan 500),
        // tapi failed_sources tetap terlihat sehingga UI bisa menjelaskan.
        let proj_fail = series_project_source(&cached, Some("kiryuu"));
        assert_eq!(proj_fail["chapters"].as_array().unwrap().len(), 0);
        assert_eq!(proj_fail["representative_source"], "kiryuu");
        assert!(proj_fail["failed_sources"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "kiryuu"));
    }
}
