/**
 * useChromeOnScroll — chrome reader (toolbar atas + footer bawah) mengikuti
 * arah scroll: turun = sembunyi, naik = tampil. Tap tengah tetap jadi toggle
 * manual (toggle()).
 *
 * Selama `restoring()` true — posisi baca chapter sedang dipulihkan — scroll
 * programatik TIDAK memicu apa pun: chapter yang dibuka lagi di tengah tidak
 * boleh langsung kehilangan judul/progresnya.
 *
 * Threshold ASIMETRIS: 24px untuk sembunyi (cepat saat scroll turun), 56px
 * untuk muncul (naik harus terasa disengaja → tidak kedip karena bounce).
 * Di dekat dasar dokumen, scroll naik kecil diabaikan (bounce pantulan).
 *
 * Akumulasi DISENGAJA, tapi patokan di-reset saat ARAH BERBALIK.
 *
 * Kenapa dua posisi, bukan satu:
 *   - `anchor`   : patokan akumulasi, dipakai memutuskan `visible`
 *   - `lastSeen` : posisi event sebelumnya, dipakai mendeteksi belok
 *
 * Versi lama hanya menyimpan satu patokan dan tidak memajukannya saat
 * `|d| < 40`. Akibatnya, dengan langkah 30–39 px (delta roda mouse/trackpad),
 * ambang efektif membengkak sampai 78 px, dan saat arah berbalik sisa delta
 * arah lama harus "dibayar" dulu sebelum arah baru diakui (dead zone).
 * Diukur empiris: langkah 39 px -> chrome baru sembunyi di 78 px (1,95x),
 * dan scroll naik 39 px butuh 78 px sebelum chrome muncul lagi.
 *
 * Memindahkan `anchor` ke atas early-return (fix naif) BUKAN solusinya: itu
 * membuat scroll halus tidak pernah bertindak sama sekali — dibuktikan di
 * `scripts/check-chrome-scroll-logic.ts` bagian E1/E2. Yang benar: akumulasi
 * searah diizinkan, patokan hanya di-reset ke TITIK BALIK saat arah berubah
 * (bagian E3–E9).
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import { isChromeToggleKey } from '../readerChromeKeys'

/** Fast hide when scrolling down; slower, intentional reveal when scrolling up. */
const HIDE_THRESHOLD_PX = 24
const SHOW_THRESHOLD_PX = 56
/** Ignore small upward bounces within this distance of the document bottom. */
const BOTTOM_BOUNCE_PX = 40

export interface ChromeControl {
  visible: boolean
  /** toggle manual (tap tengah / tombol 'H') */
  toggle: () => void
  /** paksa tampil — dipakai saat chapter berganti */
  show: () => void
}

export function useChromeOnScroll(
  restoring: () => boolean = () => false,
): ChromeControl {
  const [visible, setVisible] = useState(true)
  /** patokan akumulasi — dipakai memutuskan `visible` */
  const anchor = useRef(0)
  /** posisi event sebelumnya — dipakai mendeteksi pembalikan arah */
  const lastSeen = useRef(0)
  const dir = useRef(0)
  // callback disimpan di ref supaya listener tidak di-rebind tiap render
  // (pemanggil biasanya mengirim arrow function baru setiap kali)
  const restoringRef = useRef(restoring)
  restoringRef.current = restoring

  const show = useCallback(() => {
    // Manual reveal: a tiny subsequent scroll must not immediately reverse it.
    anchor.current = window.scrollY
    lastSeen.current = window.scrollY
    dir.current = 0
    setVisible(true)
  }, [])
  const toggle = useCallback(() => {
    // Manual toggle: resync so inertia/tiny scroll does not undo the tap.
    anchor.current = window.scrollY
    lastSeen.current = window.scrollY
    dir.current = 0
    setVisible((v) => !v)
  }, [])

  // Pemicu keyboard: 'H'/'h' toggle chrome. Abaikan kalau fokus sedang di
  // input/textarea/select/contenteditable atau elemen lain yang memakai tombol
  // itu (mis. dialog preferensi) — handler hanya jalan saat fokus di body /
  // area baca, jadi shortcut tidak mengganggu form.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isChromeToggleKey(e)) return
      const t = e.target as HTMLElement | null
      if (t?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) {
        return
      }
      toggle()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggle])

  useEffect(() => {
    anchor.current = window.scrollY
    lastSeen.current = window.scrollY
    dir.current = 0
    /**
     * Logika per-frame — badan ini murni (hanya membaca ref + window.scrollY),
     * jadi tetap bisa diuji numerik oleh `scripts/check-chrome-scroll-logic.ts`.
     */
    const onScroll = () => {
      if (restoringRef.current()) return
      const y = window.scrollY
      const move = y - lastSeen.current
      const moveDir = Math.sign(move)
      // arah berbalik: TITIK BALIK (posisi sebelumnya) jadi patokan baru,
      // supaya delta arah lama tidak perlu "dibayar" dulu
      if (moveDir !== 0 && dir.current !== 0 && moveDir !== dir.current) {
        anchor.current = lastSeen.current
      }
      if (moveDir !== 0) dir.current = moveDir
      lastSeen.current = y

      // di puncak halaman: selalu tampil (aman kalau user scroll turun kecil
      // lalu kembali ke y=0 tanpa mencapai SHOW_THRESHOLD_PX)
      if (y <= 0) {
        setVisible(true)
        anchor.current = 0
        dir.current = 0
        return
      }
      const d = y - anchor.current
      const threshold = d < 0 ? SHOW_THRESHOLD_PX : HIDE_THRESHOLD_PX
      if (Math.abs(d) < threshold) return
      // Near the bottom, an upward scroll is often the rubber-band bounce
      // after hitting the end of the chapter — do not reveal chrome for it.
      if (
        d < 0 &&
        y + window.innerHeight >=
          document.documentElement.scrollHeight - BOTTOM_BOUNCE_PX
      ) {
        anchor.current = y
        return
      }
      setVisible(d < 0)
      anchor.current = y
    }
    /**
     * rAF THROTTLE — satu evaluasi per frame, bukan satu per event.
     *
     * Event `scroll` datang jauh lebih sering dari 60×/detik (trackpad
     * presisi, momentum iOS): tanpa coalescing, tiap event membaca
     * `window.scrollY` (memaksa layout) dan memanggil `setVisible`, sehingga
     * scroll cepat justru memicu long task berulang — persis momen yang
     * paling terasa patah-patah. Sekarang event hanya "menitip" satu frame;
     * event berikutnya diabaikan sampai frame itu jalan, dan frame membaca
     * posisi TERBARU saat dieksekusi (bukan posisi saat event masuk), jadi
     * tidak ada gerakan yang hilang.
     */
    let rafId = 0
    const onScrollThrottled = () => {
      if (rafId) return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        onScroll()
      })
    }
    window.addEventListener('scroll', onScrollThrottled, { passive: true })
    return () => {
      // frame tertunda WAJIB dibatalkan: kalau tidak, callback menyentuh
      // setVisible setelah efek dilepas (unmount / chapter berganti).
      if (rafId) cancelAnimationFrame(rafId)
      window.removeEventListener('scroll', onScrollThrottled)
    }
  }, [])

  return { visible, toggle, show }
}
