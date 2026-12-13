// CPU usage from Node's os.cpus() tick counters: zero child processes on every platform.

import { cpus, type CpuInfo } from 'node:os'

type Ticks = CpuInfo['times']

const sum = (t: Ticks) => t.user + t.nice + t.sys + t.idle + t.irq

export interface CpuSample {
  pct: number
  cores: number[]
  user: number
  sys: number
}

export class OsCpu {
  private prev: Ticks[] | null = null

  reset(): void {
    this.prev = null
  }

  /** Total and per-core usage since the last call; null on the first call. */
  sample(): CpuSample | null {
    const cur = cpus().map((c) => c.times)
    const prev = this.prev
    this.prev = cur
    if (!prev || prev.length !== cur.length) return null
    let all = 0, idle = 0, user = 0, sys = 0
    const cores: number[] = []
    for (let i = 0; i < cur.length; i++) {
      const a = sum(cur[i]) - sum(prev[i])
      const id = cur[i].idle - prev[i].idle
      if (a <= 0) {
        cores.push(0)
        continue
      }
      all += a
      idle += id
      user += cur[i].user + cur[i].nice - prev[i].user - prev[i].nice
      sys += cur[i].sys + cur[i].irq - prev[i].sys - prev[i].irq
      cores.push(Math.max(0, Math.min(100, (1 - id / a) * 100)))
    }
    if (all <= 0) return null
    return { pct: Math.max(0, Math.min(100, (1 - idle / all) * 100)), cores, user: (user / all) * 100, sys: (sys / all) * 100 }
  }

  /** Takes a lightweight initial delta on tick 1 so real CPU% is ready immediately. */
  async sampleWithFastFirst(delayMs = 250): Promise<CpuSample | null> {
    const first = this.sample()
    if (first != null || delayMs <= 0) return first
    await new Promise((r) => setTimeout(r, delayMs))
    return this.sample()
  }
}
