/**
 * Fast Reader 3-Layer Progressive (Micro-Preview → Readable Draft → Crisp HD).
 *
 * Vitest env = node: fungsi murni & antrean diuji langsung; kontrak markup
 * .tsx di-pin lewat import `?raw` (pola yang sama dengan readerP0/advanced).
 * SSE parser diuji dengan `fetch` + ReadableStream palsu.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { canDirectCdn, imgDraftSrc, effectiveSrcSetWidths, pickEffectiveWidth, imgSrc, READER_WIDTHS, seedDirectCdnEnabled } from './imgUrl'
import {
  isLagMode,
  markPendingSlow,
  acquireHdUpgradeSlot,
  acquireImageSlot,
  recordImageSettle,
  resetImageQueue,
} from './imgQueue'
import { isConstrainedAuto, streamChapterDrafts, toMicroDataUrl, type DraftPreviewFrame } from './draftStream'
import comicSrc from './components/ComicImage.tsx?raw'
import readerSrc from './pages/Reader.tsx?raw'
import seriesSrc from './pages/SeriesUnified.tsx?raw'
import readerSourceSrc from './readerSource.ts?raw'
import marathonSrc from './pages/ReaderMarathon.tsx?raw'
import readerCssSrc from './styles/reader.css?raw'
import typeSrc from './types.ts?raw'
import { unifiedKey } from './readerSource'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const cssText =
  readerCssSrc || readFileSync(fileURLToPath(new URL('./styles/reader.css', import.meta.url)), 'utf8')

const RAW = 'https://img.komiku.org/pages/1.jpg?x=1'

beforeEach(() => {
  resetImageQueue()
  vi.stubGlobal('navigator', { connection: undefined, onLine: true })
  // Kontrak SSE streamChapterDrafts diuji terpisah dari shortcut Direct CDN:
  // di browser nyata shortcut itu sah (draft tidak pernah dipakai untuk direct).
  seedDirectCdnEnabled(false)
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetImageQueue()
})

describe('constrained Auto first panel and preview traffic', () => {
  it.each([
    [{ effectiveType: '4g', rtt: 40, downlink: 10 }, false],
    [{ effectiveType: '3g', rtt: 0, downlink: 0 }, false],
    [{ effectiveType: '3g', rtt: 400 }, true],
    [{ effectiveType: '4g', downlink: 0.4 }, true],
    [{ saveData: true }, true],
  ])('reads connection hints %j before any image samples', (connection, constrained) => {
    vi.stubGlobal('navigator', { connection, onLine: true })
    expect(isConstrainedAuto('auto')).toBe(constrained)
    expect(isConstrainedAuto('hd')).toBe(false)
  })

  it('skips the draft POST after a slow request flags later Auto panels', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    markPendingSlow()

    expect(isConstrainedAuto('auto')).toBe(true)
    await streamChapterDrafts([RAW], 0, vi.fn())
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps the offline panel path even when stale connection hints are slow', () => {
    vi.stubGlobal('navigator', { connection: { saveData: true }, onLine: false })
    expect(isConstrainedAuto('auto')).toBe(false)
  })
})

describe('imgDraftSrc', () => {
  it('menghasilkan URL proxy /img dengan tier=draft (default w=380)', () => {
    expect(imgDraftSrc(RAW)).toBe(
      `/img/p.webp?u=${encodeURIComponent(RAW)}&w=380&tier=draft`,
    )
  })

  it('menghormati width & buster', () => {
    expect(imgDraftSrc(RAW, 420, 123)).toBe(
      `/img/p.webp?u=${encodeURIComponent(RAW)}&w=420&tier=draft&t=123`,
    )
  })

  it('mengembalikan "" untuk host tak proxyable / kosong', () => {
    expect(imgDraftSrc('https://evil.example/x.jpg')).toBe('')
    expect(imgDraftSrc(null)).toBe('')
    expect(imgDraftSrc(undefined)).toBe('')
  })

  it('TIDAK mengubah format imgSrc / imgSrcSet', () => {
    expect(imgSrc(RAW)).toBe(`/img/p.webp?u=${encodeURIComponent(RAW)}&w=640`)
    expect(READER_WIDTHS).toEqual([480, 640, 900, 1280])
  })
})

describe('effectiveSrcSetWidths / pickEffectiveWidth', () => {
  it('lag mode → [480,640], lebar 480', () => {
    expect(effectiveSrcSetWidths(true)).toEqual([480, 640])
    expect(pickEffectiveWidth(1200, true)).toBe(480)
  })

  it('normal → READER_WIDTHS, lebar mengikuti viewport', () => {
    expect(effectiveSrcSetWidths(false)).toEqual(READER_WIDTHS)
    expect(pickEffectiveWidth(390, false)).toBe(480)
    expect(pickEffectiveWidth(1200, false)).toBe(900)
  })

  it('slowLink dipaksa lag walaupun argumen false', () => {
    vi.stubGlobal('navigator', { connection: { saveData: true }, onLine: true })
    expect(effectiveSrcSetWidths(false)).toEqual([480, 640])
    expect(pickEffectiveWidth(1200, false)).toBe(480)
  })
})

describe('isLagMode / markPendingSlow / clear', () => {
  it('awal false; markPendingSlow → true; settle cepat membersihkan', () => {
    expect(isLagMode()).toBe(false)
    markPendingSlow()
    expect(isLagMode()).toBe(true)
    recordImageSettle(100)
    expect(isLagMode()).toBe(false)
  })

  it('settle 500ms TIDAK menandai lag (ambang baru 1200ms)', () => {
    recordImageSettle(500)
    expect(isLagMode()).toBe(false)
  })

  it('settle lambat (>1200ms) menandai lag', () => {
    recordImageSettle(1300)
    expect(isLagMode()).toBe(true)
  })

  it('resetImageQueue mengembalikan mode normal', () => {
    markPendingSlow()
    recordImageSettle(900)
    resetImageQueue()
    expect(isLagMode()).toBe(false)
  })

  it('slowLink selalu lag', () => {
    vi.stubGlobal('navigator', { connection: { effectiveType: '2g' }, onLine: true })
    expect(isLagMode()).toBe(true)
  })
})

describe('acquireHdUpgradeSlot (low-priority queue)', () => {
  it('langsung jalan saat tidak ada eager / waiter', () => {
    const calls: string[] = []
    const rel = acquireHdUpgradeSlot(() => calls.push('hd'))
    expect(calls).toEqual(['hd'])
    rel()
    rel() // idempoten
  })

  it('TIDAK jalan saat eager aktif, lalu jalan setelah eager dilepas', () => {
    const calls: string[] = []
    const relEager = acquireImageSlot(0, () => void calls.push('eager'))
    const relHd = acquireHdUpgradeSlot(() => void calls.push('hd'))
    expect(calls).toEqual(['eager'])
    relEager()
    expect(calls).toEqual(['eager', 'hd'])
    relHd()
  })

  it('tidak mencuri slot dari waiter panel biasa', () => {
    const calls: string[] = []
    const r1 = acquireImageSlot(1, () => void calls.push('p1'))
    const r2 = acquireImageSlot(1, () => void calls.push('p2'))
    const rh = acquireHdUpgradeSlot(() => void calls.push('hd'))
    expect(calls).toEqual(['p1', 'p2']) // cap normal 2, hd menunggu
    r1()
    expect(calls).toEqual(['p1', 'p2', 'hd'])
    r2()
    rh()
  })

  it('lag mode membatasi total HD + panel jadi 1', () => {
    markPendingSlow()
    const calls: string[] = []
    const r1 = acquireImageSlot(1, () => void calls.push('p1'))
    const rh1 = acquireHdUpgradeSlot(() => void calls.push('hd1'))
    const rh2 = acquireHdUpgradeSlot(() => void calls.push('hd2'))
    expect(calls).toEqual(['p1']) // p1 pakai 1 slot, hd tidak jalan
    r1()
    expect(calls).toEqual(['p1', 'hd1']) // hd2 masih menunggu (cap 1)
    rh1()
    expect(calls).toEqual(['p1', 'hd1', 'hd2'])
    rh2()
  })
})

describe('acquireHdUpgradeSlot nearViewport (prioritas HD dekat layar)', () => {
  it('mendahului waiter priority=1 yang masih mengantre', () => {
    const calls: string[] = []
    const b1 = acquireImageSlot(1, () => void calls.push('bg1'))
    const b2 = acquireImageSlot(1, () => void calls.push('bg2'))
    const b3 = acquireImageSlot(1, () => void calls.push('bg3'))
    const near = acquireHdUpgradeSlot(() => void calls.push('hdNear'), true)
    expect(calls).toEqual(['bg1', 'bg2']) // bg3 & hdNear sama-sama menunggu slot
    b1()
    // HD dekat dipompa SEBELUM waiter latar belakang yang tersisa.
    expect(calls).toEqual(['bg1', 'bg2', 'hdNear', 'bg3'])
    b2()
    b3()
    near()
  })

  it('masih menunggu di belakang priority=2 (nearViewport panel)', () => {
    const calls: string[] = []
    const b1 = acquireImageSlot(1, () => void calls.push('bg1'))
    const b2 = acquireImageSlot(1, () => void calls.push('bg2'))
    const r2 = acquireImageSlot(2, () => void calls.push('slot2'))
    const near = acquireHdUpgradeSlot(() => void calls.push('hdNear'), true)
    expect(calls).toEqual(['bg1', 'bg2'])
    b1()
    expect(calls).toEqual(['bg1', 'bg2', 'slot2']) // priority 2 menang dulu
    b2()
    expect(calls).toEqual(['bg1', 'bg2', 'slot2', 'hdNear'])
    r2()
    near()
  })

  it('masih menunggu di belakang eager priority=0', () => {
    const calls: string[] = []
    const r0 = acquireImageSlot(0, () => void calls.push('eager'))
    const near = acquireHdUpgradeSlot(() => void calls.push('hdNear'), true)
    expect(calls).toEqual(['eager'])
    r0()
    expect(calls).toEqual(['eager', 'hdNear'])
    near()
  })
})

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  let i = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close()
        return
      }
      controller.enqueue(encoder.encode(chunks[i++]))
    },
  })
  return { ok: true, body: stream } as unknown as Response
}

describe('toMicroDataUrl (raw base64 → data-url)', () => {
  it('membungkus base64 WebP mentah', () => {
    expect(toMicroDataUrl('UklGRiQAAABXRUJQVlA4')).toBe(
      'data:image/webp;base64,UklGRiQAAABXRUJQVlA4',
    )
  })

  it('idempoten untuk data-url yang sudah benar', () => {
    const url = 'data:image/webp;base64,UklGRg=='
    expect(toMicroDataUrl(url)).toBe(url)
  })

  it('mengembalikan "" untuk null / undefined / string kosong', () => {
    expect(toMicroDataUrl('')).toBe('')
    expect(toMicroDataUrl(null)).toBe('')
    expect(toMicroDataUrl(undefined)).toBe('')
  })

  it('streamChapterDrafts TETAP meneruskan b64 mentah (kontrak SSE)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse(['data: {"i":0,"w":420,"h":620,"b64":"AAA"}\n\n']),
    )
    vi.stubGlobal('fetch', fetchMock)
    const frames: DraftPreviewFrame[] = []
    await streamChapterDrafts([RAW], 0, (f) => frames.push(f))
    expect(frames).toEqual([{ i: 0, w: 420, h: 620, b64: 'AAA' }])
  })
})

describe('streamChapterDrafts (SSE chunked parsing)', () => {
  it('mengurai frame yang terpotong lintas chunk & berhenti pada done:true', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        'data: {"i":0,"w":420,"h":620,"b64":"AAA"}\n\ndata: {"i":1,"w":420,"h":6',
        '20,"b64":"BBB"}\n\ndata: {"done":true}\n\n',
        'data: {"i":2,"w":1,"h":1,"b64":"CCC"}\n\n',
      ]),
    )
    vi.stubGlobal('fetch', fetchMock)
    const frames: DraftPreviewFrame[] = []
    await streamChapterDrafts([RAW, RAW, RAW], 2, (f) => frames.push(f))
    expect(frames).toEqual([
      { i: 0, w: 420, h: 620, b64: 'AAA' },
      { i: 1, w: 420, h: 620, b64: 'BBB' },
    ])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, opts] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/unified/img-drafts-stream')
    expect(opts.method).toBe('POST')
    expect(JSON.parse(opts.body as string)).toEqual({ urls: [RAW, RAW, RAW], start: 2 })
  })

  it('meneruskan skip hanya bila tidak kosong', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(['data: {"done":true}\n\n']))
    vi.stubGlobal('fetch', fetchMock)
    await streamChapterDrafts([RAW, RAW, RAW], 0, () => {}, undefined, [0, 2])
    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(opts.body as string)).toEqual({
      urls: [RAW, RAW, RAW],
      start: 0,
      skip: [0, 2],
    })

    fetchMock.mockClear()
    await streamChapterDrafts([RAW], 0, () => {}, undefined, [])
    const [, optsEmpty] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(optsEmpty.body as string)).toEqual({ urls: [RAW], start: 0 })
  })

  it('bail segera saat urls kosong / offline (tanpa fetch)', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await streamChapterDrafts([], 0, () => {})
    expect(fetchMock).not.toHaveBeenCalled()

    vi.stubGlobal('navigator', { connection: undefined, onLine: false })
    await streamChapterDrafts([RAW], 0, () => {})
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('menelan error jaringan tanpa melempar', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    await expect(streamChapterDrafts([RAW], 0, () => {})).resolves.toBeUndefined()
  })
})

describe('ComicImage progressive source contracts (raw source pin)', () => {
  it('menaikkan 3 prop baru + lapisan micro/draft/HD', () => {
    expect(comicSrc).toContain('microPreview?: string')
    expect(comicSrc).toContain('activePage?: number')
    expect(comicSrc).toContain('blur-[2px] scale-[1.01] select-none')
    expect(comicSrc).toContain('imgDraftSrc(src, 380)')
    expect(comicSrc).toContain('acquireHdUpgradeSlot(() => setHdOn(true))')
    expect(comicSrc).toContain('pickEffectiveWidth(window.innerWidth, lagMode)')
    expect(comicSrc).toContain('effectiveSrcSetWidths(lagMode)')
    expect(comicSrc).toContain('markPendingSlow()')
    expect(comicSrc).toContain('}, 2500)')
  })

  it('w3-2: reveal menunggu decode dengan fallback timeout, instant memakai state, turunan dimemoisasi', () => {
    // reveal hanya setelah decode selesai / timeout, tapi slot dilepas di awal onLoad.
    expect(comicSrc).toContain('const DECODE_REVEAL_TIMEOUT_MS = 150')
    expect(comicSrc).toContain("typeof el.decode === 'function'")
    expect(comicSrc).toContain('el.decode().then(reveal, reveal)')
    expect(comicSrc).toContain('DECODE_REVEAL_TIMEOUT_MS')
    expect(comicSrc).toContain('decodeTimerRef.current = setTimeout(reveal, DECODE_REVEAL_TIMEOUT_MS)')
    expect(comicSrc).toMatch(
      /settle\(\)[\s\S]*?const reveal = \(\) => \{[\s\S]*?setShown\(true\)[\s\S]*?el\.decode\(\)\.then\(reveal, reveal\)/,
    )
    // Cached image: state (bukan ref) dipakai sebelum setShown(true).
    expect(comicSrc).toContain('const [instant, setInstant] = useState(false)')
    expect(comicSrc).not.toContain('instantRef')
    expect(comicSrc).toMatch(
      /setInstant\(true\)[\s\S]*?setShown\(true\)/,
    )
    expect(comicSrc).toContain("data-instant={instant ? 'true' : undefined}")
    // Per-panel derivations dimemoisasi; getReaderSettings tidak di-parse tiap render.
    expect(comicSrc).toContain("import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'")
    expect(comicSrc).toContain('const url = useMemo(() => imgUrl(src), [src])')
    expect(comicSrc).toContain('const rememberedRatio = useMemo(() => aspectOf(url), [url])')
    expect(comicSrc).toContain('const readerSettings = useMemo(() => getReaderSettings(), [])')
    expect(comicSrc).not.toContain('getReaderSettings().prefetchMode')
    expect(comicSrc).toContain('const progressive = !offline && !directFallback && isProxyable(src)')
    expect(comicSrc).toContain('const srcSet = useMemo(')
    expect(comicSrc).toContain('const draftUrl = useMemo(')
    // Kontrak viewport lama tetap literal.
    expect(comicSrc).toContain('pickEffectiveWidth(window.innerWidth, lagMode)')
    expect(comicSrc).toContain('window.innerWidth <= 520')
  })

  it('ComicImage menjaga draft yang terbaca & tidak memancing osilasi lebar', () => {
    // Tombol "Muat ulang" tidak boleh muncul setelah draf terbaca, walaupun
    // upgrade HD masih mengantre di belakang.
    expect(comicSrc).toContain('if (!started || shown || (draftShown && !hdOn) || failed || retryPending || waitingForOnline)')
    expect(comicSrc).toMatch(/setHdFailed\(true\)\s*\} else \{\s*setStuck\(true\)\s*failedCallbackRef\.current\?\.\(\)\s*settledRef\.current\?\.\(false, pageIndex\)\s*\}\s*\}, STUCK_MS\)/)
    // Draf 12 KB TIDAK mencatat settle cepat (yang membuka CAP_FAST=6).
    expect(comicSrc).toContain('setDraftShown(true)')
    expect(comicSrc).toContain('releaseRef.current?.()')
    expect(comicSrc).toMatch(/setDraftShown\(true\)\s*releaseRef\.current\?\.\(\)\s*settledRef\.current\?\.\(true, pageIndex\)/)
    // HD yang gagal setelah draft tampil tidak menggantinya kotak abu-abu.
    expect(comicSrc).toContain('if (draftShown) {')
    // Latch lagMode sekali saat HD menyala → srcSet tidak berubah di tengah download.
    expect(comicSrc).toContain('hdLagLatchRef')
    expect(comicSrc).toContain(
      'const lagMode = hdOn\n    ? (hdLagLatchRef.current ?? (hdLagLatchRef.current = isLagMode()))\n    : isLagMode()',
    )
    // HP ≤520px DPR=3 dibatasi 640w; unit test effectiveSrcSetWidths tak berubah.
    expect(comicSrc).toContain('const rawSrcSetWidths = effectiveSrcSetWidths(lagMode)')
    expect(comicSrc).toContain("window.innerWidth <= 520")
    expect(comicSrc).toContain('rawSrcSetWidths.filter((w) => w <= 640)')
    // nearViewport upgradeHD diprioritaskan (literal lama tetap ada).
    expect(comicSrc).toContain('acquireHdUpgradeSlot(() => setHdOn(true), true)')
  })

  it('exclusive panel-0 slot + scroll-cancel', () => {
    expect(comicSrc).toContain(
      'const slotPriority = queuePriority ?? (eager ? (pageIndex ? 2 : 0) : 1)',
    )
    expect(comicSrc).toContain('pageIndex < activePage - 5')
  })

  it('guard offline / non-proxyable / directFallback → HD langsung', () => {
    expect(comicSrc).toContain('navigator.onLine === false')
    expect(comicSrc).toContain('isProxyable(src)')
    expect(comicSrc).toContain('!directFallback')
  })

  it('pin lama TIDAK berubah', () => {
    expect(comicSrc).toContain('`Panel ${pageNumber} gagal dimuat`')
    expect(comicSrc).toContain('`${label} · Muat ulang`')
    expect(comicSrc).toContain('reader-panel-failed')
    expect(comicSrc).toContain('min-h-11')
    expect(comicSrc).toContain('`Memuat panel ${panelNumber}...`')
    expect(comicSrc).toContain('reader-panel-skeleton')
    expect(comicSrc).toContain('mountAhead = 1200')
    expect(comicSrc).toContain('rootMargin: `${mountAhead}px 0px`')
    expect(comicSrc).toContain('aspectRatio: String(ratio)')
    expect(comicSrc).toContain('data-reader-control="page-retry"')
    expect(comicSrc).toContain('pageNumber={pageIndex === undefined ? undefined : pageIndex + 1}')
    expect(comicSrc).toContain('setBuster(Date.now())')
    expect(readerSrc).toContain('eager={i >= startIndex && i < startIndex + 3}')
    expect(marathonSrc).toContain('eager={bi === 0 && i < 3}')
  })
})

describe('0-RTT inline micro_previews contracts (raw source pin)', () => {
  it('skeleton label tidak lagi bertabrakan dengan img width=1000', () => {
    expect(cssText).toMatch(
      /\.reader-panel-skeleton-label\s*\{[\s\S]*position:\s*absolute[\s\S]*white-space:\s*nowrap/,
    )
    expect(cssText).toMatch(/reader-panel-skeleton[\s\S]*min-height: 180px/)
  })

  it('types + readerSource meneruskan micro_previews', () => {
    expect(typeSrc).toContain('micro_previews?: (string | null)[] | null')
    expect((typeSrc.match(/micro_previews\?: \(string \| null\)\[\] \| null/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect(readerSourceSrc).toContain('micro_previews?: (string | null)[] | null')
    expect(readerSourceSrc).toContain('micro_previews: u.micro_previews ?? null')
  })

  it('Reader men-seed microPreviews dari data.micro_previews dan mengirim skip', () => {
    expect(readerSrc).toContain('data:image/webp;base64,${b64}')
    expect(readerSrc).toContain('d.micro_previews ?? []')
    expect(readerSrc).toContain('setMicroPreviews(seeded)')
    expect(readerSrc).toContain('const skip = Object.keys(seededMicroRef.current).map(Number)')
    expect(readerSrc).toContain('ctrl.signal,\n        skip,')
    expect(marathonSrc).toContain('microPreviews: d.micro_previews ?? null')
    expect(marathonSrc).toContain('`data:image/webp;base64,${b64}`')
    expect(marathonSrc).toContain('seededMicroRefs.current.get(b.chapterId) ?? []')
  })
})

describe('Streaming micro-preview memakai toMicroDataUrl (raw source pin)', () => {
  it('Reader & Marathon TIDAK pernah menyimpan f.b64 mentah ke microPreviews', () => {
    expect(readerSrc).toContain('const url = toMicroDataUrl(f.b64)')
    expect(readerSrc).toContain(
      'if (url) setMicroPreviews((prev) => (prev[f.i] ? prev : { ...prev, [f.i]: url }))',
    )
    expect(readerSrc).not.toContain('[f.i]: f.b64')
    expect(marathonSrc).toContain('const url = toMicroDataUrl(f.b64)')
    expect(marathonSrc).toContain(
      'if (url) setMicroPreviews((prev) => (prev[key] ? prev : { ...prev, [key]: url }))',
    )
    expect(marathonSrc).not.toContain('[key]: f.b64')
  })

  it('ComicImage menormalkan microPreview sebagai defense-in-depth', () => {
    expect(comicSrc).toContain('const safeMicroSrc = microPreview')
    expect(comicSrc).toContain("microPreview.startsWith('data:')")
    expect(comicSrc).toContain('`data:image/webp;base64,${microPreview}`')
    expect(comicSrc).toContain('{safeMicroSrc && !shown && (')
    expect(comicSrc).toContain('src={safeMicroSrc}')
  })
})

describe('Reader / ReaderMarathon streaming contracts (raw source pin)', () => {
  it('Reader menghubungkan streamChapterDrafts + microPreviews + activePage', () => {
    expect(readerSrc).toContain('Math.max(0, activePage - 1)')
    expect(readerSrc).toContain('microPreview={microPreviews[i]}')
    expect(readerSrc).toContain('activePage={activePage}')
    expect(readerSrc).toContain('draftStreamRef.current?.abort()')
    expect(readerSrc).toContain('queuePriority={readerPagePriority(i, activeIndex, images.length)}')
  })

  it('ReaderMarathon streaming blok baru + microPreview per blok', () => {
    expect(marathonSrc).toContain('b.images,')
    expect(marathonSrc).toContain('ctrl.signal,')
    expect(marathonSrc).toContain('microPreview={microPreviews[`${b.chapterId}:${i}`]}')
  })
})

describe('Fase 1 Reader perf fixes (indeks Maraton, tight-loop, HD slot, webtoon draft)', () => {
  const isScrolledPast = (activePage: number | undefined, pageIndex: number | undefined) =>
    activePage !== undefined && pageIndex !== undefined && pageIndex < activePage - 5

  it('skenario Maraton start=22, activePage=29 memakai indeks lokal (activePage - start)', () => {
    expect(marathonSrc).toContain('activePage={activePage - start}')
    expect(marathonSrc).toContain('pageIndex={i}')
    const localActive = 29 - 22 // 7
    expect(isScrolledPast(localActive, 0)).toBe(true) // 0 < 2 → terlewat
    expect(isScrolledPast(localActive, 1)).toBe(true) // 1 < 2 → terlewat
    expect(isScrolledPast(localActive, 2)).toBe(false) // 2 < 2 → masih dekat
    expect(isScrolledPast(localActive, 3)).toBe(false)
  })

  it('blok masa depan start=44, activePage=25 tidak pernah ter-cancel', () => {
    const localActive = 25 - 44 // -19
    expect(isScrolledPast(localActive, 0)).toBe(false)
    expect(isScrolledPast(localActive, 10)).toBe(false)
  })

  it('lompat chapter / restore: scroll-cancel tidak memanggil setMounted(false) dan guard isScrolledPast reaktif', () => {
    // Scroll jauh ke bawah (activePage=30), lalu restore/lompat ke atas (activePage=22, start=22 → local=0)
    expect(isScrolledPast(30 - 22, 0)).toBe(true)
    expect(isScrolledPast(22 - 22, 0)).toBe(false)
    expect(comicSrc).toContain('if (started || shown || isScrolledPast || failed || waitingForOnline) return')
    expect(comicSrc).toContain('}, [url, attempt, isScrolledPast])')
    // Scroll-cancel releases the slot and resets started without calling setMounted(false).
    expect(comicSrc).toMatch(
      /if \(!isScrolledPast \|\| shown \|\| draftShown\) return[\s\S]*?setStarted\(false\)/,
    )
    expect(comicSrc).not.toMatch(/isScrolledPast[\s\S]{0,200}setMounted\(false\)/)
  })

  it('slot HD tidak lepas saat hdOn=true dan draft webtoon non-2G dimatikan', () => {
    expect(comicSrc).toContain('}, [started, progressive, draftOn, attempt])')
    expect(comicSrc).not.toContain('}, [started, progressive, draftOn, hdOn, attempt])')
    expect(comicSrc).toContain('const isVerticalStrip = ratioKnown && ratio < 0.45')
    expect(comicSrc).toContain('progressive && (!isVerticalStrip || slowLink())')
    expect(readerSrc).toContain('resetImageQueue()')
    expect(marathonSrc).toContain('resetImageQueue()')
  })
})

describe('Track B: canDirectCdn allowlist & guard', () => {
  it('menerima host CDN terverifikasi non-Referer (Shinigami, Komiku, Kiryuu)', () => {
    expect(canDirectCdn('https://cdn.shinigami.gg/chapter/1/01.jpg')).toBe(true)
    expect(canDirectCdn('https://img.komiku.org/upload5/a/1.webp')).toBe(true)
    expect(canDirectCdn('https://image4.komiku.to/a/1.jpg')).toBe(true)
    expect(canDirectCdn('https://cdn.kiryuu.io/a/1.webp')).toBe(true)
  })

  it('menolak host wajib-Referer MGKomik, DoH Komikindo, http://, dan host tak dikenal', () => {
    expect(canDirectCdn('https://id.mgkomik.cc/cover.webp')).toBe(false)
    expect(canDirectCdn('https://static2.mgis.my.id/data/1.webp')).toBe(false)
    expect(canDirectCdn('https://komikindo.ch/wp-content/uploads/1.jpg')).toBe(false)
    expect(canDirectCdn('https://www.komikindo.ch/wp-content/uploads/1.jpg')).toBe(false)
    expect(canDirectCdn('http://cdn.shinigami.gg/1.jpg')).toBe(false)
    expect(canDirectCdn('https://evil.example/1.jpg')).toBe(false)
  })
})

describe('W4: CTA prewarm, warmPanelUrl & preconnect (raw source pin)', () => {
  it('CTA prewarm SeriesUnified mem-parse /baca/ DAN /maraton/ lalu memakai unifiedKey(h, num)', () => {
    expect(seriesSrc).toContain(
      'const match = /^\\/(?:baca|maraton)\\/([^/]+)\\/([^/?#]+)/.exec(href)',
    )
    expect(seriesSrc).toContain('chapterKey: unifiedKey(h, num)')
    expect(seriesSrc).toContain('loadChapter(target.chapterKey, ctrl.signal')
    // Kunci mentah (path href) tidak boleh masuk cache chapter.
    expect(seriesSrc).not.toContain('loadChapter(target.key,')
  })

  it('regex yang sama mem-parse kedua bentuk rute menjadi kunci unified', () => {
    // Literal identik dengan yang dipin di atas — bukti perilaku, bukan teks.
    const CTA_RE = /^\/(?:baca|maraton)\/([^/]+)\/([^/?#]+)/
    for (const href of [
      '/baca/komiku:123/45.1',
      '/maraton/komiku:123/45.1',
      '/baca/komiku:123/45.1?page=3#top',
    ]) {
      const m = CTA_RE.exec(href)
      expect(m).not.toBeNull()
      expect(unifiedKey(decodeURIComponent(m![1]), decodeURIComponent(m![2]))).toBe(
        'komiku:123:45.1',
      )
    }
  })

  it('prewarm CTA memakai warmPanelUrl + preconnect + referrer no-referrer', () => {
    expect(seriesSrc).toContain('warmPanelUrl(u, window.innerWidth)')
    expect(seriesSrc).toContain('preconnectImageOrigin(imgs[0])')
    expect(seriesSrc).toContain("im.referrerPolicy = 'no-referrer'")
    expect(seriesSrc).toContain('void im.decode?.().catch(() => {})')
    // Intent baris chapter: unified 80ms pointer intent (mouse hover + pointerdown), tanpa touchstart langsung.
    expect(seriesSrc).toContain(', 80)')
    expect(seriesSrc).toContain('onRowPointerMove')
    expect(seriesSrc).toContain('rowPrewarmRef.current = entry')
  })

  it('Reader: warms the next chapter and preconnects the initial panel', () => {
    expect(readerSrc).toContain('observeChapterLookahead({')
    expect(readerSrc).not.toContain('im.src = imgSrc(u)')
    expect(readerSrc).toContain('const initialImage = data?.images?.[startIndex]')
    expect(readerSrc).toContain('if (initialImage) preconnectImageOrigin(initialImage)')
  })

  it('ComicImage meneruskan status Direct CDN ke antrean', () => {
    expect(comicSrc).toContain('{ directCdn: directFallback }')
  })
})
