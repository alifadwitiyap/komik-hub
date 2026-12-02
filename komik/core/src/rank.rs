//! Logika ranking/dedup/ceiling/tetangga MURNI (tanpa state Aggregator).
//!
//! Dipisah dari `aggregator.rs` supaya pemilihan pemenang dedup (recency /
//! ceiling lintas sumber), relevansi kueri, dan navigasi tetangga prev/next
//! bisa diuji tanpa Aggregator/cache/jaringan. Trait `Rankable` adalah satu-
//! satunya kontrak ke model: judul, recency, identitas sumber, dan merge
//! field kosong sudah cukup.

use crate::adapters::common::{sanitize_author, sanitize_rating};
use crate::model::*;
use crate::union::cmp_chapter_number;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Referensi chapter tetangga untuk navigasi reader. Membawa sumber + handle
/// manga di sumber itu, supaya client bisa lanjut baca lintas sumber tanpa
/// perlu tahu sumber asal: kirim balik `handle` + `number` ke
/// [`crate::aggregator::Aggregator::read_chapter_any`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChapterRef {
    /// Nomor tampilan mentah (mis. "179.6" / "extra") — kirim balik apa adanya.
    pub number: String,
    /// Sumber yang melayani chapter ini (bukan sumber primary).
    pub source: SourceId,
    /// Handle manga di sumber itu: "{source}:{native_id}".
    pub handle: String,
}

/// Trait kecil supaya `merged<T>` bisa dedup + rank tanpa menyalin logika per
/// tipe: judul, recency, dan identitas sumber sudah cukup.
pub trait Rankable: Sized {
    fn rank_title_key(&self) -> &str;
    /// Kunci grup untuk dedup ceiling. Default = title_key eksak; Manga
    /// override ke kunci kanonik supaya judul seri yang sama tapi beda tata
    /// kata lintas sumber bisa bergabung.
    fn rank_canonical_key(&self) -> String {
        self.rank_title_key().to_string()
    }
    fn rank_updated_at(&self) -> Option<i64>;
    fn rank_source(&self) -> &SourceId;
    /// Nomor chapter terbaru (string mentah; None kalau tidak tersedia).
    fn rank_last_chapter(&self) -> Option<&str>;
    /// Lengkapi field yang kosong dari duplikat (cover, author, ...).
    fn merge_from(&mut self, other: &Self);
}

impl Rankable for Manga {
    fn rank_title_key(&self) -> &str {
        &self.title_key
    }
    fn rank_updated_at(&self) -> Option<i64> {
        self.updated_at
    }
    fn rank_source(&self) -> &SourceId {
        &self.source
    }
    fn rank_canonical_key(&self) -> String {
        title_canonical_key(&self.title)
    }
    fn rank_last_chapter(&self) -> Option<&str> {
        self.last_chapter.as_deref()
    }
    fn merge_from(&mut self, other: &Self) {
        // Author/rating: field dari sumber prioritas bisa berisi placeholder
        // atau data salah (Komiku copy-paste "Solo Leveling" ke seri lain).
        // Sanitizer mengubahnya jadi None supaya metadata sehat dari sumber
        // sekunder (mis. Shinigami) menang walau komiku prioritasnya #1.
        if sanitize_author(self.author.clone(), &self.title).is_none() {
            if let Some(a) = sanitize_author(other.author.clone(), &other.title) {
                self.author = Some(a);
            }
        }
        if sanitize_rating(self.rating.clone()).is_none() {
            if let Some(r) = sanitize_rating(other.rating.clone()) {
                self.rating = Some(r);
            }
        }

        macro_rules! fill {
            ($f:ident) => {
                if self.$f.is_none() {
                    self.$f = other.$f.clone();
                }
            };
        }
        fill!(cover_url);
        fill!(status);
        fill!(manga_type);
        fill!(last_chapter);
        fill!(url);
        if self.genres.is_empty() && !other.genres.is_empty() {
            self.genres = other.genres.clone();
        }
        if self.updated_at.is_none() {
            self.updated_at = other.updated_at;
        }
    }
}

/// Dedup by CANONICAL key (sama seperti `dedup_rank_ceiling` yang dipakai
/// `latest`): pemenang = recency terbaru, tiebreak prioritas sumber, output
/// di-rank recency desc (None paling bawah). Samakan dengan ceiling supaya
/// `popular`, `search`, dan `list` juga me-merge duplikat lintas sumber
/// (apostrof, alias `mount hua`, `selected`/`eleceed`, dsb).
pub fn dedup_rank<T: Rankable + Clone>(items: Vec<T>) -> Vec<T> {
    let mut order: Vec<String> = Vec::new();
    let mut by_key: HashMap<String, T> = HashMap::new();

    for item in items {
        let key = item.rank_canonical_key();
        match by_key.get_mut(&key) {
            None => {
                order.push(key.clone());
                by_key.insert(key, item);
            }
            Some(existing) => {
                if rank_cmp(&item, existing) == std::cmp::Ordering::Less {
                    let mut item = item;
                    item.merge_from(existing);
                    *existing = item;
                } else {
                    existing.merge_from(&item);
                }
            }
        }
    }

    let mut out: Vec<T> = order.into_iter().filter_map(|k| by_key.remove(&k)).collect();
    out.sort_by(|a, b| rank_cmp(a, b));
    out
}

/// Dedup by title_key dengan aturan CEILING lintas sumber (feed "Update terbaru"):
/// dalam satu group judul, pemenang = entri dengan `last_chapter` numerik
/// TERTINGGI (tiebreak `SOURCE_PRIORITY`); entri di bawah ceiling TIDAK ikut
/// tampil. Kalau tidak ada entri yang numerik di group itu, fallback ke
/// recency/prioritas (perilaku `dedup_rank` lama). Output tetap di-rank recency
/// desc.
pub fn dedup_rank_ceiling<T: Rankable + Clone>(items: Vec<T>) -> Vec<T> {
    let mut order: Vec<String> = Vec::new();
    let mut by_key: HashMap<String, Vec<T>> = HashMap::new();
    for item in items {
        let key = item.rank_canonical_key();
        if !by_key.contains_key(&key) {
            order.push(key.clone());
        }
        by_key.entry(key).or_default().push(item);
    }

    let mut out = Vec::with_capacity(order.len());
    for key in order {
        let group = by_key.remove(&key).unwrap();
        out.push(pick_ceiling_winner(group));
    }
    out.sort_by(|a, b| rank_cmp(a, b));
    out
}

/// Pilih pemenang satu group judul untuk dedup ceiling.
fn pick_ceiling_winner<T: Rankable + Clone>(group: Vec<T>) -> T {
    // Indeks yang punya last_chapter numerik.
    let numeric: Vec<usize> = group
        .iter()
        .enumerate()
        .filter(|(_, x)| x.rank_last_chapter().map(is_numeric_chapter).unwrap_or(false))
        .map(|(i, _)| i)
        .collect();

    let winner_idx = if numeric.is_empty() {
        // Fallback: recency/prioritas (perilaku `dedup_rank` lama).
        group
            .iter()
            .enumerate()
            .reduce(|acc, cur| {
                if rank_cmp(acc.1, cur.1) == std::cmp::Ordering::Less {
                    acc
                } else {
                    cur
                }
            })
            .map(|(i, _)| i)
            .unwrap_or(0)
    } else {
        numeric
            .into_iter()
            .reduce(|best, cur| {
                let lb = group[best].rank_last_chapter().unwrap();
                let lc = group[cur].rank_last_chapter().unwrap();
                match cmp_chapter_number(lb, lc) {
                    std::cmp::Ordering::Greater => best,
                    std::cmp::Ordering::Less => cur,
                    std::cmp::Ordering::Equal => {
                        // Tie: prioritas sumber lebih tinggi (indeks kecil) menang.
                        let pb = source_priority(group[best].rank_source());
                        let pc = source_priority(group[cur].rank_source());
                        if pb <= pc { best } else { cur }
                    }
                }
            })
            .unwrap()
    };

    let mut winner = group[winner_idx].clone();
    for (i, other) in group.iter().enumerate() {
        if i != winner_idx {
            winner.merge_from(other);
        }
    }
    winner
}

/// Memoize keputusan validasi tie per (kunci kanonik series, nomor ceiling).
/// Nilai = handle pemenang. Grup tie yang berulang (mis. di lintas halaman)
/// tidak perlu re-fetch series resolve.
pub(crate) fn tie_validation_cache() -> &'static std::sync::Mutex<HashMap<(String, String), String>> {
    use std::sync::OnceLock;
    static CACHE: OnceLock<std::sync::Mutex<HashMap<(String, String), String>>> = OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

pub(crate) fn rank_cmp<T: Rankable>(a: &T, b: &T) -> std::cmp::Ordering {
    match (a.rank_updated_at(), b.rank_updated_at()) {
        (Some(x), Some(y)) if x != y => return y.cmp(&x),
        (Some(_), None) => return std::cmp::Ordering::Less,
        (None, Some(_)) => return std::cmp::Ordering::Greater,
        _ => {}
    }
    source_priority(a.rank_source()).cmp(&source_priority(b.rank_source()))
}

pub(crate) fn source_priority(s: &SourceId) -> usize {
    SOURCE_PRIORITY
        .iter()
        .position(|p| *p == s.as_str())
        .unwrap_or(usize::MAX)
}

/// Tier relevansi sebuah judul terhadap kueri (lebih kecil = lebih relevan).
/// Dipakai [`rank_by_query`] sebagai kunci utama yang lebih penting dari
/// recency. Prefix & semua-token cocok STABIL (satu representan angka), jadi
/// dipakai `Ord`; tiebreak dalam tier partial ada di `match_count`.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum MatchTier {
    /// Judul_key identik persis dengan kueri.
    Exact,
    /// title_key diawali kueri.
    Prefix,
    /// Semua token kueri muncul di judul.
    AllTokens,
    /// Hanya sebagian token yang cocok (tier berbeda hanya untuk pengelompokan;
    /// urutan dalam grup ini = jumlah token cocok desc).
    Partial,
    /// Tidak ada token kueri yang cocok (paling bawah).
    NoMatch,
}

/// Tier + jumlah token kueri yang cocok di `title_key` (sudah lowercase dari
/// model). Item tanpa satu pun token tetap keluar (NoMatch) supaya set hasil
/// tidak menyusut. `query_key` = token kueri yang sudah di-join spasi.
fn match_tier(title_key: &str, tokens: &[String], query_key: &str) -> (MatchTier, usize) {
    if title_key.is_empty() {
        return (MatchTier::NoMatch, 0);
    }
    if title_key == query_key {
        return (MatchTier::Exact, tokens.len());
    }
    if title_key.starts_with(query_key) {
        return (MatchTier::Prefix, tokens.len());
    }
    let matched = tokens
        .iter()
        .filter(|t| title_key.contains(t.as_str()))
        .count();
    if matched == tokens.len() {
        (MatchTier::AllTokens, matched)
    } else if matched > 0 {
        (MatchTier::Partial, matched)
    } else {
        (MatchTier::NoMatch, 0)
    }
}

/// Rank ulang hasil merge menurut relevansi KUERI (bukan recency).
///
/// Urutan (frozen; semua pembanding di atas `title_key` lowercase):
/// 1. `title_key == query` (setelah normalisasi token), 2. prefix,
///    3. semua token kueri ada di judul, 4. sebagian token — jumlah token cocok
///    desc, 5. recency desc (`None` di bawah), 6. `SOURCE_PRIORITY`.
///
/// Setiap angka kunci berada di tuple terpisah, jadi `AllTokens` memang selalu
/// mengalahkan `Partial` berapa pun jumlah kecocokannya.
///
/// Input diasumsikan SUDAH dedup ([`dedup_rank`]); tidak ada item yang dibuang
/// atau digandakan di sini — hanya diurut ulang (jumlah tetap). Kueri kosong
/// (atau hanya spasi) = no-op, urutan input dikembalikan apa adanya.
///
/// TIDAK mengurangi/merusak `dedup_rank`: dipakai hanya oleh
/// [`crate::aggregator::Aggregator::search`]; `popular`/`latest`/`list` tetap pakai
/// `dedup_rank` (recency).
pub fn rank_by_query<T: Rankable>(items: Vec<T>, query: &str) -> Vec<T> {
    let mut out = retain_relevant(items, query);
    let tokens = query_tokens(query);
    if tokens.is_empty() {
        return out;
    }
    let query_key = tokens.join(" ");
    out.sort_by(|a, b| {
        let (ta, ma) = match_tier(&a.rank_title_key().to_lowercase(), &tokens, &query_key);
        let (tb, mb) = match_tier(&b.rank_title_key().to_lowercase(), &tokens, &query_key);
        // 1-4: tier lebih dulu; dalam tier Partial, jumlah token cocok desc.
        ta.cmp(&tb)
            .then_with(|| mb.cmp(&ma))
            // 5-6: recency desc (None di bawah), tiebreak SOURCE_PRIORITY —
            // komparator sama persis dengan `dedup_rank` supaya urutannya
            // total (tidak bergantung urutan input).
            .then_with(|| rank_cmp(a, b))
    });
    out
}

/// Ceiling untuk kartu: set `last_chapter` tiap item = max numerik lintas
/// sumber yang sekunci kanonik. Tidak mengubah jumlah/urutan item; hanya
/// menaikkan "chapter terbaru" yang ditampilkan ke sumber dengan episode terbesar.
pub(crate) fn apply_ceiling_last_chapter(items: &mut [Manga]) {
    use std::cmp::Ordering;
    let mut best: HashMap<String, Option<String>> = HashMap::new();
    for m in items.iter() {
        let k = m.rank_canonical_key();
        if let Some(lc) = m.rank_last_chapter() {
            let e = best.entry(k).or_default();
            let better = match e.as_deref() {
                None => true,
                Some(cur) => cmp_chapter_number(lc, cur) == Ordering::Greater,
            };
            if better {
                *e = Some(lc.to_string());
            }
        }
    }
    for m in items.iter_mut() {
        if let Some(v) = best.get(&m.rank_canonical_key()) {
            m.last_chapter = v.clone();
        }
    }
}

/// Token kueri: lowercase, tanpa duplikat, urutan dipertahankan.
/// Diekstrak dari [`rank_by_query`] supaya filter dan sort memakai token identik.
fn query_tokens(query: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    query
        .to_lowercase()
        .split_whitespace()
        .filter(|t| seen.insert(t.to_string()))
        .map(|t| t.to_string())
        .collect()
}

/// Buang item yang judulnya TIDAK berbagi satu token pun dengan kueri
/// ([`MatchTier::NoMatch`]).
///
/// Kenapa: sumber seperti shinigami mencocokkan author/studio/sinopsis, bukan
/// hanya judul, lalu mengembalikan item yang judulnya sama sekali asing.
/// `rank_by_query` hanya MENGURUTKAN mereka ke bawah — tidak membuang — sehingga
/// kueri "nano machine" menampilkan "Absolute Sword Sense" dan "Legend Of
/// Heavenly Chaos Demon" di bawah hasil yang benar.
///
/// Degradasi anggun: kalau SEMUA item NoMatch (mis. kueri nama author/studio yang
/// di upstream cocok lewat field lain), hasil filter = 0. Membalas "tidak ada
/// hasil" untuk kueri yang jelas punya hasil adalah kebohongan baru, jadi
/// kembalikan input apa adanya.
fn retain_relevant<T: Rankable>(items: Vec<T>, query: &str) -> Vec<T> {
    let tokens = query_tokens(query);
    if tokens.is_empty() {
        return items; // kueri kosong = no-op (kontrak lama)
    }
    let query_key = tokens.join(" ");
    let keep: Vec<bool> = items
        .iter()
        .map(|it| {
            match_tier(&it.rank_title_key().to_lowercase(), &tokens, &query_key).0
                != MatchTier::NoMatch
        })
        .collect();

    // Tidak ada satu pun sinyal judul -> jangan balas kosong.
    if !keep.iter().any(|k| *k) {
        return items;
    }
    items
        .into_iter()
        .zip(keep)
        .filter_map(|(it, k)| k.then_some(it))
        .collect()
}

// ------------------------------------------------- ranking hasil SEARCH (server)

/// Tier relevansi judul terhadap kueri pencarian SERVER (lebih kecil = lebih
/// relevan). Berbeda dari [`MatchTier`] (CLI): `Phrase` = frasa utuh kueri
/// muncul di batas kata, dan prefix frasa dipisah jadi flag `is_prefix`
/// (bukan tier sendiri) supaya "One Piece Academy" bisa naik di atas
/// "Boruto: Naruto Next Generations" pada kueri "naruto".
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum SearchTier {
    /// Judul ternormalisasi identik dengan kueri ternormalisasi.
    Exact,
    /// Frasa kueri muncul utuh pada batas kata awal.
    Phrase,
    /// Semua token kueri muncul sebagai kata/prefix kata di judul.
    AllTokens,
    /// Hanya sebagian token kueri yang cocok.
    Partial,
    /// Tidak ada token kueri yang cocok (kandidat dibuang bila ada yang lebih kuat).
    NoMatch,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct SearchScore {
    tier: SearchTier,
    /// Frasa kueri mengawali judul (sub-ranking di dalam tier `Phrase`).
    is_prefix: bool,
    matched_tokens: usize,
}

/// Normalisasi judul item dengan `title_key` (fallback ke `m.title_key` jika
/// `m.title` kosong).
fn normalized_title_key(m: &Manga) -> String {
    if !m.title.is_empty() {
        title_key(&m.title)
    } else {
        title_key(&m.title_key)
    }
}

/// Normalisasi query menjadi frasa spasi-tunggal dan daftar token unik (urutan dipertahankan).
fn query_phrase_and_tokens(query: &str) -> (String, Vec<String>) {
    let phrase = title_key(query);
    let mut seen = HashSet::new();
    let mut tokens = Vec::new();
    for tok in phrase.split_whitespace() {
        if seen.insert(tok.to_string()) {
            tokens.push(tok.to_string());
        }
    }
    if tokens.len() == 1 {
        (tokens[0].clone(), tokens)
    } else {
        (phrase, tokens)
    }
}

/// Cocokkan satu token query terhadap satu kata judul pada batas awal kata:
/// cocok persis, atau awalan kata untuk token >= 3 karakter.
fn token_matches_word(word: &str, tok: &str) -> bool {
    word == tok || (tok.len() >= 3 && word.starts_with(tok))
}

/// Cek apakah `phrase` muncul di `haystack` pada batas kata awal (dan akhir, kecuali
/// `allow_end_prefix` mengizinkan akhiran kata untuk token terakhir >= 3 karakter).
fn contains_phrase_at_word_boundary(
    haystack: &str,
    phrase: &str,
    allow_end_prefix: bool,
) -> bool {
    if phrase.is_empty() {
        return false;
    }
    let bytes = haystack.as_bytes();
    for (start, matched) in haystack.match_indices(phrase) {
        let start_ok = start == 0 || bytes[start - 1] == b' ';
        let end = start + matched.len();
        let end_ok = end == haystack.len() || bytes[end] == b' ' || allow_end_prefix;
        if start_ok && end_ok {
            return true;
        }
    }
    false
}

/// Cek apakah `haystack` diawali `phrase` pada batas kata.
fn starts_with_phrase_at_word_boundary(
    haystack: &str,
    phrase: &str,
    allow_end_prefix: bool,
) -> bool {
    if phrase.is_empty() || !haystack.starts_with(phrase) {
        return false;
    }
    let end = phrase.len();
    end == haystack.len() || haystack.as_bytes()[end] == b' ' || allow_end_prefix
}

/// Hitung skor relevansi judul ternormalisasi terhadap `phrase` dan `tokens`.
fn score_search_title(
    norm_title: &str,
    phrase: &str,
    tokens: &[String],
) -> SearchScore {
    if norm_title.is_empty() || tokens.is_empty() {
        return SearchScore {
            tier: SearchTier::NoMatch,
            is_prefix: false,
            matched_tokens: 0,
        };
    }
    if norm_title == phrase {
        return SearchScore {
            tier: SearchTier::Exact,
            is_prefix: true,
            matched_tokens: tokens.len(),
        };
    }
    let allow_end_prefix = phrase.rsplit(' ').next().map(str::len).unwrap_or(0) >= 3;
    if contains_phrase_at_word_boundary(norm_title, phrase, allow_end_prefix) {
        return SearchScore {
            tier: SearchTier::Phrase,
            is_prefix: starts_with_phrase_at_word_boundary(norm_title, phrase, allow_end_prefix),
            matched_tokens: tokens.len(),
        };
    }

    let title_words: Vec<&str> = norm_title.split_whitespace().collect();
    let matched_tokens = tokens
        .iter()
        .filter(|tok| title_words.iter().any(|w| token_matches_word(w, tok)))
        .count();

    let tier = if matched_tokens == tokens.len() {
        SearchTier::AllTokens
    } else if matched_tokens > 0 {
        SearchTier::Partial
    } else {
        SearchTier::NoMatch
    };

    SearchScore {
        tier,
        is_prefix: false,
        matched_tokens,
    }
}

/// Rank + saring hasil pencarian unified — SATU sumber kebenaran ranking
/// search yang dipakai server (`komiku-server/unified.rs`) dan bisa diuji di
/// core tanpa jaringan. CLI tetap memakai [`rank_by_query`].
///
/// Aturan (frozen, dipindah apa adanya dari server):
/// - Query multi-kata (>= 2 token): bila ada kecocokan Exact/Phrase/AllTokens,
///   buang Partial & NoMatch agar judul acak yang hanya cocok 1 kata/substring
///   tidak membanjiri hasil.
/// - Query 1 kata: bila ada kecocokan non-NoMatch, buang NoMatch (dan noise
///   substring tengah kata).
/// - Fallback aman: bila tidak ada hasil kuat (mis. typo), pertahankan seluruh
///   hasil sumber apa adanya.
/// - Urutan: tier relevansi asc (`Exact > Phrase > AllTokens > Partial`),
///   lalu prefix frasa, lalu jumlah token cocok desc, lalu tie-break
///   [`rank_cmp`] (recency desc, `SOURCE_PRIORITY`) — deterministik terhadap
///   urutan input. Kueri kosong = no-op.
pub fn rank_search_results(items: Vec<Manga>, query: &str) -> Vec<Manga> {
    let (phrase, tokens) = query_phrase_and_tokens(query);
    if tokens.is_empty() {
        return items;
    }

    let mut scored: Vec<(Manga, SearchScore)> = items
        .into_iter()
        .map(|m| {
            let norm = normalized_title_key(&m);
            let score = score_search_title(&norm, &phrase, &tokens);
            (m, score)
        })
        .collect();

    if tokens.len() >= 2 {
        if scored.iter().any(|(_, s)| s.tier <= SearchTier::AllTokens) {
            scored.retain(|(_, s)| s.tier <= SearchTier::AllTokens);
        }
    } else if scored.iter().any(|(_, s)| s.tier != SearchTier::NoMatch) {
        scored.retain(|(_, s)| s.tier != SearchTier::NoMatch);
    }

    scored.sort_by(|(a, sa), (b, sb)| {
        sa.tier
            .cmp(&sb.tier)
            .then_with(|| sb.is_prefix.cmp(&sa.is_prefix))
            .then_with(|| sb.matched_tokens.cmp(&sa.matched_tokens))
            // Tie-break identik [`rank_cmp`] (recency desc, `SOURCE_PRIORITY`)
            // supaya urutan total tidak bergantung urutan input.
            .then_with(|| rank_cmp(a, b))
    });

    scored.into_iter().map(|(m, _)| m).collect()
}

/// Cari chapter by kunci kanonik STRING (lihat
/// [`crate::model::chapter_number_key`]): "179.60" == "179.6", "007" == "7",
/// "extra" TIDAK == "7". Bukan f64 — f64 tidak bisa jadi kunci persis dan
/// mempertaruhkan label non-desimal.
pub fn chapter_by_number(detail: &SeriesDetail, number: &str) -> Option<Chapter> {
    chapter_index_by_key(detail, number).map(|i| detail.chapters[i].clone())
}

/// Posisi chapter di daftar menurut kunci kanonik. Dipakai `read_chapter_any`
/// untuk menghitung tetangga prev/next dari daftar yang sama.
pub fn chapter_index_by_key(detail: &SeriesDetail, number: &str) -> Option<usize> {
    let want = chapter_number_key(number);
    detail
        .chapters
        .iter()
        .position(|c| chapter_number_key(&c.number) == want)
}

/// Batas chapter per sumber saat mencari tetangga LINTAS sumber.
///
/// 0 = tanpa pemotongan: daftar chapter sumber lain dipakai utuh supaya
/// kandidat terdekat (mis. "233" dari "232") tak terpotong.
/// prev/next dari daftar chapter sumber yang MELAYAN. Daftar chapter
/// terbaru-dulu (kontrak trait `Source`), jadi `prev` = lebih tua (index+1)
/// dan `next` = lebih baru (index-1) — konvensi sama dengan endpoint chapter
/// server yang sudah ada. Chapter di tepi dapat `None`.
pub(crate) fn neighbor_refs(detail: &SeriesDetail, pos: usize) -> (Option<ChapterRef>, Option<ChapterRef>) {
    let handle = detail.manga.handle();
    let mk = |c: &Chapter| ChapterRef {
        number: c.number.clone(),
        source: c.source.clone(),
        handle: handle.clone(),
    };
    let next = pos
        .checked_sub(1)
        .and_then(|i| detail.chapters.get(i))
        .map(mk);
    let prev = detail.chapters.get(pos + 1).map(mk);
    (prev, next)
}

/// Kandidat tetangga LINTAS SUMBER untuk chapter `current`.
///
/// Dipakai hanya saat sumber yang melayani sudah di TEPI (tidak punya
/// `next` / tidak punya `prev`). Sumber lain searched =
/// [`crate::aggregator::Aggregator::collect_series_across_sources`] (judul sama, sumber pelayan
/// dilewati).
///
/// - `next` = nomor LEBIH BESAR dari `current`, yang terkecil (suksesor
///   terdekat).
/// - `prev` = nomor LEBIH KECIL dari `current`, yang terbesar.
///
/// Perbandingan memakai [`crate::union::cmp_chapter_number`] (numerik-aware,
/// identitas string `chapter_number_key`) — bukan f64. Label non-numerik
/// ("extra", "prologue") kalah dari kandidat numerik, jadi `prev` memilih
/// "extra" hanya kalau tak ada kandidat numerik yang lebih kecil.
///
/// Kandidat dengan nomor sama di beberapa sumber: yang pertama (urutan
/// prioritas sumber) menang.
#[allow(dead_code)]
pub(crate) fn pick_cross_source_neighbors(
    lists: &[crate::union::SourceChapterList],
    current: &str,
) -> (Option<ChapterRef>, Option<ChapterRef>) {
    let candidates = lists.iter().flat_map(|list| {
        list.chapters
            .iter()
            .map(move |ch| (ch.number.as_str(), &list.source, list.handle.as_str()))
    });
    pick_neighbors_by_number(candidates, current)
}

/// Pilih tetangga prev/next dari daftar chapter UNION lintas sumber.
///
/// Beda dengan [`neighbor_refs`] — yang hanya melihat daftar chapter SATU
/// sumber, sehingga navigasi berhenti di tepi sumber pelayan walau sumber lain
/// punya chapter lanjutan. Beda juga dengan [`pick_cross_source_neighbors`] —
/// yang hanya menyala di TEPI (dipakai sebagai tambalan saat sumber pelayan
/// tidak punya `next`/`prev`), sehingga tetangga di tengah daftar tetap milik
/// satu sumber.
///
/// Fungsi ini memakai daftar yang SUDAH di-merge
/// ([`crate::union::merge_chapter_lists`], urut terbaru-dulu), jadi tetangga
/// selalu chapter yang berurutan di union — lintas sumber sekalipun:
/// `["277"(shinigami), "233"(shinigami), "232"(komiku), "09"(komiku)]` memberi
/// `233` tetangga `277` (next) dan `232` (prev).
///
/// Kontrak:
/// - Posisi `current` dicari dengan identitas
///   [`crate::model::chapter_number_key`] ("09" == "9", "179.60" == "179.6",
///   "extra" != "7"), bukan `==` string mentah.
/// - `next` = elemen `index-1` (lebih baru), `prev` = elemen `index+1` (lebih
///   tua). Tepi daftar -> `None` (tidak wrap-around).
/// - `current` TIDAK ada di daftar -> fallback berbasis perbandingan nomor
///   lewat [`crate::union::cmp_chapter_number`]: `next` = nomor lebih besar
///   terkecil, `prev` = nomor lebih kecil terbesar.
/// - Setiap [`ChapterRef`] membawa `source` + `handle` MILIK chapter itu
///   sendiri (bukan handle series primary) — inilah yang membuat client bisa
///   lanjut baca ke sumber lain lewat
///   [`crate::aggregator::Aggregator::read_chapter_any`].
///
/// Murni: tanpa I/O, tanpa async, tidak mengubah input.
pub fn pick_union_neighbors(
    merged: &[crate::union::MergedChapter],
    current: &str,
) -> (Option<ChapterRef>, Option<ChapterRef>) {
    let want = chapter_number_key(current);
    if let Some(pos) = merged.iter().position(|c| chapter_number_key(&c.number) == want) {
        let mk = |c: &crate::union::MergedChapter| ChapterRef {
            number: c.number.clone(),
            source: c.source.clone(),
            handle: c.handle.clone(),
        };
        let next = pos.checked_sub(1).and_then(|i| merged.get(i)).map(mk);
        let prev = merged.get(pos + 1).map(mk);
        return (prev, next);
    }
    // Tidak ada di daftar: pilih by nomor, bukan by posisi.
    let candidates = merged
        .iter()
        .map(|c| (c.number.as_str(), &c.source, c.handle.as_str()));
    pick_neighbors_by_number(candidates, current)
}

/// Inti pemilihan tetangga berbasis PERBANDINGAN nomor, dipakai bersama oleh
/// [`pick_cross_source_neighbors`] (kandidat dari daftar per sumber) dan
/// fallback [`pick_union_neighbors`] (kandidat dari daftar union).
///
/// `candidates` = iterator `(number, source, handle)`; tiap item sudah membawa
/// sumber + handle MILIKNYA supaya `ChapterRef` hasilnya bisa dipakai lintas
/// sumber.
///
/// - `next` = nomor lebih besar dari `current`, yang terkecil.
/// - `prev` = nomor lebih kecil dari `current`, yang terbesar.
/// - Nomor sama -> chapter itu sendiri, bukan tetangga.
fn pick_neighbors_by_number<'a, I>(
    candidates: I,
    current: &str,
) -> (Option<ChapterRef>, Option<ChapterRef>)
where
    I: IntoIterator<Item = (&'a str, &'a SourceId, &'a str)>,
{
    let mut next: Option<ChapterRef> = None;
    let mut prev: Option<ChapterRef> = None;
    for (number, source, handle) in candidates {
        let mk = || ChapterRef {
            number: number.to_string(),
            source: source.clone(),
            handle: handle.to_string(),
        };
        match cmp_chapter_number(number, current) {
            // Nomor lebih besar -> kandidat `next`: ambil yang terkecil.
            std::cmp::Ordering::Greater => {
                let better = match &next {
                    None => true,
                    Some(n) => cmp_chapter_number(number, &n.number) == std::cmp::Ordering::Less,
                };
                if better {
                    next = Some(mk());
                }
            }
            // Nomor lebih kecil -> kandidat `prev`: ambil yang terbesar.
            std::cmp::Ordering::Less => {
                let better = match &prev {
                    None => true,
                    Some(p) => cmp_chapter_number(number, &p.number) == std::cmp::Ordering::Greater,
                };
                if better {
                    prev = Some(mk());
                }
            }
            // Nomor sama -> chapter itu sendiri, bukan tetangga.
            std::cmp::Ordering::Equal => {}
        }
    }
    (prev, next)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Manga;

    /// Manga sintetis: `updated_at` = None, `native_id` = tag identitas.
    fn m(src: &str, tag: &str, title: &str) -> Manga {
        let mut m = Manga::new(SourceId::from(src), tag, title);
        m.manga_type = Some("Manga".into());
        m
    }

    /// Urutan native_id hasil rank (setiap fixture punya native_id unik).
    fn ids(items: &[Manga]) -> Vec<&str> {
        items.iter().map(|m| m.native_id.as_str()).collect()
    }

    #[test]
    fn exact_mengalahkan_partial_yang_lebih_baru() {
        let exact = {
            let mut m = m("komiku", "exact", "Solo Leveling");
            m.updated_at = Some(100); // lebih tua
            m
        };
        let newer = {
            let mut m = m("komiku", "newer", "Solo Necromancy");
            m.updated_at = Some(9_000);
            m
        };
        let out = rank_by_query(vec![newer, exact], "solo leveling");
        assert_eq!(ids(&out), vec!["exact", "newer"]);
    }

    /// 2. Prefix mengalahkan word-match (sisa kata).
    #[test]
    fn prefix_mengalahkan_word_match() {
        // "solo leveling" prefix dari "solo leveling reawakening";
        // "leveling" saja = word-match sebagian (bukan prefix).
        let prefix = m("komiku", "prefix", "Solo Leveling Reawakening");
        let word = m("komiku", "word", "Leveling Up Alone");
        let out = rank_by_query(vec![word, prefix], "solo leveling");
        assert_eq!(ids(&out), vec!["prefix", "word"]);
    }

    /// 3. All-tokens mengalahkan partial.
    #[test]
    fn all_tokens_mengalahkan_partial() {
        // "The Solo Leveling": bukan exact/prefix, tapi KEDUA token ada.
        let all = m("komiku", "all", "The Solo Leveling");
        let partial = m("komiku", "partial", "Solo Necromancy");
        let out = rank_by_query(vec![partial, all], "solo leveling");
        assert_eq!(ids(&out), vec!["all", "partial"]);
    }

    /// 4. Partial diurut jumlah token cocok desc.
    #[test]
    fn partial_urut_token_cocok_desc() {
        // Keduanya partial (bukan prefix): satu cocok 2 token, satu cocok 1.
        let two = m("komiku", "two", "Side Story Solo Leveling"); // cocok 2
        let one = m("komiku", "one", "Leveling Only"); // cocok 1
        let out = rank_by_query(vec![one, two], "solo leveling");
        assert_eq!(ids(&out), vec!["two", "one"]);
    }

    /// 5. Tieback recency desc (None di bawah) + SOURCE_PRIORITY.
    #[test]
    fn tieback_recency_lalu_source_priority() {
        let newer = {
            let mut m = m("komiku", "newer", "Solo Leveling");
            m.updated_at = Some(500);
            m
        };
        let older = {
            let mut m = m("komiku", "older", "Solo Leveling");
            m.updated_at = Some(100);
            m
        };
        let none = m("komiku", "none", "Solo Leveling"); // updated_at None
        let out = rank_by_query(vec![none, older, newer], "solo leveling");
        assert_eq!(ids(&out), vec!["newer", "older", "none"]);

        // Recency sama -> prioritas sumber: komiku < mangaku < shinigami < kiryuu.
        let same = Some(7);
        let a = {
            let mut m = m("kiryuu", "kiryuu", "Solo Leveling");
            m.updated_at = same;
            m
        };
        let b = {
            let mut m = m("komiku", "komiku", "Solo Leveling");
            m.updated_at = same;
            m
        };
        let out = rank_by_query(vec![a, b], "solo leveling");
        assert_eq!(ids(&out), vec!["komiku", "kiryuu"]);
    }

    /// 6. Kueri kosong = no-op; hasil = urutan + isi input apa adanya.
    #[test]
    fn kueri_kosong_noop() {
        let input = vec![
            m("komiku", "a", "Zeta"),
            m("komiku", "b", "Alpha"),
            m("komiku", "c", "Mid"),
        ];
        let out = rank_by_query(input.clone(), "   ");
        assert_eq!(ids(&out), ids(&input));
        let out2 = rank_by_query(input.clone(), "");
        assert_eq!(ids(&out2), ids(&input));
    }

    /// 7. NoMatch dibuang; sisanya utuh tanpa duplikasi.
    #[test]
    fn hasil_set_tidak_berubah_kecuali_nomatch() {
        let input = vec![
            m("komiku", "a", "Solo Leveling"),
            m("komiku", "b", "Solo Leveling Reawakening"),
            m("komiku", "c", "Solo Necromancy"),
            m("komiku", "d", "Unrelated Title"),
            m("komiku", "e", "solo max level newbie"),
        ];
        let out = rank_by_query(input, "solo leveling");
        assert_eq!(out.len(), 4, "NoMatch dibuang, sisanya utuh");
        assert!(!ids(&out).contains(&"d"), "judul tanpa token kueri harus hilang");
    }

    /// 7b. Kasus nyata P1: hasil fuzzy shinigami untuk "nano machine".
    #[test]
    fn nomatch_dibuang_saat_ada_yang_cocok() {
        let input = vec![
            m("shinigami", "nano", "Nano Machine"),
            m("shinigami", "sword", "Absolute Sword Sense"),
            m("shinigami", "demon", "Legend Of Heavenly Chaos Demon"),
        ];
        let out = rank_by_query(input, "nano machine");
        assert_eq!(ids(&out), vec!["nano"]);
    }

    /// 7c. Degradasi anggun: kueri yang cocok lewat field non-judul (author,
    ///     studio) tidak boleh mendadak jadi "tidak ada hasil".
    #[test]
    fn semua_nomatch_dikembalikan_utuh() {
        let input = vec![
            m("shinigami", "a", "Nano Machine"),
            m("shinigami", "b", "Pick Me Up"),
        ];
        let out = rank_by_query(input, "redice");
        assert_eq!(out.len(), 2, "jangan balas 0 untuk kueri author/studio");
    }

    /// 7d. Partial TIDAK ikut terbuang — hanya NoMatch.
    #[test]
    fn nomatch_tidak_memotong_partial() {
        let input = vec![
            m("shinigami", "one", "One Piece"),
            m("shinigami", "punch", "One Punch Man"),
            m("shinigami", "unrelated", "Kingdom"),
        ];
        let out = rank_by_query(input, "one piece");
        assert_eq!(ids(&out), vec!["one", "punch"]);
    }

    /// 8. Query dikenali case-insensitive (title_key sudah lowercase, tapi
    ///    query bisa campur huruf besar).
    #[test]
    fn kueri_case_insensitive() {
        let m1 = m("komiku", "m", "Solo Leveling");
        let m2 = m("komiku", "n", "Solo Necromancy");
        let out = rank_by_query(vec![m2, m1], "SOLO Leveling");
        assert_eq!(ids(&out), vec!["m", "n"]);
    }

    // ------------------------------------------- ISSUE-007a dedup kanonik (recency)
    #[test]
    fn dedup_rank_gabung_apostrof_lintas_sumber() {
        // "Omniscient Reader’s Viewpoint" vs "Omniscient Readers Viewpoint"
        let a = m("komiku", "a", "Omniscient Reader\u{2019}s Viewpoint");
        let b = m("shinigami", "b", "Omniscient Readers Viewpoint");
        let out = dedup_rank(vec![a, b]);
        assert_eq!(out.len(), 1, "apostrof possessive harus me-merge jadi 1");
    }

    #[test]
    fn dedup_rank_gabung_alias_mount_hua() {
        let a = m("komiku", "a", "Return of the Flowery Mountain Sect");
        let b = m("shinigami", "b", "Return Of The Mount Hua Sect");
        let out = dedup_rank(vec![a, b]);
        assert_eq!(out.len(), 1, "flowery mountain == mount hua");
    }

    #[test]
    fn dedup_rank_gabung_alias_selected_eleceed() {
        let a = m("mgkomik", "a", "Selected");
        let b = m("komiku", "b", "Eleceed");
        let out = dedup_rank(vec![a, b]);
        assert_eq!(out.len(), 1, "Selected == Eleceed");
    }

    // ------------------------------------------- ISSUE-007b merge metadata sehat
    #[test]
    fn merge_author_sehat_menang_dari_sumber_sekunder() {
        // komiku #1 membawa author copy-paste "Solo Leveling" pada seri lain;
        // shinigami punya author valid -> harus menang walau prioritasnya lebih rendah.
        let mut komiku = m("komiku", "k", "Talent-Swallowing Magician");
        komiku.author = Some("Solo Leveling".into());
        komiku.rating = Some("0".into()); // garbage rating
        let mut shini = m("shinigami", "s", "Talent-Swallowing Magician");
        shini.author = Some("Bread squirrel, YoungKeun".into());
        shini.rating = Some("8.7".into());

        // Pemenang recency = shini (lebih baru); merge_from(komiku) tidak boleh
        // menimpa author/rating shini dengan garbage.
        shini.updated_at = Some(200);
        komiku.updated_at = Some(100);
        let out = dedup_rank(vec![komiku.clone(), shini]);

        assert_eq!(out.len(), 1);
        assert_eq!(out[0].source.as_str(), "shinigami", "pemenang recency");
        assert_eq!(
            out[0].author.as_deref(),
            Some("Bread squirrel, YoungKeun"),
            "author sehat harus dipertahankan"
        );
        assert_eq!(out[0].rating.as_deref(), Some("8.7"), "rating valid dipertahankan");

        // Balik: komiku menang recency tapi author-nya garbage -> harus diisi
        // dari shinigami.
        let mut shini2 = m("shinigami", "s2", "Talent-Swallowing Magician");
        shini2.author = Some("Bread squirrel, YoungKeun".into());
        shini2.rating = Some("8.7".into());
        shini2.updated_at = Some(100);
        let mut komiku2 = m("komiku", "k2", "Talent-Swallowing Magician");
        komiku2.author = Some("Solo Leveling".into());
        komiku2.rating = Some("0.00".into());
        komiku2.updated_at = Some(200);
        let out2 = dedup_rank(vec![shini2, komiku2]);
        assert_eq!(out2[0].source.as_str(), "komiku");
        assert_eq!(
            out2[0].author.as_deref(),
            Some("Bread squirrel, YoungKeun"),
            "author garbage komiku diganti dari shinigami"
        );
        assert_eq!(out2[0].rating.as_deref(), Some("8.7"), "ratingvalid dipertahankan");
    }

    // -------------------------------------------------- dedup ceiling (feed)

    fn with_last(mut m: Manga, last: &str) -> Manga {
        m.last_chapter = Some(last.to_string());
        m
    }

    /// Skenario utama: shinigami 102, komikku 100 -> hanya shinigami tampil,
    /// komikku (di bawah ceiling) disembunyikan.
    #[test]
    fn ceiling_sembunyikan_update_di_bawah() {
        let s = with_last(m("shinigami", "s", "Solo Leveling"), "102");
        let k = with_last(m("komiku", "k", "Solo Leveling"), "100");
        let out = dedup_rank_ceiling(vec![s, k]);
        assert_eq!(ids(&out), vec!["s"]);
        assert_eq!(out[0].last_chapter.as_deref(), Some("102"));
    }

    /// komikku naik ke 103 (> ceiling 102) -> jadi pemenang baru.
    #[test]
    fn ceiling_tampil_saat_melebihi() {
        let s = with_last(m("shinigami", "s", "Solo Leveling"), "102");
        let k = with_last(m("komiku", "k", "Solo Leveling"), "103");
        let out = dedup_rank_ceiling(vec![s, k]);
        assert_eq!(ids(&out), vec!["k"]);
        assert_eq!(out[0].last_chapter.as_deref(), Some("103"));
    }

    /// Ceiling sama besar -> tiebreak SOURCE_PRIORITY (komiku > shinigami).
    #[test]
    fn ceiling_tie_prioritas() {
        let s = with_last(m("shinigami", "s", "Solo Leveling"), "102");
        let k = with_last(m("komiku", "k", "Solo Leveling"), "102");
        let out = dedup_rank_ceiling(vec![s, k]);
        assert_eq!(ids(&out), vec!["k"]);
    }

    /// Tanpa last_chapter numerik -> fallback recency/prioritas (perilaku lama).
    #[test]
    fn ceiling_fallback_non_numerik() {
        let a = with_last(m("shinigami", "a", "X"), "extra");
        let b = with_last(m("komiku", "b", "X"), "prologue");
        let out = dedup_rank_ceiling(vec![a, b]);
        assert_eq!(ids(&out), vec!["b"]);
    }

    /// Campur: non-numerik tidak ikut ceiling, numerik menang.
    #[test]
    fn ceiling_numerik_mengalahkan_non_numerik() {
        let a = with_last(m("komiku", "a", "X"), "extra");
        let b = with_last(m("shinigami", "b", "X"), "102");
        let out = dedup_rank_ceiling(vec![a, b]);
        assert_eq!(ids(&out), vec!["b"]);
        assert_eq!(out[0].last_chapter.as_deref(), Some("102"));
    }

    /// Urutan antar-series tetap recency desc (updated_at).
    #[test]
    fn ceiling_urut_recency_desc() {
        let mut t1 = with_last(m("shinigami", "t1", "Alpha"), "10");
        t1.updated_at = Some(500);
        let t2 = with_last(m("komiku", "t2", "Beta"), "5");
        let out = dedup_rank_ceiling(vec![t2, t1]);
        assert_eq!(ids(&out), vec!["t1", "t2"]);
    }

    /// Jumlah hasil = jumlah judul unik (tidak ada duplikat judul).
    #[test]
    fn ceiling_hasil_set_unik() {
        let a = with_last(m("shinigami", "a", "Solo Leveling"), "102");
        let b = with_last(m("komiku", "b", "Solo Leveling"), "100");
        let c = with_last(m("komiku", "c", "Lain"), "7");
        let out = dedup_rank_ceiling(vec![a, b, c]);
        assert_eq!(out.len(), 2);
    }

    // ---------------------------------------------- QA adversarial (ultraqa)

    /// Input kosong -> output kosong (tidak panic).
    #[test]
    fn ceiling_empty_input() {
        let out = dedup_rank_ceiling::<Manga>(vec![]);
        assert!(out.is_empty());
    }

    /// Satu entri numerik -> lolos apa adanya (jumlah tetap 1).
    #[test]
    fn ceiling_single_numeric() {
        let a = with_last(m("komiku", "a", "Solo"), "105");
        let out = dedup_rank_ceiling(vec![a]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].last_chapter.as_deref(), Some("105"));
    }

    /// Normalisasi desimal: "179.60" vs "179.6" = tie -> prioritas komiku menang.
    #[test]
    fn ceiling_tie_desimal_ternormalisasi() {
        let a = with_last(m("shinigami", "a", "X"), "179.60");
        let b = with_last(m("komiku", "b", "X"), "179.6");
        let out = dedup_rank_ceiling(vec![a, b]);
        assert_eq!(ids(&out), vec!["b"]);
    }

    /// Normalisasi nol depan: "007" vs "7" = tie -> prioritas komiku menang.
    #[test]
    fn ceiling_tie_leading_zero() {
        let a = with_last(m("shinigami", "a", "X"), "007");
        let b = with_last(m("komiku", "b", "X"), "7");
        let out = dedup_rank_ceiling(vec![a, b]);
        assert_eq!(ids(&out), vec!["b"]);
    }

    /// Nomor lebih tinggi menang MESKIPUN sumbernya prioritas lebih rendah.
    #[test]
    fn ceiling_angka_tinggi_menang_bebas_prioritas() {
        let a = with_last(m("komiku", "a", "X"), "100"); // prioritas tinggi
        let b = with_last(m("kiryuu", "b", "X"), "120"); // prioritas rendah, angka besar
        let out = dedup_rank_ceiling(vec![a, b]);
        assert_eq!(ids(&out), vec!["b"]);
        assert_eq!(out[0].last_chapter.as_deref(), Some("120"));
    }

    /// last_chapter None tidak ikut ceiling; yang punya angka menang.
    #[test]
    fn ceiling_none_tidak_ikut() {
        let a = m("komiku", "a", "X"); // last_chapter None
        let b = with_last(m("shinigami", "b", "X"), "55");
        let out = dedup_rank_ceiling(vec![a, b]);
        assert_eq!(ids(&out), vec!["b"]);
    }

    /// Non-numerik lebih baru TIDAK mengalahkan numerik (numerik tetap ceiling).
    #[test]
    fn ceiling_non_numerik_baru_kalah_numerik() {
        let mut a = with_last(m("komiku", "a", "X"), "extra"); // non-numerik
        a.updated_at = Some(9_999); // sangat baru
        let b = with_last(m("shinigami", "b", "X"), "50"); // numerik, lebih tua
        let out = dedup_rank_ceiling(vec![a, b]);
        assert_eq!(ids(&out), vec!["b"]);
    }

    /// Urutan input tidak mengubah hasil (deterministik).
    #[test]
    fn ceiling_deterministik_terhadap_urutan() {
        let a = with_last(m("komiku", "a", "X"), "100");
        let b = with_last(m("shinigami", "b", "X"), "120");
        let out1 = dedup_rank_ceiling(vec![a.clone(), b.clone()]);
        let out2 = dedup_rank_ceiling(vec![b, a]);
        assert_eq!(ids(&out1), ids(&out2));
        assert_eq!(ids(&out1), vec!["b"]);
    }

    /// Judul seri SAMA tapi beda tata kata lintas sumber -> merge (kunci
    /// kanonik): "A Disaster-Class Hero Has Returned" vs "The Return of The
    /// Disaster Class Hero". Pemenang = ceiling (keduanya 193 -> tie prioritas).
    #[test]
    fn ceiling_merge_seri_beda_tata_kata() {
        let a = with_last(m("komiku", "a", "A Disaster-Class Hero Has Returned"), "193");
        let b = with_last(m("shinigami", "b", "The Return of The Disaster Class Hero"), "193");
        let out = dedup_rank_ceiling(vec![a, b]);
        assert_eq!(out.len(), 1, "seri yang sama harus jadi satu kartu");
        assert_eq!(out[0].last_chapter.as_deref(), Some("193"));
    }

    /// Judul beda yang mirip TIDAK boleh merge.
    #[test]
    fn ceiling_tidak_merge_seri_beda_mirip() {
        let a = with_last(m("komiku", "a", "Return of the Monster Class Hero"), "10");
        let b = with_last(m("shinigami", "b", "Return of the Disaster Class Hero"), "10");
        let out = dedup_rank_ceiling(vec![a, b]);
        assert_eq!(out.len(), 2, "seri beda harus tetap dua kartu");
    }

    /// Memoize validasi tie: simpan lalu ambil balik (kunci kanonik, ceiling).
    #[test]
    fn tie_cache_simpan_dan_ambil() {
        let c = tie_validation_cache();
        c.lock().unwrap().insert(("x".into(), "193".into()), "handleA".into());
        let got = c.lock().unwrap().get(&("x".into(), "193".into())).cloned();
        assert_eq!(got.as_deref(), Some("handleA"));
    }

    /// Kartu crit: `last_chapter` memakai max lintas sumber sekunci kanonik.
    #[test]
    fn ceiling_kartu_search_pakai_max_lintas_sumber() {
        let a = with_last(m("komiku", "a", "Solo Leveling"), "100");
        let b = with_last(m("shinigami", "b", "Solo Leveling"), "105");
        let c = with_last(m("komiku", "c", "Solo Necromancy"), "9");
        let mut items = vec![a, b, c];
        apply_ceiling_last_chapter(&mut items);
        assert_eq!(items[0].last_chapter.as_deref(), Some("105"));
        assert_eq!(items[1].last_chapter.as_deref(), Some("105"));
        // seri beda tidak tersentuh
        assert_eq!(items[2].last_chapter.as_deref(), Some("9"));
    }

    // ----------------------- golden snapshot: rank_search_results (server) ---
    //
    // Snapshot urutan hasil pencarian unified. MIGRASI dari
    // `komiku-server/unified.rs` — test-server yang sama (search_multi_kata_*)
    // harus tetap lulus tanpa perubahan asersi.

    /// Exact title match mengalahkan semua tier lain walau recency-nya lebih
    /// tua (tier relevansi > recency).
    #[test]
    fn search_golden_exact_title_match() {
        let items = vec![
            {
                let mut m = m("komiku", "newer_phrase", "The One Piece Story");
                m.updated_at = Some(9_000);
                m
            },
            {
                let mut m = m("komiku", "exact", "One Piece");
                m.updated_at = Some(1_000); // jauh lebih tua
                m
            },
        ];
        let out = rank_search_results(items, "one piece");
        assert_eq!(ids(&out), vec!["exact", "newer_phrase"]);
    }

    /// Prefix match: judul yang DIAWALI kueri (single-token) naik tepat di
    /// bawah exact, di atas kecocokan frasa di tengah judul; NoMatch dibuang.
    #[test]
    fn search_golden_prefix_match() {
        let items = vec![
            m("komiku", "unrelated", "Bleach"),
            m("komiku", "mid_phrase", "Boruto: Naruto Next Generations"),
            m("komiku", "prefix", "Naruto Shippuden"),
            m("komiku", "exact", "Naruto"),
        ];
        let out = rank_search_results(items, "naruto");
        assert_eq!(ids(&out), vec!["exact", "prefix", "mid_phrase"]);
    }

    /// Phrase boundary: frasa di batas kata (tengah judul) = Phrase; substring
    /// di TENGAH kata ("pone piece") TIDAK dihitung frasa -> Partial -> dibuang
    /// saat ada kandidat kuat.
    #[test]
    fn search_golden_phrase_boundary() {
        let items = vec![
            m("komiku", "midword", "Pone Piece Tale"),
            m("komiku", "mid", "Episode of One Piece"),
        ];
        let out = rank_search_results(items, "one piece");
        assert_eq!(ids(&out), vec!["mid"]);
    }

    /// Multi-token match: bukan frasa utuh, tapi SEMUA token ada sebagai kata
    /// (AllTokens) mengalahkan Partial dan menyisakan dirinya sendiri.
    #[test]
    fn search_golden_multi_token_match() {
        let items = vec![
            m("komiku", "all_tokens", "The Piece of One"),
            m("komiku", "partial", "Piece Alone"),
        ];
        let out = rank_search_results(items, "one piece");
        assert_eq!(ids(&out), vec!["all_tokens"]);
    }

    /// Filter hasil tidak relevan: judul tanpa satu pun token kueri dibuang
    /// saat ada kecocokan (query 1 kata: buang NoMatch).
    #[test]
    fn search_golden_filter_irrelevant() {
        let items = vec![
            m("komiku", "irrelevant", "Kingdom"),
            m("komiku", "other", "Bleach"),
            m("komiku", "exact", "Naruto"),
            m("komiku", "noise", "Narutopia"),
        ];
        let out = rank_search_results(items, "naruto");
        assert_eq!(ids(&out), vec!["exact", "noise"]);
    }

    /// Tie-breaking deterministik: tier & skor identik -> recency desc
    /// (`None` di bawah), lalu `SOURCE_PRIORITY`; urutan input tidak berpengaruh.
    #[test]
    fn search_golden_tie_break_deterministik() {
        let newer = {
            let mut m = m("shinigami", "newer", "One Piece");
            m.updated_at = Some(500);
            m
        };
        let older = {
            let mut m = m("komiku", "older", "One Piece");
            m.updated_at = Some(100);
            m
        };
        let none = m("mangaku", "none", "One Piece");
        let out = rank_search_results(vec![none, older, newer], "one piece");
        assert_eq!(ids(&out), vec!["newer", "older", "none"]);

        // Recency sama -> prioritas sumber: komiku < mangaku < shinigami < kiryuu.
        let a = {
            let mut m = m("kiryuu", "kiryuu", "One Piece");
            m.updated_at = Some(7);
            m
        };
        let b = {
            let mut m = m("komiku", "komiku", "One Piece");
            m.updated_at = Some(7);
            m
        };
        let out1 = rank_search_results(vec![a.clone(), b.clone()], "one piece");
        let out2 = rank_search_results(vec![b, a], "one piece");
        assert_eq!(ids(&out1), vec!["komiku", "kiryuu"]);
        assert_eq!(ids(&out1), ids(&out2), "urutan input tidak mengubah hasil");
    }

    /// Kueri kosong = no-op (kontrak sama dengan `rank_by_query`).
    #[test]
    fn search_golden_kueri_kosong_noop() {
        let input = vec![m("komiku", "a", "Zeta"), m("komiku", "b", "Alpha")];
        let out = rank_search_results(input.clone(), "   ");
        assert_eq!(ids(&out), ids(&input));
    }
}
