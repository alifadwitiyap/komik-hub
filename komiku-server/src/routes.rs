//! Endpoint HTTP untuk frontend.
//!
//! Frontend TIDAK pernah melihat blob terenkripsi — semua didekripsi di sini,
//! jadi React cukup mengonsumsi JSON bersih (lihat `shape`).

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::{api, crypto, unified};
use komik_core::model::title_key;

/// `unified` = state terpusat untuk semua handler `/api/unified/*` (aggregator,
/// caches, gerbang single-flight, semaphore fan-out, store unduhan) — dipakai
/// via axum `State` extractor, bukan OnceLock statis lagi.
#[derive(Clone)]
pub struct AppState {
    pub unified: Arc<unified::UnifiedState>,
    draining: Arc<AtomicBool>,
}

impl AppState {
    pub fn new() -> Self {
        AppState {
            unified: Arc::new(unified::UnifiedState::new()),
            draining: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn set_draining(&self, draining: bool) {
        self.draining.store(draining, Ordering::Relaxed);
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

/// Hitung request user. Probe healthcheck TIDAK dihitung supaya angka
/// `/api/stats` tidak bias oleh container yang mengecek dirinya sendiri.
async fn count_request(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let is_probe = matches!(
        req.uri().path(),
        "/healthz" | "/readyz" | "/api/health" | "/api/stats"
    );
    let start = std::time::Instant::now();
    let resp = next.run(req).await;
    if !is_probe {
        crate::resilience::stats::REQUESTS.fetch_add(1, Ordering::Relaxed);
        crate::resilience::stats::record_latency(start.elapsed().as_millis() as u64);
    }
    resp
}

/// `/api/stats` — angka runtime, TERPISAH dari `/healthz`.
///
/// Kenapa terpisah: `/healthz` dipanggil healthcheck container tiap ~30 s,
/// jadi kalau counter ikut dihitung di sana angkanya bias oleh probe sendiri.
/// Endpoint ini hanya menghitung request user sungguhan.
async fn stats() -> Res<Value> {
    Ok(Json(crate::resilience::stats::snapshot()))
}

/// Error -> respons JSON yang bisa dibaca frontend (bukan stack trace).
/// Klasifikasi status: 502 = sumber gagal (default), 500 = galat internal
/// server (disk/IO/encoding), 400 = input klien tidak valid, 404 = entitas
/// tidak ada, 401 = belum terautentikasi. Hint "sumber lambat" hanya utk 502
/// (QA batch a1a095e3: BUG-3 — 500/502 untuk galat klien menyesatkan; QA
/// P0-1: galat disk tidak boleh jadi 502 "sumber lambat").
#[derive(Debug)]
enum ErrKind {
    Upstream,
    Internal,
    BadRequest,
    NotFound,
    Unauthorized,
}

pub struct AppError {
    err: anyhow::Error,
    kind: ErrKind,
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:#}", self.err)
    }
}

impl std::fmt::Debug for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppError")
            .field("kind", &self.kind)
            .field("err", &self.err)
            .finish()
    }
}

impl AppError {
    /// Error dari upstream/gagal fetch — 502 (dipakai handler lama & `?`).
    pub fn new(e: impl Into<anyhow::Error>) -> Self {
        AppError {
            err: e.into(),
            kind: ErrKind::Upstream,
        }
    }

    /// Galat di sisi server sendiri (disk penuh/tidak writable, gagal
    /// encode PDF, state store rusak) — 500 tanpa hint "sumber lambat":
    /// upstream tidak bisa disalahkan, jadi jangan menyuruh user coba lagi.
    pub fn internal(msg: impl Into<String>) -> Self {
        AppError {
            err: anyhow::anyhow!(msg.into()),
            kind: ErrKind::Internal,
        }
    }

    /// Input klien tidak valid (validasi tangan) — 400, tanpa hint menyesatkan.
    pub fn bad_request(msg: impl Into<String>) -> Self {
        AppError {
            err: anyhow::anyhow!(msg.into()),
            kind: ErrKind::BadRequest,
        }
    }

    /// Entitas tidak ada — 404, tanpa hint.
    pub fn not_found(msg: impl Into<String>) -> Self {
        AppError {
            err: anyhow::anyhow!(msg.into()),
            kind: ErrKind::NotFound,
        }
    }

    /// Klien belum terautentikasi sebagai akun (header `X-Komik-User` hilang,
    /// invalid, atau akun belum terdaftar) — 401.
    pub fn unauthorized(msg: impl Into<String>) -> Self {
        AppError {
            err: anyhow::anyhow!(msg.into()),
            kind: ErrKind::Unauthorized,
        }
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let msg = format!("{:#}", self.err);
        // ZERO STALE: 4xx/5xx TIDAK BOLEH pernah di-cache (SW, nginx, browser).
        // Helper ini diterapkan ke SEMUA cabang di bawah.
        fn no_store(mut resp: Response) -> Response {
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-store, no-cache, must-revalidate"),
            );
            resp
        }
        match self.kind {
            ErrKind::Upstream => {
                tracing::warn!("gagal melayani request: {msg}");
                no_store((
                    StatusCode::BAD_GATEWAY,
                    Json(
                        json!({ "error": msg, "hint": "sumber sedang lambat/menolak; coba lagi" }),
                    ),
                )
                    .into_response())
            }
            ErrKind::Internal => {
                tracing::error!("galat internal saat melayani request: {msg}");
                no_store((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": msg })),
                )
                    .into_response())
            }
            ErrKind::BadRequest => no_store(
                (StatusCode::BAD_REQUEST, Json(json!({ "error": msg }))).into_response(),
            ),
            ErrKind::NotFound => no_store(
                (StatusCode::NOT_FOUND, Json(json!({ "error": msg }))).into_response(),
            ),
            ErrKind::Unauthorized => no_store(
                (StatusCode::UNAUTHORIZED, Json(json!({ "error": msg }))).into_response(),
            ),
        }
    }
}

impl<E> From<E> for AppError
where
    E: Into<anyhow::Error>,
{
    fn from(e: E) -> Self {
        Self::new(e)
    }
}

pub type Res<T> = Result<Json<T>, AppError>;

// --- pembentukan bentuk data untuk frontend ---

/// Ambil daftar manga dari respons pencarian (`manga`) atau katalog (`data`).
fn manga_list(v: &Value) -> Vec<Value> {
    v.get("manga")
        .or_else(|| v.get("data"))
        .and_then(|d| d.as_array())
        .cloned()
        .unwrap_or_default()
}

/// Upstream kadang mengirim score sebagai angka (8.5/0). UI menerima string,
/// jadi normalisasi di server: angka → string, string → apa adanya, lainnya null.
fn normalized_score(m: &Value) -> Value {
    match m.get("score") {
        Some(Value::Number(n)) => Value::String(n.to_string()),
        Some(Value::String(s)) => Value::String(s.clone()),
        _ => Value::Null,
    }
}

/// Satu entri manga diringkas ke field yang dipakai UI (kartu & daftar).
/// `title_key` (normalisasi server, sama seperti unified) = identitas rak
/// favorit/sejarah — kartu Komiku lama ikut membawa supaya tombol favorit
/// tersedia di SEMUA kartu, bukan cuma kartu unified.
fn slim(m: &Value) -> Value {
    let key = m
        .get("title")
        .and_then(|t| t.as_str())
        .map(title_key)
        .unwrap_or_default();
    json!({
        "id": m.get("id"),
        "title": m.get("title"),
        "title_alt": m.get("title_alt"),
        "score": normalized_score(m),
        "author": m.get("author"),
        "update_date": m.get("update_date"),
        "total_views": m.get("total_views"),
        "thumbnail": m.get("thumbnail"),
        "cover": m.get("cover"),
        "tipe": m.get("tipe").and_then(|t| t.as_array())
            .map(|a| a.iter().filter_map(|x| x.get("name")).cloned().collect::<Vec<_>>()),
        "status": m.get("statusmanga").and_then(|t| t.as_array())
            .map(|a| a.iter().filter_map(|x| x.get("name")).cloned().collect::<Vec<_>>()),
        "other": m.get("other").and_then(|t| t.as_array())
            .map(|a| a.iter().filter_map(|x| x.get("name")).cloned().collect::<Vec<_>>()),
        "title_key": key,
    })
}

fn chapter_list(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}

// --- handler ---

/// Cache payload `/api/homepage` (dipakai bagian "Pilihan Komiku" di Home).
/// Upstream `index.komikid.org` lambat (0,25–1,5 s per hit, tanpa cache di sisi
/// kita) — TTL pendek cukup: katalog bagian berubah lambat.
const HOMEPAGE_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(120);
static HOMEPAGE_CACHE: once_cell::sync::Lazy<
    std::sync::Mutex<Option<(std::time::Instant, CachedJson, usize)>>,
> = once_cell::sync::Lazy::new(|| std::sync::Mutex::new(None));
/// Single-flight untuk refresh: saat TTL habis, hanya satu request yang
/// menembak upstream; sisanya menunggu lalu membaca cache yang baru.
static HOMEPAGE_REFRESH: once_cell::sync::Lazy<tokio::sync::Mutex<()>> =
    once_cell::sync::Lazy::new(|| tokio::sync::Mutex::new(()));
/// Tombstone negatif: waktu kegagalan upstream terakhir. Dalam cooldown
/// singkat (5 s) request short-circuit tanpa menembak upstream lagi,
/// sehingga satu kegagalan tidak memicu stampede N fetch berurutan.
const HOMEPAGE_FAIL_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(5);
static HOMEPAGE_LAST_FAIL: once_cell::sync::Lazy<std::sync::Mutex<Option<std::time::Instant>>> =
    once_cell::sync::Lazy::new(|| std::sync::Mutex::new(None));

/// Baca cache: `stale_ok=false` hanya entri segar (dalam TTL);
/// `stale_ok=true` mengembalikan entri berapa pun umurnya (stale-while-revalidate).
fn homepage_cached(stale_ok: bool) -> Option<(CachedJson, usize)> {
    let guard = HOMEPAGE_CACHE.lock().ok()?;
    let (at, cached, n) = guard.as_ref()?;
    (stale_ok || at.elapsed() < HOMEPAGE_CACHE_TTL).then(|| (cached.clone(), *n))
}

/// Transform raw upstream -> payload homepage (seksi diringkas seragam via
/// `slim`). Murni, tanpa jaringan — bisa diuji offline.
fn homepage_transform(raw: &Value) -> serde_json::Map<String, Value> {
    let mut out = serde_json::Map::new();
    out.insert(
        "success".into(),
        raw.get("success").cloned().unwrap_or(json!(true)),
    );
    if let Some(obj) = raw.as_object() {
        for (key, val) in obj {
            if key == "success" {
                continue;
            }
            let Some(items) = val.get("data").and_then(|d| d.as_array()) else {
                continue;
            };
            out.insert(
                key.clone(),
                json!({
                    "title": val.get("title").cloned().unwrap_or(json!(key)),
                    "more": val.get("more"),
                    "data": items.iter().map(slim).collect::<Vec<_>>(),
                }),
            );
        }
    }
    out
}

/// Fetch + transform + store. PEMANGGIL wajib memegang gate `HOMEPAGE_REFRESH`
/// (single-flight). Dipakai bersama oleh jalur blocking (cache kosong) dan
/// background refresh (stale-while-revalidate).
async fn homepage_fetch_store() -> Result<(CachedJson, usize), AppError> {
    // double-check di dalam gate: yang kalah balapan ikut memakai hasil leader
    if let Some(cached) = homepage_cached(false) {
        return Ok(cached);
    }

    // Tombstone negatif: kalau upstream baru saja gagal (dalam cooldown),
    // short-circuit tanpa re-fetch — hindari stampede N fetch berurutan.
    if let Ok(guard) = HOMEPAGE_LAST_FAIL.lock() {
        if let Some(at) = guard.as_ref() {
            if at.elapsed() < HOMEPAGE_FAIL_COOLDOWN {
                return Err(AppError::new(anyhow::anyhow!(
                    "upstream homepage baru saja gagal (cooldown)"
                )));
            }
        }
    }

    let raw = match api::homepage().await {
        Ok(raw) => raw,
        Err(e) => {
            *HOMEPAGE_LAST_FAIL.lock().unwrap_or_else(|p| p.into_inner()) =
                Some(std::time::Instant::now());
            return Err(AppError::new(e));
        }
    };
    let out = homepage_transform(&raw);
    let n = out.keys().filter(|k| k.as_str() != "success").count();
    let cached = CachedJson::from_value(&Value::Object(out));
    if let Ok(mut guard) = HOMEPAGE_CACHE.lock() {
        *guard = Some((std::time::Instant::now(), cached.clone(), n));
    }
    Ok((cached, n))
}

/// Payload homepage (cache + single-flight + TTL + stale-while-revalidate) —
/// dipisah dari handler supaya warm-up startup memakai jalur yang SAMA.
///
/// SWR: setelah TTL lewat tapi masih ada entri lama, balas SOFORT dengan
/// payload stale dan segarkan di background di balik gate single-flight —
/// request pasca-TTL tidak lagi membayar 0,3–4 s upstream. Hanya hit pertama
/// sepanjang masa (cache kosong) yang boleh blocking.
pub(crate) async fn homepage_payload() -> Result<(CachedJson, usize), AppError> {
    if let Some(cached) = homepage_cached(false) {
        return Ok(cached);
    }
    if let Some(stale) = homepage_cached(true) {
        // try_lock, bukan lock().await: request stale berikutnya tidak menunggu
        // refresh yang sedang jalan — cukup satu refresher, sisanya layan stale.
        tokio::spawn(async {
            let Ok(_gate) = HOMEPAGE_REFRESH.try_lock() else { return };
            // _gate dipinjam dari static ('static) dan tokio guard itu Send,
            // jadi aman dipegang across await di dalam spawn: inilah satu-satunya
            // pemegang gate selama background fetch — jalur blocking yang datang
            // belakangan ikut melihat cache segar via double-check.
            if let Err(e) = homepage_fetch_store().await {
                tracing::debug!("homepage SWR refresh gagal (saji stale): {e:?}");
            }
        });
        return Ok(stale);
    }
    let _gate = HOMEPAGE_REFRESH.lock().await;
    homepage_fetch_store().await
}

/// Ambil nilai header `If-None-Match` sebagai &str (kalau ada & valid).
pub(crate) fn if_none_match(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok())
}

/// Payload JSON yang sudah diserialisasi & di-hash ETag sekali untuk zero-copy
/// response pada cache hit dan 304 Not Modified tanpa re-serialisasi.
#[derive(Clone)]
pub(crate) struct CachedJson {
    pub bytes: axum::body::Bytes,
    pub etag: Arc<str>,
}

impl CachedJson {
    pub fn from_bytes(bytes: Vec<u8>) -> Self {
        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};

        let mut h = DefaultHasher::new();
        bytes.hash(&mut h);
        let etag: Arc<str> = Arc::from(format!("W/\"{:016x}\"", h.finish()));
        Self {
            bytes: axum::body::Bytes::from(bytes),
            etag,
        }
    }

    pub fn from_value<T: serde::Serialize>(value: &T) -> Self {
        let bytes = serde_json::to_vec(value).unwrap_or_else(|_| b"null".to_vec());
        Self::from_bytes(bytes)
    }

    pub fn into_response(self, cache_control: &str, if_none_match: Option<&str>) -> Response {
        let server_opaque = self
            .etag
            .strip_prefix("W/")
            .unwrap_or(&self.etag)
            .trim_matches('"');

        let not_modified = if_none_match
            .map(|inm| {
                inm.split(',').map(str::trim).any(|s| {
                    if s == "*" {
                        return true;
                    }
                    if s.is_empty() {
                        return false;
                    }
                    // RFC 7232: If-None-Match pakai WEAK comparison — strip
                    // prefix "W/" dan kutip dari KEDUA sisi. Aman untuk string pendek.
                    let s_opaque = s.strip_prefix("W/").unwrap_or(s).trim_matches('"');
                    s_opaque == server_opaque
                })
            })
            .unwrap_or(false);

        let builder = Response::builder()
            .header(header::ETAG, self.etag.as_ref())
            .header(header::CACHE_CONTROL, cache_control);
        if not_modified {
            return builder
                .status(StatusCode::NOT_MODIFIED)
                .body(Body::empty())
                .expect("304 response build");
        }
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(self.bytes.clone()))
            .expect("json response build")
    }
}

/// Respons JSON dengan ETag lemah (W/"<hash-hex>" dari byte serde_json,
/// DefaultHasher — bukan crypto) + Cache-Control. Kalau `If-None-Match`
/// memuat ETag yang sama (atau `*`) -> 304 tanpa body, header tetap ada.
/// Dipakai untuk payload yang sudah di-cache supaya client bisa revalidasi.
#[allow(dead_code)]
pub(crate) fn json_with_etag<T: serde::Serialize>(
    value: &T,
    cache_control: &str,
    if_none_match: Option<&str>,
) -> Response {
    CachedJson::from_value(value).into_response(cache_control, if_none_match)
}

async fn homepage(headers: HeaderMap) -> Response {
    match homepage_payload().await {
        Ok((cached, _)) => cached.into_response("public, max-age=30", if_none_match(&headers)),
        Err(e) => e.into_response(),
    }
}

pub(crate) type KeyGateMap<K> =
    std::sync::Mutex<std::collections::HashMap<K, Arc<tokio::sync::Mutex<()>>>>;

pub(crate) fn acquire_key_gate<K: Eq + std::hash::Hash + Clone>(
    gates: &KeyGateMap<K>,
    key: &K,
) -> Arc<tokio::sync::Mutex<()>> {
    let mut guard = gates.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(key.clone())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

pub(crate) fn release_key_gate<K: Eq + std::hash::Hash>(
    gates: &KeyGateMap<K>,
    key: &K,
    gate: Arc<tokio::sync::Mutex<()>>,
) {
    let mut guard = gates.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = guard.get(key) {
        if Arc::ptr_eq(existing, &gate) && Arc::strong_count(existing) <= 2 {
            guard.remove(key);
        }
    }
}

/// Cache pencarian `/api/search` (legacy). Sebelumnya endpoint ini menembak
/// upstream `index.komikid.org` untuk SETIAP request (baseline warm≈cold
/// 1515ms). API `api::search` hanya satu sumber — cache TTL pendek + single-flight
/// cukup: query yang sama berulang (klik chip, back/forward, retry) jadi ~ms.
const SEARCH_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(120);
/// Cap entri — cermin `SEARCH_CACHE_MAX` di unified.rs (128) supaya cache
/// pencarian legacy tidak tumbuh tanpa batas (HashMap murni, tak ada eviction).
const SEARCH_CACHE_MAX: usize = 128;
static SEARCH_CACHE: once_cell::sync::Lazy<
    std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, CachedJson)>>,
> = once_cell::sync::Lazy::new(Default::default);
/// Single-flight per key: saat TTL habis hanya satu request per key yang menembak upstream.
static SEARCH_GATES: once_cell::sync::Lazy<KeyGateMap<String>> =
    once_cell::sync::Lazy::new(Default::default);

async fn search(Query(q): Query<SearchQuery>, headers: HeaderMap) -> Result<Response, AppError> {
    let page = q.page.unwrap_or(1);
    let key = format!("{}:{}", q.q.trim().to_lowercase(), page);
    let inm = if_none_match(&headers);
    if let Ok(guard) = SEARCH_CACHE.lock() {
        if let Some((at, cached)) = guard.get(&key) {
            if at.elapsed() < SEARCH_CACHE_TTL {
                return Ok(cached.clone().into_response("public, max-age=15", inm));
            }
        }
    }
    let gate = acquire_key_gate(&SEARCH_GATES, &key);
    let res = {
        let _guard = gate.lock().await;
        let hit = SEARCH_CACHE.lock().ok().and_then(|guard| {
            guard
                .get(&key)
                .filter(|(at, _)| at.elapsed() < SEARCH_CACHE_TTL)
                .map(|(_, c)| c.clone())
        });
        if let Some(cached) = hit {
            Ok(cached.into_response("public, max-age=15", inm))
        } else {
            match api::search(&q.q, page).await {
                Ok(raw) => {
                    let items = manga_list(&raw);
                    let out = json!({
                        "page": page,
                        "count": items.len(),
                        "manga": items.iter().map(slim).collect::<Vec<_>>(),
                    });
                    let cached = CachedJson::from_value(&out);
                    if let Ok(mut guard) = SEARCH_CACHE.lock() {
                        // Cap kasar, cermin search_cache_put di unified.rs: buang satu entri
                        // paling tua kalau penuh dan key belum ada.
                        if guard.len() >= SEARCH_CACHE_MAX && !guard.contains_key(&key) {
                            if let Some(old) = guard
                                .iter()
                                .min_by_key(|(_, (at, _))| *at)
                                .map(|(k, _)| k.clone())
                            {
                                guard.remove(&old);
                            }
                        }
                        guard.insert(key.clone(), (std::time::Instant::now(), cached.clone()));
                    }
                    Ok(cached.into_response("public, max-age=15", inm))
                }
                Err(e) => Err(AppError::new(e)),
            }
        }
    };
    release_key_gate(&SEARCH_GATES, &key, gate);
    res
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
    page: Option<u32>,
}

/// Cache payload `/api/series/:id` (legacy) — final JSON SETELAH normalisasi
/// `title_key` + dekripsi chapter. `content.komikid.org` ~1 s per hit walau id
/// yang sama (baseline repeat median 1036 ms), jadi repeat id jadi ~ms; id baru
/// tetap membayar upstream (cold tidak bisa di-cache). Cermin pola `SEARCH_CACHE`.
const SERIES_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(120);
const SERIES_CACHE_MAX: usize = 128;
static SERIES_CACHE: once_cell::sync::Lazy<
    std::sync::Mutex<std::collections::HashMap<i64, (std::time::Instant, CachedJson)>>,
> = once_cell::sync::Lazy::new(Default::default);
/// Single-flight per id: saat TTL habis hanya satu request per id yang menembak upstream.
static SERIES_GATES: once_cell::sync::Lazy<KeyGateMap<i64>> =
    once_cell::sync::Lazy::new(Default::default);

fn series_cached(id: i64) -> Option<CachedJson> {
    let guard = SERIES_CACHE.lock().ok()?;
    let (at, cached) = guard.get(&id)?;
    (at.elapsed() < SERIES_CACHE_TTL).then(|| cached.clone())
}

/// Bentuk payload final series dari respons upstream mentah. Dipisah dari
/// handler supaya cache menyimpan hasil setelah normalisasi + dekripsi (repeat
/// hit tidak membayar crypto lagi) dan bisa diuji tanpa jaringan.
fn series_payload(raw: &Value, id: i64) -> Result<Value, AppError> {
    let mut s = raw.get("series").cloned().unwrap_or(Value::Null);
    if s.is_null() {
        return Err(AppError::not_found(format!("manga {id} tidak ditemukan")));
    }
    // identitas rak: title_key dinormalisasi server (sama seperti unified)
    // supaya halaman series Komiku lama punya tombol favorit.
    if let Some(obj) = s.as_object_mut() {
        let key = obj
            .get("title")
            .and_then(|t| t.as_str())
            .map(title_key)
            .unwrap_or_default();
        obj.insert("title_key".into(), json!(key));
    }
    // daftar chapter datang sebagai blob base64 -> didekripsi di sini
    let chapters = crypto::maybe_json(raw.get("chapter").cloned().unwrap_or(Value::Null));
    let related = crypto::maybe_json(raw.get("related").cloned().unwrap_or(Value::Null));
    Ok(json!({
        "series": s,
        "chapters": chapter_list(&chapters),
        "related": chapter_list(&related),
    }))
}

async fn series(Path(id): Path<i64>, headers: HeaderMap) -> Result<Response, AppError> {
    let inm = if_none_match(&headers);
    if let Some(cached) = series_cached(id) {
        return Ok(cached.into_response("public, max-age=15", inm));
    }
    let gate = acquire_key_gate(&SERIES_GATES, &id);
    let res = {
        let _guard = gate.lock().await;
        if let Some(cached) = series_cached(id) {
            Ok(cached.into_response("public, max-age=15", inm))
        } else {
            match api::series(id).await {
                Ok(raw) => {
                    let out = series_payload(&raw, id)?;
                    let cached = CachedJson::from_value(&out);
                    if let Ok(mut guard) = SERIES_CACHE.lock() {
                        // Cap kasar, cermin search_cache: buang entri paling tua bila penuh dan
                        // key belum ada, supaya cache tidak tumbuh tanpa batas.
                        if guard.len() >= SERIES_CACHE_MAX && !guard.contains_key(&id) {
                            if let Some(old) = guard
                                .iter()
                                .min_by_key(|(_, (at, _))| *at)
                                .map(|(k, _)| *k)
                            {
                                guard.remove(&old);
                            }
                        }
                        guard.insert(id, (std::time::Instant::now(), cached.clone()));
                    }
                    Ok(cached.into_response("public, max-age=15", inm))
                }
                Err(e) => Err(AppError::new(e)),
            }
        }
    };
    release_key_gate(&SERIES_GATES, &id, gate);
    res
}

async fn chapter(Path(id): Path<i64>) -> Res<Value> {
    let raw = api::chapter(id).await?;
    let ch = raw.get("chapter").cloned().unwrap_or(Value::Null);
    if ch.is_null() {
        return Err(AppError::not_found(format!("chapter {id} tidak ditemukan")));
    }
    let images = crypto::maybe_json(ch.get("image").cloned().unwrap_or(Value::Null));
    let series = raw.get("series").cloned().unwrap_or(Value::Null);
    // identitas rak untuk flow Komiku lama (kontrak sama seperti unified):
    // title_key = normalisasi judul series, series_handle = id series lama
    // (routing /manga/<id>), series_cover = sampul mentah (di-proxy saat render).
    let series_key = series
        .get("title")
        .and_then(|t| t.as_str())
        .map(title_key)
        .unwrap_or_default();
    let series_handle = series
        .get("id")
        .and_then(|i| i.as_i64())
        .map(|i| i.to_string());
    let series_cover = series
        .get("cover")
        .or_else(|| series.get("thumbnail"))
        .cloned();
    Ok(Json(json!({
        "chapter": {
            "id": ch.get("id"),
            "name": ch.get("name"),
            "number": ch.get("number"),
            "date": ch.get("date"),
            "views": ch.get("views"),
            "previous": ch.get("previous"),
            "next": ch.get("next"),
        },
        "images": chapter_list(&images),
        "series": series,
        "source": "komiku",
        "title_key": if series_key.is_empty() { Value::Null } else { json!(series_key) },
        "series_handle": series_handle,
        "series_cover": series_cover,
    })))
}

pub(crate) fn direct_cdn_enabled() -> bool {
    !matches!(
        std::env::var("KOMIKU_DIRECT_CDN").ok().as_deref().map(str::trim),
        Some("0" | "false" | "FALSE" | "no" | "off")
    )
}

async fn health() -> Res<Value> {
    Ok(Json(json!({
        "ok": true,
        "service": "komiku-server",
        "direct_cdn_enabled": direct_cdn_enabled(),
    })))
}

fn probe_response(code: StatusCode, status: &str) -> Response {
    (
        code,
        [
            (header::CACHE_CONTROL, "no-store, no-cache, must-revalidate"),
            (header::PRAGMA, "no-cache"),
        ],
        Json(json!({"ok": code.is_success(), "status": status, "service": "komiku-server"})),
    )
        .into_response()
}

async fn healthz() -> Response {
    probe_response(StatusCode::OK, "live")
}

async fn readyz(State(state): State<Arc<AppState>>) -> Response {
    if state.draining.load(Ordering::Relaxed) {
        probe_response(StatusCode::SERVICE_UNAVAILABLE, "draining")
    } else {
        probe_response(StatusCode::OK, "ready")
    }
}

// --- Stage-1 deprekasi route legacy Komiku-only ---

/// Status legacy (Gelombang 4, tahap-1): `/api/search`, `/api/series/:id`,
/// dan `/api/chapter/:id` sudah sepenuhnya digantikan `/api/unified/*`, tapi
/// masih berfungsi selama pemanggil web belum semuanya bermigrasi. Tahap-1 =
/// setiap respons (200 maupun error) dibubuhi tiga header deprekasi; tahap-2
/// (nanti) = route + handler + fungsi `api.rs`/`crypto.rs` terkait dihapus.
///
/// `/api/homepage` sengaja TIDAK dideprekasi: masih dipakai aktif oleh
/// Beranda ("Pilihan Komiku"). Layer ditempel PER-ROUTE (bukan global) supaya
/// `/api/homepage`, `/api/health`, `/api/stats`, `/api/debug/net`, `/img`,
/// dan `/api/unified/*` dijamin bebas header ini.
///
/// - `Deprecation: true` — sinyal standar (draft RFC 8594).
/// - `Link: <...>; rel="successor-version"` — arah migrasi per route.
///   `{handle}`/`{number}` meniru bentuk route unified (lihat `unified.rs`:
///   handle = `sumber:id`, mis. `komiku:1548`; number = nomor chapter).
///   Untuk chapter legacy yang hanya punya id chapter, pasangan
///   handle/number tidak bisa diterjemahkan tanpa upstream, jadi template
///   dikirim apa adanya.
/// - `X-Komik-Deprecated: gunakan /api/unified/*` — arahan migrasi project.
const X_KOMIK_DEPRECATED: &str = "gunakan /api/unified/*";

/// Nama header non-standar: `Deprecation` belum punya konstanta di crate
/// `http`, dan `X-Komik-Deprecated` adalah header project — `from_static`
/// wajib lowercase (HTTP/2 memaksa lowercase).
static DEPRECATION_NAME: once_cell::sync::Lazy<header::HeaderName> =
    once_cell::sync::Lazy::new(|| header::HeaderName::from_static("deprecation"));
static X_KOMIK_DEPRECATED_NAME: once_cell::sync::Lazy<header::HeaderName> =
    once_cell::sync::Lazy::new(|| header::HeaderName::from_static("x-komik-deprecated"));

/// Route legacy penerima header deprekasi — dipilih lewat state middleware
/// supaya satu fungsi middleware melayani ketiganya.
#[derive(Clone, Copy)]
enum LegacyRoute {
    Search,
    Series,
    Chapter,
}

impl LegacyRoute {
    /// Nilai header `Link` successor-version untuk route ini.
    fn successor_link(self) -> &'static str {
        match self {
            Self::Search => "</api/unified/search>; rel=\"successor-version\"",
            Self::Series => "</api/unified/series/{handle}>; rel=\"successor-version\"",
            Self::Chapter => {
                "</api/unified/chapter/{handle}/{number}>; rel=\"successor-version\""
            }
        }
    }
}

/// Tempel ketiga header deprekasi ke respons apa pun dari route legacy —
/// 200, 4xx, 5xx, termasuk penolakan extractor (400) — tanpa menyentuh
/// payload.
async fn deprecate_legacy(
    State(route): State<LegacyRoute>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert(&*DEPRECATION_NAME, header::HeaderValue::from_static("true"));
    headers.insert(
        header::LINK,
        header::HeaderValue::from_static(route.successor_link()),
    );
    headers.insert(
        &*X_KOMIK_DEPRECATED_NAME,
        header::HeaderValue::from_static(X_KOMIK_DEPRECATED),
    );
    res
}

pub fn router(state: Arc<AppState>) -> Router {
    let api_router = Router::new()
        .route("/api/health", get(health))
        .route("/api/stats", get(stats))
        // Diagnostik jaringan per host (allowlist-guarded). Dipakai untuk
        // memisahkan DNS vs egress vs upstream saat satu sumber "mati".
        .route("/api/debug/net", get(crate::debugnet::net_probe))
        .route("/api/homepage", get(homepage))
        // Stage-1 deprekasi: 3 route legacy Komiku-only tetap berfungsi tapi
        // setiap respons dibubuhi header deprekasi (lihat `deprecate_legacy`).
        .route(
            "/api/search",
            get(search).layer(axum::middleware::from_fn_with_state(
                LegacyRoute::Search,
                deprecate_legacy,
            )),
        )
        .route(
            "/api/series/:id",
            get(series).layer(axum::middleware::from_fn_with_state(
                LegacyRoute::Series,
                deprecate_legacy,
            )),
        )
        .route(
            "/api/chapter/:id",
            get(chapter).layer(axum::middleware::from_fn_with_state(
                LegacyRoute::Chapter,
                deprecate_legacy,
            )),
        )
        // route BARU: wrapper komik-core (multi-sumber). Route lama di atas
        // tidak diubah; handler unified stateless (aggregator statis).
        .merge(unified::unified_routes())
        .layer(
            tower_http::cors::CorsLayer::permissive(), // dev: Vite di port lain
        );

    // Proxy gambar ber-resize (same-origin supaya bisa di-cache service
    // worker & Cloudflare Edge): `?u=<url CDN>&w=<lebar>`. Dipasang di luar
    // `CorsLayer` agar tidak ada header `Vary: Origin` yang mematikan edge cache.
    let img_router = Router::new()
        .route("/img", get(crate::img::img_handler))
        .route("/img/p.webp", get(crate::img::img_handler));

    api_router
        .merge(img_router)
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .with_state(state)
        .layer(axum::middleware::from_fn(count_request))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use tower::ServiceExt;

    // Router tests share the process-wide request counter.
    static REQUEST_COUNT_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    async fn body_json(res: Response) -> Value {
        let bytes = to_bytes(res.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn normalized_score_menjadi_string_dan_menjaga_null() {
        for (raw, expected) in [
            (json!(8.5), Some("8.5")),
            (json!(0), Some("0")),
            (json!("7.8"), Some("7.8")),
            (Value::Null, None),
        ] {
            let m = json!({ "title": "Contoh", "score": raw });
            assert_eq!(
                slim(&m)["score"],
                expected.map_or(Value::Null, |s| Value::String(s.to_owned()))
            );
        }
        let missing = json!({ "title": "Tanpa skor" });
        assert_eq!(slim(&missing)["score"], Value::Null);
    }

    /// Galat disk/IO (P0-1) HARUS 500 tanpa hint "sumber lambat" — upstream
    /// tidak bisa disalahkan, jadi user tidak boleh disuruh "coba lagi".
    #[tokio::test]
    async fn internal_jadi_500_tanpa_hint() {
        let res = AppError::internal("disk penuh saat menulis PDF").into_response();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let v = body_json(res).await;
        assert_eq!(v["error"], "disk penuh saat menulis PDF");
        assert!(
            v.get("hint").is_none(),
            "500 tidak boleh membawa hint upstream"
        );
    }

    /// Default `AppError::new` tetap 502 + hint (kontrak lama tidak berubah).
    #[tokio::test]
    async fn upstream_tetap_502_dengan_hint() {
        let res = AppError::new(anyhow::anyhow!("timeout ke sumber")).into_response();
        assert_eq!(res.status(), StatusCode::BAD_GATEWAY);
        let v = body_json(res).await;
        assert!(v["hint"].as_str().is_some_and(|h| h.contains("lambat")));
    }

    /// Jalur `?` (From<E>) tetap upstream — hanya pemanggil yang memilih
    /// `AppError::internal` untuk galat server sendiri.
    #[tokio::test]
    async fn from_error_anyhow_tetap_upstream() {
        fn f() -> Result<(), AppError> {
            Err(anyhow::anyhow!("gagal fetch").into())
        }
        assert_eq!(
            f().unwrap_err().into_response().status(),
            StatusCode::BAD_GATEWAY
        );
    }

    fn etag_of(res: &Response) -> String {
        res.headers()
            .get(header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string()
    }

    /// ETag stabil untuk payload identik, berbeda untuk payload berbeda;
    /// If-None-Match yang cocok -> 304 tanpa body.
    #[tokio::test]
    async fn etag_stabil_dan_berubah_bersama_payload() {
        let a = json!({"success": true, "latest": {"data": [1, 2, 3]}});
        let b = json!({"success": true, "latest": {"data": [1, 2, 4]}});

        let r1 = json_with_etag(&a, "public, max-age=30", None);
        let r2 = json_with_etag(&a.clone(), "public, max-age=30", None);
        let r3 = json_with_etag(&b, "public, max-age=30", None);
        assert_eq!(r1.status(), StatusCode::OK);
        let e1 = etag_of(&r1);
        let e2 = etag_of(&r2);
        let e3 = etag_of(&r3);
        assert_eq!(e1, e2, "payload identik harus ETag identik");
        assert_ne!(e1, e3, "payload berbeda harus ETag berbeda");
        assert_eq!(
            r1.headers().get(header::CACHE_CONTROL).unwrap(),
            "public, max-age=30"
        );

        // If-None-Match cocok -> 304, body kosong, ETag + Cache-Control tetap ada
        let r4 = json_with_etag(&a, "public, max-age=30", Some(&e1));
        assert_eq!(r4.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(etag_of(&r4), e1);
        assert_eq!(
            r4.headers().get(header::CACHE_CONTROL).unwrap(),
            "public, max-age=30"
        );
        let bytes = to_bytes(r4.into_body(), usize::MAX).await.unwrap();
        assert!(bytes.is_empty());

        // If-None-Match tidak cocok -> 200 dengan body
        let r5 = json_with_etag(&a, "public, max-age=30", Some("W/\"deadbeef\""));
        assert_eq!(r5.status(), StatusCode::OK);

        // Header pendek / malformed tidak boleh panic
        let r6 = CachedJson::from_value(&a).into_response("public, max-age=30", Some("x"));
        assert_eq!(r6.status(), StatusCode::OK);
        let r7 = CachedJson::from_value(&a).into_response("public, max-age=30", Some(""));
        assert_eq!(r7.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn key_gate_cleanup_setelah_release() {
        let gates: KeyGateMap<String> = std::sync::Mutex::new(std::collections::HashMap::new());
        let g1 = acquire_key_gate(&gates, &"k1".to_string());
        let g2 = acquire_key_gate(&gates, &"k2".to_string());
        assert!(!Arc::ptr_eq(&g1, &g2));
        release_key_gate(&gates, &"k1".to_string(), g1);
        release_key_gate(&gates, &"k2".to_string(), g2);
        assert!(gates.lock().unwrap().is_empty(), "idle gates harus dibersihkan");
    }

    #[tokio::test]
    async fn bad_request_400_tanpa_hint() {
        let res = AppError::bad_request("q wajib").into_response();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        let v = body_json(res).await;
        assert!(v.get("hint").is_none());
    }

    /// Transformasi homepage murni (bagian yang di-cache SWR): payload inti
    /// selalu ada, tiap seksi menyimpan title/more/data yang sudah di-slim.
    #[test]
    fn homepage_transform_tanpa_jaringan() {
        let raw = json!({
            "success": true,
            "latest": {
                "title": "Terbaru",
                "more": "/latest",
                "data": [{ "id": 7, "title": "A", "cover": "x", "extra": 1 }],
            },
            "broken": { "title": "Tanpa data" },
        });
        let out = homepage_transform(&raw);
        assert_eq!(out["success"], true);
        assert_eq!(out["latest"]["title"], "Terbaru");
        assert_eq!(out["latest"]["more"], "/latest");
        let first = &out["latest"]["data"][0];
        assert_eq!(first["id"], 7);
        assert_eq!(first["title"], "A");
        assert_eq!(first["title_key"], "a");
        assert!(first.get("extra").is_none(), "slim harus buang field asing");
        assert!(!out.contains_key("broken"), "seksi tanpa data dilewati");

        let empty = homepage_transform(&json!({}));
        assert_eq!(empty["success"], true, "success default saat raw kosong");
        assert_eq!(empty.len(), 1);
    }

    /// Payload series dibentuk penuh (title_key + chapter list) tanpa jaringan;
    /// ini yang disimpan cache, jadi repeat hit tidak mengulang dekripsi.
    #[test]
    fn series_payload_final_tanpa_jaringan() {
        let raw = json!({
            "series": { "id": 1548, "title": "One Piece" },
            "chapter": [{ "number": "1" }],
            "related": []
        });
        let out = series_payload(&raw, 1548).unwrap();
        assert_eq!(out["series"]["title_key"], "one piece");
        assert_eq!(out["chapters"].as_array().unwrap().len(), 1);
        assert_eq!(out["related"].as_array().unwrap().len(), 0);

        let missing = series_payload(&json!({}), 42)
            .unwrap_err()
            .into_response();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }

    /// Satu GET melalui router utuh — test header deprekasi pakai oneshot
    /// lokal, tanpa jaringan luar.
    async fn get_from_router(app: Router, uri: &str) -> Response {
        let req = axum::http::Request::builder()
            .uri(uri)
            .body(Body::empty())
            .unwrap();
        app.oneshot(req).await.unwrap()
    }

    #[tokio::test]
    async fn watchdog_probes_report_readiness_without_counting_request_traffic() {
        let _guard = REQUEST_COUNT_TEST_LOCK.lock().await;
        let state = Arc::new(AppState::new());
        let app = router(state.clone()).fallback(|| async { axum::response::Html("SPA index") });
        let before = body_json(get_from_router(app.clone(), "/api/stats").await).await;
        assert!(before["requests"].is_u64());

        for draining in [false, true] {
            state.set_draining(draining);
            let (ready_code, ready_status) = if draining {
                (StatusCode::SERVICE_UNAVAILABLE, "draining")
            } else {
                (StatusCode::OK, "ready")
            };
            for (path, code, status) in [
                ("/healthz", StatusCode::OK, "live"),
                ("/readyz", ready_code, ready_status),
            ] {
                let res = get_from_router(app.clone(), path).await;
                assert_eq!(res.status(), code);
                assert_eq!(res.headers()[header::CONTENT_TYPE], "application/json");
                assert_eq!(
                    res.headers()[header::CACHE_CONTROL],
                    "no-store, no-cache, must-revalidate"
                );
                assert_eq!(res.headers()[header::PRAGMA], "no-cache");
                assert_eq!(body_json(res).await, json!({
                    "ok": code.is_success(), "status": status, "service": "komiku-server"
                }));
            }
        }

        let legacy = get_from_router(app.clone(), "/api/health").await;
        assert_eq!(legacy.status(), StatusCode::OK);
        assert_eq!(body_json(legacy).await, json!({
            "ok": true, "service": "komiku-server", "direct_cdn_enabled": direct_cdn_enabled()
        }));
        let after = body_json(get_from_router(app.clone(), "/api/stats").await).await;
        assert_eq!(after["requests"], before["requests"]);

        let request = get_from_router(app.clone(), "/api/unified/series/bukanformat").await;
        assert_eq!(request.status(), StatusCode::BAD_REQUEST);
        let after_user_request = body_json(get_from_router(app, "/api/stats").await).await;
        assert_eq!(
            after_user_request["requests"],
            before["requests"].as_u64().unwrap() + 1
        );
    }

    /// Stage-1 deprekasi: ketiga header WAJIB muncul di SEMUA respons route
    /// legacy, 200 maupun error. Diuji lewat jalur error yang tidak menyentuh
    /// upstream: `?q=` hilang dan id bukan angka ditolak extractor SEBELUM
    /// handler jalan, jadi test tetap tanpa jaringan luar.
    #[tokio::test]
    async fn route_legacy_selalu_ditandai_deprekasi() {
        let _guard = REQUEST_COUNT_TEST_LOCK.lock().await;
        let app = router(Arc::new(AppState::new()));
        let kasus = [
            (
                "/api/search",
                "</api/unified/search>; rel=\"successor-version\"",
            ),
            (
                "/api/series/bukan-angka",
                "</api/unified/series/{handle}>; rel=\"successor-version\"",
            ),
            (
                "/api/chapter/bukan-angka",
                "</api/unified/chapter/{handle}/{number}>; rel=\"successor-version\"",
            ),
        ];
        for (uri, link) in kasus {
            let res = get_from_router(app.clone(), uri).await;
            assert_eq!(
                res.status(),
                StatusCode::BAD_REQUEST,
                "{uri} harus ditolak extractor (tanpa menyentuh upstream)"
            );
            let h = res.headers();
            assert_eq!(
                h.get("deprecation").and_then(|v| v.to_str().ok()),
                Some("true"),
                "{uri}"
            );
            assert_eq!(
                h.get(header::LINK).and_then(|v| v.to_str().ok()),
                Some(link),
                "{uri}"
            );
            assert_eq!(
                h.get("x-komik-deprecated").and_then(|v| v.to_str().ok()),
                Some(X_KOMIK_DEPRECATED),
                "{uri}"
            );
        }
    }

    /// Route non-legacy TIDAK boleh membawa header deprekasi — layer ditempel
    /// per-route, bukan global (kesalahan paling mahal bila bocor: Beranda
    /// "Pilihan Komiku" ikut tertanda deprecated). `/api/unified/series`
    /// diuji lewat penolakan handle invalid: `validate_handle` jalan sebelum
    /// upstream, jadi tetap tanpa jaringan.
    #[tokio::test]
    async fn route_non_legacy_bebas_header_deprekasi() {
        let _guard = REQUEST_COUNT_TEST_LOCK.lock().await;
        let app = router(Arc::new(AppState::new()));
        for uri in [
            "/api/health",
            "/api/stats",
            "/api/unified/series/bukanformat",
        ] {
            let res = get_from_router(app.clone(), uri).await;
            let h = res.headers();
            assert!(
                h.get("deprecation").is_none(),
                "{uri} tidak boleh membawa Deprecation"
            );
            assert!(
                h.get(header::LINK).is_none(),
                "{uri} tidak boleh membawa Link successor-version"
            );
            assert!(
                h.get("x-komik-deprecated").is_none(),
                "{uri} tidak boleh membawa X-Komik-Deprecated"
            );
        }
    }

    #[tokio::test]
    async fn cors_hanya_di_api_dan_img_bebas_vary() {
        let _guard = REQUEST_COUNT_TEST_LOCK.lock().await;
        let app = router(Arc::new(AppState::new()));

        // 1. /api/health harus punya CORS headers saat dikirim Origin.
        let req = axum::http::Request::builder()
            .uri("/api/health")
            .header(header::ORIGIN, "http://localhost:5173")
            .body(axum::body::Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );

        // 2. /img dan /img/p.webp (200 OK dari raw cache) harus bebas Vary & bebas CORS.
        let img_url = "https://img.komiku.org/vary-check.webp";
        let rgb = image::RgbImage::from_pixel(16, 16, image::Rgb([90, 120, 150]));
        let src = webp::Encoder::from_rgb(rgb.as_raw(), 16, 16).encode(75.0).to_vec();
        crate::img::write_raw_for_test(img_url, &src);

        for path in ["/img", "/img/p.webp"] {
            let uri = format!("{path}?u={img_url}&w=640");
            let req = axum::http::Request::builder()
                .uri(&uri)
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::ACCEPT, "image/avif,image/webp,*/*")
                .body(axum::body::Body::empty())
                .unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK, "{uri}");
            assert!(
                res.headers().get(header::VARY).is_none(),
                "{uri} tidak boleh mengirim header Vary"
            );
            assert!(
                res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none(),
                "{uri} tidak boleh membawa CORS header"
            );
        }

        // 3. /img/p.webp tetap memvalidasi host_allowed(&u).
        let req_evil = axum::http::Request::builder()
            .uri("/img/p.webp?u=https://evil.contoh.invalid/x.webp&w=640")
            .body(axum::body::Body::empty())
            .unwrap();
        let res_evil = app.oneshot(req_evil).await.unwrap();
        assert_eq!(res_evil.status(), StatusCode::FORBIDDEN);
    }
}
