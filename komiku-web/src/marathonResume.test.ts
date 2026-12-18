import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MarathonPosition } from './marathonMemory'
import {
  findPositionForChapter,
  findPosition,
  latestForHandle,
  upsertPosition,
} from './marathonMemory'
import { resolveResumeTarget } from './progressResume'
import { buildItems, chapterNumberFromKey } from './components/ContinueReading'
import type { ProgressEntry } from './hooks/useProgress'
import type { HistoryEntry } from './rakStore'
import { marathonHref } from './readerSource'
import { resumeCta } from './pages/Series'
import { resumeLabel } from './progressResume'

const HERE = dirname(fileURLToPath(import.meta.url))
const src = (rel: string) => readFileSync(resolve(HERE, rel), 'utf8')

const SERIES = 'komiku:1284'
const CH = (n: number) => `${SERIES}:${n}`
const CH1 = CH(1)
const CH4 = CH(4)
const IMG = (n: number) => `https://cdn.example/solo/${n}.webp`
const T0 = 1_800_000_000_000

/** Simulasi membaca Ch1 → Ch2 → Ch3 → Ch4: chapterKey (sesi) tidak berubah. */
function chainAt(chapter: number, at: number, extra: Partial<MarathonPosition> = {}): MarathonPosition {
  return {
    chapterKey: CH(1),
    activeKey: CH(chapter),
    seriesKey: SERIES,
    pageId: IMG(chapter),
    offsetRatio: 0.25 + chapter / 100,
    blocks: chapter,
    chapterIdx: chapter - 1,
    at,
    ...extra,
  }
}

function progressEntry(over: Partial<ProgressEntry> = {}): ProgressEntry {
  return {
    seriesId: SERIES,
    seriesTitle: 'Solo Leveling',
    chapterId: CH(1), // progres lama tertinggal di Ch1
    chapterName: 'Chapter 1',
    page: 3,
    progress: 4 / 50,
    pageId: IMG(4),
    offsetRatio: 0.1,
    source: 'komiku',
    handle: CH(1),
    titleKey: 'solo-leveling',
    mode: 'marathon',
    at: T0,
    ...over,
  }
}

function historyEntry(over: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    title: 'Solo Leveling',
    cover_url: null,
    handle: SERIES,
    source: 'komiku',
    title_key: 'solo-leveling',
    last_chapter: '1',
    updated_at: T0,
    ...over,
  }
}

describe('marathon Ch1→Ch4 — memori sesi', () => {
  it('findPositionForChapter mencocokkan activeKey Ch4, findPosition tetap sesi Ch1', () => {
    const saved = chainAt(4, T0 + 4000)
    const entries = [saved]
    expect(findPosition(entries, CH(4))).toBeNull() // kontrak lama dipertahankan
    expect(findPosition(entries, CH(1))!.activeKey).toBe(CH(4))
    expect(findPositionForChapter(entries, CH(4))!.activeKey).toBe(CH(4))
    expect(findPositionForChapter(entries, CH(1))!.activeKey).toBe(CH(4))
    expect(findPositionForChapter(entries, CH(99))).toBeNull()
  })

  it('memilih at terbesar lalu memvalidasi via usablePosition', () => {
    const stale = chainAt(2, T0 + 1000)
    const fresh = chainAt(4, T0 + 3000)
    expect(findPositionForChapter([stale, fresh], CH(4))!.at).toBe(T0 + 3000)
    // Entri terbaru yang cacat ditolak (bukan jatuh ke entri lebih lama).
    const broken = { ...chainAt(4, T0 + 9000), pageId: '' }
    expect(findPositionForChapter([broken, stale, fresh], CH(4))).toBeNull()
  })

  it('upsertPosition menduplikasi satu series: Ch1 lama dibuang saat Ch4 tersimpan', () => {
    let entries: MarathonPosition[] = []
    for (let ch = 1; ch <= 4; ch++) {
      entries = upsertPosition(entries, chainAt(ch, T0 + ch * 1000))
    }
    expect(entries).toHaveLength(1)
    expect(entries[0].activeKey).toBe(CH(4))
    expect(entries[0].chapterIdx).toBe(3)
    // seri lain tidak ikut terbuang
    const other = chainAt(1, T0 + 10, { chapterKey: 'komiku:9999:1', seriesKey: 'komiku:9999' })
    expect(upsertPosition(entries, other)).toHaveLength(2)
    expect(latestForHandle(upsertPosition(entries, other), SERIES)!.activeKey).toBe(CH(4))
  })
})

describe('resolveResumeTarget — Ch4 maraton vs progres Ch1', () => {
  const saved = chainAt(4, T0 + 5000, { pageId: IMG(40), offsetRatio: 0.75 })

  it('mode marathon: activeKey lebih baru menang, pageId Ch4 dipakai, page=0', () => {
    const t = resolveResumeTarget(progressEntry(), saved, (k) => k.startsWith(`${SERIES}:`))!
    expect(t.chapterId).toBe(CH(4))
    expect(t.mode).toBe('marathon')
    expect(t.href).toBe(marathonHref(CH(4)))
    expect(t.page).toBe(0)
    expect(t.pageId).toBe(IMG(40))
    expect(t.offsetRatio).toBeCloseTo(0.75)
    expect(t.hasExactPage).toBe(true)
  })

  it('validator menolak activeKey yang bukan milik series →Chapter lama tetap dipertahankan', () => {
    const t = resolveResumeTarget(progressEntry(), saved, (k) => k === CH(1))!
    expect(t.chapterId).toBe(CH(1))
  })

  it('mode normal TIDAK menimpa chapterId walau marathonPos lebih baru', () => {
    const t = resolveResumeTarget(
      progressEntry({ mode: 'normal' }),
      saved,
      (k) => k.startsWith(`${SERIES}:`),
    )!
    expect(t.chapterId).toBe(CH(1))
    expect(t.mode).toBe('normal')
    expect(t.page).toBe(3)
    expect(t.pageId).toBe(IMG(4))
  })

  it('marathonPos lebih lama tidak mengambil alih', () => {
    const t = resolveResumeTarget(progressEntry(), chainAt(4, T0 - 5000))!
    expect(t.chapterId).toBe(CH(1))
  })

  it('CTA detail memakai chapter hasil rekonsiliasi', () => {
    const t = resolveResumeTarget(progressEntry(), saved)!
    expect(resumeCta({ ...progressEntry(), chapterId: t.chapterId }, t.page)!.label)
      .toBe('Lanjut Chapter 4')
  })
})

describe('ContinueReading buildItems — tampil Ch4', () => {
  const saved = chainAt(4, T0 + 5000, { pageId: IMG(40) })
  const forHandle = (handle: string) => (handle === SERIES || handle.endsWith(':1284') ? saved : null)

  it('dengan recent progress: label dan href Ch4, bukan Ch1', () => {
    const items = buildItems([progressEntry()], [historyEntry()], forHandle)
    expect(items).toHaveLength(1)
    expect(items[0].chapter).toContain('Ch. 4')
    expect(items[0].chapter).not.toContain('Ch. 1')
    expect(items[0].href).toBe(marathonHref(CH(4)))
    expect(items[0].page).toBe(0)
  })

  it('fallback history-only: label dan href tetap Ch4', () => {
    const items = buildItems([], [historyEntry()], forHandle)
    expect(items).toHaveLength(1)
    expect(items[0].chapter).toBe(`Ch. 4`)
    expect(items[0].href).toBe(marathonHref(CH(4)))
  })

  it('chapterNumberFromKey menjaga kunci chapter persis', () => {
    expect(chapterNumberFromKey(CH(4))).toBe('4')
    expect(chapterNumberFromKey('komiku:1284:00.1')).toBe('00.1')
  })
})


describe('kontrak activeKey di seluruh entry point', () => {
  it('useSeriesResume / ModeBacaSheet memakai activeKey, bukan chapterKey', () => {
    const sheet = src('components/ModeBacaSheet.tsx')
    expect(sheet).toContain('navigate(marathonHref(saved.activeKey))')

    const hook = src('hooks/useSeriesResume.ts')
    expect(hook).toContain('marathonHref: marathonPos ? marathonHref(marathonPos.activeKey) : null')
    // pencocokan progres juga menerima titleKey (lintas sumber)
    expect(hook).toContain('findProgress(recent, seriesId, titleKey)')
  })

  it('SeriesUnified meneruskan titleKey + chapter hasil rekonsiliasi ke CTA', () => {
    const page = src('pages/SeriesUnified.tsx')
    expect(page).toContain('data?.manga?.title_key ?? null')
    expect(page).toContain('chapterId: target?.chapterId ?? resume.chapterId')
    const legacy = src('pages/Series.tsx')
    expect(legacy).toContain('chapterId: target?.chapterId ?? resume.chapterId')
  })

  it('label memakai nomor chapter hasil restore, bukan chapterName lama', () => {
    expect(resumeLabel({ chapterId: CH4, source: null })).toBe('Chapter 4')
    expect(resumeLabel({ chapterId: CH4, source: null, chapterName: undefined })).toBe('Chapter 4')
    expect(marathonHref(CH4)).toBe('/maraton/komiku:1284/4')
    expect(marathonHref(CH1)).toBe('/maraton/komiku:1284/1')
  })
})

describe('ReaderMarathon — target-first restore', () => {
  const reader = () => src('pages/ReaderMarathon.tsx')

  it('tries the saved active chapter before falling back to the entry chapter', () => {
    const r = reader()
    const load = r.slice(r.indexOf('const load = async () => {'), r.indexOf('void load().catch'))
    const targetRequest = 'loadChapter(target, targetCtrl.signal, { source: lockedSource, warmHint })'
    const entryRequest = 'loadChapter(chapterId, ctrl.signal, {'
    expect(r).toContain('const target = saved?.activeKey ?? chapterId')
    expect(r).toContain('recentRef.current.find((p) => toChapterId(p.chapterId) === chapterId && p.pageId)')
    expect(load).toMatch(/if \(target !== chapterId && \(!routeHandle \|\| !targetHandle \|\| targetHandle === routeHandle\)\)/)
    expect(load).toContain(targetRequest)
    expect(load).toContain(entryRequest)
    expect(load).toContain('warmHint: target === chapterId ? warmHint : false')
    expect(load.indexOf(targetRequest)).toBeLessThan(load.indexOf(entryRequest))
    expect(load).toMatch(/if \(block\.chapterId === target && index >= 0\) \{\s*publish\(d, block, index\)\s*return/)
    expect(load).toMatch(/target === chapterId && block\.chapterId === target && pending\s*\? block\.images\.findIndex/)
    expect(load).toMatch(/setTimeout\(\(\) => \{\s*cancelTarget\(\)\s*reject\(/)
    expect(load).toContain('clearTimeout(timer)')
    expect(load).not.toContain('nextId')
  })

  it('centers the initial window, image priority and draft stream on the matched panel', () => {
    const r = reader()
    expect(r).toMatch(/setReadInBlock\(pageIndex \+ 1\)\s*setRestoreTargetIdx\(pageIndex\)/)
    expect(r).toContain('[restoreTargetIdx ?? Math.max(0, activePage - 1)]')
    expect(r).toMatch(/queuePriority=\{restoreTargetIdx !== null\s*\? readerPagePriority\(i, restoreTargetIdx, b.images.length\)/)
    expect(r).toContain('if (b.images.length === 0 || (restoreTargetIdx !== null && bi !== 0)) continue')
    expect(r).toMatch(/const startIdx = restoreTargetIdx \?\?[\s\S]*?streamChapterDrafts\(\s*b.images,\s*startIdx,/)
  })

  it('anchors by block and panel while protecting saved progress from programmatic scroll', () => {
    const r = reader()
    expect(r).toContain('data-reader-page={globalIdx} data-b={bi} data-page={i}')
    expect(r).toContain('`[data-reader-page][data-b="0"][data-page="${restoreTargetIdx}"]`')
    expect(r).toContain('setScrollToAnchor(el, pending)')
    expect(r).toContain("querySelectorAll<HTMLElement>('[data-reader-page][data-b]')")
    expect(r).toContain('protectRestoreWriteRef.current = pending !== null')
    expect(r).toMatch(/const write = \(force: boolean\) => \{[\s\S]*?if \(pendingRef.current \|\| protectRestoreWriteRef.current\) return/)
    expect(r).toContain('const chapterKey = sessionStartRef.current?.key ?? head.chapterId')
  })

  it('sinkron marathonMemory + useProgress + rakStore pada write', () => {
    const r = reader()
    expect(r).toContain('marathon.save({')
    expect(r).toContain("mode: 'marathon'")
    expect(r).toContain('{ rakOnly: true }')
    expect(r).toContain('lastWrittenPosRef')
    expect(r).toContain('lastWriteYRef.current > 240 && window.scrollY < lastWriteYRef.current - 120')
  })

  it('exitMarathon memakai activeBlock + mode normal + literal pin', () => {
    const r = reader()
    expect(r).toContain('blocks.find((b) => b.chapterId === saved?.activeKey) ?? curBlock ?? head')
    expect(r).toContain("mode: 'normal'")
    expect(r).toContain('offsetRatio: saved?.offsetRatio ?? 0')
    // pin lama tetap ada
    expect(r).toContain('{ markOnly: true }')
    expect(r).toContain('onSettled={(ok) =>')
    expect(r).toContain('eager={bi === 0 && i < 3}')
  })
})

describe('useProgress — flush saat keluar', () => {
  const srcProgress = () => src('hooks/useProgress.ts')

  it('dirtyPushRef dijaga dan di-flush pada pagehide/visibilitychange/unmount', () => {
    const s = srcProgress()
    expect(s).toContain('const dirtyPushRef = useRef(false)')
    expect(s).toContain('dirtyPushRef.current = true')
    expect(s).toContain("window.addEventListener('pagehide', flushDirty)")
    expect(s).toContain("document.addEventListener('visibilitychange', onHide)")
    expect(s).toContain('void progressApi\n      .put(entriesRef.current as unknown as Record<string, unknown>[])')
    expect(s).toContain('if (!isUnauthorized(err)) console.warn(\'useProgress: gagal flush progres\', err)')
  })
})

describe('ContinueReading — pin literal uji lama tidak berubah', () => {
  const cr = () => src('components/ContinueReading.tsx')

  it('pin progress/source/Lanjut baca/testid/href', () => {
    const s = cr()
    expect(s).toContain('progress: number | null')
    expect(s).toContain('progress: Math.min(1, Math.max(0, p.progress))')
    expect(s).toContain('source: p.source ?? entry.source')
    expect(s).toContain('source: entry.source')
    expect(s.match(/Lanjut baca/g)).toHaveLength(1)
    expect(s).toContain('data-testid="continue-reading-card"')
    expect(s).toContain('to={item.href}')
    expect(s).toContain('to="/rak?tab=sejarah"')
  })
})
