import { useEffect, useId, useState } from 'react'
import { pushApi } from '../api'
import type { PushSettings } from '../types'

const DEFAULT_SETTINGS: PushSettings = {
  enabled: true,
  quiet_start_hour: 23,
  quiet_end_hour: 7,
}

const HOURS = Array.from({ length: 24 }, (_, h) => ({
  value: h,
  label: `${String(h).padStart(2, '0')}:00`,
}))

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const rawData = atob(base64)
  const buf = new ArrayBuffer(rawData.length)
  const outputArray = new Uint8Array(buf)
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i)
  }
  return outputArray
}

function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  )
}

export default function PushSettingsPanel({ username, open = true }: { username: string; open?: boolean }) {
  const titleId = useId()
  const supported = isPushSupported()
  const [deviceSubscribed, setDeviceSubscribed] = useState(false)
  const [settings, setSettings] = useState<PushSettings>(DEFAULT_SETTINGS)
  const [loadingSettings, setLoadingSettings] = useState(true)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Panel push dirender sebagai dialog modal: kunci scroll body selama
  // terbuka, pulihkan nilai inline sebelumnya saat ditutup/unmount.
  useEffect(() => {
    if (!open) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevOverflow
    }
  }, [open])

  useEffect(() => {
    let active = true
    void pushApi.getSettings().then((next) => {
      if (active) setSettings(next)
    }).catch(() => {
      /* endpoint belum ada / offline → pakai default 23..7 WIB */
    }).finally(() => {
      if (active) setLoadingSettings(false)
    })
    if (supported) {
      void navigator.serviceWorker.ready.then((reg) => active ? reg.pushManager.getSubscription() : null)
        .then((sub) => {
          if (active) setDeviceSubscribed(Boolean(sub))
        }).catch(() => {
          /* abaikan jika langganan perangkat tidak tersedia */
        })
    }
    return () => {
      active = false
    }
  }, [username, supported])

  async function toggleDevicePush() {
    if (!supported || busy || loadingSettings) return
    setError(null)
    setStatus(null)
    setBusy(true)
    try {
      const reg = await navigator.serviceWorker.getRegistration()
      if (reg?.active?.state !== 'activated') {
        setError('Layanan push belum siap di browser ini.')
        return
      }
      const existing = await reg.pushManager.getSubscription()

      if (existing) {
        await pushApi.unsubscribe(existing.endpoint).catch(() => {})
        await existing.unsubscribe()
        setDeviceSubscribed(false)
        setStatus('Notifikasi push di perangkat ini dimatikan.')
      } else {
        const perm =
          Notification.permission === 'default'
            ? await Notification.requestPermission()
            : Notification.permission
        if (perm !== 'granted') {
          setError('Izin notifikasi ditolak di browser. Aktifkan izin notifikasi di pengaturan browser.')
          return
        }
        const { public_key } = await pushApi.vapidKey()
        if (!public_key) {
          setError('Kunci VAPID server belum tersedia.')
          return
        }
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(public_key),
        })
        const json = sub.toJSON()
        const p256dh = json.keys?.p256dh
        const auth = json.keys?.auth
        if (!p256dh || !auth) {
          setError('Browser tidak mengembalikan kunci langganan push.')
          return
        }
        await pushApi.subscribe({ endpoint: sub.endpoint, keys: { p256dh, auth } })
        setDeviceSubscribed(true)
        if (!settings.enabled) {
          const next = { ...settings, enabled: true }
          await pushApi.putSettings(next)
          setSettings(next)
        }
        setStatus('Notifikasi push aktif di perangkat ini.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah status notifikasi push.')
    } finally {
      setBusy(false)
    }
  }

  async function saveSettings(next: PushSettings) {
    if (busy || loadingSettings) return
    setBusy(true)
    setSettings(next)
    setError(null)
    setStatus(null)
    try {
      await pushApi.putSettings(next)
      setStatus('Pengaturan notifikasi tersimpan.')
    } catch {
      setSettings(settings)
      setError('Gagal menyimpan pengaturan ke server — coba lagi nanti.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="mt-5 rounded-2xl border border-ink-800 bg-ink-900 p-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id={titleId} className="font-display text-base font-semibold text-ink-100">Notifikasi Push</h2>
          <p className="mt-0.5 text-[12px] text-ink-500">
            Kirim pemberitahuan chapter baru &amp; panen tabungan langsung ke perangkat ini.
          </p>
        </div>
        {supported && (
          <button
            type="button"
            role="switch"
            aria-checked={deviceSubscribed}
            disabled={busy || loadingSettings}
            onClick={() => void toggleDevicePush()}
            className={`min-h-11 shrink-0 rounded-xl px-3.5 py-2 text-[12px] font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber disabled:opacity-50 ${
              deviceSubscribed
                ? 'bg-brand-amber text-white'
                : 'border border-ink-700 bg-ink-850 text-ink-200'
            }`}
          >
            {busy ? 'Menyimpan…' : deviceSubscribed ? 'Aktif di perangkat ini' : 'Aktifkan'}
          </button>
        )}
      </div>

      {!supported && (
        <p className="mt-3 rounded-xl border border-ink-800 bg-ink-850 px-3 py-2 text-[12px] text-ink-400">
          Browser atau perangkat ini belum mendukung Notifikasi Push.
        </p>
      )}

      <div className="mt-4 border-t border-ink-800 pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-[13px] font-medium text-ink-200">Jam Tenang (WIB)</p>
            <p className="text-[11.5px] text-ink-500">
              Tahan notifikasi push di luar jam aktif (default 23:00–07:00 WIB).
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.enabled}
            disabled={busy || loadingSettings}
            onClick={() => void saveSettings({ ...settings, enabled: !settings.enabled })}
            className={`min-h-11 min-w-11 rounded-full border px-3 text-[11.5px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber disabled:opacity-50 ${
              settings.enabled
                ? // Kontras AA: teks amber asli hanya 4.57:1 di atas tint
                  // brand-amber/15 (mepet). Di terang pakai brand-red-dark
                  // (#784290 = 5.67:1 di tint yang sama, 7.05:1 di putih);
                  // di gelap pakai token teks teraudit #c792e0 (7.07:1).
                  'border-brand-amber/50 bg-brand-amber/15 text-brand-red-dark dark:text-brand-red-text'
                : 'border-ink-700 bg-ink-850 text-ink-400'
            }`}
          >
            {settings.enabled ? 'Push Akun Aktif' : 'Push Akun Dijeda'}
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-[12px] text-ink-300">
            <span>Mulai</span>
            <select
              aria-label="Jam mulai tenang"
              value={settings.quiet_start_hour}
              disabled={busy || loadingSettings}
              onChange={(e) =>
                void saveSettings({ ...settings, quiet_start_hour: Number(e.target.value) })
              }
              className="min-h-11 rounded-xl border border-ink-700 bg-ink-850 px-2.5 text-base text-ink-100 focus:border-brand-amber focus:outline-none disabled:opacity-50"
            >
              {HOURS.map((h) => (
                <option key={h.value} value={h.value}>
                  {h.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-[12px] text-ink-300">
            <span>Selesai</span>
            <select
              aria-label="Jam selesai tenang"
              value={settings.quiet_end_hour}
              disabled={busy || loadingSettings}
              onChange={(e) =>
                void saveSettings({ ...settings, quiet_end_hour: Number(e.target.value) })
              }
              className="min-h-11 rounded-xl border border-ink-700 bg-ink-850 px-2.5 text-base text-ink-100 focus:border-brand-amber focus:outline-none disabled:opacity-50"
            >
              {HOURS.map((h) => (
                <option key={h.value} value={h.value}>
                  {h.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {status && (
        <p role="status" className="mt-3 text-[12px] font-medium text-brand-amber">
          {status}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 rounded-xl border border-brand-red/40 bg-brand-red/10 px-3 py-2 text-[12px] text-brand-red-dark dark:text-brand-red-text">
          {error}
        </p>
      )}
    </section>
  )
}
