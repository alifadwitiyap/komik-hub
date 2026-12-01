/**
 * SourcePickerSheet — pemilih sumber progresif untuk halaman detail.
 *
 * Trigger menyatu di hero (bukan tombol modal). Panel: bottom sheet di HP
 * (drag grip → dismiss via useSheetDrag) dan popover origin-aware di desktop.
 * Daftar tidak pernah blocking: opsi yang sudah tampil bisa dipilih walaupun
 * sumber lain masih dicek di background.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSheetDrag } from '../../hooks/useSheetDrag'
import { useSheetPresence } from '../../hooks/useSheetPresence'
import { sourceLabel } from '../SourceBadge'
import '../../styles/sourcePicker.css'

export interface SeriesSourceOption {
  source: string
  label: string
  handle: string
  chapters_count: number
  last_chapter: string | null
  updated_at: number | null
}

export interface SourcePickerSheetProps {
  /** null = mode Otomatis (terbaru lintas sumber); string = override sumber manual */
  selectedSource: string | null
  /** Sumber representatif saat mode Otomatis (mis. "komiku") */
  representativeSource?: string | null
  /** Daftar sumber yang sudah selesai dimuat (bertambah secara progresif) */
  availableSources: SeriesSourceOption[]
  /** Sumber yang masih dicek di background (Fase-1 -> Fase-2) */
  pendingSources?: string[]
  /** Sumber yang gagal */
  failedSources?: string[]
  /** Callback saat user memilih null (Otomatis) atau id sumber */
  onSelect: (source: string | null) => void
}

const EXIT_SHEET_MS = 180
const EXIT_POPOVER_MS = 120
const FOCUS_MS = 0 // arrow navigation harus instan, tanpa animasi

function displaySource(opt: SeriesSourceOption): string {
  return opt.label || sourceLabel(opt.source) || opt.source
}

/** AngkaChapter dipakai untuk membandingkan "paling update" lintas sumber. */
function chapterNumber(value: string | null): number {
  if (!value) return -1
  const m = /(\d+(?:[.,]\d+)*)/.exec(value)
  if (!m) return -1
  const normalized = m[1].replace(',', '.')
  const n = Number.parseFloat(normalized)
  return Number.isFinite(n) ? n : -1
}

function compareChapter(a: string, b: string): number {
  const na = chapterNumber(a)
  const nb = chapterNumber(b)
  if (na !== nb) return na - nb
  return a.localeCompare(b, 'id', { numeric: true })
}

/** true hanya untuk opsi sumber pertama saat daftar diurutkan paling-update. */
function isLatestSource(opt: SeriesSourceOption, latest: string | null): boolean {
  return opt.last_chapter != null && latest != null && opt.last_chapter === latest
}

/**
 * Popover HANYA di desktop lebar (>= 1024px).
 *
 * Tablet portrait 768×1024 dulu ikut memakai popover `sm:` (640px): popover
 * 320px yang menempel ke trigger di kolom sempit itu justru lebih sulit
 * dipakai jari daripada bottom sheet. Jadi breakpoint dinaikkan ke 1024px —
 * tablet tetap dapat bottom sheet ramah sentuh, dan SEMUA varian class
 * (`sm:` → `lg:`) serta drag-grip mengikuti konstanta yang sama di bawah.
 */
const DESKTOP_QUERY = '(min-width: 1024px)'

function useDesktop(): boolean {
  const [desktop, setDesktop] = useState(
    () => typeof window !== 'undefined' && window.matchMedia?.(DESKTOP_QUERY).matches === true,
  )
  useEffect(() => {
    const mq = window.matchMedia?.(DESKTOP_QUERY)
    if (!mq) return
    setDesktop(mq.matches)
    const onChange = (e: MediaQueryListEvent) => setDesktop(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return desktop
}

/**
 * Panel bisa di-unmount oleh parent (navigasi/modifikasi data) tanpa menunggu
 * useEffect cleanup. Persistence ringan ini menjamin fokus kembali ke trigger.
 */
function useTriggerFocusRestore(open: boolean) {
  const saved = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!open || typeof document === 'undefined') return
    const active = document.activeElement
    const trigger =
      active instanceof HTMLElement &&
      active.getAttribute('aria-haspopup') === 'listbox' &&
      active !== document.body
        ? active
        : null
    if (trigger) saved.current = trigger
    return () => {
      const el = saved.current
      saved.current = null
      try {
        el?.focus({ preventScroll: true })
      } catch {
        el?.focus()
      }
    }
  }, [open])
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      fill="currentColor"
      className={`sp-chevron pointer-events-none size-3.5 shrink-0 text-ink-500 ${open ? 'sp-chevron-open' : ''}`}
    >
      <path
        fillRule="evenodd"
        d="M5.23 7.21a.75.75 0 011.06.02L10 11.17l3.71-3.94a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
        clipRule="evenodd"
      />
    </svg>
  )
}

function Check() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="currentColor" className="size-3.5 shrink-0 text-brand">
      <path
        fillRule="evenodd"
        d="M16.7 5.3a1 1 0 010 1.4l-7.5 7.5a1 1 0 01-1.4 0l-4-4a1 1 0 111.4-1.4l3.3 3.29 6.8-6.79a1 1 0 011.4 0z"
        clipRule="evenodd"
      />
    </svg>
  )
}

export function SourcePickerSheet({
  selectedSource,
  representativeSource = null,
  availableSources,
  pendingSources = [],
  failedSources = [],
  onSelect,
}: SourcePickerSheetProps) {
  const [open, setOpen] = useState(false)
  const mounted = useSheetPresence(open, open ? EXIT_SHEET_MS : EXIT_POPOVER_MS)
  const desktop = useDesktop()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const optionRefs = useRef(new Map<string, HTMLDivElement>())
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  useTriggerFocusRestore(open)

  const exitMs = desktop ? EXIT_POPOVER_MS : EXIT_SHEET_MS
  const drag = useSheetDrag({ panelRef, onClose: () => setOpen(false), enabled: open && !desktop })

  const close = useCallback(() => setOpen(false), [])
  const focusOption = useCallback((id: string | null) => {
    const key = id ?? '__auto__'
    const el = optionRefs.current.get(key)
    if (!el) return
    try {
      el.focus({ preventScroll: true })
    } catch {
      el.focus()
    }
  }, [])

  const pending = useMemo(() => [...new Set(pendingSources)].filter(Boolean), [pendingSources])
  const failed = useMemo(() => [...new Set(failedSources)].filter(Boolean), [failedSources])
  const selectedExists = selectedSource != null && availableSources.some((s) => s.source === selectedSource)
  const sources = useMemo(() => {
    // Urutan dari Worker-3 (sudah Fase-1 → Fase-2) dipertahankan apa adanya.
    // Chapter terbesar dipakai hanya untuk badge "Terbaru", bukan untuk sort.
    return availableSources
  }, [availableSources])
  const latest = useMemo(() => {
    const withChapter = sources.filter((s) => s.last_chapter != null)
    if (withChapter.length === 0) return null
    return withChapter.reduce((best, s) =>
      compareChapter(s.last_chapter as string, best.last_chapter as string) > 0 ? s : best,
    ).last_chapter
  }, [sources])

  // Map id → index dihitung sekali per render supaya ArrowDown/Up tidak
  // bergantung pada urutan DOM (dan tidak perlu querySelector tiap tombol).
  const order = useMemo(() => {
    const ids: (string | null)[] = [null, ...sources.map((s) => s.source)]
    return { ids, index: new Map(ids.map((id, i) => [id ?? '__auto__', i])) }
  }, [sources])
  const activeIndex = useMemo(() => {
    if (selectedSource == null) return 0
    return order.index.get(selectedSource) ?? -1
  }, [selectedSource, order])

  const choose = useCallback((id: string | null) => {
    onSelectRef.current(id)
    setOpen(false)
  }, [])

  useEffect(() => {
    if (!open || !mounted) return
    const onDocPointer = (e: PointerEvent | MouseEvent | TouchEvent) => {
      const root = rootRef.current
      if (root && e.target instanceof Node && !root.contains(e.target)) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
        return
      }
      let next: number | null = null
      if (e.key === 'ArrowDown') next = activeIndex < 0 ? 0 : (activeIndex + 1) % order.ids.length
      if (e.key === 'ArrowUp')
        next = activeIndex < 0 ? order.ids.length - 1 : (activeIndex - 1 + order.ids.length) % order.ids.length
      if (next != null) {
        e.preventDefault()
        focusOption(order.ids[next])
        return
      }
      if (e.key === 'Enter') {
        const active = document.activeElement
        const id = active instanceof HTMLElement ? active.dataset.sourceValue : undefined
        if (id === '__auto__') {
          e.preventDefault()
          choose(null)
        } else if (id) {
          e.preventDefault()
          choose(id)
        }
      }
    }
    document.addEventListener('pointerdown', onDocPointer, true)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDocPointer, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, mounted, activeIndex, order, close, choose, focusOption])

  const autoLabel = sourceLabel(representativeSource) ?? 'Komiku'
  const triggerLabel =
    selectedSource === null
      ? `Terbaru · ${autoLabel}`
      : `Sumber · ${sourceLabel(selectedSource) ?? selectedSource}`
  const triggerCount = availableSources.length > 1 ? ` · ${availableSources.length} sumber` : ''
  const listId = useId()

  const option = (
    id: string | null,
    label: string,
    detail: string,
    selected: boolean,
    badge?: string,
    extra?: string,
  ) => {
    const key = id ?? '__auto__'
    const cls = [
      'sp-option',
      'min-h-11',
      'touch-manipulation',
      'select-none',
      'active:scale-[0.98]',
      'focus-visible:outline-none',
      'focus-visible:ring-2',
      'focus-visible:ring-brand-amber',
      'focus-visible:ring-inset',
      '[@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-800',
      extra ?? '',
    ]
      .filter(Boolean)
      .join(' ')
    return (
      <div
        key={key}
        ref={(el) => {
          if (el) optionRefs.current.set(key, el)
          else optionRefs.current.delete(key)
        }}
        role="option"
        aria-selected={selected}
        data-source-value={key}
        data-source-selected={selected ? 'true' : 'false'}
        tabIndex={selected ? 0 : -1}
        className={cls}
        onClick={() => choose(id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            choose(id)
          }
        }}
      >
        <span className="sp-option-label min-w-0 truncate">
          {label}
          {badge && (
            <span className="sp-badge shrink-0 rounded bg-brand-amber/10 px-1.5 py-0.5 text-[10px] font-semibold text-brand">
              {badge}
            </span>
          )}
        </span>
        <span className="sp-option-meta ml-3 flex shrink-0 items-center gap-1.5 text-[11.5px] tabular-nums text-ink-500">
          {detail}
          {selected && <Check />}
        </span>
      </div>
    )
  }

  return (
    <div ref={rootRef} data-source-picker className="relative inline-block">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open && mounted ? listId : undefined}
        onClick={() => (open ? close() : setOpen(true))}
        className={`sp-trigger inline-flex min-h-11 touch-manipulation select-none items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[12px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 active:scale-[0.97] active:duration-100 [@media(hover:hover)_and_(pointer:fine)]:hover:border-ink-700 ${
          selectedSource === null
            ? 'border-ink-800 bg-ink-900 text-ink-200'
            : 'border-brand-amber/50 bg-brand-amber/10 text-ink-100'
        }`}
      >
        <span className="min-w-0 truncate">
          {triggerLabel}
          {triggerCount}
        </span>
        {pending.length > 0 && (
          <span className="sp-pulse-dot relative inline-block size-1.5 shrink-0 rounded-full bg-brand-amber" aria-hidden="true" />
        )}
        <Chevron open={open} />
      </button>

      {mounted && (
        <>
          <div
            aria-hidden="true"
            data-source-picker-backdrop
            onClick={close}
            className={`sp-backdrop fixed inset-0 z-40 bg-black/60 ${open ? 'sp-backdrop-in' : 'sp-backdrop-out'}`}
          />
          <div
            ref={panelRef}
            id={listId}
            role="listbox"
            aria-label="Pilih sumber"
            aria-hidden={!open}
            inert={!open}
            data-source-picker-panel
            data-open={open ? 'true' : 'false'}
            className={`sp-panel fixed inset-x-0 bottom-0 z-50 flex max-h-[75dvh] flex-col overflow-hidden rounded-t-2xl border-t border-ink-800 bg-ink-900 shadow-2xl lg:absolute lg:inset-x-auto lg:bottom-auto lg:left-0 lg:top-full lg:mt-1.5 lg:w-[320px] lg:max-h-[min(60dvh,24rem)] lg:rounded-xl lg:border ${
              open
                ? desktop ? 'sp-popover-enter' : 'sp-sheet-enter'
                : exitMs === EXIT_POPOVER_MS ? 'sp-popover-exit' : 'sp-sheet-exit'
            }`}
          >
            {!desktop && (
              <div
                {...drag}
                aria-hidden="true"
                data-no-sheet-drag
                className="flex h-6 shrink-0 touch-none select-none items-start justify-center pt-2"
              >
                <span className="h-1 w-9 rounded-full bg-ink-600" />
              </div>
            )}
            <div
              role="presentation"
              className="sp-options min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[max(1rem,env(safe-area-inset-bottom))] lg:pb-2"
            >
              {option(
                null,
                'Otomatis (Paling Update)',
                latest ? `Ch. ${latest}` : '—',
                selectedSource === null,
              )}
              <div role="presentation" className="mx-2 my-1 h-px bg-ink-800" />
              {sources.map((opt) => {
                const prop = `${opt.source}:${opt.handle}:${opt.last_chapter ?? ''}:${opt.chapters_count}:${opt.updated_at ?? ''}`
                const selected = selectedSource === opt.source
                return (
                  <div
                    key={opt.source}
                    className={selected ? '' : 'sp-row-enter'}
                    data-source-prop={prop}
                  >
                    {option(
                      opt.source,
                      displaySource(opt),
                      `Ch. ${opt.last_chapter ?? '—'} · ${opt.chapters_count} ch`,
                      selected,
                      isLatestSource(opt, latest) ? 'Terbaru' : undefined,
                    )}
                  </div>
                )
              })}
            </div>
            {(pending.length > 0 || failed.length > 0) && (
              <div
                role="status"
                className="sp-footer shrink-0 border-t border-ink-800 px-3 py-2 text-[11px] text-ink-500"
              >
                {pending.length > 0 ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="sp-pulse-dot relative inline-block size-1.5 shrink-0 rounded-full bg-brand-amber" aria-hidden="true" />
                    Memeriksa {pending.length} sumber lainnya…
                  </span>
                ) : (
                  <span>{failed.length} sumber gagal dicek</span>
                )}
              </div>
            )}
          </div>
        </>
      )}
      {/* Kontrak FOCUS_MS = 0 dipakai focusOption; komentar ini mengunci niat
          bahwa navigasi arrow tidak memakai animation/transisi. */}
      <span hidden data-focus-ms={FOCUS_MS} />
      {selectedExists && <span hidden data-selected-source={selectedSource} />}
    </div>
  )
}

export default SourcePickerSheet
