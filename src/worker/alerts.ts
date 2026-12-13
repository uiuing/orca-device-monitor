// Desktop alerts: a host must be critical on two consecutive samples (or go offline) before it
// alerts, and each host then stays quiet for ten minutes.

import type { Sev } from '../shared/types.ts'

export const ALERT_COOLDOWN_MS = 10 * 60_000

export class AlertGate {
  private streak = new Map<string, number>()
  private last = new Map<string, number>()

  /** Feeds one observation; true when an alert should be shown now. */
  observe(hostId: string, sev: Sev, offline: boolean, now: number): boolean {
    const n = sev === 'crit' || offline ? (this.streak.get(hostId) ?? 0) + 1 : 0
    this.streak.set(hostId, n)
    if (n === 0) return false
    if (!offline && n < 2) return false
    const prev = this.last.get(hostId)
    if (prev != null && now - prev < ALERT_COOLDOWN_MS) return false
    this.last.set(hostId, now)
    return true
  }

  forget(hostId: string): void {
    this.streak.delete(hostId)
    this.last.delete(hostId)
  }
}
