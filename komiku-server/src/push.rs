//! push.rs — Self-hosted VAPID Web Push (pure Rust, tanpa `ring`).
//!
//! - Auto-generate & persist pasangan kunci VAPID di `<users_dir>/vapid.json`
//!   (default `data/vapid.json`) saat startup jika belum ada.
//! - Subscription & pengaturan jam tenang per-akun di
//!   `<users_dir>/push/<username>.json`.
//! - Enkripsi payload mengikuti RFC 8291 (`aes128gcm`) dan autentikasi VAPID
//!   mengikuti RFC 8292 (`ES256` JWT).
//! - Subscription yang mengembalikan `404` / `410 Gone` otomatis dihapus.

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes128Gcm, Nonce,
};
use axum::{
    extract::State as AxumState,
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hkdf::Hkdf;
use p256::{
    ecdh::EphemeralSecret,
    ecdsa::{signature::Signer, Signature, SigningKey},
    EncodedPoint, PublicKey, SecretKey,
};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::Mutex;

use crate::routes::{AppError, Res};
use crate::user::{require_user, users_dir};

const DEFAULT_QUIET_START_HOUR: u8 = 23;
const DEFAULT_QUIET_END_HOUR: u8 = 7;
const WIB_OFFSET_SECS: i64 = 7 * 3600;
const RECORD_SIZE: u32 = 4096;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VapidKeypair {
    pub public_key: String,
    pub private_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushKeys {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushSubscription {
    pub endpoint: String,
    pub keys: PushKeys,
    #[serde(default)]
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_quiet_start")]
    pub quiet_start_hour: u8,
    #[serde(default = "default_quiet_end")]
    pub quiet_end_hour: u8,
}

fn default_true() -> bool {
    true
}
fn default_quiet_start() -> u8 {
    DEFAULT_QUIET_START_HOUR
}
fn default_quiet_end() -> u8 {
    DEFAULT_QUIET_END_HOUR
}

impl Default for PushSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            quiet_start_hour: DEFAULT_QUIET_START_HOUR,
            quiet_end_hour: DEFAULT_QUIET_END_HOUR,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct UserPushState {
    #[serde(default)]
    settings: PushSettings,
    #[serde(default)]
    subscriptions: Vec<PushSubscription>,
}

/// Payload notifikasi yang dikirim ke Web Push worker.
#[derive(Debug, Clone, Serialize)]
pub struct PushNotifPayload {
    pub title_key: String,
    pub title: String,
    pub handle: String,
    pub chapter: String,
    pub harvest: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unread_chapters: Option<u32>,
}

pub struct PushStore {
    dir: PathBuf,
    vapid: VapidKeypair,
    signing_key: SigningKey,
    http: reqwest::Client,
    lock: Mutex<()>,
}

impl PushStore {
    pub fn open(dir: impl Into<PathBuf>) -> anyhow::Result<Arc<Self>> {
        let dir = dir.into();
        if let Err(e) = std::fs::create_dir_all(&dir) {
            tracing::warn!("push: gagal buat dir {}: {e}", dir.display());
        }
        let vapid_path = dir.join("vapid.json");
        let (vapid, signing_key) = load_or_create_vapid(&vapid_path)?;
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()?;
        Ok(Arc::new(Self {
            dir,
            vapid,
            signing_key,
            http,
            lock: Mutex::new(()),
        }))
    }

    fn user_push_path(&self, username: &str) -> PathBuf {
        self.dir.join("push").join(format!("{username}.json"))
    }

    fn read_user_state(&self, username: &str) -> UserPushState {
        let path = self.user_push_path(username);
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn write_user_state(&self, username: &str, st: &UserPushState) -> anyhow::Result<()> {
        let path = self.user_push_path(username);
        write_json_atomic(&path, st)
    }

    pub fn public_key(&self) -> &str {
        &self.vapid.public_key
    }
}

fn store() -> &'static Arc<PushStore> {
    static STORE: OnceLock<Arc<PushStore>> = OnceLock::new();
    STORE.get_or_init(|| {
        let dir = users_dir();
        PushStore::open(&dir).unwrap_or_else(|e| {
            tracing::error!("push store gagal dibuka ({}): {e:#}", dir.display());
            PushStore::open(std::env::temp_dir().join("komiku-push-fallback"))
                .expect("fallback push store gagal")
        })
    })
}

/// Pastikan `data/vapid.json` ter-generate saat startup.
pub fn init_vapid() {
    let s = store();
    tracing::info!(
        "push: VAPID key siap (public_key={}...)",
        &s.public_key()[..s.public_key().len().min(12)]
    );
}

fn load_or_create_vapid(path: &Path) -> anyhow::Result<(VapidKeypair, SigningKey)> {
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(kp) = serde_json::from_str::<VapidKeypair>(&raw) {
            if let Ok(priv_bytes) = URL_SAFE_NO_PAD.decode(&kp.private_key) {
                if let Ok(sk) = SecretKey::from_slice(&priv_bytes) {
                    let signing = SigningKey::from(&sk);
                    return Ok((kp, signing));
                }
            }
        }
        tracing::warn!("push: {} rusak/invalid, generate ulang VAPID key", path.display());
    }

    let sk = SecretKey::random(&mut OsRng);
    let pk_point = EncodedPoint::from(sk.public_key());
    let priv_b64 = URL_SAFE_NO_PAD.encode(sk.to_bytes());
    let pub_b64 = URL_SAFE_NO_PAD.encode(pk_point.as_bytes());
    let kp = VapidKeypair {
        public_key: pub_b64,
        private_key: priv_b64,
    };
    write_json_atomic(path, &kp)?;
    let signing = SigningKey::from(&sk);
    Ok((kp, signing))
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let raw = serde_json::to_vec_pretty(value)?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp, &raw)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Cek apakah `utc_secs` berada di dalam jam tenang (WIB / UTC+7).
/// Jika `start == end`, jam tenang dianggap mati (`false`).
pub fn is_quiet_hour(utc_secs: i64, start_hour: u8, end_hour: u8) -> bool {
    if start_hour == end_hour {
        return false;
    }
    let wib_secs = utc_secs.saturating_add(WIB_OFFSET_SECS);
    let hour = ((wib_secs.rem_euclid(86_400)) / 3600) as u8;
    if start_hour < end_hour {
        hour >= start_hour && hour < end_hour
    } else {
        // Rentang melewati tengah malam, mis. 23..7
        hour >= start_hour || hour < end_hour
    }
}

/// Ekstrak origin `scheme://host[:port]` dari URL endpoint Web Push untuk `aud` JWT.
pub fn audience_from_endpoint(endpoint: &str) -> anyhow::Result<String> {
    let url = reqwest::Url::parse(endpoint)?;
    let scheme = url.scheme();
    let host = url
        .host_str()
        .ok_or_else(|| anyhow::anyhow!("endpoint tanpa host"))?;
    match url.port() {
        Some(port) => Ok(format!("{scheme}://{host}:{port}")),
        None => Ok(format!("{scheme}://{host}")),
    }
}

/// Bangun JWT VAPID (`ES256`) sesuai RFC 8292.
pub fn build_vapid_jwt(
    signing_key: &SigningKey,
    audience: &str,
    now_secs: u64,
) -> anyhow::Result<String> {
    let header_b64 = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = json!({
        "aud": audience,
        "exp": now_secs + 12 * 3600,
        "sub": "mailto:admin@komiku.local"
    });
    let claims_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims)?);
    let signing_input = format!("{header_b64}.{claims_b64}");
    let sig: Signature = signing_key.sign(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes());
    Ok(format!("{signing_input}.{sig_b64}"))
}

/// Enkripsi payload Web Push menggunakan RFC 8291 (`aes128gcm`) pure Rust.
pub fn encrypt_webpush_payload(
    p256dh_b64: &str,
    auth_b64: &str,
    payload: &[u8],
) -> anyhow::Result<Vec<u8>> {
    let ua_pub_bytes = URL_SAFE_NO_PAD
        .decode(p256dh_b64.trim())
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(p256dh_b64.trim()))?;
    let auth_bytes = URL_SAFE_NO_PAD
        .decode(auth_b64.trim())
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(auth_b64.trim()))?;
    if auth_bytes.len() != 16 {
        anyhow::bail!("auth secret harus 16 byte, dapat {}", auth_bytes.len());
    }

    let ua_pub = PublicKey::from_sec1_bytes(&ua_pub_bytes)
        .map_err(|e| anyhow::anyhow!("p256dh invalid: {e}"))?;
    let ua_point = EncodedPoint::from(ua_pub);
    let ua_uncompressed = ua_point.as_bytes();
    if ua_uncompressed.len() != 65 {
        anyhow::bail!("p256dh harus uncompressed 65 byte");
    }

    let as_secret = EphemeralSecret::random(&mut OsRng);
    let as_point = EncodedPoint::from(as_secret.public_key());
    let as_uncompressed = as_point.as_bytes();

    let shared = as_secret.diffie_hellman(&ua_pub);

    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);

    // IKM = HKDF-SHA256(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, len=32)
    let prk_key = Hkdf::<Sha256>::new(Some(&auth_bytes), shared.raw_secret_bytes());
    let mut key_info = Vec::with_capacity(14 + 65 + 65);
    key_info.extend_from_slice(b"WebPush: info\x00");
    key_info.extend_from_slice(ua_uncompressed);
    key_info.extend_from_slice(as_uncompressed);
    let mut ikm = [0u8; 32];
    prk_key
        .expand(&key_info, &mut ikm)
        .map_err(|e| anyhow::anyhow!("hkdf expand ikm gagal: {e}"))?;

    // PRK = HKDF-SHA256(salt=salt, ikm=ikm)
    let prk = Hkdf::<Sha256>::new(Some(&salt), &ikm);
    let mut cek = [0u8; 16];
    prk.expand(b"Content-Encoding: aes128gcm\x00", &mut cek)
        .map_err(|e| anyhow::anyhow!("hkdf expand cek gagal: {e}"))?;
    let mut nonce_bytes = [0u8; 12];
    prk.expand(b"Content-Encoding: nonce\x00", &mut nonce_bytes)
        .map_err(|e| anyhow::anyhow!("hkdf expand nonce gagal: {e}"))?;

    // Padding RFC 8188: payload || 0x02 (last record delimiter)
    let mut plaintext = Vec::with_capacity(payload.len() + 1);
    plaintext.extend_from_slice(payload);
    plaintext.push(0x02);

    let cipher = Aes128Gcm::new_from_slice(&cek)
        .map_err(|e| anyhow::anyhow!("aes128gcm init gagal: {e}"))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_slice())
        .map_err(|e| anyhow::anyhow!("aes128gcm encrypt gagal: {e}"))?;

    // Header RFC 8188: salt (16) || rs (4 BE) || idlen (1 = 65) || keyid (65) || ciphertext
    let mut out = Vec::with_capacity(16 + 4 + 1 + 65 + ciphertext.len());
    out.extend_from_slice(&salt);
    out.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    out.push(as_uncompressed.len() as u8);
    out.extend_from_slice(as_uncompressed);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Kirim Web Push untuk notifikasi baru satu akun (menghormati `enabled` & jam tenang WIB).
/// Subscription yang balas 404/410 Gone otomatis dihapus.
pub async fn send_notifications(username: &str, notifs: &[PushNotifPayload]) {
    if notifs.is_empty() {
        return;
    }
    let st_arc = Arc::clone(store());
    let (settings, subs) = {
        let _g = st_arc.lock.lock().await;
        let user_st = st_arc.read_user_state(username);
        (user_st.settings, user_st.subscriptions)
    };
    if !settings.enabled || subs.is_empty() {
        return;
    }
    let now = now_secs();
    if is_quiet_hour(now, settings.quiet_start_hour, settings.quiet_end_hour) {
        tracing::debug!("push: akun {username} sedang jam tenang, lewati kirim");
        return;
    }

    let mut gone_endpoints: Vec<String> = Vec::new();
    for notif in notifs {
        let body_text = if notif.harvest {
            let count = notif.unread_chapters.unwrap_or(1);
            format!("{count} chapter baru siap dipanen (terbaru Ch. {})", notif.chapter)
        } else {
            format!("Chapter {} sudah rilis", notif.chapter)
        };
        let target_url = if notif.harvest {
            format!("/manga/{}", notif.handle)
        } else {
            format!("/baca/{}/{}", notif.handle, notif.chapter)
        };
        let payload_json = json!({
            "title": notif.title,
            "body": body_text,
            "url": target_url,
            "title_key": notif.title_key,
            "chapter": notif.chapter,
            "kind": if notif.harvest { "harvest" } else { "update" },
            "harvest": notif.harvest,
            "unread_chapters": notif.unread_chapters,
        });
        let Ok(payload_bytes) = serde_json::to_vec(&payload_json) else {
            continue;
        };

        for sub in &subs {
            if gone_endpoints.contains(&sub.endpoint) {
                continue;
            }
            let Ok(aud) = audience_from_endpoint(&sub.endpoint) else {
                continue;
            };
            let Ok(jwt) = build_vapid_jwt(&st_arc.signing_key, &aud, now.max(0) as u64) else {
                continue;
            };
            let Ok(encrypted) =
                encrypt_webpush_payload(&sub.keys.p256dh, &sub.keys.auth, &payload_bytes)
            else {
                tracing::warn!("push: gagal enkripsi payload untuk {username}");
                continue;
            };
            let auth_header = format!("vapid t={jwt}, k={}", st_arc.public_key());
            match st_arc
                .http
                .post(&sub.endpoint)
                .header("Authorization", auth_header)
                .header("Content-Encoding", "aes128gcm")
                .header("Content-Type", "application/octet-stream")
                .header("TTL", "86400")
                .body(encrypted)
                .send()
                .await
            {
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    if code == 404 || code == 410 {
                        tracing::info!(
                            "push: subscription {username} balas {code}, hapus {}",
                            sub.endpoint
                        );
                        gone_endpoints.push(sub.endpoint.clone());
                    } else if !resp.status().is_success() {
                        tracing::warn!("push: endpoint balas HTTP {code} untuk {username}");
                    }
                }
                Err(e) => {
                    tracing::warn!("push: gagal kirim ke endpoint ({username}): {e}");
                }
            }
        }
    }

    if !gone_endpoints.is_empty() {
        let _g = st_arc.lock.lock().await;
        let mut user_st = st_arc.read_user_state(username);
        user_st
            .subscriptions
            .retain(|s| !gone_endpoints.contains(&s.endpoint));
        if let Err(e) = st_arc.write_user_state(username, &user_st) {
            tracing::warn!("push: gagal hapus subscription mati ({username}): {e:#}");
        }
    }
}

// ------------------------------------------------------------------ handlers

#[derive(Deserialize)]
struct SubscribeReq {
    endpoint: String,
    keys: PushKeys,
}

#[derive(Deserialize)]
struct UnsubscribeReq {
    endpoint: String,
}

#[derive(Deserialize)]
struct PutSettingsReq {
    enabled: bool,
    quiet_start_hour: u8,
    quiet_end_hour: u8,
}

async fn get_vapid_key(AxumState(st): AxumState<Arc<PushStore>>) -> Res<Value> {
    Ok(Json(json!({ "public_key": st.public_key() })))
}

async fn subscribe(
    AxumState(st): AxumState<Arc<PushStore>>,
    headers: HeaderMap,
    Json(req): Json<SubscribeReq>,
) -> Res<Value> {
    let username = require_user(&headers)?;
    let endpoint = req.endpoint.trim().to_string();
    if endpoint.is_empty() || !endpoint.starts_with("https://") {
        return Err(AppError::bad_request("endpoint push harus URL https:// valid"));
    }
    if req.keys.p256dh.trim().is_empty() || req.keys.auth.trim().is_empty() {
        return Err(AppError::bad_request("keys p256dh dan auth wajib diisi"));
    }

    let _g = st.lock.lock().await;
    let mut user_st = st.read_user_state(&username);
    if let Some(ex) = user_st
        .subscriptions
        .iter_mut()
        .find(|s| s.endpoint == endpoint)
    {
        ex.keys = req.keys;
    } else {
        user_st.subscriptions.push(PushSubscription {
            endpoint,
            keys: req.keys,
            created_at: now_millis(),
        });
    }
    let count = user_st.subscriptions.len();
    st.write_user_state(&username, &user_st)
        .map_err(|e| AppError::internal(format!("gagal simpan subscription: {e:#}")))?;
    Ok(Json(json!({ "ok": true, "count": count })))
}

async fn unsubscribe(
    AxumState(st): AxumState<Arc<PushStore>>,
    headers: HeaderMap,
    Json(req): Json<UnsubscribeReq>,
) -> Res<Value> {
    let username = require_user(&headers)?;
    let endpoint = req.endpoint.trim();
    let _g = st.lock.lock().await;
    let mut user_st = st.read_user_state(&username);
    let before = user_st.subscriptions.len();
    user_st.subscriptions.retain(|s| s.endpoint != endpoint);
    let removed = user_st.subscriptions.len() != before;
    if removed {
        st.write_user_state(&username, &user_st)
            .map_err(|e| AppError::internal(format!("gagal hapus subscription: {e:#}")))?;
    }
    Ok(Json(json!({ "ok": true, "removed": removed })))
}

async fn get_settings(
    AxumState(st): AxumState<Arc<PushStore>>,
    headers: HeaderMap,
) -> Res<Value> {
    let username = require_user(&headers)?;
    let _g = st.lock.lock().await;
    let user_st = st.read_user_state(&username);
    Ok(Json(json!(user_st.settings)))
}

async fn put_settings(
    AxumState(st): AxumState<Arc<PushStore>>,
    headers: HeaderMap,
    Json(req): Json<PutSettingsReq>,
) -> Res<Value> {
    let username = require_user(&headers)?;
    if req.quiet_start_hour > 23 || req.quiet_end_hour > 23 {
        return Err(AppError::bad_request("jam tenang harus di rentang 0..=23"));
    }
    let _g = st.lock.lock().await;
    let mut user_st = st.read_user_state(&username);
    user_st.settings = PushSettings {
        enabled: req.enabled,
        quiet_start_hour: req.quiet_start_hour,
        quiet_end_hour: req.quiet_end_hour,
    };
    st.write_user_state(&username, &user_st)
        .map_err(|e| AppError::internal(format!("gagal simpan pengaturan push: {e:#}")))?;
    Ok(Json(json!({
        "ok": true,
        "enabled": user_st.settings.enabled,
        "quiet_start_hour": user_st.settings.quiet_start_hour,
        "quiet_end_hour": user_st.settings.quiet_end_hour,
    })))
}

pub fn push_routes() -> Router {
    let st = Arc::clone(store());
    Router::new()
        .route("/api/push/vapid-key", get(get_vapid_key))
        .route("/api/push/subscribe", post(subscribe))
        .route("/api/push/unsubscribe", post(unsubscribe))
        .route("/api/push/settings", get(get_settings).put(put_settings))
        .layer(tower_http::cors::CorsLayer::permissive())
        .with_state(st)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vapid_keypair_auto_generated_and_persisted() {
        let dir = std::env::temp_dir().join(format!("komiku-vapid-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let st1 = PushStore::open(&dir).expect("open 1");
        let pk1 = st1.public_key().to_string();
        assert!(!pk1.is_empty());
        assert!(dir.join("vapid.json").is_file());

        // Re-open harus memuat kunci yang sama dari disk
        let st2 = PushStore::open(&dir).expect("open 2");
        assert_eq!(st2.public_key(), pk1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn quiet_hours_wib_wrap_around() {
        // Default 23..7 WIB: 16:00 UTC = 23:00 WIB (quiet), 23:59 UTC = 06:59 WIB (quiet), 00:00 UTC = 07:00 WIB (not quiet)
        let utc_1600 = 16 * 3600; // 23:00 WIB
        let utc_2330 = 23 * 3600 + 1800; // 06:30 WIB
        let utc_0000 = 0; // 07:00 WIB
        let utc_1500 = 15 * 3600; // 22:00 WIB

        assert!(is_quiet_hour(utc_1600, 23, 7));
        assert!(is_quiet_hour(utc_2330, 23, 7));
        assert!(!is_quiet_hour(utc_0000, 23, 7));
        assert!(!is_quiet_hour(utc_1500, 23, 7));
        assert!(!is_quiet_hour(utc_1600, 23, 23)); // sama = mati
    }

    #[test]
    fn webpush_encrypt_and_vapid_jwt_succeed() {
        let ua_sk = SecretKey::random(&mut OsRng);
        let ua_pk = EncodedPoint::from(ua_sk.public_key());
        let p256dh = URL_SAFE_NO_PAD.encode(ua_pk.as_bytes());
        let auth = URL_SAFE_NO_PAD.encode([7u8; 16]);

        let encrypted = encrypt_webpush_payload(&p256dh, &auth, br#"{"title":"Test"}"#)
            .expect("enkripsi RFC 8291 harus berhasil");
        // Header 16 (salt) + 4 (rs) + 1 (idlen=65) + 65 (keyid) = 86 byte + ciphertext
        assert!(encrypted.len() > 86);
        assert_eq!(encrypted[20], 65);

        let dir = std::env::temp_dir().join(format!("komiku-vapid-jwt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let st = PushStore::open(&dir).expect("open");
        let aud = audience_from_endpoint("https://fcm.googleapis.com/fcm/send/abc").unwrap();
        assert_eq!(aud, "https://fcm.googleapis.com");
        let jwt = build_vapid_jwt(&st.signing_key, &aud, 1_700_000_000).unwrap();
        assert_eq!(jwt.split('.').count(), 3);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
