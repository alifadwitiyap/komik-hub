//! MGKomik SSR. Katalog di `/search/`, detail di `/komik/{slug}/`,
//! dan halaman baca di `/komik/{slug}/{chapter-slug}/`.
//! Parser juga menerima markup katalog dan reader v2.
use crate::adapters::common::iso8601_to_millis_offset;
use crate::adapters::is_genre;
use crate::model::*;
use crate::source::{classified, Source, SourceError, SourceResult};
use std::collections::HashSet;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const ID: &str = "mgkomik";
const DEFAULT_BASE: &str = "https://one.mgkomik.to";
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                  (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub struct MgkomikSource {
    client: reqwest::Client,
    base: String,
}

impl MgkomikSource {
    pub fn new(client: reqwest::Client) -> Self {
        let base = std::env::var("MGKOMIK_BASE").unwrap_or_else(|_| DEFAULT_BASE.into());
        MgkomikSource {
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

    /// GET dengan retry ringan pada 5xx dan error jaringan.
    async fn fetch_with(&self, url: &str) -> SourceResult<String> {
        let mut attempt = 0u32;
        loop {
            match self
                .client
                .get(url)
                .header("user-agent", UA)
                .header("accept", "text/html,application/xhtml+xml")
                .header("referer", format!("{}/", self.base))
                .send()
                .await
            {
                Ok(r) => {
                    let status = r.status();
                    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                        return Err(classified(
                            SourceError::RateLimited,
                            format!("mgkomik: HTTP 429 dari {url}"),
                        ));
                    }
                    if status == reqwest::StatusCode::NOT_FOUND {
                        return Err(classified(
                            SourceError::Missing,
                            format!("mgkomik: HTTP 404 dari {url}"),
                        ));
                    }
                    if status.is_server_error() && attempt < 2 {
                        attempt += 1;
                        tokio::time::sleep(Duration::from_millis((1u64 << attempt) * 200)).await;
                        continue;
                    }
                    if !status.is_success() {
                        anyhow::bail!("mgkomik: HTTP {} dari {}", status.as_u16(), url);
                    }
                    return r
                        .text()
                        .await
                        .map_err(|e| anyhow::anyhow!("mgkomik: baca body {url} gagal: {e}"));
                }
                Err(_) if attempt < 2 => {
                    attempt += 1;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                Err(e) => {
                    anyhow::bail!("mgkomik: network error {url}: {e}");
                }
            }
        }
    }

    async fn fetch_html(&self, path: &str) -> SourceResult<String> {
        self.fetch_with(&self.url(path)).await
    }

    fn uses_browse_catalog(&self) -> bool {
        matches!(
            reqwest::Url::parse(&self.base)
                .ok()
                .as_ref()
                .and_then(reqwest::Url::host_str),
            Some("one.mgkomik.to" | "web1.mgkomik.cc")
        )
    }

    fn catalog_path(&self, order: &str, genre: Option<&str>, page: u32) -> String {
        let (path, genre_key) = if self.uses_browse_catalog() {
            ("/search/?order=", "genres[]")
        } else {
            ("/komik/?order_by=", "filter")
        };
        let mut path = format!("{path}{order}&page={}", page.max(1));
        if let Some(genre) = genre.map(str::trim).filter(|s| !s.is_empty()) {
            let genre = query_encode(&slugify_genre(genre));
            path.push_str(&format!("&{genre_key}={genre}"));
        }
        path
    }

    async fn fetch_catalog(
        &self,
        order_by: &str,
        genre: Option<&str>,
        page: u32,
    ) -> SourceResult<Vec<Manga>> {
        let html = self
            .fetch_html(&self.catalog_path(order_by, genre, page))
            .await?;
        Ok(parse_search_cards(&html, &self.base))
    }
}

#[async_trait::async_trait]
impl Source for MgkomikSource {
    fn id(&self) -> SourceId {
        SourceId::from(ID)
    }

    async fn popular(&self, page: u32) -> SourceResult<Vec<Manga>> {
        self.fetch_catalog("views", None, page).await
    }

    async fn latest(&self, page: u32) -> SourceResult<Vec<Manga>> {
        self.fetch_catalog("latest", None, page).await
    }

    async fn search(&self, query: &str, page: u32) -> SourceResult<Vec<Manga>> {
        self.search_in_genre(query, page, None).await
    }

    async fn search_in_genre(
        &self,
        query: &str,
        page: u32,
        genre: Option<&str>,
    ) -> SourceResult<Vec<Manga>> {
        let q = query.trim();
        let mut path = format!("/search/?q={}&page={}", query_encode(q), page.max(1));
        if let Some(g) = genre.map(str::trim).filter(|s| !s.is_empty()) {
            let slug = slugify_genre(g);
            path.push_str("&genres[]=");
            path.push_str(&query_encode(&slug));
        }
        let html = self.fetch_html(&path).await?;
        Ok(parse_search_cards(&html, &self.base))
    }

    async fn list(&self, genre: Option<&str>, page: u32) -> SourceResult<Vec<Manga>> {
        self.fetch_catalog("latest", genre, page).await
    }

    async fn genres(&self) -> SourceResult<Vec<(String, String)>> {
        let path = if self.uses_browse_catalog() {
            "/search/"
        } else {
            "/komik/"
        };
        let html = self.fetch_html(path).await?;
        let out = parse_genres(&html);
        if out.is_empty() {
            return Err(classified(
                SourceError::ParseError,
                format!("mgkomik: daftar genre kosong (struktur {path} berubah?)"),
            ));
        }
        Ok(out)
    }

    async fn series(&self, native_id: &str) -> SourceResult<SeriesDetail> {
        let slug = native_id.trim().trim_matches('/').to_string();
        if slug.is_empty() {
            return Err(classified(
                SourceError::Missing,
                "mgkomik: slug series kosong",
            ));
        }
        let url = self.url(&format!("/komik/{}/", encode_path(&slug)));
        let html = self.fetch_with(&url).await?;
        if is_not_found_page(&html) {
            return Err(classified(
                SourceError::Missing,
                format!("mgkomik:{native_id} tidak ditemukan"),
            ));
        }
        parse_series(&html, &slug, &url, &self.base).ok_or_else(|| {
            classified(
                SourceError::Missing,
                format!("mgkomik:{native_id} tidak ditemukan"),
            )
        })
    }

    async fn chapter_pages(&self, manga: &Manga, chapter: &Chapter) -> SourceResult<ChapterPages> {
        let url = chapter
            .url
            .clone()
            .or_else(|| {
                let nid = chapter.native_id.trim().trim_matches('/');
                if !nid.is_empty() {
                    if nid.contains('/') {
                        return Some(format!("{}/komik/{}/", self.base, encode_path(nid)));
                    }
                    return Some(format!(
                        "{}/komik/{}/{}/",
                        self.base,
                        encode_path(&manga.native_id),
                        encode_path(nid)
                    ));
                }
                let n = chapter.number.trim();
                if n.is_empty() {
                    None
                } else {
                    Some(format!(
                        "{}/komik/{}/chapter-{}/",
                        self.base,
                        encode_path(&manga.native_id),
                        encode_path(n)
                    ))
                }
            })
            .ok_or_else(|| classified(SourceError::Missing, "mgkomik: chapter tanpa URL"))?;

        let html = self.fetch_with(&url).await?;
        if is_not_found_page(&html) {
            return Err(classified(
                SourceError::Missing,
                format!(
                    "mgkomik:{} chapter {} tidak ditemukan",
                    manga.native_id, chapter.number
                ),
            ));
        }
        let images = parse_reader_images(&html)
            .into_iter()
            .map(|image| join_url(&self.base, &image))
            .collect::<Vec<_>>();
        if images.is_empty() {
            return Err(classified(
                SourceError::Empty,
                format!(
                    "mgkomik: {} chapter {} tanpa gambar",
                    manga.title, chapter.number
                ),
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
// HTML Parsers (std-only, tanpa regex/scraper)
// ---------------------------------------------------------------------------

fn is_not_found_page(html: &str) -> bool {
    if let Some(t) = extract_between(html, "<title>", "</title>") {
        let lower = t.to_ascii_lowercase();
        if lower.contains("404") || lower.contains("not found") || lower.contains("tidak ditemukan")
        {
            return true;
        }
    }
    false
}

/// Kartu katalog di `/komik/`: `<div class="manga-card">...</div>`.
fn parse_list_cards(html: &str, base: &str) -> Vec<Manga> {
    let body = body_slice(html);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0;
    const MARK: &str = r#"<div class="manga-card""#;

    while let Some(rel) = body[pos..].find(MARK) {
        let start = pos + rel;
        let next = body[start + MARK.len()..]
            .find(MARK)
            .map(|r| start + MARK.len() + r)
            .unwrap_or_else(|| {
                body[start + MARK.len()..]
                    .find(r#"<div class="pagination""#)
                    .map(|r| start + MARK.len() + r)
                    .unwrap_or(body.len())
            });
        let block = &body[start..next];
        if let Some(m) = parse_card_block(block, base) {
            if seen.insert(m.native_id.clone()) {
                out.push(m);
            }
        }
        pos = start + MARK.len();
    }
    out
}

/// Kartu hasil cari di `/search/`: `<a href="/komik/{slug}/" class="manga-card">...</a>`.
/// Fallback ke `parse_list_cards` bila server mengembalikan markup `<div class="manga-card">`.
fn parse_search_cards(html: &str, base: &str) -> Vec<Manga> {
    let body = body_slice(html);
    if let Some(results) = body.split_once(r#"id="results""#) {
        let mut seen = HashSet::new();
        let results = results.1.split("</main>").next().unwrap_or(results.1);
        let cards: Vec<_> = results
            .split(r#"<article class="card""#)
            .skip(1)
            .filter_map(|article| article.split_once("</article>"))
            .filter_map(|(card, _)| parse_browse_card(card, base))
            .filter(|manga| seen.insert(manga.native_id.clone()))
            .collect();
        if !cards.is_empty() {
            return cards;
        }
    }
    let scope = body
        .find(r#"id="mangaGrid""#)
        .map(|i| &body[i..])
        .unwrap_or(body);

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0;

    while let Some(rel) = scope[pos..].find(r#"class="manga-card""#) {
        let hit = pos + rel;
        // Cari awal tag `<a ... class="manga-card"` atau `<div ... class="manga-card"`.
        let tag_start = scope[..hit].rfind('<').unwrap_or(hit);
        let next = scope[hit + 18..]
            .find(r#"class="manga-card""#)
            .map(|r| {
                let nhit = hit + 18 + r;
                scope[..nhit].rfind('<').unwrap_or(nhit)
            })
            .unwrap_or_else(|| {
                scope[hit + 18..]
                    .find(r#"<div class="pagination""#)
                    .map(|r| hit + 18 + r)
                    .unwrap_or(scope.len())
            });
        let block = &scope[tag_start..next];
        if let Some(m) = parse_card_block(block, base) {
            if seen.insert(m.native_id.clone()) {
                out.push(m);
            }
        }
        pos = hit + 18;
    }

    if out.is_empty() {
        return parse_list_cards(html, base);
    }
    out
}

fn parse_browse_card(card: &str, base: &str) -> Option<Manga> {
    let slug = extract_komik_slug(card)?;
    let title = extract_class_text(card, "card-title")?;
    let mut manga = Manga::new(SourceId::from(ID), slug.clone(), &title);
    manga.url = Some(format!("{base}/komik/{}/", encode_path(&slug)));
    manga.cover_url = image_in(card, base);
    manga.manga_type = extract_between(card, r#"<span class="card-flag""#, "</span>")
        .and_then(|flag| normalize_type(&attr_value(flag, "title")?));
    manga.status = extract_class_text(card, "badge");
    manga.rating = extract_class_text(card, "card-rating").and_then(rating_out_of_ten);
    manga.last_chapter = extract_class_text(card, "ch-pill")
        .as_deref()
        .and_then(extract_chapter_number);
    manga.updated_at = read_timestamp(card);
    manga.genres = extract_between(card, r#"<div class="card-genres">"#, "</div>")
        .into_iter()
        .flat_map(|genres| genres.split("<span>").skip(1))
        .filter_map(|genre| genre.split_once("</span>"))
        .map(|(genre, _)| clean_text(genre))
        .filter(|genre| !genre.is_empty() && is_genre(&slugify_genre(genre), genre))
        .collect();
    Some(manga)
}

fn image_in(html: &str, base: &str) -> Option<String> {
    let image = extract_between(html, "<img", ">")?;
    let src = attr_value(image, "src").or_else(|| attr_value(image, "data-src"))?;
    let src = decode_html(&src);
    is_valid_image_url(&src).then(|| join_url(base, &src))
}

fn read_timestamp(html: &str) -> Option<i64> {
    let time = extract_between(html, "<time ", ">")?;
    iso8601_to_millis_offset(&attr_value(time, "datetime")?)
}

fn rating_out_of_ten(raw: String) -> Option<String> {
    let rating = raw.parse::<f64>().ok()?;
    ((0.0..=5.0).contains(&rating) && rating > 0.0)
        .then(|| ((rating * 20.0).round() / 10.0).to_string())
}

fn parse_card_block(block: &str, base: &str) -> Option<Manga> {
    let slug = extract_komik_slug(block)?;
    let title = extract_class_text(block, "manga-title")
        .or_else(|| {
            let img_pos = block.find("manga-cover")?;
            let tag_start = block[..img_pos].rfind('<')?;
            let tag_end = block[img_pos..].find('>')? + img_pos;
            attr_value(&block[tag_start..=tag_end], "alt")
                .map(|s| decode_html(&s).trim().to_string())
        })
        .filter(|s| !s.is_empty())?;

    let mut m = Manga::new(SourceId::from(ID), slug.clone(), &title);
    m.url = Some(format!("{}/komik/{}/", base, encode_path(&slug)));

    // Cover URL: <img src="..." class="manga-cover">
    if let Some(cover_pos) = block.find("manga-cover") {
        if let Some(tag_start) = block[..cover_pos].rfind('<') {
            if let Some(rel_end) = block[tag_start..].find('>') {
                let tag = &block[tag_start..=tag_start + rel_end];
                if let Some(src) = attr_value(tag, "src").or_else(|| attr_value(tag, "data-src")) {
                    let clean = decode_html(&src);
                    if is_valid_image_url(&clean) {
                        m.cover_url = Some(join_url(base, &clean));
                    }
                }
            }
        }
    }

    // Type dari flag-badge title="Manhwa (Korea)"
    if let Some(flag_pos) = block.find("flag-badge") {
        if let Some(rel_end) = block[flag_pos..].find('>') {
            let tag = &block[flag_pos..=flag_pos + rel_end];
            if let Some(t) = attr_value(tag, "title") {
                m.manga_type = normalize_type(&t);
            }
        }
    }

    // Status dari manga-status-badge
    if let Some(st) = extract_class_text(block, "manga-status-badge") {
        if !st.is_empty() {
            m.status = Some(st);
        }
    }

    // Chapter terakhir
    if let Some(ch) = extract_class_text(block, "chapter-capsule") {
        if let Some(num) = extract_chapter_number(&ch) {
            m.last_chapter = Some(num);
        }
    }

    // Timestamp update relatif
    if let Some(dt) = extract_class_text(block, "chapter-date") {
        m.updated_at = parse_relative_date(&dt);
    }

    Some(m)
}

/// Ekstrak daftar genre dari dropdown `#filterItems` pada `/komik/`.
fn parse_genres(html: &str) -> Vec<(String, String)> {
    let body = body_slice(html);
    if let Some(picker) = extract_between(body, r#"id="genrePick""#, "</div>") {
        let mut seen = HashSet::new();
        return picker
            .split("<button ")
            .skip(1)
            .filter_map(|button| {
                let (tag, content) = button.split_once('>')?;
                let slug = attr_value(tag, "data-g")?;
                let label = clean_text(content.split_once("<small")?.0);
                (!slug.is_empty()
                    && !label.is_empty()
                    && is_genre(&slug, &label)
                    && seen.insert(slug.clone()))
                .then_some((slug, label))
            })
            .collect();
    }
    let Some(g_start) = body.find(r#"<div class="dropdown-group-header">Genre</div>"#) else {
        return Vec::new();
    };
    let rest = &body[g_start..];
    // Berhenti di penutup container dropdown atau header grup berikutnya.
    let end = rest
        .find(r#"<div class="filter-right""#)
        .or_else(|| rest.find(r#"<div class="manga-grid""#))
        .unwrap_or(rest.len());
    let chunk = &rest[..end];

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0;

    while let Some(rel) = chunk[pos..].find("<a ") {
        let start = pos + rel;
        let Some(tag_end_rel) = chunk[start..].find('>') else {
            break;
        };
        let tag = &chunk[start..=start + tag_end_rel];
        let content_start = start + tag_end_rel + 1;
        let Some(close_rel) = chunk[content_start..].find("</a>") else {
            break;
        };
        let label = clean_text(&chunk[content_start..content_start + close_rel]);

        if let Some(href) = attr_value(tag, "href") {
            if let Some(slug) = extract_query_param(&href, "filter") {
                let slug = slug.trim().to_ascii_lowercase();
                if !slug.is_empty()
                    && !label.is_empty()
                    && is_genre(&slug, &label)
                    && seen.insert(slug.clone())
                {
                    out.push((slug, label));
                }
            }
        }
        pos = content_start + close_rel + 4;
    }

    out
}

/// Parse detail series di `/komik/{slug}/`.
fn parse_series(html: &str, slug: &str, url: &str, base: &str) -> Option<SeriesDetail> {
    let body = body_slice(html);
    let title = extract_h1_title(body)?;

    let mut manga = Manga::new(SourceId::from(ID), slug.to_string(), &title);
    manga.url = Some(url.to_string());

    if let Some(heading) = extract_between(body, r#"<section class="d-head">"#, "</section>") {
        manga.cover_url = extract_between(heading, r#"<div class="d-cover">"#, "</div>")
            .and_then(|cover| image_in(cover, base));
        if let Some(badges) = extract_between(heading, r#"<div class="d-badges">"#, "</div>") {
            manga.manga_type = extract_between(badges, r#"<span class="pill">"#, "</span>")
                .and_then(normalize_type);
            manga.status = extract_between(badges, r#"<span class="pill st-txt-"#, "</span>")
                .and_then(|badge| badge.split_once('>'))
                .map(|(_, content)| clean_text(content))
                .filter(|label| !label.is_empty());
            manga.rating = extract_by_id_text(badges, "heroRate").and_then(rating_out_of_ten);
        }
        manga.synopsis = extract_class_text(body, "syn-body");
    }

    // Cover besar
    if let Some(cov_pos) = body
        .find("manga-cover-large")
        .or_else(|| body.find("manga-cover-wrapper"))
    {
        let window_start = body[..cov_pos].rfind("<img").unwrap_or(cov_pos);
        if let Some(img_rel) = body[window_start..].find("<img") {
            let tag_start = window_start + img_rel;
            if let Some(tag_end) = body[tag_start..].find('>') {
                let tag = &body[tag_start..=tag_start + tag_end];
                if let Some(src) = attr_value(tag, "src").or_else(|| attr_value(tag, "data-src")) {
                    let clean = decode_html(&src);
                    if is_valid_image_url(&clean) {
                        manga.cover_url = Some(join_url(base, &clean));
                    }
                }
            }
        }
    }

    // Meta: type + status dari `<div class="manga-meta">`
    if let Some(meta_start) = body.find(r#"<div class="manga-meta""#) {
        let meta_end = body[meta_start..]
            .find(r#"<div class="genre-list""#)
            .or_else(|| body[meta_start..].find(r#"<div class="action-buttons"#))
            .map(|r| meta_start + r)
            .unwrap_or((meta_start + 800).min(body.len()));
        let meta_chunk = &body[meta_start..meta_end];
        let mut mpos = 0;
        while let Some(rel) = meta_chunk[mpos..].find(r#"class="meta-item"#) {
            let tag_start = meta_chunk[..mpos + rel].rfind('<').unwrap_or(mpos + rel);
            let Some(gt) = meta_chunk[tag_start..].find('>') else {
                break;
            };
            let tag = &meta_chunk[tag_start..=tag_start + gt];
            let cstart = tag_start + gt + 1;
            let Some(cend) = meta_chunk[cstart..].find("</div>") else {
                break;
            };
            let val = clean_text(&meta_chunk[cstart..cstart + cend]);
            if !val.is_empty() {
                if tag.contains("status-badge") {
                    manga.status = Some(val);
                } else if manga.manga_type.is_none() {
                    manga.manga_type = normalize_type(&val).or(Some(val));
                }
            }
            mpos = cstart + cend + 6;
        }
    }

    // Genres dari `<div class="genre-list">`
    if let Some(gl_start) = body
        .find(r#"<div class="genre-list""#)
        .or_else(|| body.find(r#"<div class="d-genres""#))
    {
        let gl_end = body[gl_start..]
            .find("</div>")
            .map(|r| gl_start + r)
            .unwrap_or((gl_start + 3000).min(body.len()));
        let gl_chunk = &body[gl_start..gl_end];
        let mut gpos = 0;
        let mut seen_g = HashSet::new();
        while let Some(rel) = gl_chunk[gpos..].find("<a ") {
            let s = gpos + rel;
            let Some(gt) = gl_chunk[s..].find('>') else {
                break;
            };
            let cstart = s + gt + 1;
            let Some(cend) = gl_chunk[cstart..].find("</a>") else {
                break;
            };
            let gname = clean_text(&gl_chunk[cstart..cstart + cend]);
            let gslug = slugify_genre(&gname);
            if !gname.is_empty() && is_genre(&gslug, &gname) && seen_g.insert(gslug) {
                manga.genres.push(gname);
            }
            gpos = cstart + cend + 4;
        }
    }

    // Sinopsis dari `<div id="sinopsisContainer">`
    if let Some(syn) = extract_by_id_text(body, "sinopsisContainer") {
        if !syn.is_empty() {
            manga.synopsis = Some(syn);
        }
    }

    // Daftar chapter
    let chapters = parse_chapters(body, slug, base);
    // Deteksi redirect 302 ke homepage (bukan halaman detail seri): homepage
    // tidak punya `id="chapterList"` maupun `id="sinopsisContainer"`.
    if chapters.is_empty()
        && !body.contains(r#"id="chapterList""#)
        && !body.contains(r#"id="chList""#)
        && !body.contains(r#"id="sinopsisContainer""#)
    {
        return None;
    }
    if manga.last_chapter.is_none() {
        manga.last_chapter = chapters.first().map(|c| c.number.clone());
    }
    if manga.updated_at.is_none() {
        manga.updated_at = chapters.first().and_then(|c| c.updated_at);
    }

    Some(SeriesDetail { manga, chapters })
}

fn parse_chapters(body: &str, slug: &str, base: &str) -> Vec<Chapter> {
    let current_list = body.find(r#"id="chList""#);
    let scope = body
        .find(r#"id="chapterList""#)
        .or(current_list)
        .map(|i| &body[i..])
        .unwrap_or(body);
    let end = scope.find("</ul>").unwrap_or(scope.len());
    let list_html = &scope[..end];

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0;
    const ITEM: &str = "<li ";

    while let Some(rel) = list_html[pos..].find(ITEM) {
        let start = pos + rel;
        let Some(li_end_rel) = list_html[start..].find("</li>") else {
            break;
        };
        let li = &list_html[start..start + li_end_rel + 5];
        pos = start + li_end_rel + 5;

        if current_list.is_none() && !li.contains("chapter-list-item") {
            continue;
        }

        let Some(a_rel) = li.find("<a ") else {
            continue;
        };
        let Some(a_gt) = li[a_rel..].find('>') else {
            continue;
        };
        let a_tag = &li[a_rel..=a_rel + a_gt];
        let Some(href) = attr_value(a_tag, "href") else {
            continue;
        };
        let full_url = join_url(base, &decode_html(&href));
        let ch_slug = extract_chapter_slug(&href, slug);
        if ch_slug.is_empty() {
            continue;
        }
        let native_id = format!("{}/{}", slug, ch_slug);
        if !seen.insert(native_id.clone()) {
            continue;
        }

        let ch_text = extract_class_text(li, "chapter-number")
            .or_else(|| extract_class_text(li, "ch-name"))
            .unwrap_or_default();
        let data_num = li
            .find('>')
            .and_then(|gt| {
                let tag = &li[..=gt];
                attr_value(tag, "data-chapter-number").or_else(|| attr_value(tag, "data-n"))
            })
            .filter(|s| !s.trim().is_empty());
        let number = data_num
            .or_else(|| extract_chapter_number(&ch_text))
            .or_else(|| extract_chapter_number(&ch_slug))
            .unwrap_or_else(|| ch_slug.clone());

        let title = if ch_text.is_empty() {
            format!("Chapter {}", number)
        } else {
            ch_text
        };
        let updated_at = read_timestamp(li).or_else(|| {
            extract_class_text(li, "chapter-date")
                .as_deref()
                .and_then(parse_relative_date)
        });

        out.push(Chapter {
            source: SourceId::from(ID),
            native_id,
            number,
            title,
            url: Some(full_url),
            updated_at,
        });
    }

    out
}

/// Ekstrak daftar URL gambar dari `<div class="reading-content ..." id="readingContent">`.
fn parse_reader_images(html: &str) -> Vec<String> {
    let body = body_slice(html);
    let Some(rc_pos) = body
        .find(r#"id="readingContent""#)
        .or_else(|| body.find(r#"id="rdPages""#))
        .or_else(|| body.find(r#"class="reading-content"#))
    else {
        return Vec::new();
    };
    let rest = &body[rc_pos..];
    let end = rest.find("</div>").unwrap_or(rest.len());
    let container = &rest[..end];

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0;

    while let Some(rel) = container[pos..].find("<img") {
        let start = pos + rel;
        let Some(gt) = container[start..].find('>') else {
            break;
        };
        let tag = &container[start..=start + gt];
        pos = start + gt + 1;

        let src = attr_value(tag, "src")
            .or_else(|| attr_value(tag, "data-src"))
            .or_else(|| attr_value(tag, "data-lazy-src"));
        if let Some(raw) = src {
            let clean = decode_html(&raw).trim().to_string();
            if is_valid_image_url(&clean) && seen.insert(clean.clone()) {
                out.push(clean);
            }
        }
    }

    out
}

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

fn body_slice(html: &str) -> &str {
    html.find("<body").map(|i| &html[i..]).unwrap_or(html)
}

fn is_valid_image_url(u: &str) -> bool {
    let t = u.trim();
    if !(t.starts_with("https://") || t.starts_with("http://") || t.starts_with('/')) {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    !lower.starts_with("data:") && !lower.contains("placehold.co") && !lower.contains("flagcdn.com")
}

fn join_url(base: &str, raw: &str) -> String {
    let t = raw.trim();
    if t.starts_with("http://") || t.starts_with("https://") {
        t.to_string()
    } else if t.starts_with("//") {
        format!("https:{t}")
    } else if t.starts_with('/') {
        format!("{base}{t}")
    } else {
        format!("{base}/{t}")
    }
}

fn extract_komik_slug(block: &str) -> Option<String> {
    let mut pos = 0;
    while let Some(rel) = block[pos..].find("href=") {
        let start = pos + rel;
        let quote = block.as_bytes().get(start + 5).copied()?;
        if quote != b'"' && quote != b'\'' {
            pos = start + 5;
            continue;
        }
        let rest = &block[start + 6..];
        let end = rest.find(quote as char)?;
        let href = &rest[..end];
        pos = start + 6 + end + 1;

        if let Some(after) = href.split("/komik/").nth(1) {
            let path = after.split(['?', '#']).next().unwrap_or("");
            let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
            if segs.len() == 1 {
                return Some(segs[0].to_string());
            }
        }
    }
    None
}

fn extract_chapter_slug(href: &str, series_slug: &str) -> String {
    let path = href.split(['?', '#']).next().unwrap_or("");
    if let Some(after) = path.split("/komik/").nth(1) {
        let segs: Vec<&str> = after.split('/').filter(|s| !s.is_empty()).collect();
        if segs.len() >= 2 {
            return segs[1].to_string();
        }
        if segs.len() == 1 && segs[0] != series_slug {
            return segs[0].to_string();
        }
    }
    path.trim_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string()
}

fn extract_chapter_number(s: &str) -> Option<String> {
    // Cari angka (termasuk desimal 12.5 atau hyphen 12-5 -> 12.5).
    let lower = s.to_ascii_lowercase();
    let tail = lower
        .split("chapter")
        .nth(1)
        .or_else(|| lower.split("ch.").nth(1))
        .unwrap_or(&lower);
    let mut num = String::new();
    let mut started = false;
    let bytes = tail.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i] as char;
        if c.is_ascii_digit() {
            num.push(c);
            started = true;
        } else if started && (c == '.' || c == '-') {
            if bytes.get(i + 1).is_some_and(|b| b.is_ascii_digit()) {
                num.push('.');
            } else {
                break;
            }
        } else if started {
            break;
        }
        i += 1;
    }
    if num.is_empty() {
        None
    } else {
        // Normalisasi leading zero seperti "08.2" -> "8.2" atau "01" -> "1"
        if let Some((int_part, frac)) = num.split_once('.') {
            let trimmed = int_part.trim_start_matches('0');
            let head = if trimmed.is_empty() { "0" } else { trimmed };
            Some(format!("{head}.{frac}"))
        } else {
            let trimmed = num.trim_start_matches('0');
            Some(if trimmed.is_empty() {
                "0".to_string()
            } else {
                trimmed.to_string()
            })
        }
    }
}

fn normalize_type(raw: &str) -> Option<String> {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("manhwa") {
        Some("Manhwa".to_string())
    } else if lower.contains("manhua") {
        Some("Manhua".to_string())
    } else if lower.contains("manga") {
        Some("Manga".to_string())
    } else {
        None
    }
}

fn extract_h1_title(body: &str) -> Option<String> {
    let pos = body
        .find(r#"<h1 class="manga-title""#)
        .or_else(|| body.find("<h1"))?;
    let gt = body[pos..].find('>')?;
    let start = pos + gt + 1;
    let end = body[start..].find("</h1>")?;
    let t = clean_text(&body[start..start + end]);
    (!t.is_empty()).then_some(t)
}

fn extract_class_text(html: &str, class_needle: &str) -> Option<String> {
    let mut pos = 0;
    while let Some(rel) = html[pos..].find(class_needle) {
        let hit = pos + rel;
        let tag_start = html[..hit].rfind('<')?;
        let gt = html[tag_start..].find('>')?;
        let tag = &html[tag_start..=tag_start + gt];
        pos = tag_start + gt + 1;
        // Wajib cocok sebagai token CSS di dalam atribut `class="..."` —
        // jangan cocokkan atribut lain seperti `data-chapter-number="28"`.
        let has_class = attr_value(tag, "class")
            .is_some_and(|c| c.split_whitespace().any(|tok| tok == class_needle));
        if !has_class {
            continue;
        }
        // Nama tag (mis. "a", "div", "span")
        let tag_name = tag[1..]
            .split(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
            .next()
            .unwrap_or("");
        if tag_name.is_empty() {
            continue;
        }
        let close = format!("</{tag_name}>");
        let end = html[pos..].find(&close)?;
        let txt = clean_text(&html[pos..pos + end]);
        if !txt.is_empty() {
            return Some(txt);
        }
    }
    None
}

fn extract_by_id_text(html: &str, id: &str) -> Option<String> {
    let needle = format!(r#"id="{id}""#);
    let hit = html.find(&needle)?;
    let tag_start = html[..hit].rfind('<')?;
    let gt = html[tag_start..].find('>')?;
    let tag = &html[tag_start..=tag_start + gt];
    let tag_name = tag[1..]
        .split(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
        .next()
        .unwrap_or("");
    if tag_name.is_empty() {
        return None;
    }
    let content_start = tag_start + gt + 1;
    let close = format!("</{tag_name}>");
    let end = html[content_start..].find(&close)?;
    let txt = clean_text(&html[content_start..content_start + end]);
    (!txt.is_empty()).then_some(txt)
}

fn extract_between<'a>(s: &'a str, start: &str, end: &str) -> Option<&'a str> {
    let i = s.find(start)? + start.len();
    let j = s[i..].find(end)?;
    Some(&s[i..i + j])
}

fn attr_value(tag: &str, attr: &str) -> Option<String> {
    for q in ['"', '\''] {
        let needle = format!("{attr}={q}");
        if let Some(i) = tag.find(&needle) {
            let rest = &tag[i + needle.len()..];
            if let Some(end) = rest.find(q) {
                return Some(rest[..end].to_string());
            }
        }
    }
    None
}

fn extract_query_param(href: &str, key: &str) -> Option<String> {
    let query = href.split_once('?')?.1.split('#').next().unwrap_or("");
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(v.to_string());
            }
        }
    }
    None
}

fn clean_text(raw: &str) -> String {
    let mut stripped = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                stripped.push(' ');
            }
            _ if !in_tag => stripped.push(ch),
            _ => {}
        }
    }
    let decoded = decode_html(&stripped);
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn decode_html(s: &str) -> String {
    let mut out = s
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#039;", "'")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
        .replace("&#8217;", "\u{2019}")
        .replace("&#8216;", "\u{2018}")
        .replace("&#8220;", "\u{201C}")
        .replace("&#8221;", "\u{201D}")
        .replace("&#8211;", "\u{2013}")
        .replace("&#8212;", "\u{2014}")
        .replace("&rsquo;", "\u{2019}")
        .replace("&lsquo;", "\u{2018}")
        .replace("&ldquo;", "\u{201C}")
        .replace("&rdquo;", "\u{201D}");
    // Numeric decimal entities &#NNN;
    while let Some(start) = out.find("&#") {
        let rest = &out[start + 2..];
        let Some(semi) = rest.find(';') else {
            break;
        };
        if semi == 0 || semi > 7 {
            break;
        }
        let code_str = &rest[..semi];
        let parsed = if let Some(hex) = code_str.strip_prefix(['x', 'X']) {
            u32::from_str_radix(hex, 16).ok()
        } else {
            code_str.parse::<u32>().ok()
        };
        let Some(ch) = parsed.and_then(char::from_u32) else {
            break;
        };
        out.replace_range(start..start + 2 + semi + 1, &ch.to_string());
    }
    out
}

fn slugify_genre(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_dash = false;
    for ch in s.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_end_matches('-').to_string()
}

fn query_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            b' ' => out.push('+'),
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", b));
            }
        }
    }
    out
}

fn encode_path(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(*b as char);
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", b));
            }
        }
    }
    out
}

/// Parse tanggal relatif seperti "8 minutes ago", "6 hours ago", "6 days ago",
/// "2 weeks ago", "0 months ago", "11 months ago", "1 year ago" ke epoch millis.
fn parse_relative_date(s: &str) -> Option<i64> {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    parse_relative_date_from(s, now_ms)
}

fn parse_relative_date_from(s: &str, now_ms: i64) -> Option<i64> {
    let lower = s.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.contains("just now") || lower.contains("baru saja") || lower == "now" {
        return Some(now_ms);
    }
    if lower.contains("yesterday") || lower.contains("kemarin") {
        return Some(now_ms - 86_400_000);
    }
    let mut parts = lower.split_whitespace();
    let n_str = parts.next()?;
    let n: i64 = if n_str == "a" || n_str == "an" || n_str == "sejam" {
        1
    } else {
        n_str.parse().ok()?
    };
    let unit = parts.next()?;
    let unit_ms: i64 = if unit.starts_with("sec") || unit.starts_with("detik") {
        1_000
    } else if unit.starts_with("min") || unit.starts_with("menit") {
        60_000
    } else if unit.starts_with("hour") || unit.starts_with("hr") || unit.starts_with("jam") {
        3_600_000
    } else if unit.starts_with("day") || unit.starts_with("hari") {
        86_400_000
    } else if unit.starts_with("week") || unit.starts_with("minggu") {
        7 * 86_400_000
    } else if unit.starts_with("month") || unit.starts_with("bulan") {
        // "0 months ago" di web1.mgkomik.cc muncul untuk chapter ~3 minggu
        // (kurang dari 1 bulan penuh); perlakukan 0 sebagai 25 hari agar tidak
        // dikira baru rilis detik ini.
        if n == 0 {
            return Some(now_ms - 25 * 86_400_000);
        }
        30 * 86_400_000
    } else if unit.starts_with("year") || unit.starts_with("tahun") {
        365 * 86_400_000
    } else {
        return None;
    };
    Some(now_ms - n * unit_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_list_cards_ekstrak_field_lengkap() {
        let html = r#"<html><body>
        <div class="manga-card">
            <div class="card-cover">
                <a href="/komik/im-going-to-destroy-this-country/">
                    <img src="https://id.mgkomik.cc/wp-content/uploads/thumbs/0cc80e23d0/image.webp"
                        alt="I’m Going To Destroy This Country" class="manga-cover" loading="lazy">
                </a>
                <div class="flag-badge" title="Manhwa (Korea)">
                    <img src="https://flagcdn.com/w40/kr.png" alt="Korea">
                </div>
                <span class="manga-status-badge ongoing">Ongoing</span>
            </div>
            <div class="card-info">
                <a href="/komik/im-going-to-destroy-this-country/" class="manga-title">I&#039;m Going To Destroy This Country</a>
                <div class="chapter-row">
                    <a href="/komik/im-going-to-destroy-this-country/chapter-102/" class="chapter-capsule">Chapter 102</a>
                    <span class="chapter-date">8 minutes ago</span>
                </div>
            </div>
        </div>
        </body></html>"#;

        let items = parse_list_cards(html, "https://web1.mgkomik.cc");
        assert_eq!(items.len(), 1);
        let m = &items[0];
        assert_eq!(m.source.as_str(), "mgkomik");
        assert_eq!(m.native_id, "im-going-to-destroy-this-country");
        assert_eq!(m.title, "I'm Going To Destroy This Country");
        assert_eq!(
            m.cover_url.as_deref(),
            Some("https://id.mgkomik.cc/wp-content/uploads/thumbs/0cc80e23d0/image.webp")
        );
        assert_eq!(m.manga_type.as_deref(), Some("Manhwa"));
        assert_eq!(m.status.as_deref(), Some("Ongoing"));
        assert_eq!(m.last_chapter.as_deref(), Some("102"));
        assert!(m.updated_at.is_some());
    }

    #[test]
    fn parse_search_cards_anchor_card() {
        let html = r#"<html><body>
        <div class="manga-grid" id="mangaGrid">
            <a href="/komik/solo-swordmaster/" class="manga-card">
                <div class="card-cover">
                    <img src="https://id.mgkomik.cc/wp-content/uploads/2026/09/Silver-Eyed-Solo-Swordsman.webp"
                        alt="Solo Swordmaster" class="manga-cover" loading="lazy">
                    <div class="flag-badge" title="Manhwa (Korea)">
                        <img src="https://flagcdn.com/w40/kr.png" alt="Korea">
                    </div>
                    <span class="manga-status-badge ongoing">Ongoing</span>
                </div>
                <div class="card-info">
                    <div class="manga-title">Solo Swordmaster</div>
                    <div class="chapter-row">
                        <span class="chapter-capsule">Chapter 45.5</span>
                        <span class="chapter-date">2 hours ago</span>
                    </div>
                </div>
            </a>
        </div>
        </body></html>"#;

        let items = parse_search_cards(html, "https://web1.mgkomik.cc");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].native_id, "solo-swordmaster");
        assert_eq!(items[0].title, "Solo Swordmaster");
        assert_eq!(items[0].last_chapter.as_deref(), Some("45.5"));
        assert_eq!(items[0].manga_type.as_deref(), Some("Manhwa"));
    }

    #[test]
    fn parse_genres_filter_non_genre() {
        let html = r#"<html><body>
        <div class="dropdown-group-header">Genre</div>
        <a href="?filter=action&order_by=latest&page=1" class="dropdown-item">Action</a>
        <a href="?filter=manhwa&order_by=latest&page=1" class="dropdown-item">Manhwa</a>
        <a href="?filter=slice-of-life&order_by=latest&page=1" class="dropdown-item">Slice of Life</a>
        <div class="filter-right"></div>
        </body></html>"#;

        let g = parse_genres(html);
        assert_eq!(
            g,
            vec![
                ("action".to_string(), "Action".to_string()),
                ("slice-of-life".to_string(), "Slice of Life".to_string()),
            ]
        );
    }

    #[test]
    fn parse_browse_catalog() {
        let html = r#"<main>
        <div class="genre-pick" id="genrePick">
          <button type="button" data-g="action" data-name="action">Action<small>3475</small></button>
          <button type="button" data-g="action" data-name="action">Action<small>9</small></button>
          <button type="button" data-g="manhwa" data-name="manhwa">Manhwa<small>1</small></button>
          <button type="button" data-g="slice-of-life" data-name="slice of life">Slice of Life<small>1</small></button>
        </div>
        <div id="results">
          <article class="card" data-slug="sample">
            <a class="card-cover" href="/komik/sample/">
              <img src="/wp-content/uploads/sample.webp" alt="Sample">
              <span class="card-flag" title="Manhwa (Korea)"><img src="https://flagcdn.com/w40/kr.png"></span>
              <span class="badge st-ongoing">Ongoing</span>
              <span class="card-rating">4.6</span>
            </a>
            <h3 class="card-title"><a href="/komik/sample/">Sample &amp; Friends</a></h3>
            <div class="card-genres"><span>Action</span><span>Slice of Life</span></div>
            <a class="ch-row" href="/komik/sample/chapter-47/">
              <span class="ch-pill">Chapter 47</span>
              <time datetime="2026-12-18T23:09:31+07:00">6 mnt</time>
            </a>
          </article>
        </div></main>"#;
        assert_eq!(
            parse_genres(html),
            vec![
                ("action".into(), "Action".into()),
                ("slice-of-life".into(), "Slice of Life".into()),
            ]
        );
        let cards = parse_search_cards(html, DEFAULT_BASE);
        assert_eq!(cards.len(), 1);
        let manga = &cards[0];
        assert_eq!(manga.native_id, "sample");
        assert_eq!(manga.title, "Sample & Friends");
        assert_eq!(
            manga.cover_url.as_deref(),
            Some("https://one.mgkomik.to/wp-content/uploads/sample.webp")
        );
        assert_eq!(manga.manga_type.as_deref(), Some("Manhwa"));
        assert_eq!(manga.status.as_deref(), Some("Ongoing"));
        assert_eq!(manga.rating.as_deref(), Some("9.2"));
        assert_eq!(manga.genres, ["Action", "Slice of Life"]);
        assert_eq!(manga.last_chapter.as_deref(), Some("47"));
        assert_eq!(
            manga.updated_at,
            iso8601_to_millis_offset("2026-12-18T16:09:31Z")
        );

        let source = MgkomikSource {
            client: reqwest::Client::new(),
            base: DEFAULT_BASE.into(),
        };
        assert_eq!(
            source.catalog_path("views", Some("Slice of Life"), 2),
            "/search/?order=views&page=2&genres[]=slice-of-life"
        );
    }

    #[test]
    fn parse_current_series_and_reader() {
        let series = r#"<section class="d-head">
          <div class="d-cover"><img src="/wp-content/uploads/sample.webp"></div>
          <div class="d-badges">
            <span class="pill">Manhua</span>
            <span class="pill st-txt-ongoing"><i></i>Ongoing</span>
            <span class="pill pill-rate"><span id="heroRate">4.6</span></span>
          </div>
          <h1 class="d-title">Sample</h1>
          <div class="d-genres"><a href="/genre/action/">Action</a><a href="/search/?types[]=manhua">Manhua</a></div>
        </section>
        <ul class="ch-list" id="chList">
          <li data-n="47.5" data-slug="chapter-47-5">
            <a href="/komik/sample/chapter-47-5/"><span class="ch-name">Chapter 47.5</span>
              <time datetime="2026-12-18T23:09:31+07:00">6 mnt</time></a>
          </li>
        </ul>
        <div class="syn-body"><p>Contoh sinopsis.</p></div>"#;
        let detail = parse_series(
            series,
            "sample",
            "https://one.mgkomik.to/komik/sample/",
            DEFAULT_BASE,
        )
        .expect("current series markup");
        assert_eq!(detail.manga.manga_type.as_deref(), Some("Manhua"));
        assert_eq!(detail.manga.status.as_deref(), Some("Ongoing"));
        assert_eq!(detail.manga.rating.as_deref(), Some("9.2"));
        assert_eq!(detail.manga.synopsis.as_deref(), Some("Contoh sinopsis."));
        assert_eq!(detail.manga.genres, ["Action"]);
        assert_eq!(detail.chapters[0].native_id, "sample/chapter-47-5");
        assert_eq!(detail.chapters[0].number, "47.5");
        assert_eq!(
            detail.chapters[0].updated_at,
            iso8601_to_millis_offset("2026-12-18T16:09:31Z")
        );
        let reader = r#"<div class="rd-pages" id="rdPages">
           <figure class="rd-page"><img src="https://static2.downloader-app.eu.org/manga/1.webp"></figure>
           <figure class="rd-page"><img src="https://static2.downloader-app.eu.org/manga/2.webp"></figure>
        </div><img src="/ads/banner.gif">"#;
        assert_eq!(
            parse_reader_images(reader),
            [
                "https://static2.downloader-app.eu.org/manga/1.webp",
                "https://static2.downloader-app.eu.org/manga/2.webp",
            ]
        );
    }

    #[test]
    fn parse_series_ekstrak_metadata_dan_chapter() {
        let html = r#"<html><body>
        <div class="manga-cover-wrapper">
            <img src="https://id.mgkomik.cc/wp-content/uploads/2025/12/Tower.webp"
                alt="Tower" class="manga-cover-large">
        </div>
        <h1 class="manga-title">A Wimp&#8217;s Strategy Guide</h1>
        <div class="manga-meta">
            <div class="meta-item">Manhwa</div>
            <div class="meta-item status-badge status-Ongoing">Ongoing</div>
        </div>
        <div class="genre-list">
            <a href="/komik/?filter=action" class="genre-tag">Action</a>
            <a href="/komik/?filter=manhwa" class="genre-tag">Manhwa</a>
            <a href="/komik/?filter=fantasy" class="genre-tag">Fantasy</a>
        </div>
        <div id="sinopsisContainer"><p>Menara hitam misterius muncul.</p></div>
        <ul class="chapter-list" id="chapterList">
            <li class="chapter-list-item" data-chapter-number="57" data-chapter-title="chapter 57">
                <a href="/komik/a-wimp/chapter-57/" class="chapter-link">
                    <span class="chapter-number">Chapter 57</span>
                    <span class="chapter-date">6 hours ago</span>
                </a>
            </li>
            <li class="chapter-list-item" data-chapter-number="56" data-chapter-title="chapter 56">
                <a href="/komik/a-wimp/chapter-56/" class="chapter-link">
                    <span class="chapter-number">Chapter 56</span>
                    <span class="chapter-date">6 days ago</span>
                </a>
            </li>
        </ul>
        <p id="altModalText">Tower Guide / Strategy Guide</p>
        </body></html>"#;

        let d = parse_series(
            html,
            "a-wimp",
            "https://web1.mgkomik.cc/komik/a-wimp/",
            "https://web1.mgkomik.cc",
        )
        .expect("series valid");
        assert_eq!(d.manga.title, "A Wimp\u{2019}s Strategy Guide");
        assert_eq!(d.manga.manga_type.as_deref(), Some("Manhwa"));
        assert_eq!(d.manga.status.as_deref(), Some("Ongoing"));
        assert_eq!(d.manga.genres, vec!["Action", "Fantasy"]);
        assert_eq!(
            d.manga.synopsis.as_deref(),
            Some("Menara hitam misterius muncul.")
        );
        assert_eq!(d.chapters.len(), 2);
        assert_eq!(d.chapters[0].native_id, "a-wimp/chapter-57");
        assert_eq!(d.chapters[0].number, "57");
        assert_eq!(
            d.chapters[0].url.as_deref(),
            Some("https://web1.mgkomik.cc/komik/a-wimp/chapter-57/")
        );
        assert!(d.chapters[0].updated_at.is_some());
    }

    #[test]
    fn parse_reader_images_ambil_semua_halaman_dan_buang_placeholder() {
        let html = r#"<html><body>
        <img src="https://flagcdn.com/w40/kr.png">
        <div class="reading-content longstrip" id="readingContent">
            <img src="https://static2.mgis.my.id/data/m/ch/01.webp" data-page="1">
            <img src="https://static2.mgis.my.id/data/m/ch/02.webp" data-page="2">
            <img src="data:image/svg+xml,foo">
        </div>
        </body></html>"#;

        let imgs = parse_reader_images(html);
        assert_eq!(
            imgs,
            vec![
                "https://static2.mgis.my.id/data/m/ch/01.webp",
                "https://static2.mgis.my.id/data/m/ch/02.webp",
            ]
        );
    }

    #[test]
    fn relative_date_nol_bulan_tidak_dianggap_sekarang() {
        let now = 1_700_000_000_000_i64;
        assert_eq!(
            parse_relative_date_from("6 hours ago", now),
            Some(now - 6 * 3_600_000)
        );
        assert_eq!(
            parse_relative_date_from("0 months ago", now),
            Some(now - 25 * 86_400_000)
        );
        assert_eq!(
            parse_relative_date_from("2 weeks ago", now),
            Some(now - 14 * 86_400_000)
        );
    }
}
