import { useCallback, useEffect, useState } from 'react'
import { api, unifiedApi } from '../api'
import { parseUnifiedKey } from '../readerSource'
import { sortByChapterNumber } from '../chapterOrder'
import type { Chapter } from '../types'

/**
 * Daftar chapter yang bisa dipilih dari dalam reader.
 *
 * Dua flow, satu bentuk output:
 *   - unified : kunci chapter "handle:number" (mis. "komiku:1284:121")
 *   - legacy  : kunci chapter = id numerik komiku (mis. "6427")
 * `key` dipakai langsung oleh readerHref()/marathonHref() sehingga sheet
 * tidak pernah perlu tahu bentuk URL per flow.
 */
export interface PickableChapter {
  /** kunci chapter — feed ke readerHref()/marathonHref() */
  key: string
  /** nomor chapter (string: "1195", "1.5", "extra-9") */
  number: string
  /** sumber/channel chapter (unified) — dipakai label edisi, bukan link */
  source?: string | null
  /** judul chapter */
  title: string
}

export interface PickableChaptersState {
  chapters: PickableChapter[]
  loading: boolean
  error: string | null
  /** sumber yang masih di-merge server (respons parsial). */
  pending: string[]
  /** sumber yang gagal diambil server. */
  failed: string[]
  /** Muat ulang daftar chapter (dipakai tombol "Coba lagi" saat error). */
  retry: () => void
}

export interface PickableChaptersInput {
  /** sheet sedang dibuka? (false = jangan fetch) */
  enabled: boolean
  /** kunci chapter yang sedang dibaca — juga penentu flow */
  chapterKey: string | null
  /** id manga legacy (angka) — dipakai kalau flow unified tidak terdeteksi */
  legacySeriesId: number | null
}

/**
 * Ambil daftar chapter sebuah series.
 *
 * `chapterKey` menentukan flow: kalau bisa di-parse sebagai unified
 * (mengandung ':') → endpoint unified `/api/unified/series/{handle}`;
 * kalau tidak → flow legacy komiku `/api/series/{id}` (butuh id manga).
 *
 * Fetch baru jalan saat `enabled` true (sheet dibuka) — daftar chapter
 * tidak perlu ikut terunduh tiap kali chapter dibuka.
 */
export function usePickableChapters({
  enabled,
  chapterKey,
  legacySeriesId,
}: PickableChaptersInput): PickableChaptersState {
  /**
   * Satu state "hasil per permintaan", di-key dengan kombinasi input.
   *
   * Kenapa bukan tiga state terpisah (chapters/loading/error): dengan state
   * terpisah ada frame di mana `loading` masih false sementara `chapters`
   * sudah dikosongkan — sheet sempat menampilkan "Belum ada chapter di series
   * ini." padahal fetch baru saja dimulai. Dengan state ber-key, loading/error
   * SELALU cocok dengan daftar yang sedang ditampilkan.
   */
  const sig = enabled && chapterKey ? `${chapterKey}|${legacySeriesId ?? ''}` : ''
  const [result, setResult] = useState<{
    sig: string
    chapters: PickableChapter[]
    error: string | null
    pending: string[]
    failed: string[]
  } | null>(null)

  const [attempt, setAttempt] = useState(0)
  // Hapus hasil lama SEBELUM memicu fetch baru: kalau tidak, `error` lama
  // masih aktif pada render berikutnya dan tombol Coba lagi tampak tidak
  // melakukan apa-apa sampai respons selesai.
  const retry = useCallback(() => {
    setResult(null)
    setAttempt((n) => n + 1)
  }, [])

  useEffect(() => {
    if (!sig || !chapterKey) return
    const ctrl = new AbortController()
    const unified = parseUnifiedKey(chapterKey)

    const job = unified
      ? unifiedApi.series(unified.handle, ctrl.signal).then((r) => ({
          chapters: (r.chapters ?? []).map((c) => ({
            key: `${c.handle || unified.handle}:${c.number}`,
            number: c.number,
            source: c.source || (c.handle || unified.handle).split(':')[0],
            title: c.title || `Chapter ${c.number}`,
          })),
          pending: r.pending ?? [],
          failed: r.failed_sources ?? [],
        }))
      : legacySeriesId != null
        ? api.series(legacySeriesId, ctrl.signal).then((r) => ({
            chapters: (r.chapters ?? []).map((c) => ({
              key: String(c.id),
              number: legacyNumber(c),
              title: c.name,
            })),
            pending: [] as string[],
            failed: [] as string[],
          }))
        : Promise.resolve({ chapters: [] as PickableChapter[], pending: [], failed: [] })

    job
      .then(({ chapters: list, pending, failed }) => {
        // request sudah dibatalkan (sheet ditutup / chapter berganti) →
        // jangan timpa hasil permintaan yang lebih baru.
        if (ctrl.signal.aborted) return
        setResult({ sig, chapters: sortAscending(list), error: null, pending, failed })
      })
      .catch((e: Error) => {
        if (e.name === 'AbortError' || ctrl.signal.aborted) return
        setResult({ sig, chapters: [], error: e.message, pending: [], failed: [] })
      })

    return () => ctrl.abort()
  }, [sig, chapterKey, legacySeriesId, attempt])

  // hasil basi (sig lama) dianggap "belum ada" → loading, bukan daftar lama.
  const active = result && result.sig === sig ? result : null
  return {
    chapters: active?.chapters ?? [],
    loading: sig !== '' && active === null,
    error: active?.error ?? null,
    pending: active?.pending ?? [],
    failed: active?.failed ?? [],
    retry,
  }
}

/** Nomor chapter legacy: field `number` kalau ada, else parse dari nama. */
function legacyNumber(c: Chapter): string {
  if (c.number != null && String(c.number).trim() !== '') return String(c.number).trim()
  const m = /chapter\s*([0-9]+(?:[._][0-9]+)?)/i.exec(c.name ?? '')
  return m ? m[1] : ''
}

/**
 * Urutan baca: nomor kecil → besar. Chapter TANPA nomor (number kosong,
 * mis. "Bonus"/"Extra") diTaruh di AKHIR — bukan di awal.
 *
 * Jebakan: `Number('')` adalah 0 dan `Number.isFinite(0)` true, jadi
 * naive-sort menganggap chapter tanpa nomor sebagai "chapter 0" dan
 * menaruhnya di paling atas daftar — jelas salah.
 */
function sortAscending(list: PickableChapter[]): PickableChapter[] {
  return sortByChapterNumber(list, (c) => c.number, 'lama')
}
