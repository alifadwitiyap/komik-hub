//! Latensi sumber & kebijakan routing chapter tercepat.
//!
//! Modul ini sengaja murni (tanpa I/O): oracle disuntikkan oleh pemanggil
//! sebagai closure, jadi inti tidak pernah bicara jaringan. digging state
//! (EWMA, status unhealthy) sepenuhnya milik pemanggil.
use std::sync::Arc;

/// Satu pengukuran kecepatan sumber. `ewma_ms` = rata-rata bergerak
/// eksponensial latensi (ms); `unhealthy` = sumber sedang bermasalah dan
/// tidak boleh dipilih untuk routing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SourceSpeed {
    pub ewma_ms: u64,
    pub unhealthy: bool,
}

/// Oracle kecepatan: `None` berarti sumber belum pernah diukur.
pub type SourceSpeedOracle = Arc<dyn Fn(&str) -> Option<SourceSpeed> + Send + Sync>;

/// Ranking sumber untuk tie-break chapter dengan ceiling yang SAMA.
///
/// Urutan (kecil = lebih baik): sehat-terukur (0), belum-terukur (1),
/// tidak-sehat (2). Di dalam tier yang sama, latensi lebih kecil menang;
/// terakhir prioritas statis [`crate::model::SOURCE_PRIORITY`].
pub fn source_speed_rank(source: &str, oracle: Option<&SourceSpeedOracle>) -> (u8, u64, usize) {
    let measured = oracle.and_then(|f| f(source));
    let tier = match measured {
        Some(s) if !s.unhealthy => 0,
        None => 1,
        Some(_) => 2,
    };
    let latency = measured.map(|s| s.ewma_ms).unwrap_or(u64::MAX / 2);
    let priority = crate::model::SOURCE_PRIORITY
        .iter()
        .position(|p| *p == source)
        .unwrap_or(usize::MAX);
    (tier, latency, priority)
}

/// Penalti perkiraan (ms) untuk sumber yang gambarnya harus lewat proxy +
/// encode server, bukan CDN langsung: jalur baca lebih lambat daripada angka
/// EWMA halaman HTML yang diukur.
pub const PROXY_ENCODE_PENALTY_MS: u64 = 450;

/// True untuk sumber yang URL gambarnya sudah CDN langsung (tanpa proxy /
/// encode server). Selaras `DIRECT_CDN_HOSTS` di `komiku-server/src/img.rs`
/// dan `komiku-web/src/imgUrl.ts`.
pub fn is_direct_cdn_source(source: &str) -> bool {
    matches!(
        source.to_ascii_lowercase().as_str(),
        "komiku" | "shinigami" | "kiryuu" | "komikcast"
    )
}

/// Ranking pengiriman gambar untuk reader: `(tier, effective_ms, priority)`.
///
/// Tier: sehat-terukur (0) < belum-terukur (1) < tidak-sehat (2).
/// `effective_ms` = `ewma_ms` + [`PROXY_ENCODE_PENALTY_MS`] bila sumber bukan
/// direct-CDN; sumber belum terukur memakai penalti itu saja (Direct-CDN
/// belum terukur = 0, jadi menang atas proxied belum terukur).
/// Terakhir posisi `SOURCE_PRIORITY` (`usize::MAX` bila tak dikenal).
pub fn reader_delivery_rank(
    source: &str,
    oracle: Option<&SourceSpeedOracle>,
) -> (u8, u64, usize) {
    let measured = oracle.and_then(|f| f(source));
    let penalty = if is_direct_cdn_source(source) {
        0
    } else {
        PROXY_ENCODE_PENALTY_MS
    };
    let tier = match measured {
        Some(s) if !s.unhealthy => 0,
        None => 1,
        Some(_) => 2,
    };
    let effective = measured
        .map(|s| s.ewma_ms)
        .unwrap_or(0)
        .saturating_add(penalty);
    let priority = crate::model::SOURCE_PRIORITY
        .iter()
        .position(|p| *p == source)
        .unwrap_or(usize::MAX);
    (tier, effective, priority)
}

/// Apakah routing chapter sebaiknya pindah dari `primary` ke `candidate`?
///
/// Aturan anti-churn: kandidat tidak boleh unhealthy; kalau primary unhealthy,
/// pindah (kecuali kandidat sama); kalau keduanya terukur, pindah HANYA bila
/// kandidat lebih cepat >150 ms DAN >25% (histersis). Tanpa pengukuran pada
/// salah satu sisi, tidak ada perubahan (hindari tebakan).
pub fn should_switch_for_speed(
    primary: &str,
    candidate: &str,
    oracle: Option<&SourceSpeedOracle>,
) -> bool {
    if candidate == primary {
        return false;
    }
    let cand = oracle.and_then(|f| f(candidate));
    if cand.is_some_and(|c| c.unhealthy) {
        return false;
    }
    let prim = oracle.and_then(|f| f(primary));
    if prim.is_some_and(|p| p.unhealthy) {
        return true;
    }
    match (prim, cand) {
        (Some(p), Some(c)) => {
            p.ewma_ms > c.ewma_ms.saturating_add(150)
                && p.ewma_ms.saturating_mul(4) > c.ewma_ms.saturating_mul(5)
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn oracle(map: &[(&str, u64, bool)]) -> SourceSpeedOracle {
        let map: Vec<(String, SourceSpeed)> = map
            .iter()
            .map(|(s, ms, bad)| {
                (
                    s.to_string(),
                    SourceSpeed {
                        ewma_ms: *ms,
                        unhealthy: *bad,
                    },
                )
            })
            .collect();
        Arc::new(move |s: &str| map.iter().find(|(k, _)| k == s).map(|(_, v)| *v))
    }

    #[test]
    fn rank_tier_sehat_belum_terukur_tidak_sehat() {
        let o = oracle(&[("komiku", 120, false), ("shinigami", 80, true)]);
        assert_eq!(source_speed_rank("komiku", Some(&o)), (0, 120, 0));
        assert_eq!(source_speed_rank("mangaku", Some(&o)), (1, u64::MAX / 2, 1));
        assert_eq!(source_speed_rank("shinigami", Some(&o)), (2, 80, 2));
    }

    #[test]
    fn rank_tanpa_oracle_semua_belum_terukur() {
        assert_eq!(source_speed_rank("komiku", None), (1, u64::MAX / 2, 0));
        assert_eq!(source_speed_rank("kiryuu", None), (1, u64::MAX / 2, 3));
        assert_eq!(
            source_speed_rank("unknown", None),
            (1, u64::MAX / 2, usize::MAX)
        );
    }

    #[test]
    fn direct_cdn_hanya_empat_sumber() {
        for s in ["komiku", "shinigami", "kiryuu", "komikcast", "KOMIKCAST"] {
            assert!(is_direct_cdn_source(s), "{s} harus direct CDN");
        }
        for s in ["mangaku", "komikindo", "lumos", "mgkomik", "unknown"] {
            assert!(!is_direct_cdn_source(s), "{s} bukan direct CDN");
        }
    }

    #[test]
    fn reader_delivery_belum_terukur_direct_menang_atas_proxied() {
        assert_eq!(reader_delivery_rank("komiku", None), (1, 0, 0));
        assert_eq!(
            reader_delivery_rank("mangaku", None),
            (1, PROXY_ENCODE_PENALTY_MS, 1)
        );
        assert!(reader_delivery_rank("komiku", None) < reader_delivery_rank("mangaku", None));
    }

    #[test]
    fn reader_delivery_terukur_kena_penalti_proxy_dan_tier() {
        let o = oracle(&[
            ("komiku", 500, false),
            ("mangaku", 400, false),
            ("kiryuu", 10, true),
        ]);
        assert_eq!(reader_delivery_rank("komiku", Some(&o)), (0, 500, 0));
        assert_eq!(
            reader_delivery_rank("mangaku", Some(&o)),
            (0, 400 + PROXY_ENCODE_PENALTY_MS, 1)
        );
        assert_eq!(reader_delivery_rank("kiryuu", Some(&o)), (2, 10, 3));
        // Proxied 400 ms kalah dari Direct-CDN 500 ms setelah penalti.
        assert!(reader_delivery_rank("komiku", Some(&o)) < reader_delivery_rank("mangaku", Some(&o)));
    }

    #[test]
    fn hysteresis_jarak_dekat_tidak_pindah() {
        let o = oracle(&[("komiku", 800, false), ("mangaku", 700, false)]);
        assert!(
            !should_switch_for_speed("komiku", "mangaku", Some(&o)),
            "100 ms tidak cukup"
        );

        let o = oracle(&[("komiku", 1000, false), ("mangaku", 850, false)]);
        assert!(
            !should_switch_for_speed("komiku", "mangaku", Some(&o)),
            "150 ms tidak cukup"
        );
    }

    #[test]
    fn hysteresis_persentase_kecil_tidak_pindah() {
        // 400 ms lebih cepat dari 1000 ms (>150 ms) tapi hanya 40% —
        // menunggu 1000 vs 800 (20%): tidak pindah.
        let o = oracle(&[("komiku", 1000, false), ("mangaku", 800, false)]);
        assert!(!should_switch_for_speed("komiku", "mangaku", Some(&o)));
    }

    #[test]
    fn switch_bila_lebih_cepat_150ms_dan_25_persen() {
        let o = oracle(&[("komiku", 1000, false), ("mangaku", 700, false)]);
        assert!(should_switch_for_speed("komiku", "mangaku", Some(&o)));
        assert!(!should_switch_for_speed("mangaku", "komiku", Some(&o)));
        assert!(!should_switch_for_speed("komiku", "komiku", Some(&o)));
    }

    #[test]
    fn primary_unhealthy_pindah_kecuali_kandidat_unhealthy() {
        let o = oracle(&[
            ("komiku", 100, true),
            ("mangaku", 900, false),
            ("kiryuu", 50, true),
        ]);
        assert!(should_switch_for_speed("komiku", "mangaku", Some(&o)));
        assert!(!should_switch_for_speed("komiku", "kiryuu", Some(&o)));
        // Aturan: primary unhealthy -> pindah (dengan kandidat sehat maupun
        // belum terukur, asal tidak unhealthy). Di sini "unknown" tidak
        // diukur, jadi `cand.is_some_and(unhealthy)` = false -> switch true.
        assert!(should_switch_for_speed("komiku", "unknown", Some(&o)));
        let clean = oracle(&[("komiku", 100, false)]);
        assert!(!should_switch_for_speed("komiku", "unknown", Some(&clean)));
    }
}
