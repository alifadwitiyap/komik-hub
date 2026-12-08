import { useId, useRef } from 'react'
import { useSheetPresence } from '../hooks/useSheetPresence'
import { useSheetDrag } from '../hooks/useSheetDrag'
import { useBodyScrollLock, useDialogFocusTrap } from '../hooks/useDialogSheet'
import { showToast } from './Toast'
import '../styles/sheets.css'
import {
  IconBars,
  IconPersonRunning,
  IconPlaySolid,
  IconBrightness,
  IconMoonOverSun,
  IconSliders,
  IconExpand,
  IconShare,
  IconHouse,
} from '../icons'

export type CanvasTheme = 'oled' | 'arang' | 'sepia' | 'terang'

/** Preferensi kualitas jaringan reader: auto-detect, paksa hemat, atau paksa HD. */
export type NetworkQuality = 'auto' | 'hemat' | 'hd'

/** Kontrak mode baca terpadu (sumber kebenaran di readerSettings.ts). */
export type ReadMode = 'normal' | 'webtoon' | 'paged' | 'marathon'

export interface ReaderSettings {
  readMode: ReadMode
  marathon: boolean
  autoScroll: boolean
  speed: 1 | 2 | 3 | 4 | 5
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
  /** Kualitas jaringan: auto (deteksi), hemat (paksa tier=lite), hd (paksa HD). */
  networkQuality?: NetworkQuality
}

export const DEFAULT_SETTINGS: ReaderSettings = {
  readMode: 'normal',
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
  networkQuality: 'auto',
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
  const mounted = useSheetPresence(open)
  const titleId = useId()
  const drag = useSheetDrag({ panelRef, onClose, enabled: open })

  useDialogFocusTrap(open, panelRef)
  useBodyScrollLock(open)

  if (!mounted) return null
  const MODE_LABELS: Record<ReadMode, string> = {
    normal: 'Gulir Halaman',
    webtoon: 'Webtoon',
    paged: 'Halaman per Layar',
    marathon: 'Maraton',
  }
  const MODE_ORDER: ReadMode[] = ['normal', 'webtoon', 'paged', 'marathon']

  const items = [
    {
      key: 'read_mode',
      label: 'Mode Baca',
      icon: <IconBars className="size-5" />,
      active: settings.readMode !== 'normal',
      ariaPressed: settings.readMode !== 'normal',
      // Akses langsung: ganti mode di tempat tanpa membuka Preferensi.
      onClick: () => {
        const idx = MODE_ORDER.indexOf(settings.readMode)
        const next = MODE_ORDER[(idx + 1) % MODE_ORDER.length]
        if (next === 'marathon') {
          onChange({ readMode: next, marathon: true })
        } else {
          onChange({ readMode: next, marathon: false })
        }
        showToast(`Mode ${MODE_LABELS[next]}`)
      },
    },
    {
      key: 'marathon',
      label: 'Maraton',
      icon: <IconPersonRunning className="size-5" />,
      active: settings.marathon || settings.readMode === 'marathon',
      ariaPressed: settings.marathon || settings.readMode === 'marathon',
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
            // ReaderToolbar sudah menampilkan Bagikan di desktop (sm:).
            className: 'sm:hidden',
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
            // ReaderToolbar sudah menampilkan Beranda di desktop (sm:).
            className: 'sm:hidden',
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
      className={`flex min-h-11 w-full flex-col items-center gap-1.5 rounded-xl py-2 select-none transition-transform duration-[var(--dur-press)] ease-[var(--ease-out)] active:bg-white/10 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${'className' in it ? it.className ?? '' : ''}`}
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
        {/* Kontrol cepat: kecerahan + perisai malam. Disentuh langsung lewat
            onChange({ brightness | nightShift }) — tanpa membuka Preferensi. */}
        <div className="flex min-h-11 items-center gap-3 border-b border-white/10 px-2 pb-2">
          <IconBrightness className="size-4 shrink-0 text-white/70" aria-hidden="true" />
          <input
            type="range"
            min={11}
            max={100}
            value={Math.max(11, settings.brightness)}
            aria-label="Kecerahan cepat"
            aria-valuetext={`${settings.brightness}%`}
            onChange={(e) => onChange({ brightness: Number(e.target.value) })}
            className="min-h-11 min-w-0 flex-1 accent-brand-amber tabular-nums [&::-moz-range-thumb]:size-6 [&::-moz-range-track]:h-1.5 [&::-webkit-slider-thumb]:size-6"
          />
          <span className="shrink-0 text-[11px] font-semibold tabular-nums text-white/85">
            {settings.brightness}%
          </span>
          <button
            type="button"
            aria-label="Perisai malam"
            aria-pressed={settings.nightShift}
            onClick={() => onChange({ nightShift: !settings.nightShift })}
            className={`inline-flex min-h-11 shrink-0 items-center gap-1 rounded-full border px-3 text-[11px] font-semibold tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
              settings.nightShift
                ? 'border-brand-blue bg-brand-blue/20 text-brand-blue'
                : 'border-white/20 bg-white/5 text-white/75'
            }`}
          >
            <IconMoonOverSun className="size-4" aria-hidden="true" />
            Malam
          </button>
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
        {/* Petunjuk pintasan keyboard — ringkas, satu baris (bilah HUD).
            Handler-nya di Reader/ReaderMarathon (readerWindow.
            resolveReaderShortcut): C bilah, F layar penuh, ←/→ chapter,
            Esc reset zoom. Sembunyikan di perangkat sentuh (coarse pointer). */}
        <p className="hidden [@media(hover:hover)_and_(pointer:fine)]:flex mt-2 items-center justify-center gap-2 text-[11px] text-white/50">
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-white/25 bg-white/10 px-1.5 py-0.5 text-[11px] font-bold leading-none">
              C
            </kbd>
            HUD
          </span>
          <span aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-white/25 bg-white/10 px-1.5 py-0.5 text-[11px] font-bold leading-none">
              F
            </kbd>
            Layar penuh
          </span>
          <span aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-white/25 bg-white/10 px-1.5 py-0.5 text-[11px] font-bold leading-none">
              ←/→
            </kbd>
            Chapter
          </span>
          <span aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-white/25 bg-white/10 px-1.5 py-0.5 text-[11px] font-bold leading-none">
              Esc
            </kbd>
            Reset zoom
          </span>
        </p>

      </div>
    </div>
  )
}
