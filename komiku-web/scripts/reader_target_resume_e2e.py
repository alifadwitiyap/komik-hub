"""Run against a Vite build with local chapter and image responses.

  python -m pip install playwright && python -m playwright install chromium
  npm run build
  python scripts/reader_target_resume_e2e.py --dist dist

Use --report-only to capture evidence on an unfixed build. The warm arm reuses
Chromium's HTTP cache and the saved position. Service workers are blocked.
"""
from __future__ import annotations

import argparse
import json
import re
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from urllib.parse import parse_qs, quote, unquote, urlsplit

from playwright.sync_api import TimeoutError, sync_playwright

HANDLE = "komiku:99123"
TARGET_CHAPTER = "3"
TARGET_PANEL = 22
OFFSET = 0.63
PANELS = 34
PANEL_PATH = re.compile(r"/panels/(\d+)/(\d+)\.svg$")
CHAPTER_PATH = re.compile(rf"/api/unified/chapter/{HANDLE}/(\d+)$")
SCENARIOS = (("baca", "3"), ("maraton", "3"), ("maraton", "1"))


def panel_url(chapter, panel):
    return f"https://img.komiku.org/panels/{chapter}/{panel}.svg"


def chapter_payload(chapter):
    def nav(number):
        return {"handle": HANDLE, "number": str(number)}

    return {
        "title": f"Chapter {chapter}", "number": chapter, "source": "komiku",
        "title_key": "resume-fixture", "series_title": "Resume Fixture",
        "images": [panel_url(chapter, index) for index in range(1, PANELS + 1)],
        "image_sizes": [[420, 1000]] * PANELS,
        "prev": nav(int(chapter) - 1) if chapter != "1" else None,
        "next": nav(int(chapter) + 1) if chapter != TARGET_CHAPTER else None,
        "direct_cdn_enabled": False,
    }


def panel_match(url):
    parsed = urlsplit(url)
    raw = parse_qs(parsed.query).get("u", [url])[0]
    return PANEL_PATH.fullmatch(urlsplit(raw).path)


class Fixture(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, payload, content_type, cache="no-store", status=200):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        try:
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def json(self, payload, status=200):
        self.respond(json.dumps(payload).encode(), "application/json", status=status)

    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        chapter = CHAPTER_PATH.fullmatch(path)
        panel = panel_match(self.path)
        if chapter:
            self.json(chapter_payload(chapter[1]))
        elif panel:
            hold_hd = (self.server.hd_gate is not None
                       and panel.groups() == (TARGET_CHAPTER, str(TARGET_PANEL))
                       and "tier" not in parse_qs(urlsplit(self.path).query))
            if hold_hd:
                self.server.hd_gate.wait(timeout=5)
            svg = (
                '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="1000">'
                '<rect width="420" height="1000" fill="#2a4963"/>'
                f'<text x="20" y="100" fill="white">{panel[1]}/{panel[2]}</text></svg>'
            )
            self.respond(svg.encode(), "image/svg+xml", "no-store" if hold_hd else "public, max-age=3600")
        elif path.startswith(f"/api/unified/series/{HANDLE}"):
            self.json({
                "manga": {"title": "Resume Fixture", "title_key": "resume-fixture"},
                "source": "komiku",
                "chapters": [{"number": n, "handle": HANDLE} for n in ("3", "2", "1")],
            })
        elif path.startswith("/api/"):
            self.json({}, status=404)
        else:
            if re.fullmatch(r"/(?:baca|maraton)/[^/]+/[^/]+", path):
                self.path = "/index.html"
            super().do_GET()


SEED = """({ handle, chapter, pageId, offsetRatio }) => {
    const activeKey = handle + ':' + chapter;
    const position = { pageId, offsetRatio, at: Date.now() };
    localStorage.setItem('komiku.web.progress.v1', JSON.stringify([{
        ...position, seriesId: handle, chapterId: activeKey, source: 'komiku',
        seriesTitle: 'Resume Fixture', chapterTitle: 'Chapter ' + chapter,
        page: 22, totalPages: 34,
    }]));
    localStorage.setItem('komiku.web.marathon.v1', JSON.stringify([{
        ...position, seriesKey: handle, chapterKey: handle + ':1', activeKey,
        blocks: 3, chapterIdx: 2,
    }]));
}"""

VISIBLE_AT_OFFSET = """({ path, offset }) => {
    const image = [...document.querySelectorAll('[data-reader-page] img[data-page]')]
        .find(img => img.currentSrc && decodeURIComponent(img.currentSrc).includes(path));
    if (!image || !image.complete || !image.naturalWidth) return false;
    const rect = image.closest('[data-reader-page]').getBoundingClientRect();
    const errorPx = rect.top + rect.height * offset - innerHeight / 2;
    if (!rect.height || Math.abs(errorPx) > 8 ||
        Number(getComputedStyle(image).opacity) < 0.99) return false;
    return { errorPx, offset: (innerHeight / 2 - rect.top) / rect.height,
        naturalWidth: image.naturalWidth, url: location.pathname,
        imageUrl: image.currentSrc };
}"""


def observe(context, url, mode, start, arm, timeout, hd_gate):
    page = context.new_page()
    session = context.new_cdp_session(page)
    session.send("Network.enable")
    chapters, images, page_errors = [], [], []
    page.on("pageerror", lambda error: page_errors.append(str(error)))
    requests = {}
    first_timestamp = None
    target_path = urlsplit(panel_url(TARGET_CHAPTER, TARGET_PANEL)).path

    def request(event):
        nonlocal first_timestamp
        if first_timestamp is None:
            first_timestamp = event["timestamp"]
        raw = event["request"]["url"]
        chapter = CHAPTER_PATH.fullmatch(unquote(urlsplit(raw).path))
        panel = panel_match(raw)
        at_ms = round((event["timestamp"] - first_timestamp) * 1000, 1)
        if chapter:
            chapters.append({"chapter": chapter[1], "url": raw, "atMs": at_ms})
        if panel:
            entry = {"chapter": panel[1], "panel": int(panel[2]), "url": raw,
                     "priority": event["request"].get("initialPriority"),
                     "type": event.get("type"), "atMs": at_ms, "cached": False}
            requests[event["requestId"]] = entry
            images.append(entry)

    def cache(event):
        if entry := requests.get(event["requestId"]):
            entry["cached"] = True

    def response(event):
        if event["response"].get("fromDiskCache"):
            cache(event)

    def priority(event):
        if entry := requests.get(event["requestId"]):
            entry.setdefault("priorityChanges", []).append(event["newPriority"])

    session.on("Network.requestWillBeSent", request)
    session.on("Network.requestServedFromCache", cache)
    session.on("Network.responseReceived", response)
    session.on("Network.resourceChangedPriority", priority)
    page.goto(url, wait_until="domcontentloaded")
    try:
        result = page.wait_for_function(
            VISIBLE_AT_OFFSET, arg={"path": target_path, "offset": OFFSET}, timeout=timeout,
        ).json_value()
        decoded = page.evaluate("""async (url) => {
            const img = [...document.images].find(image => image.currentSrc === url);
            try { await img.decode(); return true; } catch { return false; }
        }""", result["imageUrl"])
        if not decoded:
            result = None
    except TimeoutError:
        result = None
    errors = []
    if page.locator('[data-reader-control="panel-hd"]').count():
        errors.append("reader must not show a per-panel HD button")
    if result and hd_gate:
        panel = page.locator('[data-reader-page]').filter(has=page.locator(
            f'img[data-lite][src*="{quote(target_path, safe="")}"]',
        ))
        upgrade = panel.locator('img[data-auto-hd]')
        if page.locator('img[data-auto-hd][src]').count():
            errors.append("lite panels must stay in lite on a constrained connection")
        hd_gate.clear()
        page.evaluate("""() => {
            Object.assign(navigator.connection, { effectiveType: '4g', downlink: 10, rtt: 50 });
            navigator.connection.dispatchEvent(new Event('change'));
        }""")
        try:
            panel.locator('img[data-auto-hd][src]').wait_for(state="attached", timeout=timeout)
            evidence = panel.evaluate("""el => ({
                liteVisible: Number(getComputedStyle(el.querySelector('img[data-lite]')).opacity) >= 0.99,
                hdHidden: Number(getComputedStyle(el.querySelector('img[data-auto-hd]')).opacity) === 0,
            })""")
            if not evidence["liteVisible"] or not evidence["hdHidden"]:
                errors.append("lite panel must remain visible while HD is pending")
            hd_gate.set()
            panel.locator('[data-auto-hd="ready"]').wait_for(state="attached", timeout=timeout)
            if not upgrade.evaluate("img => img.complete && img.naturalWidth > 0"):
                errors.append("automatic HD upgrade must be decoded")
            if page.locator('img[data-auto-hd="ready"]').count() != 1:
                errors.append("only the active lite panel should upgrade")
        except TimeoutError:
            errors.append("active panel must automatically upgrade after connection recovery")
        finally:
            hd_gate.set()
    diagnostics = None
    if not result:
        diagnostics = page.evaluate("""() => ({
            text: document.body.innerText.slice(0, 350),
            panels: document.querySelectorAll('[data-reader-page]').length,
            scrollY,
        })""")
    final_path = unquote(urlsplit(page.url).path)
    page.close()
    first = images[0] if images else {}
    if not chapters or chapters[0]["chapter"] != TARGET_CHAPTER:
        errors.append("first chapter request must be the saved chapter")
    if start != TARGET_CHAPTER and any(c["chapter"] in ("1", "2") for c in chapters):
        errors.append("old-start resume must skip predecessor chapter requests")
    if (first.get("chapter"), first.get("panel")) != (TARGET_CHAPTER, TARGET_PANEL):
        errors.append("first panel request must be the saved panel")
    elif first["priority"] not in ("High", "VeryHigh"):
        errors.append("saved panel must start at high Chromium priority")
    if not result:
        errors.append("saved panel must decode visibly at the saved offset (±8 px)")
    return {"scenario": f"{mode}/{start}", "arm": arm, "chapters": chapters,
            "images": images, "position": result, "finalPath": final_path, "errors": errors,
            "pageErrors": page_errors, "diagnostics": diagnostics}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=Path(__file__).resolve().parents[1] / "dist")
    parser.add_argument("--chromium-executable")
    parser.add_argument("--timeout-ms", type=int, default=12000)
    parser.add_argument("--report-only", action="store_true")
    parser.add_argument("--poor-network", action="store_true",
                        help="Simulate the browser hints of a constrained 3G connection")
    parser.add_argument("--recover-network", action="store_true",
                        help="Switch simulated 3G to 4G after the first lite panel is visible")
    args = parser.parse_args()
    if args.recover_network:
        args.poor_network = True
    if not (args.dist / "index.html").is_file():
        parser.error(f"missing Vite build at {args.dist}")
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Fixture, directory=args.dist))
    server.hd_gate = Event() if args.recover_network else None
    if server.hd_gate:
        server.hd_gate.set()
    Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    failed = False
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=args.chromium_executable)
            for mode, start in SCENARIOS:
                context = browser.new_context(
                    viewport={"width": 420, "height": 820}, service_workers="block",
                )
                seed = {"handle": HANDLE, "chapter": TARGET_CHAPTER, "offsetRatio": OFFSET,
                        "pageId": panel_url(TARGET_CHAPTER, TARGET_PANEL)}
                context.add_init_script(f"({SEED})({json.dumps(seed)})")
                if args.poor_network:
                    context.add_init_script("""Object.defineProperty(navigator, 'connection', {
                        configurable: true,
                        value: Object.assign(new EventTarget(), {
                            effectiveType: '3g', downlink: 0.9, rtt: 400, saveData: false,
                        }),
                    });""")
                url = f"{base}/{mode}/{quote(HANDLE, safe='')}/{start}"
                for arm in ("cold", "warm"):
                    evidence = observe(context, url, mode, start, arm, args.timeout_ms, server.hd_gate)
                    images = evidence["images"]
                    first_url = images[0]["url"] if images else ""
                    query = parse_qs(urlsplit(first_url).query)
                    if args.poor_network:
                        if any(query.get(k) != [v] for k, v in (
                            ("tier", "lite"), ("w", "480"), ("local", "1"),
                        )):
                            evidence["errors"].append(
                                "constrained Auto must request the saved panel as 480px lite with local reuse"
                            )
                    elif "tier" in query:
                        evidence["errors"].append("fast Auto must start directly with HD")
                    print(json.dumps(evidence), flush=True)
                    failed |= bool(evidence["errors"])
                context.close()
            browser.close()
    finally:
        server.shutdown()
        server.server_close()
    return int(failed and not args.report_only)


if __name__ == "__main__":
    raise SystemExit(main())
