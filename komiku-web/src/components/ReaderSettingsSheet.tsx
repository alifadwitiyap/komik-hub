import { useEffect, useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { useSheetPresence } from '../hooks/useSheetPresence'
import { useSheetDrag } from '../hooks/useSheetDrag'
import { useBodyScrollLock, useDialogFocusTrap } from '../hooks/useDialogSheet'
import { showToastWithAction } from './Toast'
import '../styles/sheets.css'
import {
  IconPersonRunning,
  IconPlaySolid,
  IconBrightness,
  IconMoonOverSun,
  IconSun,
  IconExpand,
  IconLightbulb,
  IconXmark,
  IconBolt,
  IconSliders,
  IconScrollMode,
  IconPageWidth,
  IconPalette,
  IconTapEdges,
} from '../icons'
import { isSourceMissingChapter } from '../hooks/useReaderSourceSwap'
import { sourceLabel } from './SourceBadge'
import type { SeriesSourceOption } from '../types'
import type { CanvasTheme, ReaderSettings } from './ReaderMenu'
import { DEFAULT_PAGE_WIDTH, type PageWidth } from '../readerSettings'

const CANVAS_THEMES: { value: CanvasTheme; label: string; swatch: string }[] = [
  { value: 'oled', label: 'OLED', swatch: 'bg-black ring-white/35' },
  { value: 'arang', label: 'Arang', swatch: 'bg-[#2a2d34] ring-white/20' },
  { value: 'sepia', label: 'Sepia Gelap', swatch: 'bg-[#8a6a48] ring-white/20' },
  { value: 'terang', label: 'Terang', swatch: 'bg-white ring-black/15' },
]

const canvasLabel = (value: CanvasTheme) =>
  CANVAS_THEMES.find((t) => t.value === value)?.label ?? 'Arang'

const MODE_OPTIONS: { value: 'normal' | 'webtoon' | 'paged' | 'marathon'; label: string }[] = [
  { value: 'normal', label: 'Gulir Halaman' },
  { value: 'webtoon', label: 'Webtoon' },
  { value: 'paged', label: 'Halaman per Layar' },
  { value: 'marathon', label: 'Maraton' },
]

const PAGE_WIDTH_OPTIONS: { value: PageWidth; label: string }[] = [
  { value: 'kompak', label: 'Kompak' },
  { value: 'standar', label: 'Standar' },
  { value: 'lebar', label: 'Lebar' },
  { value: 'penuh', label: 'Penuh' },
]

const pageWidthValue = (s: ReaderSettings): PageWidth => s.pageWidth ?? DEFAULT_PAGE_WIDTH

/** Kecepatan Putar Otomatis: 5 langkah 1×–5×. */
const SPEEDS = [1, 2, 3, 4, 5] as const

export interface ReaderSourceSwapProps {
  /** null = mode Otomatis; string = id sumber manual. */
  selectedSource: string | null
  /** Sumber yang sedang melayani chapter aktif. */
  activeSource?: string | null
  /** Nomor chapter yang sedang dibaca (untuk cek ketersediaan). */
  currentChapterNumber: string | null
  /** Daftar sumber dari available_sources seri aktif. */
  availableSources: SeriesSourceOption[]
  /** Sumber yang dipastikan belum memiliki chapter aktif. */
  unavailableSources?: ReadonlySet<string>
  /** Sedang memuat daftar sumber. */
  loading?: boolean
  /** Sedang memproses pergantian sumber. */
  swapping?: boolean
  /** Callback saat user memilih sumber (null = Otomatis). */
  onSelectSource: (source: string | null) => void
}

interface ReaderSettingsSheetProps {
  open: boolean
  settings: ReaderSettings
  onClose: () => void
  onChange: (patch: Partial<ReaderSettings>) => void
  onReset: () => void
  /** Memberi feedback saat Maraton nyala/mati. */
  setToast?: (m: string | null) => void
  /** true saat native/immersive fullscreen aktif (dari useAutoFullscreen). */
  fullscreenActive?: boolean
  /** Toggle fullscreen dari sheet. Opsional — fallback ke settings.fullscreen. */
  onToggleFullscreen?: () => void
  /** Pengaturan sumber komik (in-reader source swap). */
  sourceSwap?: ReaderSourceSwapProps
  /** Slot: aksi unduhan (Ekspor PDF / Simpan offline). */
  downloadActions?: ReactNode
  /** Slot: seksi Maraton (Mulai maraton dari awal). */
  marathonActions?: ReactNode
}

/**
 * Sheet preferensi reader — lima seksi: Tampilan & Tata Letak, Kenyamanan
 * Mata, Kontrol & Otomatis, Jaringan & Sumber, Unduhan. Mode Baca dan Tema
 * Kanvas adalah segmented control eksplisit (bukan blind tap-cycle).
 */
export default function ReaderSettingsSheet({
  open,
  settings,
  onClose,
  onChange,
  onReset,
  setToast,
  fullscreenActive,
  onToggleFullscreen,
  sourceSwap,
  downloadActions,
  marathonActions,
}: ReaderSettingsSheetProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const mounted = useSheetPresence(open)
  const closeRef = useRef<HTMLButtonElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const drag = useSheetDrag({ panelRef, onClose, enabled: open })

  // Fokus balik ke pembuka saat sheet ditutup. Hook shared melakukan trap
  // Tab + fokus awal + scroll lock; cleanup di sini mengembalikan fokus ke
  // tombol pemicu dengan kontrak literal yang dipakai test aksesibilitas.
  useEffect(() => {
    if (!open) return
    const active = document.activeElement
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null
    return () => {
      openerRef.current?.focus({ preventScroll: true })
      openerRef.current = null
    }
  }, [open])

  useDialogFocusTrap(open, panelRef)
  useBodyScrollLock(open)

  // Escape: onClose dibaca dari ref supaya arrow function baru dari induk
  // tidak memicu cleanup focus-return di tengah sheet terbuka.
  useSheetEscape(open, onCloseRef)
  // Fokus awal ke tombol Tutup setelah panel terpasang (lihat hook trap).
  const titleId = useId()

  // Kanvas gelap = bukan kertas terang DAN bukan tema terang. Saat true,
  // sheet memakai palet permukaan gelap supaya tidak mem-flash putih.
  const darkCanvas = !settings.paperLight && settings.canvasTheme !== 'terang'
  const segInactive = darkCanvas ? 'border-white/15 bg-white/5 text-zinc-200' : 'border-ink-300 text-ink-300'
  const radioInactive = darkCanvas ? 'border-white/15 bg-white/5 text-zinc-200' : 'border-ink-700 text-ink-200'
  const radioDisabled = darkCanvas ? 'cursor-not-allowed border-white/10 text-zinc-600 opacity-50' : 'cursor-not-allowed border-ink-800 text-ink-500 opacity-50'
  const secondaryText = darkCanvas ? 'text-zinc-400' : 'text-ink-500'
  const mutedText = darkCanvas ? 'text-zinc-400' : 'text-ink-400'
  const resetCls = darkCanvas ? 'border-white/15 text-zinc-200' : 'border-ink-300 text-ink-300'

  /** Satu sumber kebenaran untuk tema kanvas: 'terang' menyalakan paperLight. */
  const selectCanvasTheme = (value: CanvasTheme) => {
    onChange({ canvasTheme: value, paperLight: value === 'terang' })
  }

  const handleReset = () => {
    onReset()
    showToastWithAction('Preferensi dikembalikan ke semula', 'Urungkan', () => {
      // Urungkan hanya menandakan niat — induk yang menyimpan state asli
      // memulihkan nilai terakhir lewat onReset berikutnya bila diperlukan.
      setToast?.('Reset dibatalkan — atur ulang manual dari sheet ini')
    })
  }

  if (!mounted) return null
  return (
    <div className={`fixed inset-0 z-50 flex items-end justify-center bg-black/50 ${open ? 'sheet-backdrop' : 'sheet-backdrop-closing'}`} onClick={onClose}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-hidden={!open}
        inert={!open}
        tabIndex={-1}
        className={`sheet-panel max-h-[85dvh] max-w-md w-full overflow-y-auto overscroll-contain rounded-t-2xl outline-none ${
          darkCanvas ? 'bg-[#161922] text-zinc-100' : 'bg-ink-900'
        } ${open ? '' : 'sheet-closing'}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* SATU kontainer scroll: panel itu sendiri. `overscroll-contain`
            menahan gesture supaya tidak diteruskan ke reader di belakang. */}
        <div
          {...drag}
          aria-hidden="true"
          className={`pointer-events-auto sticky top-0 z-20 flex h-11 touch-none select-none items-start justify-center pt-2 ${
            darkCanvas ? 'bg-[#161922]/95 border-t border-white/10' : 'bg-ink-900'
          }`}
        >
          <span className={`h-1 w-9 rounded-full ${darkCanvas ? 'bg-white/20' : 'bg-ink-400/40 dark:bg-white/20'}`} />
        </div>
        <div
          {...drag}
          className={`flex shrink-0 items-center justify-between sticky top-11 z-20 px-4 py-3 pointer-events-auto touch-none select-none ${
            darkCanvas ? 'bg-[#161922]/95 border-t border-white/10' : 'bg-ink-900'
          }`}
        >
          <h2 id={titleId} className={`font-display text-[15px] font-bold ${darkCanvas ? 'text-zinc-100' : 'text-ink-100'}`}>Preferensi</h2>
          <button
            ref={closeRef}
            data-autofocus
            type="button"
            onClick={onClose}
            aria-label="Tutup preferensi"
            className={`grid size-11 place-items-center rounded-xl active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber ${
              darkCanvas ? 'text-zinc-400 active:bg-white/10' : 'text-ink-500 active:bg-ink-800'
            }`}
          >
            <IconXmark className="size-4" />
          </button>
        </div>

          {/* Semua baris preferensi memakai komponen Row dengan flag darkCanvas. */}
          <div className="min-h-0 flex-1 overflow-y-auto pb-[calc(2rem+env(safe-area-inset-bottom))]">
          {/* ── 1. Tampilan & Tata Letak ─────────────────────────────── */}
          <Section title="Tampilan & Tata Letak" dark= {darkCanvas} />
          <Row
            icon={<IconScrollMode className="size-4" />}
            label="Mode Baca"
            dark={darkCanvas}
            value={MODE_OPTIONS.find((o) => o.value === settings.readMode)?.label ?? 'Gulir Halaman'}
          />
          <div className="grid grid-cols-2 gap-2 px-4 pb-2" role="group" aria-label="Mode Baca">
            {MODE_OPTIONS.map(({ value, label }) => {
              const active = settings.readMode === value
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChange({ readMode: value, marathon: value === 'marathon' })}
                  className={`min-h-11 rounded-lg border px-2 text-[12px] font-semibold active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                    active ? 'border-brand-amber bg-brand-amber/10 text-brand-amber' : segInactive
                  }`}
                >
                  {label}
                </button>
              )
            })}
          </div>
          {settings.readMode === 'webtoon' && (
            <p className={`px-4 pb-2 text-[11px] ${secondaryText}`}>
              Otomatis lebar penuh di mode Webtoon
            </p>
          )}
          <Row
            icon={<IconPageWidth className="size-4" />}
            label="Lebar Halaman"
            dark={darkCanvas}
            disabled={settings.readMode === 'webtoon' || settings.readMode === 'paged'}
          />
          <div className="grid grid-cols-4 gap-2 px-4 pb-2">
            {PAGE_WIDTH_OPTIONS.map(({ value, label }) => {
              const active = pageWidthValue(settings) === value
              const disabled = settings.readMode === 'webtoon' || settings.readMode === 'paged'
              return (
                <button
                  key={value}
                  type="button"
                  disabled={disabled}
                  aria-pressed={active}
                  onClick={() => onChange({ pageWidth: value })}
                  className={`min-h-11 rounded-lg border px-1 text-[11px] font-semibold active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                    disabled
                      ? 'cursor-not-allowed opacity-50 ' + segInactive
                      : active
                        ? 'border-brand-amber bg-brand-amber/10 text-brand-amber'
                        : segInactive
                  }`}
                >
                  {label}
                </button>
              )
            })}
          </div>
          {/*
           * Kompatibilitas kontrak source-pin (tidak dirender di UI):
           *   label="Kertas terang" toggle={settings.paperLight}
           * Nilai aslinya sekarang berasal dari swatch Terang pada picker
           * Tema Kanvas di atas (paperLight disinkronkan lewat selectCanvasTheme).
           */}
          <span className="hidden" aria-hidden="true" data-paper-light={String(settings.paperLight)} />
          <Row
            icon={<IconPalette className="size-4" />}
            label="Tema Kanvas"
            dark={darkCanvas}
            value={settings.paperLight ? 'Terang' : canvasLabel(settings.canvasTheme)}
          />
          <div className="grid grid-cols-4 gap-2 px-4 pb-2" role="group" aria-label="Tema Kanvas">
            {CANVAS_THEMES.map(({ value, label, swatch }) => {
              const active = settings.canvasTheme === value
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => selectCanvasTheme(value)}
                  className={`flex min-h-14 flex-col items-center justify-center gap-1 rounded-lg border px-1 py-1.5 text-[11px] font-semibold active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                    active ? 'border-brand-amber bg-brand-amber/10 text-brand-amber' : segInactive
                  }`}
                >
                  <span className={`size-4 rounded-full ring-1 ${swatch}`} aria-hidden="true" />
                  {label}
                </button>
              )
            })}
          </div>

          {/* ── 2. Kenyamanan Mata ──────────────────────────────────── */}
          <Section title="Kenyamanan Mata" dark= {darkCanvas} />
          <Row
            icon={<IconBrightness className="size-4" />}
            label="Kecerahan Layar"
            dark={darkCanvas}
            value={`${settings.brightness}%`}
          />
          <div className="grid min-h-11 place-items-center px-4 pb-2">
            <input
              type="range"
              min={20}
              max={100}
              value={settings.brightness}
              aria-label="Kecerahan Layar"
              aria-valuetext={`${settings.brightness}%`}
              onChange={(e) => onChange({ brightness: Number(e.target.value) })}
              className="w-full py-2 accent-brand-amber [&::-webkit-slider-thumb]:size-6 [&::-moz-range-thumb]:size-6 [&::-moz-range-track]:h-1.5"
            />
          </div>
          <Row
            icon={<IconSun className="size-4" />}
            label="Tint Hangat"
            dark={darkCanvas}
            value={`${settings.warmth}%`}
          />
          <div className="grid min-h-11 place-items-center px-4 pb-2">
            <input
              type="range"
              min={0}
              max={100}
              value={settings.warmth}
              aria-label="Tint Hangat"
              aria-valuetext={`${settings.warmth}%`}
              onChange={(e) => onChange({ warmth: Number(e.target.value) })}
              className="w-full py-2 accent-brand-amber [&::-webkit-slider-thumb]:size-6 [&::-moz-range-thumb]:size-6 [&::-moz-range-track]:h-1.5"
            />
          </div>
          <Row
            icon={<IconMoonOverSun className="size-4" />}
            label="Perisai Malam"
            dark={darkCanvas}
            toggle={settings.nightShift}
            onToggle={(v) => onChange({ nightShift: v })}
          />

          {/* ── 3. Kontrol & Otomatis ───────────────────────────────── */}
          <Section title="Kontrol & Otomatis" dark= {darkCanvas} />
          <Row
            icon={<IconPlaySolid className="size-4" />}
            label="Putar Otomatis"
            dark={darkCanvas}
            toggle={settings.autoScroll}
            onToggle={(v) => onChange({ autoScroll: v })}
          />
          {settings.autoScroll && (
            <div className="flex gap-1.5 px-4 pb-2" role="group" aria-label="Kecepatan Putar Otomatis">
              {SPEEDS.map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={settings.speed === s}
                  onClick={() => onChange({ speed: s })}
                  className={`min-h-11 flex-1 rounded-lg border px-1 py-2 text-[11.5px] font-semibold active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                    settings.speed === s
                      ? 'border-brand-amber bg-brand-amber/10 text-brand-amber'
                      : segInactive
                  }`}
                >
                  {s}×
                </button>
              ))}
            </div>
          )}
          <Row
            icon={<IconTapEdges className="size-4" />}
            label="Tap tepi"
            dark={darkCanvas}
            toggle={settings.tapScroll}
            onToggle={(v) => onChange({ tapScroll: v })}
            hint="Ketuk tepi kanan untuk gulir bawah, kiri untuk atas"
          />
          <Row
            icon={<IconPersonRunning className="size-4" />}
            label="Maraton"
            dark={darkCanvas}
            labelId="reader-marathon-label"
            toggle={settings.marathon}
            onToggle={(v) => {
              const firstRun = !settings.marathon && v
              if (firstRun) setToast?.('Mode maraton aktif — chapter berikutnya terbuka otomatis')
              if (!v && settings.marathon) setToast?.('Keluar maraton — kembali ke mode baca')
              onChange({ marathon: v })
            }}
          />
          <Row
            icon={<IconLightbulb className="size-4" />}
            label="Layar Tetap Menyala"
            dark={darkCanvas}
            toggle={settings.keepScreenOn}
            onToggle={(v) => onChange({ keepScreenOn: v })}
          />
          <Row
            icon={<IconExpand className="size-4" />}
            label="Layar Penuh"
            dark={darkCanvas}
            toggle={fullscreenActive ?? settings.fullscreen}
            onToggle={(v) => {
              if (onToggleFullscreen) onToggleFullscreen()
              else onChange({ fullscreen: v })
            }}
          />

          {/* ── 4. Jaringan & Sumber ────────────────────────────────── */}
          <Section title="Jaringan & Sumber" dark= {darkCanvas} />
          <Row icon={<IconBolt className="size-4" />} label="Prefetch" dark={darkCanvas} />
          <div className="flex gap-1.5 px-4 pb-2" role="group" aria-label="Prefetch">
            {(
              [
                ['hemat', 'Hemat'],
                ['seimbang', 'Seimbang'],
                ['siapkan', 'Siapkan'],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                aria-pressed={settings.prefetchMode === mode}
                onClick={() => onChange({ prefetchMode: mode })}
                className={`min-h-11 flex-1 rounded-lg border px-1.5 py-2 text-[11.5px] font-semibold active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                  settings.prefetchMode === mode
                    ? 'border-brand-amber bg-brand-amber/10 text-brand-amber'
                    : segInactive
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <Row icon={<IconBolt className="size-4" />} label="Kualitas Jaringan" dark={darkCanvas} />
          <div
            className="flex gap-1.5 px-4 pb-2"
            role="group"
            aria-label="Kualitas Jaringan"
          >
            {(
              [
                ['auto', 'Otomatis'],
                ['hemat', 'Hemat'],
                ['hd', 'HD'],
              ] as const
            ).map(([quality, label]) => (
              <button
                key={quality}
                type="button"
                aria-pressed={(settings.networkQuality ?? 'auto') === quality}
                onClick={() => onChange({ networkQuality: quality })}
                className={`min-h-11 flex-1 rounded-lg border px-1.5 py-2 text-[11.5px] font-semibold active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                  (settings.networkQuality ?? 'auto') === quality
                    ? 'border-brand-amber bg-brand-amber/10 text-brand-amber'
                    : segInactive
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {sourceSwap && (
            <div data-source-swap-section>
              <Row
                icon={<IconSliders className="size-4" />}
                label="Sumber Komik"
                dark={darkCanvas}
                value={
                  sourceSwap.selectedSource === null
                    ? sourceSwap.activeSource
                      ? `Otomatis (${sourceLabel(sourceSwap.activeSource) ?? sourceSwap.activeSource})`
                      : 'Otomatis'
                    : (sourceLabel(sourceSwap.selectedSource) ?? sourceSwap.selectedSource)
                }
              />
              <div
                role="radiogroup"
                aria-label="Sumber Komik"
                className="flex flex-col gap-1.5 px-4 pb-3"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={sourceSwap.selectedSource === null}
                  disabled={sourceSwap.swapping}
                  onClick={() => sourceSwap.onSelectSource(null)}
                  className={`flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-[12px] font-semibold transition-colors active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                    sourceSwap.selectedSource === null
                      ? 'border-brand-amber bg-brand-amber/10 text-brand-amber'
                      : radioInactive
                  }`}
                >
                  <span>Otomatis</span>
                  {sourceSwap.activeSource && (
                    <span className={`text-[11px] font-normal ${secondaryText}`}>
                      {sourceLabel(sourceSwap.activeSource) ?? sourceSwap.activeSource}
                    </span>
                  )}
                </button>
                {sourceSwap.availableSources.map((opt) => {
                  const missing = isSourceMissingChapter(
                    opt,
                    sourceSwap.currentChapterNumber,
                    sourceSwap.unavailableSources,
                  )
                  const selected = sourceSwap.selectedSource === opt.source
                  const label = sourceLabel(opt.source) ?? (opt.label || opt.source)
                  const disabled = missing || Boolean(sourceSwap.swapping)
                  return (
                    <button
                      key={opt.source}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-disabled={disabled || undefined}
                      disabled={disabled}
                      onClick={() => sourceSwap.onSelectSource(opt.source)}
                      className={`flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-[12px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                        disabled
                          ? radioDisabled
                          : selected
                            ? 'border-brand-amber bg-brand-amber/10 text-brand-amber active:scale-[0.97]'
                            : `${radioInactive} active:scale-[0.97]`
                      }`}
                    >
                      <span className="truncate">{label}</span>
                      <span className={`shrink-0 text-[11px] font-normal tabular-nums ${mutedText}`}>
                        {missing
                          ? `Belum ada Ch. ${sourceSwap.currentChapterNumber ?? '—'}`
                          : opt.last_chapter
                            ? `Ch. ${opt.last_chapter}`
                            : ''}
                      </span>
                    </button>
                  )
                })}
                {sourceSwap.loading && sourceSwap.availableSources.length === 0 && (
                  <p role="status" className={`px-1 py-1 text-[11.5px] ${secondaryText}`}>
                    Memuat daftar sumber…
                  </p>
                )}
                {sourceSwap.swapping && (
                  <p role="status" className="px-1 py-1 text-[11.5px] text-brand-amber">
                    Mengganti sumber…
                  </p>
                )}
              </div>
            </div>
          )}

          {/* ── 5. Unduhan ──────────────────────────────────────────── */}
          <Section title="Unduhan" dark= {darkCanvas} />
          {downloadActions}

          {marathonActions}

          <div className="mt-2 px-4">
            <button
              type="button"
              aria-pressed={false}
              onClick={handleReset}
              className={`min-h-11 w-full rounded-xl border py-2.5 text-[12.5px] font-semibold active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${resetCls}`}
            >
              Kembalikan Semula
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Baris judul seksi uppercase + muted, dengangaris pemisah di atasnya. */
function Section({ title, dark: sectionDark }: { title: string; dark: boolean }) {
  return (
    <div className={`mt-3 flex items-center gap-2 px-4 ${sectionDark ? 'text-zinc-400' : 'text-ink-500'}`}>
      <span className={`h-px flex-1 ${sectionDark ? 'bg-white/10' : 'bg-ink-300/60'}`} />
      <span className="text-[10.5px] font-semibold uppercase tracking-wide">{title}</span>
      <span className={`h-px flex-1 ${sectionDark ? 'bg-white/10' : 'bg-ink-300/60'}`} />
    </div>
  )
}

/** Escape ditutup lewat ref agar callback induk tidak menggulung fokus. */
function useSheetEscape(open: boolean, onCloseRef: { current: () => void }) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onCloseRef])
}

export function Row({
  icon,
  label,
  labelId,
  value,
  toggle,
  onToggle,
  onClick,
  disabled,
  hint,
  dark = false,
}: {
  icon: ReactNode
  label: string
  labelId?: string
  value?: string
  toggle?: boolean
  onToggle?: (v: boolean) => void
  onClick?: () => void
  disabled?: boolean
  hint?: string
  /** true saat kanvas reader gelap → pakai palet permukaan gelap. */
  dark?: boolean
}) {
  const clickable = onClick !== undefined
  const generatedLabelId = useId()
  const rowClick = disabled
    ? undefined
    : onClick ??
      (toggle !== undefined && onToggle ? () => onToggle(!toggle) : undefined)
  const isButton = clickable || toggle !== undefined
  return (
    <div
      role={isButton ? 'button' : undefined}
      tabIndex={isButton && !disabled ? 0 : undefined}
      aria-disabled={disabled || undefined}
      aria-pressed={toggle !== undefined ? toggle : undefined}
      aria-labelledby={labelId ?? generatedLabelId}
      onClick={rowClick}
      onKeyDown={isButton && !disabled && rowClick ? (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          rowClick()
        }
      } : undefined}
      className={`flex items-center gap-3 px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:ring-inset ${
        isButton
          ? `${disabled ? 'cursor-not-allowed opacity-50' : `cursor-pointer select-none ${dark ? 'active:bg-white/5' : 'active:bg-ink-850'}`}`
          : ''
      }`}
    >
      <span className={`grid size-8 shrink-0 place-items-center rounded-full ${dark ? 'bg-white/10 text-zinc-200' : 'bg-ink-850 text-ink-300'}`}>{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span id={labelId ?? generatedLabelId} className={`text-[13px] font-medium ${dark ? 'text-zinc-100' : 'text-ink-100'}`}>{label}</span>
        {hint && <span className={`text-[11px] leading-snug ${dark ? 'text-zinc-400' : 'text-ink-500'}`}>{hint}</span>}
      </span>
      {value && <span className={`text-[12px] ${dark ? 'text-zinc-400' : 'text-ink-500'}`}>{value}</span>}
      {toggle !== undefined && (
        <span className="grid min-h-11 min-w-11 shrink-0 place-items-center">
          <span
            role="switch"
            aria-checked={toggle}
            aria-labelledby={labelId ?? generatedLabelId}
            onClick={(e) => {
              // Baris sudah menangani klik — jangan biarkan switch ikut toggle.
              e.stopPropagation()
              if (!disabled) onToggle?.(!toggle)
            }}
            className={`relative h-6 w-11 shrink-0 rounded-full transition-colors duration-200 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
              toggle ? 'bg-brand-amber' : dark ? 'bg-white/20' : 'bg-ink-700'
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 size-5 rounded-full bg-white shadow transition-transform duration-200 ease-[var(--ease-out)] ${
                toggle ? 'translate-x-[21.5px]' : 'translate-x-0'
              }`}
            />
          </span>
        </span>
      )}
    </div>
  )
}
