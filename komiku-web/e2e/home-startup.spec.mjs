import { test, expect } from 'playwright/test'

// Requires Playwright with playwright/test and a Chromium browser installed
// separately (neither is declared by this project). Start a production preview,
// set KOMIKHUB_BASE_URL to its origin, and optionally set CHROME_PATH to an
// existing Chrome executable. Then run:
// npx playwright test e2e/home-startup.spec.mjs --workers=1
const base = process.env.KOMIKHUB_BASE_URL || 'http://127.0.0.1:5195'
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, launchOptions: { executablePath: process.env.CHROME_PATH } })

for (const scenario of ['slow', 'fast', 'failed']) {
  test(`home starts the legacy feed once when aggregate is ${scenario}`, async ({ page }) => {
    let legacyRequests = 0
    let homeRequests = 0
    let fallbackRequests = 0
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === '/api/homepage') {
        legacyRequests++
        return route.fulfill({ json: { success: true } })
      }
      if (path === '/api/unified/home') {
        homeRequests++
        if (scenario === 'slow') await new Promise((resolve) => setTimeout(resolve, 500))
        if (scenario === 'failed') return route.fulfill({ status: 503, json: { error: 'unavailable' } })
        return route.fulfill({ json: { popular: { items: [] }, latest: { items: [] }, health: null } })
      }
      if (path === '/api/unified/popular' || path === '/api/unified/latest') fallbackRequests++
      return route.fulfill({ json: { items: [], unread: 0 } })
    })
    await page.goto(base, { waitUntil: 'domcontentloaded' })
    await expect.poll(() => legacyRequests).toBe(1)
    if (scenario === 'failed') await expect.poll(() => fallbackRequests).toBe(2)
    await page.waitForTimeout(650)
    expect(legacyRequests).toBe(1)
    expect(homeRequests).toBe(scenario === 'failed' ? 2 : 1)
  })
}

test('the early feed uses the active account and skips account transfer URLs', async ({ page }) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('account-seeded')) {
      localStorage.setItem('komik-akun-v1', ' First_User ')
      sessionStorage.setItem('account-seeded', 'yes')
    }
  })
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname
    return route.fulfill({
      json: path === '/api/unified/home'
        ? { popular: { items: [] }, latest: { items: [] }, health: null }
        : { items: [], unread: 0 },
    })
  })
  for (const [path, user] of [['/', 'first_user'], ['/?u=second_user', 'second_user']]) {
    const request = page.waitForRequest('**/api/unified/home')
    await page.goto(base + path)
    expect((await request).headers()['x-komik-user']).toBe(user)
  }
})

test('home startup keeps legacy feed off in data saver and skips early home fetch on reader', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'connection', { value: { saveData: true } })
  })
  let home = 0
  let legacy = 0
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/unified/home') home++
    if (path === '/api/homepage') legacy++
    return route.fulfill({
      json: path === '/api/unified/home'
        ? { popular: { items: [] }, latest: { items: [] }, health: null }
        : { items: [], unread: 0 },
    })
  })
  await page.goto(base + '/baca/komiku:1160/1')
  expect(home).toBe(0)
  await page.goto(base)
  await expect.poll(() => home).toBe(1)
  await page.waitForTimeout(450)
  expect(home).toBe(1)
  expect(legacy).toBe(0)
})
