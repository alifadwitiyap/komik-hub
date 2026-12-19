/**
 * Akun — halaman identitas Komik Hub (username-only, tanpa password).
 *
 * Satu halaman menangani dua keadaan:
 *   - belum masuk → form "Masuk atau daftar" (ketik username → POST /user/claim)
 *   - sudah masuk → username + tautan akun lintas-device + Ganti akun / Keluar
 *
 * `claim` mengembalikan `created`: true = akun BARU. `setUser(u, created)`
 * meneruskan itu ke store favorit/progress yang memilih arah sinkronisasi
 * (created=true → push rak lokal; selain itu → pull server). Lihat spec §5.
 *
 * Halaman ini TIDAK menangani error sebagai crash: username invalid ditolak di
 * klien (aturan sama dengan server) tanpa round-trip; kegagalan jaringan
 * ditampilkan sebagai pesan kecil di bawah field.
 */

import { useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import {
  USERNAME_RULE,
  accountLink,
  getUser,
  isValidUsername,
  normalizeUsername,
  setUser,
} from '../account'
import { userApi } from '../api'
import { IconUser } from '../icons'
import PushSettingsPanel from '../components/PushSettingsPanel'

export default function Akun() {
  // Link akun (?u=…) sudah ditangkap di App (boot) SEBELUM halaman ini render,
  // jadi getUser() di sini sudah mencerminkan identitas dari URL.
  const [username, setUsername] = useState<string | null>(() => getUser())
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [claimOutcome, setClaimOutcome] = useState<'created' | 'existing' | null>(null)

  const location = useLocation()
  const rawFrom = (location.state as { from?: string } | null)?.from
  const from =
    typeof rawFrom === 'string' &&
    rawFrom.startsWith('/') &&
    !rawFrom.startsWith('//') &&
    rawFrom !== '/akun' &&
    !rawFrom.startsWith('/akun?') &&
    !rawFrom.startsWith('/akun/')
      ? rawFrom
      : null

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    const u = normalizeUsername(value)
    if (!isValidUsername(u)) {
      setError(USERNAME_RULE)
      return
    }
    setBusy(true)
    try {
      const res = await userApi.claim(u)
      // created menentukan arah sinkronisasi di store favorit/progress.
      setUser(res.username, res.created)
      setUsername(res.username)
      setClaimOutcome(res.created ? 'created' : 'existing')
      setValue('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal masuk — coba lagi.')
    } finally {
      setBusy(false)
    }
  }

  function logout() {
    setUser(null)
    setUsername(null)
    setClaimOutcome(null)
    setError(null)
  }

  // Ganti akun = lupakan akun aktif (created=null → PULL pada akun berikutnya),
  // lalu tampilkan form lagi. Data akun lama tetap utuh di servernya.
  function switchAccount() {
    setUser(null)
    setUsername(null)
    setClaimOutcome(null)
    setError(null)
    setValue('')
  }

  async function copyLink() {
    if (!username) return
    try {
      await navigator.clipboard.writeText(accountLink(username))
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setError('Gagal menyalin — salin manual dari tautan di atas.')
    }
  }

  return (
    <div className="mx-auto max-w-3xl px-4 py-8 lg:max-w-4xl">
      <h1 className="mb-1 font-display text-xl font-semibold text-ink-100">Akun</h1>
      <p className="mb-6 text-sm text-ink-500">
        Identitas dipakai supaya favorit, notifikasi, unduhan, dan posisi baca
        tersimpan per orang — bukan per device.
      </p>

      {username === null ? (
        <div>
          <form onSubmit={submit} className="rounded-2xl border border-ink-800 bg-ink-900 p-4">
            <label htmlFor="akun-username" className="mb-2 block text-sm font-medium text-ink-200">
              Masuk atau daftar
            </label>
            <div className="flex gap-2">
              {/* text-base (16px): cegah auto-zoom iOS saat input difokuskan. */}
              <input
                id="akun-username"
                type="text"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                autoCorrect="off"
                inputMode="text"
                enterKeyHint="go"
                placeholder="username"
                className="min-h-11 min-w-0 flex-1 rounded-xl border border-ink-700 bg-ink-850 px-3 py-2 text-base text-ink-100 outline-none placeholder:text-ink-500 focus:border-brand-amber"
              />
              <button
                type="submit"
                disabled={busy}
                className="min-h-11 rounded-xl bg-brand-amber px-4 py-2 text-sm font-semibold text-white transition-opacity active:opacity-80 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
              >
                {busy ? '…' : 'Lanjut'}
              </button>
            </div>
            <p className="mt-2 text-[12px] text-ink-500">
              Belum punya? Ketik nama baru — langsung dibuat. {USERNAME_RULE}.
            </p>
            {error && (
              <p role="alert" aria-live="polite" className="mt-2 rounded-xl border border-brand-red/40 bg-brand-red/10 px-3 py-2 text-[12px] text-brand-red">
                {error}
              </p>
            )}
          </form>
          {from && (
            <Link
              to={from}
              className="mt-4 inline-flex min-h-11 w-full items-center justify-center rounded-xl border border-ink-700 px-4 py-2.5 text-sm font-medium text-ink-200 active:bg-ink-850 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 sm:w-auto"
            >
              ← Kembali ke halaman sebelumnya
            </Link>
          )}
        </div>
      ) : (
        <div className="rounded-2xl border border-ink-800 bg-ink-900 p-4">
          {claimOutcome === 'created' && (
            <div
              role="status"
              aria-live="polite"
              className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-amber-dim bg-brand-amber/10 px-3 py-2.5 text-[12.5px] text-ink-100"
            >
              <span>Akun baru '{username}' berhasil dibuat.</span>
              <button
                type="button"
                onClick={switchAccount}
                className="min-h-11 shrink-0 rounded-lg px-2 text-[12px] font-semibold text-brand-amber underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
              >
                Salah ketik? Ganti akun
              </button>
            </div>
          )}
          {claimOutcome === 'existing' && (
            <p
              role="status"
              aria-live="polite"
              className="mb-4 rounded-xl border border-ink-700 bg-ink-850 px-3 py-2.5 text-[12.5px] text-ink-200"
            >
              Selamat datang kembali, '{username}' — Rak &amp; progres disinkronkan.
            </p>
          )}
          <div className="flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-full bg-ink-850 text-ink-300">
              <IconUser className="size-5" />
            </span>
            <div className="min-w-0">
              <p className="truncate font-display text-lg font-semibold text-ink-100">{username}</p>
              <p className="text-[12px] text-ink-500">Sudah masuk</p>
            </div>
          </div>

          <div className="mt-4">
            <p className="mb-1 text-[12px] text-ink-500">Tautan akun (buka di device lain)</p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-xl border border-ink-700 bg-ink-850 px-3 py-2 text-[12px] text-ink-300">
                {accountLink(username)}
              </code>
              <button
                type="button"
                onClick={copyLink}
                className="grid min-h-11 shrink-0 place-items-center rounded-xl bg-ink-850 px-4 py-2.5 text-[12px] font-medium text-ink-200 active:bg-ink-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
              >
                <span aria-hidden="true" className="invisible col-start-1 row-start-1">Tersalin</span>
                <span className="col-start-1 row-start-1">{copied ? 'Tersalin' : 'Salin'}</span>
              </button>
            </div>
          </div>

          <div className="mt-5 flex gap-2">
            <button
              type="button"
              onClick={switchAccount}
              className="min-h-11 rounded-xl border border-ink-700 px-4 py-2.5 text-sm font-medium text-ink-200 active:bg-ink-850 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
            >
              Ganti akun
            </button>
            <button
              type="button"
              onClick={logout}
              className="min-h-11 rounded-xl border border-brand-red/40 px-4 py-2.5 text-sm font-medium text-brand-red active:bg-brand-red/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber"
            >
              Keluar
            </button>
          </div>
          {from && (
            <Link
              to={from}
              className="mt-4 inline-flex min-h-11 w-full items-center justify-center rounded-xl bg-brand-amber px-4 py-2.5 text-sm font-semibold text-white transition-opacity active:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 sm:w-auto"
            >
              ← Kembali ke halaman sebelumnya
            </Link>
          )}
          {error && (
            <p role="alert" aria-live="polite" className="mt-2 rounded-xl border border-brand-red/40 bg-brand-red/10 px-3 py-2 text-[12px] text-brand-red">
              {error}
            </p>
          )}
        </div>
      )}

      {username !== null && <PushSettingsPanel username={username} />}

      <p className="mt-6 text-[12px] text-ink-500">
        Cukup pilih nama pengguna unik tanpa kata sandi untuk menyinkronkan
        favorit, riwayat baca, dan unduhan di perangkat lain.
      </p>

      <Link to="/rak" className="mt-4 inline-flex min-h-11 items-center rounded-lg text-sm font-medium text-brand-amber focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber">
        Lihat rak →
      </Link>
    </div>
  )
}
