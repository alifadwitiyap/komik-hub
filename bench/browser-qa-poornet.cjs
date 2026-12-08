// Live browser QA for poor-network Wave-2 behaviour.
// Verifies: Lie-Fi App Shell (<500ms), Slow-3G hemat reader (single tier=lite
// request, no draft+SSE, panel 1 <3s), on-demand HD upgrade, offline 1-width
// download with >=65% byte savings and SW cross-width fallback (no 504), and
// online-event retry after a network drop.
// Prereq: komiku-server serving komiku-web/dist on PORT (default 8797).
// Usage: node bench/browser-qa-poornet.cjs   (needs komiku-web/node_modules/playwright)
const path = require('path');
const fs = require('fs');
const { chromium } = require(path.join(__dirname, '..', 'komiku-web', 'node_modules', 'playwright'));

const PORT = Number(process.env.PORT || 8797);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = path.join(__dirname, '.bench_progressive_100x', 'browser-qa-poornet.json');

/**
 * Ambil series handle + chapter path yang benar-benar hidup dari /api/unified/home.
 * Env var menang kalau di-set; kalau tidak, jangan pernah pakai handle mati
 * yang di-hardcode — itu bikin Phase 2/5 QA hijau palsu dengan halaman 404.
 */
async function discoverPaths() {
  const envSeries = process.env.SERIES_PATH || process.env.QA_SERIES_PATH;
  const envChapter = process.env.CHAPTER_PATH || process.env.QA_READER_PATH;
  if (envSeries && envChapter) {
    console.log('QA paths dari env:', envSeries, envChapter);
    return { seriesPath: envSeries, chapterPath: envChapter };
  }
  let payload = null;
  try {
    const res = await fetch(`${BASE}/api/unified/home`, {
      signal: AbortSignal.timeout(20000),
      headers: { accept: 'application/json' },
    });
    if (res.ok) payload = await res.json();
    else console.error('GET /api/unified/home status', res.status);
  } catch (e) {
    console.error('Gagal mengambil /api/unified/home untuk auto-discovery:', String(e));
  }
  // Utamakan `latest` (paling segar), lalu `popular`. Item memakai kontrak
  // MangaOut: {handle: "sumber:id", last_chapter: "18", ...}.
  const candidates = [
    ...(payload?.latest?.items || []),
    ...(payload?.popular?.items || []),
  ];
  let discoveredSeries = null;
  let discoveredChapter = null;
  const seen = new Set();
  for (const item of candidates) {
    const handle = String(item?.handle || item?.series_handle || '').trim();
    const rawNumber = item?.last_chapter ?? item?.latest_chapter ?? item?.chapter_number;
    if (!handle.includes(':') || rawNumber == null || seen.has(handle)) continue;
    seen.add(handle);
    const numeric = String(rawNumber).trim().match(/\d+(?:\.\d+)?/);
    const number = numeric ? numeric[0] : encodeURIComponent(String(rawNumber).trim());
    discoveredSeries = `/series/${handle}`;
    discoveredChapter = `/baca/${handle}/${number}`;
    break;
  }
  const seriesPath = envSeries || discoveredSeries;
  const chapterPath = envChapter || discoveredChapter;
  if (!seriesPath || !chapterPath) {
    throw new Error(
      'Auto-discovery gagal: /api/unified/home tidak mengembalikan series dengan last_chapter. ' +
      'Set SERIES_PATH dan CHAPTER_PATH manual.'
    );
  }
  console.log('QA paths auto-discovered dari /api/unified/home:', seriesPath, chapterPath);
  return { seriesPath, chapterPath };
}

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

function setupTracking(page) {
  const log = { requests: [], responses: [], errors: [] };
  page.on('request', (r) => log.requests.push({ url: r.url(), method: r.method() }));
  page.on('response', (r) => log.responses.push({ url: r.url(), status: r.status() }));
  page.on('console', (m) => { if (m.type() === 'error') log.errors.push(m.text()); });
  page.on('pageerror', (e) => log.errors.push('pageerror: ' + e.message));
  return log;
}

async function slow3g(context, page, { kbps = 300, rtt = 600 } = {}) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: rtt,
    downloadThroughput: kbps * 1000 / 8, uploadThroughput: kbps * 1000 / 8,
    connectionType: 'cellular3g',
  });
  return cdp;
}

(async () => {
  const browser = await chromium.launch({ headless: true }); // bundled Linux Chromium; no Windows executablePath
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, bypassCSP: true });
  let fatal = null;

  try {
    const paths = await discoverPaths();
    const READER_PATH = paths.chapterPath;
    const SERIES_PATH = paths.seriesPath;

    // --- Phase 1: Lie-Fi repeat open — App Shell from SW cache <500ms ---
    {
      const page = await context.newPage();
      await setupTracking(page);
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 120000 });
      await page.evaluate(() => navigator.serviceWorker?.ready);
      await page.waitForFunction(() => !!document.querySelector('header, main, [data-app-shell]'), null, { timeout: 30000 });
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 }); // warm SW cache
      await page.evaluate(() => navigator.serviceWorker?.ready);

      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      // Lie-Fi: navigation request never finishes.
      await cdp.send('Network.setRequestInterception', { enabled: true });
      cdp.on('Network.requestWillBeSent', async ({ requestId, request }) => {
        if (request.url.startsWith(BASE) && !request.url.includes('/sw.js')) {
          try { await cdp.send('Network.continueInterceptedRequest', { requestId, errorReason: 'TimedOut' }); } catch {}
        } else {
          try { await cdp.send('Network.continueInterceptedRequest', { requestId }); } catch {}
        }
      });
      const start = Date.now();
      let renderMs = null;
      try {
        await Promise.race([
          page.goto(BASE + '/', { waitUntil: 'commit', timeout: 10000 }).catch(() => {}),
          new Promise((r) => setTimeout(r, 4000)),
        ]);
        await page.waitForSelector('header, main, [data-app-shell]', { timeout: 5000 });
        renderMs = Date.now() - start;
      } catch (e) { renderMs = null; }
      await cdp.send('Network.setRequestInterception', { enabled: false }).catch(() => {});
      check('lie-fi app shell <500ms', renderMs != null && renderMs < 500, { renderMs });
      await page.close();
    }

    // --- Phase 2: Slow 3G hemat reader — single tier=lite, no draft/SSE, panel 1 <3s ---
    let readerLog;
    let readerPage;
    {
      readerPage = await context.newPage();
      readerLog = setupTracking(readerPage);
      await readerPage.addInitScript(() => localStorage.setItem('komiku.web.reader.settings.v1', JSON.stringify({ networkQuality: 'hemat' })));
      await slow3g(context, readerPage);
      const t0 = Date.now();
      await readerPage.goto(BASE + READER_PATH, { waitUntil: 'domcontentloaded', timeout: 180000 });
      await readerPage.waitForSelector('img[src*="tier=lite"], img[data-tier="lite"], .reader-panel img', { timeout: 60000 }).catch(() => {});
      const panelMs = Date.now() - t0;
      const imgUrls = await readerPage.evaluate(() => [...document.querySelectorAll('img')].map((i) => i.currentSrc || i.src));
      const lite = imgUrls.filter((u) => u.includes('/img/p.webp') && u.includes('tier=lite'));
      const hd = imgUrls.filter((u) => u.includes('/img/p.webp') && !u.includes('tier=lite'));
      const draftStream = readerLog.requests.filter((r) => r.url.includes('/api/unified/img-drafts-stream'));
      check('slow-3g tier=lite single request', lite.length > 0 && hd.length === 0 && draftStream.length === 0,
        { lite: lite.length, hd: hd.length, draftStream: draftStream.length });
      check('panel 1 readable <3000ms', panelMs < 3000, { panelMs });

      // --- Phase 3: on-demand HD upgrade ---
      const hdBtn = page => page.locator('[data-reader-control="network-hd"], button:has-text("Pakai HD"), button:has-text("HD")').first();
      try {
        await hdBtn(readerPage).click({ timeout: 5000 });
        await readerPage.waitForTimeout(2500);
        const upgraded = (await readerPage.evaluate(() => [...document.querySelectorAll('img')].map((i) => i.currentSrc || i.src)))
          .filter((u) => u.includes('/img/p.webp') && !u.includes('tier=lite'));
        check('on-demand HD upgrade', upgraded.length > 0, { upgraded: upgraded.slice(0, 3) });
      } catch (e) { check('on-demand HD upgrade', false, String(e).slice(0, 300)); }
      await readerPage.close();
    }

    // --- Phase 4: offline 1-width download + SW cross-width fallback ---
    {
      const page = await context.newPage();
      const log = setupTracking(page);
      await page.goto(BASE + SERIES_PATH, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await page.evaluate(() => navigator.serviceWorker?.ready);
      const dl = page.locator('button:has-text("Unduh"), [data-download]').first();
      try { await dl.click({ timeout: 10000 }); } catch {}
      await page.waitForTimeout(8000);
      const imgReqs = log.requests.filter((r) => r.url.includes('/img/p.webp'));
      const widths = imgReqs.map((r) => { const m = r.url.match(/[?&]w=(\d+)/); return m ? m[1] : '?'; });
      const uniqueWidths = [...new Set(widths)];
      const bytes = log.responses.filter((r) => r.url.includes('/img/p.webp'))
        .reduce((n, r) => n + Number(r.headers?.()['content-length'] || 0), 0);
      check('offline download 1 width/page', uniqueWidths.length <= 1 && imgReqs.length > 0, { uniqueWidths, requests: imgReqs.length });
      check('offline byte savings >=65%', bytes > 0 && bytes < 0.35 * imgReqs.length * 4 * 200000, { bytes, requests: imgReqs.length });

      // Switch offline (SW cache serves image) + resize -> cross-width fallback, no 504.
      await context.setOffline(true);
      await page.setViewportSize({ width: 900, height: 1200 });
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(3000);
      const bad = log.responses.filter((r) => r.status === 504 || r.status >= 500);
      check('SW cross-width fallback no 504', bad.length === 0, { bad: bad.slice(0, 5) });
      await context.setOffline(false);
      await page.close();
    }

    // --- Phase 5: network drop -> online event auto-retry near viewport ---
    {
      const page = await context.newPage();
      const log = setupTracking(page);
      await page.goto(BASE + READER_PATH, { waitUntil: 'domcontentloaded', timeout: 120000 });
      const before = log.requests.filter((r) => r.url.includes('/img/p.webp')).length;
      await context.setOffline(true);
      await page.waitForTimeout(1000);
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForTimeout(5000);
      const after = log.requests.filter((r) => r.url.includes('/img/p.webp')).length;
      check('online event auto-retry', after > before, { before, after });
      await page.close();
    }
  } catch (e) {
    fatal = String(e && e.stack || e).slice(0, 1200);
  }

  const report = { base: BASE, checks: results, fatal, pass: !fatal && results.every((r) => r.pass) };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log('\nSUMMARY ' + JSON.stringify({ pass: report.pass, failed: results.filter((r) => !r.pass).map((r) => r.name), fatal }, null, 2));
  await browser.close();
  process.exit(report.pass ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
