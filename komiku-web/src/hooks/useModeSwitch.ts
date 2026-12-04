import { useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { useProgress, type ProgressEntry } from './useProgress'
import { useMarathonMemory } from './useMarathonMemory'
import { marathonHref, readerHref } from '../readerSource'
import { showToast } from '../components/Toast'

/**
 * useModeSwitch.ts — perpindahan mode reader ↔ marathon (K5).
 *
 * Memusatkan side-effect "tulis posisi ke store yang benar, lalu navigate"
 * yang sebelumnya berdiri inline di 4 tempat. Hook ini tahu store & href mana
 * yang benar per arah; pemanggil cukup menyuplai payload posisi.
 *
 * Query `?source=` & `?queue=` dari URL aktif ikut dibawa supaya filter sumber
 * dan antrean update tidak hilang saat berpindah mode.
 */

export interface MarathonSeed {
  chapterKey: string
  seriesKey: string
  activeKey: string
  pageId: string
  offsetRatio: number
  blocks: number
  chapterIdx: number
}

/** Hanya param yang relevan untuk sesi baca yang dibawa lintas mode. */
function preservedSearch(): string {
  if (typeof window === 'undefined') return ''
  const from = new URLSearchParams(window.location.search)
  const next = new URLSearchParams()
  for (const key of ['source', 'queue'] as const) {
    const value = from.get(key)
    if (value !== null) next.set(key, value)
  }
  const query = next.toString()
  return query ? `?${query}` : ''
}

export function useModeSwitch(
  chapterId: string,
  targetBlock?: { chapterId: string } | null,
) {
  const navigate = useNavigate()
  const { save } = useProgress()
  const { save: saveMarathon } = useMarathonMemory()

  const gotoMarathon = useCallback(
    (seed?: MarathonSeed) => {
      if (seed) saveMarathon(seed)
      navigate(`${marathonHref(chapterId)}${preservedSearch()}`)
      showToast('Mode Maraton aktif')
    },
    [chapterId, saveMarathon, navigate],
  )

  const gotoReader = useCallback(
    (prog?: Omit<ProgressEntry, 'at'>, chapterIdOverride?: string) => {
      if (prog) save(prog)
      navigate(
        `${readerHref(chapterIdOverride ?? targetBlock?.chapterId ?? chapterId)}${preservedSearch()}`,
      )
      showToast('Kembali ke Reader biasa')
    },
    [chapterId, targetBlock, save, navigate],
  )

  return { gotoMarathon, gotoReader }
}
