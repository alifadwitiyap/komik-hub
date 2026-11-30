//! Smoke LIVE adapter MGKomik (web1.mgkomik.cc — MGKomik v2.0 resmi).
//! Jalankan: cargo run -p komik-core --example mgkomik_smoke
//!
//! Membuktikan end-to-end: popular/latest/search/genres/list SSR -> series SSR
//! (daftar chapter) -> chapter_pages SSR (URL gambar non-empty).
use anyhow::Result;
use komik_core::adapters::mgkomik::MgkomikSource;
use komik_core::model::Chapter;
use komik_core::source::Source;

#[tokio::main]
async fn main() -> Result<()> {
    let client = reqwest::Client::new();
    let src = MgkomikSource::new(client);

    // 1) popular(1) — /komik/?order_by=views&page=1
    let pop = src.popular(1).await?;
    println!("[1] popular(1): {} manga", pop.len());
    for m in pop.iter().take(5) {
        println!(
            "      {:<36} | type={:<7} | ch={:<5} | cover={}",
            m.title,
            m.manga_type.as_deref().unwrap_or("-"),
            m.last_chapter.as_deref().unwrap_or("-"),
            m.cover_url.as_ref().map(|_| "ya").unwrap_or("-")
        );
    }

    // 2) latest(1) — /komik/?order_by=latest&page=1
    let latest = src.latest(1).await?;
    println!("[2] latest(1): {} manga", latest.len());
    for m in latest.iter().take(3) {
        println!(
            "      {:<36} | ch={}",
            m.title,
            m.last_chapter.as_deref().unwrap_or("-")
        );
    }

    // 3) search("solo", 1) — /search/?q=solo&page=1
    let hits = src.search("solo", 1).await?;
    println!("[3] search(\"solo\",1): {} hit", hits.len());
    for m in hits.iter().take(5) {
        println!("      {:<36} | status={:?}", m.title, m.status);
    }

    // 4) genres + list dari SSR /komik/
    let genres = src.genres().await?;
    println!("[4] genres: {} entri (top 5)", genres.len());
    for (slug, name) in genres.iter().take(5) {
        println!("      {:<20} {}", slug, name);
    }
    let catalog = src.list(Some("action"), 1).await?;
    println!("      list(action,1): {} manga", catalog.len());

    // 5) series(slug dari popular) — SSR /komik/{slug}/
    assert!(!pop.is_empty(), "popular kosong");
    let picked = &pop[0];
    let det = src.series(&picked.native_id).await?;
    println!(
        "[5] series(\"{}\"): \"{}\" — {} chapter",
        picked.native_id,
        det.manga.title,
        det.chapters.len()
    );
    for c in det.chapters.iter().take(4) {
        println!("      Ch {:<8} url={:?}", c.number, c.url);
    }

    // 6) chapter_pages — gambar halaman dari SSR /komik/{slug}/{chapter}/
    let pick: &Chapter = det
        .chapters
        .first()
        .ok_or_else(|| anyhow::anyhow!("tidak ada chapter"))?;
    let pages = src.chapter_pages(&det.manga, pick).await?;
    println!(
        "[6] chapter_pages(slug={}, number={}): {} gambar",
        det.manga.native_id,
        pages.number,
        pages.images.len()
    );
    for u in pages.images.iter().take(4) {
        println!("      {}", u);
    }

    assert!(!latest.is_empty(), "latest kosong");
    assert!(!hits.is_empty(), "search kosong");
    assert!(!genres.is_empty(), "genres kosong");
    assert!(!catalog.is_empty(), "list kosong");
    assert!(!det.chapters.is_empty(), "chapter list kosong");
    assert!(!pages.images.is_empty(), "chapter tanpa gambar");
    println!("\nSMOKE OK: popular+latest+search+genres+list+series+chapter images semua non-empty.");
    Ok(())
}
