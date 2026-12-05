/**
 * ISSUE-003 / ISSUE-008b — kontrak UX reader (Lane 2) + Worker 3 regressions.
 *
 * Vitest env = 'node' (tanpa jsdom/@testing-library), jadi assertion memakai
 * pola yang sama dengan p2A11y.test.ts / readerP0.test.ts: import `?raw`
 * mengunci kontrak literal di source, bukan render.
 *
 * Run: npx vitest run src/readerSettingsTheme.test.ts
 */
import { describe, it, expect } from 'vitest'
import sheetSrc from './components/ReaderSettingsSheet.tsx?raw'
import menuSrc from './components/ReaderMenu.tsx?raw'
import iconsSrc from './icons.tsx?raw'
import settingsHookSrc from './hooks/useReaderSettings.ts?raw'
import autoScrollSrc from './hooks/useAutoScroll.ts?raw'
import overlayHistorySrc from './hooks/useReaderOverlayHistory.ts?raw'
import fullscreenSrc from './hooks/useAutoFullscreen.ts?raw'
import modeSwitchSrc from './hooks/useModeSwitch.ts?raw'
import readerSettingsSrc from './readerSettings.ts?raw'

/** Potong blok `<Row .../>` untuk sebuah label (dari `<Row` sampai `/>`). */
function rowBlock(src: string, label: string): string {
  const at = src.indexOf(`label="${label}"`)
  expect(at, `baris "${label}" harus ada di ReaderSettingsSheet`).toBeGreaterThan(0)
  const start = src.lastIndexOf('<Row', at)
  const end = src.indexOf('/>', at)
  expect(end).toBeGreaterThan(start)
  return src.slice(start, end + 2)
}

describe('ISSUE-003 — sheet Preferensi mengikuti kanvas reader gelap', () => {
  it('menghitung darkCanvas dari paperLight + canvasTheme (bukan tema aplikasi)', () => {
    expect(sheetSrc).toContain(
      "const darkCanvas = !settings.paperLight && settings.canvasTheme !== 'terang'",
    )
  })

  it('kontainer & header sticky memakai palet gelap eksplisit saat darkCanvas', () => {
    // Permukaan sheet + teks utama.
    expect(sheetSrc).toMatch(/darkCanvas \? 'bg-\[#161922\] text-zinc-100' : 'bg-ink-900'/)
    // Dua header sticky: handle (top-0) dan bilah judul (top-11) — keduanya
    // harus punya background gelap & border terang, dengan urutan class yang
    // sama persis seperti yang dipakai komponen (tanpa whitespace).
    const normalized = sheetSrc.replace(/\s+/g, ' ')
    expect(normalized).toContain(
      'darkCanvas ? \'bg-[#161922]/95 border-t border-white/10\' : \'bg-ink-900\'',
    )
    expect(normalized.match(/darkCanvas \? 'bg-\[#161922\]\/95 border-t border-white\/10' : 'bg-ink-900'/g)?.length).toBe(2)
    // Teks judul & warna sekunder mengikuti palet gelap.
    expect(sheetSrc).toContain("darkCanvas ? 'text-zinc-100' : 'text-ink-100'")
    expect(sheetSrc).toContain("const secondaryText = darkCanvas ? 'text-zinc-400' : 'text-ink-500'")
  })

  it('segmented button, switch, dan border tidak putih saat kanvas gelap', () => {
    expect(sheetSrc).toContain(
      "const segInactive = darkCanvas ? 'border-white/15 bg-white/5 text-zinc-200' : 'border-ink-300 text-ink-300'",
    )
    expect(sheetSrc).toContain(': segInactive')
    expect(sheetSrc).toContain(': radioInactive')
    expect(sheetSrc).toContain('? radioDisabled')
    expect(sheetSrc).toContain("toggle ? 'bg-brand-amber' : dark ? 'bg-white/20' : 'bg-ink-700'")
  })

  it('setiap baris menerima flag darkCanvas (label, ikon, value, switch ikut gelap)', () => {
    expect(sheetSrc).toContain('dark = false')
    expect(sheetSrc).toContain('dark?: boolean')
    expect(sheetSrc).toContain("dark ? 'bg-white/10 text-zinc-200' : 'bg-ink-850 text-ink-300'")
    expect(sheetSrc).toContain("dark ? 'text-zinc-100' : 'text-ink-100'")
    // Semua pemanggilan <Row ...> di sheet harus meneruskan dark={darkCanvas}.
    const rowOpens = sheetSrc.match(/<Row\b/g) ?? []
    const darkFlags = sheetSrc.match(/dark=\{darkCanvas\}/g) ?? []
    expect(rowOpens.length).toBe(13)
    expect(darkFlags.length).toBe(rowOpens.length)
  })

  it('menjaga kontrak aksesibilitas & drag yang sudah ada', () => {
    for (const contract of [
      'sticky top-0',
      'useSheetDrag',
      'h-11',
      'h-1 w-9',
      'openerRef.current?.focus({ preventScroll: true })',
      'role="dialog"',
      'aria-modal="true"',
      'aria-labelledby={titleId}',
      'aria-label="Tutup preferensi"',
      'role="switch"',
      'aria-checked={toggle}',
      'aria-labelledby={labelId ?? generatedLabelId}',
      'focus-visible:ring-2',
    ]) {
      expect(sheetSrc, `kontrak "${contract}" harus dipertahankan`).toContain(contract)
    }
  })
})

describe('ISSUE-003 — empat baris settings punya ikon berbeda (tanpa 4x IconBars)', () => {
  const rows = [
    { label: 'Mode Baca', icon: 'IconScrollMode' },
    { label: 'Lebar Halaman', icon: 'IconPageWidth' },
    { label: 'Tema Kanvas', icon: 'IconPalette' },
    { label: 'Tap tepi', icon: 'IconTapEdges' },
  ]

  it('masing-masing baris memakai ikon unik yang dimaksud', () => {
    for (const { label, icon } of rows) {
      expect(rowBlock(sheetSrc, label)).toContain(`<${icon} `)
    }
    const used = rows.map(({ label }) => {
      const block = rowBlock(sheetSrc, label)
      return block.match(/<Icon[A-Za-z]+/)?.[0]
    })
    expect(new Set(used).size).toBe(4)
  })

  it('tidak ada IconBars di sheet dan keempat ikon didefinisikan sebagai SVG outline 24×24', () => {
    expect(sheetSrc).not.toContain('IconBars')
    for (const { icon } of rows) {
      expect(iconsSrc).toMatch(new RegExp(`export function ${icon}\\(`))
      const start = iconsSrc.indexOf(`export function ${icon}(`)
      const block = iconsSrc.slice(start, iconsSrc.indexOf('\n}', start) + 2)
      expect(block).toContain('viewBox="0 0 24 24"')
      expect(block).toContain('fill="none"')
      expect(block).toContain('stroke="currentColor"')
    }
  })
})

describe('ISSUE-008b — hint keyboard hanya di perangkat fine-pointer, tanpa jargon "chrome"', () => {
  it('hint pintasan disembunyikan di layar sentuh via fine-pointer media query', () => {
    expect(menuSrc).toContain('hidden [@media(hover:hover)_and_(pointer:fine)]:flex')
    const hint = menuSrc.slice(menuSrc.indexOf('Petunjuk pintasan keyboard'))
    expect(hint).toContain('C')
    expect(hint).toContain('F')
    expect(hint).toContain('layar penuh')
  })

  it('tidak ada jargon "chrome" di copy pengguna (komentar termasuk)', () => {
    expect(menuSrc.toLowerCase()).not.toContain('chrome')
    expect(menuSrc).toContain('bilah')
  })
})

describe('Worker 3 — reader UX contracts (source pins)', () => {
  it('overlay history pushes one entry and ignores popstate from its own back()', () => {
    expect(overlayHistorySrc).toContain('if (!pushedRef.current)')
    expect(overlayHistorySrc).toContain("window.history.pushState({ komikHubOverlay: active }, '')")
    expect(overlayHistorySrc).toContain('window.history.replaceState({ komikHubOverlay: active }, \'\')')
    expect(overlayHistorySrc).toContain('ignoringPopRef.current = true')
    expect(overlayHistorySrc).toContain('window.history.back()')
  })

  it('auto-scroll uses rAF with capped delta time, five speeds and interaction pauses', () => {
    expect(autoScrollSrc).toContain('requestAnimationFrame(tick)')
    expect(autoScrollSrc).toContain('Math.min(MAX_FRAME_MS')
    expect(autoScrollSrc).toContain('acc += pxPerSecFor(speed)')
    expect(autoScrollSrc).toMatch(/AUTO_SCROLL_SPEEDS = \[45, 75, 120, 180, 260\]/)
    expect(autoScrollSrc).toContain('RESUME_DELAY_MS = 800')
    expect(autoScrollSrc).toContain("window.addEventListener('pointerdown'")
    expect(autoScrollSrc).toContain("window.addEventListener('wheel'")
    expect(autoScrollSrc).toContain('cachedScrollHeight = document.documentElement.scrollHeight')
    expect(autoScrollSrc).toContain('cachedScrollHeight - 2')
    expect(autoScrollSrc).toContain('prefers-reduced-motion: reduce')
    expect(autoScrollSrc).toContain('showToast(')
  })

  it('fullscreen has webkit fallbacks and settings no longer drives native fullscreen', () => {
    expect(fullscreenSrc).toContain('webkitRequestFullscreen')
    expect(fullscreenSrc).toContain('webkitFullscreenElement')
    expect(fullscreenSrc).toContain('webkitExitFullscreen')
    expect(fullscreenSrc).toContain("'webkitfullscreenchange'")
    expect(fullscreenSrc).toContain('Mode layar penuh aktif · Ketuk layar untuk kontrol')
    expect(settingsHookSrc).not.toContain('requestFullscreen')
    expect(settingsHookSrc).toContain('visibilitychange')
    expect(settingsHookSrc).toMatch(/navigator\.wakeLock\s*\.request\('screen'\)/)
    expect(settingsHookSrc).toContain('nightShiftOverlay: settings.nightShift')
    expect(settingsHookSrc).not.toContain("filter: 'sepia(0.4) hue-rotate(-12deg)'")
  })

  it('reader settings validation clamps all numeric and enum fields', () => {
    for (const field of ['brightness', 'warmth', 'speed', 'canvasTheme', 'readMode']) {
      expect(readerSettingsSrc, `${field} harus divalidasi`).toContain(field)
    }
    expect(readerSettingsSrc).toContain('clampNum(out.brightness, 0, 100, 100)')
    expect(readerSettingsSrc).toContain('clampNum(out.warmth, 0, 100, 0)')
    expect(readerSettingsSrc).toContain('clampNum(out.speed, 1, 5, 1)')
    expect(readerSettingsSrc).toContain('CANVAS_THEMES.includes')
    expect(readerSettingsSrc).toContain('READ_MODES.includes')
  })

  it('mode switch preserves source/query and shows feedback', () => {
    expect(modeSwitchSrc).toContain("['source', 'queue']")
    expect(modeSwitchSrc).toContain("showToast('Mode Maraton aktif')")
    expect(modeSwitchSrc).toContain("showToast('Kembali ke Reader biasa')")
  })
})
