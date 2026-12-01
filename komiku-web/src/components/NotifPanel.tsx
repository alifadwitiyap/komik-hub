import { useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useNavigate } from 'react-router-dom'
import { IconXmark } from '../icons'
import type { NotifItem } from '../api'
import { groupNotifsByTitle } from '../hooks/useNotifications'
import { harvestMarathonHref, isHarvestNotif } from '../readingQueue'

/**
 * NotifPanel — dropdown notifikasi di bawah tombol lonceng.
 * Dirender absolut (tidak menggeser layout), z di atas konten, daftar
 * scroll sendiri. Tutup saat klik di luar atau tekan Escape.
 */
export default function NotifPanel({
  open,
  items,
  unread,
  loading,
  onClose,
  onMarkRead,
  onDismiss,
  boundaryRef,
}: {
  open: boolean
  items: NotifItem[]
  unread: number
  loading: boolean
  onClose: () => void
  onMarkRead: (ids?: string[] | 'all') => void
  onDismiss: (id: string) => void
  /** elemen pembungkus (lonceng + panel): klik di dalamnya bukan "luar". */
  boundaryRef?: RefObject<HTMLElement | null>
}) {
  const ref = useRef<HTMLDivElement>(null)
  const navigate = useNavigate()

  // satu baris per series (title_key), bukan per notifikasi
  const groups = useMemo(() => groupNotifsByTitle(items), [items])

  // Tutup halus: panel tetap ter-render 160ms memakai keyframe keluar sebelum
  // betul-betul di-unmount (parent hanya mengganti flag `open`).
  const [visible, setVisible] = useState(open)
  const [closing, setClosing] = useState(false)
  useEffect(() => {
    if (open) {
      setVisible(true)
      setClosing(false)
      return
    }
    if (!visible) return
    setClosing(true)
    const t = window.setTimeout(() => {
      setVisible(false)
      setClosing(false)
    }, 160)
    return () => window.clearTimeout(t)
  }, [open, visible])

  // fokus ke panel saat buka; pulihkan ke trigger saat tutup
  useEffect(() => {
    if (!open) return
    const prev = document.activeElement as HTMLElement | null
    ref.current?.focus({ preventScroll: true })
    return () => {
      prev?.focus({ preventScroll: true })
    }
  }, [open])

  // tutup: klik di luar + Escape
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      const inside =
        (ref.current?.contains(t) ?? false) ||
        (boundaryRef?.current?.contains(t) ?? false)
      if (!inside) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, onClose, boundaryRef])

  if (!visible) return null

  return (
    <div
      ref={ref}
      id="notif-panel"
      role="dialog"
      // BUKAN aria-modal: panel ini dropdown/popover yang menempel di bawah
      // tombol lonceng — halaman di belakang tetap terlihat & bisa dipakai.
      // `aria-modal="true"` membuat screen reader memerangkap virtual cursor
      // di sini padahal Tab memang boleh keluar, jadi atributnya dilepas.
      aria-label="Notifikasi"
      tabIndex={-1}
      onKeyDown={trapFocus}
      className={`notif-panel origin-top-right absolute right-0 top-full z-50 mt-2 w-[min(22rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border border-ink-800 bg-ink-950 pb-[env(safe-area-inset-bottom)] shadow-xl shadow-black/40 outline-none ${closing ? 'notif-panel-closing' : ''}`}
    >
      <div className="flex items-center gap-2 border-b border-ink-800 px-3.5 py-2.5">
        <h2 className="font-display text-[13px] font-bold text-ink-100">Notifikasi</h2>
        {unread > 0 && (
          <span className="rounded-full bg-brand-amber px-1.5 py-px text-[10.5px] font-bold text-white">
            {unread} baru
          </span>
        )}
      </div>

      <ul className="max-h-[min(28rem,calc(100dvh-6rem))] overflow-y-auto overscroll-contain">
        {groups.length === 0 ? (
          <li className="px-3.5 py-8 text-center text-[12.5px] text-ink-500">
            {loading ? 'Memuat…' : 'Belum ada notifikasi'}
          </li>
        ) : (
          groups.map((g) => {
            const isHarvest = isHarvestNotif(g.latest)
            const harvestCount = g.latest.unread_chapters ?? g.unread
            return (
              <li key={g.title_key} className="border-b border-ink-800 last:border-0">
                <div className="flex min-h-11 items-start gap-2.5 px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <button
                      onClick={() => {
                        navigate(`/manga/${g.latest.handle}`)
                        // API markRead menerima daftar id → kirim SEMUA id title ini
                        onMarkRead(g.ids)
                        onClose()
                      }}
                      aria-label={`Buka notifikasi ${g.latest.title}`}
                      className="w-full rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
                    >
                      <span className="flex items-center gap-1.5">
                        {g.unread > 0 && (
                          <span
                            aria-hidden="true"
                            className="size-1.5 shrink-0 rounded-full bg-brand-amber"
                          />
                        )}
                        <span
                          className={`truncate text-[13px] ${
                            g.unread > 0 ? 'font-semibold text-ink-100' : 'text-ink-400'
                          }`}
                        >
                          {g.latest.title}
                        </span>
                        {isHarvest && (
                          <span className="shrink-0 rounded-full bg-brand-amber px-1.5 py-px text-[10px] font-bold text-white">
                            Siap Panen!
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block truncate text-[11.5px] text-ink-400">
                        {isHarvest
                          ? `${harvestCount > 0 ? harvestCount : g.count} chapter terkumpul · ${g.latest.sources.join(', ')}`
                          : g.unread > 0
                            ? `${g.unread} chapter baru · ${g.latest.sources.join(', ')}`
                            : `Terakhir: Chapter ${g.latest.chapter} · ${g.latest.sources.join(', ')}`}
                      </span>
                      <span className="mt-0.5 block text-[11px] text-ink-500">
                        {relativeId(g.latest.at)}
                      </span>
                    </button>
                    {isHarvest && (
                      <div className="mt-2 flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            navigate(harvestMarathonHref(g.latest.handle, g.latest.chapter))
                            onMarkRead(g.ids)
                            onClose()
                          }}
                          className="min-h-8 rounded-lg bg-brand-amber px-2.5 py-1 text-[11px] font-bold text-white active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
                        >
                          Maraton
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            navigate(`/manga/${g.latest.handle}`)
                            onMarkRead(g.ids)
                            onClose()
                          }}
                          className="min-h-8 rounded-lg border border-ink-700 bg-ink-900 px-2.5 py-1 text-[11px] font-semibold text-ink-200 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
                        >
                          Detail
                        </button>
                      </div>
                    )}
                  </div>
                  <button
                    onClick={() => {
                      // satu baris = semua notif title ini → hapus semuanya
                      for (const id of g.ids) onDismiss(id)
                    }}
                    aria-label={`Hapus notifikasi ${g.latest.title}`}
                    className="grid size-11 shrink-0 place-items-center rounded-lg text-ink-500 transition-colors active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-850 [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-200"
                  >
                    <IconXmark className="size-3.5" />
                  </button>
                </div>
              </li>
            )
          })
        )}
      </ul>

      {groups.length > 0 && (
        <div className="flex items-center border-t border-ink-800 px-3 py-2">
          <button
            onClick={() => onMarkRead('all')}
            disabled={unread === 0}
            className="min-h-11 flex-1 rounded-xl py-2 text-[12px] font-bold text-brand-amber transition-colors active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber [@media(hover:hover)_and_(pointer:fine)]:hover:bg-ink-900 disabled:text-ink-500 disabled:[@media(hover:hover)_and_(pointer:fine)]:hover:bg-transparent"
          >
            Tandai semua dibaca
          </button>
          <button
            onClick={() => {
              navigate('/notifikasi')
              onClose()
            }}
            className="inline-flex min-h-11 shrink-0 items-center rounded-xl py-2 pl-2 pr-1 text-[12px] font-bold text-ink-300 transition-colors active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber [@media(hover:hover)_and_(pointer:fine)]:hover:text-ink-100"
          >
            Lihat semua
          </button>
        </div>
      )}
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
  // Empty state (mis. "Belum ada notifikasi") tidak punya satu pun elemen
  // fokus. Dulu `preventDefault()` di sini mengurung Tab di dalam panel —
  // keyboard user tidak bisa keluar sama sekali. Biarkan Tab jalan normal;
  // listener Escape + klik-luar tetap tersedia untuk menutup.
  if (focusables.length === 0) return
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

const rtf = new Intl.RelativeTimeFormat('id-ID', { numeric: 'auto' })

/** Waktu relatif id-ID: "2 jam lalu". */
function relativeId(at: number): string {
  if (!at) return ''
  const diffSec = Math.round((at - Date.now()) / 1000)
  const abs = Math.abs(diffSec)
  if (abs < 60) return rtf.format(diffSec, 'second')
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), 'minute')
  if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour')
  if (abs < 2592000) return rtf.format(Math.round(diffSec / 86400), 'day')
  if (abs < 31536000) return rtf.format(Math.round(diffSec / 2592000), 'month')
  return rtf.format(Math.round(diffSec / 31536000), 'year')
}
