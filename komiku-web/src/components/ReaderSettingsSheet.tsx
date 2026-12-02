import { useEffect, useId, useRef } from 'react'
import { useSheetPresence } from '../hooks/useSheetPresence'
import { useSheetDrag } from '../hooks/useSheetDrag'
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

const CANVAS_THEMES: { value: CanvasTheme; label: string }[] = [
  { value: 'oled', label: 'OLED' },
  { value: 'arang', label: 'Arang' },
  { value: 'sepia', label: 'Sepia Gelap' },
  { value: 'terang', label: 'Terang' },
]

const canvasLabel = (value: CanvasTheme) =>
  CANVAS_THEMES.find((t) => t.value === value)?.label ?? 'Arang'

const PAGE_WIDTH_OPTIONS: { value: PageWidth; label: string }[] = [
  { value: 'kompak', label: 'Kompak' },
  { value: 'standar', label: 'Standar' },
  { value: 'lebar', label: 'Lebar' },
  { value: 'penuh', label: 'Penuh' },
]

const pageWidthValue = (s: ReaderSettings): PageWidth => s.pageWidth ?? DEFAULT_PAGE_WIDTH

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
  /** Pengaturan sumber komik (in-reader source swap). */
  sourceSwap?: ReaderSourceSwapProps
  /** Slot: aksi unduhan (Ekspor PDF / Simpan offline). */
  downloadActions?: React.ReactNode
  /** Slot: seksi Maraton (Mulai maraton dari awal). */
  marathonActions?: React.ReactNode
}

/**
 * Sheet preferensi reader — replika sheet_reader_settings APK:
 * baris dengan switch: Mode Baca (nilai), Maraton, Putar Otomatis
 * (+Kecepatan Pertama/Kedua), Kecerahan Layar (+slider), Perisai Malam,
 * Layar Tetap Menyala, Layar Penuh, lalu Kembalikan Semula.
 */
export default function ReaderSettingsSheet({
  open,
  settings,
  onClose,
  onChange,
  onReset,
  setToast,
  sourceSwap,
  downloadActions,
  marathonActions,
}: ReaderSettingsSheetProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const mounted = useSheetPresence(open)
  const closeRef = useRef<HTMLButtonElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const titleId = useId()
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const drag = useSheetDrag({ panelRef, onClose, enabled: open })

  // ISSUE-003: kanvas gelap = bukan kertas terang DAN bukan tema terang. Saat
  // true, sheet memakai palet permukaan gelap (serupa ReaderMenu bg-night-dark)
  // supaya membuka "Preferensi" di reader gelap tidak mem-flash putih saat tema
  // aplikasi sedang terang.
  const darkCanvas = !settings.paperLight && settings.canvasTheme !== 'terang'
  const segInactive = darkCanvas ? 'border-white/15 bg-white/5 text-zinc-200' : 'border-ink-300 text-ink-300'
  const radioInactive = darkCanvas ? 'border-white/15 bg-white/5 text-zinc-200' : 'border-ink-700 text-ink-200'
  const radioDisabled = darkCanvas ? 'cursor-not-allowed border-white/10 text-zinc-600 opacity-50' : 'cursor-not-allowed border-ink-800 text-ink-500 opacity-50'
  const secondaryText = darkCanvas ? 'text-zinc-400' : 'text-ink-500'
  const mutedText = darkCanvas ? 'text-zinc-400' : 'text-ink-400'
  const resetCls = darkCanvas ? 'border-white/15 text-zinc-200' : 'border-ink-300 text-ink-300'

  // Escape + focus return ke tombol pembuka. onClose dibaca dari ref supaya
  // arrow function baru dari induk tidak memicu cleanup (focus return) di
  // tengah sheet terbuka.
  useEffect(() => {
    if (!open) return
    const active = document.activeElement
    const opener = active instanceof HTMLElement && active !== document.body ? active : null
    openerRef.current = opener
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      openerRef.current?.focus({ preventScroll: true })
      openerRef.current = null
    }
  }, [open])

  /**
   * FOKUS AWAL — harus SETELAH `mounted === true`.
   *
   * Panel baru ada di DOM pada render tempat `useSheetPresence` menyalakan
   * `mounted`; efek di atas jalan lebih dulu saat `open` berubah, ketika
   * `closeRef.current` masih null. Dulu itu berarti `focus()` tidak mengenai
   * apa pun: `document.activeElement` tetap di <body>, sehingga `trapFocus`
   * (onKeyDown di panel) tidak pernah aktif dan Tab langsung kabur ke halaman
   * di belakang sheet. rAF memberi satu frame supaya panel terpasang dulu —
   * pola yang sama dengan `ReaderMenu.tsx`.
   */
  useEffect(() => {
    if (!open || !mounted) return
    const raf = requestAnimationFrame(() => {
      const target =
        closeRef.current ??
        panelRef.current?.querySelector<HTMLElement>('button') ??
        panelRef.current
      target?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(raf)
  }, [open, mounted])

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
        onKeyDown={trapFocus}
      >
        {/* SATU kontainer scroll: panel itu sendiri (dulu ada inner wrapper
            `min-h-0 flex-1 overflow-y-auto max-h-[82dvh] overscroll-contain`
            yang bersaing dengan header sticky → double-scroll di landscape
            390px). `overscroll-contain` menahan gesture supaya tidak diteruskan
            ke halaman reader di belakang sheet. */}
        {/* 36×4px handle — 44px hit area; touch-none hanya di sini, body sheet
            tetap bisa digulir. pointer-events-auto menang atas gate enter
            supaya drag bisa menginterupsi animasi masuk. */}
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

        <div className="pb-[calc(2rem+env(safe-area-inset-bottom))]">
        <Row
          icon={<IconScrollMode className="size-4" />}
          label="Mode Baca"
          dark={darkCanvas}
          value={settings.readMode === 'scroll' ? 'Gulir Halaman' : 'Webtoon'}
          onClick={() => onChange({ readMode: settings.readMode === 'scroll' ? 'webtoon' : 'scroll' })}
        />
        <Row
          icon={<IconPageWidth className="size-4" />}
          label="Lebar Halaman"
          dark={darkCanvas}
        />
        <div className="grid grid-cols-4 gap-2 px-4 pb-2">
          {PAGE_WIDTH_OPTIONS.map(({ value, label }) => {
            const active = pageWidthValue(settings) === value
            return (
              <button
                key={value}
                type="button"
                onClick={() => onChange({ pageWidth: value })}
                aria-pressed={active}
                className={`min-h-11 rounded-lg border px-1 text-[11px] font-semibold active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                  active
                    ? 'border-brand-amber bg-brand-amber/10 text-brand-amber'
                    : segInactive
                }`}
              >
                {label}
              </button>
            )
          })}
        </div>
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
          icon={<IconPlaySolid className="size-4" />}
          label="Putar Otomatis"
          dark={darkCanvas}
          toggle={settings.autoScroll}
          onToggle={(v) => onChange({ autoScroll: v })}
        />
        {settings.autoScroll && (
          <div className="flex gap-2 px-4 pb-2">
            {([1, 2] as const).map((s) => (
              <button
                key={s}
                onClick={() => onChange({ speed: s })}
                className={`min-h-11 flex-1 rounded-lg border px-2 py-2.5 text-[11.5px] font-semibold active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                  settings.speed === s
                    ? 'border-brand-amber bg-brand-amber/10 text-brand-amber'
                    : segInactive
                }`}
              >
                Kecepatan {s === 1 ? 'Pertama' : 'Kedua'}
              </button>
            ))}
          </div>
        )}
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
          icon={<IconMoonOverSun className="size-4" />}
          label="Perisai Malam"
          dark={darkCanvas}
          toggle={settings.nightShift}
          onToggle={(v) => onChange({ nightShift: v })}
        />
        <Row
          icon={<IconSun className="size-4" />}
          label="Kertas terang"
          dark={darkCanvas}
          toggle={settings.paperLight}
          onToggle={(v) =>
            onChange(
              v
                ? { paperLight: true, canvasTheme: 'terang' }
                : {
                    paperLight: false,
                    // Jangan biarkan kanvas tetap 'terang' saat kertas terang mati
                    // — balik ke default gelap (arang) supaya tidak kontradiktif.
                    canvasTheme: settings.canvasTheme === 'terang' ? 'arang' : settings.canvasTheme,
                  },
            )
          }
        />
        <Row
          icon={<IconPalette className="size-4" />}
          label="Tema Kanvas"
          dark={darkCanvas}
          value={settings.paperLight ? 'Terang' : canvasLabel(settings.canvasTheme)}
          onClick={() => {
            const i = CANVAS_THEMES.findIndex((t) => t.value === settings.canvasTheme)
            const next = CANVAS_THEMES[(i + 1) % CANVAS_THEMES.length]
            // Sinkronkan kertas terang: kanvas gelap selalu mematikan paperLight,
            // dan 'terang' menyalakannya — UI tak pernah menampilkan dua toggle
            // kontradiktif.
            onChange(
              next.value === 'terang'
                ? { canvasTheme: next.value, paperLight: true }
                : { canvasTheme: next.value, paperLight: false },
            )
          }}
        />
        <Row
          icon={<IconTapEdges className="size-4" />}
          label="Tap tepi"
          dark={darkCanvas}
          toggle={settings.tapScroll}
          onToggle={(v) => onChange({ tapScroll: v })}
        />
        <Row
          icon={<IconBrightness className="size-4" />}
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
          toggle={settings.fullscreen}
          onToggle={(v) => onChange({ fullscreen: v })}
        />
        <Row icon={<IconBolt className="size-4" />} label="Prefetch" dark={darkCanvas} />
        <div className="flex gap-2 px-4 pb-2">
          {(
            [
              ['hemat', 'Hemat'],
              ['seimbang', 'Seimbang'],
              ['siapkan', 'Siapkan lebih banyak'],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              onClick={() => onChange({ prefetchMode: mode })}
              className={`min-h-11 flex-1 rounded-lg border px-2 py-2.5 text-[11.5px] font-semibold active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
                settings.prefetchMode === mode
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

        {downloadActions}

        {marathonActions}

        <div className="mt-2 px-4">
          <button
            onClick={onReset}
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

function trapFocus(e: React.KeyboardEvent<HTMLElement>) {
  if (e.key !== 'Tab') return
  const root = e.currentTarget
  const focusables = Array.from(
    root.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => !el.hasAttribute('disabled') && el.offsetParent !== null)
  if (focusables.length === 0) {
    e.preventDefault()
    return
  }
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  if (e.shiftKey && (document.activeElement === first || document.activeElement === root)) {
    e.preventDefault()
    last.focus()
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault()
    first.focus()
  }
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
  dark = false,
}: {
  icon: React.ReactNode
  label: string
  labelId?: string
  value?: string
  toggle?: boolean
  onToggle?: (v: boolean) => void
  onClick?: () => void
  disabled?: boolean
  /** true saat kanvas reader gelap → pakai palet permukaan gelap. */
  dark?: boolean
}) {
  const clickable = onClick !== undefined
  const generatedLabelId = useId()
  return (
    <div
      role={clickable ? 'button' : undefined}
      tabIndex={clickable && !disabled ? 0 : undefined}
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick}
      onKeyDown={clickable && !disabled ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick() } } : undefined}
      className={`flex items-center gap-3 px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:ring-inset ${clickable ? `${disabled ? 'cursor-not-allowed opacity-50' : `cursor-pointer select-none ${dark ? 'active:bg-white/5' : 'active:bg-ink-850'}`}` : ''}`}
    >
      <span className={`grid size-8 place-items-center rounded-full ${dark ? 'bg-white/10 text-zinc-200' : 'bg-ink-850 text-ink-300'}`}>{icon}</span>
      <span id={labelId ?? generatedLabelId} className={`min-w-0 flex-1 text-[13px] font-medium ${dark ? 'text-zinc-100' : 'text-ink-100'}`}>{label}</span>
      {value && <span className={`text-[12px] ${dark ? 'text-zinc-400' : 'text-ink-500'}`}>{value}</span>}
      {toggle !== undefined && (
        <span className="grid min-h-11 min-w-11 shrink-0 place-items-center">
          <button
          role="switch"
          aria-checked={toggle}
          aria-labelledby={labelId ?? generatedLabelId}
          onClick={() => onToggle?.(!toggle)}
          className={`relative h-6 w-11 shrink-0 rounded-full transition-colors duration-200 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
            toggle ? 'bg-brand-amber' : dark ? 'bg-white/20' : 'bg-ink-700'
          }`}
        >
          <span
            className={`absolute top-0.5 left-0.5 size-5 rounded-full bg-white shadow transition-transform duration-200 ease-[var(--ease-out)] ${
              toggle ? 'translate-x-[21.5px]' : 'translate-x-0'
            }`}
          />
          </button>
        </span>
      )}
    </div>
  )
}
