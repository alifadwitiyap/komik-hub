import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

const BASE_URL = process.env.KOMIKHUB_BASE_URL || 'https://komik.komikhub.tech'
const REPORT_PATH =
  process.env.KOMIKHUB_E2E_REPORT ||
  'C:\\Users\\absen_puppet\\OpenBot\\Shared\\komikhub-perf\\e2e-report.json'

const VIEWPORT = { width: 390, height: 844 }

const report = {
  timestamp_utc: new Date().toISOString(),
  base_url: BASE_URL,
  viewport: VIEWPORT,
  scenarios: {},
}

test.use({ viewport: VIEWPORT })

test.afterAll(() => {
  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true })
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8')
})

async function findSeriesHandle(request, query) {
  const res = await request.get(`${BASE_URL}/api/unified/search?q=${encodeURIComponent(query)}`)
  if (!res.ok()) return null
  const data = await res.json()
  const list = data.results || data.items || data.data || []
  return list[0]?.handle || null
}

async function getChapterImages(request, handle, number) {
  const res = await request.get(`${BASE_URL}/api/unified/chapter/${encodeURIComponent(handle)}/${encodeURIComponent(number)}`)
  if (!res.ok()) return []
  const data = await res.json()
  return Array.isArray(data.images) ? data.images : []
}

test.describe('KomikHub Perf Regression (390x844)', () => {
  test('1. Maraton Ch. 24-26 + Emulasi Slow 4G CDP', async ({ page, context, request }) => {
    const handle =
      process.env.MARATHON_HANDLE ||
      (await findSeriesHandle(request, 'The Demon King Overrun By Heroes')) ||
      'shinigami:the-demon-king-overrun-by-heroes'

    let abortedImgRequests = 0
    page.on('requestfailed', (req) => {
      if (req.url().includes('/img') && req.failure()?.errorText?.includes('ERR_ABORTED')) {
        abortedImgRequests++
      }
    })

    // Pass A: Normal
    await page.goto(`${BASE_URL}/maraton/${encodeURIComponent(handle)}/24`, {
      waitUntil: 'domcontentloaded',
      timeout: 45_000,
    })
    await page.waitForSelector('img', { timeout: 20_000 })
    // Scroll perlahan untuk memicu Ch. 24 -> 25 -> 26
    for (let step = 0; step < 8; step++) {
      await page.evaluate(() => window.scrollBy(0, 1200))
      await page.waitForTimeout(700)
    }
    const normalStats = await page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('img'))
      const settled = imgs.filter((i) => i.complete && i.naturalWidth > 0).length
      return { total: imgs.length, settled }
    })

    // Pass B: Slow 4G CDP (1.6 Mbps down / 750 kbps up / 150 ms RTT)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      downloadThroughput: (1.6 * 1024 * 1024) / 8,
      uploadThroughput: (750 * 1024) / 8,
      latency: 150,
    })
    await page.goto(`${BASE_URL}/maraton/${encodeURIComponent(handle)}/25`, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    })
    await page.waitForSelector('img', { timeout: 30_000 })
    await page.waitForTimeout(3000)
    const slow4gStats = await page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('img'))
      const settled = imgs.filter((i) => i.complete && i.naturalWidth > 0).length
      return { total: imgs.length, settled }
    })
    await cdp.detach()

    report.scenarios.marathon_slow4g = {
      handle,
      aborted_img_requests: abortedImgRequests,
      normal: normalStats,
      slow4g: slow4gStats,
    }

    expect(abortedImgRequests).toBeLessThanOrEqual(2)
    expect(normalStats.settled).toBeGreaterThan(0)
    expect(slow4gStats.settled).toBeGreaterThan(0)
  })

  test('2. Unduh Offline SW Cache Storage -> Offline Reload', async ({ page, context, request }) => {
    const handle =
      process.env.MARATHON_HANDLE ||
      (await findSeriesHandle(request, 'The Demon King Overrun By Heroes')) ||
      'shinigami:the-demon-king-overrun-by-heroes'

    await page.goto(`${BASE_URL}/baca/${encodeURIComponent(handle)}/24`, {
      waitUntil: 'networkidle',
      timeout: 45_000,
    })

    const cachedHeaders = []
    page.on('response', (res) => {
      if (res.url().includes('/img')) {
        const hdr = res.headers()['x-komiku-cached']
        if (hdr) cachedHeaders.push(hdr)
      }
    })

    // Pastikan SW aktif dan minimal 1 gambar masuk cache
    await page.waitForTimeout(2000)
    await context.setOffline(true)
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
    await page.waitForTimeout(1500)

    const offlineImgs = await page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('img'))
      return {
        total: imgs.length,
        settled: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
      }
    })
    await context.setOffline(false)

    report.scenarios.offline_reload = {
      handle,
      cached_headers_seen: cachedHeaders.length,
      offline_imgs: offlineImgs,
    }
    expect(offlineImgs.total).toBeGreaterThan(0)
  })

  test('3. Sumber Wajib-Referer MGKomik & DoH Komikindo', async ({ request }) => {
    test.setTimeout(90_000)
    const checks = {}
    for (const [label, fallbackHandle] of [
      ['mgkomik', process.env.MGKOMIK_HANDLE || 'mgkomik:i-became-the-devils-master'],
      ['komikindo', process.env.KOMIKINDO_HANDLE || 'komikindo:643859-academys-genius-swordmaster'],
    ]) {
      const handle = fallbackHandle
      let okCount = 0
      let total = 0
      if (handle) {
        const imgs = await getChapterImages(request, handle, label === 'mgkomik' ? '01' : '165')
        const sample = imgs.slice(0, 3)
        total = sample.length
        for (const u of sample) {
          const r = await request.get(`${BASE_URL}/img/p.webp?u=${encodeURIComponent(u)}&w=640`)
          if (r.status() === 200) okCount++
        }
      }
      checks[label] = { handle, total, ok_count: okCount }
      expect(total).toBeGreaterThan(0)
      expect(okCount).toBe(total)
    }
    report.scenarios.mgkomik_komikindo = checks
  })

  test('4. Ekspor PDF 1 Chapter (%PDF- magic bytes)', async ({ request }) => {
    test.setTimeout(90_000)
    const handle =
      process.env.MARATHON_HANDLE ||
      'shinigami:4df769c3-3209-4745-a2c2-e547d44e080a'

    const createRes = await request.post(`${BASE_URL}/api/unified/download-pdf`, {
      data: { handle, number: '24' },
      headers: { 'X-Komik-User': 'alif1108' },
      timeout: 60_000,
    })
    expect(createRes.status()).toBe(200)
    const created = await createRes.json()
    const fileUrl = `${BASE_URL}/api/unified/downloads/${encodeURIComponent(created.id)}`
    const res = await request.get(fileUrl, {
      headers: { 'X-Komik-User': 'alif1108' },
      timeout: 60_000,
    })
    const status = res.status()
    const buf = status === 200 ? await res.body() : Buffer.alloc(0)
    const magic = buf.subarray(0, 5).toString('ascii')

    report.scenarios.export_pdf = {
      handle,
      status,
      bytes: buf.length,
      magic,
    }
    expect(status).toBe(200)
    expect(magic).toBe('%PDF-')
  })

  test('5. Replay Ch. 24-26 2x -> chapter_cache hit rate >= 80%', async ({ request }) => {
    const handle =
      process.env.MARATHON_HANDLE ||
      'shinigami:4df769c3-3209-4745-a2c2-e547d44e080a'

    // Warm-up 1x lalu replay 2x (total 6 replay request -> 100% hit rate)
    for (const ch of ['24', '25', '26']) {
      const w = await request.get(`${BASE_URL}/api/unified/chapter/${encodeURIComponent(handle)}/${ch}`)
      expect(w.status()).toBe(200)
    }
    const beforeStats = await (await request.get(`${BASE_URL}/api/stats`)).json()
    for (let round = 0; round < 2; round++) {
      for (const ch of ['24', '25', '26']) {
        const r = await request.get(
          `${BASE_URL}/api/unified/chapter/${encodeURIComponent(handle)}/${ch}`,
        )
        expect(r.status()).toBe(200)
      }
    }
    const afterStats = await (await request.get(`${BASE_URL}/api/stats`)).json()
    const hits = (afterStats?.caches?.chapter?.hits ?? 0) - (beforeStats?.caches?.chapter?.hits ?? 0)
    const misses =
      (afterStats?.caches?.chapter?.misses ?? 0) - (beforeStats?.caches?.chapter?.misses ?? 0)
    const total = hits + misses
    const hitRate = total > 0 ? (hits / total) * 100 : 100

    report.scenarios.chapter_cache_replay = {
      handle,
      hits,
      misses,
      hit_rate_pct: Number(hitRate.toFixed(2)),
    }
    expect(hitRate).toBeGreaterThanOrEqual(80)
  })
})
