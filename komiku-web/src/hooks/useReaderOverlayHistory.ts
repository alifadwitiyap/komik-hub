import { useCallback, useEffect, useRef } from 'react'

type OverlayKind = 'menu' | 'settings' | 'chapter'

/**
 * Layer Back history untuk panel reader: saat panel aktif, Back pertama
 * menutup panel (popstate kita yang konsumsi), bukan keluar dari reader.
 * Escape/Tutup sudah mengembalikan fokus di masing-masing komponen.
 *
 * Satu entri history hanya didorong sekali per siklus buka (null -> non-null).
 * Pindah panel (menu -> settings -> chapter) TIDAK menambah entri. Penutupan
 * programatik memanggil `history.back()` supaya entri benar-benar hilang;
 * popstate yang dihasilkannya diabaikan (flag `ignoringPopRef`) agar close()
 * tidak dipanggil dua kali.
 *
 * NAVIGASI: `<Link replace>` menimpa entri overlay dengan URL chapter baru.
 * Memanggil `history.back()` di jalur itu akan mempop entri tersebut dan
 * kembali ke chapter LAMA (bug "Pilih Chapter tidak pindah"). `dismissForNavigation`
 * menutup panel dan menghapus flag history TANPA back() — dipakai hanya saat
 * aksi memang berpindah halaman/mengganti URL. Tutup, Escape dan backdrop tetap
 * memakai `dismiss()` agar entri overlay benar-benar dikeluarkan dari stack.
 */
export function useReaderOverlayHistory(
  active: OverlayKind | null,
  close: () => void,
) {
  const closeRef = useRef(close)
  closeRef.current = close
  const activeRef = useRef(active)
  activeRef.current = active

  /** Apakah entri buatan kita masih berada di stack history. */
  const pushedRef = useRef(false)
  /** Menandai popstate buatan dari history.back() kita sendiri. */
  const ignoringPopRef = useRef(false)

  /** Tutup state overlay. Dipakai dua jalur dismiss di bawah. */
  const closeOverlay = useCallback(() => {
    if (!activeRef.current) return
    activeRef.current = null
    closeRef.current()
  }, [])

  const dismiss = useCallback(() => {
    if (!activeRef.current) return
    closeOverlay()
    if (pushedRef.current) {
      pushedRef.current = false
      ignoringPopRef.current = true
      window.history.back()
    }
  }, [closeOverlay])

  /**
   * Tutup overlay untuk navigasi (chapter picker, source swap, aksi home).
   * Entri history sudah ditimpa / akan diganti navigate(), jangan di-back().
   */
  const dismissForNavigation = useCallback(() => {
    closeOverlay()
    pushedRef.current = false
  }, [closeOverlay])

  useEffect(() => {
    if (!active) return
    if (!pushedRef.current) {
      // Mengembalikan dari back() sebelumnya: popstate nyata sudah membersihkan
      // entri lama, jadi flag jangan ikut ke siklus panel yang baru dibuka.
      ignoringPopRef.current = false
      window.history.pushState({ komikHubOverlay: active }, '')
      pushedRef.current = true
    } else if (
      (window.history.state as { komikHubOverlay?: OverlayKind } | null)?.komikHubOverlay !==
      active
    ) {
      // Panel berganti (menu -> settings) — perbarui state tanpa push.
      window.history.replaceState({ komikHubOverlay: active }, '')
    }

    const onPop = () => {
      if (ignoringPopRef.current) {
        ignoringPopRef.current = false
        return
      }
      if (!activeRef.current) return
      activeRef.current = null
      pushedRef.current = false
      closeRef.current()
    }
    window.addEventListener('popstate', onPop)
    return () => {
      window.removeEventListener('popstate', onPop)
      // Kalau popstate buatan kita tidak pernah sampai (listener dilepas lebih
      // dulu), jangan biarkan flag menggantung ke siklus panel berikutnya.
      if (!activeRef.current) ignoringPopRef.current = false
    }
  }, [active, dismiss])

  return { dismiss, dismissForNavigation }
}
