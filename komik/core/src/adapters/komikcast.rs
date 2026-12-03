//! Komikcast adapter (komikcast.info) — Laravel + Inertia.js SPA.
//!
//! Semua data datang sebagai props JSON di atribut `data-page` pada
//! `<div id="app">` (HTML-entity-encoded), identik dengan pola `mangaku.rs`.
//! Halaman error Inertia membawa `data-page` valid (component `Errors/*`) —
//! ditolak sebagai error, bukan hasil kosong.
//!
//! Identitas: manga = slug (`native_id`), chapter = nomor desimal
//! (`chapter_number`, mis. "349" / "120.5"). `last_chapter` di katalog berupa
//! objek chapter — ambil `chapter_number`.
//!
//! Gambar chapter: setiap entri di `chapter.images[]` membawa `r2_url` (mirror
//! R2 resmi di `direct-stor.berkasdrive.com`, cepat dan bebas hotlink) serta
//! `image_path` (URL sumber asal). Utamakan `r2_url` bila tersedia dan valid,
//! fallback ke `image_path`; urutkan berdasarkan `order`, buang banner `promo`,
//! dan normalisasi URL (absolut/relatif/protocol-relative/berspasi/non-http).
use super::common::{iso8601_to_millis_utc, num_field, str_field};
use crate::model::*;
use crate::source::{classified, Source, SourceError, SourceResult};
use serde_json::Value;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;
use tokio::sync::{OnceCell, RwLock};

const ID: &str = "komikcast";
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                  (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DOH_ENDPOINT: &str = "https://cloudflare-dns.com/dns-query";
const DOH_TIMEOUT: Duration = Duration::from_secs(6);
const PINNED_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const PINNED_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

pub struct KomikcastSource {
    client: reqwest::Client,
    base: String,
    host: String,
    /// Client dengan `resolve_to_addrs` ke IP DoH (bypass DNS poisoning router
    /// lokal seperti `blocking.asus.hns.tm`, tetap memverifikasi TLS penuh).
    pinned: OnceCell<reqwest::Client>,
    /// Versi aset Inertia terakhir yang diketahui. Dipakai untuk request
    /// partial-reload (`X-Inertia-Version`); 409 dari server memicu refresh.
    inertia_version: RwLock<Option<String>>,
}

impl KomikcastSource {
    pub fn new(client: reqwest::Client) -> Self {
        let base = std::env::var("KOMIKCAST_BASE")
            .unwrap_or_else(|_| "https://komikcast.info".to_string());
        let host = host_of(&base);
        KomikcastSource {
            client,
            base: base.trim_end_matches('/').to_string(),
            host,
            pinned: OnceCell::new(),
            inertia_version: RwLock::new(None),
        }
    }

    async fn http(&self) -> reqwest::Client {
        if self.host.is_empty()
            || self.host.eq_ignore_ascii_case("localhost")
            || self.host.parse::<IpAddr>().is_ok()
        {
            return self.client.clone();
        }
        match self
            .pinned
            .get_or_try_init(|| async {
                let url = format!("{}?name={}&type=A", DOH_ENDPOINT, self.host);
                let resp = self
                    .client
                    .get(&url)
                    .header("accept", "application/dns-json")
                    .timeout(DOH_TIMEOUT)
                    .send()
                    .await?;
                if !resp.status().is_success() {
                    anyhow::bail!("DoH HTTP {}", resp.status());
                }
                let v: Value = resp.json().await?;
                let mut addrs: Vec<SocketAddr> = Vec::new();
                if let Some(ans) = v["Answer"].as_array() {
                    for a in ans {
                        if a["type"].as_u64() == Some(1) {
                            if let Some(d) = a["data"].as_str() {
                                if let Ok(ip) = d.parse::<IpAddr>() {
                                    if is_public_doh_ip(ip) {
                                        addrs.push(SocketAddr::new(ip, 0));
                                    }
                                }
                            }
                        }
                    }
                }
                if addrs.is_empty() {
                    anyhow::bail!("DoH tanpa IP publik untuk {}", self.host);
                }
                let b = reqwest::Client::builder()
                    .user_agent(UA)
                    .no_proxy()
                    .connect_timeout(PINNED_CONNECT_TIMEOUT)
                    .timeout(PINNED_REQUEST_TIMEOUT)
                    .pool_idle_timeout(Duration::from_secs(90))
                    .pool_max_idle_per_host(16)
                    .tcp_keepalive(Duration::from_secs(60))
                    .resolve_to_addrs(&self.host, &addrs);
                b.build().map_err(Into::into)
            })
            .await
        {
            Ok(c) => c.clone(),
            Err(_) => self.client.clone(),
        }
    }

    /// URL absolut dari path relatif (join satu titik, gapless separator).
    fn url(&self, path: &str) -> String {
        format!("{}/{}", self.base, path.trim_start_matches('/'))
    }

    /// GET satu halaman; retry eksponensial pada 429/5xx + error jaringan (2x).
    async fn get_text(&self, url: &str) -> SourceResult<String> {
        let http = self.http().await;
        let mut last: Option<anyhow::Error> = None;
        let mut saw_rate_limit = false;
        for attempt in 0..=2u32 {
            let resp = http
                .get(url)
                .header("User-Agent", UA)
                .timeout(Duration::from_secs(30))
                .send()
                .await;
            let resp = match resp {
                Ok(r) => r,
                Err(e) if e.is_connect() || e.is_timeout() => {
                    if !saw_rate_limit {
                        last = Some(anyhow::anyhow!("{ID}: network error {url}: {e}"));
                    }
                    break;
                }
                Err(e) => {
                    if !saw_rate_limit {
                        last = Some(anyhow::anyhow!("{ID}: network error {url}: {e}"));
                    }
                    if attempt < 2 {
                        tokio::time::sleep(Duration::from_secs(1 << attempt)).await;
                    }
                    continue;
                }
            };
            let code = resp.status().as_u16();
            if !resp.status().is_success() && matches!(code, 429 | 500 | 502 | 503) && attempt < 2
            {
                if code == 429 {
                    saw_rate_limit = true;
                    last = Some(classified(
                        SourceError::RateLimited,
                        format!("{ID}: HTTP 429 dari {url}"),
                    ));
                } else if !saw_rate_limit {
                    last = Some(anyhow::anyhow!("{ID}: HTTP {code} dari {url}"));
                }
                drop(resp);
                tokio::time::sleep(Duration::from_secs(1 << attempt)).await;
                continue;
            }
            if code == 404 {
                return Err(classified(
                    SourceError::Missing,
                    format!("{ID}: HTTP 404 dari {url}"),
                ));
            }
            if code == 429 {
                return Err(classified(
                    SourceError::RateLimited,
                    format!("{ID}: HTTP 429 dari {url}"),
                ));
            }
            if !resp.status().is_success() {
                anyhow::bail!("{ID}: HTTP {code} dari {url}");
            }
            return resp
                .text()
                .await
                .map_err(|e| anyhow::anyhow!("{ID}: baca body {url} gagal: {e}"));
        }
        Err(last.unwrap_or_else(|| anyhow::anyhow!("{ID}: unreachable")))
    }

    /// Halaman Inertia -> `props` (objek). Menolak halaman error situs.
    async fn page_props(&self, url: &str) -> SourceResult<Value> {
        let raw = self.get_text(url).await?;
        let page = data_page(&raw).ok_or_else(|| {
            classified(
                SourceError::ParseError,
                format!("{ID}: data-page tidak ditemukan di {url} (struktur situs berubah?)"),
            )
        })?;
        check_inertia_component(&page, url)?;
        match page_props_from_page(&page, url) {
            Ok(props) => Ok(props),
            Err(_) => Err(classified(
                SourceError::ParseError,
                format!("{ID}: data-page tak terduga dari {url}"),
            )),
        }
    }

    /// Ambil props Inertia lewat partial reload bila versi sudah diketahui.
    ///
    /// Permintaan pertama (belum ada versi) memakai GET HTML penuh -> parse
    /// `data-page`. Permintaan berikutnya mengirim header `X-Inertia` +
    /// `X-Inertia-Version` + `X-Inertia-Partial-*`, menerima JSON murni (tanpa
    /// HTML 305KB, tanpa entity unescape), lalu memperbarui versi dari page.
    /// Bila server menolak versi lama (409) atau balasannya bukan JSON/props,
    /// cache versi dikosongkan dan kami ulangi dengan GET HTML penuh.
    async fn page_props_partial(
        &self,
        url: &str,
        partial_component: Option<&str>,
        partial_data: Option<&str>,
    ) -> SourceResult<Value> {
        let cached = { self.inertia_version.read().await.clone() };
        if let Some(ver) = cached {
            match self.inertia_json_get(url, &ver, partial_component, partial_data).await {
                Ok(page) => {
                    if let Some(v) = page.get("version").and_then(Value::as_str) {
                        *self.inertia_version.write().await = Some(v.to_string());
                    }
                    if let Err(e) = check_inertia_component(&page, url) {
                        return Err(e);
                    }
                    if let Ok(props) = page_props_from_page(&page, url) {
                        return Ok(props);
                    }
                    // Non-JSON / missing props -> drop stale version and retry.
                    *self.inertia_version.write().await = None;
                }
                Err(e) => {
                    // 409 version conflict (atau galat lain) -> refresh versi.
                    let _ = e;
                    *self.inertia_version.write().await = None;
                }
            }
        }

        // Full HTML GET (juga dipakai sebagai fallback transparan di atas).
        let raw = self.get_text(url).await?;
        let page = data_page(&raw).ok_or_else(|| {
            classified(
                SourceError::ParseError,
                format!("{ID}: data-page tidak ditemukan di {url} (struktur situs berubah?)"),
            )
        })?;
        if let Some(v) = page.get("version").and_then(Value::as_str) {
            *self.inertia_version.write().await = Some(v.to_string());
        }
        check_inertia_component(&page, url)?;
        page_props_from_page(&page, url)
    }

    /// Satu GET Inertia (JSON) dengan header partial-reload.
    async fn inertia_json_get(
        &self,
        url: &str,
        version: &str,
        partial_component: Option<&str>,
        partial_data: Option<&str>,
    ) -> SourceResult<Value> {
        let http = self.http().await;
        let req = http
            .get(url)
            .header("User-Agent", UA)
            .header("X-Inertia", "true")
            .header("X-Inertia-Version", version)
            .header("X-Requested-With", "XMLHttpRequest")
            .header("Accept", "text/html, application/xhtml+xml");
        let req = match (partial_component, partial_data) {
            (Some(component), Some(data)) => req
                .header("X-Inertia-Partial-Component", component)
                .header("X-Inertia-Partial-Data", data),
            _ => req,
        };
        let resp = req
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| anyhow::anyhow!("{ID}: network error {url}: {e}"))?;
        let status = resp.status();
        if status.as_u16() == 404 {
            return Err(classified(SourceError::Missing, format!("{ID}: HTTP 404 dari {url}")));
        }
        if status.as_u16() == 429 {
            return Err(classified(SourceError::RateLimited, format!("{ID}: HTTP 429 dari {url}")));
        }
        // 409 = versi Inertia kedaluwarsa; sinyal ini yang memicu cache refresh.
        if !status.is_success() {
            return Err(anyhow::anyhow!("{ID}: HTTP {} dari {url}", status.as_u16()));
        }
        resp.json::<Value>()
            .await
            .map_err(|e| anyhow::anyhow!("{ID}: Inertia JSON invalid dari {url}: {e}"))
    }

    /// Katalog `/manga` dengan filter query; validasi bentuk paginator.
    async fn catalogue(&self, params: &[(&str, String)]) -> SourceResult<Vec<Manga>> {
        let page = params
            .iter()
            .find(|(k, _)| *k == "page")
            .and_then(|(_, v)| v.parse::<u32>().ok())
            .unwrap_or(1)
            .max(1);
        let mut query = format!("page={page}");
        for (k, v) in params.iter().filter(|(k, _)| *k != "page") {
            query.push('&');
            query.push_str(k);
            query.push('=');
            query.push_str(&encode_query_value(v));
        }
        let props = self.page_props(&self.url(&format!("manga?{query}"))).await?;
        let paginator = props.get("mangas").and_then(|m| m.as_object()).ok_or_else(|| {
            classified(
                SourceError::ParseError,
                format!("{ID}: katalog tak terduga dari server (bukan paginator)"),
            )
        })?;
        let data = paginator
            .get("data")
            .and_then(|d| d.as_array())
            .ok_or_else(|| {
                classified(
                    SourceError::ParseError,
                    format!("{ID}: katalog tak terduga dari server (tanpa data[])"),
                )
            })?;
        Ok(data.iter().filter_map(|it| self.manga_from(it)).collect())
    }

    /// Katalog + filter genre/status/pencarian/urutan.
    pub async fn list_filtered(
        &self,
        genre: Option<&str>,
        status: Option<&str>,
        search: Option<&str>,
        sort: Option<&str>,
        page: u32,
    ) -> SourceResult<Vec<Manga>> {
        let mut params: Vec<(&str, String)> = Vec::new();
        if let Some(g) = genre {
            let trimmed = g.trim();
            if !trimmed.is_empty() {
                params.push(("genre", slugify_genre(trimmed)));
            }
        }
        if let Some(s) = status {
            params.push(("status", s.to_string()));
        }
        if let Some(q) = search {
            params.push(("search", q.to_string()));
        }
        if let Some(s) = sort {
            params.push(("sort", s.to_string()));
        }
        params.push(("page", page.max(1).to_string()));
        self.catalogue(&params).await
    }

    /// Satu item hasil katalog/detail -> Manga (native_id = slug).
    fn manga_from(&self, v: &Value) -> Option<Manga> {
        let obj = v.as_object()?;
        let slug = str_field(obj.get("slug"))?;
        let title = str_field(obj.get("title")).unwrap_or_else(|| slug.clone());
        let mut m = Manga::new(SourceId::from(ID), slug.clone(), &title);
        m.cover_url = str_field(obj.get("poster"))
            .and_then(|p| normalize_image_url(&p, &self.base));
        m.author = str_field(obj.get("author"));
        m.status = str_field(obj.get("status"));
        m.manga_type = str_field(obj.get("type"));
        m.genres = obj
            .get("genres")
            .and_then(|x| x.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|g| {
                        g.get("name")
                            .and_then(Value::as_str)
                            .or_else(|| g.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                    .collect()
            })
            .unwrap_or_default();
        m.rating = str_field(obj.get("rating"));
        m.synopsis = str_field(obj.get("synopsis"));
        m.last_chapter = match obj.get("last_chapter") {
            Some(Value::Object(o)) => num_field(o.get("chapter_number")),
            other => num_field(other),
        };
        m.url = Some(self.url(&format!("manga/{slug}")));
        Some(m)
    }
}

#[async_trait::async_trait]
impl Source for KomikcastSource {
    fn id(&self) -> SourceId {
        SourceId::from(ID)
    }

    /// Lightweight liveness probe: plain GET `/robots.txt` (no Inertia or XHR
    /// headers) with a short timeout. The Inertia-flagged HEAD on `/` can hang
    /// behind Laravel/HTTP/2 and costs ~16s to time out. If the robots file is
    /// missing/unsupported, fall back to a plain GET on the base URL.
    async fn ping(&self) -> SourceResult<()> {
        const PING_TIMEOUT: Duration = Duration::from_secs(5);

        async fn probe(client: &reqwest::Client, url: &str) -> SourceResult<u16> {
            let resp = client
                .get(url)
                .header("User-Agent", UA)
                .timeout(PING_TIMEOUT)
                .send()
                .await?;
            Ok(resp.status().as_u16())
        }

        let robots = self.url("robots.txt");
        let base = self.base.clone();
        async fn probe_ping(
            client: &reqwest::Client,
            robots: &str,
            base: &str,
        ) -> SourceResult<()> {
            let status = probe(client, robots).await?;
            if status < 400 {
                return Ok(());
            }
            // Robots file is optional: 404/405/501 means ask for the root
            // instead; other failures (e.g. timeout) are kept.
            if !matches!(status, 404 | 405 | 501) {
                anyhow::bail!("HTTP {} dari {}", status, robots);
            }
            let status = probe(client, base).await?;
            if status < 400 {
                Ok(())
            } else {
                anyhow::bail!("HTTP {} dari {}", status, base)
            }
        }

        let pinned = self.http().await;
        match probe_ping(&pinned, &robots, &base).await {
            Ok(()) => Ok(()),
            Err(_) => probe_ping(&self.client, &robots, &base).await,
        }
    }

    async fn popular(&self, page: u32) -> SourceResult<Vec<Manga>> {
        self.catalogue(&[
            ("sort", "popular".to_string()),
            ("page", page.max(1).to_string()),
        ])
        .await
    }

    async fn latest(&self, page: u32) -> SourceResult<Vec<Manga>> {
        self.catalogue(&[
            ("sort", "latest".to_string()),
            ("page", page.max(1).to_string()),
        ])
        .await
    }

    async fn search(&self, query: &str, page: u32) -> SourceResult<Vec<Manga>> {
        self.catalogue(&[
            ("search", query.to_string()),
            ("page", page.max(1).to_string()),
        ])
        .await
    }

    async fn search_in_genre(
        &self,
        query: &str,
        page: u32,
        genre: Option<&str>,
    ) -> SourceResult<Vec<Manga>> {
        self.list_filtered(genre, None, Some(query), None, page)
            .await
    }

    async fn list(&self, genre: Option<&str>, page: u32) -> SourceResult<Vec<Manga>> {
        self.list_filtered(genre, None, None, None, page).await
    }

    async fn genres(&self) -> SourceResult<Vec<(String, String)>> {
        let props = self.page_props(&self.url("manga?page=1")).await?;
        let list = props.get("genres").and_then(|g| g.as_array()).ok_or_else(|| {
            classified(
                SourceError::ParseError,
                format!("{ID}: genre list tak terduga dari server"),
            )
        })?;
        Ok(list
            .iter()
            .filter_map(|g| {
                let o = g.as_object()?;
                let slug = str_field(o.get("slug"))?;
                let name = str_field(o.get("name"))?;
                if !super::is_genre(&slug, &name) {
                    return None;
                }
                Some((slug, name))
            })
            .collect())
    }

    async fn series(&self, native_id: &str) -> SourceResult<SeriesDetail> {
        if native_id.trim().is_empty() {
            return Err(classified(
                SourceError::Missing,
                format!("{ID}: slug series kosong"),
            ));
        }
        let slug = encode_segment(native_id);
        let url = self.url(&format!("manga/{slug}"));
        let props = self
            .page_props_partial(&url, Some("Manga/Show"), Some("manga"))
            .await?;
        let manga = props.get("manga").ok_or_else(|| {
            classified(
                SourceError::Missing,
                format!("{ID}: manga '{native_id}' tidak ditemukan"),
            )
        })?;
        let slug_back = manga.get("slug").and_then(|s| s.as_str()).unwrap_or("");
        if slug_back.is_empty() || (slug_back != native_id && encode_segment(slug_back) != slug) {
            return Err(classified(
                SourceError::Missing,
                format!("{ID}: manga '{native_id}' tidak ditemukan"),
            ));
        }
        let mut m = self.manga_from(manga).ok_or_else(|| {
            classified(
                SourceError::Missing,
                format!("{ID}: manga '{native_id}' tidak ditemukan"),
            )
        })?;

        let mut chapters: Vec<Chapter> = manga
            .get("chapters")
            .and_then(|c| c.as_array())
            .map(|list| {
                list.iter()
                    .filter_map(|c| {
                        let o = c.as_object()?;
                        let number = num_field(o.get("chapter_number"))?;
                        let title = str_field(o.get("title"))
                            .unwrap_or_else(|| format!("Chapter {number}"));
                        let url = self.url(&format!(
                            "manga/{slug}/chapter/{}",
                            encode_segment(&number)
                        ));
                        Some(Chapter {
                            source: SourceId::from(ID),
                            native_id: number.clone(),
                            title,
                            number,
                            // `created_at` (ISO8601) = tanggal rilis chapter.
                            // `updated_at` upstream sering berupa timestamp re-scrape.
                            updated_at: str_field(o.get("created_at"))
                                .as_deref()
                                .and_then(iso8601_to_millis_utc),
                            url: Some(url),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        chapters.sort_by(|a, b| f64_of(&b.number).total_cmp(&f64_of(&a.number)));
        if let Some(first) = chapters.first() {
            m.last_chapter = Some(first.number.clone());
        }
        Ok(SeriesDetail { manga: m, chapters })
    }

    async fn chapter_pages(&self, m: &Manga, c: &Chapter) -> SourceResult<ChapterPages> {
        let slug = &m.native_id;
        let want: f64 = c.native_id.trim().parse().map_err(|_| {
            classified(
                SourceError::Missing,
                format!("{ID}: chapter {slug} #{} tidak ditemukan", c.native_id),
            )
        })?;
        let url = self.url(&format!(
            "manga/{}/chapter/{}",
            encode_segment(slug),
            encode_segment(&c.native_id)
        ));
        let props = self
            .page_props_partial(&url, Some("Manga/Read"), Some("chapter"))
            .await?;
        let ch = props.get("chapter").ok_or_else(|| {
            classified(
                SourceError::Missing,
                format!("{ID}: chapter {slug} #{} tidak ditemukan", c.native_id),
            )
        })?;
        let got = num_field(ch.get("chapter_number"))
            .and_then(|s| s.trim().parse::<f64>().ok())
            .ok_or_else(|| {
                classified(
                    SourceError::Missing,
                    format!("{ID}: chapter {slug} #{} tidak ditemukan", c.native_id),
                )
            })?;
        if got != want {
            return Err(classified(
                SourceError::Missing,
                format!("{ID}: chapter {slug} #{} tidak ditemukan", c.native_id),
            ));
        }
        let images = image_urls(ch, &self.base);
        if images.is_empty() {
            return Err(classified(
                SourceError::Empty,
                format!("{ID}: chapter {slug} #{} tidak punya gambar", c.native_id),
            ));
        }
        Ok(ChapterPages {
            source: SourceId::from(ID),
            title: m.title.clone(),
            number: c.number.clone(),
            images,
        })
    }
}

/// URL gambar chapter dari `chapter.images[]`:
/// - Urutkan berdasarkan field `order` (stabil bila sama/absen).
/// - Utamakan `r2_url` (`direct-stor.berkasdrive.com`) bila tersedia; fallback ke `image_path`.
/// - Buang banner promosi (`promo` di path mentah) sebelum normalisasi.
fn image_urls(ch: &Value, base: &str) -> Vec<String> {
    let Some(list) = ch.get("images").and_then(|i| i.as_array()) else {
        return Vec::new();
    };
    let mut indexed: Vec<(usize, i64, &Value)> = list
        .iter()
        .enumerate()
        .map(|(idx, im)| {
            let order = im
                .get("order")
                .and_then(|o| o.as_i64())
                .unwrap_or(idx as i64);
            (idx, order, im)
        })
        .collect();
    indexed.sort_by_key(|&(idx, order, _)| (order, idx));

    indexed
        .into_iter()
        .filter_map(|(_, _, im)| {
            let r2 = str_field(im.get("r2_url"));
            let orig = str_field(im.get("image_path"));
            // Buang banner promo jika muncul di salah satu URL (termasuk yang ter-mirror ke R2).
            if r2
                .as_deref()
                .is_some_and(|u| u.to_ascii_lowercase().contains("promo"))
                || orig
                    .as_deref()
                    .is_some_and(|u| u.to_ascii_lowercase().contains("promo"))
            {
                return None;
            }
            // Utamakan `r2_url` jika lolos normalisasi; bila absen/malformed, fallback ke `image_path`.
            [r2, orig]
                .into_iter()
                .flatten()
                .find_map(|raw| normalize_image_url(&raw, base))
        })
        .collect()
}

/// Normalisasi nama/slug genre dari union `/genres` menjadi slug query
/// (mis. "Slice of Life" -> "slice-of-life").
fn slugify_genre(g: &str) -> String {
    let mut out = String::with_capacity(g.len());
    let mut prev_dash = false;
    for ch in g.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

/// Tolak halaman error Inertia (component `Errors/*`).
fn check_inertia_component(page: &Value, url: &str) -> SourceResult<()> {
    let component = page.get("component").and_then(Value::as_str).unwrap_or("");
    if component.starts_with("Errors") {
        return Err(classified(
            SourceError::Missing,
            format!("{ID}: halaman error situs ({component}) untuk {url}"),
        ));
    }
    Ok(())
}

/// Ambil objek `props` dari page Inertia (HTML-auth atau JSON partial).
fn page_props_from_page(page: &Value, url: &str) -> SourceResult<Value> {
    match page.get("props").and_then(|p| p.as_object()) {
        Some(props) => Ok(Value::Object(props.clone())),
        None => Err(classified(
            SourceError::ParseError,
            format!("{ID}: data-page tak terduga dari {url}"),
        )),
    }
}

/// Ambil nilai `data-page="..."` dan decode jadi JSON Inertia.
fn data_page(html: &str) -> Option<Value> {
    for (prefix, quote) in [("data-page=\"", '"'), ("data-page='", '\'')] {
        if let Some(start) = html.find(prefix) {
            let from = start + prefix.len();
            let Some(rel_end) = html[from..].find(quote) else {
                continue;
            };
            let decoded = unescape_entities(&html[from..from + rel_end]);
            if let Ok(val) = serde_json::from_str(&decoded) {
                return Some(val);
            }
        }
    }
    None
}

fn unescape_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        match entity_at(tail) {
            Some((replacement, len)) => {
                out.push_str(&replacement);
                rest = &tail[len..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn entity_at(s: &str) -> Option<(String, usize)> {
    let end = s.find(';')?;
    let body = &s[1..end];
    if body.is_empty() || body.len() > 32 {
        return None;
    }
    let ch = if let Some(hex) = body.strip_prefix("#x").or_else(|| body.strip_prefix("#X")) {
        u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)?
    } else if let Some(dec) = body.strip_prefix('#') {
        dec.parse::<u32>().ok().and_then(char::from_u32)?
    } else {
        match body {
            "quot" => '"',
            "apos" | "39" => '\'',
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "nbsp" => '\u{a0}',
            _ => return None,
        }
    };
    Some((ch.to_string(), end + 1))
}

fn host_of(base: &str) -> String {
    base.split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(base)
        .split(['/', '?', '#', ':'])
        .next()
        .unwrap_or("")
        .to_string()
}

fn is_public_doh_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            !v4.is_private()
                && !v4.is_loopback()
                && !v4.is_link_local()
                && !v4.is_broadcast()
                && !v4.is_documentation()
                && !v4.is_unspecified()
                && !v4.is_multicast()
                && !(a == 100 && (64..=127).contains(&b))
                && !(a == 198 && (b == 18 || b == 19))
                && v4 != Ipv4Addr::new(0, 0, 0, 0)
        }
        IpAddr::V6(v6) => {
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_multicast()
                && (v6.segments()[0] & 0xfe00) != 0xfc00
                && (v6.segments()[0] & 0xffc0) != 0xfe80
                && v6 != Ipv6Addr::LOCALHOST
        }
    }
}

fn f64_of(s: &str) -> f64 {
    s.trim().parse().unwrap_or(0.0)
}

fn encode_with(s: &str, space_plus: bool, keep: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'~')
            || keep.as_bytes().contains(&b)
        {
            out.push(b as char);
        } else if b == b' ' {
            out.push_str(if space_plus { "+" } else { "%20" });
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn encode_query_value(s: &str) -> String {
    encode_with(s, true, "")
}

fn encode_path(s: &str) -> String {
    encode_with(s, false, "/")
}

fn encode_segment(s: &str) -> String {
    encode_with(s, false, "")
}

fn normalize_image_url(p: &str, base: &str) -> Option<String> {
    let p = p.trim();
    if p.is_empty() {
        return None;
    }
    let full = if p.starts_with("//") {
        format!("https:{p}")
    } else if p.contains("://") {
        p.to_string()
    } else {
        let colon_at = p.find(':');
        let slash_at = p.find('/');
        if colon_at.is_some() && slash_at.is_none_or(|s| colon_at < Some(s)) {
            return None;
        }
        return Some(format!("{}/{}", base, encode_path(p.trim_start_matches('/'))));
    };
    let (scheme, rest) = full.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let (host, path_q) = match rest.split_once('/') {
        Some((h, p)) => (h, format!("/{p}")),
        None => (rest, String::new()),
    };
    let (path, query) = match path_q.split_once('?') {
        Some((pth, q)) => (pth, q),
        None => (path_q.as_str(), ""),
    };
    let mut out = format!("{scheme}://{host}{}", encode_path(path));
    if !query.is_empty() {
        out.push('?');
        out.push_str(&encode_with(query, false, "=&"));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json_page(component: &str, props: serde_json::Value) -> String {
        let page = serde_json::json!({
            "component": component,
            "props": props,
            "url": "/manga",
            "version": "1",
        })
        .to_string()
        .replace('"', "&quot;")
        .replace('\'', "&#039;");
        format!("<html><body><div id=\"app\" data-page=\"{page}\"></div></body></html>")
    }

    #[test]
    fn data_page_decode_inertia_entities() {
        let html = json_page(
            "Manga/Index",
            serde_json::json!({"mangas": {"data": [{"title": "A & B's \"Tale\""}]}}),
        );
        let parsed = data_page(&html).expect("valid data-page");
        assert_eq!(parsed["component"], "Manga/Index");
        assert_eq!(
            parsed["props"]["mangas"]["data"][0]["title"],
            "A & B's \"Tale\""
        );
    }

    #[test]
    fn inertia_json_props_langsung_tanpa_html() {
        let page = serde_json::json!({
            "component": "Manga/Show",
            "props": {"manga": {"slug": "overgeared"}, "r2_url": "https://r2.example"},
            "url": "/manga/overgeared",
            "version": "abc123",
        });
        let props = page_props_from_page(&page, "https://komikcast.info/manga/overgeared")
            .expect("JSON props valid");
        assert_eq!(props["manga"]["slug"], "overgeared");
        assert_eq!(props["r2_url"], "https://r2.example");
        assert!(check_inertia_component(&page, "u").is_ok());
        let err_page = serde_json::json!({"component": "Errors/404", "props": {}});
        assert!(check_inertia_component(&err_page, "u").is_err());
    }

    /// Mock server minimal: satu permintaan -> satu respons HTTP.
    async fn mock_once(status: &str, headers: &[(&str, &str)], body: &str) -> (String, tokio::task::JoinHandle<(String, String)>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let status = status.to_string();
        let headers: Vec<(String, String)> = headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let body = body.to_string();
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let mut resp = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
            for (k, v) in &headers {
                resp.push_str(&format!("{k}: {v}\r\n"));
            }
            resp.push_str("\r\n");
            resp.push_str(&body);
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.flush().await;
            (req, body)
        });
        (format!("http://{addr}"), handle)
    }

    /// Accept `count` HTTP/1.1 requests and answer based on the request path.
    /// Returns the base URL and a handle yielding `(request_line, lowercased
    /// request headers)` for each request; used to assert ping's plain GETs.
    async fn mock_ping_server(
        count: usize,
        robots_status: &str,
    ) -> (String, tokio::task::JoinHandle<Vec<(String, String)>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let robots_status = robots_status.to_string();
        let handle = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut seen = Vec::new();
            for _ in 0..count {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut raw = Vec::new();
                let mut buf = [0u8; 1024];
                loop {
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let req = String::from_utf8_lossy(&raw).to_string();
                let mut lines = req.split("\r\n");
                let line = lines.next().unwrap_or("").to_string();
                let headers = lines
                    .take_while(|l| !l.is_empty())
                    .collect::<Vec<_>>()
                    .join("\r\n")
                    .to_ascii_lowercase();
                let status = if line.contains(" /robots.txt ") {
                    robots_status.as_str()
                } else {
                    "200 OK"
                };
                seen.push((line, headers));
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.flush().await;
            }
            seen
        });
        (format!("http://{addr}"), handle)
    }

    fn ping_source(base: &str) -> KomikcastSource {
        KomikcastSource {
            client: reqwest::Client::new(),
            base: base.to_string(),
            host: "localhost".to_string(),
            pinned: OnceCell::new(),
            inertia_version: RwLock::new(None),
        }
    }

    #[tokio::test]
    async fn ping_robots_txt_tanpa_header_inertia() {
        let (base, handle) = mock_ping_server(1, "200 OK").await;
        ping_source(&base)
            .ping()
            .await
            .expect("ping sukses lewat /robots.txt");
        let seen = tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("server tidak menunggu permintaan tambahan")
            .unwrap();
        assert_eq!(seen.len(), 1);
        assert!(
            seen[0].0.starts_with("GET /robots.txt "),
            "ping harus GET /robots.txt, dapat {:?}",
            seen[0].0
        );
        for h in ["x-inertia", "x-requested-with"] {
            assert!(!seen[0].1.contains(h), "ping tidak boleh mengirim {h}");
        }
    }

    #[tokio::test]
    async fn ping_fallback_ke_root_bila_robots_404() {
        let (base, handle) = mock_ping_server(2, "404 Not Found").await;
        ping_source(&base)
            .ping()
            .await
            .expect("ping sukses fallback ke /");
        let seen = tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("server menerima dua permintaan")
            .unwrap();
        assert_eq!(seen.len(), 2);
        assert!(seen[0].0.starts_with("GET /robots.txt "));
        assert!(
            seen[1].0.starts_with("GET / "),
            "fallback harus GET /, dapat {:?}",
            seen[1].0
        );
        for (line, headers) in &seen {
            assert!(line.starts_with("GET "), "ping harus GET, dapat {line:?}");
            for h in ["x-inertia", "x-requested-with"] {
                assert!(!headers.contains(h), "ping tidak boleh mengirim {h}");
            }
        }
    }

    #[tokio::test]
    async fn inertia_props_partial_dari_json() {
        let page = serde_json::json!({
            "component": "Manga/Show",
            "props": {"manga": {"slug": "overgeared"}},
            "url": "/manga/overgeared",
            "version": "v1",
        })
        .to_string();
        let (base, handle) = mock_once(
            "200 OK",
            &[("Content-Type", "application/json")],
            &page,
        ).await;
        let src = KomikcastSource {
            client: reqwest::Client::new(),
            base: base.clone(),
            host: "localhost".to_string(),
            pinned: OnceCell::new(),
            inertia_version: RwLock::new(None),
        };
        *src.inertia_version.write().await = Some("v1".into());
        let props = src
            .page_props_partial(&format!("{base}/manga/overgeared"), Some("Manga/Show"), Some("manga"))
            .await
            .expect("partial JSON");
        assert_eq!(props["manga"]["slug"], "overgeared");
        assert_eq!(src.inertia_version.read().await.as_deref(), Some("v1"));
        let (req, _) = handle.await.unwrap();
        assert!(req.contains("x-inertia: true") || req.contains("X-Inertia: true"));
        assert!(req.to_ascii_lowercase().contains("x-inertia-version: v1"));
        assert!(req.to_ascii_lowercase().contains("x-inertia-partial-component: manga/show"));
        assert!(req.to_ascii_lowercase().contains("x-inertia-partial-data: manga"));
    }

    #[tokio::test]
    async fn inertia_409_refresh_versi_then_full_html_fallback() {
        // Permintaan pertama (versi lama) ditolak 409; fallback harus GET HTML
        // penuh, mengambil `data-page`, lalu menyimpan versi baru.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let page = json_page(
                "Manga/Show",
                serde_json::json!({"manga": {"slug": "overgeared"}}),
            )
            .replace("&quot;version&quot;:&quot;1&quot;", "&quot;version&quot;:&quot;v2&quot;");
            let mut seen = Vec::new();
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                seen.push(String::from_utf8_lossy(&buf[..n]).to_string().to_ascii_lowercase());
                let (status, body) = if seen.len() == 1 {
                    ("409 Conflict", "")
                } else {
                    ("200 OK", page.as_str())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.flush().await;
            }
            seen
        });
        let base = format!("http://{addr}");
        let src = KomikcastSource {
            client: reqwest::Client::new(),
            base: base.clone(),
            host: "localhost".to_string(),
            pinned: OnceCell::new(),
            inertia_version: RwLock::new(Some("stale".into())),
        };
        let url = format!("{base}/manga/overgeared");
        let props = src
            .page_props_partial(&url, Some("Manga/Show"), Some("manga"))
            .await
            .expect("fallback HTML sukses");
        assert_eq!(props["manga"]["slug"], "overgeared");
        assert_eq!(src.inertia_version.read().await.as_deref(), Some("v2"));
        let seen = handle.await.unwrap();
        assert_eq!(seen.len(), 2, "dua request: partial -> 409, lalu full HTML");
        assert!(seen[0].contains("x-inertia-version: stale"));
        assert!(!seen[1].contains("x-inertia-version:"));
    }

    #[test]
    fn image_urls_utamakan_r2_fallback_image_path_dan_urut_order() {
        let ch = serde_json::json!({
            "chapter_number": 349,
            "images": [
                {
                    "order": 2,
                    "r2_url": null,
                    "image_path": "https://cdn.voratoon.com/page 02.jpg"
                },
                {
                    "order": 0,
                    "r2_url": "https://direct-stor.berkasdrive.com/komikcast_info/gambar_komik/overgeared/chapter-349/0001.jpg",
                    "image_path": "https://cdn.voratoon.com/001.jpg"
                },
                {
                    "order": 1,
                    "r2_url": "https://direct-stor.berkasdrive.com/komikcast_info/gambar_komik/overgeared/chapter-349/0002.jpg",
                    "image_path": "https://image2.komiku.to/komiku-promosi.webp"
                },
                {
                    "order": 3,
                    "r2_url": "data:image/gif;base64,broken",
                    "image_path": "https://cdn.voratoon.com/fallback-03.jpg"
                }
            ]
        });
        let imgs = image_urls(&ch, "https://komikcast.info");
        assert_eq!(
            imgs,
            vec![
                "https://direct-stor.berkasdrive.com/komikcast_info/gambar_komik/overgeared/chapter-349/0001.jpg",
                "https://cdn.voratoon.com/page%2002.jpg",
                "https://cdn.voratoon.com/fallback-03.jpg",
            ]
        );
    }

    #[test]
    fn manga_from_memetakan_field_katalog_komikcast() {
        let src = KomikcastSource::new(reqwest::Client::new());
        let item = serde_json::json!({
            "id": 739,
            "title": "Overgeared",
            "slug": "overgeared",
            "status": "Ongoing",
            "type": "Manhwa",
            "rating": "9.1",
            "author": "Park Saenal",
            "poster": "https://direct-stor.berkasdrive.com/komikcast_info/cover_komik/739.webp?v=123",
            "last_chapter": {"id": 428128, "chapter_number": 349},
            "genres": [{"name": "Action", "slug": "action"}, {"name": "Fantasy", "slug": "fantasy"}]
        });
        let m = src.manga_from(&item).expect("valid manga");
        assert_eq!(m.source.as_str(), "komikcast");
        assert_eq!(m.native_id, "overgeared");
        assert_eq!(m.title, "Overgeared");
        assert_eq!(m.last_chapter.as_deref(), Some("349"));
        assert_eq!(m.genres, vec!["Action", "Fantasy"]);
        assert_eq!(
            m.cover_url.as_deref(),
            Some("https://direct-stor.berkasdrive.com/komikcast_info/cover_komik/739.webp?v=123")
        );
        assert_eq!(m.url.as_deref(), Some("https://komikcast.info/manga/overgeared"));
    }

    #[test]
    fn slugify_genre_normalisasi_spasi_dan_kapital() {
        assert_eq!(slugify_genre("Slice of Life"), "slice-of-life");
        assert_eq!(slugify_genre("Martial Arts"), "martial-arts");
        assert_eq!(slugify_genre("4-Koma"), "4-koma");
    }

    #[test]
    fn normalize_image_url_tolak_skema_non_http() {
        assert_eq!(
            normalize_image_url("data:image/png;base64,abc", "https://komikcast.info"),
            None
        );
        assert_eq!(
            normalize_image_url("//cdn.example.com/a b.jpg", "https://komikcast.info").as_deref(),
            Some("https://cdn.example.com/a%20b.jpg")
        );
        assert_eq!(
            normalize_image_url("/uploads/1.webp", "https://komikcast.info").as_deref(),
            Some("https://komikcast.info/uploads/1.webp")
        );
    }
}
