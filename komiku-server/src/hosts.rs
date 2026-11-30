//! Allowlist host gambar (SSRF guard) untuk fetch gambar server-side.
//!
//! Modul ini HANYA memuat daftar host + pencocokannya; tidak ada handler
//! HTTP di sini. Dua pemakai:
//!  - proxy `/img` (AKTIF di `routes.rs`) yang melayani byte gambar ke
//!    frontend, dan
//!  - `unified::fetch_image` yang mengambil gambar chapter untuk dirakit
//!    jadi PDF.
//!
//! Keduanya wajib melewati `host_allowed`, jadi guard SSRF tetap berlaku.
//!
//! Dua lapis allowlist:
//!  1. `ALLOWED_HOSTS` statis — host CDN yang diverifikasi manual saat
//!     adapter-nya ditambahkan.
//!  2. set dinamis via [`register_trusted_image_url`] — host yang datang
//!     dari ADAPTER kita sendiri (cover_url feed/search/series, URL halaman
//!     chapter) saat runtime. CDN Komikindo berputar teratur, jadi satu
//!     list statis tidak menutup semuanya; adapter mendaftar host-nya
//!     otomatis. Tetap aman: HANYA https dan HANYA hostname memenuhi bentuk
//!     aman (bukan IP literal, bukan localhost/jaringan internal, tanpa
//!     port/userinfo) yang diterima — adapter yang dikompromikan tetap tidak
//!     bisa mengarahkan fetch server ke jaringan internal.
//!
//! Keamanan: pencocokan EKSAK per host (case-insensitive) di KEDUA lapis —
//! TIDAK ada wildcard/subdomain matching.

/// Host gambar yang diizinkan (SSRF guard): eksplisit per host, TANPA
/// wildcard — subdomain liar / host user-request langsung ditolak.
/// Sumber: img.komiku.org (komiku), image2..image11.komiku.to (komiku+mangaku
/// CDN, semuanya resolve live 2026-10-15), thumbnail.komiku.org (cover
/// komiku), assets/storage.shngm.id + cdn.shinigami.gg (shinigami — host baru
/// s1.shinigami.mx, terverifikasi 2026-11-18), cdnkuma.my.id (mangaku),
/// cdn.jsdelivr.net + v2.yuucdn.net + v7.kiryuu.to + cdn.kiryuu.io (kiryuu —
/// host HTML + CDN gambar halaman; terverifikasi 2026-10-29: chapter kiryuu
/// mengembalikan gambar dari cdn.kiryuu.io, 200 image/jpeg 690x5620),
/// komikindo.ch + bukansiapasiapa.lol + amatipolanyatirudesainnya.lol
/// (komikindo — host HTML + CDN gambar/cover; tanpa ini cover & PDF komikindo
/// dijawab 403).
///
/// `cdn.kiryuu.io` WAJIB ada di sini: tanpa itu unduh-offline dan PDF kiryuu
/// gagal total — reader tampilan masih jalan karena memakai CDN langsung,
/// jadi bug ini tidak kelihatan di UI.
const ALLOWED_HOSTS: &[&str] = &[
    "img.komiku.org",
    "thumbnail.komiku.org",
    "thumbnail.komiku.to",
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
    "assets.shngm.id",
    "storage.shngm.id",
    "cdn.shinigami.gg",
    "cdnkuma.my.id",
    "cdn.jsdelivr.net",
    "v2.yuucdn.net",
    "v7.kiryuu.to",
    "cdn.kiryuu.io",
    "komikindo.ch",
    "bukansiapasiapa.lol",
    "amatipolanyatirudesainnya.lol",
    "lms.imgsvr.my.id",
    "www.komikindo.ch",
    "direct-stor.berkasdrive.com",
    "komikcast.info",
    "id.mgkomik.cc",
    "web1.mgkomik.cc",
    "static2.mgis.my.id",
    "static1.mgis.my.id",
    "static.mgis.my.id",
];

/// Batas host dinamis (pagari memori; host CDN per sumber berjumlah puluhan,
/// 256 jauh melebihi kebutuhan). Penuh → eviksi arbitrer.
const MAX_DYNAMIC_HOSTS: usize = 256;

fn trusted_dynamic() -> &'static std::sync::RwLock<std::collections::HashSet<String>> {
    static SET: std::sync::OnceLock<std::sync::RwLock<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    SET.get_or_init(|| std::sync::RwLock::new(std::collections::HashSet::new()))
}

/// Host URL dinamis layak dipercaya? Bentuk aman saja (defensif terhadap
/// adapter yang dikompromikan): hostname polos tanpa port (`:`) dan tanpa
/// userinfo (`@`), mengandung minimal satu `.`, hanya karakter ASCII
/// `[a-zA-Z0-9.-]`, BUKAN literal IPv4/IPv6, BUKAN `localhost` maupun
/// berakhiran `.localhost` / `.local` / `.internal` / `.arpa`.
fn dynamic_host_ok(host: &str) -> bool {
    if host.contains(':') || host.contains('@') {
        return false;
    }
    if !host.contains('.') {
        return false;
    }
    if !host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    {
        return false;
    }
    if host.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    let lower = host.to_ascii_lowercase();
    if lower == "localhost" {
        return false;
    }
    !lower.ends_with(".localhost")
        && !lower.ends_with(".local")
        && !lower.ends_with(".internal")
        && !lower.ends_with(".arpa")
}

/// Daftarkan host dari URL gambar yang datang dari adapter kita sendiri
/// (cover_url feed/search/series, URL halaman chapter) supaya CDN yang
/// berputar (mis. Komikindo) otomatis lolos [`host_allowed`] tanpa edit
/// kode setiap kali domain berganti.
///
/// HANYA `https://` yang diterima dan host-nya divalidasi
/// [`dynamic_host_ok`]; selain itu no-op. Set dipagari `MAX_DYNAMIC_HOSTS`.
pub fn register_trusted_image_url(u: &str) {
    let Some(host) = https_host(u) else {
        return;
    };
    if !dynamic_host_ok(host) {
        return;
    }
    let host = host.to_ascii_lowercase();
    if let Ok(mut set) = trusted_dynamic().write() {
        if set.len() >= MAX_DYNAMIC_HOSTS && !set.contains(&host) {
            if let Some(old) = set.iter().next().cloned() {
                set.remove(&old);
            }
        }
        set.insert(host);
    }
}

/// Ambil host dari `https://host/...` tanpa crate `url` (cukup allowlist).
fn https_host(u: &str) -> Option<&str> {
    let rest = u.strip_prefix("https://")?;
    let host = rest.split(['/', '?', '#']).next()?;
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

/// Host gambar yang diizinkan (bandingkan eksak, case-insensitive): host tidak
/// dikenal — termasuk subdomain — ditolak. Dipakai proxy `/img` dan
/// `unified` saat mengambil gambar chapter untuk PDF (allowlist SSRF yang
/// sama). Urutan cek: statis dulu, lalu pencocokan eksak pada set dinamis
/// (tanpa wildcard).
pub fn host_allowed(u: &str) -> bool {
    let Some(h) = https_host(u) else {
        return false;
    };
    if ALLOWED_HOSTS
        .iter()
        .any(|allowed| h.eq_ignore_ascii_case(allowed))
    {
        return true;
    }
    let lower = h.to_ascii_lowercase();
    trusted_dynamic()
        .read()
        .map(|set| set.contains(&lower))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowlist_komiku_cdn_lengkap() {
        // image2..image11 (komiku+mangaku CDN) harus lolos; tanpa ini gambar
        // dari host baru ditolak dan PDF chapter kosong.
        for h in [
            "img.komiku.org",
            "thumbnail.komiku.org",
            "thumbnail.komiku.to",
            "image2.komiku.to",
            "image11.komiku.to",
            "cdn.shinigami.gg",
            "komikindo.ch",
            "www.komikindo.ch",
        ] {
            assert!(
                host_allowed(&format!("https://{h}/x/1.webp")),
                "{h} harus diizinkan"
            );
        }
        // host asing + subdomain liar tetap ditolak (guard SSRF)
        assert!(!host_allowed("https://evil.example.com/1.webp"));
        assert!(!host_allowed("https://image12.komiku.to/1.webp"));
        assert!(!host_allowed("https://komiku.to.evil.net/1.webp"));
        // skema http ditolak (fetch gambar hanya https)
        assert!(!host_allowed("http://img.komiku.org/1.webp"));
    }

    #[test]
    fn allowlist_komikindo_statis() {
        assert!(host_allowed("https://komikindo.ch/x/1.webp"));
        assert!(host_allowed("https://bukansiapasiapa.lol/x/1.webp"));
        assert!(host_allowed("https://amatipolanyatirudesainnya.lol/x/1.webp"));
        // Case-insensitive eksak.
        assert!(host_allowed("https://KOMIKINDO.CH/x/1.webp"));
        // Subdomain liar & lookalike tetap ditolak (tanpa wildcard).
        assert!(!host_allowed("https://evil.komikindo.ch/1.webp"));
        assert!(!host_allowed("https://komikindo.ch.evil.net/1.webp"));
        assert!(!host_allowed("http://komikindo.ch/1.webp"));
    }

    #[test]
    fn allowlist_komikcast_statis() {
        assert!(host_allowed("https://direct-stor.berkasdrive.com/komikcast_info/cover_komik/739.webp"));
        assert!(host_allowed("https://komikcast.info/uploads/1.webp"));
        assert!(host_allowed("https://DIRECT-STOR.BERKASDRIVE.COM/x.jpg"));
        assert!(!host_allowed("https://evil.berkasdrive.com/x.jpg"));
        assert!(!host_allowed("https://evil.komikcast.info/x.jpg"));
        assert!(!host_allowed("http://direct-stor.berkasdrive.com/x.jpg"));
    }

    #[test]
    fn allowlist_mgkomik_statis() {
        assert!(host_allowed("https://id.mgkomik.cc/wp-content/uploads/a.webp"));
        assert!(host_allowed("https://web1.mgkomik.cc/x/a.webp"));
        assert!(host_allowed("https://static2.mgis.my.id/data/m/ch/01.webp"));
        assert!(host_allowed("https://static1.mgis.my.id/data/m/ch/01.webp"));
        assert!(host_allowed("https://static.mgis.my.id/data/m/ch/01.webp"));
        assert!(!host_allowed("https://evil.mgkomik.cc/1.webp"));
        assert!(!host_allowed("https://evil.mgis.my.id/1.webp"));
        assert!(!host_allowed("http://static2.mgis.my.id/1.webp"));
    }

    #[test]
    fn register_url_dinamis_diterima() {
        // Host unik per test (set dinamis global dibagi antar test).
        let host = "kcdn-g1w1-dynamic.example-host-g1w1";
        let url = format!("https://{host}/img/1.webp");
        assert!(!host_allowed(&url), "belum terdaftar");
        register_trusted_image_url(&url);
        assert!(host_allowed(&url));
        // Matching per HOST: path berbeda tetap lolos.
        assert!(host_allowed(&format!("https://{host}/img/2.webp")));
        // Register dua kali → idempoten, tetap satu host.
        register_trusted_image_url(&url);
        assert!(host_allowed(&url));
    }

    #[test]
    fn register_menolak_url_berbahaya() {
        // http:// ditolak — dan host-nya TIDAK ikut terdaftar lewat jalur lain.
        register_trusted_image_url("http://bahaya-g1w1.example-host-g1w1/1.webp");
        assert!(!host_allowed("http://bahaya-g1w1.example-host-g1w1/1.webp"));
        assert!(!host_allowed("https://bahaya-g1w1.example-host-g1w1/1.webp"));

        // IP literal (SSRF klasik) ditolak.
        for u in [
            "https://127.0.0.1/1.webp",
            "https://169.254.169.254/latest/meta-data",
            "https://[::1]/1.webp",
        ] {
            register_trusted_image_url(u);
            assert!(!host_allowed(u), "{u} tidak boleh lolos");
        }

        // localhost & zona internal ditolak.
        for u in [
            "https://localhost/1.webp",
            "https://api.localhost/1.webp",
            "https://nas.local/1.webp",
            "https://svc.internal/1.webp",
            "https://reverse.dns.arpa/1.webp",
        ] {
            register_trusted_image_url(u);
            assert!(!host_allowed(u), "{u} tidak boleh lolos");
        }
    }

    #[test]
    fn host_dengan_port_dan_userinfo_ditolak() {
        // Port eksplisit tidak pernah lolos — termasuk setelah register.
        register_trusted_image_url("https://evil.com:8080/1.webp");
        assert!(!host_allowed("https://evil.com:8080/1.webp"));

        // userinfo (`@`) bukan host: "user@evil.com" ditolak dan host
        // di belakangnya tidak bocor masuk allowlist.
        register_trusted_image_url("https://user@evil.com/1.webp");
        assert!(!host_allowed("https://user@evil.com/1.webp"));
        assert!(!host_allowed("https://evil.com/1.webp"));
    }
}
