//! Smoke LIVE adapter Komikcast (komikcast.info) — Laravel + Inertia.js.
//! Jalankan: cargo run -p komik-core --example komikcast_smoke
//!
//! Membuktikan end-to-end: popular + latest + search + search_in_genre +
//! genres + list + series (daftar chapter) + chapter_pages (URL gambar R2/CDN).
use anyhow::Result;
use komik_core::adapters::komikcast::KomikcastSource;
use komik_core::model::Chapter;
use komik_core::source::Source;

#[tokio::main]
async fn main() -> Result<()> {
    let client = reqwest::Client::new();
    let src = KomikcastSource::new(client);

    // 1) popular(1)
    let pop = src.popular(1).await?;
    println!("[1] popular(1): {} manga", pop.len());
    for m in pop.iter().take(5) {
        println!(
            "      {:<36} | rating={:<5} | ch={:<5} | cover={}",
            m.title,
            m.rating.as_deref().unwrap_or("-"),
            m.last_chapter.as_deref().unwrap_or("-"),
            m.cover_url.as_ref().map(|_| "ya").unwrap_or("-")
        );
    }

    // 2) latest(1)
    let latest = src.latest(1).await?;
    println!("[2] latest(1): {} manga", latest.len());
    for m in latest.iter().take(3) {
        println!(
            "      {:<36} | ch={}",
            m.title,
            m.last_chapter.as_deref().unwrap_or("-")
        );
    }

    // 3) search("solo", 1) + search_in_genre("solo", 1, Some("Action"))
    let hits = src.search("solo", 1).await?;
    println!("[3] search(\"solo\",1): {} hit", hits.len());
    for m in hits.iter().take(5) {
        println!("      {:<36} | status={:?}", m.title, m.status);
    }
    let genre_hits = src.search_in_genre("solo", 1, Some("Action")).await?;
    println!(
        "      search_in_genre(\"solo\",1,Action): {} hit",
        genre_hits.len()
    );

    // 4) genres + list
    let genres = src.genres().await?;
    println!("[4] genres: {} entri (top 5)", genres.len());
    for (slug, name) in genres.iter().take(5) {
        println!("      {:<20} {}", slug, name);
    }
    let catalog = src.list(Some("action"), 1).await?;
    println!("      list(action,1): {} manga", catalog.len());

    // 5) series(slug dari popular)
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
        println!(
            "      Ch {:<8} updated_at={:?} url={:?}",
            c.number, c.updated_at, c.url
        );
    }

    // 6) chapter_pages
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
