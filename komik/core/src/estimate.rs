//! Estimasi ritme rilis chapter per sumber & sumber tercepat — MURNI
//! (tanpa I/O, tanpa jam sistem).
//!
//! Input: daftar chapter PER SUMBER `(nomor, updated_at epoch millis)` —
//! bentuk sama dengan peta per-sumber cache union `series-union:{title_key}`
//! di [`crate::aggregator::Aggregator::collect_series_across_sources`].
//! Keluaran: ritme rilis tiap sumber (median interval) + siapa sumber
//! TERCEPAT untuk chapter yang dipegang >= 2 sumber, lengkap dengan estimasi
//! chapter berikutnya. Semua `Option`, tidak pernah panic.
//!
//! Kualitas timestamp per sumber (kontrak adapter):
//! - komiku/komikindo: hasil parse string relatif (mutlak, layak pakai).
//! - shinigami: ISO eksak.
//! - mangaku: `created_at`.
//! - kiryuu: SELALU `None` — tetap terdaftar, tapi tanpa median/estimasi.
use crate::model::{chapter_number_key, SOURCE_PRIORITY};
use crate::union::cmp_chapter_number;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Batas sampel interval untuk median: 10 interval TERAKHIR (chapter paling
/// baru paling mewakili ritme rilis sekarang).
const MAX_INTERVAL_SAMPLES: usize = 10;

/// Batas kewajaran median interval: di bawah 1 jam, jeda antar chapter adalah
/// artefak upload massal/backfill sumber mirror (terverifikasi live kiryuu:
/// ch.179.6 & 179.5 tercatat 11 detik bedanya) — BUKAN ritme rilis. Median di
/// bawah ambang ini disupresi (`last_chapter` tetap dilaporkan). Berlaku
/// seragam semua sumber agar UI estimasi konsisten.
const MIN_PLAUSIBLE_INTERVAL_MS: i64 = 60 * 60 * 1000;

/// Chapter berlabel satu sumber: (nomor, updated_at epoch millis).
pub type ChapterStamps = Vec<(String, Option<i64>)>;
/// Daftar chapter PER SUMBER: (id sumber, daftar chapter-nya) — bentuk sama
/// dengan isi cache union `series-union:{title_key}`.
pub type PerSourceChapters = [(String, ChapterStamps)];

/// Chapter terakhir yang ber-stempel waktu di satu sumber.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EstimateChapter {
    /// Nomor tampilan mentah (mis. "179.6", "09") — apa adanya dari sumber.
    pub number: String,
    /// Epoch millis rilis chapter itu.
    pub updated_at: i64,
}

/// Estimasi ritme rilis SATU sumber: median interval rilis terakhir + estimasi
/// waktu chapter berikutnya (`last_chapter.updated_at + median_interval_ms`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceReleaseEstimate {
    /// Id sumber (mis. "komiku").
    pub source: String,
    /// Chapter TERBARU yang ber-stempel waktu. `None` kalau sumber itu tak
    /// expose timestamp sama sekali (mis. kiryuu).
    pub last_chapter: Option<EstimateChapter>,
    /// Median dari sampel interval positif antar chapter ber-stempel
    /// berurutan (maks. 10 terakhir). `None` kalau < 2 stempel ATAU median
    /// di bawah [`MIN_PLAUSIBLE_INTERVAL_MS`] (artefak upload massal).
    pub median_interval_ms: Option<i64>,
    /// Jumlah interval yang dipakai untuk median.
    pub samples: usize,
    /// `last_chapter.updated_at + median_interval_ms`; hanya terisi kalau
    /// keduanya ada. Epoch millis.
    pub next_chapter_estimate_at: Option<i64>,
}

/// Sumber tercepat: yang duluan menerbitkan chapter yang dipegang >= 2 sumber.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FastestSource {
    /// Id sumber tercepat.
    pub source: String,
    /// Nomor chapter acuan (label mentah milik sumber tercepat).
    pub chapter_number: String,
    /// Keunggulan waktu pemenang di nomor acuan, dalam millis (selalu >= 0):
    /// timestamp publisher kedua-tercepat dikurangi timestamp pemenang.
    /// `None` pada jalur fallback (nomor terbaru global cuma dipegang satu
    /// sumber).
    pub lead_ms: Option<i64>,
    /// Historis: rata-rata lead sumber ini atas SEMUA nomor bersama yang
    /// DIA menangkan. `None` kalau tak pernah menang.
    pub avg_lead_ms: Option<i64>,
    /// Jumlah nomor yang dipakai untuk `avg_lead_ms`.
    pub samples: usize,
    /// Estimasi chapter berikutnya milik sumber ini sendiri (penerusan dari
    /// [`SourceReleaseEstimate::next_chapter_estimate_at`]); `None` kalau tak
    /// tersedia.
    pub next_chapter_estimate_at: Option<i64>,
}

/// Hasil estimasi rilis untuk satu series: ritme per sumber + sumber tercepat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct ReleaseEstimates {
    /// Satu entri per sumber yang punya >= 1 chapter (urut
    /// [`SOURCE_PRIORITY`] dulu, sisanya nama). Sumber tanpa timestamp tetap
    /// terdaftar (tanpa median/estimasi).
    pub sources: Vec<SourceReleaseEstimate>,
    /// Sumber tercepat. `None` kalau tak bisa ditentukan: < 2 sumber
    /// ber-stempel, atau tak ada nomor chapter yang dipegang >= 2 sumber.
    pub fastest: Option<FastestSource>,
}

/// Hitung estimasi rilis dari daftar chapter per sumber.
///
/// Murni: tanpa I/O, tanpa `now`. Input tidak harus terurut; timestamp `None`
/// atau <= 0 dianggap "tanpa stempel" untuk matematika interval, tapi tetap
/// sah untuk urutan. Semua aritmetika pakai saturasi (anti overflow/panic).
pub fn compute_release_estimates(per_source: &PerSourceChapters) -> ReleaseEstimates {
    // Sumber tanpa chapter sama sekali tidak terdaftar (sumber yang punya
    // chapter tapi tanpa timestamp — mis. kiryuu — tetap terdaftar).
    let mut sources: Vec<SourceReleaseEstimate> = per_source
        .iter()
        .filter(|(_, chapters)| !chapters.is_empty())
        .map(|(source, chapters)| source_estimate(source, chapters))
        .collect();
    // Urutan keluaran: SOURCE_PRIORITY dulu, sisanya nama sumber (stabil).
    sources.sort_by(|a, b| {
        source_rank(&a.source)
            .cmp(&source_rank(&b.source))
            .then_with(|| a.source.cmp(&b.source))
    });

    let races = key_races(per_source);
    let fastest = pick_fastest(per_source, &races, &sources);
    ReleaseEstimates { sources, fastest }
}

/// Peringkat sumber untuk urutan keluaran & tie-break: index di
/// [`SOURCE_PRIORITY`]; sumber di luar daftar diurutkan paling belakang.
fn source_rank(source: &str) -> usize {
    SOURCE_PRIORITY
        .iter()
        .position(|s| *s == source)
        .unwrap_or(SOURCE_PRIORITY.len())
}

/// Estimasi ritme SATU sumber dari daftar chapter-nya.
fn source_estimate(source: &str, chapters: &[(String, Option<i64>)]) -> SourceReleaseEstimate {
    // Chapter ber-stempel, urut ASC berdasarkan timestamp. Sort stabil: tie
    // mempertahankan urutan input (biasanya terbaru-dulu).
    let mut dated: Vec<(i64, &str)> = chapters
        .iter()
        .filter_map(|(number, ts)| ts.map(|t| (t, number.as_str())))
        .collect();
    dated.sort_by_key(|(ts, _)| *ts);

    // Chapter terakhir = stempel TERBESAR; kalau ada seri (tie timestamp),
    // pilih yang PERTAMA di input (adapter melist terbaru-dulu, jadi entri
    // pertama = chapter terbaru versi sumber itu sendiri).
    let last_chapter = dated
        .last()
        .and_then(|(max_ts, _)| dated.iter().find(|(ts, _)| ts == max_ts))
        .map(|(ts, number)| EstimateChapter {
            number: (*number).to_string(),
            updated_at: *ts,
        });

    // Rantai interval: hanya timestamp > 0 (0/negatif diperlakukan tidak ada
    // untuk matematika interval, tapi tetap sah untuk urutan/last_chapter).
    let stamps: Vec<i64> = dated
        .iter()
        .map(|(ts, _)| *ts)
        .filter(|ts| *ts > 0)
        .collect();
    let mut intervals: Vec<i64> = stamps
        .windows(2)
        .map(|w| w[1].saturating_sub(w[0]))
        .filter(|d| *d > 0)
        .collect();
    if intervals.len() > MAX_INTERVAL_SAMPLES {
        intervals = intervals.split_off(intervals.len() - MAX_INTERVAL_SAMPLES);
    }
    // Median di bawah ambang kewajaran = artefak upload massal, bukan ritme
    // rilis — supresi (lihat `MIN_PLAUSIBLE_INTERVAL_MS`).
    let median_interval_ms = median(&intervals).filter(|m| *m >= MIN_PLAUSIBLE_INTERVAL_MS);

    let next_chapter_estimate_at = match (&last_chapter, median_interval_ms) {
        (Some(last), Some(median)) => Some(last.updated_at.saturating_add(median)),
        _ => None,
    };

    SourceReleaseEstimate {
        source: source.to_string(),
        last_chapter,
        median_interval_ms,
        samples: intervals.len(),
        next_chapter_estimate_at,
    }
}

/// Median: ganjil = nilai tengah; genap = rata-rata dua nilai tengah
/// (saturasi, tanpa panic).
fn median(values: &[i64]) -> Option<i64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted: Vec<i64> = values.to_vec();
    sorted.sort_unstable();
    let mid = sorted.len() / 2;
    Some(if sorted.len() % 2 == 1 {
        sorted[mid]
    } else {
        sorted[mid - 1].saturating_add(sorted[mid]) / 2
    })
}

/// Rata-rata lead (saturasi); `None` kalau tak ada sampel.
fn avg_lead(values: &[i64]) -> Option<i64> {
    if values.is_empty() {
        return None;
    }
    let sum = values.iter().fold(0i64, |acc, v| acc.saturating_add(*v));
    Some(sum / values.len() as i64)
}

/// Pacuan satu kunci nomor chapter antar sumber: siapa yang duluan, dan
/// berapa lead-nya ke publisher kedua-tercepat.
struct KeyRace<'a> {
    /// Kunci nomor ternormalisasi [`chapter_number_key`] ("179", "1.1", "extra").
    key: String,
    /// Sumber tercepat untuk kunci ini: (sumber, timestamp, label nomor mentah).
    earliest: (&'a str, i64, &'a str),
    /// Publisher kedua-tercepat (kunci ini pasti dipegang >= 2 sumber).
    second: (&'a str, i64, &'a str),
}

/// Kumpulkan pacuan untuk setiap kunci nomor yang dipegang >= 2 SUMBER BEDA
/// (dengan timestamp). Timestamp `None` tidak ikut. Per sumber, timestamp
/// TERKECIL untuk kunci itu yang diadu (satu sumber bisa punya beberapa
/// chapter berkunci sama, mis. "04" dan "4").
fn key_races<'a>(per_source: &'a PerSourceChapters) -> Vec<KeyRace<'a>> {
    // kunci -> (sumber -> (timestamp terkecil, label nomor di stempel itu)).
    // Kunci milik String lokal; holder meminjam dari input.
    let mut by_key: BTreeMap<String, BTreeMap<&'a str, (i64, &'a str)>> = BTreeMap::new();
    for (source, chapters) in per_source {
        for (number, ts) in chapters {
            let Some(ts) = ts else { continue };
            let key = chapter_number_key(number);
            let entry = by_key
                .entry(key)
                .or_default()
                .entry(source.as_str())
                .or_insert((*ts, number.as_str()));
            if *ts < entry.0 {
                *entry = (*ts, number.as_str());
            }
        }
    }

    by_key
        .into_iter()
        .filter(|(_, holders)| holders.len() >= 2)
        .map(|(key, holders)| {
            // Urut: timestamp naik; tie-break urutan prioritas sumber lalu nama.
            let mut ranked: Vec<(&str, (i64, &str))> = holders.into_iter().collect();
            ranked.sort_by(|a, b| {
                a.1
                    .0
                    .cmp(&b.1 .0)
                    .then_with(|| source_rank(a.0).cmp(&source_rank(b.0)))
                    .then_with(|| a.0.cmp(b.0))
            });
            KeyRace {
                key,
                earliest: (ranked[0].0, ranked[0].1 .0, ranked[0].1 .1),
                second: (ranked[1].0, ranked[1].1 .0, ranked[1].1 .1),
            }
        })
        .collect()
}

/// Pilih sumber tercepat (lihat [`ReleaseEstimates::fastest`]).
fn pick_fastest<'a>(
    per_source: &'a PerSourceChapters,
    races: &[KeyRace<'a>],
    estimates: &[SourceReleaseEstimate],
) -> Option<FastestSource> {
    if races.is_empty() {
        // < 2 sumber ber-stempel, atau tak ada nomor yang dipegang >= 2 sumber.
        return None;
    }

    // Lead pemenang tiap nomor bersama, dikelompokkan per sumber pemenang.
    // Lead = keunggulan waktu (selalu >= 0): timestamp publisher kedua dikurangi
    // timestamp pemenang — pemenang selalu ber-stempel LEBIH AWAL.
    let mut leads: BTreeMap<&str, Vec<i64>> = BTreeMap::new();
    for race in races {
        let lead = race.second.1.saturating_sub(race.earliest.1);
        leads.entry(race.earliest.0).or_default().push(lead);
    }

    // Kunci nomor TERBARU global (semua kunci ber-stempel, numerik menang atas
    // label bekas menurut `cmp_chapter_number`).
    let latest_key = per_source
        .iter()
        .flat_map(|(_, chapters)| chapters.iter())
        .filter_map(|(number, ts)| ts.map(|_| chapter_number_key(number)))
        .max_by(|a, b| cmp_chapter_number(a, b));

    // Kunci terbaru global dipegang >= 2 sumber -> pemenangnya = tercepat.
    if let Some(race) = latest_key
        .as_deref()
        .and_then(|k| races.iter().find(|r| r.key == k))
    {
        let (source, _, label) = race.earliest;
        let own_leads = leads.get(source);
        return Some(FastestSource {
            source: source.to_string(),
            chapter_number: label.to_string(),
            lead_ms: Some(race.second.1.saturating_sub(race.earliest.1)),
            avg_lead_ms: avg_lead(own_leads.map_or(&[][..], Vec::as_slice)),
            samples: own_leads.map_or(0, Vec::len),
            next_chapter_estimate_at: estimates_next_of(estimates, source),
        });
    }

    // Fallback: nomor terbaru global cuma dipegang SATU sumber. Pilih sumber
    // dengan rata-rata lead terbesar (>= 1 sampel): yang biasanya duluan.
    let best = leads.iter().max_by(|(sa, la), (sb, lb)| {
        let (va, vb) = (avg_lead(la), avg_lead(lb));
        va.cmp(&vb)
            // Tie: sumber prioritas lebih tinggi duluan, lalu nama.
            .then_with(|| source_rank(sb).cmp(&source_rank(sa)))
    })?;
    let (source, own_leads) = best;
    Some(FastestSource {
        source: source.to_string(),
        // Nomor acuan = chapter terakhir sumber ini (nomor terbaru global
        // bukan miliknya, jadi tak ada lead tunggal yang bisa dilaporkan).
        chapter_number: estimates_last_number(estimates, source),
        lead_ms: None,
        avg_lead_ms: avg_lead(own_leads),
        samples: own_leads.len(),
        next_chapter_estimate_at: estimates_next_of(estimates, source),
    })
}

/// Cari estimasi next-chapter milik satu sumber dari daftar estimasi yang
/// sudah dihitung.
fn estimates_next_of(estimates: &[SourceReleaseEstimate], source: &str) -> Option<i64> {
    estimates
        .iter()
        .find(|e| e.source == source)
        .and_then(|e| e.next_chapter_estimate_at)
}

/// Label nomor chapter TERBARU (ber-stempel) milik satu sumber.
fn estimates_last_number(estimates: &[SourceReleaseEstimate], source: &str) -> String {
    estimates
        .iter()
        .find(|e| e.source == source)
        .and_then(|e| e.last_chapter.as_ref())
        .map(|c| c.number.clone())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINGGU: i64 = 7 * 24 * 60 * 60 * 1000; // seminggu, millis
    const JAM: i64 = 60 * 60 * 1000; // satu jam, millis

    /// Bangun input per-sumber: (nomor, updated_at).
    fn ch(nomor: &str, ts: Option<i64>) -> (String, Option<i64>) {
        (nomor.to_string(), ts)
    }

    #[test]
    fn ritme_mingguan_menghasilkan_median_seminggu() {
        // 11 chapter, jeda 1 minggu antar chapter; input TERBARU-DULU (kontrak
        // adapter) — fungsi harus menormalkan sendiri.
        let mut chapters: Vec<(String, Option<i64>)> = Vec::new();
        for i in (0..11).rev() {
            chapters.push(ch(&format!("{}", i + 1), Some(1_700_000_000_000 + i as i64 * MINGGU)));
        }
        let out = compute_release_estimates(&[("komiku".into(), chapters)]);
        assert_eq!(out.sources.len(), 1);
        let est = &out.sources[0];
        let last_ts = 1_700_000_000_000 + 10 * MINGGU;
        assert_eq!(est.source, "komiku");
        assert_eq!(
            est.last_chapter,
            Some(EstimateChapter {
                number: "11".into(),
                updated_at: last_ts
            })
        );
        // 10 interval (tepat di batas sampel), semua 1 minggu -> median 1
        // minggu, estimasi berikutnya = stempel terakhir + 1 minggu.
        assert_eq!(est.median_interval_ms, Some(MINGGU));
        assert_eq!(est.samples, 10);
        assert_eq!(est.next_chapter_estimate_at, Some(last_ts + MINGGU));
    }

    #[test]
    fn median_genap_adalah_rata_dua_tengah() {
        // Interval: 10, 20, 30, 70 jam -> dua tengah 20 & 30 -> 25 jam.
        // (Skala jam, bukan ms: median di bawah 1 jam dianggap artefak upload
        // massal dan disupresi — lihat MIN_PLAUSIBLE_INTERVAL_MS.)
        let base = 1_000 * JAM;
        let chapters = vec![
            ch("5", Some(base + 130 * JAM)),
            ch("4", Some(base + 60 * JAM)),
            ch("3", Some(base + 30 * JAM)),
            ch("2", Some(base + 10 * JAM)),
            ch("1", Some(base)),
        ];
        let out = compute_release_estimates(&[("komiku".into(), chapters)]);
        assert_eq!(out.sources[0].median_interval_ms, Some(25 * JAM));
        assert_eq!(out.sources[0].samples, 4);
    }

    #[test]
    fn kiryuu_tanpa_timestamp_tetap_tampil_tanpa_median() {
        let out = compute_release_estimates(&[
            ("komiku".into(), vec![ch("9", Some(5_000)), ch("8", Some(2_000))]),
            (
                "kiryuu".into(),
                vec![ch("9", None), ch("8", None)],
            ),
        ]);
        // Urutan SOURCE_PRIORITY: komiku dulu, kiryuu sesudahnya.
        assert_eq!(out.sources[0].source, "komiku");
        assert_eq!(out.sources[1].source, "kiryuu");
        let kiryuu = &out.sources[1];
        assert_eq!(kiryuu.last_chapter, None);
        assert_eq!(kiryuu.median_interval_ms, None);
        assert_eq!(kiryuu.samples, 0);
        assert_eq!(kiryuu.next_chapter_estimate_at, None);
    }

    #[test]
    fn input_acak_dinormalkan_urut_naik() {
        let chapters = vec![
            ch("3", Some(9 * JAM)),
            ch("1", Some(1 * JAM)),
            ch("2", Some(5 * JAM)),
        ];
        let out = compute_release_estimates(&[("shinigami".into(), chapters)]);
        let est = &out.sources[0];
        assert_eq!(
            est.last_chapter,
            Some(EstimateChapter {
                number: "3".into(),
                updated_at: 9 * JAM
            })
        );
        // Interval: 4 jam lalu 4 jam.
        assert_eq!(est.median_interval_ms, Some(4 * JAM));
        assert_eq!(est.next_chapter_estimate_at, Some(13 * JAM));
    }

    #[test]
    fn interval_nol_negatif_dan_timestamp_nol_dibuang() {
        // Timestamp 0 & duplikat dianggap tak ada untuk rantai interval.
        let chapters = vec![
            ch("6", Some(10 * JAM)),
            ch("5", Some(10 * JAM)), // duplikat -> interval 0, dibuang
            ch("4", Some(0)),        // 0/negatif -> tak masuk rantai interval
            ch("3", Some(8 * JAM)),
            ch("2", Some(6 * JAM)),
            ch("1", Some(2 * JAM)),
        ];
        let out = compute_release_estimates(&[("mangaku".into(), chapters)]);
        let est = &out.sources[0];
        // Interval sah: 2 jam, 2 jam, 2 jam (rantai 2,6,8,10 jam).
        assert_eq!(est.median_interval_ms, Some(2 * JAM));
        assert_eq!(est.samples, 3);
        // last_chapter tetap chapter ber-stempel terbesar.
        assert_eq!(
            est.last_chapter,
            Some(EstimateChapter {
                number: "6".into(),
                updated_at: 10 * JAM
            })
        );
    }

    #[test]
    fn median_hanya_pakai_10_interval_terakhir() {
        // 15 chapter -> 14 interval; hanya 10 terakhir yang dihitung.
        let mut chapters: Vec<(String, Option<i64>)> = Vec::new();
        for i in (0..15).rev() {
            // Interval 1 jam semua.
            chapters.push(ch(&format!("{}", i + 1), Some(1_000 * JAM + i as i64 * JAM)));
        }
        let out = compute_release_estimates(&[("komikindo".into(), chapters)]);
        let est = &out.sources[0];
        assert_eq!(est.samples, 10);
        assert_eq!(est.median_interval_ms, Some(JAM));
    }

    #[test]
    fn median_di_bawah_satu_jam_dianggap_artefak_upload() {
        // Mirror backfill: dua chapter berurutan tercatat berbeda DETIK
        // (upload massal) — median detik itu BUKAN ritme rilis: median &
        // estimasi disupresi, last_chapter tetap dilaporkan (kondisi live
        // kiryuu: 179.6 & 179.5 tercatat 11 detik bedanya).
        let out = compute_release_estimates(&[(
            "kiryuu".into(),
            vec![
                ch("179.2", Some(1_778_575_580_000)),
                ch("179.1", Some(1_778_575_557_000)), // 23 detik
                ch("179", Some(1_778_575_530_000)),   // 27 detik
            ],
        )]);
        let est = &out.sources[0];
        assert_eq!(
            est.last_chapter.as_ref().map(|c| c.number.as_str()),
            Some("179.2")
        );
        assert_eq!(
            est.median_interval_ms,
            None,
            "median <1 jam = artefak upload, disupresi"
        );
        assert_eq!(est.next_chapter_estimate_at, None);
        // samples tetap dilaporkan (transparansi data).
        assert_eq!(est.samples, 2);
    }

    #[test]
    fn tercepat_timestamp_terkecil_di_nomor_terbaru_bersama() {
        // "04" (komiku) vs "4" (shinigami) = nomor sama (kunci "4"). Shinigami
        // duluan 3 jam -> tercepat; nomor terbaru global "4" dipegang 2 sumber.
        let out = compute_release_estimates(&[
            (
                "komiku".into(),
                vec![ch("04", Some(10_000)), ch("03", Some(2_000))],
            ),
            (
                "shinigami".into(),
                vec![ch("4", Some(1_000)), ch("3", Some(500))],
            ),
        ]);
        let fastest = out.fastest.expect("harus ada pemenang");
        assert_eq!(fastest.source, "shinigami");
        // Label nomor acuan = milik sumber pemenang.
        assert_eq!(fastest.chapter_number, "4");
        assert_eq!(fastest.lead_ms, Some(9_000));
        // Shinigami menang 2 nomor bersama: "4" (lead 9_000) dan "3" (lead
        // 1_500) -> rata-rata (9_000 + 1_500) / 2 = 5_250.
        assert_eq!(fastest.avg_lead_ms, Some(5_250));
        assert_eq!(fastest.samples, 2);
    }

    #[test]
    fn fallback_rata_rata_lead_ketika_nomor_terbaru_eksklusif() {
        // Nomor terbaru global "11" cuma dipegang komiku; nomor bersama ada di
        // "10". Fallback: sumber dengan rata-rata lead terbesar.
        let out = compute_release_estimates(&[
            (
                "komiku".into(),
                vec![ch("11", Some(50_000)), ch("10", Some(20_000))],
            ),
            (
                "mangaku".into(),
                vec![ch("10", Some(30_000)), ch("9", Some(1_000))],
            ),
            (
                "shinigami".into(),
                vec![ch("10", Some(28_000))],
            ),
        ]);
        let fastest = out.fastest.expect("fallback tetap menghasilkan pemenang");
        // Pacuan "10": komiku 20_000 duluan; lead ke shinigami (28_000) = 8_000.
        // Komiku menang 1 nomor -> avg 8_000. Tidak ada pemenang lain.
        assert_eq!(fastest.source, "komiku");
        assert_eq!(fastest.avg_lead_ms, Some(8_000));
        assert_eq!(fastest.samples, 1);
        // Jalur fallback: lead tunggal tidak dilaporkan, nomor acuan = chapter
        // terakhir sumber pemenang.
        assert_eq!(fastest.lead_ms, None);
        assert_eq!(fastest.chapter_number, "11");
    }

    #[test]
    fn satu_sumber_tanpa_nomor_bersama_tanpa_tercepat() {
        let out = compute_release_estimates(&[
            ("komiku".into(), vec![ch("9", Some(5_000)), ch("8", Some(2_000))]),
        ]);
        assert_eq!(out.fastest, None);
    }

    #[test]
    fn dua_sumber_nomor_beda_tanpa_tercepat() {
        let out = compute_release_estimates(&[
            ("komiku".into(), vec![ch("9", Some(5_000))]),
            ("kiryuu".into(), vec![ch("9", None)]),
            ("mangaku".into(), vec![ch("8", Some(3_000))]),
        ]);
        // Tidak ada kunci yang dipegang >= 2 sumber ber-stempel.
        assert_eq!(out.fastest, None);
    }

    #[test]
    fn kunci_nomor_chapter_dipakai_untuk_gruping() {
        // "179.60" (komiku) vs "179.6" (mangaku) = kunci sama.
        let out = compute_release_estimates(&[
            ("komiku".into(), vec![ch("179.60", Some(10_000))]),
            ("mangaku".into(), vec![ch("179.6", Some(4_000))]),
        ]);
        let fastest = out.fastest.expect("kunci sama harus diadu");
        assert_eq!(fastest.source, "mangaku");
        assert_eq!(fastest.chapter_number, "179.6");
        assert_eq!(fastest.lead_ms, Some(6_000));
    }

    #[test]
    fn urutan_sumber_prioritas_dulu_sisanya_nama() {
        let out = compute_release_estimates(&[
            ("zzz".into(), vec![ch("1", Some(100))]),
            ("komikindo".into(), vec![ch("1", Some(100))]),
            ("komiku".into(), vec![ch("1", Some(100))]),
            ("mangaku".into(), vec![ch("1", Some(100))]),
        ]);
        let urutan: Vec<&str> = out.sources.iter().map(|s| s.source.as_str()).collect();
        assert_eq!(urutan, vec!["komiku", "mangaku", "komikindo", "zzz"]);
    }

    #[test]
    fn next_estimasi_tercepat_meneruskan_estimasi_sumbernya() {
        // Shinigami tercepat di nomor bersama; next_chapter_estimate_at
        // meneruskan estimasi sumber itu sendiri.
        let out = compute_release_estimates(&[
            ("komiku".into(), vec![ch("9", Some(20 * JAM))]),
            (
                "shinigami".into(),
                vec![ch("9", Some(1 * JAM)), ch("8", Some(9 * JAM))],
            ),
        ]);
        let fastest = out.fastest.expect("shinigami duluan di nomor 9");
        assert_eq!(fastest.source, "shinigami");
        // Shinigami: 1 jam -> 9 jam, interval 8 jam, median 8 jam,
        // next = 9 jam + 8 jam = 17 jam.
        assert_eq!(fastest.next_chapter_estimate_at, Some(17 * JAM));
    }
}
