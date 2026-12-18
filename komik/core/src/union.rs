//! Tipe & fungsi union chapter lintas sumber.
//!
//! Union = menggabungkan daftar chapter dari beberapa sumber jadi satu daftar
//! tunggal. Identitas chapter memakai kunci STRING (lihat
//! [`crate::model::chapter_number_key`]): "09" == "9", "179.60" == "179.6",
//! "extra" != "7". Perbandingan untuk URUTAN (bukan identitas) terpisah di
//! [`cmp_chapter_number`].
use crate::model::{chapter_number_key, Chapter, SourceId};
use crate::speed::{source_speed_rank, SourceSpeedOracle};
use std::cmp::Ordering;
use std::collections::{hash_map::Entry, HashMap};

/// Chapter hasil union lintas sumber.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedChapter {
    /// Nomor tampilan mentah sumber pemiliknya ("233", "09").
    pub number: String,
    pub title: String,
    pub native_id: String,
    pub updated_at: Option<i64>,
    /// Sumber yang benar-benar punya chapter ini.
    pub source: SourceId,
    /// Handle series di sumber itu ("shinigami:3b1eab91-…" / "komiku:6167").
    pub handle: String,
}

/// Daftar chapter satu sumber + identitas series-nya.
#[derive(Debug, Clone)]
pub struct SourceChapterList {
    pub source: SourceId,
    pub handle: String,
    pub chapters: Vec<Chapter>,
    /// Metadata manga sumber itu (best-effort; None kalau tak tersedia —
    /// mis. entri cache union lama). Dipakai `merge_manga_metadata` agar
    /// tampilan series seragam lintas sumber.
    pub manga: Option<crate::model::Manga>,
}

/// Lengkapi metadata manga primary dari sumber lain (slice SUDAH urut
/// [`SOURCE_PRIORITY`]): field yang KOSONG di primary diisi nilai non-kosong
/// pertama yang ditemukan. Identitas (source/native_id/title/title_key) TIDAK
/// disentuh. Tujuan: tampilan series seragam di semua sumber — sinopsis,
/// penulis, rating, genre, dsb. terisi selama >= 1 sumber punya datanya.
pub fn merge_manga_metadata(
    primary: &crate::model::Manga,
    others: &[&crate::model::Manga],
) -> crate::model::Manga {
    let mut m = primary.clone();
    for o in others {
        if m.synopsis.is_none() {
            m.synopsis = o.synopsis.clone();
        }
        if m.author.is_none() {
            m.author = o.author.clone();
        }
        if m.status.is_none() {
            m.status = o.status.clone();
        }
        if m.manga_type.is_none() {
            m.manga_type = o.manga_type.clone();
        }
        if m.rating.is_none() {
            m.rating = o.rating.clone();
        }
        if m.genres.is_empty() && !o.genres.is_empty() {
            m.genres = o.genres.clone();
        }
        if m.cover_url.is_none() {
            m.cover_url = o.cover_url.clone();
        }
        if m.last_chapter.is_none() {
            m.last_chapter = o.last_chapter.clone();
        }
        if m.updated_at.is_none() {
            m.updated_at = o.updated_at;
        }
    }
    m
}

/// Gabungkan daftar chapter lintas sumber jadi satu daftar.
///
/// Dedup by `chapter_number_key` — daftar yang lebih awal (preferensi caller)
/// menang. Urutan: chapter numerik DESC (terbaru dulu), lalu label non-numerik
/// ("extra", "prologue") SESUDAH-nya, diurutkan by key DESC.
pub fn merge_chapter_lists(lists: &[SourceChapterList]) -> Vec<MergedChapter> {
    let mut seen = HashMap::new();
    let mut winners = Vec::new();
    for list in lists {
        for ch in &list.chapters {
            if let Entry::Vacant(entry) = seen.entry(chapter_number_key(&ch.number)) {
                entry.insert(winners.len());
                winners.push((String::new(), list, ch));
            }
        }
    }
    // Move keys into encounter order so sort ties preserve source preference.
    for (key, index) in seen {
        winners[index].0 = key;
    }
    winners.sort_by(|(a, _, _), (b, _, _)| cmp_chapter_key(b, a));
    winners
        .into_iter()
        .map(|(_, list, ch)| MergedChapter {
            number: ch.number.clone(),
            title: ch.title.clone(),
            native_id: ch.native_id.clone(),
            updated_at: ch.updated_at,
            source: list.source.clone(),
            handle: list.handle.clone(),
        })
        .collect()
}

/// Bandingkan dua nomor chapter untuk URUTAN (bukan identitas).
///
/// Numerik vs numerik -> numerik DESC wins. Numerik > non-numerik (non-numerik
/// ditaruh setelah). Non-numerik vs non-numerik -> bandingkan
/// `chapter_number_key` DESC.
///
/// Konvensi: `Ordering::Greater` = `a` lebih tinggi urutan (angka lebih besar;
/// label = `chapter_number_key` lebih besar). Daftar union diurutkan DESC atas
/// perbandingan ini — `sort_by(|x, y| cmp_chapter_number(&x.number, &y.number).reverse())`
/// — supaya chapter terbaru muncul lebih dulu dan label non-numerik ("extra",
/// "prologue") ditaruh paling belakang (key DESC).
pub fn cmp_chapter_number(a: &str, b: &str) -> Ordering {
    cmp_chapter_key(&chapter_number_key(a), &chapter_number_key(b))
}

fn cmp_chapter_key(a: &str, b: &str) -> Ordering {
    match (split_leading_numeric(a), split_leading_numeric(b)) {
        (Some((na, sa)), Some((nb, sb))) => match cmp_numeric_key(na, nb) {
            Ordering::Equal => {
                // Induk sebelum revisi ("180" < "180 fix"), jadi di DESC
                // revisi tetap menempel pada induknya — bukan terlempar ke
                // belakang chapter "01".
                match (sa.is_empty(), sb.is_empty()) {
                    (true, true) => Ordering::Equal,
                    (true, false) => Ordering::Less,
                    (false, true) => Ordering::Greater,
                    (false, false) => sa.cmp(sb),
                }
            }
            o => o,
        },
        // Numerik (termasuk revisi "180 fix") selalu mendahului label bebas ("extra", "prologue").
        (Some(_), None) => Ordering::Greater,
        (None, Some(_)) => Ordering::Less,
        // Label non-numerik: bandingkan key-nya (key besar = lebih tinggi).
        (None, None) => a.cmp(b),
    }
}

/// Ekstrak awalan numerik ("int" atau "int.frac") dari `chapter_number_key`,
/// plus sisa suffix (mis. `"180 fix"` -> `Some(("180", "fix"))`, `"extra"` -> `None`).
fn split_leading_numeric(key: &str) -> Option<(&str, &str)> {
    let bytes = key.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return None;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        let dot = i;
        i += 1;
        let frac_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == frac_start {
            // Titik tanpa digit di belakangnya — mundur ke akhir bagian bulat.
            i = dot;
        }
    }
    let num = &key[..i];
    let rest = key[i..].trim();
    if is_numeric_key(num) {
        Some((num, rest))
    } else {
        None
    }
}

/// Kunci chapter numerik? Bentuknya "int" atau "int.frac" (hasil
/// `chapter_number_key` sudah normalisasi leading/trailing zero).
fn is_numeric_key(key: &str) -> bool {
    let mut parts = key.split('.');
    let int = parts.next().unwrap_or("");
    let frac = match parts.next() {
        None => return !int.is_empty() && int.bytes().all(|b| b.is_ascii_digit()),
        Some(f) => f,
    };
    if parts.next().is_some() {
        return false;
    }
    !int.is_empty()
        && int.bytes().all(|b| b.is_ascii_digit())
        && !frac.is_empty()
        && frac.bytes().all(|b| b.is_ascii_digit())
}

/// Bandingkan dua kunci numerik tanpa f64 (presisi desimal): bagian bulat
/// dibanding panjang+leksikografis, bagian pecahan digit-per-digit dengan
/// nol-kan yang lebih pendek.
fn cmp_numeric_key(a: &str, b: &str) -> Ordering {
    let (ai, af) = split_numeric_key(a);
    let (bi, bf) = split_numeric_key(b);
    let ai = trim_leading_zeros(ai);
    let bi = trim_leading_zeros(bi);
    match ai.len().cmp(&bi.len()).then_with(|| ai.cmp(bi)) {
        Ordering::Equal => {}
        o => return o,
    }
    let n = af.len().max(bf.len());
    for i in 0..n {
        let x = af.as_bytes().get(i).copied().unwrap_or(b'0');
        let y = bf.as_bytes().get(i).copied().unwrap_or(b'0');
        match x.cmp(&y) {
            Ordering::Equal => {}
            o => return o,
        }
    }
    Ordering::Equal
}

/// Pecah kunci numerik jadi (bagian bulat, bagian pecahan).
fn split_numeric_key(key: &str) -> (&str, &str) {
    match key.split_once('.') {
        Some((i, f)) => (i, f),
        None => (key, ""),
    }
}

/// Buang nol di depan bagian bulat ("007" -> "7", "" -> "0").
fn trim_leading_zeros(s: &str) -> &str {
    let t = s.trim_start_matches('0');
    if t.is_empty() {
        "0"
    } else {
        t
    }
}

/// Pilih sumber representatif = sumber yang punya chapter numerik utama TERBESAR.
/// Non-numerik (extra/special/prologue) TIDAK dihitung. Tie-break: SOURCE_PRIORITY.
/// Kosong di semua sumber (atau semua non-numerik) -> None.
pub fn pick_representative_source(lists: &[SourceChapterList]) -> Option<SourceId> {
    pick_representative_source_ranked(lists, None)
}

/// Bagian bulat dari nomor chapter numerik (`"179.6"` -> `Some(179)`).
fn chapter_integer_part(number: &str) -> Option<u64> {
    number.split('.').next().and_then(|s| s.parse::<u64>().ok())
}

/// Spike chapter bogus: angka bulat sangat besar dan jauh di atas ceiling
/// sumber lain. Guard hanya dipakai saat >= 2 sumber punya chapter numerik,
/// jadi seri panjang yang wajar (3862 vs 3850) dan sumber tunggal tidak
/// pernah tersentuh.
///
/// Diekspos supaya pemanggil (Wave 2/3) bisa memakai guard yang SAMA dengan
/// [`effective_source_ceilings`] tanpa menduplikasi ambang batas.
pub fn is_bogus_chapter_outlier(number: &str, second_max: u64) -> bool {
    second_max > 0
        && chapter_integer_part(number)
            .is_some_and(|n| n >= 10_000 && n > second_max.saturating_mul(5))
}

/// Pasangan `(source, effective_ceiling)` dari [`effective_source_ceilings`].
/// `effective_ceiling` adalah nomor chapter numerik tertinggi yang sudah
/// diredam dari spike bogus (lihat [`is_bogus_chapter_outlier`]).
pub type EffectiveSourceCeiling<'a> = (&'a SourceId, &'a str);

/// Hitung ceiling efektif untuk setiap sumber yang punya chapter numerik.
///
/// Guard outlier dipakai HANYA kalau >= 2 sumber numerik: `second_max` adalah
/// ceiling tertinggi kedua, jadi `26596` vs `280` diredam sementara `3862` vs
/// `3850` (dan sumber tunggal) tidak tersentuh. Sumber yang semua chapter-nya
/// outlier dibuang dari hasil. Urutan hasil mengikuti urutan `lists`.
///
/// Fungsi ini dipakai bersama [`pick_representative_source_ranked`], Wave 2
/// (`aggregator.rs`) dan Wave 3 (`unified.rs`) — jangan duplikasi logika
/// peredaman di luar sini.
pub fn effective_source_ceilings(lists: &[SourceChapterList]) -> Vec<EffectiveSourceCeiling<'_>> {
    // Tiap sumber: chapter numerik urut DESC + ceiling-nya (latest_main).
    let sources: Vec<(&SourceChapterList, Vec<&str>, &str)> = lists
        .iter()
        .filter_map(|list| {
            let mut numeric: Vec<&str> = list
                .chapters
                .iter()
                .map(|ch| ch.number.as_str())
                .filter(|k| is_numeric_key(k))
                .collect();
            numeric.sort_by(|a, b| cmp_chapter_number(a, b).reverse());
            let latest_main = *numeric.first()?;
            Some((list, numeric, latest_main))
        })
        .collect();

    // Outlier hanya dicek kalau >= 2 sumber numerik. second_max = ceiling
    // tertinggi kedua; 26596 > 280 * 5 dan >= 10_000 -> bogus, sedangkan
    // 3862 vs 3850 (dan 1130 vs 1125) jauh di bawah threshold.
    let second_max = if sources.len() >= 2 {
        let mut ints: Vec<u64> = sources
            .iter()
            .filter_map(|(_, _, latest)| chapter_integer_part(latest))
            .collect();
        ints.sort_unstable_by(|a, b| b.cmp(a));
        ints.get(1).copied()
    } else {
        None
    };

    sources
        .into_iter()
        .filter_map(|(list, numeric, latest)| {
            let effective = match second_max {
                Some(second) if is_bogus_chapter_outlier(latest, second) => numeric
                    .iter()
                    .copied()
                    .find(|n| !is_bogus_chapter_outlier(n, second)),
                _ => Some(latest),
            }?;
            Some((&list.source, effective))
        })
        .collect()
}

/// Satu kandidat sumber untuk ranking chapter Auto mode.
///
/// `effective_ceiling` = nomor chapter numerik tertinggi yang sudah diredam
/// (dari [`effective_source_ceilings`]); `None` berarti sumber tidak punya
/// chapter numerik yang valid. `is_cached` menandakan data sumber berasal dari
/// cache (`!refresh`), dan `is_healthy` status kesehatan sumber saat ini.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChapterCandidate<'a> {
    pub source: SourceId,
    pub effective_ceiling: Option<&'a str>,
    pub is_cached: bool,
    pub is_healthy: bool,
}

/// Urutkan kandidat sumber untuk Auto mode (terbaik paling depan).
///
/// Prioritas: `is_cached` DESC -> `is_healthy` DESC -> `effective_ceiling` DESC
/// (memakai [`cmp_chapter_number`]; `None` paling belakang) ->
/// [`source_speed_rank`] ASC (sehat-terukur < belum-terukur < unhealthy, lalu
/// `ewma_ms`, lalu `SOURCE_PRIORITY`).
///
/// Cache yang sudah ada SELALU menang walaupun unhealthy dan lebih lambat:
/// cache tidak perlu fetching. Histeresis 150ms+25% sengaja TIDAK dipakai di
/// sini — ceiling adalah prioritas mutlak dan kecepatan murni tie-break.
pub fn rank_chapter_candidates<'a>(
    mut candidates: Vec<ChapterCandidate<'a>>,
    oracle: Option<&SourceSpeedOracle>,
) -> Vec<ChapterCandidate<'a>> {
    candidates.sort_by(|a, b| {
        b.is_cached
            .cmp(&a.is_cached)
            .then_with(|| b.is_healthy.cmp(&a.is_healthy))
            .then_with(|| match (a.effective_ceiling, b.effective_ceiling) {
                (Some(x), Some(y)) => cmp_chapter_number(x, y).reverse(),
                (Some(_), None) => Ordering::Less,
                (None, Some(_)) => Ordering::Greater,
                (None, None) => Ordering::Equal,
            })
            .then_with(|| {
                let ra = source_speed_rank(a.source.as_str(), oracle);
                let rb = source_speed_rank(b.source.as_str(), oracle);
                ra.cmp(&rb)
            })
    });
    candidates
}

/// Versi [`pick_representative_source`] dengan tie-break kecepatan.
///
/// Ceiling (chapter numerik terbesar) SELALU menang — kecepatan tidak boleh
/// mengorbankan episode terbaru. Hanya saat dua sumber memiliki ceiling yang
/// SAMA, ranking [`crate::speed::source_speed_rank`] dipakai: sehat-terukur
/// > belum-terukur > tidak-sehat, lalu latensi, lalu prioritas statis.
///
/// Sebelum membandingkan, ceiling yang jelas-jelas bogus (mis. satu sumber
/// mengaku `26596` sementara sumber lain sekitar `280`) diredam oleh
/// [`effective_source_ceilings`].
pub fn pick_representative_source_ranked(
    lists: &[SourceChapterList],
    speed: Option<&SourceSpeedOracle>,
) -> Option<SourceId> {
    let candidates = effective_source_ceilings(lists)
        .into_iter()
        .map(|(source, ceiling)| ChapterCandidate {
            source: source.clone(),
            effective_ceiling: Some(ceiling),
            is_cached: false,
            is_healthy: true,
        })
        .collect();
    rank_chapter_candidates(candidates, speed)
        .into_iter()
        .next()
        .map(|c| c.source)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chapter(source: &str, number: &str) -> Chapter {
        Chapter {
            source: SourceId(source.to_string()),
            native_id: number.to_string(),
            title: String::new(),
            number: number.to_string(),
            updated_at: None,
            url: None,
        }
    }

    fn list(source: &str, numbers: &[&str]) -> SourceChapterList {
        SourceChapterList {
            source: SourceId(source.to_string()),
            handle: format!("{}:id", source),
            chapters: numbers.iter().map(|n| chapter(source, n)).collect(),
            manga: None,
        }
    }

    #[test]
    fn merge_metadata_mengisi_field_kosong_primary_dari_sumber_lain() {
        use crate::model::Manga;
        // Slice `others` SUDAH urut SOURCE_PRIORITY: komiku menang atas
        // kiryuu untuk field yang sama. Field yang sudah terisi primary tidak
        // ditimpa; identitas tetap milik primary.
        let mut primary = Manga::new(SourceId::from("komikindo"), "abc", "Judul");
        primary.rating = Some("8.6".to_string());
        let mut komiku = Manga::new(SourceId::from("komiku"), "1", "Judul");
        komiku.synopsis = Some("sinopsis komiku".into());
        komiku.author = Some("Penulis A".into());
        komiku.genres = vec!["Action".into(), "Fantasy".into()];
        let mut kiryuu = Manga::new(SourceId::from("kiryuu"), "k", "Judul");
        kiryuu.synopsis = Some("sinopsis kiryuu".into());
        let merged = merge_manga_metadata(&primary, &[&komiku, &kiryuu]);
        assert_eq!(merged.synopsis.as_deref(), Some("sinopsis komiku"));
        assert_eq!(merged.author.as_deref(), Some("Penulis A"));
        assert_eq!(merged.genres, vec!["Action".to_string(), "Fantasy".into()]);
        assert_eq!(
            merged.rating.as_deref(),
            Some("8.6"),
            "rating primary dipertahankan"
        );
        assert_eq!(merged.source.as_str(), "komikindo");
        assert_eq!(merged.native_id, "abc");
    }

    #[test]
    fn merge_metadata_tanpa_sumber_lain_tetap_primary() {
        use crate::model::Manga;
        let mut primary = Manga::new(SourceId::from("kiryuu"), "k", "Judul");
        primary.synopsis = Some("sin".into());
        let merged = merge_manga_metadata(&primary, &[]);
        assert_eq!(merged.synopsis.as_deref(), Some("sin"));
    }

    #[test]
    fn pilih_max_numerik_di_antara_sumber_v() {
        // komiku max 90, shinigami 91 -> shinigami.
        let lists = vec![
            list("komiku", &["1", "90"]),
            list("shinigami", &["10", "91"]),
        ];
        let got = pick_representative_source(&lists);
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("shinigami"));
    }

    #[test]
    fn tie_sumber_prioritas_lebi_tinggi() {
        // Dua sumber sama2 91 -> komiku (prioritas lebih tinggi daripada shinigami).
        let lists = vec![list("shinigami", &["91"]), list("komiku", &["91"])];
        let got = pick_representative_source(&lists);
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("komiku"));
    }

    #[test]
    fn extra_diabaikan() {
        // extra 179.5 (label non-numerik) di satu sumber + main 90 di sumber lain
        // -> pilih yang 90 (extra diabaikan).
        let lists = vec![list("komiku", &["90"]), list("shinigami", &["extra 179.5"])];
        let got = pick_representative_source(&lists);
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("komiku"));
    }

    #[test]
    fn semua_non_numerik_none() {
        let lists = vec![
            list("komiku", &["extra", "prologue"]),
            list("shinigami", &["specials"]),
        ];
        assert_eq!(pick_representative_source(&lists), None);
    }

    #[test]
    fn tie_desimal_angka_menjadi() {
        // 179.6 vs 179.60 dianggap sama -> tie-break prioritas -> kiryuu lebih tinggi.
        let lists = vec![list("komiku", &["179.60"]), list("kiryuu", &["179.6"])];
        let got = pick_representative_source(&lists);
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("komiku"));
    }

    #[test]
    fn seratus_mengalahkan_sembilan_puluh_sembil() {
        let lists = vec![list("komiku", &["99"]), list("mangaku", &["100"])];
        let got = pick_representative_source(&lists);
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("mangaku"));
    }

    fn speed_oracle(map: &[(&str, u64, bool)]) -> crate::speed::SourceSpeedOracle {
        let map: Vec<(String, crate::speed::SourceSpeed)> = map
            .iter()
            .map(|(s, ms, bad)| {
                (
                    (*s).to_string(),
                    crate::speed::SourceSpeed {
                        ewma_ms: *ms,
                        unhealthy: *bad,
                    },
                )
            })
            .collect();
        std::sync::Arc::new(move |s: &str| map.iter().find(|(k, _)| k == s).map(|(_, v)| *v))
    }

    #[test]
    fn ceiling_mengalahkan_sumber_lebih_cepat() {
        // komiku lebih cepat (100 ms) tapi ceiling 90; shinigami ceiling 91.
        let o = speed_oracle(&[("komiku", 100, false), ("shinigami", 900, false)]);
        let lists = vec![
            list("komiku", &["1", "90"]),
            list("shinigami", &["1", "91"]),
        ];
        let got = pick_representative_source_ranked(&lists, Some(&o));
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("shinigami"));
    }

    #[test]
    fn tie_ceiling_pilih_paling_cepat_dan_skip_unhealthy() {
        // Semua ceiling 91. komiku prioritas tertinggi tapi 1200 ms & sehat;
        // shinigami 900 ms sehat -> shinigami menang; kiryuu 50 ms tapi
        // unhealthy -> tidak boleh menang.
        let o = speed_oracle(&[
            ("komiku", 1200, false),
            ("shinigami", 900, false),
            ("kiryuu", 50, true),
        ]);
        let lists = vec![
            list("komiku", &["91"]),
            list("shinigami", &["91"]),
            list("kiryuu", &["91"]),
        ];
        let got = pick_representative_source_ranked(&lists, Some(&o));
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("shinigami"));
    }

    #[test]
    fn tie_ceiling_tanpa_oracle_pakai_prioritas_statis() {
        let lists = vec![list("shinigami", &["91"]), list("komiku", &["91"])];
        assert_eq!(
            pick_representative_source_ranked(&lists, None)
                .as_ref()
                .map(SourceId::as_str),
            Some("komiku")
        );
    }

    #[test]
    fn spike_chapter_bogus_tidak_hijack_representative_source() {
        let lists = vec![
            list("lumos", &["26596", "275"]),
            list("komiku", &["279", "280"]),
        ];
        // Lumos turun ke 275 (non-outlier terbaik), sehingga 280 menang.
        let got = pick_representative_source_ranked(&lists, None);
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("komiku"));
    }

    #[test]
    fn spike_chapter_bogus_semua_chapter_dibuang() {
        let lists = vec![list("lumos", &["27000", "26596"]), list("komiku", &["280"])];
        let got = pick_representative_source_ranked(&lists, None);
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("komiku"));
    }

    #[test]
    fn seri_panjang_wajar_tetap_memilih_ceiling_terbesar() {
        let lists = vec![list("komiku", &["3850"]), list("lumos", &["3862"])];
        let got = pick_representative_source_ranked(&lists, None);
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("lumos"));
    }

    #[test]
    fn sumber_tunggal_dengan_spike_tetap_dipilih() {
        let lists = vec![list("lumos", &["26596", "275"])];
        let got = pick_representative_source_ranked(&lists, None);
        assert_eq!(got.as_ref().map(SourceId::as_str), Some("lumos"));
    }

    fn candidate<'a>(
        source: &str,
        ceiling: Option<&'a str>,
        cached: bool,
        healthy: bool,
    ) -> ChapterCandidate<'a> {
        ChapterCandidate {
            source: SourceId(source.to_string()),
            effective_ceiling: ceiling,
            is_cached: cached,
            is_healthy: healthy,
        }
    }

    fn ranked_sources(
        candidates: Vec<ChapterCandidate<'_>>,
        oracle: Option<&crate::speed::SourceSpeedOracle>,
    ) -> Vec<String> {
        rank_chapter_candidates(candidates, oracle)
            .into_iter()
            .map(|c| c.source.as_str().to_string())
            .collect()
    }

    #[test]
    fn cached_mengalahkan_uncached_walaupun_unhealthy_rendah_dan_lambat() {
        // Priority 1: cache (!refresh) menang mutlak — tidak usah fetch ulang.
        let o = speed_oracle(&[
            ("komiku", 2000, false), // uncached, ceiling 999, sangat cepat? tidak: lambat
            ("shinigami", 50, true), // cached, unhealthy, ceiling 12
            ("mangaku", 10, false),  // uncached, ceiling 500, paling cepat
        ]);
        let ranked = ranked_sources(
            vec![
                candidate("komiku", Some("999"), false, true),
                candidate("shinigami", Some("12"), true, false),
                candidate("mangaku", Some("500"), false, true),
            ],
            Some(&o),
        );
        assert_eq!(ranked, vec!["shinigami", "komiku", "mangaku"]);
    }

    #[test]
    fn beberapa_cached_ditie_break_ceiling_lalu_kecepatan() {
        // Dua sumber cached: ceiling lebih tinggi menang; kalau sama, rank
        // kecepatan (sehat-terukur < belum-terukur < unhealthy, lalu ewma).
        let o = speed_oracle(&[
            ("shinigami", 200, false),
            ("komiku", 900, false),
            ("kiryuu", 10, true),
            ("mangaku", 50, false),
        ]);
        let ranked = ranked_sources(
            vec![
                candidate("komiku", Some("300"), true, true),
                candidate("shinigami", Some("301"), true, true),
                candidate("kiryuu", Some("302"), true, false),
                candidate("mangaku", Some("300"), true, true),
            ],
            Some(&o),
        );
        // kiryuu dibuang lebih dulu oleh is_healthy (meski ceiling 302 dan
        // ewma 10 ms): di dalam cached, sehat tetap diprioritaskan.
        assert_eq!(ranked, vec!["shinigami", "mangaku", "komiku", "kiryuu"]);

        // Ceiling sama: sehat-terukur lebih cepat menang; unhealthy terakhir.
        let ranked = ranked_sources(
            vec![
                candidate("komiku", Some("100"), true, true), // 900 ms
                candidate("shinigami", Some("100"), true, true), // 200 ms
                candidate("kiryuu", Some("100"), true, false), // unhealthy
            ],
            Some(&o),
        );
        assert_eq!(ranked, vec!["shinigami", "komiku", "kiryuu"]);
    }

    #[test]
    fn cache_miss_ceiling_tinggi_mengalahkan_sumber_cepat() {
        // Priority 2: ceiling mutlak; tidak ada hysteresis 150ms/25%.
        let o = speed_oracle(&[("komiku", 10, false), ("shinigami", 5000, false)]);
        let ranked = ranked_sources(
            vec![
                candidate("komiku", Some("90"), false, true),
                candidate("shinigami", Some("91"), false, true),
            ],
            Some(&o),
        );
        assert_eq!(ranked, vec!["shinigami", "komiku"]);
    }

    #[test]
    fn cache_miss_ceiling_sama_pilih_tercepat_dan_turunkan_unhealthy() {
        // Priority 3: speed rank murni tie-breaker; unhealthy di bawah sehat.
        let o = speed_oracle(&[
            ("komiku", 1200, false),
            ("shinigami", 900, false),
            ("kiryuu", 50, true),
            ("mangaku", 200, false),
        ]);
        let ranked = ranked_sources(
            vec![
                candidate("komiku", Some("91"), false, true),
                candidate("shinigami", Some("91"), false, true),
                candidate("kiryuu", Some("91"), false, false),
                candidate("mangaku", Some("91"), false, true),
            ],
            Some(&o),
        );
        assert_eq!(ranked, vec!["mangaku", "shinigami", "komiku", "kiryuu"]);

        // Tanpa oracle: semua belum-terukur -> SOURCE_PRIORITY yang menentukan.
        let ranked = ranked_sources(
            vec![
                candidate("shinigami", Some("91"), false, true),
                candidate("komiku", Some("91"), false, true),
            ],
            None,
        );
        assert_eq!(ranked, vec!["komiku", "shinigami"]);
    }

    #[test]
    fn effective_source_ceilings_meredam_spike_outlier() {
        // Sumber lumos mengaku 26596 sementara yang lain ~280: spike dibuang,
        // memakai chapter non-outlier tertingginya (275).
        let lists = vec![
            list("lumos", &["26596", "275"]),
            list("komiku", &["279", "280"]),
        ];
        let ceilings = effective_source_ceilings(&lists);
        assert_eq!(
            ceilings
                .iter()
                .map(|(s, c)| (s.as_str(), *c))
                .collect::<Vec<_>>(),
            vec![("lumos", "275"), ("komiku", "280")]
        );
        // Semua chapter outlier -> sumber dibuang dari kandidat.
        let lists = vec![list("lumos", &["27000", "26596"]), list("komiku", &["280"])];
        let ceilings = effective_source_ceilings(&lists);
        assert_eq!(
            ceilings
                .iter()
                .map(|(s, c)| (s.as_str(), *c))
                .collect::<Vec<_>>(),
            vec![("komiku", "280")]
        );
        // Seri panjang wajar tidak kena guard meski selisih puluhan episode.
        let lists = vec![list("komiku", &["3850"]), list("lumos", &["3862"])];
        let ceilings = effective_source_ceilings(&lists);
        assert_eq!(ceilings[1].1, "3862");
    }

    #[test]
    fn ceil_none_terakhir_dan_tie_ceiling_desimal_memakai_speed() {
        // 179.6 == 179.60 secara cmp_chapter_number; yang lebih cepat menang.
        // Sumber tanpa chapter numerik (None) selalu terakhir.
        let o = speed_oracle(&[("komiku", 800, false), ("kiryuu", 100, false)]);
        let ranked = ranked_sources(
            vec![
                candidate("komiku", Some("179.60"), false, true),
                candidate("kiryuu", Some("179.6"), false, true),
                candidate("shinigami", None, false, true),
            ],
            Some(&o),
        );
        assert_eq!(ranked, vec!["kiryuu", "komiku", "shinigami"]);
    }
}
