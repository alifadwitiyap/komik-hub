//! Lumos (03.lumosgg.com) — situs Astro SSR + JSON API, tanpa autentikasi.
//!
//! Endpoint (terverifikasi live):
//!   popular  : `/api/popular?tab=komik&period=all&perPage=30&page=N` -> `data[]`
//!   latest   : `/api/home-latest?page=N`                              -> `items[]`
//!   search   : `/api/search?q=&limit=10`                              -> `results[]`
//!   series   : `/comic/{slug}` (SSR) -> h1 + meta + daftar chapter
//!   chapter  : `/read/{slug}/{chapter-slug}` (SSR) -> `<img>` halaman
//!   list/genre: `/browse?page=N&type=&status=&genre=&sort=&q=` (SSR) -> kartu
//!
//! `coverImage` pada `popular`/`search` berupa path (`/api/image/covers/x.webp`)
//! yang digabung dengan base. Pada `latest`, `coverImage` memakai query
//! `?src=<base64 url>&w=...&sig=...` — base64 di-decode jadi URL CDN langsung.
//! Parser HTML std (tanpa crate regex/scraper), mengikuti kiryuu.rs/komikindo.rs.
use crate::model::*;
use crate::source::{classified, Source, SourceError, SourceResult};
use base64::Engine;
use serde_json::Value;
use std::collections::HashSet;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const ID: &str = "lumos";
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                  (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub struct LumosSource {
    client: reqwest::Client,
    base: String,
}

impl LumosSource {
    pub fn new(client: reqwest::Client) -> Self {
        let base =
            std::env::var("LUMOS_BASE").unwrap_or_else(|_| "https://03.lumosgg.com".into());
        LumosSource {
            client,
            base: base.trim_end_matches('/').to_string(),
        }
    }

    fn url(&self, path: &str) -> String {
        if path.starts_with("http://") || path.starts_with("https://") {
            path.to_string()
        } else if path.starts_with('/') {
            format!("{}{}", self.base, path)
        } else {
            format!("{}/{}", self.base, path)
        }
    }

    /// GET dengan retry ringan pada 429/5xx dan error jaringan.
    async fn fetch_with(&self, url: &str) -> SourceResult<String> {
        let mut attempt = 0u32;
        loop {
            match self
                .client
                .get(url)
                .header("user-agent", UA)
                .header("accept", "text/html,application/json")
                .send()
                .await
            {
                Ok(r) => {
                    let status = r.status();
                    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                        return Err(classified(
                            SourceError::RateLimited,
                            format!("lumos: HTTP 429 dari {url}"),
                        ));
                    }
                    if status == reqwest::StatusCode::NOT_FOUND {
                        return Err(classified(
                            SourceError::Missing,
                            format!("lumos: HTTP 404 dari {url}"),
                        ));
                    }
                    if status.is_server_error() && attempt < 2 {
                        attempt += 1;
                        tokio::time::sleep(Duration::from_millis((1u64 << attempt) * 200)).await;
                        continue;
                    }
                    if !status.is_success() {
                        anyhow::bail!("lumos: HTTP {} dari {}", status.as_u16(), url);
                    }
                    return r
                        .text()
                        .await
                        .map_err(|e| anyhow::anyhow!("lumos: baca body {url} gagal: {e}"));
                }
                Err(_) if attempt < 2 => {
                    attempt += 1;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                Err(e) => {
                    anyhow::bail!("lumos: network error {url}: {e}");
                }
            }
        }
    }

    async fn fetch_json(&self, path: &str) -> SourceResult<Value> {
        let url = self.url(path);
        let body = self.fetch_with(&url).await?;
        serde_json::from_str(&body).map_err(|e| {
            classified(
                SourceError::ParseError,
                format!("lumos: {url} bukan JSON ({} byte): {e}", body.len()),
            )
        })
    }

    async fn fetch_html(&self, path: &str) -> SourceResult<String> {
        self.fetch_with(&self.url(path)).await
    }

    /// Halaman katalog SSR. `genre`/`q` opsional, halaman 1-based.
    async fn browse(&self, genre: Option<&str>, query: Option<&str>, page: u32) -> SourceResult<Vec<Manga>> {
        let mut q: Vec<(&str, String)> = vec![("page", page.max(1).to_string())];
        if let Some(g) = genre.map(str::trim).filter(|s| !s.is_empty()) {
            q.push(("genre", g.to_string()));
        }
        if let Some(s) = query.map(str::trim).filter(|s| !s.is_empty()) {
            q.push(("q", s.to_string()));
        }
        let mut path = String::from("/browse?");
        for (i, (k, v)) in q.iter().enumerate() {
            if i > 0 {
                path.push('&');
            }
            path.push_str(k);
            path.push('=');
            path.push_str(&query_encode(v));
        }
        let html = self.fetch_html(&path).await?;
        Ok(parse_browse_cards(&html, &self.base))
    }
}

#[async_trait::async_trait]
impl Source for LumosSource {
    fn id(&self) -> SourceId {
        SourceId::from(ID)
    }

    async fn popular(&self, page: u32) -> SourceResult<Vec<Manga>> {
        let raw = self
            .fetch_json(&format!(
                "/api/popular?tab=komik&period=all&perPage=30&page={}",
                page.max(1)
            ))
            .await?;
        let items = raw
            .get("data")
            .and_then(|v| v.as_array())
            .ok_or_else(|| classified(SourceError::ParseError, "lumos: popular tanpa 'data'"))?;
        Ok(items.iter().filter_map(|v| map_json_manga(v, &self.base)).collect())
    }

    async fn latest(&self, page: u32) -> SourceResult<Vec<Manga>> {
        let raw = self.fetch_json(&format!("/api/home-latest?page={}", page.max(1))).await?;
        let items = raw
            .get("items")
            .and_then(|v| v.as_array())
            .ok_or_else(|| classified(SourceError::ParseError, "lumos: latest tanpa 'items'"))?;
        Ok(items.iter().filter_map(|v| map_json_manga(v, &self.base)).collect())
    }

    async fn search(&self, query: &str, page: u32) -> SourceResult<Vec<Manga>> {
        if page > 1 {
            return Ok(Vec::new()); // API search tanpa paginasi (limit 10)
        }
        let raw = self
            .fetch_json(&format!(
                "/api/search?q={}&limit=10",
                query_encode(query)
            ))
            .await?;
        let items = raw
            .get("results")
            .and_then(|v| v.as_array())
            .ok_or_else(|| classified(SourceError::ParseError, "lumos: search tanpa 'results'"))?;
        Ok(items.iter().filter_map(|v| map_json_manga(v, &self.base)).collect())
    }

    async fn search_in_genre(
        &self,
        query: &str,
        page: u32,
        genre: Option<&str>,
    ) -> SourceResult<Vec<Manga>> {
        // `/browse` menerima `q` + `genre` sekaligus — pakai itu supaya filter
        // genre benar-benar menyaring (search API tidak punya param genre).
        self.browse(genre, Some(query), page).await
    }

    async fn list(&self, genre: Option<&str>, page: u32) -> SourceResult<Vec<Manga>> {
        self.browse(genre, None, page).await
    }

    async fn genres(&self) -> SourceResult<Vec<(String, String)>> {
        let html = self.fetch_html("/browse?page=1").await?;
        let out = parse_browse_genres(&html);
        if out.is_empty() {
            return Err(classified(
                SourceError::ParseError,
                "lumos: daftar genre kosong (struktur /browse berubah?)",
            ));
        }
        Ok(out)
    }

    async fn series(&self, native_id: &str) -> SourceResult<SeriesDetail> {
        let slug = native_id.trim().trim_matches('/').to_string();
        if slug.is_empty() {
            return Err(classified(SourceError::Missing, "lumos: slug series kosong"));
        }
        let url = self.url(&format!("/comic/{}", encode_path(&slug)));
        let html = self.fetch_with(&url).await?;
        // Halaman tak ditemukan di-redirect ke katalog bertajuk "Browse Series".
        if is_browse_redirect(&html) {
            return Err(classified(
                SourceError::Missing,
                format!("lumos:{} tidak ditemukan", native_id),
            ));
        }
        Ok(parse_series(&html, &slug, &url))
    }

    async fn chapter_pages(&self, manga: &Manga, chapter: &Chapter) -> SourceResult<ChapterPages> {
        let url = chapter
            .url
            .clone()
            .or_else(|| {
                let n = chapter.number.trim();
                if n.is_empty() {
                    None
                } else {
                    Some(format!(
                        "{}/read/{}/chapter-{}",
                        self.base,
                        encode_path(&manga.native_id),
                        encode_path(n)
                    ))
                }
            })
            .ok_or_else(|| classified(SourceError::Missing, "lumos: chapter tanpa URL"))?;
        let html = self.fetch_with(&url).await?;
        if is_browse_redirect(&html) {
            return Err(classified(
                SourceError::Missing,
                format!("lumos:{} chapter {} tidak ditemukan", manga.native_id, chapter.number),
            ));
        }
        let images = parse_reader_images(&html);
        if images.is_empty() {
            return Err(classified(
                SourceError::Empty,
                format!("lumos: {} chapter {} tanpa gambar", manga.title, chapter.number),
            ));
        }
        Ok(ChapterPages {
            source: SourceId::from(ID),
            title: chapter.title.clone(),
            number: chapter.number.clone(),
            images,
        })
    }
}

// ---------------------------------------------------------------------------
// JSON -> model
// ---------------------------------------------------------------------------

fn jstr(v: &Value, key: &str) -> Option<String> {
    match v.get(key)? {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// `coverImage` bisa berupa path (`/api/image/covers/x.webp`) ATAU URL dengan
/// query `?src=<base64 url>&w=...&sig=...`. Yang terakhir di-decode jadi URL
/// CDN langsung (lebih bersih & tanpa tergantung helper image situs).
fn map_cover(v: &Value, base: &str) -> Option<String> {
    let raw = jstr(v, "coverImage")?;
    if let Some(rest) = raw.split_once("?src=").map(|(_, r)| r) {
        let b64 = rest.split('&').next().unwrap_or("");
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
            if let Ok(url) = String::from_utf8(bytes) {
                if url.starts_with("http://") || url.starts_with("https://") {
                    return Some(url);
                }
            }
        }
    }
    Some(join_url(base, &raw))
}

/// Rating API berupa angka ~0..500 (456 = 4.6 di UI). Skalakan ke 0..10.
fn rating_display(v: &Value) -> Option<String> {
    let n = match v.get("rating")? {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    if n <= 0.0 {
        return None;
    }
    let scaled = (n / 100.0 * 10.0).round() / 10.0;
    let s = format!("{scaled}");
    Some(s.strip_suffix(".0").unwrap_or(&s).to_string())
}

fn map_json_manga(v: &Value, base: &str) -> Option<Manga> {
    let slug = jstr(v, "slug")?;
    let title = jstr(v, "title").unwrap_or_else(|| slug.clone());
    let mut m = Manga::new(SourceId::from(ID), slug.clone(), &title);
    m.cover_url = map_cover(v, base);
    m.url = Some(format!("{}/comic/{}", base, encode_path(&slug)));
    m.status = jstr(v, "status");
    m.manga_type = jstr(v, "type");
    m.author = jstr(v, "author").or_else(|| jstr(v, "artist"));
    m.rating = rating_display(v);
    m.last_chapter = jstr(v, "latestChapter").or_else(|| {
        v.get("recentChapters")
            .and_then(|x| x.as_array())
            .and_then(|a| a.first())
            .and_then(|c| jstr(c, "number"))
    });
    if m.genres.is_empty() {
        m.genres = v
            .get("genres")
            .and_then(|x| x.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|g| g.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
    }
    m.updated_at = v
        .get("recentChapters")
        .and_then(|x| x.as_array())
        .and_then(|a| a.first())
        .and_then(|c| jstr(c, "timeAgo"))
        .as_deref()
        .and_then(parse_relative_date);
    Some(m)
}

// ---------------------------------------------------------------------------
// SSR HTML -> model
// ---------------------------------------------------------------------------

/// Kartu katalog di `/browse`: `<div class="... htg-card ...">` memuat
/// `href="/comic/{slug}"`, `<h3>judul</h3>`, dan `<img src=cover>`.
fn parse_browse_cards(html: &str, base: &str) -> Vec<Manga> {
    const MARK: &str = "htg-card bg-surface-900";
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0usize;
    while let Some(rel) = html.get(pos..).and_then(|s| s.find(MARK)) {
        let start = pos + rel;
        let end = html[start + MARK.len()..]
            .find(MARK)
            .map(|x| start + MARK.len() + x)
            .unwrap_or(html.len());
        let chunk = &html[start..end];
        pos = end.max(start + 1);
        let Some(href) = chunk.find("/comic/").and_then(|k| {
            let rest = &chunk[k + 7..];
            let e = rest.find(['"', '/']).unwrap_or(rest.len());
            if e == 0 { None } else { Some(rest[..e].to_string()) }
        }) else { continue };
        if !seen.insert(href.clone()) {
            continue;
        }
        let title = text_of_first(chunk, "h3").filter(|s| !s.is_empty()).unwrap_or_else(|| href.clone());
        let mut m = Manga::new(SourceId::from(ID), href.clone(), &title);
        m.url = Some(format!("{}/comic/{}", base, encode_path(&href)));
        m.cover_url = first_attr_of(chunk, "img", "src").map(|s| join_url(base, &s));
        // status tampil sebagai `ongoing` / `completed` di teks kartu.
        let plain = text_content(chunk).to_lowercase();
        for st in ["ongoing", "completed", "tamat"] {
            if plain.contains(st) {
                m.status = Some(st.to_string());
                break;
            }
        }
        out.push(m);
    }
    out
}

/// Filter genre di `/browse`:
/// `<label ... data-bf-genre-name="action" ...><input value="action"><span class="truncate">Action</span></label>`
fn parse_browse_genres(html: &str) -> Vec<(String, String)> {
    const MARK: &str = "data-bf-genre-name=\"";
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0usize;
    while let Some(rel) = html.get(pos..).and_then(|s| s.find(MARK)) {
        let start = pos + rel + MARK.len();
        let slug_end = html[start..].find('"').map(|x| start + x).unwrap_or(start);
        let slug = &html[start..slug_end];
        pos = slug_end.max(pos + 1);
        if slug.is_empty() || !seen.insert(slug.to_string()) {
            continue;
        }
        // Label ada di `<span class="truncate">Nama</span>` setelah checkbox.
        let name = html.get(slug_end..).and_then(|rest| {
            let gt = rest.find('>')? + 1;
            let span = rest[gt..].find("class=\"truncate\"")? + gt;
            let s_gt = rest[span..].find('>')? + span + 1;
            let close = rest[s_gt..].find("</span>")? + s_gt;
            Some(strip_html(&rest[s_gt..close]))
        }).filter(|s| !s.is_empty()).unwrap_or_else(|| slug.to_string());
        out.push((slug.to_string(), name));
    }
    out
}

fn parse_series(html: &str, native_id: &str, url: &str) -> SeriesDetail {
    let title = text_of_first(html, "h1")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| native_id.to_string());
    let mut m = Manga::new(SourceId::from(ID), native_id.to_string(), &title);
    m.url = Some(url.to_string());
    m.synopsis = super::common::meta_description_raw(html)
        .map(strip_html)
        .filter(|s| !s.is_empty());

    let plain = text_content(html);
    m.status = label_value(&plain, "Status", &["Type", "Author", "Artist", "Tahun", "Dilihat", "Project"]);
    m.manga_type = label_value(&plain, "Type", &["Author", "Artist", "Tahun", "Dilihat", "Project"]);
    m.author = label_value(&plain, "Author", &["Artist", "Tahun", "Dilihat", "Project"]);
    m.rating = rating_from_plain(&plain);
    // cover: `<img src="https://lms.imgsvr.my.id/covers/xxx.webp" ...>`
    m.cover_url = first_attr_of(html, "img", "src").and_then(|s| {
        if s.contains("/covers/") {
            Some(join_url(&self_origin(url), &s))
        } else {
            None
        }
    }).or_else(|| {
        html.match_indices("/covers/").find_map(|(k, _)| {
            let start = k.checked_sub(120)?;
            let tag = &html[start..k];
            let q = tag.rfind("src=\"")? + 5;
            let e = tag[q..].find('"')? + q;
            Some(join_url(&self_origin(url), &tag[q..e]))
        })
    });
    m.genres = parse_series_genres(html);
    let chapters = parse_chapters(html, url);
    m.last_chapter = chapters.first().map(|c| c.number.clone());
    SeriesDetail { manga: m, chapters }
}

/// Genre pada halaman series: `<a href="/browse?genre=action" ...> Action </a>`.
fn parse_series_genres(html: &str) -> Vec<String> {
    const MARK: &str = "/browse?genre=";
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0usize;
    while let Some(rel) = html.get(pos..).and_then(|s| s.find(MARK)) {
        let start = pos + rel + MARK.len();
        let slug_end = html[start..].find('"').map(|x| start + x).unwrap_or(start);
        let slug = &html[start..slug_end];
        pos = slug_end.max(pos + 1);
        if slug.is_empty() || !seen.insert(slug.to_string()) {
            continue;
        }
        // teks label = isi <a ...> sampai </a>
        let name = html.get(slug_end..).and_then(|rest| {
            let gt = rest.find('>')? + 1;
            let close = rest[gt..].find("</a>")? + gt;
            Some(strip_html(&rest[gt..close]))
        }).unwrap_or_else(|| slug.to_string());
        out.push(name);
    }
    out
}

/// Baris chapter: `<a href="/read/{slug}/chapter-N" data-chapter="N " ...>`
/// di dalam `#tab-chapters`. `data-chapter` bisa memuat label tambahan
/// (mis. "25 Fix") — dipakai sebagai nomor tampilan.
fn parse_chapters(html: &str, base_url: &str) -> Vec<Chapter> {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64);
    let start = html.find("id=\"tab-chapters\"").unwrap_or(0);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut from = start;
    while let Some((raw, inner, end)) = tag_at(html, "a", from) {
        from = end.max(from + 1);
        if !raw.contains("data-chapter=") {
            continue;
        }
        let Some(href) = attr_value(raw, "href") else { continue };
        let Some(chapter_slug) = href.strip_prefix("/read/").and_then(|r| r.rsplit('/').next()) else { continue };
        if !chapter_slug.starts_with("chapter-") {
            continue;
        }
        let url = join_url(&self_origin(base_url), &href);
        if !seen.insert(url.clone()) {
            continue;
        }
        let number = attr_value(raw, "data-chapter")
            .unwrap_or_else(|| chapter_slug.trim_start_matches("chapter-").to_string())
            .trim().to_string();
        if number.is_empty() {
            continue;
        }
        let title = format!("Chapter {}", number);
        out.push(Chapter {
            source: SourceId::from(ID),
            native_id: chapter_slug.to_string(),
            title,
            number,
            updated_at: now_ms.and_then(|n| parse_chapter_date_in_inner(inner, n)),
            url: Some(url),
        });
    }
    out
}

/// Tanggal relatif dari semua `<span>` di dalam satu baris chapter.
/// Tidak bergantung pada class CSS tertentu (mis. `sm:w-24`).
fn parse_chapter_date_in_inner(inner: &str, now_ms: i64) -> Option<i64> {
    let mut from = 0usize;
    while let Some((_, span, end)) = tag_at(inner, "span", from) {
        from = end.max(from + 1);
        let txt = strip_html(span);
        if let Some(ts) = parse_relative_date_at(&txt, now_ms) {
            return Some(ts);
        }
    }
    None
}

/// Gambar reader asli: `src="https://lms.imgsvr.my.id/comic/{slug}/chapter-N/NNN_x.webp"`.
/// Iklan (alt "slot online"/"Advertisement", onerror → `[data-ad-fail-hide]`),
/// logo, dan placeholder TIDAK mengandung `/comic/` — otomatis terbuang.
fn parse_reader_images(html: &str) -> Vec<String> {
    // Batasi ke container reader saat marker ada: cover katalog `/browse` juga
    // memakai URL `/comic/...` sehingga filter URL saja bisa salah menerima.
    const READER: &str = r#"id="reader-pages""#;
    const NEXT: &str = r#"id="reader-comments""#;
    let scope = if let Some(start) = html.find(READER) {
        let from = start + READER.len();
        &html[start..html
            .get(from..)
            .and_then(|s| s.find(NEXT))
            .map(|x| from + x)
            .unwrap_or(html.len())]
    } else {
        html
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut from = 0usize;
    while let Some((raw, _, end)) = tag_at(scope, "img", from) {
        from = end.max(from + 1);
        let Some(src) = attr_value(raw, "src") else { continue };
        if !(src.starts_with("http://") || src.starts_with("https://")) || !src.contains("/comic/") {
            continue;
        }
        let alt = attr_value(raw, "alt").unwrap_or_default().to_lowercase();
        if alt.contains("slot online") || alt.contains("advertisement") {
            continue;
        }
        if raw.contains("data-ad-fail-hide") {
            continue;
        }
        if seen.insert(src.clone()) {
            out.push(src);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// util HTML/string std
// ---------------------------------------------------------------------------

/// Teks dari tag pertama `{tag}` (isi, tanpa tag bersarang).
fn text_of_first(html: &str, tag: &str) -> Option<String> {
    tag_at(html, tag, 0).map(|(_, inner, _)| strip_html(inner)).filter(|s| !s.is_empty())
}

fn first_attr_of(html: &str, tag: &str, attr: &str) -> Option<String> {
    let (raw, _, _) = tag_at(html, tag, 0)?;
    attr_value(raw, attr)
}

/// (tag pembuka, isi, index setelah tag penutup) untuk `<{tag} ...>isi</{tag}>`.
fn tag_at<'a>(html: &'a str, tag: &str, from: usize) -> Option<(&'a str, &'a str, usize)> {
    let needle = format!("<{}", tag);
    let close = format!("</{}>", tag);
    let mut pos = from;
    loop {
        let rel = html.get(pos..)?.find(&needle)?;
        let start = pos + rel;
        let after = start + needle.len();
        let boundary = html.as_bytes().get(after).is_none_or(|b| b.is_ascii_whitespace() || *b == b'>');
        if boundary {
            let gt = after + html.get(after..)?.find('>')?;
            let raw = &html[start..=gt];
            if let Some(cr) = html.get(gt + 1..)?.find(&close) {
                let inner_start = gt + 1;
                let inner_end = inner_start + cr;
                return Some((raw, &html[inner_start..inner_end], inner_end + close.len()));
            }
            return Some((raw, "", gt + 1)); // tag void (<img>)
        }
        pos = after;
    }
}

fn attr_value(tag: &str, attr: &str) -> Option<String> {
    let needle = format!("{}=", attr);
    let mut rest = tag;
    while let Some(i) = rest.find(&needle) {
        let before_ok = i == 0 || !rest[..i].chars().next_back()
            .map(|c| c.is_alphanumeric() || c == '-' || c == '_').unwrap_or(false);
        rest = &rest[i + needle.len()..];
        if !before_ok { continue; }
        match rest.chars().next() {
            Some(q @ '"') | Some(q @ '\'') => {
                let body = &rest[q.len_utf8()..];
                let end = body.find(q)?;
                return Some(body[..end].to_string());
            }
            _ => {
                let end = rest.find(|c: char| c.is_whitespace() || c == '>').unwrap_or(rest.len());
                return Some(rest[..end].to_string());
            }
        }
    }
    None
}

/// Teks tampilan (tag jadi spasi) untuk membaca panel metadata.
fn text_content(html: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => { in_tag = true; out.push(' '); }
            '>' => { in_tag = false; out.push(' '); }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    unescape(&out).split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Rating tampil sebagai "Beri Rating 4.6 Rating ..." di panel series.
fn rating_from_plain(plain: &str) -> Option<String> {
    let k = plain.find("Beri Rating")? + "Beri Rating".len();
    let rest = plain.get(k..)?;
    let tok = rest.split_whitespace().next()?;
    let v: f64 = tok.parse().ok()?;
    if !(0.0..=10.0).contains(&v) || v == 0.0 { return None; }
    let s = format!("{v}");
    Some(s.strip_suffix(".0").unwrap_or(&s).to_string())
}

/// Nilai setelah label dalam teks tampilan, sampai label berikutnya.
fn label_value(plain: &str, label: &str, stops: &[&str]) -> Option<String> {
    let toks: Vec<&str> = plain.split_whitespace().collect();
    let i = toks.iter().position(|t| *t == label)? + 1;
    let mut j = i;
    while j < toks.len() {
        if stops.contains(&toks[j]) { break; }
        j += 1;
    }
    if i >= j { return None; }
    Some(toks[i..j].join(" "))
}

/// Tanggal relatif Indonesia: "8 menit lalu", "1 minggu lalu", "baru saja".
/// `now_ms` di-freeze pemanggil supaya banyak chapter tak terkena jitter 1 ms.
fn parse_relative_date_at(s: &str, now_ms: i64) -> Option<i64> {
    let t = s.trim().to_lowercase();
    if t.is_empty() { return None; }
    if t.contains("baru saja") || t.contains("beberapa detik") { return Some(now_ms); }
    let n: i64 = t.split_whitespace().find_map(|w| w.parse().ok())?;
    let mult: i64 = if t.contains("detik") { 1_000 }
        else if t.contains("menit") { 60_000 }
        else if t.contains("jam") { 3_600_000 }
        else if t.contains("hari") { 86_400_000 }
        else if t.contains("minggu") { 604_800_000 }
        else if t.contains("bulan") { 2_592_000_000 }
        else if t.contains("tahun") { 31_536_000_000 }
        else { return None; };
    Some(now_ms - n.saturating_mul(mult))
}

fn parse_relative_date(s: &str) -> Option<i64> {
    let now_ms = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_millis() as i64;
    parse_relative_date_at(s, now_ms)
}

/// Soft-404: halaman tak ditemukan di-redirect (HTTP 200) ke katalog `/browse`
/// bertajuk "Browse Series" — bukan chapter/series asli.
fn is_browse_redirect(html: &str) -> bool {
    text_of_first(html, "h1")
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    == Some("Browse Series")
        || title_tag(html).trim().starts_with("Browse Series")
}

fn title_tag(html: &str) -> String {
    text_of_first(html, "title").unwrap_or_default()
}

fn self_origin(url: &str) -> String {
    if let Some(k) = url.find("://") {
        let after = &url[k + 3..];
        return match after.find('/') {
            Some(s) => url[..k + 3 + s].to_string(),
            None => url.to_string(),
        };
    }
    url.to_string()
}

fn join_url(base: &str, u: &str) -> String {
    if u.starts_with("http://") || u.starts_with("https://") { return u.to_string(); }
    if let Some(rest) = u.strip_prefix("//") {
        let scheme = base.split_once("://").map(|(s, _)| s).unwrap_or("https");
        return format!("{}://{}", scheme, rest);
    }
    if u.starts_with('/') { return format!("{}{}", self_origin(base), u); }
    format!("{}/{}", base.trim_end_matches('/'), u)
}

fn encode_path(p: &str) -> String {
    let mut s = String::with_capacity(p.len());
    for &b in p.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-'|b'.'|b'_'|b'~'|b'/'|b'%') {
            s.push(b as char);
        } else {
            s.push_str(&format!("%{:02X}", b));
        }
    }
    s
}

fn query_encode(s: &str) -> String {
    let mut out = String::new();
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-'|b'.'|b'_'|b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn strip_html(s: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    unescape(out.trim())
}

fn unescape(s: &str) -> String {
    s.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
        .replace("&#39;", "'").replace("&#039;", "'").replace("&quot;", "\"")
        .replace("&#8217;", "'").replace("&#8216;", "'")
        .replace("&#8220;", "\"").replace("&#8221;", "\"")
        .replace("&hellip;", "…").replace("&nbsp;", " ").trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn popular_json_mapping() {
        let v: Value = serde_json::from_str(r#"{
            "id":"abc","title":"Conan","slug":"conan",
            "coverImage":"/api/image/covers/x.webp","type":"manga","status":"ongoing",
            "rating":456,"latestChapter":"32","genres":["Action","Fantasy"]
        }"#).unwrap();
        let m = map_json_manga(&v, "https://03.lumosgg.com").unwrap();
        assert_eq!(m.native_id, "conan");
        assert_eq!(m.title, "Conan");
        assert_eq!(m.cover_url.as_deref(), Some("https://03.lumosgg.com/api/image/covers/x.webp"));
        assert_eq!(m.rating.as_deref(), Some("4.6"));
        assert_eq!(m.last_chapter.as_deref(), Some("32"));
        assert_eq!(m.genres, vec!["Action", "Fantasy"]);
    }

    #[test]
    fn latest_cover_base64_decoded() {
        let raw = "https://lms.imgsvr.my.id/comic/x/cover.webp";
        let b64 = base64::engine::general_purpose::STANDARD.encode(raw);
        let v: Value = serde_json::from_str(&format!(r#"{{
            "title":"X","slug":"x","coverImage":"/api/image/thumbnail?src={b64}&w=480&sig=abc",
            "recentChapters":[{{"number":"96","slug":"chapter-96","timeAgo":"8 menit lalu","isNew":true}}]
        }}"#)).unwrap();
        let m = map_json_manga(&v, "https://03.lumosgg.com").unwrap();
        assert_eq!(m.cover_url.as_deref(), Some(raw));
        assert_eq!(m.last_chapter.as_deref(), Some("96"));
        assert!(m.updated_at.is_some());
    }

    #[test]
    fn browse_redirect_dideteksi() {
        let html = r#"<title>  Browse Series | LumosKomik </title><h1>  Browse Series  </h1>
          <img src="https://lms.imgsvr.my.id/comic/x/chapter-1/001_a.webp">"#;
        assert!(is_browse_redirect(html));
        assert!(!is_browse_redirect(
            r#"<title>Chapter 1 | LumosKomik</title><h1>Chapter 1</h1>"#
        ));
    }

    #[test]
    fn reader_buang_iklan() {
        let html = r#"<img src="https://lms.imgsvr.my.id/ai-u/ad.gif" alt="slot online" onerror="x">
          <img src="/api/image/thumbnail?src=abc" alt="Advertisement">
          <img src="https://lms.imgsvr.my.id/comic/x/chapter-1/001_a.webp" alt="Page 1" onerror="retry">
          <img src="https://lms.imgsvr.my.id/comic/x/chapter-1/002_a.webp" alt="Page 2">"#;
        let imgs = parse_reader_images(html);
        assert_eq!(imgs.len(), 2);
        assert!(imgs[0].ends_with("001_a.webp"));
        assert!(imgs[1].ends_with("002_a.webp"));
    }

    #[test]
    fn genre_dari_browse_filters() {
        let html = r#"<label class="bf" data-bf-genre-name="action">
            <input type="checkbox" value="action"><span class="truncate">Action</span></label>
          <label class="bf" data-bf-genre-name="4-koma">
            <input type="checkbox" value="4-koma"><span class="truncate">4-Koma</span></label>"#;
        assert_eq!(parse_browse_genres(html), vec![
            ("action".into(), "Action".into()),
            ("4-koma".into(), "4-Koma".into()),
        ]);
    }

    #[test]
    fn series_meta_dan_chapter() {
        let html = r#"<meta name="description" content="Sinopsisـ">
          <h1>Judul Seri</h1>
          <a href="/browse?genre=action">Action</a>
          Status ongoing Type MANGA Author Orange Perch Artist Orange Perch Tahun 2026 Dilihat 32.6K
          <div id="tab-chapters">
            <a href="/read/judul-seri/chapter-32" data-chapter="32 " class="x">Chapter 32</a>
            <a href="/read/judul-seri/chapter-31" data-chapter="31 " class="x">Chapter 31</a>
          </div>"#;
        let d = parse_series(html, "judul-seri", "https://03.lumosgg.com/comic/judul-seri");
        assert_eq!(d.manga.title, "Judul Seri");
        assert_eq!(d.manga.status.as_deref(), Some("ongoing"));
        assert_eq!(d.manga.manga_type.as_deref(), Some("MANGA"));
        assert_eq!(d.manga.author.as_deref(), Some("Orange Perch"));
        assert_eq!(d.manga.genres, vec!["Action"]);
        assert_eq!(d.chapters.len(), 2);
        assert_eq!(d.chapters[0].number, "32");
        assert_eq!(d.chapters[0].url.as_deref(), Some("https://03.lumosgg.com/read/judul-seri/chapter-32"));
    }
    #[test]
    fn parse_chapters_ekstrak_tanggal_relatif_ssr() {
        let html = r#"<div id="tab-chapters">
            <a href="/read/x/chapter-30" data-chapter="30 "><span class="sm:w-24">5 jam lalu</span></a>
            <a href="/read/x/chapter-29" data-chapter="29 "><span class="text-surface-400">1 minggu lalu</span></a>
            <a href="/read/x/chapter-28" data-chapter="28 "><span>1 bulan lalu</span></a>
            <a href="/read/x/chapter-27" data-chapter="27 "><span>1 bulan lalu</span></a>
            <a href="/read/x/chapter-26-fix" data-chapter="25 Fix"><span>2 bulan lalu</span></a>
          </div>"#;
        let chapters = parse_chapters(html, "https://03.lumosgg.com/comic/x");
        assert_eq!(chapters.len(), 5);
        assert_eq!(chapters[4].number, "25 Fix");
        let dates: Vec<_> = chapters.iter().map(|c| c.updated_at).collect();
        assert!(dates.iter().all(|d| d.is_some()), "semua chapter harus bertanggal: {dates:?}");
        assert_eq!(dates[2], dates[3], "dua baris '1 bulan lalu' identik persis");
    }

}
