import { test, expect } from 'playwright/test'

const base = process.env.KOMIKHUB_BASE_URL || 'http://127.0.0.1:5173'
test.use({ serviceWorkers: 'block', launchOptions: { executablePath: process.env.CHROME_PATH } })

test('quiet hours load and persist when no service worker is active', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('komik-akun-v1', 'qa_push'))
  let settings = { enabled: true, quiet_start_hour: 22, quiet_end_hour: 8 }
  await page.route('**/api/**', async (route) => {
    if (new URL(route.request().url()).pathname !== '/api/push/settings') {
      return route.fulfill({ json: { entries: [], items: [], unread: 0 } })
    }
    if (route.request().method() === 'PUT') {
      settings = route.request().postDataJSON()
      return route.fulfill({ json: { ok: true } })
    }
    return route.fulfill({ json: settings })
  })

  await page.goto(base + '/akun')
  const start = page.getByRole('combobox', { name: 'Jam mulai tenang' })
  await expect(start).toHaveValue('22')
  await start.selectOption('21')
  await expect(page.getByRole('status')).toHaveText('Pengaturan jam tenang tersimpan.')
  await page.reload()
  await expect(start).toHaveValue('21')
  await expect(page.getByRole('combobox', { name: 'Jam selesai tenang' })).toHaveValue('8')

  const activate = page.getByRole('switch', { name: 'Aktifkan', exact: true })
  await activate.click()
  await expect(page.getByRole('alert')).toHaveText('Layanan push belum siap di browser ini.')
  await expect(activate).toBeEnabled()
})
