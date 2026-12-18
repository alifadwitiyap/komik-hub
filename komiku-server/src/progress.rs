//! progress.rs — posisi baca per-akun ("lanjut baca" pindah device).
//!
//! Entri progress adalah **blob JSON opaque** milik frontend: bentuknya
//! didefinisikan `komiku-web/src/hooks/useProgress.ts` (`ProgressEntry`) dan
//! server hanya membaca identitas (`titleKey`, `seriesId`, `source`) dan
//! waktu (`at`) untuk merge lintas device. Hasilnya disimpan per-akun
//! dengan batas ukuran agar satu akun tidak bisa membengkakkan disk.
//!
//! State: `<dir>/progress/<username>.json` — file terpisah dari
//! `users/<username>.json` (notif) supaya dua modul tidak pernah menulis file
//! yang sama (lost update) dan lane-nya bisa disjoint.
//!
//! Handler stateless (baca/tulis file), di-`.merge()` tanpa `AppState`.

use axum::{http::HeaderMap, routing::get, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::routes::{AppError, Res};
use crate::user::{require_user, users_dir};

/// Batas jumlah entri yang diterima server. Frontend menyimpan `MAX = 24`
/// (satu entri per series); 200 memberi ruang lega tanpa membuka pintu
/// penyalahgunaan.
const MAX_ENTRIES: usize = 200;

/// Batas ukuran file (byte) — jaring pengaman terakhir.
const MAX_BYTES: usize = 512 * 1024;

/// Toleransi drift jam device: `at` lebih dari 5 menit di MASA DEPAN dianggap
/// jam device salah → di-clamp ke now. Tanpa ini, satu device dengan jam
/// maju membuat entri-nya "selamanya menang" merge LWW.
const MAX_FUTURE_DRIFT_MS: i64 = 300_000;

/// Kunci akses tulis state progress (pola sama `read.rs`).
///
/// PUT merge-mode doing read → merge → write (bukan atomic). Dua request
/// bersamaan bisa sama-sama membaca state LAMA lalu menulis → entri dari
/// perangkat lain hilang (lost update). Kunci ini menyerialisasi
/// read-modify-write. Poisoning (thread panic di dalam lock) diambil dengan
/// `into_inner`: tulis state sudah atomic (temp+rename), jadi lock yang
/// 'racun' tetap aman dipakai.
fn write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Waktu sekarang (ms sejak epoch) untuk clamp drift & default `at`.
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Eq, Hash, PartialEq)]
enum EntryKey {
    Title(String),
    Series(String),
}

fn title_key(v: &Value) -> Option<&str> {
    v.get("titleKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|k| !k.is_empty())
}

fn is_numeric_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())
}

fn komiku_numeric_suffix(id: &str) -> Option<&str> {
    id.strip_prefix("komiku:").filter(|id| is_numeric_id(id))
}

fn series_key(v: &Value) -> Option<String> {
    let id = match v.get("seriesId")? {
        Value::String(s) if !s.trim().is_empty() => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    if is_numeric_id(&id) {
        if let Some(source) = v.get("source").and_then(Value::as_str).map(str::trim) {
            if !source.is_empty() && source != "komiku" {
                return Some(format!("{source}:{id}"));
            }
        }
    }
    Some(komiku_numeric_suffix(&id).map(str::to_string).unwrap_or(id))
}

fn entry_key(v: &Value) -> Option<EntryKey> {
    title_key(v)
        .map(|title| EntryKey::Title(title.to_string()))
        .or_else(|| series_key(v).map(EntryKey::Series))
}

/// Waktu entri (`at`, ms). Drift masa depan (> 5 menit dari `now_ms`)
/// di-clamp ke `now_ms` supaya device berjam salah tidak menang merge
/// selamanya; `at` absen/bukan angka → `now_ms` (dianggap sama segar).
fn entry_at(v: &Value, now_ms: i64) -> i64 {
    match v.get("at").and_then(Value::as_i64) {
        Some(at) if at > now_ms + MAX_FUTURE_DRIFT_MS => now_ms,
        Some(at) => at,
        None => now_ms,
    }
}

/// Merge entri per-key (LWW per entri):
///  - key di `deleted` dibuang lebih dulu (tanda baca "belum dibaca"),
///  - incoming dengan `at >= at` existing MENANG; `at` lebih lama TIDAK
///    PERNAH menimpa yang lebih baru (push device basi tidak bisa menghapus
///    kemajuan baca),
///  - key berbeda dari perangkat lain tetap dipertahankan,
///  - entri tanpa identitas (tanpa `entry_key`) dipertahankan apa adanya.
///
/// Hasil diurutkan `at` menurun lalu dipotong `MAX_ENTRIES`.
fn merge_entries(
    existing: Vec<Value>,
    incoming: Vec<Value>,
    deleted: &[String],
    now: i64,
) -> Vec<Value> {
    let deleted_titles: HashSet<&str> = deleted.iter().map(String::as_str).collect();
    let deleted_series: HashSet<&str> = deleted
        .iter()
        .map(|k| komiku_numeric_suffix(k).unwrap_or(k))
        .collect();

    // Hanya identitas judul yang unik boleh diwariskan ke entri lama.
    let mut titles_by_series: HashMap<String, Option<String>> = HashMap::new();
    for e in existing.iter().chain(&incoming) {
        if let Some(title) = title_key(e) {
            if let Some(series) = series_key(e) {
                titles_by_series
                    .entry(series)
                    .and_modify(|known| {
                        if known.as_deref() != Some(title) {
                            *known = None;
                        }
                    })
                    .or_insert_with(|| Some(title.to_string()));
            }
        }
    }

    let mut by_key: HashMap<EntryKey, Value> = HashMap::new();
    let mut orphans = Vec::new();
    let entries = existing
        .into_iter()
        .map(|e| (e, true))
        .chain(incoming.into_iter().map(|e| (e, false)));
    for (mut e, is_existing) in entries {
        let Some(mut key) = entry_key(&e) else {
            orphans.push(e);
            continue;
        };
        if let EntryKey::Series(series) = &key {
            if is_existing && deleted_series.contains(series.as_str()) {
                continue;
            }
            if let Some(Some(title)) = titles_by_series.get(series) {
                e["titleKey"] = Value::String(title.clone());
                key = EntryKey::Title(title.clone());
            }
        }
        if let EntryKey::Title(title) = &key {
            if is_existing && deleted_titles.contains(title.as_str()) {
                continue;
            }
        }
        if by_key
            .get(&key)
            .is_none_or(|old| entry_at(&e, now) >= entry_at(old, now))
        {
            by_key.insert(key, e);
        }
    }

    let mut merged: Vec<Value> = by_key.into_values().collect();
    merged.extend(orphans);
    merged.sort_by_key(|v| std::cmp::Reverse(entry_at(v, now)));
    merged.truncate(MAX_ENTRIES);
    merged
}

fn progress_dir() -> PathBuf {
    users_dir().join("progress")
}

fn progress_file(username: &str) -> PathBuf {
    progress_dir().join(format!("{username}.json"))
}

/// Versi skema state. Naikkan saat bentuk JSON berubah; beri migrasi di
/// `CURRENT_SCHEMA_VERSION` sebelum baca.
const CURRENT_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Default, Serialize, Deserialize)]
struct ProgressState {
    /// Versi skema file. `#[serde(default)]` → file lama (tanpa field) dibaca
    /// sebagai versi 1 — tidak pernah panic.
    #[serde(default = "schema_v1")]
    schema_version: u32,
    #[serde(default)]
    entries: Vec<Value>,
}

fn schema_v1() -> u32 {
    1
}

fn read_state(path: &Path) -> ProgressState {
    let st = std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<ProgressState>(&b).ok())
        .unwrap_or_default();
    // Migrasi naik (versi > CURRENT belum dikenal → diamkan ke default yang
    // aman? Tidak: jangan jatuhkan data. Hanya catat bila lebih baru).
    debug_assert!(st.schema_version <= CURRENT_SCHEMA_VERSION);
    st
}

/// Tulis atomik (temp + rename) — pola sama `notif.rs`/`downloads.rs`: state
/// tidak boleh setengah tertulis kalau proses mati di tengah.
///
/// Dua penyesuaian Windows (sama `read.rs`):
///  - nama file temp UNIK per tulis (pid + counter). Temp shared → dua penulis
///    saling menimpa lalu rename yang salah → state korup.
///  - `rename` GAGAL di Windows kalau file tujuan sedang dibuka proses lain
///    (mis. GET paralel) → retry singkat.
fn write_state(path: &Path, st: &ProgressState) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_extension(format!("json.tmp.{}.{}", std::process::id(), seq));
    std::fs::write(&tmp, serde_json::to_vec(st)?)?;
    let mut last: Option<std::io::Error> = None;
    for attempt in 0..10 {
        match std::fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                // Windows: file tujuan sedang dibuka → tunggu sebentar, coba lagi.
                std::thread::sleep(std::time::Duration::from_millis(5 * (attempt + 1)));
            }
        }
    }
    let _ = std::fs::remove_file(&tmp);
    Err(anyhow::anyhow!(
        "gagal rename state progress: {}",
        last.map(|e| e.to_string()).unwrap_or_default()
    ))
}

/// GET /api/progress -> {entries:[...]}
async fn get_progress(headers: HeaderMap) -> Res<Value> {
    let username = require_user(&headers)?;
    let path = progress_file(&username);
    let st = tokio::task::spawn_blocking(move || read_state(&path))
        .await
        .map_err(|e| AppError::new(anyhow::anyhow!("task blocking gagal: {e}")))?;
    Ok(Json(json!({ "entries": st.entries })))
}

#[derive(Deserialize)]
struct PutProgressReq {
    #[serde(default)]
    entries: Vec<Value>,
    /// Key identitas (`entry_key`) entri yang diminta HAPUS (merge mode).
    #[serde(default)]
    deleted: Vec<String>,
    /// `true` = perilaku lama replace-all (frontend sudah menggabungkan
    /// sendiri sebelum mengirim). `false`/absen (default) = merge per-entri
    /// LWW lintas perangkat.
    #[serde(default)]
    replace: bool,
}

/// PUT /api/progress {entries, deleted?, replace?} -> {ok, count[, entries]}
///
/// Dua mode (backward-compatible: payload frontend lama tanpa field baru =
/// merge):
///  - `replace:true` — jalur lama replace-all, respons `{ok, count}` persis
///    seperti sebelumnya.
///  - default (merge) — di DALAM `write_lock()`: baca state existing, hapus
///    key di `deleted`, LWW per-key (`at` lebih lama tidak pernah menimpa
///    yang lebih baru; key perangkat lain dipertahankan), urut `at`
///    menurun, potong `MAX_ENTRIES`, tulis atomik. Respons membawa
///    `entries` hasil merge supaya client bisa langsung menyesuaikan state.
async fn put_progress(headers: HeaderMap, Json(req): Json<PutProgressReq>) -> Res<Value> {
    let username = require_user(&headers)?;

    if req.entries.len() > MAX_ENTRIES {
        return Err(AppError::bad_request(format!(
            "terlalu banyak entri progress: {} (maks {MAX_ENTRIES})",
            req.entries.len()
        )));
    }

    if req.replace {
        // Jalur lama: replace-all persis seperti sebelumnya.
        let st = ProgressState {
            schema_version: CURRENT_SCHEMA_VERSION,
            entries: req.entries,
        };
        let body = serde_json::to_vec(&st)
            .map_err(|e| AppError::new(anyhow::anyhow!("gagal serialisasi progress: {e}")))?;
        if body.len() > MAX_BYTES {
            return Err(AppError::bad_request(format!(
                "progress terlalu besar: {} byte (maks {MAX_BYTES})",
                body.len()
            )));
        }
        let count = st.entries.len();
        let path = progress_file(&username);
        tokio::task::spawn_blocking(move || {
            write_state(&path, &st)
                .map_err(|e| AppError::new(anyhow::anyhow!("gagal simpan progress: {e}")))
        })
        .await
        .map_err(|e| AppError::new(anyhow::anyhow!("task blocking gagal: {e}")))??;
        return Ok(Json(json!({ "ok": true, "count": count })));
    }

    // Merge per-entri: serialisasi read → merge → write dalam SATU lock
    // (pola `read.rs`) supaya dua PUT bersamaan tidak saling menghapus entri
    // perangkat lain.
    let path = progress_file(&username);
    let merged = tokio::task::spawn_blocking(move || -> Result<Vec<Value>, AppError> {
        let _guard = write_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let existing = read_state(&path).entries;
        let merged = merge_entries(existing, req.entries, &req.deleted, now_ms());
        let st = ProgressState {
            schema_version: CURRENT_SCHEMA_VERSION,
            entries: merged,
        };
        let body = serde_json::to_vec(&st)
            .map_err(|e| AppError::new(anyhow::anyhow!("gagal serialisasi progress: {e}")))?;
        if body.len() > MAX_BYTES {
            return Err(AppError::bad_request(format!(
                "progress terlalu besar: {} byte (maks {MAX_BYTES})",
                body.len()
            )));
        }
        write_state(&path, &st)
            .map_err(|e| AppError::new(anyhow::anyhow!("gagal simpan progress: {e}")))?;
        Ok(st.entries)
    })
    .await
    .map_err(|e| AppError::new(anyhow::anyhow!("task blocking gagal: {e}")))??;
    Ok(Json(
        json!({ "ok": true, "count": merged.len(), "entries": merged }),
    ))
}

/// Sub-router /api/progress. Stateless -> `Router<()>`.
pub fn progress_routes() -> Router {
    Router::new()
        .route("/api/progress", get(get_progress).put(put_progress))
        .layer(tower_http::cors::CorsLayer::permissive())
}

// ------------------------------------------------------------------ test

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_simpan_dan_baca() {
        let dir = std::env::temp_dir().join(format!(
            "komiku-progress-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("progress").join("alif.json");

        let st = ProgressState {
            schema_version: CURRENT_SCHEMA_VERSION,
            entries: vec![json!({ "seriesId": 1308, "page": 5, "at": 1 })],
        };
        write_state(&path, &st).expect("tulis");
        let back = read_state(&path);
        assert_eq!(back.entries.len(), 1);
        assert_eq!(back.entries[0]["seriesId"], 1308);
        assert_eq!(back.entries[0]["page"], 5);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_hilang_atau_korup_jadi_state_kosong() {
        let missing = std::env::temp_dir().join("komiku-progress-tidak-ada-xyz.json");
        assert!(read_state(&missing).entries.is_empty());

        // korup: bukan JSON -> kosong, bukan panic
        let bad =
            std::env::temp_dir().join(format!("komiku-progress-bad-{}.json", std::process::id()));
        std::fs::write(&bad, b"{bukan json").unwrap();
        assert!(read_state(&bad).entries.is_empty());
        let _ = std::fs::remove_file(&bad);
    }

    #[test]
    fn file_lama_tanpa_schema_version_dibaca_v1() {
        // Back-compat: file yang ditulis versi lama (tanpa field schema_version)
        // harus tetap terbaca — default ke versi 1, bukan korup/gagal.
        let dir = std::env::temp_dir().join(format!(
            "komiku-progress-lama-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("progress").join("alif.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"{\"entries\":[{\"seriesId\":1308,\"page\":5}]}").unwrap();

        let st = read_state(&path);
        assert_eq!(st.schema_version, 1);
        assert_eq!(st.entries.len(), 1);
        assert_eq!(st.entries[0]["page"], 5);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn progress_file_berada_di_bawah_users_dir() {
        // progress sengaja terpisah dari users/<u>.json (notif) supaya dua
        // modul tidak menulis file yang sama.
        let dir = users_dir();
        let _ = dir;
        let f = progress_file("alif");
        assert!(f.to_string_lossy().contains("progress"));
        assert!(f.to_string_lossy().ends_with("alif.json"));
    }

    // ------------------------------------------------ merge per-entri LWW

    #[test]
    fn at_lebih_lama_tidak_menimpa_at_lebih_baru() {
        // Device A (at lama) push SETELAH device B (at baru): kemajuan B
        // tidak boleh hilang.
        let existing = vec![json!({ "titleKey": "one piece", "page": 30, "at": 2_000 })];
        let incoming = vec![json!({ "titleKey": "one piece", "page": 5, "at": 1_000 })];
        let merged = merge_entries(existing, incoming, &[], 10_000);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0]["page"], 30);

        // `at` sama persis → incoming menang (>= wins) supaya push terakhir
        // (mis. nomor halaman sama tapi timestamp identik) tetap terlihat.
        let existing = vec![json!({ "titleKey": "one piece", "page": 30, "at": 2_000 })];
        let incoming = vec![json!({ "titleKey": "one piece", "page": 31, "at": 2_000 })];
        let merged = merge_entries(existing, incoming, &[], 10_000);
        assert_eq!(merged[0]["page"], 31);

        // Dan sebaliknya: incoming lebih baru menimpa.
        let existing = vec![json!({ "titleKey": "one piece", "page": 30, "at": 2_000 })];
        let incoming = vec![json!({ "titleKey": "one piece", "page": 40, "at": 3_000 })];
        let merged = merge_entries(existing, incoming, &[], 10_000);
        assert_eq!(merged[0]["page"], 40);
    }

    #[test]
    fn seri_berbeda_dari_dua_perangkat_bertahan_bersama() {
        // Device A punya seri X, device B push seri Y — keduanya harus ada.
        let existing = vec![json!({ "seriesId": 1308, "page": 10, "at": 500 })];
        let incoming = vec![json!({ "titleKey": "one piece", "page": 3, "at": 900 })];
        let merged = merge_entries(existing, incoming, &[], 10_000);
        assert_eq!(merged.len(), 2);
        // Urut `at` menurun: 900 dulu.
        assert_eq!(merged[0]["page"], 3);
        assert_eq!(merged[1]["seriesId"], 1308);
    }

    #[test]
    fn entry_key_prioritas_titlekey_fallback_seriesid() {
        // titleKey non-kosong menang atas seriesId.
        assert_eq!(
            entry_key(&json!({ "titleKey": "a b", "seriesId": 9 })),
            Some(EntryKey::Title("a b".into()))
        );
        // titleKey kosong/whitespace → fallback seriesId.
        assert_eq!(
            entry_key(&json!({ "titleKey": "  ", "seriesId": 7 })),
            Some(EntryKey::Series("7".into()))
        );
        // seriesId angka dikonversi ke string; 0 tetap valid.
        assert_eq!(
            entry_key(&json!({ "seriesId": 1308 })),
            Some(EntryKey::Series("1308".into()))
        );
        assert_eq!(
            entry_key(&json!({ "seriesId": 0 })),
            Some(EntryKey::Series("0".into()))
        );
        // seriesId string kosong → None.
        assert!(entry_key(&json!({ "seriesId": "  " })).is_none());
        // Tanpa identitas → None.
        assert!(entry_key(&json!({ "page": 1 })).is_none());
    }

    #[test]
    fn drift_at_masa_depan_di_clamp() {
        let now = 10_000i64;
        // Tepat di batas 5 menit → masih diizinkan apa adanya.
        assert_eq!(
            entry_at(&json!({ "at": now + 300_000 }), now),
            now + 300_000
        );
        // Lebih dari 5 menit → clamp ke now.
        assert_eq!(entry_at(&json!({ "at": now + 300_001 }), now), now);
        assert_eq!(entry_at(&json!({ "at": now + 900_000 }), now), now);
        // Masa lalu tetap utuh.
        assert_eq!(entry_at(&json!({ "at": 1 }), now), 1);
        // Absen / bukan angka → now.
        assert_eq!(entry_at(&json!({ "at": "bukan angka" }), now), now);
        assert_eq!(entry_at(&json!({ "page": 1 }), now), now);
    }

    #[test]
    fn deleted_menghapus_key_target() {
        let existing = vec![
            json!({ "titleKey": "one piece", "page": 10, "at": 100 }),
            json!({ "seriesId": 99, "page": 1, "at": 200 }),
        ];
        let merged = merge_entries(existing, vec![], &["one piece".to_string()], 10_000);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0]["seriesId"], 99);

        // Key yang diminta hapus tapi datang SEGAR dari incoming tetap
        // masuk — `deleted` hanya menyasar state existing.
        let merged = merge_entries(
            vec![json!({ "titleKey": "a", "at": 1 })],
            vec![json!({ "titleKey": "a", "at": 2 })],
            &["a".to_string()],
            10_000,
        );
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0]["at"], 2);

        // deleted key yang memang tidak ada → no-op.
        let merged = merge_entries(
            vec![json!({ "titleKey": "b", "at": 1 })],
            vec![],
            &["gak-ada".to_string()],
            10_000,
        );
        assert_eq!(merged.len(), 1);
    }

    #[test]
    fn komiku_series_aliases_keep_the_newest_progress_and_delete_together() {
        let old = json!({ "seriesId": 5039, "at": 1, "page": 1 });
        let new = json!({ "seriesId": "komiku:5039", "at": 2, "page": 5 });
        let other = json!({ "seriesId": 5039, "source": "mangaku", "at": 3 });
        let other_prefixed = json!({ "seriesId": "mangaku:5039", "at": 4 });
        for (existing, incoming) in [
            (vec![new.clone(), old.clone()], vec![]),
            (vec![new.clone()], vec![old.clone()]),
            (vec![], vec![old.clone(), new.clone()]),
        ] {
            assert_eq!(
                merge_entries(existing, incoming, &[], 10_000),
                vec![new.clone()]
            );
        }
        for deleted in ["5039", "komiku:5039"] {
            assert_eq!(
                merge_entries(
                    vec![
                        new.clone(),
                        old.clone(),
                        other.clone(),
                        other_prefixed.clone()
                    ],
                    vec![],
                    &[deleted.to_string()],
                    10_000,
                ),
                vec![other_prefixed.clone()],
            );
        }
        assert_eq!(
            merge_entries(
                vec![new.clone(), other],
                vec![old],
                &["mangaku:5039".to_string()],
                10_000,
            ),
            vec![new],
        );
    }

    #[test]
    fn title_key_keeps_the_newest_alias_position_without_merging_distinct_titles() {
        let fallback = json!({ "seriesId": 5039, "at": 2, "page": 5 });
        let titled = json!({ "seriesId": "komiku:5039", "titleKey": "a", "at": 3 });
        assert_eq!(
            merge_entries(vec![fallback.clone()], vec![titled.clone()], &[], 10_000),
            vec![titled.clone()],
        );

        let older_title = json!({ "seriesId": "komiku:5039", "titleKey": "a", "at": 1 });
        assert_eq!(
            merge_entries(
                vec![older_title.clone()],
                vec![fallback.clone()],
                &[],
                10_000
            ),
            vec![json!({ "seriesId": 5039, "titleKey": "a", "at": 2, "page": 5 })],
        );
        assert!(merge_entries(
            vec![older_title, fallback.clone()],
            vec![],
            &["a".to_string()],
            10_000,
        )
        .is_empty(),);

        let different = json!({ "seriesId": "komiku:5039", "titleKey": "b", "at": 4 });
        assert_eq!(
            merge_entries(
                vec![titled.clone(), fallback.clone()],
                vec![different.clone()],
                &[],
                10_000
            ),
            vec![different, titled, fallback],
        );
    }

    #[test]
    fn merge_dipotong_ke_max_entries() {
        let existing: Vec<Value> = (0..MAX_ENTRIES + 10)
            .map(|i| json!({ "titleKey": format!("k{i}"), "at": i }))
            .collect();
        let merged = merge_entries(existing, vec![], &[], 1_000_000);
        assert_eq!(merged.len(), MAX_ENTRIES);
        // Yang paling baru selamat di posisi awal.
        assert_eq!(merged[0]["titleKey"], format!("k{}", MAX_ENTRIES + 9));
    }
}
