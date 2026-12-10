/**
 * Dogfood shell/search/rak UX (Lane 3, task_0362ea3f7f78).
 * Vitest env = 'node': assertion `?raw` mengunci literal sumber, bukan DOM.
 */
import { describe, it, expect } from 'vitest'
import appSrc from './App.tsx?raw'
import homeSrc from './pages/Home.tsx?raw'
import rakSrc from './pages/Rak.tsx?raw'
import searchSrc from './pages/Search.tsx?raw'
import akunSrc from './pages/Akun.tsx?raw'
import sheetSrc from './components/SourceHealthSheet.tsx?raw'
import prefsSrc from './components/FavoritePrefsControl.tsx?raw'

const TABUNG_DESC = 'Tahan notifikasi sampai terkumpul beberapa chapter baru untuk baca maraton.'

describe('ISSUE-004: Rak tab Unduhan tidak memanggil API untuk tamu', () => {
  it('memantau getUser() sebelum unifiedApi.downloads()', () => {
    const load = rakSrc.slice(rakSrc.indexOf('const load = () =>'), rakSrc.indexOf('const loadRef ='))
    expect(load).toContain('if (!getUser())')
    expect(load).toContain('setData(null)')
    expect(load).toContain('setError(null)')
    expect(load).toContain('setLoading(false)')
    expect(load.indexOf('if (!getUser())')).toBeLessThan(load.indexOf('unifiedApi'))
    expect(rakSrc).toContain('Masuk untuk mengunduh')
  })
})

describe('ISSUE-005: Search label urutan & chip sumber menjawab konsisten', () => {
  it('satu defaultSortLabel untuk <select> dan Nilai aktif', () => {
    expect(searchSrc).toContain(
      "const defaultSortLabel = !searching && !filtered ? 'Populer' : SORTS[0].label",
    )
    expect(searchSrc).toContain("s.value === 'terbaru' ? defaultSortLabel : s.label")
    expect(searchSrc).toContain('`Urutan: ${srt === \'terbaru\' ? defaultSortLabel :')
  })

  it('effectiveFailed/effectiveOk memakai deadIds live saat semua sumber', () => {
    expect(searchSrc).toContain(
      'const effectiveFailed = src === null ? Math.max(listFailed, deadIds.size) : listFailed',
    )
    expect(searchSrc).toContain(
      'const effectiveOk = Math.max(0, listSourcesTotal - effectiveFailed)',
    )
    expect(searchSrc).toContain('ok={effectiveOk}')
    expect(searchSrc).toContain('warning={effectiveOk < listSourcesTotal}')
    // literal yang dikunci audit2HomeSearch.test.ts harus tetap utuh
    expect(searchSrc).toContain('`${ok}/${total} sumber menjawab`')
    expect(searchSrc).toContain('`${ok} sumber menjawab`')
  })

  it('chip peringatan memakai tone amber, bukan centang hijau', () => {
    expect(searchSrc).toContain('text-amber-600 ring-amber-500/30 dark:text-amber-400')
    expect(searchSrc).toContain('warning ? <span aria-hidden="true">!</span> : <span aria-hidden="true">✓</span>')
    expect(searchSrc).toContain('warning = false')
  })
})

describe('ISSUE-006: SourceHealthSheet keluar dari stacking context header', () => {
  it('render via createPortal ke document.body dengan z-50', () => {
    expect(sheetSrc).toContain("import { createPortal } from 'react-dom'")
    expect(sheetSrc).toContain("if (typeof document === 'undefined') return null")
    expect(sheetSrc).toContain('return createPortal(')
    expect(sheetSrc).toContain('document.body,')
    expect(sheetSrc).toContain('className="fixed inset-0 z-50"')
  })

  it('panel menyisakan safe-area bawah', () => {
    expect(sheetSrc).toContain('pb-[env(safe-area-inset-bottom)]')
  })
})

describe('ISSUE-007: Home tidak merender rating ★ 0', () => {
  it('badge kartu hanya muncul untuk skor positif finite', () => {
    expect(homeSrc).toContain('const scoreNum = rawScore ? Number(rawScore) : NaN')
    expect(homeSrc).toContain('Number.isFinite(scoreNum) && scoreNum > 0')
    expect(homeSrc).not.toContain("rawScore !== '-' ? `★ ${rawScore}`")
  })

  it('baris ringkas hanya menambah skor positif finite (atau string) dengan aman', () => {
    expect(homeSrc).toContain('const rowScoreText = normalizeScore(manga.score)')
    expect(homeSrc).toContain('const rowScore = Number(rowScoreText)')
    expect(homeSrc).toContain('Number.isFinite(rowScore) && rowScore > 0')
    expect(homeSrc).not.toContain('manga.score?.trim()')
    expect(homeSrc).not.toContain("manga.score !== '-' ? ` · ★ ${manga.score}`")
  })
})

describe('ISSUE-008a: TopBar tombol Akun langsung tanpa burger', () => {
  it('Akun tampil di mobile & desktop tanpa duplikat hidden sm:grid', () => {
    expect(appSrc).toContain('<CircleButton label="Akun" to="/akun">')
    expect(appSrc).not.toContain('<CircleButton label="Akun" to="/akun" className="hidden sm:grid">')
  })

  it('tidak ada dropdown menu-utama-mobile / state menuOpen', () => {
    expect(appSrc).not.toContain('menu-utama-mobile')
    expect(appSrc).not.toContain('setMenuOpen')
    expect(appSrc).not.toContain('label="Menu"')
    expect(appSrc).not.toContain('aria-label="Menu utama"')
  })
})

describe('ISSUE-008c: copy Tabung & Akun', () => {
  it('toggle Tabung punya title/aria-label deskriptif', () => {
    expect(rakSrc).toContain(`const TABUNG_DESC = '${TABUNG_DESC}'`)
    expect(rakSrc).toContain('title={TABUNG_DESC}')
    expect(rakSrc).toContain('aria-label={`Tabung — ${TABUNG_DESC}`}')
  })

  it('FavoritePrefsControl punya helper 1 baris', () => {
    expect(prefsSrc).toContain(TABUNG_DESC)
  })

  it('Akun menjelaskan sinkronisasi tanpa kata sandi', () => {
    expect(akunSrc).toContain(
      'Cukup pilih nama pengguna unik tanpa kata sandi untuk menyinkronkan',
    )
    expect(akunSrc).not.toContain('efektifnya undangan')
  })
})
