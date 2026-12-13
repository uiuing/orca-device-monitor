// Parsers for Windows: OS naming from os.release(), and the JSON the warm PowerShell helper
// returns for battery state and processes.

import type { BatteryInfo, ProcRow } from '../../shared/types.ts'

/** `10.0.22631` → `Windows 11`; builds below 22000 are Windows 10. */
export function windowsLabel(release: string): string {
  const build = Number(release.split('.')[2])
  if (!Number.isFinite(build)) return 'Windows'
  return build >= 22000 ? 'Windows 11' : 'Windows 10'
}

const asList = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : v && typeof v === 'object' ? [v as T] : [])

/**
 * `Win32_Battery` as JSON. BatteryStatus: 1 discharging, 2 on AC, 3 fully charged, 4 low
 * (discharging), 5 critical (discharging), 6–9 charging. No battery (a desktop) gives an empty
 * answer.
 */
export function parseWinBattery(json: string): { battery: BatteryInfo | null; ac: boolean } {
  let list: { EstimatedChargeRemaining?: number; BatteryStatus?: number; EstimatedRunTime?: number }[] = []
  try {
    list = asList(JSON.parse(json || 'null'))
  } catch {
    return { battery: null, ac: true }
  }
  const b = list[0]
  if (!b || b.EstimatedChargeRemaining == null) return { battery: null, ac: true }
  const s = Number(b.BatteryStatus)
  const discharging = s === 1 || s === 4 || s === 5
  const state: BatteryInfo['state'] = discharging ? 'discharging' : s === 3 || s === 2 ? 'full' : s >= 6 && s <= 9 ? 'charging' : 'unknown'
  const run = Number(b.EstimatedRunTime)
  return {
    battery: {
      pct: Math.max(0, Math.min(100, Number(b.EstimatedChargeRemaining))),
      state,
      // 71582788 means "unknown" in WMI.
      minutesLeft: state === 'discharging' && run > 0 && run < 71582788 ? run : null,
      watts: null,
      lowPower: s === 4 || s === 5
    },
    ac: !discharging
  }
}

export interface WinProcSample {
  pid: number
  name: string
  cpuSec: number
  ws: number
  path: string
}

export function parseWinProcs(json: string): WinProcSample[] {
  let list: { Id?: number; ProcessName?: string; CPU?: number; WorkingSet64?: number; Path?: string }[] = []
  try {
    list = asList(JSON.parse(json || 'null'))
  } catch {
    return []
  }
  return list
    .filter((p) => p.Id != null)
    .map((p) => ({ pid: Number(p.Id), name: String(p.ProcessName ?? ''), cpuSec: Number(p.CPU ?? 0), ws: Number(p.WorkingSet64 ?? 0), path: String(p.Path ?? '') }))
}

/** CPU % per process from two cumulative-CPU readings, normalised to all cores. */
export function winProcRows(prev: WinProcSample[], cur: WinProcSample[], dtSec: number, cores: number, limit = 30): ProcRow[] {
  const before = new Map(prev.map((p) => [p.pid, p.cpuSec]))
  return cur
    .map((p) => {
      const b = before.get(p.pid)
      const cpu = b != null && dtSec > 0 ? Math.max(0, ((p.cpuSec - b) / dtSec / Math.max(1, cores)) * 100) : 0
      return { pid: p.pid, name: p.name, cpu: Math.round(cpu * 10) / 10, rssMiB: Math.round(p.ws / 1024 ** 2), cmd: p.path || p.name }
    })
    .sort((a, b) => b.cpu - a.cpu || b.rssMiB - a.rssMiB)
    .slice(0, limit)
}

/** Drive letters worth checking with fs.statfs. */
export const DRIVE_LETTERS = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:\\`)
