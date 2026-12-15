# Mobile reader verification

## Reproduction

Use a production build so the service worker has a real precache manifest. Run from `komiku-web` with Playwright and Chromium available to Node. The test uses a disposable loopback origin and fresh browser contexts. It requires no account, production server, or external image host.

```sh
npm run build
node scripts/mobile_resilience.mjs
```

The fixture serves 120 pages with known dimensions per chapter on a 390 × 844 viewport at DPR 2. It uses the same 42,582-byte synthetic WebP at every width to isolate scheduling. Browser timing includes loading the gzip-compressed app and waiting for the first image to decode and reach full opacity. The slow run uses a 400 ms CDP delay and 51,200 bytes/s in each direction, with a simulated 3G connection reporting 0.5 Mbps and 500 ms RTT. The catalog fixture waits 180 ms at origin. The warm measurement includes response consumption and JSON parsing, excluding React rendering.

The script also verifies:
- Stale cache activation purges obsolete app-owned caches (`komiku-shell-vobsolete`) while preserving unrelated caches (`unrelated-user-cache` and its sentinel entry).
- Poisoned image responses (`503`, empty body, HTML body, truncated WebP) are rejected across all Cache Storage buckets.
- Actual app image retry recovers a dedicated page (`62`) after a transient upstream `503` on the first request followed by `200` on retry.
- Offline resilience confirms an unread buffered page renders while offline, survives a full service worker `page.reload()` while offline with zero network requests, and that network restoration recovers a genuine uncached miss with a verified post-reconnect `/img/` request.

## Baseline at `4d5d186`

Three cold runs returned first-visible times of 9,357 / 9,304 / 9,914 ms on the slow profile and 521 / 639 / 626 ms on loopback. Warm catalog reads took 2 / 3 / 3 ms. The browser issued 14 image requests by the first visible panel on the slow profile. A separate request trace confirmed that panel zero downloaded both normal 640 and lite 480 variants. The normal run issued 11 image requests by 1.5 seconds after first visibility.

Large jumps left the target blank after eight seconds. At scroll position 21,840 px the reader showed only indices 0–15 in its live window instead of mounting index 28. Cache Storage retained three invalid 200 responses under canonical image URLs, including HTML, an empty body, and the first 32 bytes of a WebP. A 503 stayed out of cache.

The separate server check seeded a temporary raw cache with one local 800 × 9,960 JPEG (688,285 bytes, SHA-256 prefix `77d06a6f5cc1`). The normal 640 and lite 480 variants measured 316,790 and 186,632 bytes. After killing the process during another request, replacing a derivative with 19 bytes of HTML and restarting, a matching conditional GET incorrectly got 304. With no SPA fallback, both direct probes returned 404.

## Watchdog integration

Probe the Rust port (default 8788) or the reverse proxy. Use GET with a two-second timeout every ten seconds. Treat three consecutive failed liveness checks as a restart signal. Use readiness to gate traffic and keep failed readiness separate from process restart policy.

| Path | While serving | On shutdown |
| --- | --- | --- |
| `/healthz` | HTTP 200, status `live` | Listener closes |
| `/readyz` | HTTP 200, status `ready` | HTTP 503, status `draining`, or a closed listener |

Neither probe requires a working upstream. Allow at least 15 seconds for shutdown after SIGTERM on Unix or Ctrl+C on Windows. The server allows ten seconds to drain HTTP work and one second for blocking tasks. An immediate termination bypasses this grace period.

Both the deployed Caddy configuration and the nginx configuration were exercised in isolated Docker containers. A test origin returned 200 on liveness and 503 on readiness. Both proxies preserved the statuses and response bodies without falling through to the SPA.
