//! Isolasi kegagalan PER SUMBER (circuit breaker).
//!
//! Kenapa ada: core aggregator sudah fan-out paralel + timeout per sumber,
//! TAPI hasil dengan kegagalan sengaja TIDAK di-cache
//! (`aggregator.rs:727`). Akibatnya, selama satu sumber mati (mis.
//! index.komikid.org timeout), SETIAP request daftar/search membayar penuh
//! timeout sumber itu lagi — request user jadi lambat terus-menerus.
//!
//! Wrapper ini membuka breaker setelah satu kegagalan "tidak bisa diakses"
//! (timeout/jaringan/5xx/parse) dan melewati sumber itu selama
//! [`SOURCE_COOLDOWN`]. Setelah cooldown, satu percobaan (half-open) boleh
//! lewat; sukses menutup breaker, gagal membukanya lagi.
//!
//! Yang TIDAK di-breaker: `ping()`. Probe health harus selalu mencoba
//! sumber asli supaya sumber yang sudah pulih bisa langsung terdeteksi.
//!
//! Ini murni lapisan server; core (CLI) tidak berubah.

use std::sync::Arc;
use std::time::{Duration, Instant};

use komik_core::model::{Chapter, ChapterPages, Manga, SeriesDetail, SourceId};
use komik_core::source::{classified, Source, SourceError, SourceResult};

/// Timeout per operasi sumber di server. Diukur: `index.komikid.org` (API komiku)
/// punya TTFB median 5.0 s, p90 5.4 s, maks 9.6 s saat dibebani, dan memburuk
/// saat request paralel — jadi 6 s membuat search komiku SELALU timeout
/// (`failed_sources=['komiku']`) meski upstream sehat. 15 s memberi ruang
/// di atas p90 + variasi beban origin. Ini kompensasi sadar: akar masalahnya
/// origin komikid lambat (TTFB 5-9 s), bukan jaringan kita (DNS 11 ms,
/// TCP 293 ms, TLS 310 ms).
pub const SOURCE_TIMEOUT_SECS: u64 = 15;

/// Lama sumber dilewati setelah gagal. Cukup pendek supaya pemulihan cepat,
/// cukup panjang supaya request beruntun tidak menembak sumber mati terus.
pub const SOURCE_COOLDOWN: Duration = Duration::from_secs(30);

/// Timeout DI DALAM wrapper, sengaja sedikit lebih pendek dari timeout
/// aggregator (15 s). Kalau sama, timeout luar bisa membatalkan future wrapper
/// lebih dulu sehingga `record()` tak pernah jalan dan breaker tak terbuka.
/// Diukur: TTFB `index.komikid.org` median 5.0 s, p90 5.4 s, maks 9.6 s —
/// 5.5 s lama membuat search komiku selalu timeout padahal upstream sehat.
pub const SOURCE_INNER_TIMEOUT: Duration = Duration::from_millis(14_500);

/// Statistik runtime per sumber, untuk endpoint `/api/stats`.
///
/// Sengaja global (bukan field di `ResilientSource`) supaya tidak mengubah
/// signature `ResilientSource::new`/`wrap_all` dan tidak perlu meneruskan
/// state ke `Aggregator`. Dihitung di `record()` — satu-satunya titik yang
/// dilewati SEMUA operasi sumber, jadi angkanya tidak bisa bolong.
pub mod stats {
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use std::sync::OnceLock;
    use std::time::Instant;

    #[derive(Default, Clone, Copy)]
    pub struct Counter {
        pub calls: u64,
        pub ok: u64,
        pub fail: u64,
        pub timeout: u64,
        /// Berapa kali sumber ini membuka breaker (cooldown).
        pub breaker_open: u64,
        /// Total durasi panggilan (ms) — pembilang `avg_latency_ms`. Diukur
        /// di `ResilientSource` sekeliling panggilan sumber asli (timeout
        /// wrapper ikut terhitung: menunggu 14,5 s itu memang lambat).
        pub latency_total_ms: u64,
        /// Rata-rata bergerak eksponensial latensi (alpha 0,35) yang dipakai
        /// oracle kecepatan untuk routing chapter.
        pub ewma_ms: u64,
        /// `Some(t)` = breaker sumber terbuka sampai `t` (dipakai oracle
        /// sebagai penanda `unhealthy`).
        pub breaker_open_until: Option<Instant>,
    }

    fn table() -> &'static Mutex<BTreeMap<String, Counter>> {
        static T: OnceLock<Mutex<BTreeMap<String, Counter>>> = OnceLock::new();
        T.get_or_init(|| Mutex::new(BTreeMap::new()))
    }

    /// Tabel hit/miss cache server (search/series/chapter/similar) untuk
    /// `/api/stats`. Dipisah dari tabel sumber supaya namanya tak bisa
    /// berbenturan (sumber = id adapter; cache = nama bebas).
    #[derive(Default, Clone, Copy)]
    struct CacheCounter {
        hits: u64,
        misses: u64,
    }

    fn cache_table() -> &'static Mutex<BTreeMap<String, CacheCounter>> {
        static T: OnceLock<Mutex<BTreeMap<String, CacheCounter>>> = OnceLock::new();
        T.get_or_init(|| Mutex::new(BTreeMap::new()))
    }

    /// Total request yang dilayani server (semua endpoint).
    pub static REQUESTS: AtomicU64 = AtomicU64::new(0);
    /// Total respons gambar 502 dari proxy /img (host mati / diblokir).
    pub static IMG_FAIL: AtomicU64 = AtomicU64::new(0);

    /// Histogram latensi request user (ms), 5 bucket: <5, <50, <500,
    /// <5000, >=5000. Diisi middleware `count_request` (routes.rs).
    /// Array static atomic: tiap bucket punya state sendiri, bukan salin
    /// satu `const` (Rust 1.99 menolak `const` dengan interior mutability).
    pub static LATENCY: [AtomicU64; 5] = [
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
    ];

    /// Catat latensi satu request (ms) ke bucket histogram.
    pub fn record_latency(ms: u64) {
        let i = match ms {
            0..5 => 0,
            5..50 => 1,
            50..500 => 2,
            500..5000 => 3,
            _ => 4,
        };
        LATENCY[i].fetch_add(1, Ordering::Relaxed);
    }

    /// Catat satu panggilan sumber + durasinya (ms). `latency_ms` diukur
    /// pemanggil (`ResilientSource`) sekeliling panggilan asli.
    pub fn record_call(source: &str, ok: bool, is_timeout: bool, latency_ms: u64) {
        let mut t = table().lock().unwrap_or_else(|e| e.into_inner());
        let c = t.entry(source.to_string()).or_default();
        c.calls += 1;
        c.latency_total_ms = c.latency_total_ms.saturating_add(latency_ms);
        // Sumber gagal/timeout dihukum minimal 12 s supaya turun peringkat
        // dengan segera, walau latency terukirnya pendek (mis. galat 50 ms).
        let effective = if !ok || is_timeout {
            latency_ms.max(12_000)
        } else {
            latency_ms
        };
        if c.calls == 1 {
            c.ewma_ms = effective;
        } else {
            c.ewma_ms = (effective * 35 + c.ewma_ms * 65) / 100;
        }
        if ok {
            c.ok += 1;
        } else {
            c.fail += 1;
            if is_timeout {
                c.timeout += 1;
            }
        }
    }

    /// Rata-rata latensi (ms) satu sumber; `None` bila sumber tak pernah
    /// dicatat (atau nol panggilan). Dibaca `/api/unified/health` per baris.
    pub fn source_avg_latency_ms(source: &str) -> Option<u64> {
        let t = table().lock().unwrap_or_else(|e| e.into_inner());
        let c = t.get(source)?;
        if c.calls == 0 {
            return None;
        }
        Some(c.latency_total_ms / c.calls)
    }

    /// EWMA latensi (ms) satu sumber untuk health row; `None` bila belum
    /// pernah terukur.
    pub fn source_ewma_ms(source: &str) -> Option<u64> {
        let t = table().lock().unwrap_or_else(|e| e.into_inner());
        let c = t.get(source)?;
        (c.calls > 0).then_some(c.ewma_ms)
    }

    /// Pandangan oracle kecepatan untuk routing chapter. Sumber tak dikenal
    /// = `None`; sumber dengan breaker terbuka = `unhealthy` (meski belum
    /// pernah ada panggilan sukses, EWMA dipakai 12 s sebagai hukuman).
    pub fn source_speed(source: &str) -> Option<komik_core::SourceSpeed> {
        let t = table().lock().unwrap_or_else(|e| e.into_inner());
        let c = t.get(source)?;
        if c.calls == 0 && c.breaker_open_until.is_none() {
            return None;
        }
        Some(komik_core::SourceSpeed {
            ewma_ms: if c.calls == 0 { 12_000 } else { c.ewma_ms },
            unhealthy: c.breaker_open_until.is_some_and(|u| Instant::now() < u),
        })
    }

    /// Tandai breaker sumber terbuka sampai `until` (dipanggil `open()`).
    pub fn set_breaker_open(source: &str, until: Instant) {
        let mut t = table().lock().unwrap_or_else(|e| e.into_inner());
        t.entry(source.to_string()).or_default().breaker_open_until = Some(until);
    }

    /// Tandai breaker sumber sudah tertutup (dipanggil `close()`).
    pub fn clear_breaker_open(source: &str) {
        let mut t = table().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(c) = t.get_mut(source) {
            c.breaker_open_until = None;
        }
    }

    /// Catat hit/miss satu cache server (nama bebas: "search", "series",
    /// "chapter", "similar"). Murah (satu lock + increment) — aman dijalankan
    /// di setiap jalur baca cache.
    pub fn record_cache(name: &str, hit: bool) {
        let mut t = cache_table().lock().unwrap_or_else(|e| e.into_inner());
        let c = t.entry(name.to_string()).or_default();
        if hit {
            c.hits += 1;
        } else {
            c.misses += 1;
        }
    }

    pub fn record_breaker_open(source: &str) {
        let mut t = table().lock().unwrap_or_else(|e| e.into_inner());
        t.entry(source.to_string()).or_default().breaker_open += 1;
    }

    /// Snapshot JSON-ready. `requests`/`img_fail` adalah angka global server.
    /// Field per sumber dan blok `caches` sengaja ADITIF: consumer lama yang
    /// membaca field lama tetap valid.
    pub fn snapshot() -> serde_json::Value {
        let t = table().lock().unwrap_or_else(|e| e.into_inner());
        let per: serde_json::Map<String, serde_json::Value> = t
            .iter()
            .map(|(k, c)| {
                (
                    k.clone(),
                    serde_json::json!({
                        "calls": c.calls,
                        "ok": c.ok,
                        "fail": c.fail,
                        "timeout": c.timeout,
                        "breaker_open": c.breaker_open,
                        "latency_total_ms": c.latency_total_ms,
                        "avg_latency_ms": c.latency_total_ms.checked_div(c.calls).unwrap_or(0),
                        "ewma_ms": c.ewma_ms,
                    }),
                )
            })
            .collect();
        let ct = cache_table().lock().unwrap_or_else(|e| e.into_inner());
        let caches: serde_json::Map<String, serde_json::Value> = ct
            .iter()
            .map(|(k, c)| {
                let total = c.hits + c.misses;
                (
                    k.clone(),
                    serde_json::json!({
                        "hits": c.hits,
                        "misses": c.misses,
                        "hit_rate": if total > 0 {
                            c.hits as f64 / total as f64
                        } else {
                            0.0
                        },
                    }),
                )
            })
            .collect();
        serde_json::json!({
            "requests": REQUESTS.load(Ordering::Relaxed),
            "img_fail": IMG_FAIL.load(Ordering::Relaxed),
            "latency_lt5": LATENCY[0].load(Ordering::Relaxed),
            "latency_lt50": LATENCY[1].load(Ordering::Relaxed),
            "latency_lt500": LATENCY[2].load(Ordering::Relaxed),
            "latency_lt5000": LATENCY[3].load(Ordering::Relaxed),
            "latency_ge5000": LATENCY[4].load(Ordering::Relaxed),
            "sources": per,
            "caches": caches,
        })
    }
}

#[derive(Default)]
struct BreakerState {
    /// `Some(t)` = breaker terbuka sampai `t`.
    open_until: Option<Instant>,
    last_error: String,
    /// Berapa kali berturut-turut breaker dibuka tanpa trial sukses di antara.
    /// Dipakai untuk backoff半-open: 30s → 60s → 120s → 240s → 300s.
    fail_streak: u32,
}

/// Sumber yang dibungkus circuit breaker. Semua method trait didelegasikan;
/// hanya jalur `ping` yang sengaja tidak di-gate.
pub struct ResilientSource {
    inner: Arc<dyn Source>,
    cooldown: Duration,
    timeout: Duration,
    state: std::sync::Mutex<BreakerState>,
}

impl ResilientSource {
    pub fn new(inner: Arc<dyn Source>, cooldown: Duration, timeout: Duration) -> Self {
        Self {
            inner,
            cooldown,
            timeout,
            state: std::sync::Mutex::new(BreakerState::default()),
        }
    }

    /// Bungkus semua sumber dengan breaker yang sama konfigurasinya.
    pub fn wrap_all(
        sources: Vec<Arc<dyn Source>>,
        cooldown: Duration,
        timeout: Duration,
    ) -> Vec<Arc<dyn Source>> {
        sources
            .into_iter()
            .map(|s| Arc::new(Self::new(s, cooldown, timeout)) as Arc<dyn Source>)
            .collect()
    }

    /// `Err` = breaker terbuka; sumber TIDAK disentuh.
    fn gate(&self) -> SourceResult<()> {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match st.open_until {
            Some(until) if Instant::now() < until => {
                let sisa = until.saturating_duration_since(Instant::now());
                let msg = format!(
                    "{}: sumber dilewati (cooldown {}s, galat terakhir: {})",
                    self.inner.id().as_str(),
                    sisa.as_secs().max(1),
                    st.last_error
                );
                Err(classified(SourceError::Other(msg.clone()), msg))
            }
            _ => {
                // Cooldown lewat (atau belum pernah terbuka) -> izinkan trial
                // half-open. `open_until` sengaja TIDAK dibersihkan di sini;
                // `close()` yang membersihkannya setelah trial sukses supaya
                // log pemulihan bisa membedakan "baru pulih" dari "normal".
                Ok(())
            }
        }
    }

    fn record<T>(&self, res: &SourceResult<T>, latency_ms: u64) {
        match res {
            Ok(_) => {
                stats::record_call(self.inner.id().as_str(), true, false, latency_ms);
                self.close();
            }
            Err(e) => {
                let kind = SourceError::from(e);
                stats::record_call(
                    self.inner.id().as_str(),
                    false,
                    matches!(kind, SourceError::Timeout),
                    latency_ms,
                );
                if kind.is_inaccessible() {
                    self.open(kind.to_string());
                } else {
                    // Sumber menjawab (missing/empty) -> hidup, jangan breaker.
                    self.close();
                }
            }
        }
    }

    /// R3-backoff: kegagalan pertama tetap cooldown standar (kompensasi test
    /// lama), kegagalan half-open berturut-turut 30s → 60s → 120s → ... → 300s,
    /// dan sukses apa pun mengembalikan ke 30s.
    fn cooldown_for_streak(streak: u32, base: Duration) -> Duration {
        let mult = 1u32.checked_shl(streak.saturating_sub(1).min(4)).unwrap_or(16);
        (base * mult).min(Duration::from_secs(300))
    }

    fn open(&self, reason: String) {
        stats::record_breaker_open(self.inner.id().as_str());
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.fail_streak = st.fail_streak.saturating_add(1);
        let cd = Self::cooldown_for_streak(st.fail_streak, self.cooldown);
        st.open_until = Some(Instant::now() + cd);
        st.last_error = reason.clone();
        stats::set_breaker_open(self.inner.id().as_str(), st.open_until.unwrap());
        tracing::warn!(
            "sumber {} gagal ({}), di-cooldown {}s (streak {})",
            self.inner.id().as_str(),
            reason,
            cd.as_secs(),
            st.fail_streak
        );
    }

    fn close(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let was_open = st.open_until.take().is_some();
        st.last_error.clear();
        st.fail_streak = 0;
        stats::clear_breaker_open(self.inner.id().as_str());
        if was_open {
            tracing::info!("sumber {} pulih, breaker ditutup", self.inner.id().as_str());
        }
    }
}

/// Delegasi + gate untuk satu operasi trait. Timeout di sini WAJIB lebih
/// pendek dari timeout aggregator supaya kegagalan tercatat di breaker.
/// Durasi panggilan (termasuk menunggu timeout wrapper) dicatat untuk
/// `avg_latency_ms`.
macro_rules! guarded {
    ($self:ident, $call:expr) => {{
        $self.gate()?;
        let started = Instant::now();
        let res = match tokio::time::timeout($self.timeout, $call).await {
            Ok(r) => r,
            Err(_) => Err(classified(
                SourceError::Timeout,
                format!("timeout {} ms", $self.timeout.as_millis()),
            )),
        };
        let latency_ms = started.elapsed().as_millis() as u64;
        $self.record(&res, latency_ms);
        res
    }};
}

#[async_trait::async_trait]
impl Source for ResilientSource {
    fn id(&self) -> SourceId {
        self.inner.id()
    }

    async fn popular(&self, page: u32) -> SourceResult<Vec<Manga>> {
        guarded!(self, self.inner.popular(page))
    }

    async fn latest(&self, page: u32) -> SourceResult<Vec<Manga>> {
        guarded!(self, self.inner.latest(page))
    }

    async fn search(&self, query: &str, page: u32) -> SourceResult<Vec<Manga>> {
        guarded!(self, self.inner.search(query, page))
    }

    async fn list(&self, genre: Option<&str>, page: u32) -> SourceResult<Vec<Manga>> {
        guarded!(self, self.inner.list(genre, page))
    }

    async fn genres(&self) -> SourceResult<Vec<(String, String)>> {
        guarded!(self, self.inner.genres())
    }

    async fn series(&self, native_id: &str) -> SourceResult<SeriesDetail> {
        guarded!(self, self.inner.series(native_id))
    }

    async fn chapter_pages(&self, manga: &Manga, chapter: &Chapter) -> SourceResult<ChapterPages> {
        guarded!(self, self.inner.chapter_pages(manga, chapter))
    }

    async fn search_in_genre(
        &self,
        query: &str,
        page: u32,
        genre: Option<&str>,
    ) -> SourceResult<Vec<Manga>> {
        guarded!(self, self.inner.search_in_genre(query, page, genre))
    }

    /// Probe health: SELALU coba sumber asli, jangan di-gate. Hasilnya tetap
    /// dicatat supaya probe sukses bisa menutup breaker yang terbuka (dan
    /// durasinya ikut ke statistik latensi).
    async fn ping(&self) -> SourceResult<()> {
        let started = Instant::now();
        let res = self.inner.ping().await;
        let latency_ms = started.elapsed().as_millis() as u64;
        self.record(&res, latency_ms);
        res
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

    /// Mock minimal: `search` bisa sukses/gagal/timeout; operasi lain kosong.
    struct Mock {
        id: SourceId,
        fail: AtomicBool,
        conclusive: AtomicBool,
        calls: AtomicUsize,
        delay_ms: AtomicU64,
    }

    impl Mock {
        fn new(id: &str) -> Self {
            Self {
                id: SourceId::from(id),
                fail: AtomicBool::new(false),
                conclusive: AtomicBool::new(false),
                calls: AtomicUsize::new(0),
                delay_ms: AtomicU64::new(0),
            }
        }
        fn calls(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }
    }

    #[async_trait::async_trait]
    impl Source for Mock {
        fn id(&self) -> SourceId {
            self.id.clone()
        }
        async fn popular(&self, _p: u32) -> SourceResult<Vec<Manga>> {
            Ok(vec![])
        }
        async fn latest(&self, _p: u32) -> SourceResult<Vec<Manga>> {
            Ok(vec![])
        }
        async fn search(&self, _q: &str, _p: u32) -> SourceResult<Vec<Manga>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let delay = self.delay_ms.load(Ordering::SeqCst);
            if delay > 0 {
                tokio::time::sleep(Duration::from_millis(delay)).await;
            }
            if self.fail.load(Ordering::SeqCst) {
                if self.conclusive.load(Ordering::SeqCst) {
                    return Err(classified(SourceError::Missing, "tidak ditemukan"));
                }
                return Err(classified(SourceError::Timeout, "timeout 6s"));
            }
            Ok(vec![])
        }
        async fn list(&self, _g: Option<&str>, _p: u32) -> SourceResult<Vec<Manga>> {
            Ok(vec![])
        }
        async fn genres(&self) -> SourceResult<Vec<(String, String)>> {
            Ok(vec![])
        }
        async fn series(&self, _id: &str) -> SourceResult<SeriesDetail> {
            Ok(SeriesDetail {
                manga: Manga::new(self.id.clone(), "1", "Mock"),
                chapters: vec![],
            })
        }
        async fn chapter_pages(&self, _m: &Manga, _c: &Chapter) -> SourceResult<ChapterPages> {
            Ok(ChapterPages {
                images: vec![],
                title: "Mock".into(),
                number: "1".into(),
                source: self.id.clone(),
            })
        }
    }

    /// Satu timeout membuka breaker; request kedua TIDAK menyentuh sumber.
    #[tokio::test]
    async fn timeout_membuka_breaker_dan_melewati_sumber() {
        let mock = Arc::new(Mock::new("komiku"));
        mock.fail.store(true, Ordering::SeqCst);
        let src = ResilientSource::new(
            mock.clone(),
            Duration::from_secs(60),
            Duration::from_secs(5),
        );

        let e1 = src.search("x", 1).await.unwrap_err();
        assert!(format!("{e1:#}").contains("timeout"));
        assert_eq!(mock.calls(), 1);

        let e2 = src.search("x", 1).await.unwrap_err();
        assert!(format!("{e2:#}").contains("cooldown"), "pesan: {e2:#}");
        assert_eq!(mock.calls(), 1, "sumber tidak boleh disentuh saat cooldown");
    }

    /// Cooldown habis -> trial half-open; sukses menutup breaker.
    #[tokio::test]
    async fn cooldown_habis_mencoba_lagi_dan_menutup_breaker() {
        let mock = Arc::new(Mock::new("komiku"));
        mock.fail.store(true, Ordering::SeqCst);
        let src = ResilientSource::new(
            mock.clone(),
            Duration::from_millis(30),
            Duration::from_secs(5),
        );
        assert!(src.search("x", 1).await.is_err());
        assert_eq!(mock.calls(), 1);

        mock.fail.store(false, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(src.search("x", 1).await.is_ok());
        assert_eq!(mock.calls(), 2, "trial half-open harus menyentuh sumber");

        // Sudah tertutup: request berikutnya tetap jalan.
        assert!(src.search("x", 1).await.is_ok());
        assert_eq!(mock.calls(), 3);
    }

    #[test]
    fn gagal_beruntun_menaikkan_cooldown_eksponensial_dan_reset_saat_pulih() {
        let expected = [
            SOURCE_COOLDOWN,
            Duration::from_secs(60),
            Duration::from_secs(120),
            Duration::from_secs(240),
            Duration::from_secs(300),
            Duration::from_secs(300),
        ];
        for (i, want) in expected.iter().enumerate() {
            assert_eq!(
                ResilientSource::cooldown_for_streak((i + 1) as u32, SOURCE_COOLDOWN),
                *want,
                "streak {}",
                i + 1
            );
        }
        // Satu sukses mengembalikan streak ke 0 lewat `close()`.
        let mock = Arc::new(Mock::new("backoff-reset"));
        let src = ResilientSource::new(mock, SOURCE_COOLDOWN, Duration::from_secs(5));
        src.open("gagal".into());
        assert_eq!(src.state.lock().unwrap().fail_streak, 1);
        src.close();
        assert_eq!(src.state.lock().unwrap().fail_streak, 0);
    }

    /// Timeout DI DALAM wrapper harus tercatat (bukan cuma dibatalkan timeout
    /// luar aggregator). Tanpa ini, breaker tidak pernah terbuka.
    #[tokio::test]
    async fn timeout_internal_membuka_breaker() {
        let mock = Arc::new(Mock::new("komiku"));
        mock.delay_ms.store(200, Ordering::SeqCst);
        let src = ResilientSource::new(
            mock.clone(),
            Duration::from_secs(60),
            Duration::from_millis(30),
        );

        let e1 = src.search("x", 1).await.unwrap_err();
        assert!(format!("{e1:#}").contains("timeout"), "pesan: {e1:#}");
        assert_eq!(mock.calls(), 1);

        let e2 = src.search("x", 1).await.unwrap_err();
        assert!(format!("{e2:#}").contains("cooldown"), "pesan: {e2:#}");
        assert_eq!(
            mock.calls(),
            1,
            "request kedua tidak boleh menyentuh sumber"
        );
    }

    /// Galat "tidak ada" = sumber HIDUP; jangan buka breaker.
    #[tokio::test]
    async fn galat_conclusive_tidak_membuka_breaker() {
        let mock = Arc::new(Mock::new("komiku"));
        mock.fail.store(true, Ordering::SeqCst);
        mock.conclusive.store(true, Ordering::SeqCst);
        let src = ResilientSource::new(
            mock.clone(),
            Duration::from_secs(60),
            Duration::from_secs(5),
        );

        assert!(src.search("x", 1).await.is_err());
        assert!(src.search("x", 1).await.is_err());
        assert_eq!(mock.calls(), 2, "missing bukan alasan short-circuit");
    }

    /// Timeout dalam HARUS lebih pendek dari timeout luar, kalau tidak
    /// `record()` tak pernah jalan dan breaker tidak pernah terbuka.
    /// Dikunci di sini karena dua konstanta ini mudah diubah terpisah.
    #[test]
    fn timeout_dalam_lebih_pendek_dari_luar() {
        let luar = Duration::from_secs(SOURCE_TIMEOUT_SECS);
        assert!(
            SOURCE_INNER_TIMEOUT < luar,
            "SOURCE_INNER_TIMEOUT ({:?}) harus < SOURCE_TIMEOUT_SECS ({:?})",
            SOURCE_INNER_TIMEOUT,
            luar
        );
    }

    /// Nilai 15 s dipilih dari pengukuran, bukan tebakan: TTFB
    /// index.komikid.org median 5.0 s / p90 5.4 s / maks 9.6 s.
    /// Test ini memaku keputusan itu supaya tidak turun diam-diam.
    #[test]
    fn timeout_cukup_untuk_komiku_yang_lambat() {
        assert_eq!(SOURCE_TIMEOUT_SECS, 15);
        assert_eq!(SOURCE_INNER_TIMEOUT, Duration::from_millis(14_500));
    }

    /// Mapping ms → bucket histogram latensi (0: <5, 1: <50, 2: <500,
    /// 3: <5000, 4: >=5000).
    #[test]
    fn latensi_bucket_mapping() {
        let before: [u64; 5] = [
            stats::LATENCY[0].load(Ordering::Relaxed),
            stats::LATENCY[1].load(Ordering::Relaxed),
            stats::LATENCY[2].load(Ordering::Relaxed),
            stats::LATENCY[3].load(Ordering::Relaxed),
            stats::LATENCY[4].load(Ordering::Relaxed),
        ];
        stats::record_latency(1);
        stats::record_latency(49);
        stats::record_latency(499);
        stats::record_latency(4999);
        stats::record_latency(5000);
        assert_eq!(stats::LATENCY[0].load(Ordering::Relaxed), before[0] + 1);
        assert_eq!(stats::LATENCY[1].load(Ordering::Relaxed), before[1] + 1);
        assert_eq!(stats::LATENCY[2].load(Ordering::Relaxed), before[2] + 1);
        assert_eq!(stats::LATENCY[3].load(Ordering::Relaxed), before[3] + 1);
        assert_eq!(stats::LATENCY[4].load(Ordering::Relaxed), before[4] + 1);
    }

    /// Statistik hit-rate cache (`record_cache` -> `snapshot()["caches"]`).
    /// Nama unik per test supaya aman terhadap test paralel yang berbagi
    /// tabel global.
    #[test]
    fn statistik_hit_rate_cache() {
        let name = "ut-cache-g5w2";
        stats::record_cache(name, true);
        stats::record_cache(name, true);
        stats::record_cache(name, true);
        stats::record_cache(name, false);
        let snap = stats::snapshot();
        let c = &snap["caches"][name];
        assert_eq!(c["hits"], 3);
        assert_eq!(c["misses"], 1);
        assert_eq!(c["hit_rate"], 0.75, "3 hit dari 4 total");
        // Field lama snapshot tidak hilang (aditif, backward-compatible).
        assert!(snap["sources"].is_object());
        assert!(snap["requests"].is_u64());
    }

    /// Rata-rata latensi per sumber: total dijumlahkan, dibagi jumlah
    /// panggilan (pembulatan ke bawah), tersedia via `snapshot()` dan helper
    /// `source_avg_latency_ms`; sumber tak dikenal = `None`.
    #[test]
    fn avg_latency_per_sumber() {
        let name = "ut-src-g5w2";
        stats::record_call(name, true, false, 100);
        stats::record_call(name, true, false, 50);
        stats::record_call(name, false, true, 1000);
        // 1150 ms / 3 panggilan = 383 (pembulatan ke bawah).
        assert_eq!(stats::source_avg_latency_ms(name), Some(383));
        let snap = stats::snapshot();
        let s = &snap["sources"][name];
        assert_eq!(s["calls"], 3);
        assert_eq!(s["latency_total_ms"], 1150);
        assert_eq!(s["avg_latency_ms"], 383);
        // Field lama tetap ada.
        assert_eq!(s["ok"], 2);
        assert_eq!(s["fail"], 1);
        assert_eq!(s["timeout"], 1);
        assert_eq!(stats::source_avg_latency_ms("sumber-tak-ada-g5w2"), None);
    }

    /// EWMA alpha 0,35; kegagalan/timeout dihukum minimal 12 s supaya
    /// peringkat kecepatan langsung turun walau galatnya cepat.
    #[test]
    fn ewma_record_call_dan_penalti_gagal() {
        let name = "ut-ewma-g5w2";
        stats::record_call(name, true, false, 100);
        // Sampel pertama = apa adanya.
        assert_eq!(stats::source_ewma_ms(name), Some(100));
        // (200*35 + 100*65)/100 = 135.
        stats::record_call(name, true, false, 200);
        assert_eq!(stats::source_ewma_ms(name), Some(135));
        // Gagal 50 ms tetap dihitung 12 000: (12000*35 + 135*65)/100 = 4287.
        stats::record_call(name, false, false, 50);
        assert_eq!(stats::source_ewma_ms(name), Some(4287));
        // Timeout 1000 ms juga dihukum 12 000: (12000*35 + 4287*65)/100 = 6986.
        stats::record_call(name, false, true, 1000);
        assert_eq!(stats::source_ewma_ms(name), Some(6986));
        let snap = stats::snapshot();
        assert_eq!(snap["sources"][name]["ewma_ms"], 6986);
    }

    /// Breaker terbuka membuat oracle menandai `unhealthy`; `clear` memulihkan.
    /// Sumber dengan breaker terbuka tanpa sample pun tetap terlihat (12 s).
    #[test]
    fn breaker_open_menandai_source_speed_unhealthy() {
        let name = "ut-breaker-speed-g5w2";
        stats::record_call(name, true, false, 250);
        stats::set_breaker_open(name, Instant::now() + Duration::from_secs(60));
        let speed = stats::source_speed(name).expect("breaker terbuka tetap terlihat");
        assert!(speed.unhealthy);
        assert_eq!(speed.ewma_ms, 250);
        stats::clear_breaker_open(name);
        let speed = stats::source_speed(name).expect("entri sumber tetap ada");
        assert!(!speed.unhealthy);
        assert_eq!(stats::source_speed("sumber-tak-ada-g5w2"), None);
    }
}
