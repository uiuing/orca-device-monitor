// Compact columnar history encoding and uniform downsampling shared by worker and panel.

import type { HistColumns, HistPoint } from './types.ts'

export function emptyHistColumns(): HistColumns {
  return { t: [], cpu: [], mem: [], gpu: [], temp: [], net: [], rtt: [] }
}

/** Converts row-oriented history points into a compact columnar wire struct. */
export function pointsToColumns(pts: readonly HistPoint[]): HistColumns {
  const n = pts.length
  const t = new Array<number>(n)
  const cpu = new Array<number | null>(n)
  const mem = new Array<number | null>(n)
  const gpu = new Array<number | null>(n)
  const temp = new Array<number | null>(n)
  const net = new Array<number | null>(n)
  const rtt = new Array<number | null>(n)
  for (let i = 0; i < n; i++) {
    const p = pts[i]
    t[i] = p.t
    cpu[i] = p.cpu
    mem[i] = p.mem
    gpu[i] = p.gpu
    temp[i] = p.temp
    net[i] = p.net
    rtt[i] = p.rtt
  }
  return { t, cpu, mem, gpu, temp, net, rtt }
}

/** Decodes a columnar wire struct into row-oriented history points for panel rendering. */
export function columnsToPoints(cols: HistColumns | null | undefined): HistPoint[] {
  if (!cols || !Array.isArray(cols.t)) return []
  const n = cols.t.length
  const out = new Array<HistPoint>(n)
  for (let i = 0; i < n; i++) {
    out[i] = {
      t: cols.t[i],
      cpu: cols.cpu?.[i] ?? null,
      mem: cols.mem?.[i] ?? null,
      gpu: cols.gpu?.[i] ?? null,
      temp: cols.temp?.[i] ?? null,
      net: cols.net?.[i] ?? null,
      rtt: cols.rtt?.[i] ?? null
    }
  }
  return out
}

/**
 * Uniformly downsamples a history series to at most `maxPoints` points, always preserving
 * the first and last point so time bounds and latest readings stay exact.
 */
export function downsamplePoints(pts: readonly HistPoint[], maxPoints: number): HistPoint[] {
  if (maxPoints <= 0) return []
  if (pts.length <= maxPoints) return pts.slice()
  if (maxPoints === 1) return [pts[pts.length - 1]]
  const out = new Array<HistPoint>(maxPoints)
  const lastIdx = pts.length - 1
  const step = lastIdx / (maxPoints - 1)
  for (let i = 0; i < maxPoints; i++) {
    const idx = i === maxPoints - 1 ? lastIdx : Math.round(i * step)
    out[i] = pts[idx]
  }
  return out
}
