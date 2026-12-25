// Parsers for command output used on several platforms: nvidia-smi and ps / BusyBox top.

import type { GpuDeviceInfo, GpuInfo, ProcRow } from '../../shared/types.ts'

export const NVIDIA_QUERY =
  '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits'

const val = (s: string | undefined): number | null => {
  const n = Number(String(s ?? '').trim())
  return s == null || /N\/A|Not Supported|\[/.test(s) || !Number.isFinite(n) ? null : n
}

const sumOrNull = (list: (number | null)[]): number | null => {
  let has = false
  let total = 0
  for (const v of list) {
    if (v != null) {
      has = true
      total += v
    }
  }
  return has ? Math.round(total * 10) / 10 : null
}

const maxOrNull = (list: (number | null)[]): number | null => {
  let best: number | null = null
  for (const v of list) {
    if (v != null && (best == null || v > best)) best = v
  }
  return best
}

/** Parses one or multiple GPUs from `nvidia-smi --query-gpu=… --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(text: string): GpuInfo | null {
  const devices: GpuDeviceInfo[] = []
  for (const line of text.split('\n')) {
    const f = line.split(',').map((s) => s.trim())
    if (f.length < 7 || !f[0]) continue
    devices.push({
      name: f[0].replace(/^NVIDIA (GeForce )?/, ''),
      util: val(f[1]),
      vramUsedMiB: val(f[2]),
      vramTotalMiB: val(f[3]),
      tempC: val(f[4]),
      powerW: val(f[5]),
      powerMaxW: val(f[6])
    })
  }
  if (!devices.length) return null
  if (devices.length === 1) {
    const d = devices[0]
    return {
      kind: 'nvidia',
      name: d.name,
      util: d.util,
      vramUsedMiB: d.vramUsedMiB,
      vramTotalMiB: d.vramTotalMiB,
      tempC: d.tempC,
      powerW: d.powerW,
      powerMaxW: d.powerMaxW
    }
  }
  const sameModel = devices.every((d) => d.name === devices[0].name)
  return {
    kind: 'nvidia',
    name: sameModel ? `${devices.length}× ${devices[0].name}` : `${devices[0].name} (+${devices.length - 1})`,
    util: maxOrNull(devices.map((d) => d.util)),
    vramUsedMiB: sumOrNull(devices.map((d) => d.vramUsedMiB ?? null)),
    vramTotalMiB: sumOrNull(devices.map((d) => d.vramTotalMiB ?? null)),
    tempC: maxOrNull(devices.map((d) => d.tempC ?? null)),
    powerW: sumOrNull(devices.map((d) => d.powerW ?? null)),
    powerMaxW: sumOrNull(devices.map((d) => d.powerMaxW ?? null)),
    gpus: devices
  }
}

const baseName = (p: string) => p.replace(/^.*[/\\]/, '')

/**
 * `ps -eo pid=,pcpu=,rss=,args=` (GNU, macOS) — RSS in KiB. Kernel threads keep their bracketed
 * name. Sorted by CPU, at most `limit` rows.
 */
export function parsePs(text: string, limit = 30): ProcRow[] {
  const out: ProcRow[] = []
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(line)
    if (!m) continue
    const cmd = m[4].trim()
    const first = cmd.startsWith('[') ? cmd : cmd.split(/\s+/)[0]
    out.push({ pid: Number(m[1]), cpu: Number(m[2]), rssMiB: Math.round(Number(m[3]) / 1024), name: baseName(first) || cmd, cmd })
  }
  return out.sort((a, b) => b.cpu - a.cpu).slice(0, limit)
}

/** BusyBox `top -bn1`, which has %CPU but no RSS column. */
export function parseBusyboxTop(text: string, limit = 30): ProcRow[] {
  const lines = text.split('\n')
  const hi = lines.findIndex((l) => /\bPID\b/.test(l) && /%CPU/.test(l) && /COMMAND/.test(l))
  if (hi < 0) return []
  const cols = lines[hi].trim().split(/\s+/)
  const ci = cols.indexOf('%CPU'), pi = cols.indexOf('PID'), cmdi = cols.indexOf('COMMAND')
  const out: ProcRow[] = []
  for (const line of lines.slice(hi + 1)) {
    const f = line.trim().split(/\s+/)
    if (f.length <= cmdi || !/^\d+$/.test(f[pi])) continue
    const cmd = f.slice(cmdi).join(' ')
    out.push({ pid: Number(f[pi]), cpu: Number(f[ci].replace('%', '')) || 0, rssMiB: Number.NaN, name: baseName(cmd.split(/\s+/)[0]), cmd })
  }
  return out.sort((a, b) => b.cpu - a.cpu).slice(0, limit)
}
