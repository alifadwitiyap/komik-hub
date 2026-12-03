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
use std::sync::Arc;
// Diperlukan untuk memanggil `.call(req)` pada Service/ServeDir di bawah.

#[tokio::main]
async fn main() -> anyhow::Result<()> {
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
    let previous_dists = previous_dist_roots(dist);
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
        let dist = dist.to_path_buf();
        let unified_for_fallback = state.unified.clone();
        app.fallback_service(tower::service_fn(
            move |req: axum::http::Request<axum::body::Body>| {
                let dist = dist.clone();
                let unified = unified_for_fallback.clone();
                async move {
                    // Hitung ulang per request: deploy bisa membuat/menghapus
                    // `dist.previous*` tanpa restart server yang sedang jalan.
                    let previous_dists = previous_dist_roots(&dist);
                    Ok::<_, std::convert::Infallible>(
                        spa_fallback(&dist, &previous_dists, unified, req).await,
                    )
                }
            },
        ))
    } else {
        app
    };
    // Kompresi gzip untuk SEMUA respons (API JSON + aset statis SPA).
    // Dipasang PALING LUAR, setelah fallback, supaya aset hasil `spa_fallback`
    // ikut terkompresi — bukan cuma route API. Hanya gzip yang aktif (fitur
    // `compression-gzip`), dan tower-http otomatis:
    //   - menambah `Vary: Accept-Encoding` pada respons yang dikompres,
    //   - melewati (identity) respons yang sudah ter-encode, respons `206
    //     Content-Range`, `text/event-stream` (SSE), `image/*`, dan body
    //     < 32 byte — jadi SSE streaming & gambar tidak pernah dirusak.
    // Client tanpa `Accept-Encoding: gzip` (curl polos, bot) menerima body
    // apa adanya, jadi tidak ada regresi untuk konsumen non-browser.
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
    if let Some(v6) = v6_listener {
        let app_v6 = app.clone();
        tokio::spawn(async move {
            if let Err(e) = axum::serve(v6, app_v6).await {
                tracing::warn!("listener IPv6 berhenti: {e}");
            }
        });
    }

    axum::serve(listener, app).await?;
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
            Some("js") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("json") => "application/json",
            Some("svg") => "image/svg+xml",
            Some("png") => "image/png",
            Some("jpg") | Some("jpeg") => "image/jpeg",
            Some("webp") => "image/webp",
            Some("ico") => "image/x-icon",
            Some("woff2") => "font/woff2",
            _ => "application/octet-stream",
        };
        let cache = if is_asset && path.starts_with("assets/") {
            // aset ber-hash dari Vite aman di-cache lama, termasuk salinan
            // build sebelumnya yang masih dipakai tab lama saat deploy.
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        return axum::response::Response::builder()
            .header(header::CONTENT_TYPE, mime)
            .header(header::CACHE_CONTROL, cache)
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
    use super::{previous_dist_roots, spa_fallback};
    use crate::unified::UnifiedState;
    use std::sync::Arc;
    use axum::body::Body;
    use axum::http::{header, Request, StatusCode};
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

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