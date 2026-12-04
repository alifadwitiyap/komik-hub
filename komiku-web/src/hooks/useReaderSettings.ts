import { useCallback, useEffect, useState } from 'react'
import { DEFAULT_SETTINGS, type ReaderSettings } from '../components/ReaderMenu'
import {
  READER_SETTINGS_KEY,
  parseReaderSettings,
  normalizePageWidth,
  clampReaderSettings,
  DEFAULT_PAGE_WIDTH,
} from '../readerSettings'
import { useAutoScroll } from './useAutoScroll'

const KEY = READER_SETTINGS_KEY

function load(): ReaderSettings {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return { ...DEFAULT_SETTINGS, pageWidth: DEFAULT_PAGE_WIDTH }
    const parsed = parseReaderSettings(raw) as Partial<ReaderSettings> & { pageWidth?: unknown }
    return clampReaderSettings({
      ...DEFAULT_SETTINGS,
      ...parsed,
      pageWidth: normalizePageWidth(parsed.pageWidth),
    })
  } catch {
    return { ...DEFAULT_SETTINGS, pageWidth: DEFAULT_PAGE_WIDTH }
  }
}

/**
 * Preferensi reader Komiku+ — persis opsi sheet_reader_settings:
 * night shift & brightness dipasang sebagai overlay tetap di atas kanvas;
 * keep-screen-on pakai Wake Lock; fullscreen ditangani useAutoFullscreen
 * (satu source of truth).
 */
export function useReaderSettings() {
  const [settings, setSettings] = useState<ReaderSettings>(load)

  const onChange = useCallback((patch: Partial<ReaderSettings>) => {
    setSettings((s) => {
      const next = clampReaderSettings({ ...s, ...patch })
      try {
        localStorage.setItem(KEY, JSON.stringify(next))
      } catch {
        /* storage penuh: preferensi tak persisten, tetap jalan */
      }
      return next
    })
  }, [])

  const onReset = useCallback(() => {
    setSettings({ ...DEFAULT_SETTINGS, pageWidth: DEFAULT_PAGE_WIDTH })
    try {
      localStorage.removeItem(KEY)
    } catch {
      /* ignore */
    }
  }, [])

  // Putar Otomatis
  useAutoScroll(settings.autoScroll, settings.speed)

  // Layar tetap menyala (Wake Lock) — gagal senyap kalau tak didukung.
  // Re-acquire saat tab kembali terlihat: browser merilis sentinel saat hidden.
  useEffect(() => {
    if (!settings.keepScreenOn) return
    let sentinel: WakeLockSentinel | null = null
    let cancelled = false

    const acquire = () => {
      if (cancelled || !navigator.wakeLock) return
      navigator.wakeLock
        .request('screen')
        .then((s) => {
          if (cancelled) void s.release()
          else {
            sentinel = s
            // Sentinel bisa dilepas browser kapan saja (mis. jendela kalah
            // fokus) — minta lagi saat masih relevan.
            s.addEventListener?.('release', () => {
              if (!cancelled && document.visibilityState === 'visible') acquire()
            })
          }
        })
        .catch(() => {
          /* Wake Lock tak tersedia (mis. non-HTTPS lama) */
        })
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (!sentinel?.released) acquire()
      } else {
        void sentinel?.release()
        sentinel = null
      }
    }

    acquire()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisibility)
      void sentinel?.release()
    }
  }, [settings.keepScreenOn])

  /**
   * GPU diet: TIDAK PERNAH memasang CSS `filter` di `.reader-flow` (ribuan px
   * gambar → texture offscreen raksasa & tile seam). Kecerahan & tint hangat
   * memakai overlay fixed. `filterStyle` tetap diekspor (selalu `{}`) untuk
   * kompatibilitas pemanggil lama; night shift memakai overlay multiply.
   */
  const filterStyle: Record<string, never> = {}

  /** Opacity overlay hitam untuk kecerahan <100% (perilaku lama dipertahankan). */
  const dimOpacity = Math.max(0, (100 - settings.brightness) / 100) * 0.85
  /** Overlay amber untuk tint hangat; tidak menyentuh `filter` gambar. */
  const warmOpacity = Math.max(0, Math.min(100, settings.warmth)) / 100 * 0.22

  return {
    settings,
    onChange,
    onReset,
    filterStyle,
    nightShiftOverlay: settings.nightShift,
    dimOpacity,
    warmOpacity,
  }
}
