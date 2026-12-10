/**
 * Sticky mini-bar "Lanjut baca" untuk beranda (muncul setelah >1 viewport).
 *
 * Dipisah dari Home.tsx supaya hook `useMarathonMemory` (chunk ~15 KB) tidak
 * masuk initial bundle: komponen ini di-React.lazy() hanya saat deepScroll.
 * Sumber data identik dengan ContinueReading: progres tersimpan (useProgress)
 * dipasangkan dengan riwayat rak (rakStore.listHistory) lewat
 * resolveResumeTarget; entri progres tanpa entri rak tidak jadi target.
 */
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { chapterNumberFromKey } from './ContinueReading'
import { useProgress } from '../hooks/useProgress'
import { useMarathonMemory } from '../hooks/useMarathonMemory'
import { resolveResumeTarget } from '../progressResume'
import * as rakStore from '../rakStore'

export default function HomeResumeBar({ deepScroll }: { deepScroll: boolean }) {
  const { recent } = useProgress()
  const marathon = useMarathonMemory()
  const [rakHistory, setRakHistory] = useState(() => rakStore.listHistory())
  useEffect(() => {
    const onRak = () => setRakHistory(rakStore.listHistory())
    window.addEventListener('rak-change', onRak)
    return () => window.removeEventListener('rak-change', onRak)
  }, [])
  const resume = useMemo(() => {
    const byHandle = new Map<string, rakStore.HistoryEntry>()
    const byTitleKey = new Map<string, rakStore.HistoryEntry>()
    for (const e of rakHistory) {
      byHandle.set(String(e.handle), e)
      const numeric = String(e.handle).split(':').pop()
      if (numeric) byHandle.set(numeric, e)
      const tk = String(e.title_key).trim()
      if (tk) byTitleKey.set(tk, e)
    }
    for (const p of recent) {
      const entry =
        byHandle.get(String(p.handle ?? '')) ??
        byHandle.get(String(p.seriesId)) ??
        (p.titleKey ? byTitleKey.get(String(p.titleKey).trim()) : undefined)
      if (!entry) continue
      const target = resolveResumeTarget(p, marathon.forHandle(entry.handle))
      if (!target) continue
      return {
        href: target.href,
        number: chapterNumberFromKey(target.chapterId) || entry.last_chapter,
        title: p.seriesTitle ?? entry.title,
      }
    }
    return null
  }, [recent, rakHistory, marathon])
  // Dismiss diingat per target href (tanpa effect): target ganti muncul lagi.
  const [dismissedHref, setDismissedHref] = useState<string | null>(null)

  if (!resume || !deepScroll || resume.href === dismissedHref) return null
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-30 flex justify-center px-4">
      <div className="kh-toast-enter pointer-events-auto flex items-center gap-1 rounded-full border border-ink-700 bg-ink-900/95 p-1 shadow-lg shadow-black/30 backdrop-blur-[16px]">
        <Link
          to={resume.href}
          aria-label={`Lanjut baca ${resume.title}, Ch. ${resume.number}`}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-brand-amber px-4 text-[13px] font-bold text-white transition-[transform,background-color] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber focus-visible:ring-offset-2 active:scale-[0.97] motion-reduce:transition-none"
        >
          Lanjut Ch. {resume.number} <span aria-hidden="true">→</span>
        </Link>
        <button
          type="button"
          aria-label="Tutup bilah lanjut baca"
          onClick={() => setDismissedHref(resume.href)}
          className="grid min-h-11 min-w-11 place-items-center rounded-full text-ink-300 transition-colors duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-amber active:scale-[0.97] motion-reduce:transition-none"
        >
          <span aria-hidden="true" className="text-[16px] leading-none">
            ×
          </span>
        </button>
      </div>
    </div>
  )
}
