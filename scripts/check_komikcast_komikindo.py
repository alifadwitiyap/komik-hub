#!/usr/bin/env python3
"""Dedicated end-to-end checker for Komikcast and Komikindo.

Modes:
  api      - unified health, series, chapter (cold/warm) and proxy image probes
  normal   - headless Chrome CDP check of /baca (Mobile 390x844, DPR 3)
  marathon - headless Chrome CDP check of /maraton with next-chapter chaining

Examples:
  python3 scripts/check_komikcast_komikindo.py --mode all
  python3 scripts/check_komikcast_komikindo.py --mode api --json-out /tmp/report.json
  python3 scripts/check_komikcast_komikindo.py --throttle-kbps 1200

Requires: Python 3, ``websockets`` and /usr/bin/google-chrome (for browser modes).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    import websockets
except ImportError:  # only needed for --mode normal/marathon/all
    websockets = None

CHROME = "/usr/bin/google-chrome"
UA = ("Mozilla/5.0 (Linux; Android 13; SM-S908B) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36")

HANDLES = {
    "komikcast": "the-rebel-of-the-tyrant-noble-familythe-rebel-of-the-tyrant-noble-family",
    "komikindo": "643859-academys-genius-swordmaster",
}
SERIES = {k: f"{k}:{v}" for k, v in HANDLES.items()}
CHAPTERS = {"komikcast": (1, 2), "komikindo": (165, 164)}

# Injection runs at document start, before any <img> exists. It records
# mutations on active <img data-page> nodes and tracks which pages ever bound
# a src, so we can distinguish a legitimate srcset upgrade from load churn.
OBSERVER_JS = r"""
(() => {
  const R = window.__kcCheck = {
    mutations: [], churn: 0, removed: 0, boundPages: {}, seenPages: {},
    bound: {}, loadCount: 0
  };
  const isActive = (n) => n && n.nodeType === 1 && n.tagName === 'IMG' &&
    n.hasAttribute('data-page') && n.getAttribute('data-mounted') !== '0';
  const key = (n) => Number(n.getAttribute('data-b') ?? -1) + ':' + Number(n.getAttribute('data-page') ?? -1);
  const watch = (n) => {
    if (!isActive(n)) return;
    const k = key(n);
    if (!R.seenPages[k]) R.seenPages[k] = 1;
    const src = n.getAttribute('src') || '';
    if (src) {
      R.boundPages[k] = (R.boundPages[k] || 0) + 1;
      R.boundCount = (R.boundCount || 0) + 1;
      // A changed src on the same mounted page (after a byte was already bound)
      // is the churn signature we are looking for.
      if (R.bound[k] && R.bound[k] !== src && R.loadCount > 0) R.churn++;
      R.bound[k] = src;
    }
    if (!n.__kcObserved) {
      n.__kcObserved = true;
      new MutationObserver((recs) => {
        for (const r of recs) {
          if (r.type === 'attributes' && (r.attributeName === 'src' ||
              r.attributeName === 'srcset')) {
            R.mutations.push(k + ':' + r.attributeName);
            if (r.attributeName === 'src') {
              const v = n.getAttribute('src') || '';
              if (v) {
                R.boundPages[k] = (R.boundPages[k] || 0) + 1;
                R.boundCount = (R.boundCount || 0) + 1;
                if (R.bound[k] && R.bound[k] !== v) R.churn++;
                R.bound[k] = v;
              }
            }
          }
        }
      }).observe(n, {attributes: true, attributeFilter: ['src', 'srcset']});
      n.addEventListener('load', () => { R.loadCount++; });
    }
  };
  const scan = () => document.querySelectorAll('img[data-page]').forEach(watch);
  new MutationObserver((recs) => {
    for (const r of recs) {
      if (r.type === 'childList') {
        r.removedNodes.forEach((n) => {
          if (isActive(n)) {
            R.removed++;
            const rk = key(n);
            R.removals[rk] = (R.removals[rk] || 0) + 1;
            R.mutations.push('REMOVED_IMG:' + rk);
          }
        });
        r.addedNodes.forEach((n) => {
          if (n.nodeType === 1) {
            if (isActive(n)) watch(n);
            n.querySelectorAll?.('img[data-page]').forEach(watch);
          }
        });
      } else if (r.type === 'attributes') watch(r.target);
    }
  }).observe(document.documentElement || document,
            {childList: true, subtree: true,
             attributes: true, attributeFilter: ['data-mounted']});
  document.addEventListener('DOMContentLoaded', scan);
  const iv = setInterval(scan, 150);
  setTimeout(() => clearInterval(iv), 180000);
})();
"""

STATE_JS = r"""(() => {
  const R = window.__kcCheck || {};
  const imgs = [...document.querySelectorAll('img[data-page]')];
  const loaded = imgs.filter(i => i.complete && i.naturalWidth > 0);
  const blocks = new Set(imgs.map(i => Number(i.dataset.b ?? -1)).filter(b => b >= 0));
  return JSON.stringify({
    imgCount: imgs.length, loaded: loaded.length,
    srcCount: imgs.filter(i => i.getAttribute('src')).length,
    pageCount: Object.keys(R.seenPages || {}).length,
    blocks: blocks.size,
    maxB: blocks.size ? Math.max(...blocks) : -1,
    mutations: (R.mutations || []).slice(0, 40),
    mutationCount: (R.mutations || []).length,
    churn: R.churn || 0, removed: R.removed || 0, removals: R.removals || {},
    loadCount: R.loadCount || 0,
    boundPages: Object.keys(R.boundPages || {}).length, boundCount: R.boundCount || 0,
    scrollY: Math.round(window.scrollY),
    height: Math.round(document.documentElement.scrollHeight - window.innerHeight)
  });
})()"""

CLEAR_JS = ("(() => { if (window.__kcCheck) { window.__kcCheck.mutations.length = 0; "
           "window.__kcCheck.churn = 0; window.__kcCheck.removed = 0; "
           "window.__kcCheck.boundCount = 0; window.__kcCheck.seenPages = {}; "
           "window.__kcCheck.bound = {}; window.__kcCheck.loadCount = 0; "
           "window.__kcCheck.removals = {}; "
           "for (const n of document.querySelectorAll('img[data-page]')) n.__kcObserved = false; "
           "} })()" )


class Report:
    def __init__(self) -> None:
        self.started_at = time.time()
        self.checks: list[dict] = []
        self.metrics: dict = {}

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        ok = bool(ok)
        self.checks.append({"name": name, "pass": ok, "detail": str(detail)[:500]})
        print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f"  ({detail})" if detail else ""),
              flush=True)
        return ok

    @property
    def failed(self) -> list[dict]:
        return [c for c in self.checks if not c["pass"]]

    def dump(self) -> dict:
        return {
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(self.started_at)),
            "duration_s": round(time.time() - self.started_at, 2),
            "passed": len(self.checks) - len(self.failed),
            "failed": len(self.failed),
            "ok": not self.failed,
            "checks": self.checks,
            "metrics": self.metrics,
        }


def http_get(url: str, timeout: float = 120.0, binary: bool = False):
    """Return (status, headers, body, latency_ms); status is int or error string."""
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Accept": "*/*", "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
    })
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read() if binary else r.read().decode("utf-8", "replace")
            return r.status, dict(r.headers.items()), body, round((time.monotonic() - t0) * 1000)
    except urllib.error.HTTPError as e:
        body = e.read()
        return e.code, dict(e.headers.items()), (body if binary else body.decode("utf-8", "replace")), \
            round((time.monotonic() - t0) * 1000)
    except Exception as e:
        return f"ERR:{type(e).__name__}", {}, "", round((time.monotonic() - t0) * 1000)


def get_json(base: str, path: str, timeout: float = 120.0):
    status, _, body, ms = http_get(base + path, timeout=timeout)
    try:
        return status, json.loads(body), ms
    except (ValueError, TypeError):
        return status, None, ms


def enc(value: str) -> str:
    return urllib.parse.quote(value, safe="")


def proxy_url(base: str, raw: str, width: int = 640) -> str:
    return f"{base}/img/p.webp?u={enc(raw)}&w={width}"


def run_api(base: str, rep: Report) -> None:
    print("\n=== API: health ===")
    status, health, ms = get_json(base, "/api/unified/health?force=1")
    rep.check("health HTTP 200", status == 200, f"status={status} latency={ms}ms")
    sources = {s.get("source"): s for s in (health or {}).get("sources", [])}
    health_metrics = {}
    for source in ("komikcast", "komikindo"):
        s = sources.get(source) or {}
        health_metrics[source] = {
            "ok": s.get("ok"), "latency_ms": s.get("latency_ms"),
            "ewma_ms": s.get("ewma_ms"), "error": s.get("error"),
        }
        rep.check(f"health {source}.ok == true", s.get("ok") is True,
                  f"latency_ms={s.get('latency_ms')} ewma_ms={s.get('ewma_ms')} error={s.get('error')}")
    rep.metrics["health"] = {"latency_ms": ms, "sources": health_metrics}

    for source in ("komikcast", "komikindo"):
        handle = SERIES[source]
        hp = f"/api/unified/series/{enc(handle)}?source={source}"
        print(f"\n=== API: {source} series ===")
        status, data, ms = get_json(base, hp, timeout=180)
        chapters = (data or {}).get("chapters") or []
        rep.check(f"{source} series HTTP 200", status == 200, f"status={status}")
        rep.check(f"{source} series chapters > 0", len(chapters) > 0,
                  f"chapters={len(chapters)} latency={ms}ms")
        rep.metrics.setdefault(source, {})["series"] = {
            "status": status, "chapters": len(chapters), "latency_ms": ms,
        }

        first, second = CHAPTERS[source]
        chapters_info = {}
        for num, tag in ((first, "cold"), (first, "warm"), (second, "next")):
            cp = f"/api/unified/chapter/{enc(handle)}/{num}?source={source}"
            status, data, ms = get_json(base, cp, timeout=180)
            images = (data or {}).get("images") or []
            rep.check(f"{source} chapter {num} [{tag}] HTTP 200", status == 200, f"status={status}")
            rep.check(f"{source} chapter {num} [{tag}] images non-empty", len(images) > 0,
                      f"images={len(images)} latency={ms}ms")
            if source == "komikcast":
                direct = sum("direct-stor.berkasdrive.com" in u for u in images)
                rep.check(f"{source} chapter {num} [{tag}] direct-stor.berkasdrive.com present",
                          direct > 0, f"urls={direct}/{len(images)}")
            else:
                bad = [u for u in images if "%23038" in u or "&#038;" in u]
                rep.check(f"{source} chapter {num} [{tag}] 0 malformed %23038/&#038; URLs",
                          not bad, f"bad={len(bad)} total={len(images)}")
            chapters_info[tag] = {
                "number": num, "status": status, "images": len(images),
                "latency_ms": ms, "sample": images[:5],
            }
            if tag == "next":
                continue
            if source == "komikindo":
                print(f"  probing /img/p.webp for {source} chapter {num} [{tag}] (first 5)")
                probes = []
                for i, raw in enumerate(images[:5], 1):
                    st, hdrs, body, pms = http_get(proxy_url(base, raw), timeout=180, binary=True)
                    ctype = (hdrs.get("Content-Type") or hdrs.get("content-type") or "").split(";")[0].strip().lower()
                    ok = st == 200 and ctype == "image/webp" and len(body) > 0
                    rep.check(f"{source} proxy {num} [{tag}] image #{i} 200/webp/non-empty", ok,
                              f"status={st} ct={ctype or '-'} bytes={len(body)} latency={pms}ms")
                    probes.append({"status": st, "content_type": ctype,
                                   "bytes": len(body), "latency_ms": pms})
                chapters_info[tag]["proxy_probes"] = probes
        rep.metrics[source]["chapters"] = chapters_info


class BrowserSession:
    def __init__(self, base: str, throttle_kbps: int | None, label: str, rep: Report):
        self.base = base
        self.throttle = throttle_kbps
        self.label = label
        self.rep = rep
        self.profile = tempfile.mkdtemp(prefix="kc-ki-check-")
        self.port = self._free_port()
        self.proc: subprocess.Popen | None = None
        self.ws = None
        self.id = 0
        self.events: dict = {}
        self.net: dict = {}
        self.session: str | None = None
        self.observing = False
        self.observe_from = 0.0
        self.first_bind_ts = 0.0

    @staticmethod
    def _free_port() -> int:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]

    async def __aenter__(self):
        flags = [
            CHROME, "--headless=new", "--no-sandbox", "--disable-gpu",
            "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
            "--disable-background-networking", "--disable-extensions",
            "--disable-features=Translate,BackForwardCache",
            f"--user-data-dir={self.profile}",
            f"--remote-debugging-port={self.port}",
            "--remote-allow-origins=*",
            "about:blank",
        ]
        self.proc = subprocess.Popen(flags, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL)
        async def version_endpoint():
            status, _, body, _ = await asyncio.to_thread(
                http_get, f"http://127.0.0.1:{self.port}/json/version", 2.0)
            if status != 200:
                raise RuntimeError(f"version endpoint status {status}")
            return json.loads(body)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                version = await version_endpoint()
                break
            except Exception:
                pass
            await asyncio.sleep(0.25)
        else:
            raise RuntimeError("Chrome DevTools endpoint did not start")
        ws_url = version.get("webSocketDebuggerUrl")
        if not ws_url:
            raise RuntimeError("Chrome did not expose a browser WebSocket")
        self.ws = await websockets.connect(ws_url, max_size=32 * 1024 * 1024,
                                           open_timeout=20, ping_interval=None)
        return self

    async def __aexit__(self, exc_type, exc, tb):
        if self.ws:
            try:
                await self.ws.close()
            except Exception:
                pass
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=5)
            except Exception:
                self.proc.kill()
        shutil.rmtree(self.profile, ignore_errors=True)

    def next_id(self) -> int:
        self.id += 1
        return self.id

    async def new_page(self) -> str:
        res = await cdp_call_browser(self.ws, self.next_id(), "Target.createTarget", {"url": "about:blank"})
        target = res["targetId"]
        res = await cdp_call_browser(self.ws, self.next_id(), "Target.attachToTarget",
                             {"targetId": target, "flatten": True})
        session = res["sessionId"]
        self.session = session
        print(f"  attached CDP session {session}", flush=True)
        # Binding to the session keeps events routed to our WebSocket.
        await self.cmd("Runtime.enable")
        await self.cmd("Page.enable")
        return target

    async def cmd(self, method: str, params: dict | None = None, timeout: float = 30.0):
        msg = {"id": self.next_id(), "method": method, "params": params or {},
               "sessionId": self.session}
        await self.ws.send(json.dumps(msg))
        deadline = time.monotonic() + timeout
        buf = []
        while time.monotonic() < deadline:
            try:
                raw = await asyncio.wait_for(ws_recv(self.ws), timeout=max(0.1, deadline - time.monotonic()))
            except asyncio.TimeoutError:
                break
            m = json.loads(raw)
            if "method" in m:
                self._record_event(m)
                buf.append(m)
                continue
            if m.get("id") == msg["id"]:
                for e in buf:
                    self._record_event(e)
                if "error" in m:
                    raise RuntimeError(f"CDP {method}: {m['error']}")
                return m.get("result", {})
        raise TimeoutError(f"CDP {method} timed out")

    def _record_event(self, m: dict) -> None:
        method, p = m.get("method", ""), m.get("params", {})
        if method.startswith("Network."):
            self.net.setdefault(method, []).append(p)
        elif method in ("Runtime.exceptionThrown", "Log.entryAdded"):
            self.events.setdefault(method, []).append(p)

    async def eval(self, expr: str):
        res = await self.cmd("Runtime.evaluate", {"expression": expr,
                             "returnByValue": True, "awaitPromise": True})
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS exception: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")

    async def setup(self) -> None:
        await self.cmd("Page.enable")
        await self.cmd("Runtime.enable")
        await self.cmd("Network.enable")
        await self.cmd("Log.enable")
        await self.cmd("Emulation.setDeviceMetricsOverride", {
            "width": 390, "height": 844, "deviceScaleFactor": 3, "mobile": True,
        })
        await self.cmd("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 5})
        await self.cmd("Emulation.setUserAgentOverride", {"userAgent": UA})
        if self.throttle:
            kbps = max(1, int(self.throttle))
            bps = int(kbps * 1000 / 8)
            await self.cmd("Network.emulateNetworkConditions", {
                "offline": False, "latency": 120,
                "downloadThroughput": bps, "uploadThroughput": max(1, bps // 2),
                "connectionType": "cellular3g",
            })
            print(f"  network throttled to {kbps} kbps via CDP", flush=True)
        await self.cmd("Page.addScriptToEvaluateOnNewDocument", {"source": OBSERVER_JS})

    def reset_events(self) -> None:
        self.net.clear()
        self.events.clear()
        self.observing = False

    async def begin_observation(self) -> None:
        """Mark the point after which network requests are under test."""
        self.observing = True
        self.observe_from = time.time()  # CDP requestWillBeSent timestamps are epoch seconds
        bound = await self.eval(
            "(() => { const e = document.querySelector('img[data-page][src]'); "
            "return e && e.complete && e.naturalWidth > 0 ? 1 : 0; })()")
        self.first_bind_ts = time.time() if not bound else 0.0

    async def navigate(self, path: str, settle: float = 6.0) -> None:
        url = self.base + path
        print(f"  navigate {url}", flush=True)
        self.reset_events()
        res = await self.cmd("Page.navigate", {"url": url})
        print(f"  Page.navigate result: {res}", flush=True)
        await asyncio.sleep(settle)
        check = json.loads(await self.eval(
            "JSON.stringify({url: location.href, imgs: document.querySelectorAll('img[data-page]').length})"))
        print(f"  page now: {check}", flush=True)

    async def scroll(self, steps: int = 10, delay: float = 0.7) -> None:
        for _ in range(steps):
            await self.eval("window.scrollBy(0, Math.max(800, window.innerHeight * 0.9))")
            await asyncio.sleep(delay)

    def net_summary(self) -> dict:
        reqs = self.net.get("Network.requestWillBeSent", [])
        resps = self.net.get("Network.responseReceived", [])
        finished = self.net.get("Network.loadingFinished", [])
        failed = self.net.get("Network.loadingFailed", [])
        status_by_id = {r["requestId"]: (r.get("response") or {}).get("status")
                        for r in resps}
        mime_by_id = {r["requestId"]: (r.get("response") or {}).get("mimeType", "")
                      for r in resps}
        url_by_id = {r["requestId"]: (r.get("request") or {}).get("url", "") for r in reqs}
        failed_ids = {f["requestId"] for f in failed}
        finished_ids = {f["requestId"] for f in finished}
        image_ids = {rid for rid, mime in mime_by_id.items()
                     if mime.startswith("image/") or "/img/p.webp" in url_by_id.get(rid, "")}
        image_ids.update(f["requestId"] for f in failed
                         if f.get("type") == "Image" or
                         "/img/p.webp" in url_by_id.get(f["requestId"], ""))
        orb = [f for f in failed if "ERR_BLOCKED_BY_ORB" in (f.get("errorText") or "")]
        image_failures = [f for f in failed if f["requestId"] in image_ids]
        canceled = [f for f in failed if f.get("canceled") and f["requestId"] in image_ids]
        unfinished = [rid for rid in image_ids if rid not in finished_ids and rid not in failed_ids]
        return {
            "requests": len(reqs), "responses": len(resps),
            "images": len(image_ids),
            "orb": len(orb), "orb_samples": [f.get("errorText") for f in orb[:3]],
            "image_failed": len(image_failures),
            "image_failed_samples": [{"url": url_by_id.get(f["requestId"], "")[:180],
                                      "error": f.get("errorText")} for f in image_failures[:5]],
            "canceled": len(canceled),
            "unfinished_images": len(unfinished),
            "non_200_images": [{"url": url_by_id.get(rid, "")[:180], "status": status_by_id.get(rid)}
                               for rid in image_ids
                               if status_by_id.get(rid) not in (None, 200, 304, 0)][:10],
            "image_urls": [u for u in url_by_id.values() if "/img/p.webp" in u][:20],
            "draft_stream_requests": sum("/api/unified/img-drafts-stream" in u
                                         for u in self._observed_urls(url_by_id)),
            "direct_stor_requests": sum("direct-stor.berkasdrive.com" in u
                                        for u in url_by_id.values()),
            "chapter_api_responses": sum("/api/unified/chapter/" in u for u in url_by_id.values()),
            "_url_by_id": url_by_id, "_status_by_id": status_by_id,
            "_mime_by_id": mime_by_id, "_failed": failed,
        }

    def _observed_urls(self, url_by_id: dict) -> list:
        if not self.observing:
            return list(url_by_id.values())
        return [r["request"]["url"] for r in self.net.get("Network.requestWillBeSent", [])
                if r.get("timestamp", 0) >= self.observe_from and
                (not self.first_bind_ts or r.get("timestamp", 0) >= self.first_bind_ts)]

    def _is_image_req(self, rid: str) -> bool:
        for r in self.net.get("Network.responseReceived", []):
            if r["requestId"] == rid:
                return (r.get("type") == "Image" or
                        (r.get("response") or {}).get("mimeType", "").startswith("image/"))
        return False

    def assert_net(self, prefix: str) -> dict:
        s = self.net_summary()
        s.pop("_url_by_id", None); s.pop("_status_by_id", None)
        s.pop("_mime_by_id", None); s.pop("_failed", None)
        self.rep.check(f"{prefix}: 0 ERR_BLOCKED_BY_ORB", s["orb"] == 0,
                       f"orb={s['orb']} {s['orb_samples']}")
        self.rep.check(f"{prefix}: 0 failed/canceled image requests",
                       s["image_failed"] == 0 and s["canceled"] == 0,
                       f"failed={s['image_failed']} canceled={s['canceled']} samples={s['image_failed_samples']}")
        self.rep.check(f"{prefix}: 0 non-200 image responses", not s["non_200_images"],
                       f"bad={s['non_200_images']}")
        return s


async def cdp_call_browser(ws, msg_id: int, method: str, params: dict | None = None,
                           timeout: float = 45.0):
    await ws.send(json.dumps({"id": msg_id, "method": method, "params": params or {}}))
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        raw = await asyncio.wait_for(ws.recv(), timeout=max(0.1, deadline - time.monotonic()))
        msg = json.loads(raw)
        if msg.get("method") in ("Target.attachedToTarget", "Target.detachedFromTarget"):
            continue
        if msg.get("id") == msg_id:
            if "error" in msg:
                raise RuntimeError(f"CDP {method}: {msg['error']}")
            return msg.get("result", {})
    raise TimeoutError(f"CDP {method} timed out")


async def ws_recv(ws):
    return await ws.recv()


async def run_browser_page(browser: BrowserSession, path: str, prefix: str,
                           mode: str, rep: Report) -> dict:
    await browser.navigate(path, settle=7.0)
    # Clear observer history right before scrolling: the initial settle window
    # legitimately binds src/srcset and upgrades to HD; only churn observed
    # AFTER this point (while progressively loading panels) is a defect.
    await browser.eval(CLEAR_JS)
    await browser.begin_observation()
    await browser.scroll(steps=10, delay=0.65)
    await asyncio.sleep(2.0)
    state = json.loads(await browser.eval(STATE_JS))
    if state["imgCount"] == 0:
        diag = await browser.eval("JSON.stringify({url: location.href, html: document.body ? document.body.innerText.slice(0,1200) : '', title: document.title})")
        print(f"  diagnostic: {diag}", flush=True)
    net = browser.assert_net(prefix)
    rep.check(f"{prefix}: panels loaded >= 5", state["loaded"] >= 5,
              f"loaded={state['loaded']} imgs={state['imgCount']} bound={state['boundPages']} "
              f"scrollY={state['scrollY']}/{state['height']}")
    rep.check(f"{prefix}: 0 mid-load REMOVED_IMG / src reload churn",
              state["churn"] == 0 and not [v for v in state["removals"].values() if v > 2],
              f"churn={state['churn']} removed={state['removed']} removals={state['removals']} "
              f"mutations={state['mutationCount']} samples={state['mutations'][:5]}")
    if mode == "normal":
        if "source=komikcast" in path:
            rep.check(f"{prefix}: panels use direct-stor.berkasdrive.com",
                      net["direct_stor_requests"] > 0,
                      f"direct_requests={net['direct_stor_requests']}")
            rep.check(f"{prefix}: 0 /api/unified/img-drafts-stream requests",
                      net["draft_stream_requests"] == 0,
                      f"draft_requests={net['draft_stream_requests']}")
        if "source=komikindo" in path:
            rep.check(f"{prefix}: panels route via /img/p.webp", len(net["image_urls"]) > 0,
                      f"proxy_requests={len(net['image_urls'])}")
            rep.check(f"{prefix}: /img/p.webp panels HTTP 200",
                      not [u for u in net["non_200_images"] if "/img/p.webp" in u["url"]],
                      f"bad={net['non_200_images'][:3]}")
    return {"state": state, "net": net}


async def run_browser(base: str, throttle: int | None, modes: list[str], rep: Report) -> None:
    if websockets is None:
        raise RuntimeError("websockets is required for browser modes (pip install websockets)")
    if not os.path.exists(CHROME) or not os.access(CHROME, os.X_OK):
        raise RuntimeError(f"{CHROME} not found or not executable")
    handle_cast = SERIES["komikcast"]
    handle_ind = SERIES["komikindo"]
    async with BrowserSession(base, throttle, "browser", rep) as browser:
        await browser.new_page()
        await browser.setup()
        if "normal" in modes:
            print("\n=== Normal /baca ===")
            cases = [
                (f"/baca/{enc(handle_cast)}/1?source=komikcast", "normal mobile komikcast explicit"),
                (f"/baca/{enc(handle_cast)}/1", "normal mobile komikcast auto"),
                (f"/baca/{enc(handle_ind)}/165?source=komikindo", "normal mobile komikindo explicit"),
            ]
            rep.metrics["normal"] = {}
            for path, prefix in cases:
                rep.metrics["normal"][prefix] = await run_browser_page(
                    browser, path, prefix, "normal", rep)
        if "marathon" in modes:
            print("\n=== Marathon /maraton ===")
            cases = [
                (f"/maraton/{enc(handle_cast)}/1?source=komikcast", "marathon komikcast"),
                (f"/maraton/{enc(handle_ind)}/164?source=komikindo", "marathon komikindo"),
            ]
            rep.metrics["marathon"] = {}
            for path, prefix in cases:
                await browser.navigate(path, settle=8.0)
                await browser.eval(CLEAR_JS)
                before = json.loads(await browser.eval(STATE_JS))
                await browser.scroll(steps=18, delay=0.65)
                await asyncio.sleep(2.0)
                after = json.loads(await browser.eval(STATE_JS))
                net = browser.assert_net(prefix)
                chained = (net["chapter_api_responses"] >= 2 or
                           after["blocks"] >= 2 or
                           after["pageCount"] > before["pageCount"])
                rep.check(f"{prefix}: 2nd chapter block chained", chained,
                          f"before_pages={before['pageCount']} after_pages={after['pageCount']} "
                          f"blocks={after['blocks']} maxB={after['maxB']} "
                          f"chapter_api={net['chapter_api_responses']}")
                rep.check(f"{prefix}: panels loaded >= 5", after["loaded"] >= 5,
                          f"loaded={after['loaded']} imgs={after['imgCount']}")
                rep.check(f"{prefix}: 0 mid-load REMOVED_IMG / src reload churn",
                          after["churn"] == 0 and
                          not [v for v in after["removals"].values() if v > 2],
                          f"churn={after['churn']} removed={after['removed']} "
                          f"mutations={after['mutationCount']} samples={after['mutations'][:5]}")
                net.pop("_url_by_id", None); net.pop("_status_by_id", None)
                net.pop("_mime_by_id", None); net.pop("_failed", None)
                rep.metrics["marathon"][prefix] = {"before": before, "after": after, "net": net}


def main() -> int:
    ap = argparse.ArgumentParser(description="Komikcast & Komikindo end-to-end checker")
    ap.add_argument("--base-url", default="http://localhost:8780")
    ap.add_argument("--mode", choices=["all", "api", "normal", "marathon"], default="all")
    ap.add_argument("--throttle-kbps", type=int, default=None,
                    help="optional CDP network throttle in kbps (e.g. 1200)")
    ap.add_argument("--json-out", default=None, help="write structured JSON report here")
    args = ap.parse_args()
    base = args.base_url.rstrip("/")
    rep = Report()
    print(f"Komikcast/Komikindo checker  base={base}  mode={args.mode}")
    modes = ["api", "normal", "marathon"] if args.mode == "all" else [args.mode]
    try:
        if "api" in modes:
            run_api(base, rep)
        if "normal" in modes or "marathon" in modes:
            asyncio.run(run_browser(base, args.throttle_kbps, modes, rep))
    except KeyboardInterrupt:
        print("\nINTERRUPTED", flush=True)
        return 130
    except Exception as e:
        rep.check("runner completed without exception", False, f"{type(e).__name__}: {e}")
    report = rep.dump()
    if args.json_out:
        try:
            with open(args.json_out, "w", encoding="utf-8") as f:
                json.dump(report, f, indent=2, ensure_ascii=False)
            print(f"\nJSON report: {args.json_out}")
        except Exception as e:
            print(f"\nCould not write JSON report: {e}")
    print("\n" + "=" * 60)
    print(f"SUMMARY: {report['passed']} PASS / {report['failed']} FAIL "
          f"({report['duration_s']}s) -> {'PASS' if report['ok'] else 'FAIL'}")
    for c in report["checks"]:
        if not c["pass"]:
            print(f"  FAILED: {c['name']}  {c['detail']}")
    print("=" * 60)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
