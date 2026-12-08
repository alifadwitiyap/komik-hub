import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { usePickableChapters } from '../hooks/usePickableChapters'
import { useSheetPresence } from '../hooks/useSheetPresence'
import { SourceStatus } from './SourceStatus'
import SourceBadge, { sourceLabel } from './SourceBadge'
import { useSheetDrag } from '../hooks/useSheetDrag'
import '../styles/sheets.css'
import { sortByChapterNumber, chapterEditionLabel } from '../chapterOrder'
import { useReadMarks } from '../hooks/useReadMarks'
import { marathonHref, readerHref, parseUnifiedKey } from '../readerSource'

export interface ChapterPickerSheetProps {
  open: boolean
  onClose: () => void
  /** kunci chapter acuan — menentukan flow (unified/legacy) + series tujuan */
  chapterKey: string | null
  /** id manga legacy (angka) — dipakai kalau flow unified tidak terdeteksi */
  legacySeriesId: number | null
  /**
   * Chapter yang ditandai "sedang dibaca". Default = `chapterKey`. Di mode
   * maraton berbeda: rantai chapter bisa menyeberang sumber, jadi chapter
   * yang sedang dibaca belum tentu chapter pertama (acuan series).
   */
  currentKey?: string | null
  /** judul series, untuk konteks di header */
  seriesTitle?: string | null
  /** title_key series — untuk menandai chapter yang sudah dibaca (abu) */
  titleKey?: string | null
  /** reader biasa atau mode maraton (URL tujuan beda) */
  mode?: 'reader' | 'marathon'
  /** Dipanggil saat link chapter diklik (menggantikan onClose agar tidak history.back). */
  onNavigateToChapter?: (key: string) => void
}

/**
 * Sheet "Pilih Chapter" — ganti kolom komentar/reaksi di footer reader.
 *
 * UX:
 *  - daftar chapter milik series yang SEDANG dibaca (bukan daftar global),
 *  - pencarian nomor/judul untuk series panjang (ratusan chapter),
 *  - chapter aktif ditandai + digulir ke tengah layar,
 *  - tombol "Terbaru" buat lompat ke chapter terakhir.
 *
 * Navigasi pakai <Link replace> supaya menumpuk entry history: membaca
 * ch1→ch2→pilih ch3 lalu tekan "kembali" langsung ke halaman series, bukan
 * chapter per chapter.
 */
export default function ChapterPickerSheet({
  open,
  onClose,
  chapterKey,
  legacySeriesId,
  currentKey,
  seriesTitle,
  titleKey = null,
  mode = 'reader',
  onNavigateToChapter,
}: ChapterPickerSheetProps) {
  const [q, setQ] = useState('')
  const [order, setOrder] = useState<'lama' | 'terbaru'>('terbaru')
  const mounted = useSheetPresence(open)
  const { chapters, loading, error, pending, failed, retry } = usePickableChapters({
    enabled: open,
    chapterKey,
    legacySeriesId,
  })
  // Jangan rekatkan filter pencarian lama: saat sheet ditutup, kosongkan `q`
  // supaya membuka ulang tidak menjebak user di hasil filter sebelumnya.
  useEffect(() => {
    if (!open) setQ('')
  }, [open])
  // Chapter yang sudah pernah dibuka → abu, sama seperti di halaman series.
  const { isRead } = useReadMarks(titleKey)
  const markedKey = currentKey ?? chapterKey
  // Nomor chapter ternormalisasi (tanpa leading zero) untuk pencocokan akurat
  // di mode unified — di situ kunci chapter bisa beda (handle:native:nomor vs
  // handle:nomor) tapi nomornya sama.
  const markedNumber = markedKey ? parseUnifiedKey(markedKey)?.number ?? null : null
  const normNum = (s: string) => s.trim().replace(/^0+(?=\d)/, '').replace(/[._]/g, '.')
  // Badge sumber di daftar hanya perlu kalau ada >1 sumber. Kalau semua
  // chapter dari sumber yang sama, label di header sudah cukup.
  const distinctSources = useMemo(
    () => [...new Set(chapters.map((c) => c.source).filter((s): s is string => Boolean(s)))],
    [chapters],
  )
  const showSourceBadge = distinctSources.length > 1
  const singleSourceLabel = distinctSources.length === 1 ? sourceLabel(distinctSources[0]) : null
  const listRef = useRef<HTMLUListElement | null>(null)
  const currentRef = useRef<HTMLAnchorElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  // ID unik per instance (useId) — bukan id statis, supaya dua sheet di
  // halaman yang sama tidak saling menunjuk label yang salah.
  const titleId = useId()
  const descId = useId()
  const queueMode =
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('queue') === '1'
  const currentSource =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('source') : null
  const drag = useSheetDrag({ panelRef, onClose, enabled: open })

  // chapter aktif → digulir ke tengah DAFTAR saja (bukan scrollIntoView: itu
  // ikut menggulir kontainer induk saat transisi masuk dan merusak posisi
  // halaman reader). Offset dihitung relatif terhadap listRef.
  useEffect(() => {
    if (!open || !mounted) return
    if (panelRef.current) panelRef.current.scrollTop = 0
    const raf = requestAnimationFrame(() => {
      const list = listRef.current
      const el = currentRef.current
      if (!list || !el) return
      const elRect = el.getBoundingClientRect()
      const listRect = list.getBoundingClientRect()
      const delta = elRect.top - listRect.top - (list.clientHeight - elRect.height) / 2
      list.scrollTop = Math.max(0, list.scrollTop + delta)
    })
    return () => cancelAnimationFrame(raf)
  }, [open, mounted, chapters.length, markedKey])

  // A11Y MODAL: saat sheet dibuka, fokus pindah ke panel dialog (bukan kotak
  // pencarian agar keyboard virtual HP tidak otomatis terbuka dan menutupi
  // daftar chapter). Saat ditutup, fokus kembali ke elemen yang membuka sheet.
  // `mounted` mengunci efek ini supaya tidak race dengan useSheetPresence saat
  // sheet masih terpasang untuk animasi keluar.
  useLayoutEffect(() => {
    if (!open || !mounted) return
    const ae = document.activeElement
    const opener = ae instanceof HTMLElement && ae !== document.body ? ae : null
    panelRef.current?.focus({ preventScroll: true })
    return () => {
      // preventScroll: mengembalikan fokus ke tombol pemicu tidak boleh
      // menggulir halaman (reader sedang menampilkan chapter baru).
      opener?.focus({ preventScroll: true })
    }
  }, [open, mounted])

  // Escape menutup sheet + Tab diputar di dalam dialog (focus trap).
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
        return
      }
      if (e.key !== 'Tab') return
      const panel = panelRef.current
      if (!panel) return
      const focusables = panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input, [tabindex]:not([tabindex="-1"])',
      )
      if (focusables.length === 0) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      // fokus nyasar ke luar dialog (mis. setelah tap area kosong) → tarik
      // kembali ke elemen pertama, jangan biarkan Tab jalan ke halaman di
      // belakang sheet.
      if (!active || !panel.contains(active)) {
        e.preventDefault()
        first.focus()
        return
      }
      if (e.shiftKey && (active === first || active === panel)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  // SCROLL LOCK: sheet adalah overlay — halaman di belakang tidak boleh
  // ikut ter-scroll (atau chrome reader ikut hilang) saat sheet terbuka.
  //
  // Versi lama cuma memblokir event `wheel`; di HP tidak ada wheel, jadi
  // sentuhan tetap menggulir halaman di belakang sheet. Sekarang scroll
  // dikunci di dokumen (menutup touch + wheel + PageDown sekaligus), dan
  // daftar chapter tetap bisa digulir karena dia scroller sendiri
  // (`overflow-y-auto overscroll-contain`).
  useEffect(() => {
    if (!open) return
    const html = document.documentElement
    const body = document.body
    const prev = {
      htmlOverflow: html.style.overflow,
      htmlOverscroll: html.style.overscrollBehavior,
      bodyOverflow: body.style.overflow,
      bodyPaddingRight: body.style.paddingRight,
    }
    // diukur SEBELUM overflow disembunyikan; tanpa kompensasi ini layout
    // desktop bergeser saat scrollbar hilang.
    const scrollbar = window.innerWidth - html.clientWidth
    html.style.overflow = 'hidden'
    html.style.overscrollBehavior = 'none'
    body.style.overflow = 'hidden'
    if (scrollbar > 0) body.style.paddingRight = `${scrollbar}px`
    return () => {
      html.style.overflow = prev.htmlOverflow
      html.style.overscrollBehavior = prev.htmlOverscroll
      body.style.overflow = prev.bodyOverflow
      body.style.paddingRight = prev.bodyPaddingRight
    }
  }, [open])

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const match = needle
      ? chapters.filter(
          (c) => c.number.toLowerCase().includes(needle) || c.title.toLowerCase().includes(needle),
        )
      : chapters
    return sortByChapterNumber(match, (c) => c.number, order)
  }, [chapters, q, order])

  // "terbaru" = chapter dengan nomor TERBESAR dari daftar PENUH (bukan hasil
  // filter, bukan sekadar elemen terakhir — chapter tanpa nomor di-sort ke
  // akhir, jadi elemen terakhir belum tentu yang terbaru).
  const latest = useMemo(
    () => sortByChapterNumber(chapters, (c) => c.number, 'terbaru')[0] ?? null,
    [chapters],
  )
  // Pakai pembanding yang sama dengan baris daftar: kunci penuh atau nomor
  // ternormalisasi (mode unified bisa punya kunci beda untuk nomor sama).
  const isLatestCurrent = Boolean(
    latest &&
      markedKey &&
      (latest.key === markedKey ||
        (markedNumber !== null && normNum(latest.number) === normNum(markedNumber))),
  )

  /**
   * Label ringkas chapter yang SEDANG dibaca, untuk indikator di header.
   *
   * Header dulu hanya menyebut judul series + jumlah chapter, jadi untuk
   * series 800+ chapter user harus menggulir/menebak untuk tahu posisinya —
   * padahal itu alasan utama sheet ini dibuka. Nomor diambil dari entri daftar
   * yang cocok (akurat termasuk label edisi/sumber); kalau daftar belum termuat
   * atau chapter aktif tidak ada di sana, jatuh ke nomor dari kunci chapter.
   */
  const currentLabel = useMemo(() => {
    if (!markedKey) return null
    const hit = chapters.find(
      (c) =>
        c.key === markedKey ||
        (markedNumber !== null && normNum(c.number) === normNum(markedNumber)),
    )
    if (hit) return chapterEditionLabel(hit)
    return parseUnifiedKey(markedKey)?.number ?? markedKey
    // normNum stabil (fungsi murni modul-scope) → tidak perlu di dependensi.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapters, markedKey, markedNumber])

  if (!mounted) return null

  /**
   * URL tujuan chapter: normal/maraton + kunci unified/legacy dipisah oleh
   * `readerHref`/`marathonHref`. Manual `?source=` lock dipertahankan di semua
   * jalur (termasuk mode antrean), bukan hanya saat `queue=1`.
   */
  const hrefFor = (key: string) => {
    const base = mode === 'marathon' ? marathonHref(key) : readerHref(key)
    if (!currentSource && !queueMode) return base
    const url = new URL(base, window.location.origin)
    if (queueMode) url.searchParams.set('queue', '1')
    if (currentSource) url.searchParams.set('source', currentSource)
    return `${url.pathname}${url.search}${url.hash}`
  }

  return (
    <div
      className={`sheet-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/60 ${open ? '' : 'sheet-backdrop-closing'}`}
      onClick={onClose}
    >
      {/* dvh (bukan vh): 85vh di browser HP termasuk tinggi bilah alamat,
          jadi sheet bisa lebih tinggi dari layar dan footer-nya ketutup. */}
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-chapter-picker
        aria-hidden={!open}
        inert={!open}
        className={`sheet-panel flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border-t border-white/10 isolate bg-night-dark focus:outline-none ${open ? '' : 'sheet-closing'}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 44px hit area, visual 36×4px; hanya handle + header yang touch-none. */}
        <div
          {...drag}
          aria-hidden="true"
          className="pointer-events-auto flex h-11 shrink-0 touch-none select-none items-start justify-center bg-night-dark pt-2"
        >
          <span className="h-1 w-9 rounded-full bg-white/20" />
        </div>
        <div
          {...drag}
          className="sticky top-0 z-20 flex shrink-0 items-start gap-3 bg-night-dark px-4 pb-3 pt-3 pointer-events-auto touch-none select-none"
        >
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="font-display text-[15px] font-bold text-white">
              Pilih Chapter
            </h2>
            <p id={descId} className="truncate text-[11.5px] text-white/55">
              {seriesTitle ? seriesTitle : 'Series ini'}
              {chapters.length > 0 ? ` · ${chapters.length} chapter` : ''}
              {singleSourceLabel ? ` · ${singleSourceLabel}` : ''}
              {(pending.length > 0 || failed.length > 0) ? ' · sebagian sumber' : ''}
            </p>
            {/* Indikator posisi: header selalu terlihat (sticky), daftar tidak.
                Tanpa ini user tidak tahu sedang di chapter berapa sampai
                menggulir — di series 800+ chapter itu kerja yang sia-sia. */}
            {currentLabel && (
              <p
                data-chapter-picker-current
                className="mt-1 inline-flex max-w-full items-center gap-1.5 rounded-full bg-brand-amber/15 px-2 py-0.5 text-[11px] font-semibold text-brand-amber-soft"
              >
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-brand-amber" />
                <span className="truncate">Sekarang: Chapter {currentLabel}</span>
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup pilih chapter"
            className="grid size-11 shrink-0 place-items-center rounded-full text-white/70 active:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
          >
            <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <div className="shrink-0 px-4 pb-2">
          <SourceStatus failed={failed} pending={pending} />
        </div>

        <div className="shrink-0 px-4 pb-3">
          <div className="flex items-center gap-2 rounded-xl border border-white/15 bg-white/5 pl-3 pr-1">
            <svg
              viewBox="0 0 24 24"
              className="size-4 shrink-0 text-white/50"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" strokeLinecap="round" />
            </svg>
            {/* text-base (16px) — di bawah 16px iOS Safari auto-zoom saat
                input difokuskan, dan halaman yang sudah ter-zoom bikin sheet
                ini keluar dari layar 390px. */}
            <input
              ref={searchRef}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Cari nomor atau judul chapter…"
              aria-label="Cari chapter"
              type="text"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="w-full min-w-0 bg-transparent py-3 text-base text-white placeholder:text-white/40 focus:outline-none"
            />
            {q && (
              <button
                type="button"
                onClick={() => setQ('')}
                aria-label="Bersihkan pencarian"
                className="grid size-11 shrink-0 place-items-center rounded-full text-white/60 active:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
              >
                <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
                </svg>
              </button>
            )}
          </div>
          {/* Toggle urutan ringkas di bawah kolom cari: jempol tidak perlu
              menjangkau header untuk membalik urutan series panjang. */}
          <div className="mt-2 flex items-center gap-2" role="group" aria-label="Urutan chapter">
            <button
              type="button"
              aria-pressed={order === 'terbaru'}
              onClick={() => setOrder('terbaru')}
              className={`min-h-11 flex-1 rounded-lg border px-3 text-[12px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 ${
                order === 'terbaru'
                  ? 'border-brand-amber/60 bg-brand-amber/20 text-brand-amber-soft'
                  : 'border-white/15 text-white/60 active:bg-white/10'
              }`}
            >
              Terbaru
            </button>
            <button
              type="button"
              aria-pressed={order === 'lama'}
              onClick={() => setOrder('lama')}
              className={`min-h-11 flex-1 rounded-lg border px-3 text-[12px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 ${
                order === 'lama'
                  ? 'border-brand-amber/60 bg-brand-amber/20 text-brand-amber-soft'
                  : 'border-white/15 text-white/60 active:bg-white/10'
              }`}
            >
              Terlama
            </button>
          </div>
        </div>

        {/* Pembaca layar tidak melihat daftar berubah saat mengetik — jumlah
            hasil (dan status muat/gagal) harus bisa didengar. */}
        <p role="status" aria-live="polite" className="sr-only">
          {loading
            ? 'Memuat daftar chapter'
            : error
              ? `Gagal memuat chapter: ${error}`
              : `${filtered.length} chapter ditemukan`}
        </p>

        {loading ? (
          <p className="px-4 pb-8 pt-2 text-center text-[12.5px] text-white/50">
            Memuat daftar chapter…
          </p>
        ) : error ? (
          <div className="px-4 pb-8 pt-2 text-center">
            <p className="text-[12.5px] text-danger-ink">Gagal memuat chapter: {error}</p>
            <button
              type="button"
              onClick={retry}
              className="mt-3 min-h-11 rounded-xl border border-white/15 px-4 text-[13px] font-bold text-white active:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
            >
              Coba lagi
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <p className="px-4 pb-8 pt-2 text-center text-[12.5px] text-white/50">
            {chapters.length === 0 ? 'Belum ada chapter di series ini.' : 'Tidak ada chapter yang cocok.'}
          </p>
        ) : (
          <ul ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-4">
            {filtered.map((c) => {
              // Pencocokan aktif akurat: ID penuh (kunci) atau, di mode unified,
              // nomor ternormalisasi tanpa leading zero bila kunci berbeda.
              const isCurrent =
                c.key === markedKey ||
                (markedNumber !== null && normNum(c.number) === normNum(markedNumber))
              const read = !isCurrent && isRead(c.number)
              return (
                <li key={c.key} className="reader-chapter-row">
                  <Link
                    ref={isCurrent ? currentRef : undefined}
                    to={hrefFor(c.key)}
                    replace
                    onClick={() => onNavigateToChapter?.(c.key)}
                    aria-current={isCurrent ? 'true' : undefined}
                    aria-label={
                      isCurrent
                        ? undefined
                        : read
                          ? `${c.title} — sudah dibaca`
                          : `${c.title} — belum dibaca`
                    }
                    className={`flex min-h-11 items-center gap-3 rounded-xl px-3 py-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 ${
                      isCurrent
                        ? 'bg-brand-amber/20 ring-1 ring-inset ring-brand-amber/60'
                        : '[@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/5 active:bg-white/10'
                    }`}
                  >
                    <span
                      className={`w-11 shrink-0 truncate text-center text-[12px] font-bold tabular-nums ${
                        isCurrent
                          ? 'text-brand-amber-soft'
                          : read
                            ? 'text-white/40'
                            : 'text-white/95'
                      }`}
                      title={chapterEditionLabel(c)}
                    >
                      {chapterEditionLabel(c)}
                    </span>
                    <span
                      className={`min-w-0 flex-1 truncate text-[12px] ${
                        isCurrent
                          ? 'font-bold text-white'
                          : read
                            ? 'text-white/45'
                            : 'text-white/95'
                      }`}
                    >
                      {c.title === chapterEditionLabel(c) ? '' : c.title}
                    </span>
                    {read && (
                      <span
                        aria-hidden="true"
                        title="Sudah dibaca"
                        className="grid size-5 shrink-0 place-items-center rounded-full bg-white/10 text-white/70"
                      >
                        <svg viewBox="0 0 24 24" className="size-3" fill="none" stroke="currentColor" strokeWidth="3">
                          <path d="m5 12.5 4.5 4.5L19 7.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </span>
                    )}
                    {showSourceBadge && c.source && (
                      <SourceBadge source={c.source} noBlur className="shrink-0 bg-black/25 text-[9px]" />
                    )}
                    {isCurrent && (
                      <span className="shrink-0 rounded-full bg-brand-amber px-2 py-0.5 text-[9.5px] font-bold text-white">
                        Aktif
                      </span>
                    )}
                  </Link>
                </li>
              )
            })}
          </ul>
        )}

        {/* Bar aksi di bawah sheet = zona jempol. "Tutup" selalu ada (walau
            belum ada chapter terbaru / daftar gagal dimuat) supaya menutup
            sheet tidak perlu menjangkau X di pojok atas. */}
        <div className="flex shrink-0 items-center gap-2 border-t border-white/10 px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3">
          {latest &&
            (isLatestCurrent ? (
              <span
                data-chapter-picker-latest-current
                className="flex min-h-11 min-w-0 flex-1 items-center justify-center rounded-xl border border-white/10 bg-white/5 px-3 text-[13px] font-semibold text-white/55"
              >
                <span className="truncate">Sedang di chapter terbaru</span>
              </span>
            ) : (
              <Link
                to={hrefFor(latest.key)}
                replace
                onClick={() => onNavigateToChapter?.(latest.key)}
                className="flex min-h-11 min-w-0 flex-1 items-center justify-center rounded-xl bg-brand-amber px-3 text-[13px] font-bold text-white active:bg-brand-amber/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
              >
                <span className="truncate">Lompat ke chapter terbaru · {latest.number}</span>
              </Link>
            ))}
          <button
            type="button"
            onClick={onClose}
            className={`grid min-h-11 shrink-0 place-items-center rounded-xl border border-white/15 px-4 text-[13px] font-bold text-white/85 active:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 ${
              latest ? '' : 'flex-1'
            }`}
          >
            Tutup
          </button>
        </div>
      </div>
    </div>
  )
}
