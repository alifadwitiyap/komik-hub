/**
 * P1 — animasi & reduced-motion: unit test + source-contract tests.
 * Vitest env = 'node'; source-contract via ?raw mengunci kontrak literal yang
 * tidak bisa dirender (tap handler, kelas animasi, media query).
 * Run: npx vitest run src/p1AnimationMotion.test.ts
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createTapTracker } from './tapTracker'
import readerSrc from './pages/Reader.tsx?raw'
import marathonSrc from './pages/ReaderMarathon.tsx?raw'
import homeSrc from './pages/Home.tsx?raw'

// Windows checkout bisa menyimpan css dengan CRLF — normalisasi dulu supaya
// assertion `.toContain('... {\n  ...')` (LF literal) tidak gagal platform.
const readCss = (url: URL): string =>
  readFileSync(fileURLToPath(url), 'utf8').replace(/\r\n/g, '\n')

const css = readCss(new URL('./index.css', import.meta.url))

describe('P1 tap tracker — tap sahaja, bukan scroll/pinch', () => {
  it('tap biasa (diam, <900ms) = toggle', () => {
    const t = createTapTracker()
    t.down(1, 'mouse', 100, 100, 1000)
    t.up(1)
    expect(t.shouldToggle(100, 100, 1050)).toBe(true)
  })

  it('geser >12px (scroll) bukan tap', () => {
    const t = createTapTracker()
    t.down(1, 'touch', 100, 100, 1000)
    t.up(1)
    expect(t.shouldToggle(130, 100, 1050)).toBe(false)
  })

  it('tahan >900ms bukan tap', () => {
    const t = createTapTracker()
    t.down(1, 'touch', 100, 100, 1000)
    t.up(1)
    expect(t.shouldToggle(100, 100, 2000)).toBe(false)
  })

  it('pointercancel (scroll dibatalkan browser) bukan tap', () => {
    const t = createTapTracker()
    t.down(1, 'touch', 100, 100, 1000)
    t.cancel(1)
    expect(t.shouldToggle(100, 100, 1030)).toBe(false)
  })

  it('pinch/dua jari bersamaan bukan tap', () => {
    const t = createTapTracker()
    t.down(1, 'touch', 100, 100, 1000)
    t.down(2, 'touch', 200, 200, 1005)
    t.up(1)
    t.up(2)
    expect(t.shouldToggle(100, 100, 1050)).toBe(false)
  })

  it('kontrol halaman (mis. tombol reload) bukan tap chrome', () => {
    const control = (x: number) => x === 5
    const t = createTapTracker(control)
    t.down(1, 'mouse', 5, 5, 1000)
    t.up(1)
    expect(t.shouldToggle(5, 5, 1010)).toBe(false)
  })

  it('gesture baru setelah invalid sukses lagi', () => {
    const t = createTapTracker()
    t.down(1, 'touch', 100, 100, 1000)
    t.cancel(1)
    expect(t.shouldToggle(100, 100, 1010)).toBe(false)
    t.down(2, 'touch', 50, 50, 2000)
    t.up(2)
    expect(t.shouldToggle(50, 50, 2050)).toBe(true)
  })
})

describe('P1 source contracts', () => {
  it('kedua tap layer pakai tracker + kelas reader-tap-layer (opacity-only, tanpa transform gambar)', () => {
    for (const src of [readerSrc, marathonSrc]) {
      expect(src).toContain('createTapTracker(tapHitsReaderControl)')
      expect(src).toContain('reader-tap-layer fixed inset-0')
      expect(src).toContain('onPointerCancel={(e) => tap.cancel(e.pointerId)}')
      // B1: zone-aware resolve replaces HUD-only shouldToggle.
      expect(src).toContain('const action = tap.resolve(')
      expect(src).toContain('action.type')
    }
    expect(css).toMatch(/\.reader-tap-layer\s*\{\s*touch-action:\s*pan-y/)
    expect(css).toMatch(/\.reader-chrome-fade\s*\{[^}]*transition:\s*opacity 140ms var\(--ease-out\)/)
    // tidak ada translate pada chrome fade
    expect(css).not.toMatch(/\.reader-chrome-fade\s*\{[^}]*transform:/)
  })

  it('keeps page jumps and chapter labels static and responds to reader taps immediately', () => {
    expect(css).not.toContain('chapter-label-fade')
    expect(marathonSrc).not.toContain('marathon-chapter-label-switch')
    expect(marathonSrc).toContain('data-marathon-chapter-label={b.chapterId}')
    for (const src of [readerSrc, marathonSrc]) {
      expect(src).not.toMatch(/(?:behavior:\s*|:\s*)'smooth'/)
      expect(src).toMatch(/if \(action.type === 'hud'\) \{\s*chrome\.toggle\(\)/)
      expect(src).toMatch(/else if \(action.type === 'zoom'\) \{\s*(?:\/\/[^\n]*\n\s*)?chrome\.toggle\(\)/)
    }
  })

  it('carousel autoplay berhenti pada reduced motion + interaksi manual', () => {
    expect(homeSrc).toContain("window.matchMedia('(prefers-reduced-motion: reduce)')")
    expect(homeSrc).toContain('if (mq.matches) return')
    expect(homeSrc).toContain('onPointerDownCapture={() => setAutoplay(false)}')
  })
})

describe('Reader HUD and progress hairline', () => {
  const readerCss = readCss(new URL('./styles/reader.css', import.meta.url))

  it('shows and hides both HUD bars instantly and makes hidden controls non-interactive', () => {
    expect(readerCss).toMatch(/\.reader-hud-top\.reader-chrome-fade,\s*\.reader-hud-bottom\.reader-chrome-fade\s*\{\s*transition: none/)
    expect(readerCss).toMatch(/\.reader-hud-top\[data-hidden='true'\],\s*\.reader-hud-bottom\[data-hidden='true'\]\s*\{\s*pointer-events: none/)
  })

  it('defines the shared motion tokens', () => {
    const motionCss = readFileSync(
      fileURLToPath(new URL('./styles/motion.css', import.meta.url)),
      'utf8',
    )
    expect(motionCss).toMatch(/--dur-hud:\s*140ms/)
    expect(motionCss).toMatch(/--ease-snappy:\s*var\(--ease-out\)/)
    expect(motionCss).toMatch(/--ease-out-emil:\s*var\(--ease-out\)/)
    expect(motionCss).toMatch(/--dur-press:\s*100ms/)
    expect(motionCss).toMatch(/--dur-sheet:\s*500ms/)
    expect(motionCss).toMatch(/--dur-floating:\s*200ms/)
    expect(css).toMatch(/--dur-toast:\s*400ms/)
  })

  it('preset JS selaras: sheetSpring 420/36/0.8, popover 0.96→1 160ms', () => {
    const motionTs = readFileSync(
      fileURLToPath(new URL('./lib/motion.ts', import.meta.url)),
      'utf8',
    )
    expect(motionTs).toMatch(/stiffness: 420,\s*damping: 36,\s*mass: 0\.8/)
    expect(motionTs).toContain('scale: 0.96')
    expect(motionTs).toMatch(/duration: 0\.16/)
    expect(motionTs).toContain('export const DUR_PRESS_MS = 100')
    expect(motionTs).toContain('export const DUR_HUD_MS = 140')
    expect(motionTs).toContain('export const DUR_SHEET_MS = 500')
  })

  it('hairline 2px scaleX dari kiri, ditulis lewat ref.style tanpa setState per frame', () => {
    expect(readerCss).toMatch(/\.reader-progress-hairline\s*\{[^}]*height: 2px/)
    expect(readerCss).toMatch(/transform: scaleX\(0\)/)
    expect(readerCss).toMatch(/transform-origin: left center/)
    expect(readerCss).toMatch(/top: env\(safe-area-inset-top\)/)
    for (const src of [readerSrc, marathonSrc]) {
      expect(src).toContain('reader-progress-hairline')
      expect(src).toContain('hairlineRef.current.style.transform')
      expect(src).toMatch(/scaleX\(\$\{p\}\)/)
    }
  })

  it('auto-hide threshold 24px', () => {
    const hookSrc = readFileSync(
      fileURLToPath(new URL('./hooks/useChromeOnScroll.ts', import.meta.url)),
      'utf8',
    )
    expect(hookSrc).toContain('const HIDE_THRESHOLD_PX = 24')
    expect(hookSrc).toContain('const SHOW_THRESHOLD_PX = 56')
  })
})
