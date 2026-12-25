// This machine on Windows 10/11. CPU, memory, uptime and drive capacity come from Node (os.*,
// fs.statfs) with no child process. Battery state, per-process CPU and adapter counters go
// through one warm PowerShell helper; nvidia-smi follows the hybrid-graphics rule so a laptop's
// discrete GPU is not woken on battery.

import { statfs } from 'node:fs/promises'
import { cpus, freemem, hostname, release, totalmem, uptime } from 'node:os'
import { defaultCaps, nodeArch } from '../caps.ts'
import { has } from '../exec.ts'
import { netRates, type NetCounter } from '../parsers/linux.ts'
import { parseWinBattery, parseWinProcs, windowsLabel, winProcRows, type WinProcSample } from '../parsers/win32.ts'
import { NvidiaGate, withGpuTemp } from './nvidia.ts'
import { OsCpu } from './os-cpu.ts'
import { PowerShellHelper } from './ps-helper.ts'
import type { BatteryInfo, DiskInfo, HostInfo, Metrics, PowerSource, ProcRow } from '../../shared/types.ts'
import type { LocalCollector, LocalSample, SampleOptions } from './local.ts'

const BATTERY_CMD =
  'Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus,EstimatedRunTime | ConvertTo-Json -Compress'
const PROCS_CMD = 'Get-Process | Select-Object Id,ProcessName,CPU,WorkingSet64,Path | ConvertTo-Json -Compress'
const NIC_CMD =
  "Get-NetAdapter -Physical | Where-Object Status -eq 'Up' | Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes | ConvertTo-Json -Compress"
const FIXED_DRIVES_CMD =
  "[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | Select-Object -ExpandProperty Name | ConvertTo-Json -Compress"
const STATFS_DRIVE_TIMEOUT_MS = 1500
const FIXED_DRIVES_CACHE_MS = 5 * 60_000

export function parseWinFixedDrives(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json.trim() || 'null')
    const list = (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []) as unknown[]
    return list
      .filter((d): d is string => typeof d === 'string' && /^[A-Za-z]:\\?$/.test(d.trim()))
      .map((d) => `${d.trim()[0].toUpperCase()}:\\`)
  } catch {
    return []
  }
}

export interface WinStatFsLike {
  blocks: number | bigint
  bsize: number | bigint
  bfree: number | bigint
  bavail: number | bigint
}

export async function statfsWithTimeout(
  drive: string,
  statfsFn: (path: string) => Promise<WinStatFsLike> = statfs,
  timeoutMs = STATFS_DRIVE_TIMEOUT_MS
): Promise<WinStatFsLike | null> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      statfsFn(drive),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
        timer.unref?.()
      })
    ])
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function parseWinNics(json: string): NetCounter[] {
  try {
    const v: unknown = JSON.parse(json.trim() || 'null')
    const list = (Array.isArray(v) ? v : v ? [v] : []) as { Name?: string; ReceivedBytes?: number; SentBytes?: number }[]
    return list.filter((n) => n.Name).map((n) => ({ iface: String(n.Name), rx: Number(n.ReceivedBytes ?? 0), tx: Number(n.SentBytes ?? 0) }))
  } catch {
    return []
  }
}

export class WindowsLocal implements LocalCollector {
  readonly os = 'win32' as const
  private cpu = new OsCpu()
  private ps = new PowerShellHelper()
  private nvidia = new NvidiaGate()
  private info: HostInfo | null = null
  private power: { at: number; battery: BatteryInfo | null; ac: boolean } | null = null
  private disks: { at: number; list: DiskInfo[] } | null = null
  private fixedDrives: { at: number; list: string[] } | null = null
  private prevNet: { at: number; list: NetCounter[] } | null = null
  private prevProcs: { at: number; list: WinProcSample[] } | null = null
  private hasNvidia: boolean | null = null

  resetDeltas(): void {
    this.cpu.reset()
    this.prevNet = null
    this.prevProcs = null
  }

  async rediscover(): Promise<void> {
    this.power = null
    this.disks = null
    this.fixedDrives = null
  }

  private hostInfo(): HostInfo {
    if (!this.info) {
      const list = cpus()
      this.info = { osLabel: windowsLabel(release()), cpuModel: list[0]?.model?.trim() ?? '', cores: list.length || 1, hostname: hostname() }
    }
    return this.info
  }

  private async readPower(now: number) {
    // Desktop without battery re-checks every 300s; laptops every 60s (> PowerShellHelper's 45s idle timeout
    // so powershell.exe actually exits and releases 50–80 MB RAM when only battery checks are running).
    const maxAge = this.power && !this.power.battery ? 300_000 : 60_000
    if (this.power && now - this.power.at < maxAge) return this.power
    const out = await this.ps.query(BATTERY_CMD)
    if (out != null) this.power = { at: now, ...parseWinBattery(out) }
    return this.power ?? { at: now, battery: null, ac: true }
  }

  async readPowerOnly(now = Date.now()): Promise<{ source: PowerSource; pct: number | null }> {
    const pw = await this.readPower(now)
    const b = pw.battery
    const source: PowerSource = !b || pw.ac ? 'ac' : b.lowPower || b.pct <= 20 ? 'low' : 'battery'
    return { source, pct: b?.pct ?? null }
  }

  private async getFixedDrives(now: number): Promise<string[]> {
    if (this.fixedDrives && now - this.fixedDrives.at < FIXED_DRIVES_CACHE_MS) return this.fixedDrives.list
    const out = await this.ps.query(FIXED_DRIVES_CMD, 4000)
    const parsed = out != null ? parseWinFixedDrives(out) : []
    if (parsed.length) {
      this.fixedDrives = { at: now, list: parsed }
      return parsed
    }
    // fix(win32): avoid blocking the libuv pool on disconnected mapped drives.
    const drive = process.env.SystemDrive
    return [drive && /^[A-Za-z]:$/.test(drive) ? `${drive}\\` : 'C:\\']
  }

  private async readDisks(now: number, maxAgeSec: number): Promise<DiskInfo[]> {
    if (this.disks && now - this.disks.at < maxAgeSec * 1000) return this.disks.list
    const letters = await this.getFixedDrives(now)
    const results = await Promise.all(
      letters.map(async (d): Promise<DiskInfo | null> => {
        const s = await statfsWithTimeout(d)
        if (!s) return null
        const size = Number(s.blocks) * Number(s.bsize)
        if (!size) return null
        const avail = Number(s.bavail) * Number(s.bsize)
        return {
          mount: d.slice(0, 2),
          fs: 'ntfs',
          dev: d.slice(0, 2),
          sizeBytes: size,
          usedBytes: size - Number(s.bfree) * Number(s.bsize),
          availBytes: avail
        }
      })
    )
    const list = results.filter((x): x is DiskInfo => x != null)
    this.disks = { at: now, list }
    return list
  }

  async sample(o: SampleOptions): Promise<LocalSample> {
    const now = o.now ?? Date.now()
    const info = this.hostInfo()
    const c = await this.cpu.sampleWithFastFirst(250)
    const total = totalmem()
    const pw = await this.readPower(now)
    const b = pw.battery
    const source: PowerSource = !b || pw.ac ? 'ac' : b.lowPower || b.pct <= 20 ? 'low' : 'battery'
    const disks = await this.readDisks(now, o.diskMaxAgeSec)
    let nics: LocalSample['nics'] = []
    if (o.panelOpen && o.wantNetwork) {
      const out = await this.ps.query(NIC_CMD)
      if (out != null) {
        const list = parseWinNics(out)
        if (this.prevNet) nics = netRates(this.prevNet.list, list, (now - this.prevNet.at) / 1000)
        this.prevNet = { at: now, list }
      }
    }
    if (this.hasNvidia == null) this.hasNvidia = await has('nvidia-smi')
    const hybrid = this.hasNvidia && !!b
    const dgpuAllowedNow = o.dgpuAllowed && !(hybrid && o.blockDgpuOnBattery !== false && source !== 'ac')
    const gpu = this.hasNvidia ? await this.nvidia.read(now, hybrid, dgpuAllowedNow, o.dgpuOnce) : null
    const metrics: Metrics = {
      at: now,
      cpu: c ? c.pct : null,
      cores: c ? c.cores : null,
      cpuSplit: c ? { user: c.user, sys: c.sys, iowait: 0 } : null,
      load: null,
      mem: { totalBytes: total, usedBytes: total - freemem(), cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
      temps: withGpuTemp([], gpu),
      disks,
      virtualFiltered: 0,
      gpu,
      battery: pw.battery,
      net: nics[0] ? { rxBps: nics[0].rxBps, txBps: nics[0].txBps, iface: nics[0].iface } : null,
      io: null,
      rttMs: null,
      uptimeSec: uptime()
    }
    return {
      metrics,
      info,
      caps: {
        ...defaultCaps('local'),
        os: 'win32',
        arch: nodeArch(process.arch),
        shellFlavor: 'win-native',
        thermalSource: gpu?.tempC != null ? 'nvidia' : 'none',
        gpuSource: this.hasNvidia ? 'nvidia' : 'none',
        hasBattery: !!b,
        hasHybridDgpu: hybrid
      },
      power: { source, pct: b?.pct ?? null },
      nics
    }
  }

  async procs(): Promise<ProcRow[]> {
    const out = await this.ps.query(PROCS_CMD, 8000)
    if (out == null) return []
    const now = Date.now()
    const list = parseWinProcs(out)
    const prev = this.prevProcs
    this.prevProcs = { at: now, list }
    return winProcRows(prev?.list ?? [], list, prev ? (now - prev.at) / 1000 : 0, this.hostInfo().cores)
  }

  async close(): Promise<void> {
    await this.ps.close()
  }
}
