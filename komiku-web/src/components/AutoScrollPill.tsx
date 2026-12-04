import { IconBolt, IconXmark } from '../icons'

interface AutoScrollPillProps {
  active: boolean
  paused?: boolean
  /** 1 = Pelan, 2 = Cepat (lihat SPEED_PERTAMA / SPEED_KEDUA). */
  speed: number
  onTogglePause: () => void
  onCycleSpeed: () => void
  onStop: () => void
  /** true saat footer/chrome terlihat — pill naik supaya tidak menimpa nav. */
  chromeVisible?: boolean
}

/**
 * Putar Otomatis — floating pill ringkas di kanan bawah, di atas footer.
 * Dirender hanya saat `active` (pengaturan autoScroll menyala) supaya tidak
 * mengambil ruang saat tidak dipakai. Semua tombol 40px, punya aria-label,
 * dan mengikuti safe-area inset; posisi naik saat chrome footer terlihat.
 */
export default function AutoScrollPill({
  active,
  paused = false,
  speed,
  onTogglePause,
  onCycleSpeed,
  onStop,
  chromeVisible = false,
}: AutoScrollPillProps) {
  if (!active) return null
  return (
    <div
      className={`reader-auto-pill pointer-events-auto fixed right-[max(0.75rem,env(safe-area-inset-right))] z-20 flex items-center gap-0.5 rounded-full border border-white/20 bg-black/80 p-1 text-white shadow-lg backdrop-blur-md ${
        chromeVisible ? 'reader-auto-pill--raised' : ''
      }`}
      role="group"
      aria-label="Kontrol putar otomatis"
    >
      <button
        type="button"
        onClick={onTogglePause}
        aria-label={paused ? 'Lanjutkan putar otomatis' : 'Jeda putar otomatis'}
        aria-pressed={!paused}
        className="grid min-h-10 min-w-10 place-items-center rounded-full transition-colors duration-[var(--dur-press)] active:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
      >
        {paused ? (
          <IconPlay className="size-4" aria-hidden="true" />
        ) : (
          <IconPause className="size-4" aria-hidden="true" />
        )}
      </button>
      <button
        type="button"
        onClick={onCycleSpeed}
        aria-label={`Kecepatan putar otomatis: ${speed === 1 ? 'Pertama' : 'Kedua'} — ketuk untuk mengganti`}
        className="flex min-h-10 min-w-10 items-center justify-center gap-0.5 rounded-full px-1 text-[11px] font-bold transition-colors duration-[var(--dur-press)] active:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
      >
        <IconBolt className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{speed === 1 ? 'I' : 'II'}</span>
      </button>
      <button
        type="button"
        onClick={onStop}
        aria-label="Hentikan putar otomatis"
        className="grid min-h-10 min-w-10 place-items-center rounded-full text-white/70 transition-colors duration-[var(--dur-press)] active:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
      >
        <IconXmark className="size-4" aria-hidden="true" />
      </button>
    </div>
  )
}

/** Ikon putar/jeda inline supaya icons.tsx (ikon APK asli) tak diubah. */
function IconPlay({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <path d="M8 5.5v13l11-6.5z" />
    </svg>
  )
}

function IconPause({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />
    </svg>
  )
}
