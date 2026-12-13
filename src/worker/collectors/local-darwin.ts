// This machine on macOS (Apple Silicon or Intel, laptop or desktop). CPU, load, uptime and
// disk capacity come from Node (os.cpus, fs.statfs) with no child process. Commands that have
// no native equivalent run at low frequency and are cached: vm_stat (memory), pmset (power),
// mount (volume attributes), ioreg (Apple GPU), netstat (network), and real °C temperatures via
// optional rootless CLI probes (smctemp, macmon, osx-cpu-temp) or native IOKit/IOHID
// (`/usr/bin/python3` with `/usr/bin/osascript -l JavaScript` fallback).

import { existsSync } from 'node:fs'
import { readdir, readlink, statfs } from 'node:fs/promises'
import { hostname, loadavg, release, totalmem, uptime } from 'node:os'
import { selectComponentTemp } from '../../shared/health.ts'
import { defaultCaps, nodeArch } from '../caps.ts'
import { has, run } from '../exec.ts'
import { netRates } from '../parsers/linux.ts'
import {
  chipLabel,
  isMacUserVolume,
  isPhysicalMacNic,
  MACOS_IOHID_JXA,
  MACOS_IOHID_PY,
  memFromVmStat,
  parseIoregGpu,
  parseMacIohid,
  parseMacmon,
  parseMacMounts,
  parseNetstatIb,
  parseOsxCpuTemp,
  parsePmsetBatt,
  parseSmctemp,
  parseSwapUsage,
  parseSysctl,
  parseVmStat,
  type ProbeTemps
} from '../parsers/darwin.ts'
import { OsCpu } from './os-cpu.ts'
import type { BatteryInfo, DiskInfo, HostInfo, MemInfo, Metrics, PowerSource, TempReading } from '../../shared/types.ts'
import { posixProcs, type LocalCollector, type LocalSample, type SampleOptions } from './local.ts'

type Probe = 'smctemp' | 'macmon' | 'osx-cpu-temp' | null

interface MacTempRead {
  source: 'macos-probe' | 'macos-iohid' | 'none'
  temps: TempReading[]
}

/** A cached command result, refreshed when older than `maxAge` seconds. */
class Cached<T> {
  private at = 0
  private value: T | null = null
  async get(now: number, maxAgeSec: number, load: () => Promise<T | null>): Promise<T | null> {
    if (this.value != null && now - this.at < maxAgeSec * 1000) return this.value
    const v = await load()
    if (v != null) {
      this.value = v
      this.at = now
    }
    return this.value
  }
  clear(): void {
    this.at = 0
  }
}

export interface StatFsLike {
  blocks: number | bigint
  bsize: number | bigint
  bavail: number | bigint
}

/** `mount` output, or an empty string when the command fails. */
async function readMacMountTable(): Promise<string> {
  const r = await run('/sbin/mount', [], { timeoutMs: 3000 })
  return r.code === 0 ? r.stdout : ''
}

/**
 * Reads macOS physical volumes: prefers `/System/Volumes/Data` (falling back to `/`) for the
 * primary APFS system volume, reports it cleanly as `/`, and deduplicates against `/` aliases
 * and sibling APFS volumes under `/Volumes/*`. Read-only images and network shares are skipped
 * before `statfs`, so an unreachable share cannot stall the sample.
 */
export async function readMacDisks(
  statfsFn: (path: string) => Promise<StatFsLike> = statfs,
  readdirFn: (path: string) => Promise<string[]> = (p) => readdir(p),
  readlinkFn: (path: string) => Promise<string> = (p) => readlink(p),
  mountTableFn: () => Promise<string> = readMacMountTable
): Promise<{ list: DiskInfo[]; filtered: number }> {
  const list: DiskInfo[] = []
  let filtered = 0
  const seen = new Set<string>()

  const probePrimary = async (path: string): Promise<boolean> => {
    try {
      const s = await statfsFn(path)
      const size = Number(s.blocks) * Number(s.bsize)
      const avail = Number(s.bavail) * Number(s.bsize)
      if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(avail) || avail < 0) return false
      const clampedAvail = Math.min(size, avail)
      seen.add(`${size}:${clampedAvail}`)
      list.push({
        mount: '/',
        fs: 'apfs',
        dev: 'Macintosh HD',
        sizeBytes: size,
        usedBytes: Math.max(0, size - clampedAvail),
        availBytes: clampedAvail
      })
      return true
    } catch {
      return false
    }
  }

  if (!(await probePrimary('/System/Volumes/Data'))) {
    await probePrimary('/')
  }

  const [entries, mountTable] = await Promise.all([readdirFn('/Volumes').catch(() => [] as string[]), mountTableFn().catch(() => '')])
  const mounts = parseMacMounts(mountTable)
  for (const name of entries) {
    const m = `/Volumes/${name}`
    if (!isMacUserVolume(m, mounts)) {
      filtered++
      continue
    }
    const target = await readlinkFn(m).catch(() => null)
    if (target === '/' || target === '/System/Volumes/Data') {
      filtered++
      continue
    }
    try {
      const s = await statfsFn(m)
      const size = Number(s.blocks) * Number(s.bsize)
      const avail = Number(s.bavail) * Number(s.bsize)
      const clampedAvail = Math.min(size, Math.max(0, avail))
      const key = `${size}:${clampedAvail}`
      if (!Number.isFinite(size) || size <= 0 || seen.has(key)) {
        filtered++
        continue
      }
      seen.add(key)
      list.push({
        mount: m,
        fs: 'apfs',
        dev: name,
        sizeBytes: size,
        usedBytes: Math.max(0, size - clampedAvail),
        availBytes: clampedAvail
      })
    } catch {
      filtered++
    }
  }
  return { list, filtered }
}

export const MAC_NON_STUB_PYTHONS = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3'] as const
export const MAC_CLT_PYTHONS = [
  '/Library/Developer/CommandLineTools/usr/bin/python3',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/python3'
] as const
export const IOHID_FAILURE_THRESHOLD = 2
export const IOHID_BACKOFF_MS = 10 * 60_000

export interface MacPythonEnv {
  exists?: (path: string) => boolean
  runCmd?: typeof run
}

/**
 * Resolves a real Python 3 binary on macOS without invoking the `/usr/bin/python3`
 * Command Line Tools stub that triggers a GUI installer dialog when CLT is absent.
 */
export async function resolveMacPython(env: MacPythonEnv = {}): Promise<string | null> {
  const exists = env.exists ?? existsSync
  const runCmd = env.runCmd ?? run
  for (const p of MAC_NON_STUB_PYTHONS) {
    if (exists(p)) return p
  }
  if (exists('/usr/bin/python3')) {
    if (MAC_CLT_PYTHONS.some((p) => exists(p))) return '/usr/bin/python3'
    try {
      const sel = await runCmd('/usr/bin/xcode-select', ['-p'], { timeoutMs: 1500 })
      const devDir = sel.code === 0 ? sel.stdout.trim() : ''
      if (devDir && exists(`${devDir}/usr/bin/python3`)) return '/usr/bin/python3'
    } catch {
      // xcode-select unavailable
    }
  }
  return null
}

/**
 * Runs native macOS IOHID sensor probes with a CLT stub guard and per-branch
 * consecutive-failure backoff (10 minutes) so failing subprocesses are not respawned every tick.
 */
export class IohidCollector {
  private pythonPath: string | null | undefined
  private pyFailures = 0
  private pyBackoffUntil = 0
  private jxaFailures = 0
  private jxaBackoffUntil = 0
  private readonly env: MacPythonEnv

  constructor(env: MacPythonEnv = {}) {
    this.env = env
  }

  private async getPython(): Promise<string | null> {
    if (this.pythonPath === undefined) {
      this.pythonPath = await resolveMacPython(this.env)
    }
    return this.pythonPath
  }

  reset(): void {
    this.pythonPath = undefined
    this.pyFailures = 0
    this.pyBackoffUntil = 0
    this.jxaFailures = 0
    this.jxaBackoffUntil = 0
  }

  async read(now = Date.now()): Promise<TempReading[]> {
    const runCmd = this.env.runCmd ?? run
    const py = await this.getPython()
    if (py && now >= this.pyBackoffUntil) {
      try {
        const res = await runCmd(py, ['-c', MACOS_IOHID_PY], { timeoutMs: 2500 })
        if (res.code === 0) {
          const parsed = parseMacIohid(res.stdout)
          if (parsed.length) {
            this.pyFailures = 0
            this.pyBackoffUntil = 0
            return parsed
          }
        }
      } catch {
        // fall through to failure accounting & JXA fallback
      }
      this.pyFailures++
      if (this.pyFailures >= IOHID_FAILURE_THRESHOLD) {
        this.pyBackoffUntil = now + IOHID_BACKOFF_MS
      }
    }

    if (now >= this.jxaBackoffUntil) {
      try {
        const jxa = await runCmd('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MACOS_IOHID_JXA], { timeoutMs: 2500 })
        if (jxa.code === 0) {
          const parsed = parseMacIohid(jxa.stdout)
          if (parsed.length) {
            this.jxaFailures = 0
            this.jxaBackoffUntil = 0
            return parsed
          }
        }
      } catch {
        // fall through to failure accounting
      }
      this.jxaFailures++
      if (this.jxaFailures >= IOHID_FAILURE_THRESHOLD) {
        this.jxaBackoffUntil = now + IOHID_BACKOFF_MS
      }
    }

    return []
  }
}

/** Marketing major version from the Darwin kernel version (Darwin 24 → macOS 15). */
const macVersion = (darwinRelease: string) => {
  const major = Number(darwinRelease.split('.')[0])
  return major >= 20 ? String(major - 9) : major >= 4 ? `10.${major - 4}` : ''
}

export class DarwinLocal implements LocalCollector {
  readonly os = 'darwin' as const
  private cpu = new OsCpu()
  private info: HostInfo | null = null
  private probe: Probe | undefined
  private mem = new Cached<MemInfo>()
  private power = new Cached<{ battery: BatteryInfo | null; ac: boolean }>()
  private temps = new Cached<MacTempRead>()
  private gpu = new Cached<number>()
  private disks = new Cached<{ list: DiskInfo[]; filtered: number }>()
  private iohid = new IohidCollector()
  private prevNet: { at: number; list: { iface: string; rx: number; tx: number }[] } | null = null

  resetDeltas(): void {
    this.cpu.reset()
    this.prevNet = null
  }

  async rediscover(): Promise<void> {
    this.power.clear()
    this.disks.clear()
  }

  private async hostInfo(): Promise<HostInfo> {
    if (this.info) return this.info
    const r = await run('sysctl', ['machdep.cpu.brand_string', 'hw.ncpu', 'hw.perflevel0.logicalcpu', 'hw.perflevel1.logicalcpu'], { timeoutMs: 2000 })
    const sc = parseSysctl(r.stdout)
    const sw = await run('sw_vers', ['-productVersion'], { timeoutMs: 2000 })
    const brand = sc['machdep.cpu.brand_string'] ?? ''
    const p = Number(sc['hw.perflevel0.logicalcpu']), e = Number(sc['hw.perflevel1.logicalcpu'])
    this.info = {
      osLabel: `macOS ${sw.stdout.trim() || macVersion(release())}`,
      cpuModel: brand,
      chipLabel: chipLabel(brand),
      cores: Number(sc['hw.ncpu']) || 1,
      ...(p > 0 && e > 0 ? { pCores: p, eCores: e } : {}),
      hostname: hostname().replace(/\.local$/, '')
    }
    return this.info
  }

  private async findProbe(): Promise<Probe> {
    if (this.probe !== undefined) return this.probe
    this.probe = (await has('smctemp')) ? 'smctemp' : (await has('macmon')) ? 'macmon' : (await has('osx-cpu-temp')) ? 'osx-cpu-temp' : null
    return this.probe
  }

  private async readCliProbe(p: Exclude<Probe, null>): Promise<ProbeTemps | null> {
    if (p === 'smctemp') {
      const [c, g] = await Promise.all([run('smctemp', ['-c'], { timeoutMs: 2000 }), run('smctemp', ['-g'], { timeoutMs: 2000 })])
      return parseSmctemp(c.stdout, g.stdout)
    }
    if (p === 'macmon') return parseMacmon((await run('macmon', ['pipe', '-s', '1', '-i', '200'], { timeoutMs: 2500 })).stdout)
    return parseOsxCpuTemp((await run('osx-cpu-temp', [], { timeoutMs: 2000 })).stdout)
  }

  private readIohid(now: number): Promise<TempReading[]> {
    return this.iohid.read(now)
  }

  private async readTemps(now: number): Promise<MacTempRead> {
    const probe = await this.findProbe()
    if (probe) {
      const pt = await this.readCliProbe(probe)
      const list: TempReading[] = []
      if (pt?.cpu != null) list.push({ src: 'cpu', label: `CPU · ${probe}`, c: pt.cpu })
      if (pt?.gpu != null) list.push({ src: 'gpu', label: `GPU · ${probe}`, c: pt.gpu })
      if (list.length) return { source: 'macos-probe', temps: list }
    }
    const iohid = await this.readIohid(now)
    if (iohid.length) return { source: 'macos-iohid', temps: iohid }
    return { source: 'none', temps: [] }
  }

  private readDisks(): Promise<{ list: DiskInfo[]; filtered: number }> {
    return readMacDisks()
  }

  async readPowerOnly(now = Date.now()): Promise<{ source: PowerSource; pct: number | null }> {
    const pw = await this.power.get(now, 30, async () => {
      const r = await run('sh', ['-c', 'pmset -g batt; echo @@; pmset -g'], { timeoutMs: 3000 })
      const [batt = '', all = ''] = r.stdout.split('@@')
      return parsePmsetBatt(batt, all)
    })
    const battery = pw?.battery ?? null
    const source: PowerSource = !battery || pw?.ac ? 'ac' : battery.lowPower || battery.pct <= 20 ? 'low' : 'battery'
    return { source, pct: battery?.pct ?? null }
  }

  async sample(o: SampleOptions): Promise<LocalSample> {
    const now = o.now ?? Date.now()
    const info = await this.hostInfo()
    const c = await this.cpu.sampleWithFastFirst(250)
    const mem = await this.mem.get(now, o.panelOpen ? 5 : 15, async () => {
      const [vm, sw] = await Promise.all([run('vm_stat', [], { timeoutMs: 2000 }), run('sysctl', ['vm.swapusage'], { timeoutMs: 2000 })])
      return vm.code === 0 ? memFromVmStat(parseVmStat(vm.stdout), totalmem(), parseSwapUsage(sw.stdout)) : null
    })
    const pw = await this.power.get(now, 30, async () => {
      const r = await run('sh', ['-c', 'pmset -g batt; echo @@; pmset -g'], { timeoutMs: 3000 })
      const [batt = '', all = ''] = r.stdout.split('@@')
      return parsePmsetBatt(batt, all)
    })
    const tr = (await this.temps.get(now, 15, () => this.readTemps(now))) ?? { source: 'none' as const, temps: [] }
    const temps = tr.temps
    const apple = /Apple/.test(info.cpuModel)
    const gpuUtil = apple && o.panelOpen ? await this.gpu.get(now, 10, async () => parseIoregGpu((await run('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], { timeoutMs: 3000 })).stdout)) : null
    const gpuTempC = selectComponentTemp(temps, 'gpu')
    const disks = await this.disks.get(now, o.diskMaxAgeSec, () => this.readDisks())
    let net: Metrics['net'] = null
    let nics: LocalSample['nics'] = []
    if (o.panelOpen && o.wantNetwork) {
      const r = await run('netstat', ['-ibn'], { timeoutMs: 2500 })
      const list = parseNetstatIb(r.stdout).filter((n) => isPhysicalMacNic(n.iface))
      if (this.prevNet) nics = netRates(this.prevNet.list, list, (now - this.prevNet.at) / 1000)
      this.prevNet = { at: now, list }
      if (nics[0]) net = { rxBps: nics[0].rxBps, txBps: nics[0].txBps, iface: nics[0].iface }
    }
    const metrics: Metrics = {
      at: now,
      cpu: c ? c.pct : null,
      cores: c ? c.cores : null,
      cpuSplit: c ? { user: c.user, sys: c.sys, iowait: 0 } : null,
      load: loadavg() as [number, number, number],
      mem,
      temps,
      disks: disks?.list ?? [],
      virtualFiltered: disks?.filtered ?? 0,
      gpu: apple ? { kind: 'apple', name: `${info.chipLabel} GPU`, util: gpuUtil, ...(gpuTempC != null ? { tempC: gpuTempC } : {}) } : null,
      battery: pw?.battery ?? null,
      net,
      io: null,
      rttMs: null,
      uptimeSec: uptime()
    }
    const battery = pw?.battery ?? null
    const source: PowerSource = !battery || pw?.ac ? 'ac' : battery.lowPower || battery.pct <= 20 ? 'low' : 'battery'
    return {
      metrics,
      info,
      caps: {
        ...defaultCaps('local'),
        os: 'darwin',
        arch: nodeArch(process.arch),
        shellFlavor: 'darwin-bsd',
        thermalSource: tr.source,
        gpuSource: apple ? 'apple-silicon' : 'none',
        hasBattery: !!battery
      },
      power: { source, pct: battery?.pct ?? null },
      nics
    }
  }

  procs() {
    return posixProcs()
  }

  async close(): Promise<void> {}
}
