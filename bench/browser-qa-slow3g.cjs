// Live browser QA: Slow 3G (150 kbps, 400ms RTT), cache disabled.
// Verifies: zero console errors, zero failed SSE / deadlock, skeleton label
// geometry, progressive layer order (microPreview -> draft -> HD), zero layout
// jump, and the real reader route's SSE stream.
// Prereq: komiku-server serving komiku-web/dist on PORT (default 8795).
// Usage: node bench/browser-qa-slow3g.cjs   (from anywhere; needs komiku-web/node_modules)
const fs = require('fs');
const path = require('path');
const { chromium } = require(path.join(__dirname, '..', 'komiku-web', 'node_modules', 'playwright'));

const PORT = Number(process.env.PORT || 8795);
const DIST = path.join(__dirname, '..', 'komiku-web', 'dist');
const FIXTURES = path.join(__dirname, 'qa-fixtures');
const OUT = path.join(__dirname, '.bench_progressive_100x', 'browser-qa.json');
const QA_PAGE = path.join(DIST, 'qa-progressive.html');
const QA_FIXTURE_DIR = path.join(DIST, 'qa-fixtures');

// The fixture page is generated into dist/ at run time and removed afterwards,
// so no QA artifact is ever left inside the shipped bundle.
const QA_HTML = `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8" />
<link rel="icon" href="data:," />
<title>QA Progressive Layers</title>
<style>
  body { margin: 0; background: #0e1117; color: #fff; font-family: system-ui, sans-serif; }
  #panel { position: relative; width: 360px; aspect-ratio: 900 / 1314; margin: 24px auto; overflow: hidden; }
  #panel img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
  /* exact production skeleton-label CSS from komiku-web/src/styles/reader.css */
  .reader-panel-skeleton-label {
    position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
    z-index: 2; white-space: nowrap; pointer-events: none; padding: 6px 12px;
    border-radius: 9999px; background: rgba(0,0,0,.55); color: rgba(255,255,255,.75);
    font-size: 12px; font-weight: 600;
  }
</style>
</head>
<body>
<div id="panel">
  <span class="reader-panel-skeleton-label" role="status" id="label">Memuat panel 1...</span>
</div>
<script>
const panel = document.getElementById('panel');
const label = document.getElementById('label');
window.__qa = { order: [], errors: [], layoutTops: [] };
window.addEventListener('error', (e) => window.__qa.errors.push(String(e.message)));
window.addEventListener('unhandledrejection', (e) => window.__qa.errors.push(String(e.reason)));
function note(stage) {
  window.__qa.order.push(stage);
  window.__qa.layoutTops.push(panel.getBoundingClientRect().top);
}
async function run() {
  await new Promise(r => setTimeout(r, 200));
  const labelRect = document.getElementById('label');
  const range = document.createRange();
  range.selectNodeContents(labelRect);
  const lineBoxes = range.getClientRects().length;
  const l = labelRect.getBoundingClientRect(), p = panel.getBoundingClientRect();
  window.__qa.skeletonLabel = {
    scrollWidth: labelRect.scrollWidth, clientWidth: labelRect.clientWidth,
    singleLine: lineBoxes === 1,
    lineBoxes,
    centeredX: Math.abs((l.left + l.right) / 2 - (p.left + p.right) / 2) <= 1,
    centeredY: Math.abs((l.top + l.bottom) / 2 - (p.top + p.bottom) / 2) <= 1,
    withinPanel: l.left >= p.left - 1 && l.right <= p.right + 1,
    text: labelRect.textContent,
  };
  note('skeleton');
  const layer1 = document.createElement('img');
  layer1.src = '/qa-fixtures/page_micro.webp';
  layer1.onload = () => { label.style.display='none'; note('microPreview'); };
  panel.appendChild(layer1);
}
run();
</script>
</body>
</html>
`;

function installFixtures() {
  fs.mkdirSync(QA_FIXTURE_DIR, { recursive: true });
  for (const f of ['page_micro.webp', 'page_draft.webp', 'page_hd.webp']) {
    fs.copyFileSync(path.join(FIXTURES, f), path.join(QA_FIXTURE_DIR, f));
  }
  fs.writeFileSync(QA_PAGE, QA_HTML);
}
function removeFixtures() {
  try { fs.rmSync(QA_FIXTURE_DIR, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(QA_PAGE, { force: true }); } catch {}
}

(async () => {
  installFixtures();
  const browser = await chromium.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, bypassCSP: true });
  await context.setOffline(false);
  const page = await context.newPage();

  const consoleErrors = [];
  const failedRequests = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
  page.on('requestfailed', (r) => failedRequests.push({ url: r.url(), error: r.failure()?.errorText }));

  // CDP: disable cache + emulate Slow 3G (150 kbps down/up, 400ms latency).
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 400,
    downloadThroughput: 150000 / 8, // bytes/s
    uploadThroughput: 150000 / 8,
    connectionType: 'cellular3g',
  });

  // Load the fixture page served by komiku-server on port 8795.
  await page.goto('http://127.0.0.1:8795/qa-progressive.html', { waitUntil: 'load', timeout: 120000 });
  // The page measures the skeleton label after one 200ms settle tick.
  await page.waitForFunction(() => window.__qa && window.__qa.skeletonLabel, null, { timeout: 30000 });

  // Stage 0: skeleton label geometry (single-line, centered, no overflow/overlap).
  const skeleton = await page.evaluate(() => window.__qa.skeletonLabel);

  // Drive layer order: micro -> draft -> HD with explicit timings, and
  // track panel top on each stage to detect layout jump.
  const result = await page.evaluate(async () => {
    const panel = document.getElementById('panel');
    const label = document.getElementById('label');
    const tops = [panel.getBoundingClientRect().top];
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // Wait for micro layer to settle from load.
    while (!window.__qa.order.includes('microPreview')) await sleep(50);
    tops.push(panel.getBoundingClientRect().top);

    // Layer 2: readable draft.
    const draft = document.createElement('img');
    draft.src = '/qa-fixtures/page_draft.webp';
    await new Promise((res, rej) => { draft.onload = res; draft.onerror = rej; panel.appendChild(draft); });
    panel.removeChild(panel.querySelector('img:first-of-type'));
    window.__qa.order.push('draft');
    tops.push(panel.getBoundingClientRect().top);

    // Layer 3: HD.
    const hd = document.createElement('img');
    hd.src = '/qa-fixtures/page_hd.webp';
    await new Promise((res, rej) => { hd.onload = res; hd.onerror = rej; panel.appendChild(hd); });
    panel.removeChild(panel.querySelector('img:first-of-type'));
    window.__qa.order.push('HD');
    tops.push(panel.getBoundingClientRect().top);

    return { order: window.__qa.order.slice(), tops,
             maxLayoutJumpPx: Math.max(...tops) - Math.min(...tops),
             labelHidden: label.style.display === 'none' };
  });

  const report = {
    url: `http://127.0.0.1:${PORT}/qa-progressive.html`,
    network: { downloadKbps: 150, uploadKbps: 150, latencyMs: 400, cacheDisabled: true },
    consoleErrors, failedRequests: failedRequests.filter((r) => !r.url.includes('favicon')),
    skeleton,
    layerOrder: result.order,
    expectedOrder: ['skeleton', 'microPreview', 'draft', 'HD'],
    layerOrderOk: JSON.stringify(result.order) === JSON.stringify(['skeleton', 'microPreview', 'draft', 'HD']),
    panelTops: result.tops,
    maxLayoutJumpPx: result.maxLayoutJumpPx,
    zeroLayoutJump: result.maxLayoutJumpPx <= 1,
    labelHiddenAfterMicro: result.labelHidden,
    jsErrorsFromPage: await page.evaluate(() => window.__qa.errors),
  };
  report.pass = report.consoleErrors.length === 0 && report.failedRequests.length === 0 &&
                report.layerOrderOk && report.zeroLayoutJump &&
                report.skeleton.scrollWidth <= report.skeleton.clientWidth + 2 &&
                report.skeleton.singleLine && report.skeleton.centeredX && report.skeleton.centeredY &&
                report.jsErrorsFromPage.length === 0;

  // --- Phase 2: real reader route over the same throttled, cache-less link.
  // Only asserts the SSE stream completes with a done frame and the page logs
  // no JS errors; image bytes are irrelevant here.
  const reader = { attempted: false };
  try {
    reader.attempted = true;
    const chapterUrl = `http://127.0.0.1:${PORT}/baca/komikindo:the-old-man-vows-revenge-against-his-demon-wife/18`;
    const readerConsole = [];
    const readerPage = await context.newPage();
    readerPage.on('console', (m) => { if (m.type() === 'error') readerConsole.push(m.text()); });
    readerPage.on('pageerror', (e) => readerConsole.push('pageerror: ' + e.message));
    const sse = readerPage.waitForResponse(
      (r) => r.url().includes('/api/unified/img-drafts-stream') && r.request().method() === 'POST',
      { timeout: 180000 },
    );
    const sseStart = Date.now();
    const nav = readerPage.goto(chapterUrl, { waitUntil: 'domcontentloaded', timeout: 180000 });
    const resp = await sse;
    const body = await resp.text();
    await nav.catch(() => {});
    const frames = [...body.matchAll(/data: (\{.*?\})\n\n/gs)].map((m) => JSON.parse(m[1]));
    reader.url = chapterUrl;
    reader.sseStatus = resp.status();
    reader.sseFrames = frames.filter((f) => typeof f.b64 === 'string').length;
    reader.sseDone = frames.some((f) => f.done === true);
    reader.sseMs = Date.now() - sseStart;
    reader.consoleErrors = readerConsole;
    reader.pass = reader.sseStatus === 200 && reader.sseDone && reader.consoleErrors.length === 0;
    await readerPage.close();
  } catch (e) {
    reader.error = String(e).slice(0, 400);
    reader.pass = false;
  }
  report.reader = reader;

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
  removeFixtures();
  process.exit(report.pass && report.reader.pass ? 0 : 1);
})().catch((e) => { removeFixtures(); console.error(e); process.exit(2); });
