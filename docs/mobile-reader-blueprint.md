# Mobile reader blueprint and implementation handoff

Phase 1 · Baseline commit `4d5d186` · 16 December 2026

The goal is to keep the current panel readable while a phone waits on a self-hosted server. Give visible panels first access to network, decode slots and memory. Use the same URLs for prediction, display and offline recovery. Keep reading independent of storage writes.

## Baseline and failure modes

Graphify located `Reader`, `ComicImage`, `getReaderSettings` and `Aggregator::read_chapter_any_inner`. The broad traversal was truncated. The following trace and constants come from the source at the baseline commit. Server paths below are relative to `komiku-server/src/`, web paths to `komiku-web/`.

1. The React 19/Vite app calls `src/readerSource.ts` → `loadChapter` → the unified or legacy chapter API. The unified request carries the handle, chapter number and optional locked source. `unified.rs` uses `chapter_gate_key_for` and `chapter_single_flight` around `fetch_chapter_payload`. Preserve the normalized number, handle and source distinction across all caches. The aggregator in `komik/core/src/aggregator.rs` uses source speed data from `resilience.rs`. Failures incur at least a 12 s latency penalty, with a 14.5 s inner timeout, 15 s outer timeout and 30 s breaker cooldown. A missing title is distinct from a failed service.
2. On fresh, cross-handle and newly fetched results, `u_chapter_inner` can schedule `speculative_warm_next_chapter`, which calls `u_chapter_inner` again. Two permits, a 12 s deadline and 60 s deduplication by chapter still permit a chain of **different** chapters. This risks upstream work long before the phone needs it.
3. `img.rs` serves RAM → disk → per-variant lock and recheck → shared raw fetch → gated resize. `negotiated_format` selects WebP even with AVIF support advertised by a client. `resize_encode_with_tier` uses quality 28 for draft, 52 for lite and 72/75/78 by normal width. Small near-target JPEG/WebP can pass through unchanged. `src/imgUrl.ts` caps normal candidates at 640 px on screens ≤520 CSS px. Keep compact originals and avoid an extra AVIF encode on the critical path.
4. `fetch_with_client` checks status and declared MIME, then buffers the body before enforcing the 24 MiB cap on unknown lengths. Three 25 s attempts plus referer and DNS fallbacks can exceed one request timeout. `get_or_fetch_raw` persists data before decode. Raw readers accept nonempty bytes, `img_handler` promotes unchecked disk hits to RAM, and matching conditional requests can return 304 on path existence. `write_atomic` already uses unique sibling temporary files and rename. The raw, micro and encoded flight cleanup tests for a single strong reference while a local lock reference can still coexist with the map entry. Distinct URLs can accumulate lock entries.
5. `src/pages/Reader.tsx` initially prioritizes three pages, starts draft streaming at panel readiness or 350 ms, then advances its fill frontier every 250 ms. Both reader modes can request three next-chapter images at 50% and call `decode()`. `ReaderMarathon.tsx` uses a misleadingly named `lastBlockSettled` flag that checks only for a nonempty block. Keep this independent of unmounted pages. `src/components/ComicImage.tsx` already queues image loads, decodes, retries after 600–850 and 1,600–2,000 ms and listens for reconnect. A retry can fall back to direct CDN, bypassing same-origin persistence.
6. `src/readerWindow.ts` bounds live **page components** to 17 in single mode or 21 in marathon, temporarily 23/29 on large jumps. All page wrappers remain mounted. Draft and final images can overlap. At 640 × 960 × 4 bytes, 17 fully decoded panels alone would require 39.8 MiB, excluding drafts and GPU allocations. This is an estimate. Unknown sizes fall back to a width/height ratio of 0.685, so tall strips can still shift as dimensions arrive.
7. `public/sw.js` uses a versioned shell, `komiku-api-v5` (60 entries) and `komiku-img-v4` (6,000 entries, 300 MiB). `trimCache` uses insertion order, defers initial byte measurement until over 400 entries and relies on Content-Length. `cacheFirstImage` trusts image MIME. `bestEffortPrefetch` can write any successful response. `staleWhileRevalidate` checks chapter images but accepts other successful metadata without parsing. `src/chapterOffline.ts` saves one variant per page in batches of two. Manual download and per-title opt-in in `src/autoOffline.ts` leave ordinary reading dependent on what was already displayed.
8. `routes.rs` provides `/api/health`. `deploy/Caddyfile` rewrites only `/healthz` to it. Probing a missing route directly against the backend risks mistaking the SPA fallback for success. `main.rs` serves IPv4 and optional IPv6 separately without a coordinated shutdown.

### Local disk sample

Read-only inventory of `komiku-server/data/imgcache`, grouped by extension. Sizes are bytes. The median uses the upper middle item and p95 uses nearest rank.

| Population | Files | Total | Median | p95 | Maximum |
| --- | ---: | ---: | ---: | ---: | ---: |
| Raw .bin | 1,472 | 313,589,271 | 171,443 | 715,733 | 3,493,474 |
| Variant .webp | 1,638 | 209,813,408 | 101,700 | 322,936 | 587,896 |

The combined 499.2 MiB exceeds the 486.4 MiB cleanup trigger for the 512 MiB disk cache. Cleanup is sampled on roughly one in 512 writes. The first 16 bytes identified 1,423 WebP and 215 JPEG variants. Raw headers indicated 1,425 JPEG, 38 WebP, 8 PNG and one AVIF. File extensions alone cannot validate a hit. Header inspection does not establish decodability. These are unpaired populations, so comparing medians cannot establish bandwidth savings.

Reproduce the size inventory in PowerShell from the repository root.

```powershell
Get-ChildItem komiku-server/data/imgcache -Recurse -File | Group-Object Extension | ForEach-Object {
  $s = @($_.Group | ForEach-Object { $_.Length } | Sort-Object)
  [pscustomobject]@{
    Extension = $_.Name
    Count = $s.Count
    Bytes = ($s | Measure-Object -Sum).Sum
    Median = $s[[math]::Floor($s.Count / 2)]
    P95 = $s[[math]::Ceiling($s.Count * 0.95) - 1]
    Maximum = $s[-1]
  }
}
```

Three eager page slots, one draft stream and up to three next-chapter warm requests are scheduling counts. Actual request counts, transferred bytes, timing, CLS and heap trends require the paired browser trace below.

## Ordered implementation contracts

The supervisor can run independent server and web slices concurrently. Within each track, review the diff and run the named checks before advancing. Keep tests alongside Rust code where that is already the convention. Run Graphify callers and tests on touched symbols and verify literal cache keys across package boundaries.

| Order | Target files | Contract and acceptance check |
| --- | --- | --- |
| 1. Protect image reads and writes | `img.rs`, `unified.rs` | Reuse the raw and variant gates. Bound streamed input before allocation, validate dimensions and decodability off the async executor, reject HTML, empty, truncated and error bodies on every fetch path. Remove invalid hits and refill through one flight. Only valid entries qualify for 304, RAM promotion or immutable caching. Preserve actual MIME and valid compact passthrough. Run Rust filters `img::` and `unified::` with malformed, concurrent, conditional and cold restart cases. |
| 2. Bound upstream work | `img.rs`, `unified.rs`, `resilience.rs` | Keep EWMA routing, explicit source locks and the breaker. Apply an overall deadline across image retries. Release flight entries after success, failure and cancellation without splitting waiters. Client progress owns next-chapter prediction. Keep current chapter headstart, prevent recursive speculative fan-out. Run Rust filters `single_flight`, `resilience::`, `chapter` and check that opening A alone cannot fetch C. |
| 3. Predict and decode | `src/pages/Reader.tsx`, `src/pages/ReaderMarathon.tsx`, `src/components/ComicImage.tsx`, `src/readerWindow.ts`, `src/readerWindow.test.ts` | For one-based page N prioritize zero-based indices N through min(N+4, length−1). Use the mounted image queue and decode path. Avoid duplicate speculative image objects for current pages. Keep ratio placeholders, restore anchors and jump bounds. At about 75% warm the next source-matched chapter once, preserving end-of-chapter recovery. Cancel stale work on navigation. Test first/last pages, backward jumps, short and long chapters, slow mode and marathon skips. Run web filters `readerWindow readerPoorNet readerAdvanced`. |
| 4. Repair Cache Storage | `public/sw.js`, `src/swPoorNet.test.ts`, `src/mobileFetchPerf.test.ts`, `src/autoOffline.ts`, `src/readerSource.ts` | Mirror changed version names, purge only obsolete app-owned versions. Validate status, body and MIME across fetch, refresh, cross-width and message paths. Reject malformed JSON and empty chapter image lists. Preserve source-scoped offline copies and private route exclusions. Serve warm metadata immediately, extend background refresh lifetime and keep good data on failure. Track access recency and real bytes, evict least-recently used entries on pressure and retry a quota failure once. Return usable network responses even if persistence fails. Run web filters `swPoorNet mobileFetchPerf chunkRecovery` with bad payloads, quota and update scenarios. |
| 5. Buffer the active chapter | `src/chapterOffline.ts`, `src/pages/Reader.tsx`, `src/pages/ReaderMarathon.tsx`, `src/components/ComicImage.tsx`, `src/offlineFeedPoorNet.test.ts` | Reuse `downloadChapterImages` and same-origin URLs. Give visible and predicted pages priority. Opportunistically persist the remaining chapter, avoiding repeated downloads on scroll. Respect data-saving settings, back off with jitter, halt on disconnect and resume on reconnect. Tie cancellation to chapter/source lifetime. Preserve `X-Komik-Offline-Save: 1` and require truthful `X-Komiku-Cached` acknowledgments. Test offline reads from another width and recovery after a failed save. Run web filters `offlineFeedPoorNet readerPoorNet mobileDownloadFixes`. |
| 6. Expose watchdog probes | `main.rs`, `routes.rs`, `deploy/Caddyfile` | Public GET `/healthz` returns 200 while live. GET `/readyz` returns 200 when serving, 503 when draining. Use small non-cacheable responses without upstream calls or user data. Exclude probes from user counters, preserve `/api/health` and existing auth elsewhere. Propagate termination to both listeners, allow bounded draining. Run Rust filter `routes::`, then check response body, headers, shutdown and abrupt restart against isolated data. |

## Review and release gates

From `komiku-server` run `cargo test <filter>` for each Rust filter above. Run `cargo test`, `cargo clippy --all-targets` and `cargo build` for the server gate. From `komiku-web` run `npm test -- <filters>`, then `npm test`, `npm run lint` and `npm run build`. Compare unrelated failures against the baseline before attributing them to a slice. Review every changed caller, fixture, key and route. Regenerate the repository graph once after implementation.

Use a production build with an active service worker, isolated cache directories and identical image fixtures, phone viewport, DPR and network settings on both revisions. Capture cold and warm runs separately. Record the chapter length, response sizes, unique URLs, actual upstream fetch count, first decoded visible panel, warm catalog transition and next-chapter transition. Distinguish browser cache hits from server hits and simulated upstream responses from real origin latency.

- Scroll a long mixed-ratio chapter forward, backward and across large jumps. Count live page components separately from image nodes. Record layout shifts without recent input, frame stalls and retained heap after repeated navigation. Target CLS 0 and stable memory after warmup. Report missing dimensions or unmeasured device behavior explicitly.
- On high-latency 3G verify smaller variants, visible-first scheduling, no duplicate fetch for the same key and one next-chapter warmup near 75%. A warm catalog hit should render in under 50 ms while its update completes separately.
- Disconnect midway after confirming persisted pages. Verify the unread buffer and reload, then reconnect after an interrupted request. Check automatic recovery without manual eviction. Disconnection before any bytes arrive cannot make an unseen page available.
- Inject 4xx/5xx, HTML mislabeled as an image, zero bytes, truncated images, invalid metadata and quota errors. Inspect disk, RAM and Cache Storage after retry. Verify no invalid object survived and a previously valid entry remains readable.
- Activate a new build over old caches, preserve unrelated storage, kill the isolated server during a write and restart. Probe the backend and proxy separately, verify valid final files and ignore incomplete temporaries. Test graceful termination separately from forced termination.

These are acceptance criteria. Runtime measurements and pass/fail evidence belong in the supervisor's verification report.
