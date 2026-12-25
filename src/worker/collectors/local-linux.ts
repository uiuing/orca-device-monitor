// This machine on Linux (desktop, laptop, headless or WSL2): every core metric is a direct
// read of /proc and /sys plus fs.statfs — no child process. nvidia-smi is the only command,
// and only when the power policy allows GPU polling.

import { readdir, readFile, readlink, realpath, statfs } from 'node:fs/promises'
import { cpus, hostname } from 'node:os'
import { selectComponentTemp } from '../../shared/health.ts'
import { defaultCaps, nodeArch } from '../caps.ts'
import { has } from '../exec.ts'
import {
  applyCgroupMem,
  attachDiskTemps,
  batteryFromSupply,
  batteryTempsFromSupply,
  cgroupCpuPct,
  classifyChip,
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
  type CgroupLimits,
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
  hwmon: { dir: string; name: string; dev?: string; inputs: { file: string; label: string }[] }[]
  hasDedicatedCpuHwmon: boolean
  thermalZones: { dir: string; type: string }[]
  powerSupplies: { dir: string; name: string; files: string[] }[]
  drmBusy: string[]
  intelDrm: { rc6: { key: string; file: string }[]; freq: string[] }
  nvidiaSmi: boolean
  cgroup: Record<string, string>
  combinedCpu?: string
  cgroupVersion: 'v2' | 'v1' | 'none'
}

const POWER_KEYS = ['type', 'online', 'capacity', 'status', 'power_now', 'energy_now', 'energy_full', 'current_now', 'voltage_now', 'present', 'scope', 'temp'] as const
const USEFUL_NON_CPU_ZONE_RE = /gpu|nvme|disk|ssd|bat/i

export class LinuxLocal implements LocalCollector {
  readonly os = 'linux' as const
  private root: string
  private prev: {
    at: number
    stat: ProcStat | null
    cgroupCpuUsec: number | null
    net: NetCounter[]
    disk: DiskCounter[]
    intelGpu: IntelGpuSample | null
  } | null = null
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
    let hasDedicatedCpuHwmon = false
    for (const h of await ls('/sys/class/hwmon')) {
      const dir = `/sys/class/hwmon/${h}`
      const name = (await read(this.p(`${dir}/name`))).trim()
      const inputs: { file: string; label: string }[] = []
      for (const f of await ls(dir)) {
        const m = /^(temp\d+)_input$/.exec(f)
        if (!m) continue
        const label = (await read(this.p(`${dir}/${m[1]}_label`))).trim()
        inputs.push({ file: `${dir}/${f}`, label })
        if (classifyChip(name, label) === 'cpu') hasDedicatedCpuHwmon = true
      }
      if (!inputs.length) continue
      let dev: string | undefined
      if (/^(nvme|drivetemp)$/i.test(name)) {
        const devReal = await realpath(this.p(`${dir}/device`)).catch(() => '')
        const bn = devReal.split('/').pop() ?? ''
        if (/^(?:nvme\d+|sd[a-z]+|hd[a-z]+|vd[a-z]+|mmcblk\d+)$/.test(bn)) {
          dev = bn
        } else {
          const blocks = await ls(`${dir}/device/block`)
          if (blocks[0]) dev = blocks[0]
        }
      }
      hwmon.push({ dir, name, ...(dev ? { dev } : {}), inputs })
    }
    const thermalZones: SysfsDiscovery['thermalZones'] = []
    for (const z of await ls('/sys/class/thermal')) {
      if (!z.startsWith('thermal_zone')) continue
      const dir = `/sys/class/thermal/${z}`
      thermalZones.push({ dir, type: (await read(this.p(`${dir}/type`))).trim() })
    }
    const powerSupplies: SysfsDiscovery['powerSupplies'] = []
    for (const name of await ls('/sys/class/power_supply')) {
      const dir = `/sys/class/power_supply/${name}`
      const existing = new Set(await ls(dir))
      const files = POWER_KEYS.filter((k) => existing.has(k))
      if (files.length) powerSupplies.push({ dir, name, files })
    }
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
    const combinedCpu = (await ls('/sys/fs/cgroup')).find((name) => name === 'cpu,cpuacct' || name === 'cpuacct,cpu')
    for (const k of ['memory.limit_in_bytes', 'memory.usage_in_bytes', 'cpu.cfs_quota_us', 'cpu.cfs_period_us']) {
      const sub = k.startsWith('cpu.') ? (combinedCpu ?? 'cpu') : 'memory'
      const v = (await read(this.p(`/sys/fs/cgroup/${sub}/${k}`))).trim()
      if (v) cgroup[k] = v
    }
    const cgroupVersion: SysfsDiscovery['cgroupVersion'] =
      cgroup['memory.max'] != null || cgroup['cpu.max'] != null
        ? 'v2'
        : cgroup['memory.limit_in_bytes'] != null || cgroup['cpu.cfs_quota_us'] != null
          ? 'v1'
          : 'none'
    const nvidiaSmi = this.forceNvidia ? true : this.root ? false : await has('nvidia-smi')
    this.disco = {
      hwmon,
      hasDedicatedCpuHwmon,
      thermalZones,
      powerSupplies,
      drmBusy,
      intelDrm: { rc6: intelRc6, freq: intelFreq },
      nvidiaSmi,
      cgroup,
      combinedCpu,
      cgroupVersion
    }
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

  private async readTemps(d: SysfsDiscovery, wantAllSensors = false): Promise<TempReading[]> {
    const skipNoisy = d.hasDedicatedCpuHwmon && !wantAllSensors
    const hwReqs: { chip: string; name: string; dev?: string; label: string; file: string }[] = []
    for (const h of d.hwmon) {
      if (skipNoisy && /^(?:acpitz|iwlwifi.*)$/i.test(h.name)) continue
      for (const i of h.inputs) {
        hwReqs.push({ chip: h.dir, name: h.name, dev: h.dev, label: i.label, file: i.file })
      }
    }
    const zoneReqs = d.thermalZones.filter((z) => !d.hasDedicatedCpuHwmon || USEFUL_NON_CPU_ZONE_RE.test(z.type))
    const [hwTexts, zoneTexts] = await Promise.all([
      Promise.all(hwReqs.map((r) => read(this.p(r.file)))),
      Promise.all(zoneReqs.map((z) => read(this.p(`${z.dir}/temp`))))
    ])
    const chans: HwmonChannel[] = []
    for (let i = 0; i < hwReqs.length; i++) {
      const raw = hwTexts[i].trim()
      if (!raw) continue
      const v = Number(raw)
      if (Number.isFinite(v)) {
        const req = hwReqs[i]
        chans.push({ chip: req.chip, name: req.name, label: req.label, milli: v, ...(req.dev ? { dev: req.dev } : {}) })
      }
    }
    const zoneLines: string[] = []
    for (let i = 0; i < zoneReqs.length; i++) {
      const raw = zoneTexts[i].trim()
      if (raw) zoneLines.push(`${zoneReqs[i].type}|${raw}`)
    }
    return mergeTemps(hwmonTemps(chans), thermalZoneTemps(zoneLines.join('\n')))
  }

  private async readPower(d: SysfsDiscovery) {
    const reqs: { name: string; key: string; file: string }[] = []
    for (const ps of d.powerSupplies) {
      for (const key of ps.files) {
        reqs.push({ name: ps.name, key, file: `${ps.dir}/${key}` })
      }
    }
    const vals = await Promise.all(reqs.map((r) => read(this.p(r.file))))
    const lines: string[] = []
    for (let i = 0; i < reqs.length; i++) {
      const v = vals[i].trim()
      if (v) lines.push(`${reqs[i].name}|${reqs[i].key}|${v}`)
    }
    const parsed = parsePowerSupply(lines.join('\n'))
    return { ...batteryFromSupply(parsed), batTemps: batteryTempsFromSupply(parsed) }
  }

  /** Reads live cgroup memory & CPU counters each tick (avoids freezing container usage at startup). */
  private async readLiveCgroup(d: SysfsDiscovery): Promise<CgroupLimits> {
    if (d.cgroupVersion === 'none') return parseCgroup({})
    const kv: Record<string, string> = {}
    if (d.cgroupVersion === 'v2') {
      const [mMax, cMax] = await Promise.all([
        read(this.p('/sys/fs/cgroup/memory.max')),
        read(this.p('/sys/fs/cgroup/cpu.max'))
      ])
      if (mMax.trim()) kv['memory.max'] = mMax.trim()
      if (cMax.trim()) kv['cpu.max'] = cMax.trim()
      const hasFiniteMem = !!kv['memory.max'] && kv['memory.max'] !== 'max'
      const hasFiniteCpu = !!kv['cpu.max'] && !kv['cpu.max'].startsWith('max')
      const [mCur, mStat, cStat] = await Promise.all([
        hasFiniteMem ? read(this.p('/sys/fs/cgroup/memory.current')) : Promise.resolve(''),
        hasFiniteMem ? read(this.p('/sys/fs/cgroup/memory.stat')) : Promise.resolve(''),
        hasFiniteCpu ? read(this.p('/sys/fs/cgroup/cpu.stat')) : Promise.resolve('')
      ])
      if (mCur.trim()) kv['memory.current'] = mCur.trim()
      const fileM = /^file\s+(\d+)/m.exec(mStat)
      if (fileM) kv['memory.stat.file'] = fileM[1]
      const usecM = /^usage_usec\s+(\d+)/m.exec(cStat)
      if (usecM) kv['cpu.stat.usage_usec'] = usecM[1]
      return parseCgroup(kv)
    }
    // cgroup v1
    const [mLim, cQuota, cPeriod] = await Promise.all([
      read(this.p('/sys/fs/cgroup/memory/memory.limit_in_bytes')),
      read(this.p(`/sys/fs/cgroup/${d.combinedCpu ?? 'cpu'}/cpu.cfs_quota_us`)),
      read(this.p(`/sys/fs/cgroup/${d.combinedCpu ?? 'cpu'}/cpu.cfs_period_us`))
    ])
    if (mLim.trim()) kv['memory.limit_in_bytes'] = mLim.trim()
    if (cQuota.trim()) kv['cpu.cfs_quota_us'] = cQuota.trim()
    if (cPeriod.trim()) kv['cpu.cfs_period_us'] = cPeriod.trim()
    const parsedLimits = parseCgroup(kv)
    const [mUse, mStat, cAcct] = await Promise.all([
      parsedLimits.memLimit != null ? read(this.p('/sys/fs/cgroup/memory/memory.usage_in_bytes')) : Promise.resolve(''),
      parsedLimits.memLimit != null ? read(this.p('/sys/fs/cgroup/memory/memory.stat')) : Promise.resolve(''),
      parsedLimits.cpuLimit != null ? read(this.p(`/sys/fs/cgroup/${d.combinedCpu ?? 'cpuacct'}/cpuacct.usage`)) : Promise.resolve('')
    ])
    if (mUse.trim()) kv['memory.usage_in_bytes'] = mUse.trim()
    const cacheM = /^cache\s+(\d+)/m.exec(mStat)
    if (cacheM) kv['memory.stat.cache'] = cacheM[1]
    if (cAcct.trim()) kv['cpuacct.usage'] = cAcct.trim()
    return parseCgroup(kv)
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
    const [statT, memT, loadT, upT, netT, dsT, intel1, cg1] = await Promise.all([
      read(this.p('/proc/stat')),
      read(this.p('/proc/meminfo')),
      read(this.p('/proc/loadavg')),
      read(this.p('/proc/uptime')),
      read(this.p('/proc/net/dev')),
      read(this.p('/proc/diskstats')),
      wantIntel ? this.readIntelGpu(d) : Promise.resolve(null),
      this.readLiveCgroup(d)
    ])
    let stat = parseProcStat(statT)
    let intelCur = intel1
    let cg = cg1
    const net = parseNetDev(netT)
    const disk = parseDiskstats(dsT)
    const prev = this.prev
    let now = o.now ?? Date.now()
    let dtMs = prev ? now - prev.at : 0
    let dt = dtMs / 1000
    let cpu = prev?.stat && stat ? cpuDelta(prev.stat.total, stat.total) : null
    let cores = prev?.stat && stat ? coreDeltas(prev.stat.cores, stat.cores) : null
    let intelUtil = prev?.intelGpu && intelCur ? intelGpuUtil(prev.intelGpu.rc6Ms, intelCur.rc6Ms, dtMs) : null
    let containerCpu = cg.cpuLimit != null ? cgroupCpuPct(prev?.cgroupCpuUsec, cg.cpuUsageUsec, dt, cg.cpuLimit) : null
    if ((!prev?.stat || (wantIntel && !prev?.intelGpu)) && (stat || intelCur) && this.firstDeltaMs > 0) {
      await new Promise((r) => setTimeout(r, this.firstDeltaMs))
      const [stat2T, intel2, cg2] = await Promise.all([
        read(this.p('/proc/stat')),
        wantIntel ? this.readIntelGpu(d) : Promise.resolve(null),
        cg.cpuLimit != null ? this.readLiveCgroup(d) : Promise.resolve(cg)
      ])
      const elapsedMs = Math.max(1, performance.now() - mono0)
      dtMs = elapsedMs
      dt = elapsedMs / 1000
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
      if (cg.cpuLimit != null && cg2.cpuUsageUsec != null) {
        containerCpu = cgroupCpuPct(cg.cpuUsageUsec, cg2.cpuUsageUsec, elapsedMs / 1000, cg2.cpuLimit)
        cg = cg2
      }
    }
    this.prev = { at: now, stat, cgroupCpuUsec: cg.cpuUsageUsec, net, disk, intelGpu: intelCur }

    let mem = memFromMeminfo(parseMeminfo(memT))
    if (mem) {
      mem = applyCgroupMem(mem, cg)
      if (this.wsl && mem.quota == null) mem = { ...mem, quota: 'wsl' }
    }
    const [hwTemps, powerRead, disks] = await Promise.all([
      o.wantTemps !== false ? this.readTemps(d, o.wantAllSensors === true) : Promise.resolve([] as TempReading[]),
      this.readPower(d),
      this.readDisks(now, o.diskMaxAgeSec)
    ])
    const { battery, acOnline, batTemps } = powerRead
    const temps = hwTemps.some((t) => t.src === 'battery') ? hwTemps : hwTemps.concat(batTemps)
    const source: PowerSource = battery ? (acOnline === false ? (battery.pct <= 20 || battery.lowPower ? 'low' : 'battery') : 'ac') : 'ac'
    const rates = prev ? netRates(prev.net, net, dt) : []

    let gpu: GpuInfo | null = null
    const hybrid = d.nvidiaSmi && !!battery
    const dgpuAllowedNow = o.dgpuAllowed && !(hybrid && o.blockDgpuOnBattery !== false && source !== 'ac')
    if (d.nvidiaSmi) {
      gpu = await this.nvidia.read(now, hybrid, dgpuAllowedNow, o.dgpuOnce)
    } else if (d.drmBusy.length) {
      const rawVals = await Promise.all(d.drmBusy.map((f) => read(this.p(f))))
      const vals = rawVals.filter((s) => s.trim()).map(Number).filter((v) => Number.isFinite(v) && v >= 0 && v <= 100)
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
    const disksWithTemp = attachDiskTemps(disks.list, allTemps)
    const effectiveCores = cg.cpuLimit != null && cg.cpuLimit > 0 ? Math.max(1, Math.round(cg.cpuLimit * 10) / 10) : info.cores
    const cpuPct =
      containerCpu != null
        ? Math.round(containerCpu * 10) / 10
        : cpu
          ? cg.cpuLimit != null && cg.cpuLimit < info.cores
            ? Math.min(100, (cpu.pct * info.cores) / cg.cpuLimit)
            : cpu.pct
          : null

    const metrics: Metrics = {
      at: now,
      cpu: cpuPct,
      cores,
      cpuSplit: cpu ? { user: cpu.user, sys: cpu.sys, iowait: cpu.iowait } : null,
      load: parseLoadavg(loadT),
      mem,
      temps: allTemps,
      disks: disksWithTemp,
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
      cgroupQuota: (mem?.quota === 'cgroup' || cg.cpuLimit != null) && cg.version !== 'none' ? cg.version : 'none',
      thermalSource: d.hwmon.length ? 'hwmon' : d.thermalZones.length ? 'thermal-zone' : 'none',
      gpuSource: d.nvidiaSmi ? 'nvidia' : d.drmBusy.length ? 'amd-drm' : d.intelDrm.rc6.length ? 'intel-drm' : 'none',
      hasBattery: !!battery,
      hasHybridDgpu: hybrid
    }
    return {
      metrics,
      info: effectiveCores !== info.cores ? { ...info, cores: Math.round(effectiveCores) || info.cores } : info,
      caps,
      power: { source, pct: battery?.pct ?? null },
      nics: rates
    }
  }

  procs() {
    return posixProcs()
  }

  async close(): Promise<void> {}
}
