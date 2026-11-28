import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { genreHref, resumeCta } from './pages/Series'
import searchSrc from './pages/Search.tsx?raw'
import seriesSrc from './pages/Series.tsx?raw'
import unifiedSrc from './pages/SeriesUnified.tsx?raw'
import recentSrc from './recentSearches.ts?raw'
import heroSrc from './components/detail/DetailHero.tsx?raw'
import ctaBarSrc from './components/detail/DetailCtaBar.tsx?raw'
import listHeaderSrc from './components/detail/ChapterListHeader.tsx?raw'
import dockSrc from './components/detail/DownloadDock.tsx?raw'
import jumpSrc from './components/ChapterJumpSearch.tsx?raw'

const detailPages = [seriesSrc, unifiedSrc]

describe('detail: genre chip → /cari?genre=', () => {
  it('memakai id slug dari API apa adanya', () => {
    expect(genreHref('action', 'Action')).toBe('/cari?genre=action')
    expect(genreHref('shounen', 'Shounen')).toBe('/cari?genre=shounen')
  })

  it('kunci desain tidak diubah; URL genre lama dibersihkan jadi slug', () => {
    expect(genreHref('/genre/boys-love/', "Boys' Love")).toBe('/cari?genre=boys-love')
    expect(genreHref('', 'Slice of Life')).toBe('/cari?genre=slice-of-life')
    expect(genreHref('', '')).toBe('/cari')
  })

  it('chips 44px dan hanya dirender kalau data genre ada — lewat DetailHero bersama', () => {
    // JSX chip dipindah ke components/detail/DetailHero.tsx; kedua halaman
    // wajib tetap me-mount hero bersama itu.
    expect(seriesSrc).toContain('<DetailHero')
    expect(unifiedSrc).toContain('<DetailHero')
    expect(heroSrc).toContain('to={genreHref(g.id, g.name)}')
    expect(heroSrc).toContain('inline-flex min-h-11 shrink-0 items-center rounded-full')
    expect(heroSrc).toContain('genres && genres.length > 0 && (')
    // MangaOut belum punya field genre di kontrak API unified — halaman
    // unified tetap yang menghitung datanya, hero yang merendernya.
    expect(unifiedSrc).toContain('MangaOut belum punya field genre di kontrak API unified')
    expect(unifiedSrc).toContain('genres={unifiedGenres ?? null}')
  })
})

describe('detail: CTA lanjut baca', () => {
  it('kunci chapter persis dipertahankan', () => {
    expect(resumeCta({ chapterId: 'komiku:1548:1189.2', page: 55, progress: 0.64 }, 55)).toEqual({
      label: 'Lanjut Chapter 1189.2',
      sub: 'Hal. 56 · 64%',
    })
    expect(resumeCta({ chapterId: '811 Fix', page: 0, progress: 0 }, 0)?.label)
      .toBe('Lanjut Chapter 811 Fix')
  })

  it('halaman dan persen dibatasi rentang data yang sah', () => {
    expect(resumeCta({ chapterId: '7', page: 2, progress: 1.4 })?.sub).toBe('Hal. 3 · 100%')
    expect(resumeCta({ chapterId: '7', page: -3, progress: -0.2 })?.sub).toBe('Hal. 1 · 0%')
    expect(resumeCta(undefined)?.label).toBeUndefined()
  })

  it('fallback fresh user dan marathon tidak dihapus', () => {
    expect(seriesSrc).toContain('cta = { label: `Baca ${oldest.name}`, to: readerHref(String(oldest.id)) }')
    expect(seriesSrc).toContain('marathonLink ?? marathonHref(String(oldest.id))')
    expect(unifiedSrc).toContain("marathonLink ?? `/maraton/${handle}/${oldest.number}`")
    expect(unifiedSrc).toContain('`Baca ${chapterLabel(oldest)}`')
    expect(unifiedSrc).toContain('`/baca/${handle}/${newest.number}`')
    expect(unifiedSrc).toContain('setPendingSources(r.pending ?? [])')
  })
})

describe('search: history 6 chip + trending statis + grid 2 kolom', () => {
  it('history punya tombol hapus per chip dan global clear hanya saat >1', () => {
    expect(recentSrc).toContain('RECENT_MAX = 6')
    expect(searchSrc).toContain('setRecent(forgetRecent(r))')
    expect(searchSrc).toContain('aria-label={`Hapus ${r}`}')
    expect(searchSrc).toContain('min-h-11 min-w-11 shrink-0 place-items-center')
    expect(searchSrc).toContain('{recent.length > 1 && (')
  })

  it('label trending tidak mengaku data live', () => {
    expect(searchSrc).toContain('Genre Populer')
    expect(searchSrc).not.toContain('Coba cari')
  })

  it('decode entity HTML sebelum judul masuk kartu', () => {
    const apiSrc = readFileSync(fileURLToPath(new URL('./api.ts', import.meta.url)), 'utf8')
    expect(apiSrc).toContain('export function decodeEntities(')
    expect(apiSrc).toContain('title: decodeEntities(m.title)')
  })

  it('2 kolom kartu ringkas tetap memakai cover 2:3 dan judul 2 baris', () => {
    expect(searchSrc).toContain('grid grid-cols-2 gap-2 [&>ul]:contents')
    expect(searchSrc).toContain('[&>ul>li>a>div:first-child]:w-full')
    expect(searchSrc).toContain('[&>ul>li>a>div:last-child>p:first-child]:text-[12.5px]')
    expect(searchSrc).toContain('[&>ul>li>a>div:last-child>p.font-bold]:bg-black/70')
    expect(searchSrc).toContain('<MangaCard manga={m} compact />')
  })
})

describe('detail: komponen bersama components/detail/* dipakai kedua halaman', () => {
  it('Series dan SeriesUnified me-mount DetailHero/DetailCtaBar/ChapterListHeader/DownloadDock', () => {
    for (const src of detailPages) {
      expect(src).toContain('<DetailHero')
      expect(src).toContain('<DetailCtaBar')
      expect(src).toContain('<ChapterListHeader')
      expect(src).toContain('<DownloadDock')
      expect(src).toContain('components/detail/')
    }
  })
  it('CTA bar seragam: sticky 2 tombol + sumber notice + pill sumber asal', () => {
    expect(ctaBarSrc).toContain('primarySub')
    expect(ctaBarSrc).toContain('sourceNotice')
    expect(ctaBarSrc).toContain('Buka di sumber asal')
    expect(unifiedSrc).toContain('showSourcePill={Boolean(sourceNotice)}')
  })
  it('dock unduhan seragam: banner offline + coba lagi chapter gagal', () => {
    expect(dockSrc).toContain('Tidak ada koneksi internet — unduhan akan gagal')
    expect(dockSrc).toContain('Coba lagi chapter gagal')
    expect(dockSrc).toContain('data-download-dock')
  })
  it('header daftar chapter seragam: status entri + lompat + urutan + belum dibaca', () => {
    expect(listHeaderSrc).toContain('role="status"')
    expect(listHeaderSrc).toContain('Lompat chapter')
    expect(listHeaderSrc).toContain('Ch. 1 ↑')
    expect(listHeaderSrc).toContain('Belum dibaca')
    // toggle urutan + filter kini aktif di KEDUA halaman
    for (const src of detailPages) {
      expect(src).toContain('onToggleOrder=')
      expect(src).toContain('onToggleUnread=')
    }
  })
})

describe('detail: sheet lompat chapter aksesibel (00.1 exact match)', () => {
  it('ChapterJumpSheet adalah dialog aksesibel dengan focus trap', () => {
    expect(jumpSrc).toContain('export function ChapterJumpSheet')
    expect(jumpSrc).toContain('role="dialog"')
    expect(jumpSrc).toContain('aria-modal="true"')
    expect(jumpSrc).toContain('aria-label="Lompat chapter"')
    expect(jumpSrc).toContain('preventScroll: true')
    expect(jumpSrc).toContain("e.key === 'Escape'")
    expect(jumpSrc).toContain("e.key === 'Tab'")
  })
  it('sheet di-mount oleh kedua halaman dan dibuka dari ChapterListHeader', () => {
    for (const src of detailPages) {
      expect(src).toContain('<ChapterJumpSheet')
      expect(src).toContain('onJump={() => setJumpOpen(true)}')
    }
  })
})
