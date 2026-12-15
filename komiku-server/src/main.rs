//! komiku-server — proxy API Komiku+ untuk komiku-web.
//!
//! Backend bertugas: generate header keamanan, dekripsi payload, cache
//! katalog, normalisasi bentuk JSON, DAN proxy gambar ber-resize (`/img`).
//!
//! Proxy gambar sengaja ada: byte gambar adalah yang user rasakan saat membaca
//! di koneksi jelek (1 chapter 5,4 MB). CDN sumber tidak bisa resize, jadi
//! decode→resize→WebP dilakukan di sini dan hasilnya di-cache di disk.

mod api;
mod crypto;
mod debugnet;
mod downloads;
mod hosts;
mod img;
mod notif;
mod pdf;
mod progress;
mod push;
mod read;
mod resilience;
mod routes;
mod unified;
mod user;

use routes::AppState;
use std::future::Future;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Duration, Instant};
// Diperlukan untuk memanggil `.call(req)` pada Service/ServeDir di bawah.

/// Hasil discovery `dist.previous*` yang dipakai bersama antar request.
///
/// Deploy bisa membuat/menghapus direktori `dist.previous*` tanpa restart, tapi
/// mengecek `is_dir()` tiga kali per request (sayangnya syscall blocking)
/// tidak perlu — TTL pendek sudah cukup untuk menangkap deploy berikutnya.
#[derive(Debug)]
struct PreviousRootCache {
    checked_at: Instant,
    roots: Vec<std::path::PathBuf>,
}

static PREVIOUS_ROOTS: Mutex<Option<PreviousRootCache>> = Mutex::new(None);
const PREVIOUS_ROOTS_TTL: Duration = Duration::from_secs(5);

fn previous_dist_roots_cached(dist: &std::path::Path) -> Vec<std::path::PathBuf> {
    let key = dist.to_path_buf();
    if let Ok(guard) = PREVIOUS_ROOTS.lock() {
        if let Some(cached) = guard.as_ref() {
            if cached.checked_at.elapsed() < PREVIOUS_ROOTS_TTL && cached.roots.first().is_some_and(|p| p.parent() == key.parent()) {
                return cached.roots.clone();
            }
        }
    }
    let roots = previous_dist_roots(dist);
    if let Ok(mut guard) = PREVIOUS_ROOTS.lock() {
        *guard = Some(PreviousRootCache { checked_at: Instant::now(), roots: roots.clone() });
    }
    roots
}

fn main() -> anyhow::Result<()> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(run());
    // Bound the runtime's wait for blocking workers after the HTTP drain ends.
    runtime.shutdown_timeout(Duration::from_secs(1));
    result
}

async fn run() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            std::env::var("RUST_LOG")
                .unwrap_or_else(|_| "komiku_server=info,tower_http=info".into()),
        )
        .init();

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8788);

    // Serve dir frontend hanya diaktifkan kalau build-nya sudah ada (release build).
    // Saat dev, Vite mem-proxy /api ke port ini.
    //
    // ServeDir bawaan TIDAK melakukan SPA rewrite: request /manga/6426 yang tak ada
    // sebagai file akan 404, padahal itu route React Router. Karena itu fallback ini
    // membaca file langsung dari disk — aset dari path-nya, selain itu index.html.
    let dist = std::path::Path::new("../komiku-web/dist");
    let state = Arc::new(AppState::new());
    // Warm-up feed latest/popular + health saat startup. Cache cold 2-5s,
    // panaskan sekali supaya request pertama user adalah cache hit. Di-spawn
    // non-blocking sebelum serve agar server langsung menerima koneksi dalam ~ms.
    let state_warm = state.unified.clone();
    tokio::spawn(async move { unified::warm_up(state_warm).await });
    // Warm-up homepage memakai jalur yang SAMA dengan handler (homepage_payload)
    // supaya pengunjung pertama setelah restart tidak membayar 0,75–0,88 s.
    tokio::spawn(async move {
        let t = std::time::Instant::now();
        match routes::homepage_payload().await {
            Ok((_, n)) => {
                tracing::info!("warm-up homepage: {n} seksi dalam {:?}", t.elapsed());
            }
            Err(e) => tracing::warn!("warm-up homepage gagal: {e:?}"),
        }
    });
    let app = routes::router(state.clone());
    // Route notif favorit lintas sumber (mirror unified::unified_routes()).
    // Aggregator BERSAMA dari UnifiedState: scan notifikasi dan request user
    // memakai satu set circuit breaker ResilientSource yang sama.
    let app = app.merge(notif::notif_routes(state.unified.shared_aggregator()));
    // Self-hosted VAPID Web Push: auto-generate data/vapid.json + background checker.
    push::init_vapid();
    notif::spawn_background_checker(state.unified.shared_aggregator());
    let app = app.merge(push::push_routes());
    // Akun (username-only) + posisi baca per-akun. Sama-sama stateless.
    let app = app.merge(user::user_routes());
    let app = app.merge(progress::progress_routes());
    // State "sudah dibaca" per akun (chapter yang pernah dibuka) — union,
    // supaya push dari device lain tidak menimpa mark chapter lain.
    let app = app.merge(read::read_routes());
    let app = if dist.is_dir() {
        let unified_for_fallback = state.unified.clone();
        app.fallback_service(tower::service_fn(
            move |req: axum::http::Request<axum::body::Body>| {
                let dist = dist.to_path_buf();
                let unified = unified_for_fallback.clone();
                async move {
                    // `dist.previous*` di-refresh tiap 5 detik, bukan tiap request:
                    // deploy tetap terdeteksi tanpa tiga syscall `is_dir()` per hit.
                    let previous_dists = previous_dist_roots_cached(&dist);
                    Ok::<_, std::convert::Infallible>(
                        spa_fallback(&dist, &previous_dists, unified, req).await,
                    )
                }
            },
        ))
    } else {
        app
    };
    // Kompresi Brotli + gzip untuk SEMUA respons (API JSON + aset statis SPA).
    // Dipasang PALING LUAR, setelah fallback, supaya aset hasil `spa_fallback`
    // ikut terkompresi — bukan cuma route API. CompressionLayer menegosiasi
    // `br` untuk browser modern dengan fallback `gzip`, dan otomatis:
    //   - menambah `Vary: Accept-Encoding` pada respons yang dikompres,
    //   - melewati (identity) respons yang sudah ter-encode, respons `206
    //     Content-Range`, `text/event-stream` (SSE), `image/*`, dan body
    //     < 32 byte — jadi SSE streaming & gambar tidak pernah dirusak.
    // Client tanpa `Accept-Encoding` (curl polos, bot) menerima body apa
    // adanya, jadi tidak ada regresi untuk konsumen non-browser.
    let app = app.layer(tower_http::compression::CompressionLayer::new());

    // Fail-fast (P0-1): cek direktori unduhan SAAT BOOT, bukan saat user
    // pertama menekan "Unduh PDF". Server sengaja tetap jalan (fitur baca
    // tidak boleh mati karena disk unduhan), tapi log ini harus langsung
    // menunjuk penyebabnya; endpoint unduhan lalu membalas 500 yang jelas —
    // BUKAN 502 "sumber lambat" yang menyesatkan.
    if let Err(e) = unified::init_download_store(&state.unified) {
        tracing::error!("direktori unduhan TIDAK siap - unduhan PDF akan gagal 500: {e:#}");
    }

    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
    tracing::info!("komiku-server di http://localhost:{port}");
    if dist.is_dir() {
        tracing::info!("juga menyajikan frontend dari {}", dist.display());
    }

    // Bind IPv6 pendamping (best-effort) supaya koneksi `localhost` -> [::1]
    // di Windows tidak membayar penalti TCP SYN timeout ~2 detik.
    let v6_listener = match tokio::net::TcpListener::bind((std::net::Ipv6Addr::UNSPECIFIED, port)).await {
        Ok(l) => Some(l),
        Err(_) => tokio::net::TcpListener::bind((std::net::Ipv6Addr::LOCALHOST, port)).await.ok(),
    };
    serve_until_shutdown(
        listener,
        v6_listener,
        app,
        &state,
        shutdown_signal(),
        Duration::from_secs(10),
    )
    .await?;
    Ok(())
}

async fn shutdown_signal() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};

        let mut terminate = signal(SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await
}

async fn serve_until_shutdown(
    ipv4: tokio::net::TcpListener,
    ipv6: Option<tokio::net::TcpListener>,
    app: axum::Router,
    state: &AppState,
    signal: impl Future<Output = std::io::Result<()>>,
    drain_timeout: Duration,
) -> std::io::Result<()> {
    let (shutdown, mut shutdown_v4) = tokio::sync::watch::channel(());
    let mut shutdown_v6 = shutdown_v4.clone();
    let serve_both = async {
        let app_v4 = app.clone();
        let serve_v4 = async {
            axum::serve(ipv4, app_v4)
                .with_graceful_shutdown(async move {
                    let _ = shutdown_v4.changed().await;
                })
                .await
        };
        let serve_v6 = async {
            if let Some(listener) = ipv6 {
                axum::serve(listener, app)
                    .with_graceful_shutdown(async move {
                        let _ = shutdown_v6.changed().await;
                    })
                    .await?;
            }
            Ok(())
        };
        tokio::try_join!(serve_v4, serve_v6).map(|_| ())
    };
    tokio::pin!(serve_both);
    tokio::select! {
        result = signal => result?,
        result = &mut serve_both => return result,
    }

    state.set_draining(true);
    tracing::info!("Starting graceful shutdown");
    // Closing the watch channel releases both shutdown futures.
    drop(shutdown);
    match tokio::time::timeout(drain_timeout, serve_both).await {
        Ok(result) => {
            result?;
            tracing::info!("Graceful shutdown complete");
        }
        Err(_) => tracing::warn!(?drain_timeout, "Graceful shutdown timed out; exiting"),
    }
    Ok(())
}

fn previous_dist_roots(dist: &std::path::Path) -> Vec<std::path::PathBuf> {
    dist.parent()
        .map(|parent| {
            [".previous", ".previous.1", ".previous.2"]
                .iter()
                .map(|suffix| parent.join(format!("dist{suffix}")))
                .filter(|path| path.is_dir())
                .collect()
        })
        .unwrap_or_default()
}

/// Cache-Control untuk file statis SPA. Aset ber-hash dan font self-hosted
/// immutable; ikon/logo di-cache seminggu dengan SWR; dokumen shell no-cache.
fn static_cache_policy(path: &str) -> &'static str {
    if path.starts_with("assets/") || path.starts_with("fonts/") {
        "public, max-age=31536000, immutable"
    } else if path.starts_with("icons/")
        || matches!(
            path,
            "favicon.png"
                | "icons.svg"
                | "logo-komik-hub.png"
                | "logo-komik-hub-192.png"
                | "logo-komik-hub-512.png"
        )
        || path.starts_with("logo-komik-hub-")
    {
        "public, max-age=604800, stale-while-revalidate=86400"
    } else {
        "no-cache"
    }
}

/// Cocokkan `If-None-Match` dengan ETag (weak `W/` prefix, comma list, `*`).
fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    fn normalize(s: &str) -> &str {
        s.trim().strip_prefix("W/").unwrap_or(s.trim()).trim_matches('"')
    }
    let e = normalize(etag);
    if_none_match
        .split(',')
        .any(|part| part.trim() == "*" || normalize(part) == e)
}

/// Sajikan file dari `dist`: aset sesuai path, selain itu `index.html`
/// supaya React Router (dan refresh langsung di /manga/:id) tetap jalan.
async fn spa_fallback(
    dist: &std::path::Path,
    previous_dists: &[std::path::PathBuf],
    unified: Arc<unified::UnifiedState>,
    req: axum::http::Request<axum::body::Body>,
) -> axum::response::Response {
    use axum::body::Body;
    use axum::http::{header, StatusCode};

    let path = req.uri().path().trim_start_matches('/').to_string();
    // Speculative warm-up: saat HTML reader/maraton dikirim, chapter API yang
    // sama mulai dihitung SEKETIKA di background (single-flight via chapter_gates
    // + cache yang sama dengan request browser). Upstream + Panel 0..2 overlap
    // dengan pengiriman HTML lewat Tunnel. Hanya untuk handle 'sumber:id'
    // (mengandung ':') — rute legacy /baca/:id tidak perlu.
    {
        let seg: Vec<&str> = path.split('/').collect();
        if seg.len() == 3 && (seg[0] == "baca" || seg[0] == "maraton") {
            if let (Ok(h), Ok(n)) = (
                percent_encoding::percent_decode_str(seg[1]).decode_utf8(),
                percent_encoding::percent_decode_str(seg[2]).decode_utf8(),
            ) {
                if h.contains(':') && !n.is_empty() {
                    unified::speculative_warm_chapter(unified, h.into_owned(), n.into_owned());
                }
            }
        }
    }
    let last = path.rsplit('/').next().unwrap_or_default();
    if path.split('/').any(|segment| segment == "..") {
        return axum::response::Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(Body::from("forbidden"))
            .unwrap();
    }
    // Ekstensi NYATA, bukan "segmen mengandung titik": nomor chapter BERTITIK
    // ("1.5", "179.6", "00.1") juga mengandung '.'. Kalau tiap segmen bertitik
    // dianggap aset, route React Router /baca/:handle/:number jadi 404 saat
    // di-refresh atau dibuka via deep-link (server mencari dist/1.5 yang tak
    // pernah ada). Daftar ini = ekstensi yang benar-benar keluar dari build.
    let is_asset = last.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "html"
                | "js"
                | "mjs"
                | "css"
                | "json"
                | "svg"
                | "png"
                | "jpg"
                | "jpeg"
                | "webp"
                | "ico"
                | "woff"
                | "woff2"
                | "ttf"
                | "otf"
                | "map"
                | "webmanifest"
        )
    });
    let relative = if is_asset {
        std::path::PathBuf::from(&path)
    } else {
        std::path::PathBuf::from("index.html")
    };
    let mut roots = Vec::with_capacity(previous_dists.len() + 1);
    roots.push(dist);
    roots.extend(previous_dists.iter().map(std::path::PathBuf::as_path));

    // Cegah path traversal (../../etc/passwd): URL harus berupa path relatif
    // yang tidak naik ke atas. Kanonicalisasi lalu pastikan file masih berada
    // di dalam root yang diizinkan sebelum dibaca.
    if relative
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return axum::response::Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(Body::from("forbidden"))
            .unwrap();
    }

    for root in roots {
        let file = root.join(&relative);
        let Ok(resolved) = file.canonicalize() else {
            continue;
        };
        let Ok(canonical_root) = root.canonicalize() else {
            continue;
        };
        if !resolved.starts_with(&canonical_root) {
            return axum::response::Response::builder()
                .status(StatusCode::FORBIDDEN)
                .body(Body::from("forbidden"))
                .unwrap();
        }
        let Ok(bytes) = tokio::fs::read(&resolved).await else {
            continue;
        };
        let mime = match resolved.extension().and_then(|e| e.to_str()) {
            Some("html") => "text/html; charset=utf-8",
            Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("json") => "application/json",
            Some("webmanifest") => "application/manifest+json",
            Some("svg") => "image/svg+xml",
            Some("png") => "image/png",
            Some("jpg") | Some("jpeg") => "image/jpeg",
            Some("webp") => "image/webp",
            Some("avif") => "image/avif",
            Some("ico") => "image/x-icon",
            Some("woff2") => "font/woff2",
            Some("woff") => "font/woff",
            Some("ttf") => "font/ttf",
            Some("otf") => "font/otf",
            _ => "application/octet-stream",
        };
        let cache = static_cache_policy(&path);
        // ETag deterministik dari isi + metadata. Hash konten dipakai supaya
        // ETag stabil walau mtime berubah saat deploy tanpa isi berubah.
        let mut hasher = std::hash::DefaultHasher::new();
        std::hash::Hash::hash(&bytes, &mut hasher);
        let etag = format!("\"{:x}-{:x}\"", bytes.len(), std::hash::Hasher::finish(&hasher));
        let if_none_match = req
            .headers()
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        if etag_matches(if_none_match, &etag) {
            return axum::response::Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(header::ETAG, &etag)
                .header(header::CACHE_CONTROL, cache)
                .body(Body::empty())
                .unwrap();
        }
        return axum::response::Response::builder()
            .header(header::CONTENT_TYPE, mime)
            .header(header::CACHE_CONTROL, cache)
            .header(header::ETAG, &etag)
            .body(Body::from(bytes))
            .unwrap();
    }

    axum::response::Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(Body::from("not found"))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::{etag_matches, previous_dist_roots, spa_fallback, static_cache_policy};
    use crate::unified::UnifiedState;
    use std::sync::Arc;
    use axum::body::Body;
    use axum::http::{header, Request, StatusCode};
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

    #[tokio::test]
    async fn shutdown_closes_both_listeners_and_bounds_stalled_requests() {
        use std::time::{Duration, Instant};
        use tokio::{
            net::TcpListener,
            sync::{oneshot, Notify},
        };

        for stall in [false, true] {
            let ipv4 = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
                .await
                .unwrap();
            let ipv6 = TcpListener::bind((std::net::Ipv6Addr::LOCALHOST, 0)).await.ok();
            let addr_v4 = ipv4.local_addr().unwrap();
            let addr_v6 = ipv6.as_ref().map(|listener| listener.local_addr().unwrap());
            let started = Arc::new(Notify::new());
            let app = axum::Router::new()
                .route("/", axum::routing::get(|| async { "ok" }))
                .route("/stall", axum::routing::get({
                    let started = started.clone();
                    move || async move {
                        started.notify_one();
                        std::future::pending::<()>().await;
                    }
                }));
            let (stop, signal) = oneshot::channel();
            let drain_timeout = if stall {
                Duration::from_millis(50)
            } else {
                Duration::from_secs(5)
            };
            let server = tokio::spawn(async move {
                let state = crate::routes::AppState::new();
                super::serve_until_shutdown(
                    ipv4,
                    ipv6,
                    app,
                    &state,
                    async {
                        signal.await.unwrap();
                        Ok(())
                    },
                    drain_timeout,
                )
                .await
            });

            let client = reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            for addr in [Some(addr_v4), addr_v6].into_iter().flatten() {
                let res = client.get(format!("http://{addr}/")).send().await.unwrap();
                assert_eq!(res.text().await.unwrap(), "ok");
            }
            let stalled_request = stall.then(|| {
                let client = client.clone();
                tokio::spawn(async move {
                    client.get(format!("http://{addr_v4}/stall")).send().await
                })
            });
            if stall {
                tokio::time::timeout(Duration::from_secs(2), started.notified())
                    .await
                    .unwrap();
            }
            let drain_started = Instant::now();
            stop.send(()).unwrap();
            tokio::time::timeout(Duration::from_secs(2), server)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            for addr in [Some(addr_v4), addr_v6].into_iter().flatten() {
                assert!(tokio::net::TcpStream::connect(addr).await.is_err());
            }
            if let Some(request) = stalled_request {
                assert!(drain_started.elapsed() >= drain_timeout);
                request.abort();
            }
        }
    }

    struct TestTree {
        root: PathBuf,
    }

    impl TestTree {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "komiku-spa-{label}-{}-{nanos}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(root.join("dist/assets")).unwrap();
            Self { root }
        }

        fn dist(&self) -> PathBuf {
            self.root.join("dist")
        }

        fn previous(&self, suffix: &str) -> PathBuf {
            let path = self.root.join(format!("dist{suffix}"));
            fs::create_dir_all(path.join("assets")).unwrap();
            path
        }

        fn write(path: &Path, content: &str) {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(path, content).unwrap();
        }
    }

    impl Drop for TestTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn req(path: &str) -> Request<Body> {
        Request::builder().uri(path).body(Body::empty()).unwrap()
    }

    fn req_with_etag(path: &str, etag: &str) -> Request<Body> {
        Request::builder()
            .uri(path)
            .header(header::IF_NONE_MATCH, etag)
            .body(Body::empty())
            .unwrap()
    }

    async fn body_text(resp: axum::response::Response) -> String {
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[tokio::test]
    async fn existing_asset_is_served_from_dist_with_immutable_cache() {
        let tree = TestTree::new("current-asset");
        let dist = tree.dist();
        TestTree::write(&dist.join("assets/app-abc.js"), "current");

        let resp = spa_fallback(&dist, &[], Arc::new(crate::unified::UnifiedState::new()), req("/assets/app-abc.js")).await;

        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()[header::CACHE_CONTROL],
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            resp.headers()[header::CONTENT_TYPE],
            "text/javascript; charset=utf-8"
        );
        assert_eq!(body_text(resp).await, "current");
    }

    #[tokio::test]
    async fn missing_current_asset_is_served_from_previous_root() {
        let tree = TestTree::new("previous-asset");
        let dist = tree.dist();
        let previous = tree.previous(".previous");
        TestTree::write(&previous.join("assets/app-old.js"), "previous");

        let resp = spa_fallback(&dist, &[previous], Arc::new(crate::unified::UnifiedState::new()), req("/assets/app-old.js")).await;

        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()[header::CACHE_CONTROL],
            "public, max-age=31536000, immutable"
        );
        assert_eq!(body_text(resp).await, "previous");
    }

    #[test]
    fn previous_dist_roots_discovers_only_existing_siblings() {
        let tree = TestTree::new("roots");
        let expected_previous = tree.previous(".previous");
        let expected_previous_2 = tree.previous(".previous.2");
        fs::create_dir_all(tree.root.join("dist.other")).unwrap();

        let roots = previous_dist_roots(&tree.dist());

        assert_eq!(
            roots,
            vec![expected_previous, expected_previous_2],
            "hanya .previous/.previous.1/.previous.2 yang dipertimbangkan"
        );
    }

    #[tokio::test]
    async fn current_dist_wins_over_previous_root() {
        let tree = TestTree::new("precedence");
        let dist = tree.dist();
        let previous = tree.previous(".previous");
        TestTree::write(&dist.join("assets/app-abc.js"), "current");
        TestTree::write(&previous.join("assets/app-abc.js"), "previous");

        let resp = spa_fallback(&dist, &[previous], Arc::new(crate::unified::UnifiedState::new()), req("/assets/app-abc.js")).await;

        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(body_text(resp).await, "current");
    }

    #[tokio::test]
    async fn missing_asset_still_404_when_no_previous_copy() {
        let tree = TestTree::new("missing-asset");
        let dist = tree.dist();
        let previous = tree.previous(".previous");

        let resp = spa_fallback(&dist, &[previous], Arc::new(crate::unified::UnifiedState::new()), req("/assets/missing.js")).await;

        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn traversal_request_is_forbidden() {
        let tree = TestTree::new("traversal");
        let dist = tree.dist();
        TestTree::write(&tree.root.join("secret.txt"), "secret");

        let resp = spa_fallback(&dist, &[], Arc::new(crate::unified::UnifiedState::new()), req("/assets/../../secret.txt")).await;

        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn fonts_are_immutable() {
        let tree = TestTree::new("fonts");
        let dist = tree.dist();
        TestTree::write(&dist.join("fonts/NunitoSans-Regular.woff2"), "font");

        let resp = spa_fallback(&dist, &[], Arc::new(UnifiedState::new()), req("/fonts/NunitoSans-Regular.woff2")).await;

        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()[header::CACHE_CONTROL],
            "public, max-age=31536000, immutable"
        );
        assert_eq!(resp.headers()[header::CONTENT_TYPE], "font/woff2");
    }

    #[tokio::test]
    async fn manifest_has_json_mime() {
        let tree = TestTree::new("manifest");
        let dist = tree.dist();
        TestTree::write(&dist.join("manifest.webmanifest"), "{}");

        let resp = spa_fallback(&dist, &[], Arc::new(UnifiedState::new()), req("/manifest.webmanifest")).await;

        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()[header::CONTENT_TYPE],
            "application/manifest+json"
        );
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-cache");
    }

    #[tokio::test]
    async fn index_and_service_worker_return_304_on_matching_etag() {
        let tree = TestTree::new("etag");
        let dist = tree.dist();
        TestTree::write(&dist.join("index.html"), "<html>index</html>");
        TestTree::write(&dist.join("sw.js"), "self.addEventListener('install',()=>{});");

        for path in ["/index.html", "/sw.js"] {
            let first = spa_fallback(&dist, &[], Arc::new(UnifiedState::new()), req(path)).await;
            assert_eq!(first.status(), StatusCode::OK, "path {path}");
            let etag = first
                .headers()
                .get(header::ETAG)
                .expect("ETag on first response")
                .to_str()
                .unwrap()
                .to_string();
            assert!(etag.starts_with('"') && etag.ends_with('"'), "path {path}");

            // Weak prefix + comma list must still match.
            let weak = format!("\"other\", W/{etag}");
            let second = spa_fallback(&dist, &[], Arc::new(UnifiedState::new()), req_with_etag(path, &weak)).await;
            assert_eq!(second.status(), StatusCode::NOT_MODIFIED, "path {path}");
            assert_eq!(second.headers()[header::ETAG], etag, "path {path}");
            assert_eq!(second.headers()[header::CACHE_CONTROL], "no-cache", "path {path}");
            assert_eq!(body_text(second).await, "", "empty 304 body");
        }
    }

    #[test]
    fn cache_policies_and_etag_matching() {
        assert_eq!(
            static_cache_policy("assets/app-abc.js"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            static_cache_policy("favicon.png"),
            "public, max-age=604800, stale-while-revalidate=86400"
        );
        assert_eq!(static_cache_policy("index.html"), "no-cache");
        assert_eq!(static_cache_policy("sw.js"), "no-cache");
        assert!(etag_matches("\"abc\"", "\"abc\""));
        assert!(etag_matches("W/\"abc\", \"def\"", "\"abc\""));
        assert!(etag_matches("*", "\"abc\""));
        assert!(!etag_matches("\"def\"", "\"abc\""));
    }

    #[tokio::test]
    async fn index_and_deep_links_are_served_with_no_cache() {
        let tree = TestTree::new("index");
        let dist = tree.dist();
        TestTree::write(&dist.join("index.html"), "index");

        for path in ["/", "/manga/6426", "/baca/handle/1.5"] {
            let resp = spa_fallback(&dist, &[], Arc::new(crate::unified::UnifiedState::new()), req(path)).await;
            assert_eq!(resp.status(), StatusCode::OK, "path {path}");
            assert_eq!(
                resp.headers()[header::CACHE_CONTROL],
                "no-cache",
                "path {path}"
            );
            assert_eq!(body_text(resp).await, "index", "path {path}");
        }
    }
}
