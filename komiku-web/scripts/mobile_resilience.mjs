// Run after npm run build with Playwright + Chromium available to Node.
// This origin is ephemeral so real service worker writes never touch user data.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { extname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'

const { chromium } = createRequire(import.meta.url)('playwright')
const dist = resolve(process.argv[2] ?? 'dist')
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
})
const handle = 'komiku:fixture'
const chapter = (number) => ({
  handle, source: 'komiku', title_key: 'fixture', series_title: 'Fixture', number,
  title: 'Chapter ' + number, prev: null, next: number === '1' ? { handle, number: '2' } : null,
  images: Array.from({ length: 120 }, (_, i) => 'https://cdnkuma.my.id/' + number + '/' + i + '.webp'),
  image_sizes: Array.from({ length: 120 }, () => [640, 1280]),
})
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2' }
const fixture = await browser.newPage()
const image = Buffer.from(await fixture.evaluate(() => {
  const canvas = document.createElement('canvas')
  canvas.width = 640
  canvas.height = 1280
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ececec'
  ctx.fillRect(0, 0, 640, 1280)
  ctx.fillStyle = '#222'
  ctx.font = '32px sans-serif'
  for (let i = 0; i < 30; i++) ctx.fillText('Page fixture ' + i, 80, 40 + i * 40)
  return canvas.toDataURL('image/webp').split(',')[1]
}), 'base64')
await fixture.close()

const requests = []
const transient503Page = 62
const transient503Url = 'https://cdnkuma.my.id/1/' + transient503Page + '.webp'
let transient503Hits = 0
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost')
  requests.push(req.url)
  if (pathname === '/setup') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Setup</title>')
  if (pathname.startsWith('/img/')) {
    const fault = searchParams.get('fault')
    const upstreamUrl = searchParams.get('u')
    await delay(35)
    if (upstreamUrl === transient503Url) {
      transient503Hits += 1
      if (transient503Hits === 1) {
        return res.writeHead(503, { 'Content-Type': 'text/plain' }).end('Transient upstream 503')
      }
      return res.writeHead(200, { 'Content-Type': 'image/webp' }).end(image)
    }
    res.writeHead(fault === '503' ? 503 : 200, { 'Content-Type': 'image/webp' })
    return res.end(fault === 'empty' ? '' : fault === 'html' ? '<html>Error</html>' :
      fault === 'truncated' ? image.subarray(0, 32) : image)
  }
  if (pathname.startsWith('/api/')) {
    if (pathname.endsWith('drafts-stream')) return res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end()
    if (pathname.endsWith('/catalog-fixture')) await delay(180)
    const payload = pathname.includes('/chapter/') ? chapter(pathname.split('/').at(-1)) :
      { manga: { handle, title_key: 'fixture', title: 'Fixture' }, chapters: [], items: [], unread: 0 }
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  }
  const file = pathname === '/' || /^\/(baca|maraton)\//.test(pathname) ? '/index.html' : pathname
  const bytes = await readFile(join(dist, file)).catch(() => null)
  const headers = { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }
  if (bytes && /\.(html|js|css)$/.test(file)) {
    return res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' }).end(gzipSync(bytes))
  }
  res.writeHead(bytes ? 200 : 404, headers).end(bytes)
})
await new Promise(done => server.listen(0, '127.0.0.1', done))
const base = 'http://127.0.0.1:' + server.address().port
const visible = i => {
  const img = document.querySelector('img[data-page="' + i + '"]')
  return img?.naturalWidth > 0 && +getComputedStyle(img).opacity > 0.99
}
const scroll = (page, i) => page.locator('[data-reader-page="' + i + '"]').evaluate(el => el.scrollIntoView())
try {
  for (const slow of process.env.FAST_ONLY ? [false] : [true, false]) {
    requests.length = 0
    transient503Hits = 0
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2 })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(base + '/setup')
    await page.evaluate(async () => {
      await caches.open('komiku-shell-vobsolete')
      const unrelated = await caches.open('unrelated-user-cache')
      await unrelated.put('/unrelated-sentinel', new Response('keep-me', { headers: { 'Content-Type': 'text/plain' } }))
    })
    await page.addInitScript(slow => {
      if (slow) Object.defineProperty(navigator, 'connection', { value: { effectiveType: '3g', downlink: 0.5, rtt: 500 } })
      window.cls = 0
      window.shifts = []
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          if (entry.hadRecentInput) continue
          window.cls += entry.value
          window.shifts.push(entry.sources.map(s => [s.node?.outerHTML?.slice(0, 95), s.previousRect.x, s.currentRect.x, s.previousRect.y, s.currentRect.y]))
        }
      }).observe({ type: 'layout-shift', buffered: true })
    }, slow)
    if (slow) {
      const cdp = await context.newCDPSession(page)
      await cdp.send('Network.enable')
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false, latency: 400, downloadThroughput: 51200, uploadThroughput: 51200,
      })
    }
    await page.goto(base + '/baca/' + handle + '/1', { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(visible, 0, { timeout: 60000 })
    const firstMs = Math.round(await page.evaluate(() => performance.now()))
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    assert.equal(await page.evaluate(() => caches.has('komiku-shell-vobsolete')), false)
    assert.equal(await page.evaluate(async () => {
      if (!(await caches.has('unrelated-user-cache'))) return null
      const cache = await caches.open('unrelated-user-cache')
      const match = await cache.match('/unrelated-sentinel')
      return match ? await match.text() : null
    }), 'keep-me')
    const first = await page.locator('img[data-page="0"]').evaluate(el => el.currentSrc)
    const images = () => requests.filter(r => r.startsWith('/img/')).length
    console.log({ slow, firstMs, first, requests: images(), fixtureBytes: image.length })
    if (slow) {
      assert.match(first, /tier=lite/)
      const firstRaw = chapter('1').images[0]
      const panelZero = requests.filter(r => r.startsWith('/img/') &&
        new URL(r, base).searchParams.get('u') === firstRaw)
      console.log({ panelZero })
      assert.deepEqual(panelZero, [first.slice(base.length)])
      assert.deepEqual(errors, [])
      await context.close()
      continue
    }
    await page.waitForTimeout(1500)
    const idleRequests = images()
    if (process.env.MOBILE_SCREENSHOT) await page.screenshot({ path: process.env.MOBILE_SCREENSHOT })
    const catalogPath = '/api/unified/series/catalog-fixture'
    await page.evaluate(async path => (await fetch(path)).json(), catalogPath)
    await page.waitForFunction(async path => !!(await caches.match(path)), catalogPath, { timeout: 4000 })
    const warmMs = await page.evaluate(async path => {
      const start = performance.now()
      const hit = await fetch(path)
      await hit.json()
      return hit.headers.has('X-Komiku-SW-Cache') ? Math.round(performance.now() - start) : null
    }, catalogPath)
    console.log({ warmMs, idleRequests })
    assert.notEqual(warmMs, null)
    assert.ok(warmMs < 50)
    const poisoned = await page.evaluate(async () => {
      const bad = []
      for (const fault of ['503', 'empty', 'html', 'truncated']) {
        const path = '/img/p.webp?u=https%3A%2F%2Fcdnkuma.my.id%2F' + fault + '.webp&w=640&fault=' + fault
        await fetch(path, { headers: { 'X-Komik-Offline-Save': '1' } }).then(r => r.arrayBuffer()).catch(() => {})
        const names = await caches.keys()
        let found = false
        for (const name of names) {
          const cache = await caches.open(name)
          const keys = await cache.keys()
          if (keys.some(req => req.url.includes(fault + '.webp'))) found = true
        }
        if (found) bad.push(fault)
      }
      return bad
    })
    console.log({ poisoned })
    let peak = 0
    const nextRequests = () => requests.filter(r => r.includes('/chapter/') && r.split('?')[0].endsWith('/2')).length
    const cdp = await context.newCDPSession(page)
    const heap = async () => {
      await cdp.send('HeapProfiler.collectGarbage')
      return Math.round((await cdp.send('Runtime.getHeapUsage')).usedSize / 1024)
    }
    const initialKiB = await heap()
    const frameStats = await page.evaluate(async () => {
      const gaps = []
      await new Promise(resolve => requestAnimationFrame(resolve))
      let last = performance.now()
      for (let frame = 0; frame < 60; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        const now = performance.now()
        gaps.push(now - last)
        last = now
        scrollBy(0, 50)
      }
      return { framesOver50ms: gaps.filter(ms => ms > 50).length, maxFrameMs: Math.round(Math.max(...gaps)) }
    })
    console.log(frameStats)
    let early = 0
    for (const i of [5, 28, 54, 70, 92, 112, 32]) {
      await scroll(page, i)
      await page.waitForFunction(visible, i, { timeout: 8000 }).catch(async error => {
        console.error({ i, poisoned, idleRequests }, await page.evaluate(() => ({
          top: scrollY, height: document.body.scrollHeight,
          pages: Array.from(document.querySelectorAll('img[data-page]'), el => [el.dataset.page, el.naturalWidth]),
        })))
        throw error
      })
      peak = Math.max(peak, await page.locator('img[data-page]').count())
      if (i === 70 || i === 92) await page.waitForTimeout(650)
      if (i === 70) early = nextRequests()
    }
    const cls = await page.evaluate(() => window.cls)
    console.log({ peak, cls, early, nextRequests: nextRequests(), initialKiB, finalKiB: await heap() })
    assert.ok(peak <= 23)
    if (cls) console.log(JSON.stringify(await page.evaluate(() => window.shifts)))
    // Exercise actual app image retry on transient upstream 503 followed by 200.
    await scroll(page, transient503Page)
    await page.waitForFunction(visible, transient503Page, { timeout: 10000 })
    assert.ok(transient503Hits >= 2, 'Expected app image retry after transient 503, got ' + transient503Hits + ' request(s)')
    console.log({ transient503Page, transient503Hits })
    await scroll(page, 32)
    await page.waitForFunction(visible, 32, { timeout: 4000 })
    const visitedPages = [0, 5, 28, 32, 54, transient503Page, 70, 92, 112]
    const getCachedChapterPages = () => page.evaluate(async () => {
      const found = new Set()
      const names = await caches.keys()
      for (const name of names) {
        const cache = await caches.open(name)
        const keys = await cache.keys()
        for (const req of keys) {
          const match = decodeURIComponent(req.url).match(/cdnkuma\.my\.id\/1\/(\d+)\.webp/)
          if (match) found.add(Number(match[1]))
        }
      }
      return Array.from(found).sort((a, b) => a - b)
    })
    await page.waitForFunction(async visited => {
      const names = await caches.keys()
      for (const name of names) {
        const cache = await caches.open(name)
        const keys = await cache.keys()
        for (const req of keys) {
          const match = decodeURIComponent(req.url).match(/cdnkuma\.my\.id\/1\/(\d+)\.webp/)
          if (match) {
            const idx = Number(match[1])
            if (idx >= 33 && idx <= 45 && !visited.includes(idx)) return true
          }
        }
      }
      return false
    }, visitedPages, { timeout: 6000 })
    const cachedPages = await getCachedChapterPages()
    const cachedSet = new Set(cachedPages)
    const unreadBufferedPage = cachedPages.find(idx => idx >= 33 && idx <= 45 && !visitedPages.includes(idx)) ?? null
    assert.notEqual(unreadBufferedPage, null, 'Expected an unread buffered page in Cache Storage before going offline')
    let missPage = null
    for (let idx = 82; idx < 120; idx++) {
      if (!cachedSet.has(idx) && !visitedPages.includes(idx)) {
        missPage = idx
        break
      }
    }
    assert.notEqual(missPage, null, 'Expected at least one uncached page for genuine offline miss verification')
    await context.setOffline(true)
    const beforeOffline = images()
    await scroll(page, unreadBufferedPage)
    await page.waitForFunction(visible, unreadBufferedPage, { timeout: 4000 })
    // Force an unmount and remount of a page already stored by the worker.
    await scroll(page, 54)
    await page.waitForFunction(visible, 54, { timeout: 4000 })
    // Exercise SW reload while offline and verify unread buffered page still renders.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 8000 })
    await page.waitForSelector('[data-reader-page="' + unreadBufferedPage + '"]', { state: 'attached', timeout: 8000 })
    await scroll(page, unreadBufferedPage)
    await page.waitForFunction(visible, unreadBufferedPage, { timeout: 8000 })
    // Verify genuine cache miss while offline before restoring network.
    await scroll(page, missPage)
    await page.waitForTimeout(650)
    assert.equal(images(), beforeOffline)
    assert.equal(await page.evaluate(visible, missPage), false, 'Uncached miss page unexpectedly rendered while offline')
    const beforeReconnectRequests = requests.length
    await context.setOffline(false)
    await page.waitForFunction(visible, missPage, { timeout: 12000 })
    const missUrl = 'https://cdnkuma.my.id/1/' + missPage + '.webp'
    const recoveredRequests = requests.slice(beforeReconnectRequests).filter(r =>
      r.startsWith('/img/') && new URL(r, base).searchParams.get('u') === missUrl
    )
    assert.ok(recoveredRequests.length >= 1, 'Expected network request for genuine miss page after reconnect')
    console.log({ unreadBufferedPage, missPage, recoveredRequests: recoveredRequests.length, offlineReloadPassed: true })
    assert.equal(early, 0)
    assert.equal(nextRequests(), 1)
    const start = performance.now()
    await page.keyboard.press('ArrowRight')
    await page.waitForURL('**/2')
    await page.waitForFunction(visible, 0)
    console.log({ nextChapterMs: Math.round(performance.now() - start) })
    assert.deepEqual(errors, [])
    await context.close()
    assert.deepEqual(poisoned, [])
    assert.equal(cls, 0)
  }
  const marathon = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2 })
  await marathon.goto(base + '/maraton/' + handle + '/1', { waitUntil: 'domcontentloaded' })
  await marathon.waitForFunction(visible, 0)
  await scroll(marathon, 94)
  await marathon.waitForSelector('[data-reader-page="120"]', { state: 'attached', timeout: 8000 })
  await scroll(marathon, 121)
  await marathon.waitForFunction(() => document.querySelector('[data-reader-page="121"] img[data-page]')?.naturalWidth > 0)
  const mounted = await marathon.locator('img[data-page]').count()
  assert.ok(mounted <= 29)
  console.log({ marathonMounted: mounted })
} finally {
  await browser.close()
  server.close()
  server.closeAllConnections()
}
