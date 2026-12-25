// nvidia-smi polling under the hybrid-graphics rule: on a laptop (a battery is present) the
// discrete GPU is only queried while the power policy allows it, because every query wakes the
// GPU. While paused, a manual one-shot reading stays visible with its timestamp.

import { run, type ExecOptions, type ExecResult } from '../exec.ts'
import { NVIDIA_QUERY, parseNvidiaSmi } from '../parsers/tools.ts'
import type { GpuInfo, TempReading } from '../../shared/types.ts'

export type NvidiaExec = (cmd: string, args: string[], o: ExecOptions) => Promise<ExecResult>

export class NvidiaGate {
  private cache: GpuInfo | null = null
  private oneShot: { at: number; gpu: GpuInfo } | null = null
  private readonly exec: NvidiaExec

  constructor(exec: NvidiaExec = run) {
    this.exec = exec
  }

  /**
   * @param hybrid whether the machine has a battery (switchable/hybrid dGPU)
   * @param allowed polling is allowed by the current power policy
   * @param once take one manual reading now
   */
  async read(now: number, hybrid: boolean, allowed: boolean, once: boolean): Promise<GpuInfo | null> {
    // Only pause automatic polling on hybrid laptops; desktops/servers always poll at the active cadence.
    const auto = !hybrid || allowed
    let fresh: GpuInfo | null = null
    if (auto || once) {
      const r = await this.exec('nvidia-smi', NVIDIA_QUERY.split(' '), { timeoutMs: 2500 })
      if (r.code === 0) {
        fresh = parseNvidiaSmi(r.stdout)
        if (fresh) this.cache = fresh
      }
    }
    if (auto) {
      this.oneShot = null
      return this.cache ? { ...this.cache, paused: false, oneShotAt: null } : null
    }
    if (once && fresh) this.oneShot = { at: now, gpu: fresh }
    return this.oneShot
      ? { ...this.oneShot.gpu, paused: true, oneShotAt: this.oneShot.at }
      : { kind: 'nvidia', name: this.cache?.name ?? 'NVIDIA GPU', util: null, paused: true, oneShotAt: null }
  }
}

/** Puts a live NVIDIA reading into the temperature list, replacing any other GPU sensor. */
export function withGpuTemp(temps: TempReading[], gpu: GpuInfo | null): TempReading[] {
  if (gpu?.kind !== 'nvidia' || gpu.tempC == null || (gpu.paused && !gpu.oneShotAt)) return temps
  return [...temps.filter((t) => t.src !== 'gpu'), { src: 'gpu', label: gpu.name, c: gpu.tempC }]
}
