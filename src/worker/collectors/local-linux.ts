// This machine on Linux (desktop, laptop, headless or WSL2): every core metric is a direct
// read of /proc and /sys plus fs.statfs — no child process. nvidia-smi is the only command,
// and only when the power policy allows GPU polling.

import { readdir, readFile, readlink, statfs } from 'node:fs/promises'
import { cpus, hostname } from 'node:os'
import { selectComponentTemp } from '../../shared/health.ts'
import { defaultCaps, nodeArch } from '../caps.ts'
import { has } from '../exec.ts'
import {
  applyCgroupMem,
  batteryFromSupply,
  batteryTempsFromSupply,
  coreDeltas,
  cpuDelta,
  cpuModelFromCpuinfo,
  hwmonTemps,
  intelGpuUtil,
  ioRate,
  memFromMeminfo,
  mergeTemps,
  netRates,
  osReleaseLabel,
  parseCgroup,
  parseDiskstats,
  parseLoadavg,
  parseMeminfo,
  parseMounts,
  parseNetDev,
  parsePowerSupply,
  parseProcStat,
  parseUptime,
  realMounts,
  thermalZoneTemps,
  type DiskCounter,
  type HwmonChannel,
  type IntelGpuSample,
  type NetCounter,
  type ProcStat
} from '../parsers/linux.ts'
import { NvidiaGate, withGpuTemp } from './nvidia.ts'
import type { DiskInfo, GpuInfo, HostCapabilities, HostInfo, Metrics, PowerSource, TempReading } from '../../shared/types.ts'
import { posixProcs, type LocalCollector, type LocalSample, type SampleOptions } from './local.ts'

const read = (p: string): Promise<string> => readFile(p, 'utf8').catch(() => '')

/** sysfs paths found once at probe time, so each tick reads known files only. */
export interface SysfsDiscovery {
  hwmon: { dir: string; name: string; inputs: { file: string; label: string }[] }[]
  thermalZones: { dir: string; type: string }[]
  powerSupplies: string[]
  drmBusy: string[]
  intelDrm: { rc6: { key: string; file: string }[]; freq: string[] }
  nvidiaSmi: boolean
  cgroup: Record<string, string>
}

export class LinuxLocal implements LocalCollector {
  readonly os = 'linux' as const
  private root: string
  private prev: { at: number; stat: ProcStat | null; net: NetCounter[]; disk: DiskCounter[]; intelGpu: IntelGpuSample | null } | null = null
  private disco: SysfsDiscovery | null = null
  private info: HostInfo | null = null
  private wsl = false
  private disks: { at: number; list: DiskInfo[]; filtered: number } | null = null
  private nvidia: NvidiaGate
  private readonly forceNvidia: boolean
  private readonly firstDeltaMs: number

  /** `root` lets tests point the reader at a fixture tree instead of `/`. */
  constructor(root = '', opts: { nvidia?: NvidiaGate; forceNvidia?: boolean; firstDeltaMs?: number } = {}) {
    this.root = root
    this.nvidia = opts.nvidia ?? new NvidiaGate()
    this.forceNvidia = opts.forceNvidia === true
    this.firstDeltaMs = opts.firstDeltaMs ?? (root ? 0 : 250)
  }

  private p(path: string): string {
    return this.root + path
  }

  async discover(): Promise<SysfsDiscovery> {
    const ls = async (dir: string) => (await readdir(this.p(dir)).catch(() => [] as string[])).sort()
    const hwmon: SysfsDiscovery['hwmon'] = []
    for (const h of await ls('/sys/class/hwmon')) {
      const dir = `/sys/class/hwmon/${h}`
      const name = (await read(this.p(`${dir}/name`))).trim()
      const inputs: { file: string; label: string }[] = []
      for (const f of await ls(dir)) {
        const m = /^(temp\d+)_input$/.exec(f)
        if (!m) continue
        inputs.push({ file: `${dir}/${f}`, label: (await read(this.p(`${dir}/${m[1]}_label`))).trim() })
      }
      if (inputs.length) hwmon.push({ dir, name, inputs })
    }
    const thermalZones: SysfsDiscovery['thermalZones'] = []
    for (const z of await ls('/sys/class/thermal')) {
      if (!z.startsWith('thermal_zone')) continue
      const dir = `/sys/class/thermal/${z}`
      thermalZones.push({ dir, type: (await read(this.p(`${dir}/type`))).trim() })
    }
    const powerSupplies = (await ls('/sys/class/power_supply')).map((n) => `/sys/class/power_supply/${n}`)
    const drmBusy: string[] = []
    const intelRc6: { key: string; file: string }[] = []
    const intelFreq: string[] = []
    for (const c of await ls('/sys/class/drm')) {
      if (!/^card\d+$/.test(c)) continue
      const f = `/sys/class/drm/${c}/device/gpu_busy_percent`
      if ((await read(this.p(f))) !== '') {
        drmBusy.push(f)
        continue
      }
      const drvLink = await readlink(this.p(`/sys/class/drm/${c}/device/driver`)).catch(() => '')
      const drv = drvLink.split('/').pop() ?? ''
      const vendor = (await read(this.p(`/sys/class/drm/${c}/device/vendor`))).trim().toLowerCase()
      if (drv !== 'i915' && drv !== 'xe' && vendor !== '0x8086') continue
      const rc6Before = intelRc6.length
      const freqBefore = intelFreq.length
      for (const g of await ls(`/sys/class/drm/${c}/gt`)) {
        if (!/^gt\d+$/.test(g)) continue
        const rf = `/sys/class/drm/${c}/gt/${g}/rc6_residency_ms`
        if ((await read(this.p(rf))).trim() !== '') intelRc6.push({ key: `${c}/${g}`, file: rf })
        const af = `/sys/class/drm/${c}/gt/${g}/rps_act_freq_mhz`
        if ((await read(this.p(af))).trim() !== '') intelFreq.push(af)
        else {
          const cf = `/sys/class/drm/${c}/gt/${g}/rps_cur_freq_mhz`
          if ((await read(this.p(cf))).trim() !== '') intelFreq.push(cf)
        }
      }
      if (intelRc6.length === rc6Before) {
        for (const t of await ls(`/sys/class/drm/${c}/device`)) {
          if (!/^tile\d+$/.test(t)) continue
          for (const g of await ls(`/sys/class/drm/${c}/device/${t}`)) {
            if (!/^gt\d+$/.test(g)) continue
            const rf = `/sys/class/drm/${c}/device/${t}/${g}/gtidle/idle_residency_ms`
            if ((await read(this.p(rf))).trim() !== '') intelRc6.push({ key: `${c}/${t}/${g}`, file: rf })
            const af = `/sys/class/drm/${c}/device/${t}/${g}/freq0/act_freq`
            if ((await read(this.p(af))).trim() !== '') intelFreq.push(af)
            else {
              const cf = `/sys/class/drm/${c}/device/${t}/${g}/freq0/cur_freq`
              if ((await read(this.p(cf))).trim() !== '') intelFreq.push(cf)
            }
          }
        }
      }
      if (intelRc6.length === rc6Before) {
        for (const rf of [`/sys/class/drm/${c}/gt_rc6_residency_ms`, `/sys/class/drm/${c}/power/rc6_residency_ms`]) {
          if ((await read(this.p(rf))).trim() !== '') {
            intelRc6.push({ key: `${c}/gt0`, file: rf })
            break
          }
        }
      }
      if (intelFreq.length === freqBefore) {
        for (const ff of [`/sys/class/drm/${c}/gt_act_freq_mhz`, `/sys/class/drm/${c}/gt_cur_freq_mhz`]) {
          if ((await read(this.p(ff))).trim() !== '') {
            intelFreq.push(ff)
            break
          }
        }
      }
    }
    const cgroup: Record<string, string> = {}
    for (const k of ['memory.max', 'memory.current', 'cpu.max']) {
      const v = (await read(this.p(`/sys/fs/cgroup/${k}`))).trim()
      if (v) cgroup[k] = v
    }
    for (const k of ['memory.limit_in_bytes', 'memory.usage_in_bytes']) {
      const v = (await read(this.p(`/sys/fs/cgroup/memory/${k}`))).trim()
      if (v) cgroup[k] = v
    }
    const nvidiaSmi = this.forceNvidia ? true : this.root ? false : await has('nvidia-smi')
    this.disco = { hwmon, thermalZones, powerSupplies, drmBusy, intelDrm: { rc6: intelRc6, freq: intelFreq }, nvidiaSmi, cgroup }
    return this.disco
  }

  discovery(): SysfsDiscovery | null {
    return this.disco
  }

  /** Forget rate counters (after a sleep, so no rate spans the gap). */
  resetDeltas(): void {
    this.prev = null
  }

  /** Probe again (after waking: devices may have changed). */
  async rediscover(): Promise<void> {
    await this.discover()
  }

  private async hostInfo(): Promise<HostInfo> {
    if (this.info) return this.info
    const kver = await read(this.p('/proc/sys/kernel/osrelease'))
    this.wsl = /microsoft/i.test(kver)
    const cpuinfo = await read(this.p('/proc/cpuinfo'))
    this.info = {
      osLabel: osReleaseLabel(await read(this.p('/etc/os-release'))) ?? 'Linux',
      cpuModel: cpuModelFromCpuinfo(cpuinfo) ?? cpus()[0]?.model?.trim() ?? '',
      cores: cpus().length || 1,
      hostname: (await read(this.p('/proc/sys/kernel/hostname'))).trim() || hostname()
    }
    return this.info
  }

  private async readTemps(d: SysfsDiscovery): Promise<TempReading[]> {
    const chans: HwmonChannel[] = []
    for (const h of d.hwmon) {
      for (const i of h.inputs) {
        const v = Number((await read(this.p(i.file))).trim())
        if (Number.isFinite(v)) chans.push({ chip: h.dir, name: h.name, label: i.label, milli: v })
      }
    }
    const zoneLines: string[] = []
    for (const z of d.thermalZones) zoneLines.push(`${z.type}|${(await read(this.p(`${z.dir}/temp`))).trim()}`)
    return mergeTemps(hwmonTemps(chans), thermalZoneTemps(zoneLines.join('\n')))
  }

  private async readPower(d: SysfsDiscovery) {
    const lines: string[] = []
    const keys = ['type', 'online', 'capacity', 'status', 'power_now', 'energy_now', 'energy_full', 'current_now', 'voltage_now', 'present', 'scope', 'temp']
    for (const dir of d.powerSupplies) {
      const name = dir.split('/').pop()!
      for (const k of keys) {
        const v = (await read(this.p(`${dir}/${k}`))).trim()
        if (v) lines.push(`${name}|${k}|${v}`)
      }
    }
    const parsed = parsePowerSupply(lines.join('\n'))
    return { ...batteryFromSupply(parsed), batTemps: batteryTempsFromSupply(parsed) }
  }

  async readPowerOnly(): Promise<{ source: PowerSource; pct: number | null }> {
    const d = this.disco ?? (await this.discover())
    const { battery, acOnline } = await this.readPower(d)
    const source: PowerSource = battery ? (acOnline === false ? (battery.pct <= 20 || battery.lowPower ? 'low' : 'battery') : 'ac') : 'ac'
    return { source, pct: battery?.pct ?? null }
  }

  private async readDisks(now: number, maxAgeSec: number): Promise<{ list: DiskInfo[]; filtered: number }> {
    if (this.disks && now - this.disks.at < maxAgeSec * 1000) return this.disks
    const { real, filtered } = realMounts(parseMounts(await read(this.p('/proc/mounts'))))
    const list: DiskInfo[] = []
    for (const m of real) {
      try {
        const s = await statfs(this.p(m.mount))
        const size = Number(s.blocks) * Number(s.bsize)
        if (!size) continue
        const avail = Number(s.bavail) * Number(s.bsize)
        const free = Number(s.bfree) * Number(s.bsize)
        list.push({ mount: m.mount, fs: m.fs, dev: m.dev.replace(/^\/dev\//, ''), sizeBytes: size, usedBytes: size - free, availBytes: avail })
      } catch {
        // unreadable mount point
      }
    }
    // Same filesystem mounted twice (bind mounts with different device names): keep one.
    const seen = new Set<string>()
    const unique = list.filter((d) => {
      const k = `${d.sizeBytes}:${d.usedBytes}`
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    this.disks = { at: now, list: unique, filtered: filtered + (list.length - unique.length) }
    return this.disks
  }

  private async readIntelGpu(d: SysfsDiscovery): Promise<IntelGpuSample | null> {
    if (!d.intelDrm.rc6.length) return null
    const [rc6Texts, freqTexts] = await Promise.all([
      Promise.all(d.intelDrm.rc6.map((r) => read(this.p(r.file)))),
      Promise.all(d.intelDrm.freq.map((f) => read(this.p(f))))
    ])
    const rc6Ms: Record<string, number> = {}
    for (let i = 0; i < d.intelDrm.rc6.length; i++) {
      const raw = rc6Texts[i].trim()
      if (!/^\d+(\.\d+)?$/.test(raw)) continue
      const v = Number(raw)
      if (Number.isFinite(v) && v >= 0) rc6Ms[d.intelDrm.rc6[i].key] = v
    }
    if (!Object.keys(rc6Ms).length) return null
    let freqMhz: number | null = null
    for (const txt of freqTexts) {
      const raw = txt.trim()
      if (!/^\d+(\.\d+)?$/.test(raw)) continue
      const v = Number(raw)
      if (Number.isFinite(v) && v >= 0 && v <= 100_000) {
        freqMhz = freqMhz == null ? Math.round(v) : Math.max(freqMhz, Math.round(v))
      }
    }
    return { rc6Ms, freqMhz }
  }

  async sample(o: SampleOptions): Promise<LocalSample> {
    const d = this.disco ?? (await this.discover())
    const info = await this.hostInfo()
    const wantIntel = !d.nvidiaSmi && !d.drmBusy.length && d.intelDrm.rc6.length > 0
    const mono0 = performance.now()
    const [statT, memT, loadT, upT, netT, dsT, intel1] = await Promise.all([
      read(this.p('/proc/stat')),
      read(this.p('/proc/meminfo')),
      read(this.p('/proc/loadavg')),
      read(this.p('/proc/uptime')),
      read(this.p('/proc/net/dev')),
      read(this.p('/proc/diskstats')),
      wantIntel ? this.readIntelGpu(d) : Promise.resolve(null)
    ])
    let stat = parseProcStat(statT)
    let intelCur = intel1
    const net = parseNetDev(netT)
    const disk = parseDiskstats(dsT)
    const prev = this.prev
    let now = o.now ?? Date.now()
    const dtMs = prev ? now - prev.at : 0
    const dt = dtMs / 1000
    let cpu = prev?.stat && stat ? cpuDelta(prev.stat.total, stat.total) : null
    let cores = prev?.stat && stat ? coreDeltas(prev.stat.cores, stat.cores) : null
    let intelUtil = prev?.intelGpu && intelCur ? intelGpuUtil(prev.intelGpu.rc6Ms, intelCur.rc6Ms, dtMs) : null
    if ((!prev?.stat || (wantIntel && !prev?.intelGpu)) && (stat || intelCur) && this.firstDeltaMs > 0) {
      await new Promise((r) => setTimeout(r, this.firstDeltaMs))
      const [stat2T, intel2] = await Promise.all([
        read(this.p('/proc/stat')),
        wantIntel ? this.readIntelGpu(d) : Promise.resolve(null)
      ])
      const elapsedMs = Math.max(1, performance.now() - mono0)
      if (o.now == null) now = Date.now()
      const stat2 = parseProcStat(stat2T)
      if (stat && stat2) {
        cpu = cpuDelta(stat.total, stat2.total)
        cores = coreDeltas(stat.cores, stat2.cores)
        stat = stat2
      }
      if (intelCur && intel2) {
        intelUtil = intelGpuUtil(intelCur.rc6Ms, intel2.rc6Ms, elapsedMs)
        intelCur = intel2
      }
    }
    this.prev = { at: now, stat, net, disk, intelGpu: intelCur }

    const cg = parseCgroup(d.cgroup)
    let mem = memFromMeminfo(parseMeminfo(memT))
    if (mem) {
      mem = applyCgroupMem(mem, cg)
      if (this.wsl && mem.quota == null) mem = { ...mem, quota: 'wsl' }
    }
    const hwTemps = await this.readTemps(d)
    const { battery, acOnline, batTemps } = await this.readPower(d)
    const temps = hwTemps.some((t) => t.src === 'battery') ? hwTemps : hwTemps.concat(batTemps)
    const source: PowerSource = battery ? (acOnline === false ? (battery.pct <= 20 || battery.lowPower ? 'low' : 'battery') : 'ac') : 'ac'
    const disks = await this.readDisks(now, o.diskMaxAgeSec)
    const rates = prev ? netRates(prev.net, net, dt) : []

    let gpu: GpuInfo | null = null
    const hybrid = d.nvidiaSmi && !!battery
    const dgpuAllowedNow = o.dgpuAllowed && !(hybrid && o.blockDgpuOnBattery !== false && source !== 'ac')
    if (d.nvidiaSmi) {
      gpu = await this.nvidia.read(now, hybrid, dgpuAllowedNow, o.dgpuOnce)
    } else if (d.drmBusy.length) {
      const vals: number[] = []
      for (const f of d.drmBusy) {
        const v = Number((await read(this.p(f))).trim())
        if (Number.isFinite(v) && v >= 0 && v <= 100) vals.push(v)
      }
      if (vals.length) gpu = { kind: 'amd', name: 'AMD GPU', util: Math.max(...vals), tempC: selectComponentTemp(temps, 'gpu') }
    } else if (intelCur) {
      gpu = {
        kind: 'intel',
        name: 'Intel GPU',
        util: intelUtil,
        freqMhz: intelCur.freqMhz,
        tempC: selectComponentTemp(temps, 'gpu')
      }
    }
    const allTemps = withGpuTemp(temps, gpu)

    const metrics: Metrics = {
      at: now,
      cpu: cpu ? cpu.pct : null,
      cores,
      cpuSplit: cpu ? { user: cpu.user, sys: cpu.sys, iowait: cpu.iowait } : null,
      load: parseLoadavg(loadT),
      mem,
      temps: allTemps,
      disks: disks.list,
      virtualFiltered: disks.filtered,
      gpu,
      battery,
      net: rates[0] ? { rxBps: rates[0].rxBps, txBps: rates[0].txBps, iface: rates[0].iface } : null,
      io: prev ? ioRate(prev.disk, disk, dt) : null,
      rttMs: null,
      uptimeSec: parseUptime(upT)
    }
    const caps: HostCapabilities = {
      ...defaultCaps(this.wsl ? 'wsl' : 'local'),
      transport: 'native-local',
      os: 'linux',
      arch: nodeArch(process.arch),
      shellFlavor: 'posix-gnu',
      cgroupQuota: mem?.quota === 'cgroup' && cg.version !== 'none' ? cg.version : 'none',
      thermalSource: d.hwmon.length ? 'hwmon' : d.thermalZones.length ? 'thermal-zone' : 'none',
      gpuSource: d.nvidiaSmi ? 'nvidia' : d.drmBusy.length ? 'amd-drm' : d.intelDrm.rc6.length ? 'intel-drm' : 'none',
      hasBattery: !!battery,
      hasHybridDgpu: hybrid
    }
    return { metrics, info, caps, power: { source, pct: battery?.pct ?? null }, nics: rates }
  }

  procs() {
    return posixProcs()
  }

  async close(): Promise<void> {}
}
