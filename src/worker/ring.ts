// Fixed-capacity history per host, kept in the worker so a reopened panel draws its curves at
// once. Retains up to 6 hours (1500 points, covering full 6h at 15s cadence; <2.5 MB for 32 hosts).

import { downsamplePoints, pointsToColumns } from '../shared/history.ts'
import type { HistColumns, HistPoint } from '../shared/types.ts'

export const HISTORY_MS = 21_600_000
export const RING_CAP = 1500

export class Ring {
  private pts: HistPoint[] = []

  push(p: HistPoint): void {
    this.pts.push(p)
    const cut = p.t - HISTORY_MS
    let drop = 0
    while (drop < this.pts.length && this.pts[drop].t < cut) drop++
    if (this.pts.length - drop > RING_CAP) drop = this.pts.length - RING_CAP
    if (drop) this.pts.splice(0, drop)
  }

  all(): HistPoint[] {
    return this.pts.slice()
  }

  since(t: number): HistPoint[] {
    return this.pts.filter((p) => p.t > t)
  }

  columns(maxPoints?: number): HistColumns {
    return pointsToColumns(maxPoints != null ? downsamplePoints(this.pts, maxPoints) : this.pts)
  }

  columnsSince(t: number): HistColumns {
    return pointsToColumns(this.since(t))
  }

  get size(): number {
    return this.pts.length
  }
}
