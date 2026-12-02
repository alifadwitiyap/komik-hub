import { useEffect, useId, useRef } from 'react'
import { useSheetPresence } from '../hooks/useSheetPresence'
import { useSheetDrag } from '../hooks/useSheetDrag'
import '../styles/sheets.css'
import {
  IconBars,
  IconPersonRunning,
  IconPlaySolid,
  IconMoonOverSun,
  IconSliders,
  IconExpand,
  IconShare,
  IconHouse,
} from '../icons'

export type CanvasTheme = 'oled' | 'arang' | 'sepia' | 'terang'

export interface ReaderSettings {
  readMode: 'scroll' | 'webtoon'
  marathon: boolean
  autoScroll: boolean
  speed: 1 | 2
  brightness: number // 0..100
  nightShift: boolean
  keepScreenOn: boolean
  fullscreen: boolean
  /** Berapa banyak gambar yang dihangatkan lebih awal (hemat kuota ↔ siap). */
  prefetchMode: 'hemat' | 'seimbang' | 'siapkan'
  /** Arah baca: 'ltr' (kiri→kanan, default) atau 'rtl' (kanan→kiri). */
  direction: 'ltr' | 'rtl'
  /** Zoom halaman: 1 = lebar penuh, >1 = diperbesar (1..3). */
  zoom: number
  /** Opt-in kertas terang. Default kanvas reader tetap #090B0E. */
  paperLight: boolean
  /** Tema kanvas reader, terpisah dari tema aplikasi. Default Arang #090B0E. */
  canvasTheme: CanvasTheme
  /** Tap kiri/kanan untuk geser halaman (default OFF). */
  tapScroll: boolean
  /** 0..100 — overlay hangat di atas kanvas (bukan filter per gambar). */
  warmth: number
}

export const DEFAULT_SETTINGS: ReaderSettings = {
  readMode: 'scroll',
  marathon: false,
  autoScroll: false,
  speed: 1,
  brightness: 100,
  nightShift: false,
  keepScreenOn: false,
  fullscreen: false,
  prefetchMode: 'seimbang',
  direction: 'ltr',
  zoom: 1,
  paperLight: false,
  canvasTheme: 'arang',
  tapScroll: false,
  warmth: 0,
}

interface ReaderMenuProps {
  open: boolean
  settings: ReaderSettings
  /** true saat native/immersive fullscreen aktif (dari useAutoFullscreen). */
  fullscreenActive?: boolean
  onClose: () => void
  onChange: (patch: Partial<ReaderSettings>) => void
  onOpenSettings: () => void
  /** Memanggil useAutoFullscreen().requestEnter()/reset() dari halaman. */
  onToggleFullscreen: () => void
  onShare?: () => void
  onHome?: () => void
}

/**
 * Menu reader — enam aksi dalam satu bilah bawah: Mode Baca, Maraton,
 * Putar Otomatis, Perisai Malam, Layar penuh, Preferensi (+ Bagikan / Ke Beranda).
 */
export default function ReaderMenu({
  open,
  settings,
  fullscreenActive = false,
  onClose,
  onChange,
  onOpenSettings,
  onToggleFullscreen,
  onShare,
  onHome,
}: ReaderMenuProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const prevRef = useRef<HTMLElement | null>(null)
  const mounted = useSheetPresence(open)
  const titleId = useId()
  const drag = useSheetDrag({ panelRef, onClose, enabled: open })

  useEffect(() => {
    if (!open) return
    prevRef.current = document.activeElement as HTMLElement | null
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      if (e.key !== 'Tab' || !panelRef.current) return
      const focusables = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => !el.hasAttribute('disabled'))
      if (focusables.length === 0) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    const raf = requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
    })
    return () => {
      document.removeEventListener('keydown', onKey)
      cancelAnimationFrame(raf)
      // Tombol kembali dari menu mengembalikan fokus ke kontrol pemicu.
      prevRef.current?.focus?.({ preventScroll: true })
    }
  }, [open, onClose])

  if (!mounted) return null
  const items = [
    {
      key: 'read_mode',
      label: 'Mode Baca',
      icon: <IconBars className="size-5" />,
      active: false,
      onClick: onOpenSettings,
    },
    {
      key: 'marathon',
      label: 'Maraton',
      icon: <IconPersonRunning className="size-5" />,
      active: settings.marathon,
      ariaPressed: settings.marathon,
      onClick: () => onChange({ marathon: !settings.marathon }),
    },
    {
      key: 'auto',
      label: 'Putar Otomatis',
      icon: <IconPlaySolid className="size-5" />,
      active: settings.autoScroll,
      ariaPressed: settings.autoScroll,
      onClick: () => onChange({ autoScroll: !settings.autoScroll }),
    },
    {
      key: 'night',
      label: 'Perisai Malam',
      icon: <IconMoonOverSun className="size-5" />,
      active: settings.nightShift,
      ariaPressed: settings.nightShift,
      onClick: () => onChange({ nightShift: !settings.nightShift }),
    },
    {
      key: 'fullscreen',
      label: 'Layar penuh',
      icon: <IconExpand className="size-5" />,
      active: fullscreenActive,
      ariaPressed: fullscreenActive,
      onClick: () => {
        onToggleFullscreen()
        onClose()
      },
    },
    {
      key: 'settings',
      label: 'Preferensi',
      icon: <IconSliders className="size-5" />,
      active: false,
      onClick: onOpenSettings,
    },
    ...(onShare
      ? [
          {
            key: 'share',
            label: 'Bagikan',
            icon: <IconShare className="size-5" />,
            active: false,
            onClick: () => {
              onClose()
              onShare()
            },
          },
        ]
      : []),
    ...(onHome
      ? [
          {
            key: 'home',
            label: 'Ke Beranda',
            icon: <IconHouse className="size-5" />,
            active: false,
            onClick: () => {
              onClose()
              onHome()
            },
          },
        ]
      : []),
  ]
  /**
   * Bagi item ke baris 3 kolom. Baris TERAKHIR yang tidak penuh (2 item saat
   * Bagikan + Ke Beranda tersedia) dibungkus `col-span-3` + flex supaya
   * lebarnya dibagi rata; grid 3 kolom murni akan menyisakan satu slot kosong
   * di kanan sehingga bilah terlihat pincang. Sisa 1 item ditaruh di tengah.
   */
  type MenuItem = (typeof items)[number]
  const menuRows: MenuItem[][] = []
  for (let i = 0; i < items.length; i += 3) menuRows.push(items.slice(i, i + 3))
  const renderItem = (it: MenuItem) => (
    <button
      key={it.key}
      type="button"
      onClick={it.onClick}
      aria-pressed={'ariaPressed' in it ? it.ariaPressed : undefined}
      className="flex min-h-11 w-full flex-col items-center gap-1.5 rounded-xl py-2 select-none transition-transform duration-[var(--dur-press)] ease-[var(--ease-out)] active:bg-white/10 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
    >
      <span
        className={`grid size-10 place-items-center rounded-full ${
          it.active ? 'bg-brand-amber text-ink-950' : 'bg-white/10 text-white/85'
        }`}
      >
        {it.icon}
      </span>
      <span className="text-center text-[12px] font-medium leading-tight text-white/85">{it.label}</span>
    </button>
  )
  // z-50, setara sheet preferensi/pemilih chapter: kontrol halaman
  // ("Muat ulang"/"Coba lagi") di-portal ke <body> dengan z-40 dan selalu
  // menang atas #root pada z-index yang sama — tanpa ini tombol melingkar
  // itu melayang DI ATAS backdrop menu yang sedang terbuka.
  return (
    <div className={`fixed inset-0 z-50 flex items-end bg-black/40 ${open ? 'sheet-backdrop' : 'sheet-backdrop-closing'}`} onClick={onClose}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-hidden={!open}
        inert={!open}
        className={`sheet-panel w-full rounded-t-2xl bg-night-dark/95 px-2 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pt-3 backdrop-blur ${open ? '' : 'sheet-closing'}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Nama dialog untuk pembaca layar. Menu ini tidak punya judul visual
            (bilah ikon saja), jadi judulnya cukup sr-only — tapi WAJIB ada
            supaya `aria-labelledby` menunjuk elemen nyata, bukan label hantu. */}
        <h2 id={titleId} className="sr-only">
          Menu reader
        </h2>
        {/* 44px hit area; 36×4px visual. touch-none hanya di sini supaya grid
            tombol di bawah tidak ikut terseret. */}
        <div
          {...drag}
          aria-hidden="true"
          className="pointer-events-auto flex h-11 touch-none select-none items-start justify-center"
        >
          <span className="h-1 w-9 rounded-full bg-white/20" />
        </div>
        {/*
          Grid 3 kolom per baris. Baris TERAKHIR dirapikan: kalau sisanya 2
          tombol (mis. Bagikan + Ke Beranda), keduanya dibungkus satu baris
          `col-span-3` ber-flex sehingga membagi lebar rata — bukan menempel
          kiri dengan satu slot kosong di kanan yang terbaca seperti tombol
          hilang. Sisa 1 tombol dibiarkan setengah lebar di tengah.
        */}
        <div className="grid grid-cols-3 gap-y-2">
          {menuRows.map((row, rowIndex) => {
            if (row.length === 3) {
              return row.map(renderItem)
            }
            return (
              <div
                key={`row-${rowIndex}`}
                className={`col-span-3 flex gap-2 ${row.length === 1 ? 'justify-center' : ''}`}
              >
                {row.map((it) => (
                  <div key={it.key} className={row.length === 1 ? 'w-1/3' : 'flex-1'}>
                    {renderItem(it)}
                  </div>
                ))}
              </div>
            )
          })}
        </div>
        {/* Petunjuk pintasan keyboard — ringkas, satu baris, hanya di sini.
            Handler-nya di Reader/ReaderMarathon (readerWindow.
            resolveReaderShortcut): 'C' toggle bilah, 'F' layar penuh.
            Sembunyikan di perangkat sentuh (coarse pointer) — shortcut keyboard
            tidak relevan di sana. */}
        <p className="hidden [@media(hover:hover)_and_(pointer:fine)]:flex mt-2 items-center justify-center gap-2 text-[11px] text-white/50">
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-white/25 bg-white/10 px-1.5 py-0.5 text-[11px] font-bold leading-none">
              C
            </kbd>
            bilah
          </span>
          <span aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-white/25 bg-white/10 px-1.5 py-0.5 text-[11px] font-bold leading-none">
              F
            </kbd>
            layar penuh
          </span>
        </p>

      </div>
    </div>
  )
}
