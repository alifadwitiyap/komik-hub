import { test, expect } from 'playwright/test'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// Run against a served build and API with disposable local data.
// An optional KOMIKHUB_E2E_REPORT should point to a new file for each run.
const BASE_URL = new URL(process.env.KOMIKHUB_BASE_URL || 'http://127.0.0.1:8788').origin
const REPORT_PATH = process.env.KOMIKHUB_E2E_REPORT
const VIEWPORT = { width: 390, height: 844 }
const MARATHON_HANDLE = process.env.MARATHON_HANDLE || 'shinigami:4df769c3-3209-4745-a2c2-e547d44e080a'
const CHAPTERS = ['24', '25', '26']
const PANEL = 'img[data-page]'

test.use({ viewport: VIEWPORT, launchOptions: { executablePath: process.env.CHROME_PATH } })
test.describe.configure({ mode: 'default' })

async function recordScenario(testInfo, name, data) {
  await testInfo.attach(name, { body: JSON.stringify(data, null, 2), contentType: 'application/json' })
  if (!REPORT_PATH) return
  const report = fs.existsSync(REPORT_PATH)
    ? JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'))
    : { timestamp_utc: new Date().toISOString(), base_url: BASE_URL, viewport: VIEWPORT, scenarios: {} }
  report.scenarios[name] = data
  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true })
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8')
}

function chapterUrl(prefix, handle, number) {
  return `${BASE_URL}/${prefix}/${encodeURIComponent(handle)}/${encodeURIComponent(number)}`
}

function isProxyImage(rawUrl) {
  const url = new URL(rawUrl)
  return url.origin === BASE_URL && (url.pathname === '/img' || url.pathname === '/img/p.webp')
}

async function getChapter(request, handle, number, source) {
  const url = new URL(chapterUrl('api/unified/chapter', handle, number))
  if (source) url.searchParams.set('source', source)
  const response = await request.get(url.href)
  await expect(response, `${handle} chapter ${number}`).toBeOK()
  const chapter = await response.json()
  expect(Number(chapter.number)).toBe(Number(number))
  expect(chapter.images.length, `${handle} chapter ${number} page count`).toBeGreaterThan(0)
  return chapter
}

async function panelStats(panels, description) {
  const measure = () => panels.evaluateAll((images) => ({
    total: images.length,
    settled: images.filter((image) => image.complete && image.naturalWidth > 0).length,
  }))
  await expect.poll(async () => (await measure()).settled, {
    message: description,
    timeout: 30_000,
  }).toBeGreaterThan(0)
  return measure()
}

async function observeMarathon(page, initialChapter, chapters) {
  let aborted = 0
  const chapterStats = {}
  const countAbort = (request) => {
    if (isProxyImage(request.url()) && request.failure()?.errorText === 'net::ERR_ABORTED') aborted++
  }
  page.on('requestfailed', countAbort)
  try {
    const response = await page.goto(chapterUrl('maraton', MARATHON_HANDLE, initialChapter), {
      waitUntil: 'domcontentloaded',
    })
    expect(response?.ok()).toBe(true)
    for (let block = 0; block < chapters.length; block++) {
      const chapter = chapters[block]
      if (block > 0) {
        const previousPages = page.locator(`[data-reader-page][data-b="${block - 1}"]`)
        // Follow the chapter at reading pace so scrolling does not skip unsettled panels.
        const previousPageCount = await previousPages.count()
        for (let index = 0; index < previousPageCount; index++) {
          const panel = previousPages.nth(index)
          await panel.scrollIntoViewIfNeeded()
          await panelStats(panel.locator(PANEL), `Decoded panel ${index + 1} in chapter ${chapters[block - 1]}`)
        }
        const separator = page.locator(`[data-marathon-chapter-label$=":${chapter}"]`)
        await expect(separator, `Marathon appended chapter ${chapter}`).toBeAttached({ timeout: 30_000 })
        await separator.scrollIntoViewIfNeeded()
      }
      chapterStats[chapter] = await panelStats(
        page.locator(`${PANEL}[data-b="${block}"]`), `Decoded reader panel in chapter ${chapter}`,
      )
    }
    return { aborted, chapters: chapterStats }
  } finally {
    page.off('requestfailed', countAbort)
  }
}

test.describe('KomikHub Perf Regression (390x844)', () => {
  test('1. Maraton Ch. 24-26 + Emulasi Slow 4G CDP', async ({ page, browser }, testInfo) => {
    test.setTimeout(150_000)
    const normal = await observeMarathon(page, CHAPTERS[0], CHAPTERS)

    // A fresh context gives Slow 4G its own HTTP and service worker caches.
    const slowContext = await browser.newContext({ viewport: VIEWPORT })
    try {
      const slowPage = await slowContext.newPage()
      const cdp = await slowContext.newCDPSession(slowPage)
      await cdp.send('Network.enable')
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        downloadThroughput: (1.6 * 1024 * 1024) / 8,
        uploadThroughput: (750 * 1024) / 8,
        latency: 150,
      })
      const slow4g = await observeMarathon(slowPage, '25', ['25'])
      const abortedImgRequests = normal.aborted + slow4g.aborted
      await recordScenario(testInfo, 'marathon_slow4g', {
        handle: MARATHON_HANDLE,
        aborted_img_requests: abortedImgRequests,
        normal,
        slow4g,
      })
      expect(abortedImgRequests).toBeLessThanOrEqual(2)
    } finally {
      await slowContext.close()
    }
  })

  test('2. Unduh Offline SW Cache Storage -> Offline Reload', async ({ page, context }, testInfo) => {
    test.setTimeout(180_000)
    const chapterApiUrl = chapterUrl('api/unified/chapter', MARATHON_HANDLE, CHAPTERS[0])
    let cachedHeaders = 0
    let offline = false
    let offlineChapterHit = false
    const offlineImageHits = new Set()
    page.on('response', (response) => {
      if (!response.ok() || !response.fromServiceWorker()) return
      const headers = response.headers()
      if (offline && response.url() === chapterApiUrl && headers['x-komiku-sw-cache'] === 'hit') {
        offlineChapterHit = true
      }
      if (!isProxyImage(response.url()) || headers['x-komiku-cached'] !== '1') return
      if (offline && response.request().resourceType() === 'image') offlineImageHits.add(response.url())
      if (!offline && response.request().headers()['x-komik-offline-save'] === '1') cachedHeaders++
    })

    const response = await page.goto(chapterUrl('baca', MARATHON_HANDLE, CHAPTERS[0]), {
      waitUntil: 'domcontentloaded',
    })
    expect(response?.ok()).toBe(true)
    await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller))
    await panelStats(page.locator(PANEL), 'Decoded reader panel before offline download')
    await page.getByRole('button', { name: 'Menu', exact: true }).click()
    await page.getByText('Preferensi', { exact: true }).click()
    await page.getByText('Unduh Offline', { exact: true }).click()
    await expect(page.getByText(/Chapter tersimpan offline \([1-9]\d* halaman\)/)).toBeVisible({
      timeout: 120_000,
    })
    expect(cachedHeaders, 'Service worker acknowledged offline save requests').toBeGreaterThan(0)

    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
    await context.setOffline(true)
    offline = true
    try {
      const reload = await page.reload({ waitUntil: 'domcontentloaded' })
      expect(reload?.ok(), 'Offline reader document loaded').toBe(true)
      expect(reload?.fromServiceWorker(), 'Service worker served the offline document').toBe(true)
      const panels = page.locator(PANEL)
      const offlineImgs = await panelStats(panels, 'Decoded reader panel after offline reload')
      expect(offlineChapterHit, 'Service worker served cached chapter metadata').toBe(true)
      await expect.poll(async () => {
        const decodedUrls = await panels.evaluateAll((images) => images
          .filter((image) => image.complete && image.naturalWidth > 0)
          .map((image) => image.currentSrc))
        return decodedUrls.some((url) => offlineImageHits.has(url))
      }, { message: 'A decoded reader panel came from the offline service worker cache' }).toBe(true)
      await recordScenario(testInfo, 'offline_reload', {
        handle: MARATHON_HANDLE,
        cached_headers_seen: cachedHeaders,
        offline_chapter_cache_hit: offlineChapterHit,
        offline_image_cache_hits: offlineImageHits.size,
        offline_imgs: offlineImgs,
      })
    } finally {
      await context.setOffline(false)
      await cdp.detach()
    }
  })

  for (const [source, handle, number] of [
    ['mgkomik', process.env.MGKOMIK_HANDLE || 'mgkomik:i-became-the-devils-master', process.env.MGKOMIK_CHAPTER || '01'],
    ['komikindo', process.env.KOMIKINDO_HANDLE || 'komikindo:643859-academys-genius-swordmaster', process.env.KOMIKINDO_CHAPTER || '165'],
  ]) {
    test(`3. Proxy gambar sumber ${source}`, async ({ request }, testInfo) => {
      test.setTimeout(90_000)
      const chapter = await getChapter(request, handle, number, source)
      expect(chapter.source).toBe(source)
      const sample = chapter.images.slice(0, 3)
      const results = await Promise.all(sample.map(async (image) => {
        const url = new URL('/img/p.webp', BASE_URL)
        url.search = new URLSearchParams({ u: image, w: '640' })
        const response = await request.get(url.href)
        return { status: response.status(), type: response.headers()['content-type'] }
      }))
      const okCount = results.filter(({ status, type }) => status === 200 && /^image\//.test(type)).length
      await recordScenario(testInfo, `source_${source}`, { handle, number, total: sample.length, ok_count: okCount, results })
      expect(okCount).toBe(sample.length)
    })
  }

  test('4. Ekspor PDF 1 Chapter (%PDF- magic bytes)', async ({ request }, testInfo) => {
    test.setTimeout(155_000)
    const username = `qa_pdf_${randomBytes(6).toString('hex')}`
    const claim = await request.post(`${BASE_URL}/api/user/claim`, { data: { username }, maxRedirects: 0 })
    await expect(claim).toBeOK()
    expect(await claim.json()).toMatchObject({ username, created: true })

    const headers = { 'X-Komik-User': username }
    const createRes = await request.post(`${BASE_URL}/api/unified/download-pdf`, {
      data: { handle: MARATHON_HANDLE, number: CHAPTERS[0] },
      headers,
      maxRedirects: 0,
      timeout: 130_000,
    })
    expect(createRes.status()).toBe(200)
    const created = await createRes.json()
    expect(created.id).toEqual(expect.any(String))
    expect(created.id).not.toBe('')
    const fileUrl = `${BASE_URL}/api/unified/downloads/${encodeURIComponent(created.id)}`
    try {
      const response = await request.get(fileUrl, { headers, maxRedirects: 0 })
      const buffer = await response.body()
      const magic = buffer.subarray(0, 5).toString('ascii')
      await recordScenario(testInfo, 'export_pdf', {
        handle: MARATHON_HANDLE,
        status: response.status(),
        bytes: buffer.length,
        magic,
      })
      expect(response.status()).toBe(200)
      expect(response.headers()['content-type']).toBe('application/pdf')
      expect(buffer.length).toBe(created.size_bytes)
      expect(magic).toBe('%PDF-')
    } finally {
      const deleted = await request.delete(fileUrl, { headers, maxRedirects: 0 })
      await expect(deleted).toBeOK()
    }
  })

  test('5. Replay Ch. 24-26 2x -> chapter_cache hit rate >= 80%', async ({ request }, testInfo) => {
    test.setTimeout(90_000)
    for (const chapter of CHAPTERS) await getChapter(request, MARATHON_HANDLE, chapter)
    const results = []
    for (let round = 0; round < 2; round++) {
      for (const chapter of CHAPTERS) {
        const response = await getChapter(request, MARATHON_HANDLE, chapter)
        expect(typeof response.from_cache).toBe('boolean')
        results.push({ chapter, from_cache: response.from_cache })
      }
    }
    expect(results).toHaveLength(6)
    const hits = results.filter((result) => result.from_cache).length
    const hitRate = hits / results.length * 100
    await recordScenario(testInfo, 'chapter_cache_replay', {
      handle: MARATHON_HANDLE,
      hits,
      misses: results.length - hits,
      hit_rate_pct: Number(hitRate.toFixed(2)),
      results,
    })
    expect(hitRate).toBeGreaterThanOrEqual(80)
  })
})
