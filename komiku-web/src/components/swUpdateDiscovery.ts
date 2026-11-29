export const SW_UPDATE_DISCOVERY_INTERVAL_MS = 60_000

export class SwUpdateDiscovery {
  private lastRunAt: number | undefined

  private readonly now: () => number
  private readonly update: () => void
  private readonly intervalMs: number

  constructor(
    now: () => number = () => Date.now(),
    update: () => void = () => {},
    intervalMs: number = SW_UPDATE_DISCOVERY_INTERVAL_MS,
  ) {
    this.now = now
    this.update = update
    this.intervalMs = intervalMs
  }

  trigger(_reason: 'initial' | 'focus' | 'visibility' | 'location'): boolean {
    const now = this.now()
    if (this.lastRunAt !== undefined && now - this.lastRunAt < this.intervalMs) {
      return false
    }
    this.lastRunAt = now
    this.update()
    return true
  }
}
