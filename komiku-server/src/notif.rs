//! notif.rs — notifier "favorit diupdate" lintas sumber (server-side), PER-AKUN.
//!
//! Menyimpan daftar favorit (kunci = `title_key` ternormalisasi lintas sumber),
//! baseline chapter per sumber, dan log notifikasi — SEMUANYA per-akun
//! (`data/users/<username>.json`). Pemeriksaan bersifat ON-DEMAND: TIDAK ada
//! loop interval latar (supaya server boleh tidur), satu siklus dijalankan
//! hanya saat `GET /api/notif/list` melihat `last_check_at` lebih tua dari TTL.
//! Siklus itu memeriksa setiap akun terhadap sumber aktif
//! (komiku/mangaku/shinigami/kiryuu) lewat `komik_core::aggregator`; chapter
//! baru (lebih tinggi dari baseline) menimbulkan SATU notifikasi per title_key
//! per akun.
//!
//! ## Kenapa per-akun
//! Dulu SATU slot global: `PUT /api/notif/favorites` replace-all membuat device
//! yang push terakhir menghapus favorit device lain, dan baseline global bikin
//! orang yang gabung belakangan kebanjiran notif chapter lama. Kini tiap akun
//! (header `X-Komik-User`) punya state sendiri; satu akun menulis tidak
//! menyentuh akun lain.
//!
//! ## Yang tetap DIBAGI
//! Cache fetch sumber (`cache`, key = `title_key`, TTL 30 menit) tetap GLOBAL:
//! 10 akun yang nge-favorit judul yang sama tetap memicu SATU fetch upstream.
//!
//! State satu akun: `<users_dir>/users/<username>.json` (penulisan atomik
//! temp+rename). Retensi: notifikasi lebih tua dari 7 hari dibuang tiap save.
//!
//! Handler mengambil state dari router (`State<NotifApiState>`): store global
//! OnceLock + `Arc<Aggregator>` BERSAMA yang dilempar dari `UnifiedState`
//! (`notif_routes(agg)`), sehingga scan notifikasi dan request user memakai
//! satu set circuit breaker `ResilientSource` — bukan dua instance statis.
//! Semua handler mengambil akun dari `crate::user::require_user`.

// File ini punya `struct State` (state akun) sendiri — extractor axum
// `State` di-alias supaya keduanya bisa hidup berdampingan.
use axum::{
    extract::State as AxumState,
    http::HeaderMap,
    routing::{get, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::Mutex;

use komik_core::aggregator::Aggregator;
use komik_core::estimate::{compute_release_estimates, ReleaseEstimates};
use komik_core::model::Chapter;

use crate::routes::{AppError, Res};
use crate::user::{require_user, user_file, users_dir};

/// Direktori akun default (relatif CWD server). Override `KOMIKU_USERS_DIR`
/// atau `KOMIKU_NOTIF_DIR` (lihat `crate::user::users_dir`).
fn data_dir() -> PathBuf {
    users_dir()
}

/// Retensi notifikasi: 7 hari.
const RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Cache in-memory per-series: 30 menit (menghindari menghammer sumber).
const CACHE_TTL_MS: i64 = 30 * 60 * 1000;
/// Batas chapter yang dimuat per sumber saat resolve (manga panjang).
const NOTIF_CHAPTER_LIMIT: u32 = 2000;
/// TTL default pemicu check ON-DEMAND di `GET /api/notif/list` (detik). Dulu ini
/// interval loop latar; loop-nya dihapus supaya server bisa tidur, jadi nilai
/// ini kini hanya jarak minimum antar siklus saat ada request /list.
const DEFAULT_INTERVAL_SECS: u64 = 1800;
/// Favorit di atas jumlah ini (TOTAL seluruh akun) -> TTL check digandakan.
const BIG_LIST_THRESHOLD: usize = 50;

/// TTL pemicu on-demand dari `NOTIF_INTERVAL_SECS` (default 1800 detik).
fn interval_secs() -> u64 {
    std::env::var("NOTIF_INTERVAL_SECS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_INTERVAL_SECS)
}

// ------------------------------------------------------------------ model

/// Satu favorit. Kunci map = `title_key`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Favorite {
    title: String,
    #[serde(default)]
    cover_url: Option<String>,
    handle: String,
    source: String,
    /// sumber -> nomor chapter tertinggi (string). Kosong = belum terisi
    /// baseline; favorit seperti ini DILEWATI checker sampai di-fill.
    #[serde(default)]
    baselines: BTreeMap<String, String>,
    /// Target Nabung Chapter: 0 (mati), 3, 5, atau 10.
    #[serde(default)]
    snooze_target: u32,
    /// Jumlah chapter baru yang sudah ditabung sejak terakhir dibaca.
    #[serde(default)]
    snoozed_count: u32,
    /// True jika `snooze_target > 0 && snoozed_count >= snooze_target`.
    #[serde(default)]
    harvest_ready: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// Satu baris notifikasi.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct NotifEntry {
    id: String,
    title_key: String,
    title: String,
    /// handle series ('sumber:native_id' atau id lama) — tujuan navigasi
    /// baris notifikasi di web (/manga/<handle>). default utk state lama.
    #[serde(default)]
    handle: String,
    chapter: String,
    sources: Vec<String>,
    /// epoch millis
    at: i64,
    read: bool,
    /// `"harvest"` untuk notifikasi Panen Tabungan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    harvest: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unread_chapters: Option<u32>,
}

/// State SATU akun.
#[derive(Debug, Default, Serialize, Deserialize)]
struct State {
    #[serde(default)]
    favorites: BTreeMap<String, Favorite>,
    #[serde(default)]
    notifications: Vec<NotifEntry>,
    #[serde(default)]
    last_check_at: Option<i64>,
}

// ------------------------------------------------------------------ store

/// Snapshot cache per `title_key`: waktu ambil + chapter tertinggi tiap sumber
/// + daftar nomor chapter terbaru (untuk hitung jumlah chapter baru saat Nabung).
#[derive(Debug, Clone)]
struct CachedSnapshot {
    fetched_at: i64,
    highest: Vec<(String, String)>,
    recent_numbers: Vec<String>,
}

/// Cache estimasi rilis per `title_key` (disimpan in-memory & disk).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedEstimate {
    updated_at: i64,
    estimates: ReleaseEstimates,
}

pub struct NotifStore {
    dir: PathBuf,
    /// username -> State. Lazy-load dari `<dir>/users/<username>.json`.
    state: Mutex<BTreeMap<String, State>>,
    /// title_key -> CachedSnapshot — GLOBAL.
    cache: Mutex<HashMap<String, CachedSnapshot>>,
    /// title_key -> CachedEstimate — GLOBAL.
    estimates: Mutex<HashMap<String, CachedEstimate>>,
    /// Mutex "ada check cycle berjalan" — cegah cycle bertumpuk.
    /// Sengaja Mutex (bukan AtomicBool): guard dilepas otomatis saat task
    /// selesai ATAU panic, jadi penanda tidak bisa nyangkut selamanya dan
    /// mematikan check on-demand permanen.
    checking: Mutex<()>,
}

impl NotifStore {
    fn open(dir: impl Into<PathBuf>) -> anyhow::Result<Arc<Self>> {
        let dir = dir.into();
        if let Err(e) = std::fs::create_dir_all(&dir) {
            tracing::warn!("notif: gagal buat dir {}: {e}", dir.display());
        }
        let est_path = dir.join("release_estimates.json");
        let estimates: HashMap<String, CachedEstimate> =
            read_json(&est_path).unwrap_or_default();
        Ok(Arc::new(NotifStore {
            dir,
            state: Mutex::new(BTreeMap::new()),
            cache: Mutex::new(HashMap::new()),
            estimates: Mutex::new(estimates),
            checking: Mutex::new(()),
        }))
    }

    /// Ambil/buat state satu akun (lazy dari disk). Dibuat sekali lalu di-cache.
    fn ensure_user<'a>(
        dir: &Path,
        st: &'a mut BTreeMap<String, State>,
        username: &str,
    ) -> &'a mut State {
        st.entry(username.to_string())
            .or_insert_with(|| read_json(&user_file(dir, username)).unwrap_or_default())
    }

    /// Purge retensi (7 hari) lalu tulis atomik file SATU akun. Dipanggil setiap
    /// mutasi state akun itu.
    ///
    /// TIDAK pernah membuat file dari nol: kalau file belum ada DAN state-nya
    /// kosong (tak ada favorit, tak ada notifikasi), skip tulis. Cycle
    /// notifikasi meng-iterasi SEMUA akun lalu menandai `last_check_at` —
    /// tanpa guard ini, tiap akun yang dihapus (mis. cleanup E2E) langsung
    /// dibuat ulang jadi file `{favorites:{},notifications:{},last_check_at}`,
    /// dan file sampah tak pernah hilang.
    fn save_locked(&self, username: &str, st: &mut State) {
        let cutoff = now_millis().saturating_sub(RETENTION_MS);
        st.notifications.retain(|n| n.at >= cutoff);
        let path = user_file(&self.dir, username);
        if st.favorites.is_empty() && st.notifications.is_empty() && !path.is_file() {
            return; // tak ada isi, dan file belum pernah ada -> jangan ciptakan
        }
        if let Err(e) = write_json(&path, st) {
            tracing::error!("notif: gagal tulis akun {username}: {e:#}");
        }
    }

    /// Snapshot chapter-tertinggi per sumber untuk satu favorit, dengan cache
    /// in-memory 30 menit (GLOBAL, key `title_key`). Fetch SUMBER di luar lock
    /// state; jaringan lewat Aggregator BERSAMA (`agg`) milik `UnifiedState`.
    /// `agg` by-value `Arc` (murah): `fetch_snapshots` men-cloning Arc per task
    /// spawned, dan borrow `&Aggregator` tidak bisa melewati `'static` spawn.
    async fn snapshot(
        &self,
        agg: Arc<Aggregator>,
        key: &str,
        fav: &Favorite,
    ) -> (Vec<(String, String)>, Vec<String>) {
        {
            let cache = self.cache.lock().await;
            if let Some(cached) = cache.get(key) {
                if now_millis().saturating_sub(cached.fetched_at) < CACHE_TTL_MS {
                    return (cached.highest.clone(), cached.recent_numbers.clone());
                }
            }
        }
        let (highest, recent_numbers, estimates) = fetch_snapshots(agg, fav).await;
        let now = now_millis();
        {
            let mut cache = self.cache.lock().await;
            cache.insert(
                key.to_string(),
                CachedSnapshot {
                    fetched_at: now,
                    highest: highest.clone(),
                    recent_numbers: recent_numbers.clone(),
                },
            );
        }
        if let Some(est) = estimates {
            self.save_estimate(key, est, now).await;
        }
        (highest, recent_numbers)
    }

    async fn save_estimate(&self, key: &str, est: ReleaseEstimates, now: i64) {
        let mut map = self.estimates.lock().await;
        map.insert(
            key.to_string(),
            CachedEstimate {
                updated_at: now,
                estimates: est,
            },
        );
        let path = self.dir.join("release_estimates.json");
        if let Err(e) = write_json(&path, &*map) {
            tracing::warn!("notif: gagal simpan cache release_estimates: {e:#}");
        }
    }

    /// Favorit MILIK satu akun sebagai daftar ringkas (untuk GET
    /// /api/notif/favorites). Akun lain tidak bisa melihatnya.
    async fn favorites(&self, username: &str) -> Vec<FavOut> {
        let mut map = self.state.lock().await;
        let st = Self::ensure_user(&self.dir, &mut map, username);
        st.favorites
            .iter()
            .map(|(k, f)| FavOut {
                title_key: k.clone(),
                title: f.title.clone(),
                cover_url: f.cover_url.clone(),
                handle: f.handle.clone(),
                source: f.source.clone(),
                snooze_target: f.snooze_target,
                snoozed_count: f.snoozed_count,
                harvest_ready: f.harvest_ready,
            })
            .collect()
    }
}

/// Bentuk favorit untuk `GET /api/notif/favorites` (hydrate rak di web).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct FavOut {
    title_key: String,
    title: String,
    cover_url: Option<String>,
    handle: String,
    source: String,
    snooze_target: u32,
    snoozed_count: u32,
    harvest_ready: bool,
}

/// Ringkasan status Nabung Chapter per favorit (diekspos di `GET /api/notif/list`).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct SnoozeMeta {
    title_key: String,
    snooze_target: u32,
    snoozed_count: u32,
    harvest_ready: bool,
}

// Satu instance Aggregator untuk proses ini kini BERSAMA dengan unified:
// `notif_routes(agg)` menerima `Arc<Aggregator>` dari `UnifiedState
// ::shared_aggregator()` — request user dan scan notifikasi memakai SATU set
// circuit breaker `ResilientSource` + statistik resiliensi yang sama.
// (Dulu: `aggregator()` statis terpisah dengan breaker-nya sendiri.)

/// Store notifikasi global untuk handler. TIDAK ada loop latar: pemeriksaan
/// dijalankan on-demand dari `GET /api/notif/list` (lihat `get_list`), jadi
/// proses tidak bangun sendiri dan server boleh tidur.
fn store() -> &'static Arc<NotifStore> {
    static STORE: OnceLock<Arc<NotifStore>> = OnceLock::new();
    STORE.get_or_init(|| {
        let dir = data_dir();
        NotifStore::open(&dir).unwrap_or_else(|e| {
            tracing::error!("notif store gagal dibuka ({}): {e:#}", dir.display());
            NotifStore::open(std::env::temp_dir()).expect("temp dir selalu ada")
        })
    })
}

// ------------------------------------------------------------------ util

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Username akun yang punya file state di disk (untuk background checker yang
/// harus tetap jalan lintas restart, saat map in-memory masih kosong).
fn list_users(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir.join("users")) else {
        return out;
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
            // hanya username valid (cegah memproses file sampah / path aneh).
            if crate::user::normalize_username(stem).is_some() {
                out.push(stem.to_string());
            }
        }
    }
    out
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    let raw = std::fs::read_to_string(path).ok()?;
    match serde_json::from_str(&raw) {
        Ok(v) => Some(v),
        Err(e) => {
            tracing::warn!("{} rusak, di-reset: {e}", path.display());
            None
        }
    }
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let raw = serde_json::to_vec_pretty(value)?;
    // atomik: tmp lalu rename, supaya state tidak setengah tertulis.
    let tmp = path.with_extension("json.tmp");
    // Windows: rename bisa kena sharing violation sesaat (pembaca lain/AV
    // sedang memegang state.json). Tanpa retry, save gagal SENYAP: state
    // memori dan file jadi beda padahal handler sudah balas 200. Retry
    // pendek (total <= ~200ms) dulu, baru menyerah.
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..5u32 {
        match std::fs::write(&tmp, &raw).and_then(|()| std::fs::rename(&tmp, path)) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt + 1 < 5 {
                    std::thread::sleep(Duration::from_millis(20 * (attempt as u64 + 1)));
                }
            }
        }
    }
    match last_err {
        Some(e) => Err(anyhow::Error::new(e).context(format!("gagal tulis {}", path.display()))),
        None => Err(anyhow::anyhow!("gagal tulis {}", path.display())),
    }
}

/// Bandingkan nomor chapter: numerik kalau dua-duanya parse f64, selain itu
/// leksikografis (string). Kembalikan Ordering.
fn cmp_num_or_str(a: &str, b: &str) -> Ordering {
    match (a.trim().parse::<f64>(), b.trim().parse::<f64>()) {
        (Ok(x), Ok(y)) => x.partial_cmp(&y).unwrap_or(Ordering::Equal),
        _ => a.cmp(b),
    }
}

/// Chapter tertinggi (string) dari daftar source; `None` kalau kosong.
fn highest_chapter(chapters: &[Chapter]) -> Option<String> {
    chapters
        .iter()
        .map(|c| c.number.as_str())
        .max_by(|a, b| cmp_num_or_str(a, b))
        .map(|s| s.to_string())
}

/// ID notifikasi deterministik dari title_key+number (tanpa dep baru).
fn notif_id(title_key: &str, number: &str) -> String {
    format!("{:016x}", fnv1a(format!("{title_key}|{number}").as_bytes()))
}

/// fnv1a 64-bit (hash deterministik utk id; tidak perlu kripto).
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in bytes {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

// ------------------------------------------------------------------ deteksi

/// Semua sumber yang muncul lebih tinggi dari baseline-nya (untuk field
/// `sources` pada notifikasi).
fn detect_new_sources(
    baseline: &BTreeMap<String, String>,
    current: &[(String, String)],
) -> Vec<String> {
    current
        .iter()
        .filter_map(|(src, num)| {
            let base = baseline.get(src)?;
            (cmp_num_or_str(num, base) == Ordering::Greater).then(|| src.clone())
        })
        .collect()
}

/// Ceiling (max lintas sumber) naik? Kembalikan nomor ceiling baru kalau
/// snapshot punya chapter LEBIH TINGGI dari baseline global; `None` kalau
/// tidak (update lebih rendah/ sama dari sumber lain → TIDAK ternotifikasi).
fn ceiling_advance(
    baseline: &BTreeMap<String, String>,
    current: &[(String, String)],
) -> Option<String> {
    let base_ceil = baseline.values().max_by(|a, b| cmp_num_or_str(a, b)).cloned();
    let snap_ceil = current
        .iter()
        .map(|(_, n)| n)
        .max_by(|a, b| cmp_num_or_str(a, b))
        .cloned();
    match (base_ceil, snap_ceil) {
        (Some(bc), Some(sc)) if cmp_num_or_str(&sc, &bc) == Ordering::Greater => Some(sc),
        _ => None,
    }
}

// ------------------------------------------------------------------ PUT replace-all

fn is_valid_snooze_target(t: u32) -> bool {
    matches!(t, 0 | 3 | 5 | 10)
}

#[derive(Deserialize)]
struct FavIn {
    title_key: String,
    title: String,
    #[serde(default)]
    cover_url: Option<String>,
    handle: String,
    source: String,
    #[serde(default)]
    snooze_target: Option<u32>,
}

#[derive(Deserialize)]
struct PutFavoritesReq {
    favorites: Vec<FavIn>,
}

/// Terapkan snapshot "replace-all" favorit ke state SATU akun. Favorit yang
/// sudah ada mempertahankan BASELINES-nya (hanya metadata di-refresh); favorit
/// baru kunci title_key idempotent; favorit lama yang tak ada di input dibuang.
/// Mengembalikan daftar title_key baru (baselines kosong, butuh baseline-fill).
fn apply_favorites(existing: &mut BTreeMap<String, Favorite>, incoming: Vec<FavIn>) -> Vec<String> {
    let incoming_keys: std::collections::BTreeSet<String> =
        incoming.iter().map(|f| f.title_key.clone()).collect();
    // replace-all: buang favorit yang tidak ada di daftar baru.
    existing.retain(|k, _| incoming_keys.contains(k));

    let mut new_keys = Vec::new();
    for fav in incoming {
        match existing.get_mut(&fav.title_key) {
            Some(ex) => {
                // sudah ada: refresh metadata, PERTAHANKAN baselines.
                ex.title = fav.title;
                ex.cover_url = fav.cover_url;
                ex.handle = fav.handle;
                ex.source = fav.source;
                if let Some(t) = fav.snooze_target.filter(|&v| is_valid_snooze_target(v)) {
                    ex.snooze_target = t;
                    if t == 0 {
                        ex.snoozed_count = 0;
                        ex.harvest_ready = false;
                    } else {
                        ex.harvest_ready = ex.snoozed_count >= t;
                    }
                }
            }
            None => {
                new_keys.push(fav.title_key.clone());
                existing.insert(
                    fav.title_key.clone(),
                    Favorite {
                        title: fav.title,
                        cover_url: fav.cover_url,
                        handle: fav.handle,
                        source: fav.source,
                        baselines: BTreeMap::new(), // di-fill async
                        snooze_target: fav
                            .snooze_target
                            .filter(|&v| is_valid_snooze_target(v))
                            .unwrap_or(0),
                        snoozed_count: 0,
                        harvest_ready: false,
                    },
                );
            }
        }
    }
    new_keys
}

// ------------------------------------------------------------------ ambil data sumber

/// Snapshot chapter-tertinggi per sumber untuk satu favorit: resolve judul
/// (exact title_key via aggregator) di SETIAP sumber, ambil daftar chapter,
/// ambil nomor tertinggi + hitung `release_estimates`. Kegagalan sumber -> log warn + LANJUT.
async fn fetch_snapshots(
    agg: Arc<Aggregator>,
    fav: &Favorite,
) -> (Vec<(String, String)>, Vec<String>, Option<ReleaseEstimates>) {
    let title = fav.title.clone();
    // Paralel per sumber: sebelumnya loop berurutan, jadi satu sumber mati
    // (6 s) menahan snapshot sumber lain di belakangnya. Kegagalan satu
    // sumber tetap dilewati, bukan membatalkan snapshot.
    let mut set = tokio::task::JoinSet::new();
    for src in agg.sources.clone() {
        let name = src.id().as_str().to_string();
        let title = title.clone();
        let agg = agg.clone();
        set.spawn(async move {
            let res = agg
                .series_resolve(&title, NOTIF_CHAPTER_LIMIT, Some(&name))
                .await;
            (name, res)
        });
    }
    let mut out = Vec::new();
    let mut per_source: Vec<(String, Vec<(String, Option<i64>)>)> = Vec::new();
    let mut recent_set: HashSet<String> = HashSet::new();
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok((name, Ok(o))) => {
                if let Some(hi) = highest_chapter(&o.detail.chapters) {
                    out.push((name.clone(), hi));
                }
                let mut sorted_nums: Vec<&str> =
                    o.detail.chapters.iter().map(|c| c.number.as_str()).collect();
                sorted_nums.sort_by(|a, b| cmp_num_or_str(b, a));
                for n in sorted_nums.into_iter().take(50) {
                    recent_set.insert(n.to_string());
                }
                let stamps: Vec<(String, Option<i64>)> = o
                    .detail
                    .chapters
                    .iter()
                    .map(|c| (c.number.clone(), c.updated_at))
                    .collect();
                if !stamps.is_empty() {
                    per_source.push((name, stamps));
                }
            }
            Ok((name, Err(e))) => {
                tracing::warn!("notif: '{title}' sumber {name} gagal (lewati): {e:#}");
            }
            Err(e) => tracing::warn!("notif: task snapshot gagal (lewati): {e}"),
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    let recent_numbers: Vec<String> = recent_set.into_iter().collect();
    let estimates = (!per_source.is_empty()).then(|| compute_release_estimates(&per_source));
    (out, recent_numbers, estimates)
}

/// Handle lengkap `sumber:native_id` dari favorit.
///
/// `Favorite.handle` bentuknya BEDA per sumber: flow unified sudah
/// menyertakan prefix sumber ("shinigami:6915ddaf-…"), flow lama komiku
/// hanya native id ("3922"). Menempelkan prefix tanpa cek menghasilkan
/// handle dobel ("komiku:komiku:6426") → `series_resolve` gagal → baseline
/// tak pernah terisi → notifikasi "chapter baru" mati untuk semua favorit
/// unified (bug nyata di data: baselines={} padahal handle-nya valid).
fn full_handle(source: &str, handle: &str) -> String {
    let handle = handle.trim();
    if handle.is_empty() {
        return format!("{source}:");
    }
    if handle.contains(':') {
        return handle.to_string();
    }
    format!("{source}:{handle}")
}

/// Baseline-fill untuk favorit baru MILIK `username`: ambil series dari
/// sumber/handle favorit (native id) lalu set baseline sumber itu = chapter
/// tertinggi saat ini. Hanya mengisi kalau baselines masih kosong (tak menimpa
/// riwayat). `agg` = Aggregator BERSAMA (circuit breaker sama dengan request
/// user) — bukan instance statis notif terpisah.
async fn fill_baselines(store: &NotifStore, agg: &Aggregator, username: &str, key: &str) {
    let fav = {
        let mut map = store.state.lock().await;
        NotifStore::ensure_user(&store.dir, &mut map, username)
            .favorites
            .get(key)
            .cloned()
    };
    let Some(fav) = fav else { return };
    let handle = full_handle(&fav.source, &fav.handle);
    match agg
        .series_resolve(&handle, NOTIF_CHAPTER_LIMIT, None)
        .await
    {
        Ok(o) => {
            let served = o.detail.manga.source.as_str().to_string();
            let Some(hi) = highest_chapter(&o.detail.chapters) else {
                return;
            };
            let mut map = store.state.lock().await;
            let st = NotifStore::ensure_user(&store.dir, &mut map, username);
            let do_save = match st.favorites.get_mut(key) {
                Some(f) if f.baselines.is_empty() => {
                    f.baselines.insert(served, hi.clone());
                    true
                }
                _ => false,
            };
            if do_save {
                store.save_locked(username, st);
                tracing::info!(
                    "notif: baseline '{key}' akun {username} terisi ({src}={hi})",
                    src = fav.source
                );
            }
        }
        Err(e) => tracing::warn!(
            "notif: baseline-fill '{title}' gagal: {e:#}",
            title = fav.title
        ),
    }
}

// ------------------------------------------------------------------ check cycle

/// Rencana siklus SATU akun: favorit yang perlu di-fetch (jaringan) dan yang
/// perlu baseline-fill. Murni: tanpa IO jaringan, hanya membaca state + menandai
/// `last_check_at`.
struct UserPlan {
    username: String,
    /// favorit dengan baselines terisi -> butuh snapshot jaringan.
    fetch: Vec<(String, Favorite)>,
    /// favorit dengan baselines kosong -> butuh baseline-fill.
    fill: Vec<String>,
}

/// Hitung rencana siklus per akun (murni, dapat diuji TANPA jaringan): baca
/// state semua akun (memory + disk), bagi favorit jadi `fetch` vs `fill`,
/// tandai `last_check_at`, simpan penandaan. Tidak ada pemanggilan JARINGAN.
async fn cycle_plan(store: &NotifStore, now: i64) -> Vec<UserPlan> {
    // Akun yang diproses: yang sudah dimuat di memory + yang punya file di disk
    // (penting lintas restart: map in-memory masih kosong saat cycle pertama).
    let mut usernames: Vec<String> = {
        let map = store.state.lock().await;
        map.keys().cloned().collect()
    };
    for u in list_users(&store.dir) {
        if !usernames.contains(&u) {
            usernames.push(u);
        }
    }
    if usernames.is_empty() {
        return Vec::new(); // tak ada akun -> tak ada yang perlu diperiksa
    }

    let mut plans = Vec::with_capacity(usernames.len());
    {
        let mut map = store.state.lock().await;
        for u in &usernames {
            let st = NotifStore::ensure_user(&store.dir, &mut map, u);
            st.last_check_at = Some(now);
            let mut fetch = Vec::new();
            let mut fill = Vec::new();
            for (k, v) in &st.favorites {
                if v.baselines.is_empty() {
                    fill.push(k.clone());
                } else {
                    fetch.push((k.clone(), v.clone()));
                }
            }
            plans.push(UserPlan {
                username: u.clone(),
                fetch,
                fill,
            });
        }
        for p in &plans {
            if let Some(st) = map.get_mut(&p.username) {
                store.save_locked(&p.username, st);
            }
        }
    }
    plans
}

fn count_new_chapters(base_ceil: &str, recent_numbers: &[String]) -> u32 {
    let mut seen: HashSet<&str> = HashSet::new();
    for num in recent_numbers {
        if cmp_num_or_str(num, base_ceil) == Ordering::Greater {
            seen.insert(num.as_str());
        }
    }
    (seen.len() as u32).max(1)
}

/// Terapkan snapshot ke SATU favorit (murni): deteksi sumber baru + tembus
/// ceiling, lalu naikkan/adopsi baseline ke snapshot terkini (tak pernah
/// turun). Mendukung Nabung Chapter (`snooze_target > 0`): tahan notifikasi
/// sampai `snoozed_count >= snooze_target`, lalu keluarkan 1 notif panen.
fn apply_snapshot_with_recent(
    key: &str,
    fav: &mut Favorite,
    snap: &[(String, String)],
    recent_numbers: &[String],
    now: i64,
) -> Option<NotifEntry> {
    if fav.baselines.is_empty() {
        return None;
    }
    let base_ceil = fav
        .baselines
        .values()
        .max_by(|a, b| cmp_num_or_str(a, b))
        .cloned();
    let srcs = detect_new_sources(&fav.baselines, snap);
    // Tie-break ceiling: notifikasi HANYA kalau ada chapter yang menembus
    // ceiling (max lintas sumber). Update lebih rendah dari ceiling dari sumber
    // lain → tidak masuk notif.
    let detection = ceiling_advance(&fav.baselines, snap);
    // Naikkan/adopsi baseline ke snapshot terkini (tak pernah turun).
    for (src, num) in snap {
        let e = fav
            .baselines
            .entry(src.clone())
            .or_insert_with(|| num.clone());
        if cmp_num_or_str(num, e) == Ordering::Greater {
            *e = num.clone();
        }
    }
    let max_num = detection?;
    if fav.snooze_target > 0 {
        let added = base_ceil
            .as_deref()
            .map(|bc| count_new_chapters(bc, recent_numbers))
            .unwrap_or(1);
        fav.snoozed_count = fav.snoozed_count.saturating_add(added);
        if fav.snoozed_count >= fav.snooze_target {
            fav.harvest_ready = true;
            Some(NotifEntry {
                id: notif_id(key, &format!("harvest:{max_num}")),
                title_key: key.to_string(),
                title: fav.title.clone(),
                handle: fav.handle.clone(),
                chapter: max_num,
                sources: srcs,
                at: now,
                read: false,
                kind: Some("harvest".to_string()),
                harvest: true,
                unread_chapters: Some(fav.snoozed_count),
            })
        } else {
            fav.harvest_ready = false;
            None
        }
    } else {
        Some(NotifEntry {
            id: notif_id(key, &max_num),
            title_key: key.to_string(),
            title: fav.title.clone(),
            handle: fav.handle.clone(),
            chapter: max_num,
            sources: srcs,
            at: now,
            read: false,
            kind: None,
            harvest: false,
            unread_chapters: None,
        })
    }
}

#[allow(dead_code)]
fn apply_snapshot(
    key: &str,
    fav: &mut Favorite,
    snap: &[(String, String)],
    now: i64,
) -> Option<NotifEntry> {
    apply_snapshot_with_recent(key, fav, snap, &[], now)
}

/// Satu siklus pemeriksaan untuk SEMUA akun: `cycle_plan` menghitung rencana
/// (murni), fungsi ini mengeksekusinya — fetch jaringan (semaphore + JoinSet +
/// `snapshot().await`) dan tulis disk `save_locked`. Guard `checking` mencegah
/// cycle bertumpuk (dipicu GET /list saat TTL lewat). Chapter baru -> 1
/// notifikasi per title_key per akun. Jaringan lewat Aggregator BERSAMA
/// (`agg`) dari `UnifiedState`.
async fn cycle_execute(store: Arc<NotifStore>, agg: Arc<Aggregator>) {
    // try_lock: kalau ada cycle berjalan, langsung keluar. Guard mutex
    // dipegang sampai fungsi selesai, termasuk saat return/panic -> tak
    // mungkin "nyangkut true" seperti AtomicBool manual.
    let Ok(_guard) = store.checking.try_lock() else {
        return; // sudah ada cycle berjalan
    };
    let now = now_millis();

    // Fase 1 (murni): hitung rencana fetch/fill per akun + tandai last_check_at.
    let plan = cycle_plan(&store, now).await;

    // Fase 2 (IO): eksekusi rencana di luar lock state.
    const SNAPSHOT_CONCURRENCY: usize = 3;
    for up in plan {
        for k in &up.fill {
            let s = store.clone();
            let a = Arc::clone(&agg);
            let u = up.username.clone();
            let k = k.clone();
            tokio::spawn(async move { fill_baselines(&s, &a, &u, &k).await });
        }

        if up.fetch.is_empty() {
            continue;
        }
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(SNAPSHOT_CONCURRENCY));
        let mut set: tokio::task::JoinSet<(String, Vec<(String, String)>, Vec<String>)> =
            tokio::task::JoinSet::new();
        for (key, fav) in &up.fetch {
            let store2 = store.clone();
            let agg2 = Arc::clone(&agg);
            let k = key.clone();
            let f = fav.clone();
            let sem2 = sem.clone();
            set.spawn(async move {
                let _permit = match sem2.acquire_owned().await {
                    Ok(p) => p,
                    Err(_) => return (k, Vec::new(), Vec::new()),
                };
                let (snap, recent) = store2.snapshot(agg2, &k, &f).await;
                (k, snap, recent)
            });
        }
        let mut snaps: Vec<(String, Vec<(String, String)>, Vec<String>)> = Vec::new();
        while let Some(joined) = set.join_next().await {
            match joined {
                Ok((k, snap, recent)) => snaps.push((k, snap, recent)),
                Err(e) => tracing::warn!("notif: snapshot favorit gagal (lewati): {e}"),
            }
        }
        if snaps.is_empty() {
            continue;
        }
        let mut new_notifs: Vec<NotifEntry> = Vec::new();
        {
            let mut map = store.state.lock().await;
            let st = NotifStore::ensure_user(&store.dir, &mut map, &up.username);
            for (key, snap, recent) in &snaps {
                let Some(f) = st.favorites.get_mut(key) else {
                    continue;
                };
                let notif = apply_snapshot_with_recent(key, f, snap, recent, now);
                if let Some(n) = notif {
                    if n.harvest {
                        // Jika sudah ada notif panen yg belum dibaca utk seri ini, update angkanya
                        if let Some(ex) = st
                            .notifications
                            .iter_mut()
                            .find(|e| e.title_key == *key && e.harvest && !e.read)
                        {
                            ex.chapter = n.chapter.clone();
                            ex.sources = n.sources.clone();
                            ex.at = n.at;
                            ex.unread_chapters = n.unread_chapters;
                            new_notifs.push(ex.clone());
                            continue;
                        }
                    }
                    if !st.notifications.iter().any(|e| e.id == n.id) {
                        new_notifs.push(n.clone());
                        st.notifications.push(n);
                    }
                }
            }
            store.save_locked(&up.username, st);
        }
        if !new_notifs.is_empty() {
            let username = up.username.clone();
            let payloads: Vec<crate::push::PushNotifPayload> = new_notifs
                .into_iter()
                .map(|n| crate::push::PushNotifPayload {
                    title_key: n.title_key,
                    title: n.title,
                    handle: n.handle,
                    chapter: n.chapter,
                    harvest: n.harvest,
                    unread_chapters: n.unread_chapters,
                })
                .collect();
            tokio::spawn(async move {
                crate::push::send_notifications(&username, &payloads).await;
            });
        }
    }
    // guard `checking` dilepas di sini (akhir scope) — otomatis walau panic.
}

/// TTL efektif pemicu check ON-DEMAND: `NOTIF_INTERVAL_SECS` (default 1800),
/// DIGANDAKAN kalau jumlah favorit (TOTAL seluruh akun) > 50 (BIG_LIST_THRESHOLD).
/// Satu sumber kebenaran untuk jarak minimum antar siklus di `GET /api/notif/list`.
fn effective_interval(favorites_len: usize) -> Duration {
    let base = Duration::from_secs(interval_secs());
    if favorites_len > BIG_LIST_THRESHOLD {
        base.saturating_mul(2)
    } else {
        base
    }
}

/// Jitter ±10% DETERMINISTIK untuk interval scan adaptif: murni fungsi dari
/// `(base_ms, seed)` — panggilan berulang dengan argumen sama selalu
/// mengembalikan nilai sama (tanpa RNG global/waktu), jadi cadance scan bisa
/// diuji dan direproduksi. Keluaran di rentang `[base*90%, base*110%]`
/// (pembulatan integer: base < 10 ms tak ber-jitter); base 0 -> 0.
///
/// Pemakaian: TTL pemicu cycle di `get_list` di-jitter per akun (seed = hash
/// username) supaya banyak akun tidak menabrak siklus check di jarak yang
/// persis sama, sambil tetap di sekitar interval efektif.
fn jittered_interval_ms(base_ms: u64, seed: u64) -> u64 {
    if base_ms == 0 {
        return 0;
    }
    let spread = base_ms / 10;
    if spread == 0 {
        return base_ms;
    }
    // fnv1a atas byte seed: hash deterministik (bukan kripto) yang menyebarkan
    // seed sekuensial ke seluruh rentang offset [0, 2*spread].
    let offset = fnv1a(&seed.to_le_bytes()) % (2 * spread + 1);
    base_ms - spread + offset
}

// ------------------------------------------------------------------ handler

/// State router notif: store global + Aggregator BERSAMA dari `UnifiedState`.
/// Dibagikan ke semua handler via axum `State` (bukan statis `aggregator()`
/// terpisah — satu set circuit breaker untuk request user DAN scan notif).
#[derive(Clone)]
struct NotifApiState {
    store: Arc<NotifStore>,
    agg: Arc<Aggregator>,
}

/// PUT /api/notif/favorites — replace-all snapshot MILIK akun; balas segera,
/// lalu spawn baseline-fill async utk favorit baru (respons TIDAK menunggu fill).
async fn put_favorites(
    AxumState(ctx): AxumState<NotifApiState>,
    headers: HeaderMap,
    Json(req): Json<PutFavoritesReq>,
) -> Res<Value> {
    let username = require_user(&headers)?;
    let store = ctx.store;
    let (count, new_keys) = {
        let mut map = store.state.lock().await;
        let st = NotifStore::ensure_user(&store.dir, &mut map, &username);
        let new_keys = apply_favorites(&mut st.favorites, req.favorites);
        let count = st.favorites.len();
        store.save_locked(&username, st);
        (count, new_keys)
    };
    let filling = new_keys.len();
    if filling > 0 {
        let s = store.clone();
        let a = ctx.agg;
        let user = username.clone();
        tokio::spawn(async move {
            for key in new_keys {
                fill_baselines(&s, &a, &user, &key).await;
            }
        });
    }
    Ok(Json(
        json!({ "ok": true, "count": count, "filling": filling }),
    ))
}

/// GET /api/notif/favorites — favorit MILIK akun (hydrate rak di web).
async fn get_favorites(AxumState(ctx): AxumState<NotifApiState>, headers: HeaderMap) -> Res<Value> {
    let username = require_user(&headers)?;
    let favorites = ctx.store.favorites(&username).await;
    Ok(Json(json!({ "favorites": favorites })))
}

/// GET /api/notif/list — notifikasi MILIK akun (urut `at` DESC), unread,
/// last_check_at, snooze_settings. Kalau sudah lewat TTL dan tak ada cycle
/// berjalan: picu check cycle async (fire-and-forget; respons tidak menunggu).
async fn get_list(AxumState(ctx): AxumState<NotifApiState>, headers: HeaderMap) -> Res<Value> {
    let username = require_user(&headers)?;
    let store = ctx.store;
    let now = now_millis();
    let (items, unread, last_check_at, snooze_settings, should_check) = {
        let mut map = store.state.lock().await;
        let _ = NotifStore::ensure_user(&store.dir, &mut map, &username); // muat dulu
        let total: usize = map.values().map(|s| s.favorites.len()).sum();
        let st = map.get_mut(&username).expect("baru dimuat");
        let unread = st.notifications.iter().filter(|n| !n.read).count();
        let mut items = st.notifications.clone();
        items.sort_by_key(|n| std::cmp::Reverse(n.at));
        let snooze_settings: Vec<SnoozeMeta> = st
            .favorites
            .iter()
            .map(|(k, f)| SnoozeMeta {
                title_key: k.clone(),
                snooze_target: f.snooze_target,
                snoozed_count: f.snoozed_count,
                harvest_ready: f.harvest_ready,
            })
            .collect();
        let ttl = {
            let base = effective_interval(total).as_millis() as u64;
            jittered_interval_ms(base, fnv1a(username.as_bytes())) as i64
        };
        let should_check = store.checking.try_lock().is_ok()
            && st
                .last_check_at
                .is_none_or(|t| now.saturating_sub(t) > ttl);
        (items, unread, st.last_check_at, snooze_settings, should_check)
    };
    if should_check {
        let s = store.clone();
        let a = Arc::clone(&ctx.agg);
        tokio::spawn(async move { cycle_execute(s, a).await });
    }
    Ok(Json(json!({
        "items": items,
        "unread": unread,
        "last_check_at": last_check_at,
        "snooze_settings": snooze_settings,
    })))
}

#[derive(Deserialize)]
struct PutSnoozeReq {
    title_key: String,
    snooze_target: u32,
}

/// PUT /api/notif/favorites/snooze — atur target Nabung Chapter (0 | 3 | 5 | 10).
async fn put_snooze(
    AxumState(ctx): AxumState<NotifApiState>,
    headers: HeaderMap,
    Json(req): Json<PutSnoozeReq>,
) -> Res<Value> {
    let username = require_user(&headers)?;
    if !is_valid_snooze_target(req.snooze_target) {
        return Err(AppError::bad_request(
            "snooze_target harus salah satu dari 0, 3, 5, atau 10",
        ));
    }
    let store = ctx.store;
    let mut map = store.state.lock().await;
    let st = NotifStore::ensure_user(&store.dir, &mut map, &username);
    let Some(fav) = st.favorites.get_mut(&req.title_key) else {
        return Err(AppError::not_found(format!(
            "favorit '{}' tidak ditemukan",
            req.title_key
        )));
    };
    fav.snooze_target = req.snooze_target;
    if req.snooze_target == 0 {
        fav.snoozed_count = 0;
        fav.harvest_ready = false;
    } else {
        fav.harvest_ready = fav.snoozed_count >= req.snooze_target;
    }
    let out = json!({
        "ok": true,
        "title_key": req.title_key,
        "snooze_target": fav.snooze_target,
        "snoozed_count": fav.snoozed_count,
        "harvest_ready": fav.harvest_ready,
    });
    store.save_locked(&username, st);
    Ok(Json(out))
}

#[derive(Deserialize)]
struct ReadReq {
    #[serde(default)]
    ids: Option<Vec<String>>,
    #[serde(default)]
    all: Option<bool>,
    #[serde(default)]
    title_key: Option<String>,
}

/// POST /api/notif/read — {"ids":[...]} atau {"all":true} atau {"title_key":"..."}:
/// tandai terbaca (hanya notifikasi MILIK akun) dan reset tabungan Nabung Chapter.
async fn mark_read(
    AxumState(ctx): AxumState<NotifApiState>,
    headers: HeaderMap,
    Json(req): Json<ReadReq>,
) -> Res<Value> {
    let username = require_user(&headers)?;
    let store = ctx.store;
    let mut map = store.state.lock().await;
    let st = NotifStore::ensure_user(&store.dir, &mut map, &username);
    let mut marked = 0usize;
    let mut reset_any = false;
    let mut affected_keys: HashSet<String> = HashSet::new();
    if req.all.unwrap_or(false) {
        for n in st.notifications.iter_mut() {
            if !n.read {
                n.read = true;
                marked += 1;
            }
        }
        for fav in st.favorites.values_mut() {
            if fav.snoozed_count > 0 || fav.harvest_ready {
                fav.snoozed_count = 0;
                fav.harvest_ready = false;
                reset_any = true;
            }
        }
    } else {
        if let Some(ids) = &req.ids {
            let set: HashSet<&str> = ids.iter().map(String::as_str).collect();
            for n in st.notifications.iter_mut() {
                if !n.read && set.contains(n.id.as_str()) {
                    n.read = true;
                    marked += 1;
                    affected_keys.insert(n.title_key.clone());
                }
            }
        }
        if let Some(tk) = &req.title_key {
            for n in st.notifications.iter_mut() {
                if !n.read && n.title_key == *tk {
                    n.read = true;
                    marked += 1;
                }
            }
            affected_keys.insert(tk.clone());
        }
        for tk in affected_keys {
            let still_unread = st
                .notifications
                .iter()
                .any(|n| n.title_key == tk && !n.read);
            if !still_unread {
                if let Some(fav) = st.favorites.get_mut(&tk) {
                    if fav.snoozed_count > 0 || fav.harvest_ready {
                        fav.snoozed_count = 0;
                        fav.harvest_ready = false;
                        reset_any = true;
                    }
                }
            }
        }
    }
    if marked > 0 || reset_any {
        store.save_locked(&username, st);
    }
    Ok(Json(json!({ "ok": true, "marked": marked })))
}

#[derive(Deserialize)]
struct DismissReq {
    id: String,
}

/// POST /api/notif/dismiss — {"id":"..."}: hapus satu notifikasi MILIK akun
/// (404 kalau tidak ada).
async fn dismiss(AxumState(ctx): AxumState<NotifApiState>, headers: HeaderMap, Json(req): Json<DismissReq>) -> Res<Value> {
    let username = require_user(&headers)?;
    let store = ctx.store;
    let removed = {
        let mut map = store.state.lock().await;
        let st = NotifStore::ensure_user(&store.dir, &mut map, &username);
        let before = st.notifications.len();
        st.notifications.retain(|n| n.id != req.id);
        let removed = st.notifications.len() != before;
        if removed {
            store.save_locked(&username, st);
        }
        removed
    };
    if removed {
        Ok(Json(json!({ "ok": true })))
    } else {
        Err(AppError::not_found(format!(
            "notifikasi {} tidak ditemukan",
            req.id
        )))
    }
}

/// Ambang keterlambatan rilis: >24 jam (86.400.000 ms).
const OVERDUE_THRESHOLD_MS: i64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize)]
struct CalendarItem {
    title_key: String,
    title: String,
    handle: String,
    cover_url: Option<String>,
    source: String,
    next_estimate_at: Option<i64>,
    interval_ms: Option<i64>,
    confidence: Option<String>,
    last_updated_at: Option<i64>,
    overdue_ms: Option<i64>,
}

fn extract_calendar_fields(
    est: &ReleaseEstimates,
    now: i64,
) -> (Option<i64>, Option<i64>, Option<String>, Option<i64>, Option<i64>) {
    let (next_estimate_at, interval_ms, confidence, last_updated_at) =
        if let Some(c) = &est.consensus {
            let conf = serde_json::to_value(c.confidence)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string));
            (
                Some(c.estimate_at),
                Some(c.interval_ms),
                conf,
                Some(c.anchor_at),
            )
        } else if let Some(f) = est
            .fastest
            .as_ref()
            .filter(|f| f.next_chapter_estimate_at.is_some())
        {
            let src = est.sources.iter().find(|s| s.source == f.source);
            (
                f.next_chapter_estimate_at,
                src.and_then(|s| s.median_interval_ms),
                Some("low".to_string()),
                src.and_then(|s| s.last_chapter.as_ref().map(|c| c.updated_at)),
            )
        } else if let Some(src) = est
            .sources
            .iter()
            .find(|s| s.next_chapter_estimate_at.is_some())
        {
            (
                src.next_chapter_estimate_at,
                src.median_interval_ms,
                Some("low".to_string()),
                src.last_chapter.as_ref().map(|c| c.updated_at),
            )
        } else {
            let last_up = est
                .sources
                .iter()
                .filter_map(|s| s.last_chapter.as_ref().map(|c| c.updated_at))
                .max();
            (None, None, None, last_up)
        };

    let overdue_ms = next_estimate_at.and_then(|at| {
        let diff = now.saturating_sub(at);
        (diff > OVERDUE_THRESHOLD_MS).then_some(diff)
    });
    (
        next_estimate_at,
        interval_ms,
        confidence,
        last_updated_at,
        overdue_ms,
    )
}

/// GET /api/notif/calendar — daftar favorit user beserta cached `release_estimates`.
async fn get_calendar(AxumState(ctx): AxumState<NotifApiState>, headers: HeaderMap) -> Res<Value> {
    let username = require_user(&headers)?;
    let store = ctx.store;
    let now = now_millis();

    let favs: Vec<(String, Favorite)> = {
        let mut map = store.state.lock().await;
        let st = NotifStore::ensure_user(&store.dir, &mut map, &username);
        st.favorites
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    };

    let estimates = store.estimates.lock().await;
    let items: Vec<CalendarItem> = favs
        .into_iter()
        .map(|(title_key, fav)| {
            let (next_estimate_at, interval_ms, confidence, last_updated_at, overdue_ms) =
                estimates
                    .get(&title_key)
                    .map(|c| extract_calendar_fields(&c.estimates, now))
                    .unwrap_or((None, None, None, None, None));
            CalendarItem {
                title_key,
                title: fav.title,
                handle: fav.handle,
                cover_url: fav.cover_url,
                source: fav.source,
                next_estimate_at,
                interval_ms,
                confidence,
                last_updated_at,
                overdue_ms,
            }
        })
        .collect();

    Ok(Json(json!({ "items": items })))
}

/// Simpan cache `release_estimates` dari `series_detail` secara non-blocking.
pub fn cache_release_estimate(title_key: &str, est: ReleaseEstimates) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let key = title_key.to_string();
    let st = Arc::clone(store());
    let now = now_millis();
    handle.spawn(async move {
        st.save_estimate(&key, est, now).await;
    });
}

/// Dipanggil saat user menandai chapter telah dibaca di `read.rs`:
/// jika chapter tertinggi favorit sudah dibaca, reset tabungan Nabung Chapter.
pub async fn on_chapters_read(username: &str, marks: &BTreeMap<String, BTreeMap<String, i64>>) {
    if marks.is_empty() {
        return;
    }
    let st_arc = Arc::clone(store());
    let mut map = st_arc.state.lock().await;
    let st = NotifStore::ensure_user(&st_arc.dir, &mut map, username);
    let mut changed = false;
    for (title_key, chapters) in marks {
        let Some(fav) = st.favorites.get_mut(title_key) else {
            continue;
        };
        let Some(max_base) = fav
            .baselines
            .values()
            .max_by(|a, b| cmp_num_or_str(a, b))
            .cloned()
        else {
            continue;
        };
        let read_latest = chapters
            .keys()
            .any(|ch| cmp_num_or_str(ch, &max_base) != Ordering::Less);
        if read_latest {
            if fav.snoozed_count > 0 || fav.harvest_ready {
                fav.snoozed_count = 0;
                fav.harvest_ready = false;
                changed = true;
            }
            for n in st.notifications.iter_mut() {
                if n.title_key == *title_key && !n.read {
                    n.read = true;
                    changed = true;
                }
            }
        }
    }
    if changed {
        st_arc.save_locked(username, st);
    }
}

/// Jalankan background checker berkala (default setiap 30 menit) di `main.rs`.
pub fn spawn_background_checker(agg: Arc<Aggregator>) {
    let st = Arc::clone(store());
    let secs = interval_secs();
    tokio::spawn(async move {
        // Beri jeda singkat saat startup agar warm-up utama selesai dulu.
        tokio::time::sleep(Duration::from_secs(30)).await;
        let mut ticker = tokio::time::interval(Duration::from_secs(secs));
        loop {
            ticker.tick().await;
            cycle_execute(Arc::clone(&st), Arc::clone(&agg)).await;
        }
    });
    tracing::info!("notif: background checker aktif (interval {secs}s)");
}

// ------------------------------------------------------------------ router

/// Sub-router /api/notif. Menerima `Arc<Aggregator>` BERSAMA dari
/// `UnifiedState::shared_aggregator()` (diteruskan `main.rs`) — scan notifikasi
/// dan request user memakai SATU set circuit breaker `ResilientSource` +
/// statistik resiliensi yang sama, bukan `aggregator()` statis terpisah.
/// Store tetap global OnceLock, jadi `Router<()>` hasil `.with_state(...)`
/// bisa langsung di-`.merge()`. CORS permissive mengikuti router /api lain.
pub fn notif_routes(agg: Arc<Aggregator>) -> Router {
    let state = NotifApiState {
        store: Arc::clone(store()),
        agg,
    };
    Router::new()
        .route(
            "/api/notif/favorites",
            get(get_favorites).put(put_favorites),
        )
        .route("/api/notif/favorites/snooze", put(put_snooze))
        .route("/api/notif/list", get(get_list))
        .route("/api/notif/calendar", get(get_calendar))
        .route("/api/notif/read", post(mark_read))
        .route("/api/notif/dismiss", post(dismiss))
        .layer(tower_http::cors::CorsLayer::permissive())
        .with_state(state)
}

// ------------------------------------------------------------------ util tambahan

#[cfg(test)]
fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "komiku-notif-{tag}-{}-{}",
        std::process::id(),
        now_millis()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

// ------------------------------------------------------------------ test

#[cfg(test)]
mod tests {
    use super::*;
    use komik_core::adapters::all_sources;

    /// Aggregator tanpa wrapper resilience untuk test: TIDAK ada fetch jaringan
    /// di test di bawah (cycle tanpa akun = no-op), jadi cukup instance polos.
    fn test_agg() -> Arc<Aggregator> {
        Arc::new(Aggregator::new(all_sources(reqwest::Client::new())))
    }

    // ---- interval efektif (penggandaan favorit besar) ------------------

    /// Bug handle dobel: `Favorite.handle` unified sudah ber-prefix sumber,
    /// jadi menempelkan prefix lagi bikin "komiku:komiku:6426" → resolve
    /// gagal → baseline kosong → notifikasi chapter baru mati.
    #[test]
    fn full_handle_tidak_menempel_prefix_ganda() {
        // unified: handle sudah "sumber:native_id" -> dipakai apa adanya
        assert_eq!(
            full_handle("shinigami", "shinigami:6915ddaf-380a-47d8-aa8a-c48ba8778db5"),
            "shinigami:6915ddaf-380a-47d8-aa8a-c48ba8778db5"
        );
        // legacy komiku: native id polos -> prefix ditambahkan
        assert_eq!(full_handle("komiku", "3922"), "komiku:3922");
        // native id UUID tanpa prefix -> prefix ditambahkan
        assert_eq!(full_handle("kiryuu", "solo-leveling"), "kiryuu:solo-leveling");
        // tak boleh ada handle dobel
        assert!(!full_handle("komiku", "komiku:6426").contains("komiku:komiku"));
        // handle kosong -> tetap bentuk handle yang bisa dipakai
        assert_eq!(full_handle("komiku", ""), "komiku:");
    }

    #[test]
    fn effective_interval_doubles_above_threshold() {
        // <= 50 favorit: TTL dasar (override NOTIF_INTERVAL_SECS dihormati)
        assert_eq!(effective_interval(0), Duration::from_secs(interval_secs()));
        assert_eq!(
            effective_interval(BIG_LIST_THRESHOLD),
            Duration::from_secs(interval_secs()),
            "tepat 50 TIDAK digandakan (batas > 50)"
        );
        // > 50 favorit: digandakan (dipakai sebagai TTL pemicu GET /list)
        assert_eq!(
            effective_interval(BIG_LIST_THRESHOLD + 1),
            Duration::from_secs(interval_secs() * 2)
        );
        assert_eq!(
            effective_interval(500),
            Duration::from_secs(interval_secs() * 2)
        );
    }

    // ---- jitter ±10% deterministik --------------------------------------

    /// Deterministik: panggilan berulang dengan argumen sama -> nilai identik
    /// (tidak ada RNG global/waktu), dan berada di rentang [90%, 110%] base.
    #[test]
    fn jittered_interval_deterministik_dan_dalam_rentang() {
        // Determinisme penuh (kontrak helper).
        assert_eq!(
            jittered_interval_ms(1_800_000, 42),
            jittered_interval_ms(1_800_000, 42)
        );
        // ±10%: rentang [1_620_000 .. 1_980_000] untuk base 1_800_000.
        for seed in 0..500u64 {
            let out = jittered_interval_ms(1_800_000, seed);
            assert!(
                (1_620_000..=1_980_000).contains(&out),
                "seed {seed} keluar rentang ±10%: {out}"
            );
        }
        // Base TTL digandakan (favorit > 50) juga dalam ±10% base ganda.
        let out = jittered_interval_ms(3_600_000, 7);
        assert!((3_240_000..=3_960_000).contains(&out));
    }

    /// Seed berbeda menyebarkan keluaran (jitter benar-benar berfungsi, bukan
    /// konstanta), dan kasus tepi: base 0 -> 0, base < 10 ms tanpa jitter.
    #[test]
    fn jittered_interval_seed_menyebarkan_dan_kasus_tepi() {
        let vals: std::collections::HashSet<u64> = (0..64u64)
            .map(|s| jittered_interval_ms(1_800_000, s))
            .collect();
        assert!(
            vals.len() > 8,
            "seed berbeda harus menghasilkan nilai berbeda (dapat: {})",
            vals.len()
        );

        assert_eq!(jittered_interval_ms(0, 1), 0, "base 0 tetap 0");
        // Pembulatan ±10% < 1 ms: base kecil dikembalikan apa adanya.
        assert_eq!(jittered_interval_ms(5, 99), 5);
        assert_eq!(jittered_interval_ms(9, 123), 9);
        // Base 10 ms: rentang 9..=11.
        let out = jittered_interval_ms(10, 3);
        assert!((9..=11).contains(&out));
    }

    #[tokio::test]
    async fn checking_guard_releases_after_cycle() {
        // Guard check cycle harus bebas lagi setelah cycle_execute selesai
        // (bukan "nyangkut true" seperti AtomicBool saat task gagal).
        let dir = temp_dir("checking-guard");
        let store = NotifStore::open(&dir).unwrap();
        assert!(store.checking.try_lock().is_ok(), "guard bebas saat idle");
        drop(store.checking.try_lock().unwrap());
        cycle_execute(store.clone(), test_agg()).await; // tanpa akun: no-op
        assert!(
            store.checking.try_lock().is_ok(),
            "guard harus dilepas setelah cycle selesai"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn save_failure_keeps_store_alive() {
        // file user berupa DIREKTORI -> setiap save pasti gagal. Store harus
        // tetap terpakai (tidak panic, lock tetap bisa diambil).
        let dir = temp_dir("save-fail");
        std::fs::create_dir_all(&dir).unwrap();
        let store = NotifStore::open(&dir).unwrap();
        // bikin users/<u>.json sebagai DIREKTORI supaya write_json gagal.
        std::fs::create_dir_all(user_file(&dir, "alif")).unwrap();
        {
            let mut map = store.state.lock().await;
            let st = NotifStore::ensure_user(&store.dir, &mut map, "alif");
            st.notifications.push(notif("x", now_millis()));
            store.save_locked("alif", st); // gagal tulis -> ERROR log, tanpa panic
        }
        // store tetap hidup setelah kegagalan tulis
        assert!(store.checking.try_lock().is_ok());
        drop(store.checking.try_lock().unwrap());
        let mut map = store.state.lock().await;
        let st = NotifStore::ensure_user(&store.dir, &mut map, "alif");
        assert_eq!(st.notifications.len(), 1, "state memori tetap utuh");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_json_retry_then_err_when_target_is_dir() {
        let dir = temp_dir("write-json-dir");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("state.json");
        std::fs::create_dir_all(&target).unwrap(); // rename akan gagal
        let out = write_json(&target, &State::default());
        assert!(out.is_err(), "target berupa direktori -> Err setelah retry");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- detect_new_sources ----------------------------------------------

    #[test]
    fn detect_new_sources_hanya_yang_naik() {
        let mut base = BTreeMap::new();
        base.insert("komiku".to_string(), "10".to_string());
        base.insert("kiryuu".to_string(), "5".to_string());
        let current = vec![
            ("komiku".to_string(), "11".to_string()),
            ("kiryuu".to_string(), "6".to_string()),
        ];
        let mut srcs = detect_new_sources(&base, &current);
        srcs.sort();
        assert_eq!(srcs, vec!["kiryuu".to_string(), "komiku".to_string()]);
    }

    #[test]
    fn ceiling_advance_ditekan_saat_lebih_rendah_dari_ceiling() {
        // shinigami ceiling 105; komiku update 101 -> tidak tembus -> None.
        let mut base = BTreeMap::new();
        base.insert("shinigami".to_string(), "105".to_string());
        base.insert("komiku".to_string(), "100".to_string());
        let current = vec![
            ("komiku".to_string(), "101".to_string()),
            ("shinigami".to_string(), "105".to_string()),
        ];
        assert_eq!(ceiling_advance(&base, &current), None);
    }

    #[test]
    fn ceiling_advance_tembus_ceiling_baru() {
        // shinigami ceiling 105; komiku tembus 106 -> keluar 106.
        let mut base = BTreeMap::new();
        base.insert("shinigami".to_string(), "105".to_string());
        base.insert("komiku".to_string(), "100".to_string());
        let current = vec![("komiku".to_string(), "106".to_string())];
        assert_eq!(ceiling_advance(&base, &current), Some("106".to_string()));
    }

    #[test]
    fn ceiling_advance_cek_sama_tidak_ada() {
        let mut base = BTreeMap::new();
        base.insert("komiku".to_string(), "5".to_string());
        let current = vec![("komiku".to_string(), "5".to_string())];
        assert_eq!(ceiling_advance(&base, &current), None);
    }

    // ---- state persistence per-akun -----------------------------------

    fn fav(id: &str, source: &str) -> Favorite {
        Favorite {
            title: format!("Judul {id}"),
            cover_url: None,
            handle: id.to_string(),
            source: source.to_string(),
            baselines: BTreeMap::new(),
            snooze_target: 0,
            snoozed_count: 0,
            harvest_ready: false,
        }
    }

    fn notif(id: &str, at: i64) -> NotifEntry {
        NotifEntry {
            id: id.to_string(),
            title_key: "k".to_string(),
            title: "Judul".to_string(),
            handle: "3215".to_string(),
            chapter: "1".to_string(),
            sources: vec!["komiku".to_string()],
            at,
            read: false,
            kind: None,
            harvest: false,
            unread_chapters: None,
        }
    }

    #[tokio::test]
    async fn state_save_load_roundtrip() {
        let dir = temp_dir("roundtrip");
        let now = now_millis(); // timestamp segar supaya tak kena purge 7 hari
        {
            let store = NotifStore::open(&dir).unwrap();
            let mut map = store.state.lock().await;
            let st = NotifStore::ensure_user(&store.dir, &mut map, "alif");
            let mut f = fav("3215", "komiku");
            f.baselines.insert("komiku".to_string(), "1195".to_string());
            st.favorites.insert("k1".to_string(), f);
            st.notifications.push(notif(&notif_id("k1", "1195"), now));
            st.last_check_at = Some(now);
            store.save_locked("alif", st);
        }
        // buka ulang dari disk
        let store2 = NotifStore::open(&dir).unwrap();
        let mut map = store2.state.lock().await;
        let st2 = NotifStore::ensure_user(&store2.dir, &mut map, "alif");
        assert_eq!(st2.favorites.len(), 1);
        assert_eq!(
            st2.favorites.get("k1").unwrap().baselines.get("komiku"),
            Some(&"1195".to_string())
        );
        assert_eq!(st2.notifications.len(), 1);
        assert_eq!(st2.notifications[0].id, notif_id("k1", "1195"));
        assert_eq!(st2.last_check_at, Some(now));
        // file benar-benar ada di lokasi schema per-akun
        assert!(
            user_file(&dir, "alif").ends_with("users/alif.json")
                || user_file(&dir, "alif")
                    .to_string_lossy()
                    .replace('\\', "/")
                    .ends_with("users/alif.json")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Cycle notifikasi meng-iterasi semua akun lalu menandai `last_check_at`.
    /// Kalau `save_locked` menulis file untuk state kosong, akun yang dihapus
    /// (cleanup E2E) langsung dibuat ulang — file sampah tak pernah hilang.
    #[tokio::test]
    async fn save_locked_tidak_membuat_file_baru_kosong() {
        let dir = temp_dir("no_empty_file");
        let store = NotifStore::open(&dir).unwrap();
        let path = user_file(&store.dir, "hantu");
        assert!(!path.is_file());
        {
            let mut map = store.state.lock().await;
            let st = NotifStore::ensure_user(&store.dir, &mut map, "hantu");
            st.last_check_at = Some(now_millis());
            store.save_locked("hantu", st);
        }
        assert!(
            !path.is_file(),
            "state kosong tak boleh membuat file baru (akun hantu muncul lagi)"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Tapi kalau state-nya ADA isi, file harus ditulis (akun sungguhan).
    #[tokio::test]
    async fn save_locked_menulis_file_kalau_state_berisi() {
        let dir = temp_dir("with_content");
        let store = NotifStore::open(&dir).unwrap();
        {
            let mut map = store.state.lock().await;
            let st = NotifStore::ensure_user(&store.dir, &mut map, "nyata");
            let mut f = fav("3215", "komiku");
            f.baselines.insert("komiku".to_string(), "1195".to_string());
            st.favorites.insert("k1".to_string(), f);
            store.save_locked("nyata", st);
        }
        assert!(user_file(&store.dir, "nyata").is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn retention_purges_notifications_older_than_7_days() {
        let dir = temp_dir("retention");
        {
            let store = NotifStore::open(&dir).unwrap();
            let mut map = store.state.lock().await;
            let st = NotifStore::ensure_user(&store.dir, &mut map, "alif");
            let now = now_millis();
            st.notifications
                .push(notif("old", now - 8 * 24 * 60 * 60 * 1000));
            st.notifications.push(notif("fresh", now - 1000));
            store.save_locked("alif", st); // save = purge lalu tulis
        }
        let store2 = NotifStore::open(&dir).unwrap();
        let mut map = store2.state.lock().await;
        let st2 = NotifStore::ensure_user(&store2.dir, &mut map, "alif");
        assert_eq!(st2.notifications.len(), 1, "yang >7 hari dibuang");
        assert_eq!(st2.notifications[0].id, "fresh");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- ISOLASI LINTAS-AKUN ------------------------------------------

    #[tokio::test]
    async fn favorit_terpisah_per_akun() {
        let dir = temp_dir("iso-fav");
        let store = NotifStore::open(&dir).unwrap();
        {
            let mut map = store.state.lock().await;
            {
                let a = NotifStore::ensure_user(&store.dir, &mut map, "alif");
                a.favorites
                    .insert("one piece".into(), fav("3215", "komiku"));
            }
            {
                let b = NotifStore::ensure_user(&store.dir, &mut map, "budi");
                b.favorites.insert("naruto".into(), fav("99", "komiku"));
            }
            // simpan supaya juga teruji lewat disk
            {
                let a = NotifStore::ensure_user(&store.dir, &mut map, "alif");
                store.save_locked("alif", a);
            }
            {
                let b = NotifStore::ensure_user(&store.dir, &mut map, "budi");
                store.save_locked("budi", b);
            }
        }
        let fa = store.favorites("alif").await;
        let fb = store.favorites("budi").await;
        assert_eq!(fa.len(), 1);
        assert_eq!(fa[0].title_key, "one piece");
        assert_eq!(fb.len(), 1);
        assert_eq!(fb[0].title_key, "naruto");
        // favorit A tidak muncul di B.
        assert!(!fb.iter().any(|f| f.title_key == "one piece"));
        assert!(!fa.iter().any(|f| f.title_key == "naruto"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn notifikasi_dan_baseline_terpisah_per_akun() {
        let dir = temp_dir("iso-notif");
        let store = NotifStore::open(&dir).unwrap();
        let now = now_millis();
        {
            let mut map = store.state.lock().await;
            {
                let a = NotifStore::ensure_user(&store.dir, &mut map, "alif");
                let mut f = fav("3215", "komiku");
                f.baselines.insert("komiku".into(), "100".into());
                a.favorites.insert("k1".into(), f);
                a.notifications.push(notif("only-a", now));
            }
            {
                let b = NotifStore::ensure_user(&store.dir, &mut map, "budi");
                b.notifications.push(notif("only-b", now));
            }
        }
        let mut map = store.state.lock().await;
        let (a_notifs, a_baseline) = {
            let a = NotifStore::ensure_user(&store.dir, &mut map, "alif");
            (
                a.notifications
                    .iter()
                    .map(|n| n.id.clone())
                    .collect::<Vec<_>>(),
                a.favorites
                    .get("k1")
                    .and_then(|f| f.baselines.get("komiku").cloned()),
            )
        };
        let (b_notifs, b_fav_empty) = {
            let b = NotifStore::ensure_user(&store.dir, &mut map, "budi");
            (
                b.notifications
                    .iter()
                    .map(|n| n.id.clone())
                    .collect::<Vec<_>>(),
                b.favorites.is_empty(),
            )
        };
        assert_eq!(a_notifs, vec!["only-a".to_string()]);
        assert_eq!(b_notifs, vec!["only-b".to_string()]);
        // baseline milik alif tidak muncul di budi.
        assert!(b_fav_empty, "budi tidak punya favorit/baseline");
        assert_eq!(a_baseline, Some("100".to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn apply_favorites_hanya_menyentuh_akun_satu() {
        // replace-all satu akun tidak boleh menghapus favorit akun lain.
        let dir = temp_dir("iso-replace");
        let store = NotifStore::open(&dir).unwrap();
        {
            let mut map = store.state.lock().await;
            let a = NotifStore::ensure_user(&store.dir, &mut map, "alif");
            a.favorites
                .insert("one piece".into(), fav("3215", "komiku"));
            let b = NotifStore::ensure_user(&store.dir, &mut map, "budi");
            b.favorites.insert("naruto".into(), fav("99", "komiku"));
        }
        // alif push daftar KOSONG (replace-all) -> favoritnya hilang.
        {
            let mut map = store.state.lock().await;
            let a = NotifStore::ensure_user(&store.dir, &mut map, "alif");
            let new_keys = apply_favorites(&mut a.favorites, vec![]);
            assert!(new_keys.is_empty());
            store.save_locked("alif", a);
        }
        assert!(store.favorites("alif").await.is_empty(), "alif dikosongkan");
        assert_eq!(
            store.favorites("budi").await.len(),
            1,
            "budi TIDAK tersentuh"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- PUT replace-all semantics (per-akun, pure) -------------------

    #[test]
    fn replace_all_preserves_baselines_marks_new_and_drops_absent() {
        let mut state: BTreeMap<String, Favorite> = BTreeMap::new();
        // favorit lama k1 sudah punya baseline.
        let mut existing = fav("3215", "komiku");
        existing
            .baselines
            .insert("komiku".to_string(), "100".to_string());
        state.insert("k1".to_string(), existing);
        // favorit lama k3 yang akan hilang (tidak ada di input baru).
        state.insert("k3".to_string(), fav("9", "mangaku"));

        // input baru: pertahankan k1, tambah k2 (k3 hilang).
        let incoming = vec![
            FavIn {
                title_key: "k1".to_string(),
                title: "Judul 1 baru".to_string(),
                cover_url: Some("https://x/c.jpg".to_string()),
                handle: "3215".to_string(),
                source: "komiku".to_string(),
                snooze_target: None,
            },
            FavIn {
                title_key: "k2".to_string(),
                title: "Judul 2".to_string(),
                cover_url: None,
                handle: "42".to_string(),
                source: "komiku".to_string(),
                snooze_target: None,
            },
        ];
        let new_keys = apply_favorites(&mut state, incoming);

        // hanya k2 baru.
        assert_eq!(new_keys, vec!["k2".to_string()]);
        // k1 baselines DIPERTAHANKAN, metadata di-refresh.
        let k1 = state.get("k1").unwrap();
        assert_eq!(
            k1.baselines.get("komiku"),
            Some(&"100".to_string()),
            "baseline lama tak hilang"
        );
        assert_eq!(k1.title, "Judul 1 baru");
        assert_eq!(k1.cover_url.as_deref(), Some("https://x/c.jpg"));
        // k2 baru dengan baselines kosong (butuh baseline-fill).
        assert!(state.get("k2").unwrap().baselines.is_empty());
        // k3 dibuang (replace-all).
        assert!(
            !state.contains_key("k3"),
            "favorit tak ada di input dibuang"
        );
    }

    #[test]
    fn replace_all_idempotent_marks_no_new_when_all_existing() {
        let mut state: BTreeMap<String, Favorite> = BTreeMap::new();
        state.insert("k1".to_string(), fav("3215", "komiku"));
        let incoming = vec![FavIn {
            title_key: "k1".to_string(),
            title: "Judul 1".to_string(),
            cover_url: None,
            handle: "3215".to_string(),
            source: "komiku".to_string(),
            snooze_target: None,
        }];
        let new_keys = apply_favorites(&mut state, incoming);
        assert!(new_keys.is_empty(), "favorit yang sudah ada bukan 'baru'");
    }

    // ---- cycle_plan (murni, tanpa jaringan) ----------------------------

    #[tokio::test]
    async fn cycle_plan_mengelompokkan_fetch_vs_fill() {
        let dir = temp_dir("plan-grup");
        let store = NotifStore::open(&dir).unwrap();
        let now = now_millis();
        {
            let mut map = store.state.lock().await;
            let st = NotifStore::ensure_user(&store.dir, &mut map, "alif");
            // k1: baseline terisi -> fetch.
            let mut f1 = fav("3215", "komiku");
            f1.baselines.insert("komiku".to_string(), "10".to_string());
            st.favorites.insert("k1".to_string(), f1);
            // k2: baseline kosong -> fill.
            st.favorites.insert("k2".to_string(), fav("42", "komiku"));
        }
        let plans = cycle_plan(&store, now).await;
        assert_eq!(plans.len(), 1);
        let p = &plans[0];
        assert_eq!(p.username, "alif");
        assert_eq!(p.fetch.len(), 1);
        assert_eq!(p.fetch[0].0, "k1");
        assert_eq!(p.fill, vec!["k2".to_string()]);
        // last_check_at ditandai.
        let mut map = store.state.lock().await;
        let st = NotifStore::ensure_user(&store.dir, &mut map, "alif");
        assert_eq!(st.last_check_at, Some(now));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cycle_plan_tanpa_akun_kosong() {
        let dir = temp_dir("plan-kosong");
        let store = NotifStore::open(&dir).unwrap();
        let plans = cycle_plan(&store, now_millis()).await;
        assert!(plans.is_empty(), "tak ada akun -> tak ada rencana");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- apply_snapshot (deteksi + baseline, murni) -------------------

    #[test]
    fn apply_snapshot_tembus_ceiling_membuat_notifikasi() {
        let mut f = fav("3215", "komiku");
        f.baselines.insert("komiku".to_string(), "10".to_string());
        f.baselines.insert("kiryuu".to_string(), "5".to_string());
        let snap = vec![
            ("komiku".to_string(), "11".to_string()),
            ("kiryuu".to_string(), "6".to_string()),
        ];
        let n = apply_snapshot("k1", &mut f, &snap, 123_456).unwrap();
        assert_eq!(n.chapter, "11");
        assert_eq!(n.title_key, "k1");
        // sources: hanya yang naik di atas baseline-nya.
        assert_eq!(n.sources, vec!["komiku".to_string(), "kiryuu".to_string()]);
        // baseline diadopsi (tak pernah turun).
        assert_eq!(f.baselines.get("komiku"), Some(&"11".to_string()));
        assert_eq!(f.baselines.get("kiryuu"), Some(&"6".to_string()));
    }

    #[test]
    fn apply_snapshot_ditekan_saat_tidak_tembus_ceiling() {
        let mut f = fav("3215", "komiku");
        f.baselines.insert("shinigami".to_string(), "105".to_string());
        f.baselines.insert("komiku".to_string(), "100".to_string());
        let snap = vec![("komiku".to_string(), "101".to_string())];
        assert!(apply_snapshot("k1", &mut f, &snap, 0).is_none());
        // baseline tetap naik ke 101 walaupun tidak ternotifikasi.
        assert_eq!(f.baselines.get("komiku"), Some(&"101".to_string()));
    }

    #[test]
    fn apply_snapshot_baseline_kosong_tidak_menghasilkan_apa_pun() {
        let mut f = fav("3215", "komiku"); // baselines kosong
        let snap = vec![("komiku".to_string(), "11".to_string())];
        assert!(apply_snapshot("k1", &mut f, &snap, 0).is_none());
    }

    #[test]
    fn nabung_chapter_menahan_notif_sampai_target_panen() {
        let mut f = fav("3215", "komiku");
        f.baselines.insert("komiku".to_string(), "100".to_string());
        f.snooze_target = 3;

        // Chapter 101: ditahan (1/3)
        let n1 = apply_snapshot("k1", &mut f, &[("komiku".to_string(), "101".to_string())], 1000);
        assert!(n1.is_none());
        assert_eq!(f.snoozed_count, 1);
        assert!(!f.harvest_ready);

        // Chapter 102: ditahan (2/3)
        let n2 = apply_snapshot("k1", &mut f, &[("komiku".to_string(), "102".to_string())], 2000);
        assert!(n2.is_none());
        assert_eq!(f.snoozed_count, 2);
        assert!(!f.harvest_ready);

        // Chapter 103: target tercapai (3/3) -> 1 notifikasi panen
        let n3 = apply_snapshot("k1", &mut f, &[("komiku".to_string(), "103".to_string())], 3000)
            .expect("harus panen saat 3/3");
        assert!(f.harvest_ready);
        assert_eq!(n3.chapter, "103");
        assert_eq!(n3.kind.as_deref(), Some("harvest"));
        assert!(n3.harvest);
        assert_eq!(n3.unread_chapters, Some(3));
    }

    #[test]
    fn nabung_chapter_batch_release_menghitung_jumlah_chapter_baru() {
        let mut f = fav("3215", "komiku");
        f.baselines.insert("komiku".to_string(), "100".to_string());
        f.snooze_target = 3;

        let recent = vec!["101".to_string(), "102".to_string(), "103".to_string()];
        let n = apply_snapshot_with_recent(
            "k1",
            &mut f,
            &[("komiku".to_string(), "103".to_string())],
            &recent,
            5000,
        )
        .expect("3 chapter sekaligus harus langsung panen");
        assert_eq!(f.snoozed_count, 3);
        assert!(f.harvest_ready);
        assert_eq!(n.unread_chapters, Some(3));
    }

    #[test]
    fn calendar_extract_overdue_only_above_24h() {
        use komik_core::estimate::{ConsensusEstimate, EstimateConfidence};
        let est = ReleaseEstimates {
            sources: vec![],
            fastest: None,
            consensus: Some(ConsensusEstimate {
                estimate_at: 100_000_000,
                interval_ms: 7 * 24 * 3600 * 1000,
                window_start_at: 99_000_000,
                window_end_at: 101_000_000,
                confidence: EstimateConfidence::High,
                anchor_chapter: "100".to_string(),
                anchor_at: 90_000_000,
                sources_used: 2,
            }),
        };
        // Lewat 10 jam (< 24 jam): overdue_ms = None
        let (_, _, conf, _, overdue) =
            extract_calendar_fields(&est, 100_000_000 + 10 * 3600 * 1000);
        assert_eq!(conf.as_deref(), Some("high"));
        assert!(overdue.is_none());

        // Lewat 25 jam (> 24 jam): overdue_ms = Some(...)
        let (next_at, interval, _, anchor, overdue2) =
            extract_calendar_fields(&est, 100_000_000 + 25 * 3600 * 1000);
        assert_eq!(next_at, Some(100_000_000));
        assert_eq!(interval, Some(7 * 24 * 3600 * 1000));
        assert_eq!(anchor, Some(90_000_000));
        assert_eq!(overdue2, Some(25 * 3600 * 1000));
    }
}
