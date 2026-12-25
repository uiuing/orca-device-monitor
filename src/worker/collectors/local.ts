// The local collector contract, and the factory that picks one for this platform.

import { has, run } from '../exec.ts'
import { parseBusyboxTop, parsePs } from '../parsers/tools.ts'
import type { HostCapabilities, HostInfo, Metrics, PowerSource, ProcRow } from '../../shared/types.ts'
import type { NetRate } from '../parsers/linux.ts'

export interface SampleOptions {
  now?: number
  /** Polling a hybrid dGPU is allowed right now. */
  dgpuAllowed: boolean
  /** Take one manual dGPU reading even though polling is paused. */
  dgpuOnce: boolean
  /** Skip dGPU polling immediately when the machine is running on battery. */
  blockDgpuOnBattery?: boolean
  /** Re-read disk capacity when the cached value is older than this. */
  diskMaxAgeSec: number
  /** The panel is open (enables the per-tick extras such as network rates on macOS). */
  panelOpen: boolean
  /** Network rates are shown. */
  wantNetwork: boolean
  /** Read temperature sensors this tick (false skips background Python/SMC probes when no UI consumes temps). Defaults to true. */
  wantTemps?: boolean
  /** Read all sensors including board/ACPI/IOHID details (when Sensors diagnostics view is open). Defaults to false. */
  wantAllSensors?: boolean
}

export interface LocalSample {
  metrics: Metrics
  info: HostInfo
  caps: HostCapabilities
  power: { source: PowerSource; pct: number | null }
  nics: NetRate[]
}

export interface LocalCollector {
  readonly os: 'linux' | 'darwin' | 'win32'
  sample(o: SampleOptions): Promise<LocalSample>
  /** Lightweight AC/battery state read when full local sampling is paused. */
  readPowerOnly?(now?: number): Promise<{ source: PowerSource; pct: number | null }>
  /** Top processes by CPU (diagnostics, on demand only). */
  procs(): Promise<ProcRow[]>
  resetDeltas(): void
  rediscover(): Promise<void>
  close(): Promise<void>
}

export async function createLocalCollector(platform = process.platform): Promise<LocalCollector> {
  if (platform === 'darwin') {
    const { DarwinLocal } = await import('./local-darwin.ts')
    return new DarwinLocal()
  }
  if (platform === 'win32') {
    const { WindowsLocal } = await import('./local-win32.ts')
    return new WindowsLocal()
  }
  const { LinuxLocal } = await import('./local-linux.ts')
  return new LinuxLocal()
}

/** Top processes on macOS and Linux through ps, falling back to BusyBox top. */
export async function posixProcs(): Promise<ProcRow[]> {
  const r = await run('ps', [process.platform === 'darwin' ? '-axo' : '-eo', 'pid=,pcpu=,rss=,args='], { timeoutMs: 4000 })
  const rows = r.code === 0 ? parsePs(r.stdout) : []
  if (rows.length || process.platform === 'darwin' || !(await has('top'))) return rows
  return parseBusyboxTop((await run('top', ['-bn1'], { timeoutMs: 4000 })).stdout)
}
