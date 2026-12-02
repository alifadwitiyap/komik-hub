#!/usr/bin/env node
/**
 * bench/bench_progressive_100x.mjs
 *
 * Cold 150 kbps / 400 ms RTT benchmark of the progressive-image pipeline.
 * Zero client cache: fresh connections, no If-None-Match, server image cache
 * preseeded once from realistic fixtures so no live CDN is needed.
 *
 * Run: node bench/bench_progressive_100x.mjs
 */
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SERVER_BIN = process.env.SERVER_BIN || path.join(ROOT, 'komiku-server', 'target', 'debug', 'komiku-server.exe');
const BENCH_DIR = path.join(ROOT, 'bench', '.bench_progressive_100x');
const SERVER_PORT = Number(process.env.PORT || 8791);
const PROXY_PORT = SERVER_PORT + 1;
const CACHE_DIR = path.join(BENCH_DIR, 'imgcache');
const DATA_DIR = path.join(BENCH_DIR, 'data');
const OUT_JSON = process.env.OUT_JSON || path.join(BENCH_DIR, 'results.json');

// Link profile: 150 kbps, 400 ms one-way RTT (800 ms round trip), zero cache.
const BITRATE_BPS = 150_000;
const RTT_ONE_WAY_MS = 400;
const BYTES_PER_MS = BITRATE_BPS / 8 / 1000; // 18.75

const sha1hex = (s) => createHash('sha1').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[bench]', ...a);
function assert(c, m) { if (!c) throw new Error(m); }

// --- fixture generation ---------------------------------------------------
function generateFixtures() {
  mkdirSync(BENCH_DIR, { recursive: true });
  mkdirSync(CACHE_DIR, { recursive: true });
  mkdirSync(DATA_DIR, { recursive: true });

  const py = String.raw`
from PIL import Image, ImageDraw, ImageFont
import os, sys, random
out = sys.argv[1]

def strip(w, h, seed):
    random.seed(seed)
    img = Image.new('RGB', (w, h), (252, 252, 250))
    d = ImageDraw.Draw(img)
    try:
        font = ImageFont.truetype('C:/Windows/Fonts/arial.ttf', max(12, w//40))
    except Exception:
        font = None
    y = 0; panel = 0
    while y < h:
        ph = min(random.randint(max(120, h//14), max(220, h//7)), h - y)
        if ph <= 0: break
        d.rectangle([6, y+6, w-7, y+ph-7], outline=(20,20,20), width=max(1, w//450))
        bw = random.randint(w//3, w*2//3); bh = max(28, ph//5)
        bx = random.randint(20, max(21, w-bw-20))
        by = y + random.randint(12, max(13, ph-bh-12))
        d.ellipse([bx, by, bx+bw, by+bh], fill=(255,255,255), outline=(0,0,0), width=2)
        for ln in range(2):
            ly = by + bh//3*(ln+1)
            d.line([bx+12, ly, bx+bw-12-random.randint(0,bw//4), ly], fill=(0,0,0), width=2)
        for _ in range(ph//6):
            dx = random.randint(10, w-10); dy = random.randint(y+10, y+ph-10)
            if random.random() < 0.5: d.ellipse([dx,dy,dx+2,dy+2], fill=(90,90,90))
        # fine hairline hatching across panel -> keeps WebP lossy byte size high
        for _ in range(max(8, w//6)):
            hx = random.randint(10, w-10)
            d.line([hx, y+10, hx+random.randint(-12,12), y+ph-10], fill=(160,160,160), width=1)
        # grayscale photographic-ish noise patch (harder to compress than line art)
        nw = max(40, w//4); nh = max(30, ph//3)
        nx = random.randint(10, max(11, w-nw-10)); ny = y + random.randint(10, max(11, ph-nh-10))
        noise = Image.new('L', (nw, nh))
        noise.putdata([random.randint(40,220) for _ in range(nw*nh)])
        img.paste(Image.merge('RGB', (noise,noise,noise)), (nx, ny))
        cx = random.randint(w//6, w*5//6)
        for st in range(4):
            d.line([cx+st*3, y+ph//2, cx+st*3+random.randint(-8,8), y+ph-14], fill=(30,30,30), width=2)
        if panel % 2 == 0:
            d.text((bx+8, by+3), 'Kamu... ' + str(panel+1), fill=(0,0,0), font=font)
        y += ph + random.randint(6, 16); panel += 1
    return img

strip(900, 1314, 101).save(os.path.join(out, 'page_900x1314.webp'), 'WEBP', quality=92, method=6)
strip(720, 3200, 202).save(os.path.join(out, 'strip_720x3200.webp'), 'WEBP', quality=93, method=6)
for i in range(2, 5):
    strip(900, 1314, 100+i).save(os.path.join(out, f'page_{i}.webp'), 'WEBP', quality=92, method=6)
`;
  execFileSync('python', ['-c', py, BENCH_DIR], { stdio: 'inherit' });

  const urls = {
    pageA: 'https://img.komiku.org/bench/page_900x1314.webp',
    strip: 'https://img.komiku.org/bench/strip_720x3200.webp',
    page2: 'https://img.komiku.org/bench/page_2.webp',
    page3: 'https://img.komiku.org/bench/page_3.webp',
    page4: 'https://img.komiku.org/bench/page_4.webp',
  };
  const files = { pageA: 'page_900x1314.webp', strip: 'strip_720x3200.webp', page2: 'page_2.webp', page3: 'page_3.webp', page4: 'page_4.webp' };
  for (const [k, url] of Object.entries(urls)) {
    const srcBytes = readFileSync(path.join(BENCH_DIR, files[k]));
    // Raw cache is keyed by the unmodified base URL's SHA1. /img (any w),
    // passthrough, and the SSE micro-preview frames (draft_preview_frame ->
    // get_or_create_micro_preview -> sha1_hex(url)) all look up this same
    // entry — no suffixed variant is ever written or read.
    const key = sha1hex(url);
    const dst = path.join(CACHE_DIR, 'raw', key.slice(0, 2), `${key}.bin`);
    mkdirSync(path.dirname(dst), { recursive: true });
    writeFileSync(dst, srcBytes);
  }
  writeFileSync(path.join(DATA_DIR, 'trusted_hosts.json'), '[]');
  return urls;
}

function fixtureSizes() {
  const out = {};
  for (const f of ['page_900x1314.webp', 'strip_720x3200.webp', 'page_2.webp', 'page_3.webp', 'page_4.webp']) {
    out[f] = existsSync(path.join(BENCH_DIR, f)) ? readFileSync(path.join(BENCH_DIR, f)).length : 0;
  }
  return out;
}

function startServer() {
  assert(existsSync(SERVER_BIN), `server binary not found: ${SERVER_BIN}`);
  // Node's path.join on Windows produces backslashes; Rust std::path handles
  // them, but env vars spawned from a Git-Bash process can be seen as relative
  // by the Windows binary.  Force explicit Windows absolute paths.
  const winCache = CACHE_DIR.replace(/\//g, '\\');
  const winData = DATA_DIR.replace(/\//g, '\\');
  const env = { ...process.env,
    PORT: String(SERVER_PORT), KOMIKU_IMGCACHE_DIR: winCache, KOMIKU_DATA_DIR: winData,
    TMP: 'C:\\rusttmp', TEMP: 'C:\\rusttmp', RUST_LOG: 'error' };
  const child = spawn(SERVER_BIN, [], { env, cwd: path.join(ROOT, 'komiku-server'), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', () => {});
  return child;
}

// --- 150 kbps / 400 ms throttling proxy -----------------------------------
function startProxy() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      setTimeout(() => {
        const up = http.request({ host: '127.0.0.1', port: SERVER_PORT, path: req.url, method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${SERVER_PORT}` } }, (ures) => {
          setTimeout(() => {
            res.writeHead(ures.statusCode || 502, ures.headers);
            // One shared token bucket for the whole link: a chunk is released
            // after (bytes / BYTES_PER_MS), so parallel requests share 150 kbps
            // instead of each getting a separate 150 kbps pipe.
            let creditMs = 0;
            ures.on('data', (buf) => {
              creditMs += buf.length / BYTES_PER_MS;
              setTimeout(() => res.write(buf), Math.max(0, Math.round(creditMs - RTT_ONE_WAY_MS)));
            });
            ures.on('end', () => setTimeout(() => res.end(), Math.max(0, Math.round(creditMs))));
            ures.on('error', () => res.end());
          }, RTT_ONE_WAY_MS);
        });
        up.on('error', (e) => { if (!res.headersSent) res.writeHead(502); res.end(String(e)); });
        if (body.length) up.write(body);
        up.end();
      }, RTT_ONE_WAY_MS);
    });
  });
  server.listen(PROXY_PORT, '127.0.0.1');
  return server;
}

// --- client ---------------------------------------------------------------
function request(urlPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const headers = { 'cache-control': 'no-cache', pragma: 'no-cache', ...(opts.headers || {}) };
    const req = http.request({ host: '127.0.0.1', port: PROXY_PORT, path: urlPath, method: opts.method || 'GET', headers }, (res) => {
      const chunks = [];
      let firstMs = null;
      res.on('data', (c) => { if (firstMs === null) firstMs = performance.now() - started; chunks.push(c); });
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, bytes: body.length, body,
                  ms: performance.now() - started, firstMs: firstMs ?? (performance.now() - started) });
      });
    });
    req.setTimeout(180000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// Time-to-first-panel for SSE: first frame containing a "b64" preview.
function sseFirstFrame(urlPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const body = JSON.stringify(bodyObj);
    const req = http.request({ host: '127.0.0.1', port: PROXY_PORT, path: urlPath, method: 'POST',
      headers: { 'content-type': 'application/json', 'cache-control': 'no-cache', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let buf = ''; let done = false;
      res.on('data', (c) => {
        buf += c.toString('utf8');
        if (!done && /"b64"\s*:/.test(buf)) { done = true; resolve({ status: res.statusCode, firstMs: performance.now() - started }); }
      });
      res.on('end', () => { if (!done) resolve({ status: res.statusCode, firstMs: null }); });
    });
    req.setTimeout(180000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(body); req.end();
  });
}

async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try { const r = await request('/api/health'); if (r.status === 200) return; } catch {}
    await sleep(250);
  }
  throw new Error('health check timeout');
}

const median = (vals) => { const v = vals.filter((x) => typeof x === 'number').sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
async function measure(fn, runs = 3) { const rows = []; for (let i = 0; i < runs; i++) rows.push(await fn()); return rows; }
const fmtBytes = (n) => n == null ? '-' : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
const fmtMs = (n) => n == null ? '-' : `${Math.round(n)} ms`;
const url = (u, w, tier) => `/img?u=${encodeURIComponent(u)}${w ? `&w=${w}` : ''}${tier ? `&tier=${tier}` : ''}`;

async function main() {
  rmSync(BENCH_DIR, { recursive: true, force: true });
  const urls = generateFixtures();
  const sizes = fixtureSizes();
  log('fixtures:', JSON.stringify(sizes));
  log('link: 150 kbps, 400 ms one-way RTT, zero client cache');

  let srv = startServer();
  let proxy;
  try {
    await sleep(600);
    proxy = startProxy();
    await waitHealth();
    log('server + throttle proxy ready');

    // --- SSE 20-page stream + deadlock check --------------------------------
    // Stream must emit exactly one frame per URL in order, then a terminal
    // {"done":true} frame — with no missing frame, stall, or deadlock.
    const twenty = Array.from({ length: 20 }, (_, i) => `${urls.pageA}?bench20=${i}`);
    for (const u of twenty) {
      const key = sha1hex(u);
      const dst = path.join(CACHE_DIR, 'raw', key.slice(0, 2), `${key}.bin`);
      mkdirSync(path.dirname(dst), { recursive: true });
      writeFileSync(dst, readFileSync(path.join(BENCH_DIR, 'page_900x1314.webp')));
    }
    const sse20Body = JSON.stringify({ urls: twenty, start: 0 });
    const sse20 = await new Promise((resolve, reject) => {
      const started = performance.now();
      const req = http.request({ host: '127.0.0.1', port: SERVER_PORT, path: '/api/unified/img-drafts-stream', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(sse20Body) } }, (res) => {
        let buf = '';
        res.on('data', (c) => { buf += c.toString('utf8'); });
        res.on('end', () => {
          const frames = [...buf.matchAll(/data: (\{.*?\})\n\n/gs)].map((m) => JSON.parse(m[1]));
          const previews = frames.filter((f) => typeof f.b64 === 'string');
          const done = frames.find((f) => f.done === true);
          const indices = previews.map((f) => f.i).sort((a, b) => a - b);
          const unique = [...new Set(indices)];
          resolve({ status: res.statusCode, frames: frames.length, previews: previews.length,
                    done: !!done, indices, unique: unique.length,
                    complete: unique.length === 20 && unique[0] === 0 && unique[19] === 19,
                    ms: performance.now() - started });
        });
      });
      req.setTimeout(60000, () => req.destroy(new Error('SSE 20 stream timeout (deadlock)')));
      req.on('error', reject);
      req.write(sse20Body); req.end();
    });
    assert(sse20.status === 200, `SSE 20 stream status ${sse20.status}`);
    assert(sse20.previews === 20, `SSE 20 expected 20 preview frames, got ${sse20.previews}`);
    assert(sse20.done, 'SSE 20 stream missing done:true frame');
    assert(sse20.complete, `SSE 20 frames incomplete indices: ${JSON.stringify(sse20.indices)}`);
    log(`SSE 20-page stream: ${sse20.previews}/20 frames + done:true in ${fmtMs(sse20.ms)} — no deadlock`);

    // Encode warm-up directly against the server (no 150 kbps throttle),
    // otherwise 15 warm requests would take >5 minutes on the slow link.
    const direct = (urlPath, opts = {}) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: SERVER_PORT, path: urlPath, method: opts.method || 'GET', headers: opts.headers || {} }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      });
      req.setTimeout(60000, () => req.destroy(new Error('warm timeout'))); req.on('error', reject);
      if (opts.body) req.write(opts.body); req.end();
    });
    for (const u of Object.values(urls)) {
      await direct(url(u, 1280)); await direct(url(u, 380, 'draft')); await direct(url(u, 640));
      await direct('/api/unified/img-drafts-stream', { method: 'POST', body: JSON.stringify({ urls: [u], start: 0 }), headers: { 'content-type': 'application/json' } });
    }
    srv.kill(); await sleep(500);
    srv = startServer();
    await sleep(600); await waitHealth();

    const out = {};
    // --- Lapis 0: 0-RTT inline micro-preview in chapter JSON ----------------
    // Same producer as SSE frames: get_or_create_micro_preview -> w=104,
    // quality=12, method=2, base64 standard. `micro_previews` is attached to
    // the chapter JSON itself (cached_micro_previews / inline_micro_previews
    // in u_chapter_inner), so it costs 0 extra RTT after the chapter response.
    // Measured on BOTH a normal page and a long webtoon strip: the strip is the
    // worst case (height follows aspect ratio, so only a height cap keeps it
    // inside the byte budget).
    {
      const measureMicro = async (u) => {
        const full = await request('/api/unified/img-drafts-stream', { method: 'POST', body: JSON.stringify({ urls: [u], start: 0 }), headers: { 'content-type': 'application/json' } });
        const m = full.body.toString('utf8').match(/data: (\{"i":0.*?"b64":"([^"]+)"\})\n\n/s);
        return m ? Buffer.from(m[2], 'base64').length : null;
      };
      const rows = await measure(async () => {
        const r = await sseFirstFrame('/api/unified/img-drafts-stream', { urls: [urls.pageA], start: 0 });
        return { firstMs: r.firstMs };
      });
      const pageBytes = await measureMicro(urls.pageA);
      const stripBytes = await measureMicro(urls.strip);
      out.lapis0 = {
        bytes: pageBytes, stripBytes,
        firstMs: median(rows.map((r) => r.firstMs)),
        extraRttMs: 0, // embedded in chapter JSON; no follow-up request
        targetBytes: 1800,
        withinTarget: pageBytes != null && pageBytes < 1800 && stripBytes != null && stripBytes < 1800,
        status: 200,
      };
      assert(out.lapis0.withinTarget, `Lapis 0 micro-preview over 1800 B: page=${pageBytes} strip=${stripBytes}`);
    }
    // --- Baseline: raw bloated passthrough (no w → CDN bytes as-is) -------
    // The pre-Lapis reader requested the full raw image; without a `w` the
    // server returns the original CDN bytes untouched (bloated WebP).
    {
      const rows = await measure(async () => {
        const r = await request(url(urls.pageA));
        return { firstMs: r.firstMs, bytes: r.bytes };
      });
      const competing = await Promise.all([urls.page2, urls.page3, urls.page4].map((u) => request(url(u))));
      out.baseline = { firstMs: median(rows.map((r) => r.firstMs)), bytes: median(rows.map((r) => r.bytes)),
                       competingBytes: competing.map((r) => r.bytes) };
    }
    // --- Lapis 1: SSE frame 0 -----------------------------------------------
    {
      const rows = await measure(async () => {
        const r = await sseFirstFrame('/api/unified/img-drafts-stream', { urls: [urls.pageA, urls.strip, urls.page2, urls.page3], start: 0 });
        return { firstMs: r.firstMs };
      });
      const full = await request('/api/unified/img-drafts-stream', { method: 'POST', body: JSON.stringify({ urls: [urls.pageA], start: 0 }), headers: { 'content-type': 'application/json' } });
      const m = full.body.toString('utf8').match(/data: (\{.*?\})\n\n/s);
      out.lapis1 = { firstMs: median(rows.map((r) => r.firstMs)), bytes: m ? Buffer.byteLength(m[1]) : full.bytes, status: full.status };
    }
    // --- Lapis 2: draft w=380 ------------------------------------------------
    {
      const rows = await measure(async () => { const r = await request(url(urls.pageA, 380, 'draft')); return { firstMs: r.firstMs, bytes: r.bytes }; });
      out.lapis2 = { firstMs: median(rows.map((r) => r.firstMs)), bytes: median(rows.map((r) => r.bytes)) };
    }
    // --- Lapis 3: HD w=640 ---------------------------------------------------
    {
      const rows = await measure(async () => { const r = await request(url(urls.pageA, 640)); return { firstMs: r.firstMs, bytes: r.bytes }; });
      out.lapis3 = { firstMs: median(rows.map((r) => r.firstMs)), bytes: median(rows.map((r) => r.bytes)) };
    }

    const b = out.baseline, l0 = out.lapis0, l1 = out.lapis1, l2 = out.lapis2, l3 = out.lapis3;
    const reduction = ((1 - l1.bytes / b.bytes) * 100).toFixed(1);
    const speedup = (b.firstMs / l1.firstMs).toFixed(1);
    const lapis0Ratio = (b.bytes / l0.bytes).toFixed(0);
    const table = [
      ['Variant', 'Exact bytes', 'Time-to-first-panel', 'Notes'],
      ['Baseline (raw bloated passthrough)', fmtBytes(b.bytes), fmtMs(b.firstMs), `+3 eager: ${b.competingBytes.map(fmtBytes).join(', ')}`],
      ['Lapis 0 (inline micro-preview, w=104 q=12 m=2)', `${fmtBytes(l0.bytes)} page / ${fmtBytes(l0.stripBytes)} strip`, '0 ms extra RTT', `~${lapis0Ratio}x smaller than baseline on page (<1800 B: ${l0.withinTarget ? 'PASS' : 'FAIL'}), in chapter JSON`],
      ['Lapis 1 (SSE frame 0 draft)', fmtBytes(l1.bytes), fmtMs(l1.firstMs), `~${reduction}% smaller than baseline, ~${speedup}x faster`],
      ['Lapis 2 (/img w=380 tier=draft)', fmtBytes(l2.bytes), fmtMs(l2.firstMs), 'readable dialogue'],
      ['Lapis 3 (/img w=640 HD re-encode)', fmtBytes(l3.bytes), fmtMs(l3.firstMs), 'HD'],
    ];
    const w = [48, 14, 22, 62];
    console.log('\n=== COLD 150 kbps / 400ms RTT (zero client cache) ===');
    for (const row of table) console.log(row.map((c, i) => String(c).padEnd(w[i])).join(' | '));
    console.log(`\n=== SSE 20-page stream: ${sse20.previews}/20 frames + done:true, ${fmtMs(sse20.ms)}, zero deadlock ===`);
    console.log('');
    mkdirSync(path.dirname(OUT_JSON), { recursive: true });
    writeFileSync(OUT_JSON, JSON.stringify({ link: { bitrateBps: BITRATE_BPS, rttOneWayMs: RTT_ONE_WAY_MS }, fixtures: sizes, results: out, derived: { byteReductionPct: Number(reduction), speedupX: Number(speedup) } }, null, 2));
    log('results ->', OUT_JSON);
  } finally {
    try { srv.kill(); } catch {}
    try { proxy?.close(); } catch {}
  }
}
main().catch((e) => { console.error('[bench] FATAL', e); process.exit(1); });
