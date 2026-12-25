// Parsers for Linux /proc and /sys text. The same functions read local files directly and
// the sections a remote host returns, so GNU, BusyBox, ARM and container hosts share one path.

import type { BatteryInfo, DiskInfo, MemInfo, TempReading, TempSource } from '../../shared/types.ts'

export interface CpuTimes {
  user: number
  nice: number
  system: number
  idle: number
  iowait: number
  irq: number
  softirq: number
  steal: number
}

export interface ProcStat {
  total: CpuTimes
  cores: CpuTimes[]
}

const num = (s: string | undefined): number => {
  const n = Number(s)
  return Number.isFinite(n) ? n : 0
}

const MAX_PROC_CORES = 1024
const MAX_CORE_INDEX = 4096

export function parseProcStat(text: string): ProcStat | null {
  let total: CpuTimes | null = null
  const coreMap = new Map<number, CpuTimes>()
  for (const line of text.split('\n')) {
    const m = /^cpu(\d*)\s+(.*)$/.exec(line.trim())
    if (!m) continue
    const f = m[2].split(/\s+/).map(num)
    const t: CpuTimes = {
      user: f[0] ?? 0,
      nice: f[1] ?? 0,
      system: f[2] ?? 0,
      idle: f[3] ?? 0,
      iowait: f[4] ?? 0,
      irq: f[5] ?? 0,
      softirq: f[6] ?? 0,
      steal: f[7] ?? 0
    }
    if (m[1] === '') total = t
    else {
      const idx = Number(m[1])
      if (Number.isInteger(idx) && idx >= 0 && idx < MAX_CORE_INDEX && (coreMap.has(idx) || coreMap.size < MAX_PROC_CORES)) {
        coreMap.set(idx, t)
      }
    }
  }
  const cores = [...coreMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
  return total ? { total, cores } : null
}

const busy = (t: CpuTimes) => t.user + t.nice + t.system + t.irq + t.softirq + t.steal
const all = (t: CpuTimes) => busy(t) + t.idle + t.iowait

/** CPU usage between two readings, or null when the counters went backwards (reboot, sleep). */
export function cpuDelta(prev: CpuTimes, cur: CpuTimes): { pct: number; user: number; sys: number; iowait: number } | null {
  const dAll = all(cur) - all(prev)
  if (dAll <= 0) return null
  const dBusy = busy(cur) - busy(prev)
  if (dBusy < 0) return null
  const share = (v: number) => Math.max(0, Math.min(100, (v / dAll) * 100))
  return {
    pct: share(dBusy),
    user: share(cur.user + cur.nice - prev.user - prev.nice),
    sys: share(cur.system + cur.irq + cur.softirq - prev.system - prev.irq - prev.softirq),
    iowait: share(cur.iowait - prev.iowait)
  }
}

export function coreDeltas(prev: CpuTimes[], cur: CpuTimes[]): number[] | null {
  if (!prev.length || prev.length !== cur.length) return null
  const out: number[] = []
  for (let i = 0; i < cur.length; i++) {
    const d = cpuDelta(prev[i], cur[i])
    out.push(d ? d.pct : 0)
  }
  return out
}

export type Meminfo = Record<string, number>

/** `/proc/meminfo` in bytes. */
export function parseMeminfo(text: string): Meminfo {
  const out: Meminfo = {}
  for (const line of text.split('\n')) {
    const m = /^([\w()]+):\s+(\d+)(?:\s+kB)?/.exec(line)
    if (m) out[m[1]] = Number(m[2]) * (line.includes('kB') ? 1024 : 1)
  }
  return out
}

/** Memory from /proc/meminfo; used = total − MemAvailable (the kernel's own estimate). */
export function memFromMeminfo(mi: Meminfo): MemInfo | null {
  const total = mi.MemTotal
  if (!total) return null
  const avail = mi.MemAvailable ?? (mi.MemFree ?? 0) + (mi.Buffers ?? 0) + (mi.Cached ?? 0)
  const cache = (mi.Buffers ?? 0) + (mi.Cached ?? 0) + (mi.SReclaimable ?? 0) - (mi.Shmem ?? 0)
  const used = Math.max(0, total - avail)
  return {
    totalBytes: total,
    usedBytes: used,
    cacheBytes: Math.max(0, Math.min(cache, total - used)),
    swapTotalBytes: mi.SwapTotal ?? 0,
    swapUsedBytes: Math.max(0, (mi.SwapTotal ?? 0) - (mi.SwapFree ?? 0)),
    quota: null
  }
}

/** Unlimited cgroup values: `max`, or v1's page-rounded LONG_MAX. */
const CGROUP_UNLIMITED = 2 ** 60

export interface CgroupLimits {
  version: 'v1' | 'v2' | 'none'
  memLimit: number | null
  memUsage: number | null
  memCache: number | null
  cpuLimit: number | null
  /** Cumulative container CPU usage in microseconds (from cgroup v2 `cpu.stat usage_usec` or v1 `cpuacct.usage` / 1000). */
  cpuUsageUsec: number | null
}

/** Reads `key=value` lines produced from cgroup files (see the remote script and local reader). */
export function parseCgroup(kv: Record<string, string>): CgroupLimits {
  const v2 = kv['memory.max'] != null || kv['cpu.max'] != null || kv['cpu.stat.usage_usec'] != null
  const v1 = kv['memory.limit_in_bytes'] != null || kv['cpu.cfs_quota_us'] != null || kv['cpuacct.usage'] != null
  const lim = (s: string | undefined) => {
    if (s == null || s === 'max') return null
    const n = Number(s)
    return Number.isFinite(n) && n > 0 && n < CGROUP_UNLIMITED ? n : null
  }
  const counter = (s: string | undefined) => {
    if (s == null || s === '') return null
    const n = Number(s)
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  if (v2) {
    let cpuLimit: number | null = null
    const cm = (kv['cpu.max'] ?? '').trim().split(/\s+/)
    const quota = cm[0] && cm[0] !== 'max' ? Number(cm[0]) : Number.NaN
    const period = Number(cm[1])
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      const ratio = quota / period
      if (Number.isFinite(ratio) && ratio > 0) cpuLimit = ratio
    }
    const stat = kv['memory.stat.file']
    return {
      version: 'v2',
      memLimit: lim(kv['memory.max']),
      memUsage: counter(kv['memory.current']),
      memCache: stat ? num(stat) : null,
      cpuLimit,
      cpuUsageUsec: counter(kv['cpu.stat.usage_usec'])
    }
  }
  if (v1) {
    const q = Number(kv['cpu.cfs_quota_us']), p = Number(kv['cpu.cfs_period_us'])
    const stat = kv['memory.stat.cache']
    const ratio = Number.isFinite(q) && Number.isFinite(p) && q > 0 && p > 0 ? q / p : null
    const ns = counter(kv['cpuacct.usage'])
    return {
      version: 'v1',
      memLimit: lim(kv['memory.limit_in_bytes']),
      memUsage: counter(kv['memory.usage_in_bytes']),
      memCache: stat ? num(stat) : null,
      cpuLimit: ratio != null && Number.isFinite(ratio) && ratio > 0 ? ratio : null,
      cpuUsageUsec: ns != null ? ns / 1000 : null
    }
  }
  return { version: 'none', memLimit: null, memUsage: null, memCache: null, cpuLimit: null, cpuUsageUsec: null }
}

/**
 * Container CPU utilization (0..100%) from two cumulative cgroup CPU usage readings (in µs)
 * normalized by the container's CPU core quota (`cpuLimit`). Returns null on invalid or backward deltas.
 */
export function cgroupCpuPct(prevUsec: number | null | undefined, curUsec: number | null | undefined, dtSec: number, cpuLimit: number | null): number | null {
  if (prevUsec == null || curUsec == null || cpuLimit == null || !Number.isFinite(dtSec) || dtSec <= 0 || !Number.isFinite(cpuLimit) || cpuLimit <= 0) {
    return null
  }
  const dUsec = curUsec - prevUsec
  if (!Number.isFinite(dUsec) || dUsec < 0) return null
  return Math.max(0, Math.min(100, (dUsec / 1e6 / (dtSec * cpuLimit)) * 100))
}

/**
 * Applies a container memory limit when it is tighter than physical RAM: the denominator
 * becomes the limit and usage comes from the cgroup (minus reclaimable page cache).
 */
export function applyCgroupMem(mem: MemInfo, cg: CgroupLimits): MemInfo {
  if (cg.memLimit == null || cg.memLimit >= mem.totalBytes) return mem
  const cache = cg.memCache ?? 0
  const usage = cg.memUsage != null ? Math.max(0, cg.memUsage - cache) : Math.min(mem.usedBytes, cg.memLimit)
  return {
    ...mem,
    totalBytes: cg.memLimit,
    usedBytes: Math.min(usage, cg.memLimit),
    cacheBytes: Math.max(0, Math.min(cache, cg.memLimit - Math.min(usage, cg.memLimit))),
    quota: 'cgroup'
  }
}

export function parseLoadavg(text: string): [number, number, number] | null {
  const f = text.trim().split(/\s+/).map(Number)
  return f.length >= 3 && f.slice(0, 3).every(Number.isFinite) ? [f[0], f[1], f[2]] : null
}

export function parseUptime(text: string): number | null {
  const n = Number(text.trim().split(/\s+/)[0])
  return Number.isFinite(n) ? n : null
}

export interface NetCounter {
  iface: string
  rx: number
  tx: number
}

const VIRTUAL_NIC = /^(lo|docker\d*|br-|veth|virbr|vnet|cni|flannel|cali|tun|tap|wg|zt|tailscale|ip6tnl|sit|dummy|bond_slave|kube)/

export function parseNetDev(text: string): NetCounter[] {
  const out: NetCounter[] = []
  for (const line of text.split('\n')) {
    const m = /^\s*([^:\s]+):\s*(.*)$/.exec(line)
    if (!m) continue
    const f = m[2].trim().split(/\s+/).map(num)
    if (f.length < 9) continue
    out.push({ iface: m[1], rx: f[0], tx: f[8] })
  }
  return out
}

export const isPhysicalNic = (iface: string): boolean => !VIRTUAL_NIC.test(iface)

export interface NetRate {
  iface: string
  rxBps: number
  txBps: number
}

/** Per-interface rates between two readings, physical interfaces only, busiest first. */
export function netRates(prev: NetCounter[], cur: NetCounter[], dtSec: number): NetRate[] {
  if (!Number.isFinite(dtSec) || dtSec <= 0) return []
  const before = new Map(prev.map((n) => [n.iface, n]))
  const out: NetRate[] = []
  for (const n of cur) {
    if (!isPhysicalNic(n.iface)) continue
    const p = before.get(n.iface)
    if (!p || !Number.isFinite(n.rx) || !Number.isFinite(n.tx) || !Number.isFinite(p.rx) || !Number.isFinite(p.tx)) continue
    if (n.rx < p.rx || n.tx < p.tx) continue
    const rxBps = (n.rx - p.rx) / dtSec
    const txBps = (n.tx - p.tx) / dtSec
    if (!Number.isFinite(rxBps) || !Number.isFinite(txBps)) continue
    out.push({ iface: n.iface, rxBps, txBps })
  }
  return out.sort((a, b) => b.rxBps + b.txBps - (a.rxBps + a.txBps))
}

export interface DiskCounter {
  dev: string
  readBytes: number
  writeBytes: number
}

const WHOLE_DISK = /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/

/** Whole physical disks from /proc/diskstats (sectors are 512 bytes). */
export function parseDiskstats(text: string): DiskCounter[] {
  const out: DiskCounter[] = []
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length < 10 || !WHOLE_DISK.test(f[2])) continue
    out.push({ dev: f[2], readBytes: num(f[5]) * 512, writeBytes: num(f[9]) * 512 })
  }
  return out
}

export function ioRate(prev: DiskCounter[], cur: DiskCounter[], dtSec: number): { readBps: number; writeBps: number } | null {
  if (!Number.isFinite(dtSec) || dtSec <= 0 || !prev.length) return null
  const before = new Map(prev.map((d) => [d.dev, d]))
  let r = 0, w = 0
  for (const d of cur) {
    const p = before.get(d.dev)
    if (!p || !Number.isFinite(d.readBytes) || !Number.isFinite(d.writeBytes) || !Number.isFinite(p.readBytes) || !Number.isFinite(p.writeBytes)) continue
    if (d.readBytes < p.readBytes || d.writeBytes < p.writeBytes) continue
    r += d.readBytes - p.readBytes
    w += d.writeBytes - p.writeBytes
  }
  const readBps = r / dtSec
  const writeBps = w / dtSec
  return Number.isFinite(readBps) && Number.isFinite(writeBps) ? { readBps, writeBps } : null
}

export interface MountEntry {
  dev: string
  mount: string
  fs: string
}

const VIRTUAL_FS = new Set([
  'tmpfs', 'devtmpfs', 'overlay', 'overlayfs', 'squashfs', 'efivarfs', 'proc', 'sysfs', 'cgroup', 'cgroup2',
  'devpts', 'mqueue', 'debugfs', 'tracefs', 'securityfs', 'pstore', 'bpf', 'autofs', 'fusectl', 'configfs',
  'hugetlbfs', 'binfmt_misc', 'nsfs', 'ramfs', 'rpc_pipefs', 'rootfs', 'selinuxfs', 'none', 'aufs', 'shm',
  'devfs', 'nfs', 'nfs4', 'nfsd', 'cifs', 'smb3', 'sshfs', 'glusterfs', 'ceph', 'afpfs', 'davfs',
  'drvfs', '9p', 'virtiofs', 'zram',
  'iso9660', 'udf', 'erofs', 'cramfs'
])

const SYSTEM_MOUNT = /^\/(proc|sys|dev|run|snap|boot)(\/|$)|^\/mnt\/wslg(\/|$)|^\/usr\/lib\/wsl(\/|$)|^\/init$|^\/var\/lib\/(docker|containers|kubelet|snapd)\//

const unescapeMount = (s: string) => s.replace(/\\(\d{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))

export function parseMounts(text: string): MountEntry[] {
  const out: MountEntry[] = []
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length < 3) continue
    out.push({ dev: f[0], mount: unescapeMount(f[1]), fs: f[2] })
  }
  return out
}

/** Real partitions only: drops virtual filesystems, read-only image formats, loop and snap images, system mounts and bind duplicates. */
export function realMounts(mounts: MountEntry[]): { real: MountEntry[]; filtered: number } {
  const byDev = new Map<string, MountEntry>()
  let filtered = 0
  for (const m of mounts) {
    const virtual =
      VIRTUAL_FS.has(m.fs) ||
      m.fs.startsWith('fuse.') ||
      m.fs === 'fuse' ||
      m.dev.startsWith('/dev/loop') ||
      !(m.dev.startsWith('/') || m.fs === 'zfs' || m.fs === 'btrfs') ||
      SYSTEM_MOUNT.test(m.mount)
    if (virtual) {
      filtered++
      continue
    }
    const cur = byDev.get(m.dev)
    if (cur) {
      filtered++
      if (m.mount.length < cur.mount.length) byDev.set(m.dev, m)
    } else byDev.set(m.dev, m)
  }
  return { real: [...byDev.values()], filtered }
}

export interface DfRow {
  dev: string
  sizeBytes: number
  usedBytes: number
  availBytes: number
  mount: string
}

/** POSIX `df -kP` (GNU, BusyBox and BSD all honour -P), sizes in KiB. */
export function parseDfP(text: string): DfRow[] {
  const out: DfRow[] = []
  for (const line of text.split('\n').slice(1)) {
    const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+\d+%\s+(.+)$/.exec(line.trim())
    if (!m) continue
    out.push({
      dev: m[1],
      sizeBytes: Number(m[2]) * 1024,
      usedBytes: Number(m[3]) * 1024,
      availBytes: Math.max(0, Number(m[4])) * 1024,
      mount: m[5]
    })
  }
  return out
}

/** One hwmon temperature channel: `hwmonN|name|label|millidegrees[|dev]`. */
export interface HwmonChannel {
  chip: string
  name: string
  label: string
  milli: number
  /** Backing block device basename (e.g. `nvme0`, `sda`) for disk sensors when known. */
  dev?: string
}

export function parseHwmonLines(text: string): HwmonChannel[] {
  const out: HwmonChannel[] = []
  for (const line of text.split('\n')) {
    const f = line.split('|')
    if (f.length < 4) continue
    const milli = Number(f[3])
    if (!Number.isFinite(milli)) continue
    const dev = f[4]?.trim() || undefined
    out.push({ chip: f[0], name: f[1].trim(), label: f[2].trim(), milli, ...(dev ? { dev } : {}) })
  }
  return out
}

const CPU_CHIPS = /^(k10temp|coretemp|zenpower|cpu_thermal|cpu-thermal|soc_thermal|soc-thermal|cputemp|apple_soc|scpi_sensors|bcm2835_thermal|rpi_volt|thinkpad_cpu|aml_thermal|mtktscpu|tegra|cpu\d*_thermal)/i
const GPU_CHIPS = /^(amdgpu|radeon|nouveau|i915|xe|nvidia)/i
const BAT_CHIPS = /^(bat\d*|battery|sbs-battery|max17\d+|bq27\d+|axp20x_battery)/i
const BOARD_CHIPS = /^(nct\d+|it\d+|thinkpad|dell_smm|asus|pch_|w83|f71|sch5|gigabyte|ec_|lm\d+)/i

export function classifyChip(name: string, label: string): TempSource {
  if (/^(nvme|drivetemp)$/i.test(name)) return 'disk'
  if (CPU_CHIPS.test(name)) return 'cpu'
  if (GPU_CHIPS.test(name)) return 'gpu'
  if (BAT_CHIPS.test(name) || /battery/i.test(label)) return 'battery'
  // acpitz is noisy ACPI board telemetry and must never masquerade as a dedicated CPU sensor.
  if (/^acpitz$/i.test(name)) return 'other'
  if (BOARD_CHIPS.test(name)) return /cpu|package|tctl|tdie/i.test(label) ? 'cpu' : 'other'
  return 'other'
}

const plausible = (c: number) => c > 0 && c < 150

/** Temperatures from hwmon, with readable labels; implausible values are dropped. */
export function hwmonTemps(chans: HwmonChannel[]): TempReading[] {
  const out: TempReading[] = []
  const seen = new Map<string, number>()
  for (const ch of chans) {
    const c = ch.milli / 1000
    if (!plausible(c)) continue
    // Unlabelled channels of one chip (ACPI zones) would all read "acpitz": number the repeats.
    const base = ch.label ? `${ch.name} ${ch.label}` : ch.name
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    out.push({
      src: classifyChip(ch.name, ch.label),
      label: n > 1 ? `${base} #${n}` : base,
      c: Math.round(c * 10) / 10,
      ...(ch.dev ? { dev: ch.dev } : {})
    })
  }
  return out
}

/**
 * Attributes disk temperature sensors (`src === 'disk'`) to matching physical partitions
 * by backing device prefix (`nvme0` → `nvme0n1p7`, `sda` → `sda2`). Prefers NVMe `Composite`
 * per device when multiple channels exist on the same controller.
 */
export function attachDiskTemps(disks: DiskInfo[], temps: TempReading[]): DiskInfo[] {
  if (!disks.length || !temps.length) return disks
  const diskSensors = temps.filter((t) => t.src === 'disk' && Number.isFinite(t.c))
  if (!diskSensors.length) return disks
  const byDev = new Map<string, TempReading[]>()
  for (const s of diskSensors) {
    const key = s.dev?.toLowerCase()
    if (!key) continue
    const list = byDev.get(key) ?? []
    list.push(s)
    byDev.set(key, list)
  }
  if (!byDev.size) return disks
  const pickTemp = (list: TempReading[]): number => {
    const comp = list.filter((t) => /\bcomposite\b/i.test(t.label))
    return Math.max(...(comp.length ? comp : list).map((t) => t.c))
  }
  return disks.map((d) => {
    const clean = d.dev.replace(/^\/dev\//, '').toLowerCase()
    // Match exact device or controller prefix (`nvme0` matches `nvme0n1p7`, `sda` matches `sda2`, avoid `nvme1` matching `nvme10`).
    let matched: TempReading[] | undefined
    for (const [devKey, sensors] of byDev) {
      if (clean === devKey) {
        matched = sensors
        break
      }
      if (clean.startsWith(devKey)) {
        const next = clean[devKey.length]
        if (next === 'n' || next === 'p' || (/^[a-z]+$/.test(devKey) && /^\d$/.test(next ?? ''))) {
          matched = sensors
          break
        }
      }
    }
    return matched ? { ...d, tempC: pickTemp(matched) } : d
  })
}

/** `type|millidegrees` lines from /sys/class/thermal/thermal_zone*. */
export function thermalZoneTemps(text: string): TempReading[] {
  const out: TempReading[] = []
  for (const line of text.split('\n')) {
    const [type, v] = line.split('|')
    const c = Number(v) / 1000
    if (!type || !plausible(c)) continue
    const t = type.trim()
    const src: TempSource = /^acpitz$/i.test(t)
      ? 'other'
      : /x86_pkg_temp|cpu|soc|tcpu|cpu-thermal|cpuss|big|little|bcm2835|aml/i.test(t)
        ? 'cpu'
        : /gpu/i.test(t)
          ? 'gpu'
          : /nvme|disk|ssd/i.test(t)
            ? 'disk'
            : /bat|battery/i.test(t)
              ? 'battery'
              : 'other'
    out.push({ src, label: t, c: Math.round(c * 10) / 10 })
  }
  return out
}

/**
 * Merges hwmon and thermal-zone readings:
 * - Dedicated hwmon CPU sensors (`coretemp`, `k10temp`, `zenpower`, `cpu_thermal`) always win;
 *   `acpitz` stays `'other'` and never overwrites CPU temperature.
 * - Even when hwmon already provides CPU readings, dedicated non-CPU thermal-zone readings
 *   (GPU/disk/battery) are still merged.
 * - When hwmon has no CPU sensor, dedicated thermal-zone CPU/GPU/disk/battery readings fill in.
 * - `acpitz` acts as a fallback `src: 'cpu'` ONLY when no dedicated CPU sensor exists anywhere.
 */
export function mergeTemps(hw: TempReading[], zones: TempReading[]): TempReading[] {
  const zoneNonCpu = zones.filter((z) => z.src === 'gpu' || z.src === 'disk' || z.src === 'battery')
  if (hw.some((t) => t.src === 'cpu')) return hw.concat(zoneNonCpu)
  const zoneUseful = zones.filter((z) => z.src === 'cpu' || z.src === 'gpu' || z.src === 'disk' || z.src === 'battery')
  if (zoneUseful.some((z) => z.src === 'cpu')) return hw.concat(zoneUseful)
  // Fallback: no dedicated CPU sensor exists in hwmon or thermal_zone; promote acpitz as last resort.
  const hasHwAcpi = hw.some((t) => /^acpitz\b/i.test(t.label))
  if (hasHwAcpi) {
    const promoted = hw.map((t) => (/^acpitz\b/i.test(t.label) ? { ...t, src: 'cpu' as const } : t))
    return promoted.concat(zoneUseful)
  }
  const zoneAcpi = zones.filter((z) => /^acpitz\b/i.test(z.label)).map((z) => ({ ...z, src: 'cpu' as const }))
  return hw.concat(zoneUseful, zoneAcpi)
}

/** Extracts battery temperatures (tenths of °C) from `/sys/class/power_supply/BAT* /temp`. */
export function batteryTempsFromSupply(ps: Map<string, Record<string, string>>): TempReading[] {
  const out: TempReading[] = []
  for (const [name, v] of ps) {
    if ((v.type ?? '').toLowerCase() !== 'battery' || v.scope?.toLowerCase() === 'device' || v.present === '0') continue
    const raw = Number(v.temp)
    if (!Number.isFinite(raw)) continue
    const c = raw / 10
    if (c > 0 && c < 100) out.push({ src: 'battery', label: `${name} temp`, c: Math.round(c * 10) / 10 })
  }
  return out
}

/** `/sys/class/power_supply/<name>/<key>` flattened as `name|key|value` lines. */
export function parsePowerSupply(text: string): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>()
  for (const line of text.split('\n')) {
    const [name, key, ...rest] = line.split('|')
    if (!name || !key) continue
    const cur = out.get(name) ?? {}
    cur[key.trim()] = rest.join('|').trim()
    out.set(name, cur)
  }
  return out
}

export function batteryFromSupply(ps: Map<string, Record<string, string>>): { battery: BatteryInfo | null; acOnline: boolean | null } {
  let battery: BatteryInfo | null = null
  let acOnline: boolean | null = null
  for (const [, v] of ps) {
    const type = (v.type ?? '').toLowerCase()
    if (type === 'mains' || type === 'usb' || type === 'usb_c' || type === 'usb_pd') {
      if (v.online != null) acOnline = (acOnline ?? false) || v.online === '1'
    } else if (type === 'battery' && v.scope?.toLowerCase() !== 'device' && v.present !== '0') {
      const pct = Number(v.capacity)
      if (!Number.isFinite(pct)) continue
      const status = (v.status ?? '').toLowerCase()
      const state: BatteryInfo['state'] =
        status === 'charging'
          ? 'charging'
          : status === 'discharging'
            ? 'discharging'
            : status === 'full'
              ? 'full'
              : status === 'not charging'
                ? pct >= 100
                  ? 'full'
                  : 'plugged'
                : 'unknown'
      const uW = Number(v.power_now)
      const watts = Number.isFinite(uW) && uW > 0 ? uW / 1e6 : (() => {
        const uA = Number(v.current_now), uV = Number(v.voltage_now)
        return Number.isFinite(uA) && Number.isFinite(uV) && uA > 0 && uV > 0 ? (uA * uV) / 1e12 : null
      })()
      let minutesLeft: number | null = null
      const eNow = Number(v.energy_now), eFull = Number(v.energy_full)
      if (watts && Number.isFinite(eNow) && eNow > 0) {
        const wh = eNow / 1e6
        if (state === 'discharging') minutesLeft = Math.round((wh / watts) * 60)
        else if (state === 'charging' && Number.isFinite(eFull) && eFull > eNow) minutesLeft = Math.round(((eFull - eNow) / 1e6 / watts) * 60)
      }
      battery = { pct: Math.max(0, Math.min(100, pct)), state, minutesLeft, watts: watts ? Math.round(watts * 10) / 10 : null, lowPower: false }
    }
  }
  if (battery && acOnline == null) acOnline = battery.state !== 'discharging'
  return { battery, acOnline }
}

/** `key=value` lines from /etc/os-release → `Ubuntu 24.04` style label. */
export function osReleaseLabel(text: string): string | null {
  const kv: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const m = /^(\w+)=(.*)$/.exec(line.trim())
    if (m) kv[m[1]] = m[2].replace(/^"|"$/g, '')
  }
  const name = kv.NAME?.replace(/ GNU\/Linux$/, '').replace(/ Linux$/, '')
  const ver = kv.VERSION_ID
  if (name && ver) return `${name} ${ver.replace(/^(\d+\.\d+)\.\d+$/, '$1')}`
  return kv.PRETTY_NAME || name || null
}

/** `model name` (x86) or `Model` / `Hardware` (ARM) from /proc/cpuinfo. */
export function cpuModelFromCpuinfo(text: string): string | null {
  for (const key of ['model name', 'Model', 'Hardware', 'cpu model']) {
    const m = new RegExp(`^${key}\\s*:\\s*(.+)$`, 'm').exec(text)
    if (m) return m[1].replace(/\s+/g, ' ').replace(/\(R\)|\(TM\)/g, '').replace(/ CPU @ .*$/, '').replace(/ \d+-Core Processor$/, '').trim()
  }
  return null
}

/** AMD `gpu_busy_percent` values, one per card. */
export function parseDrmBusy(text: string): number[] {
  return text
    .split('\n')
    .map((l) => l.split('|').pop()?.trim() ?? '')
    .filter((v) => /^\d+(\.\d+)?$/.test(v))
    .map(Number)
    .filter((n) => n <= 100)
}

export interface IntelGpuSample {
  /** Cumulative RC6 / GT idle residency counters in milliseconds, keyed by stable tile id (e.g. `card0/gt0`). */
  rc6Ms: Record<string, number>
  /** Maximum active clock frequency in MHz across tiles/cards, when readable. */
  freqMhz: number | null
}

const MAX_INTEL_FREQ_MHZ = 100_000

/** Parses `rc6|<tile>|<ms>` and `freq|<tile>|<mhz>` lines emitted for Intel DRM (`i915` / `xe`). */
export function parseIntelGpuLines(text: string): IntelGpuSample | null {
  const rc6Ms: Record<string, number> = {}
  let freqMhz: number | null = null
  for (const line of text.split('\n')) {
    const parts = line.trim().split('|')
    if (parts.length < 3) continue
    const kind = parts[0]
    const key = parts[1].trim()
    const raw = parts[2].trim()
    if (!key || !/^\d+(\.\d+)?$/.test(raw)) continue
    const val = Number(raw)
    if (!Number.isFinite(val) || val < 0) continue
    if (kind === 'rc6') {
      rc6Ms[key] = val
    } else if (kind === 'freq' && val <= MAX_INTEL_FREQ_MHZ) {
      freqMhz = freqMhz == null ? Math.round(val) : Math.max(freqMhz, Math.round(val))
    }
  }
  return Object.keys(rc6Ms).length > 0 ? { rc6Ms, freqMhz } : null
}

/**
 * Computes Intel GPU busy percentage (`0..100`) from two cumulative RC6/idle residency snapshots.
 * Multi-tile GPUs evaluate each tile independently (`100 - Δrc6 / Δt`) and take `max(busy)` so an
 * idle media tile (`gt1`) never drags down active render/compute (`gt0`).
 * Returns `null` when `dtMs <= 0` or every tile exhibits counter wraparound (`Δrc6 < 0`) or a
 * suspend/clock jump (`Δrc6 > dtMs * 1.5`).
 */
export function intelGpuUtil(prev: Record<string, number>, cur: Record<string, number>, dtMs: number): number | null {
  if (!Number.isFinite(dtMs) || dtMs <= 0) return null
  const busyVals: number[] = []
  for (const [key, curVal] of Object.entries(cur)) {
    const prevVal = prev[key]
    if (prevVal === undefined || !Number.isFinite(curVal) || !Number.isFinite(prevVal) || curVal < 0 || prevVal < 0) continue
    const dRc6 = curVal - prevVal
    if (!Number.isFinite(dRc6) || dRc6 < 0 || dRc6 > dtMs * 1.5) continue
    const busy = Math.max(0, Math.min(100, 100 - (dRc6 / dtMs) * 100))
    busyVals.push(busy)
  }
  if (!busyVals.length) return null
  return Math.round(Math.max(...busyVals) * 10) / 10
}
