// The single combined POSIX shell command a remote host runs per tick, and the parser that
// turns its sectioned output into Metrics. One script serves GNU and BusyBox Linux, ARM boards,
// containers (cgroup v1 and v2), WSL distributions and remote macOS: it branches on `uname -s`
// on the remote side, so macOS never receives a /proc command.

import { selectComponentTemp } from '../../shared/health.ts'
import { defaultCaps } from '../caps.ts'
import type { HostCapabilities, HostInfo, Metrics, TempReading } from '../../shared/types.ts'
import {
  applyCgroupMem,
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
  parseDfP,
  parseDiskstats,
  parseDrmBusy,
  parseHwmonLines,
  parseIntelGpuLines,
  parseLoadavg,
  parseMeminfo,
  parseMounts,
  parseNetDev,
  parseProcStat,
  parseUptime,
  realMounts,
  thermalZoneTemps,
  type DiskCounter,
  type IntelGpuSample,
  type NetCounter,
  type ProcStat
} from '../parsers/linux.ts'
import {
  chipLabel,
  isMacUserVolume,
  isPhysicalMacNic,
  MACOS_IOHID_JXA,
  MACOS_IOHID_PY,
  memFromVmStat,
  parseIoregGpu,
  parseMacIohid,
  parseMacLoad,
  parseMacmon,
  parseMacMounts,
  parseNetstatIb,
  parseOsxCpuTemp,
  parsePmsetBatt,
  parseSmctemp,
  parseSwapUsage,
  parseSysctl,
  parseVmStat,
  uptimeFromBoottime,
  type ProbeTemps
} from '../parsers/darwin.ts'
import { NVIDIA_QUERY, parseNvidiaSmi } from '../parsers/tools.ts'

export interface ScriptOptions {
  /** Read /proc/stat twice 0.3s apart so the very first sample already has CPU usage. */
  first: boolean
  /** Query nvidia-smi this tick. */
  nvidia: boolean
}

const LINUX = (o: ScriptOptions) => `
igpu() {
  for c in /sys/class/drm/card*; do
    [ -d "$c" ] || continue
    cn=\${c##*/}
    case "$cn" in card[0-9]|card[0-9][0-9]) ;; *) continue ;; esac
    drv=$(readlink "$c/device/driver" 2>/dev/null)
    drv=\${drv##*/}
    ven=$(cat "$c/device/vendor" 2>/dev/null)
    case "$drv:$ven" in i915:*|xe:*|*:0x8086|*:0X8086) ;; *) continue ;; esac
    found=0
    for g in "$c"/gt/gt*/rc6_residency_ms; do
      [ -r "$g" ] || continue
      gn=\${g%/rc6_residency_ms}; gn=\${gn##*/}
      echo "rc6|$cn/$gn|$(cat "$g" 2>/dev/null)"
      found=1
    done
    if [ "$found" = 0 ]; then
      for g in "$c"/device/tile*/gt*/gtidle/idle_residency_ms; do
        [ -r "$g" ] || continue
        rest=\${g#"$c"/device/}
        tk=\${rest%/gtidle/idle_residency_ms}
        echo "rc6|$cn/$tk|$(cat "$g" 2>/dev/null)"
        found=1
      done
    fi
    if [ "$found" = 0 ]; then
      for lf in "$c/gt_rc6_residency_ms" "$c/power/rc6_residency_ms"; do
        if [ -r "$lf" ]; then
          echo "rc6|$cn/gt0|$(cat "$lf" 2>/dev/null)"
          found=1
          break
        fi
      done
    fi
    ffound=0
    for f in "$c"/gt/gt*/rps_act_freq_mhz; do
      [ -r "$f" ] || continue
      gn=\${f%/rps_act_freq_mhz}; gn=\${gn##*/}
      echo "freq|$cn/$gn|$(cat "$f" 2>/dev/null)"
      ffound=1
    done
    if [ "$ffound" = 0 ]; then
      for f in "$c"/device/tile*/gt*/freq0/act_freq "$c"/device/tile*/gt*/freq0/cur_freq; do
        [ -r "$f" ] || continue
        rest=\${f#"$c"/device/}
        tk=\${rest%/freq0/*}
        echo "freq|$cn/$tk|$(cat "$f" 2>/dev/null)"
        ffound=1
      done
    fi
    if [ "$ffound" = 0 ]; then
      for f in "$c/gt_act_freq_mhz" "$c/gt_cur_freq_mhz"; do
        if [ -r "$f" ]; then
          echo "freq|$cn/gt0|$(cat "$f" 2>/dev/null)"
          break
        fi
      done
    fi
  done
}
s osrelease; cat /etc/os-release 2>/dev/null
s kver; cat /proc/sys/kernel/osrelease 2>/dev/null
s hostname; cat /proc/sys/kernel/hostname 2>/dev/null
s cpuinfo; grep -m1 -E '^(model name|Model|Hardware|cpu model)' /proc/cpuinfo 2>/dev/null
s nproc; nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo
s stat; cat /proc/stat 2>/dev/null
s intelgpu; igpu${o.first ? `
sleep 0.3
s stat2; cat /proc/stat 2>/dev/null
s intelgpu2; igpu` : ''}
s meminfo; cat /proc/meminfo 2>/dev/null
s loadavg; cat /proc/loadavg 2>/dev/null
s uptime; cat /proc/uptime 2>/dev/null
s netdev; cat /proc/net/dev 2>/dev/null
s diskstats; cat /proc/diskstats 2>/dev/null
s mounts; cat /proc/mounts 2>/dev/null
s df; df -kP 2>/dev/null
s dfimpl; { df --help 2>&1; readlink -f "$(command -v df)" 2>/dev/null; } | grep -m1 -io busybox
s hwmon
for d in /sys/class/hwmon/hwmon*; do
  [ -d "$d" ] || continue
  n=$(cat "$d/name" 2>/dev/null)
  for f in "$d"/temp*_input; do
    [ -r "$f" ] || continue
    echo "\${d##*/}|$n|$(cat "\${f%_input}_label" 2>/dev/null)|$(cat "$f" 2>/dev/null)"
  done
done
s thermal
for z in /sys/class/thermal/thermal_zone*; do
  [ -r "$z/temp" ] && echo "$(cat "$z/type" 2>/dev/null)|$(cat "$z/temp" 2>/dev/null)"
done
s cgroup
for k in memory.max memory.current cpu.max; do [ -r "/sys/fs/cgroup/$k" ] && echo "$k=$(cat "/sys/fs/cgroup/$k")"; done
[ -r /sys/fs/cgroup/memory.stat ] && sed -n 's/^file /memory.stat.file=/p' /sys/fs/cgroup/memory.stat
for k in memory.limit_in_bytes memory.usage_in_bytes; do [ -r "/sys/fs/cgroup/memory/$k" ] && echo "$k=$(cat "/sys/fs/cgroup/memory/$k")"; done
[ -r /sys/fs/cgroup/memory/memory.stat ] && sed -n 's/^cache /memory.stat.cache=/p' /sys/fs/cgroup/memory/memory.stat
for k in cpu.cfs_quota_us cpu.cfs_period_us; do [ -r "/sys/fs/cgroup/cpu/$k" ] && echo "$k=$(cat "/sys/fs/cgroup/cpu/$k")"; done
s drm
for c in /sys/class/drm/card*/device/gpu_busy_percent; do [ -r "$c" ] && echo "$c|$(cat "$c")"; done
s tools
command -v nvidia-smi >/dev/null 2>&1 && echo nvidia-smi${o.nvidia ? `
if command -v nvidia-smi >/dev/null 2>&1; then s nvidia; nvidia-smi ${NVIDIA_QUERY} 2>/dev/null; fi` : ''}`

const DARWIN = `
s sw; sw_vers -productVersion 2>/dev/null
s sysctl; sysctl hw.ncpu hw.memsize machdep.cpu.brand_string vm.loadavg kern.boottime kern.hostname hw.perflevel0.logicalcpu hw.perflevel1.logicalcpu 2>/dev/null
s vmstat; vm_stat 2>/dev/null
s swap; sysctl vm.swapusage 2>/dev/null
s pscpu; ps -A -o %cpu= 2>/dev/null | awk '{s+=$1} END {print s+0}'
s mounts; /sbin/mount 2>/dev/null
s df; df -kP 2>/dev/null
s batt; pmset -g batt 2>/dev/null
s probe
if command -v smctemp >/dev/null 2>&1; then echo "smctemp|$(smctemp -c 2>/dev/null)|$(smctemp -g 2>/dev/null)"
elif command -v macmon >/dev/null 2>&1; then echo "macmon|$(macmon pipe -s 1 -i 200 2>/dev/null | head -n 1)"
elif command -v osx-cpu-temp >/dev/null 2>&1; then echo "osx-cpu-temp|$(osx-cpu-temp 2>/dev/null)|"
else
  py=""
  for p in /opt/homebrew/bin/python3 /usr/local/bin/python3; do
    [ -x "$p" ] && py="$p" && break
  done
  if [ -z "$py" ] && [ -x /usr/bin/python3 ]; then
    if [ -x /Library/Developer/CommandLineTools/usr/bin/python3 ] || [ -x /Applications/Xcode.app/Contents/Developer/usr/bin/python3 ]; then
      py=/usr/bin/python3
    else
      devdir=$(/usr/bin/xcode-select -p 2>/dev/null)
      [ -n "$devdir" ] && [ -x "$devdir/usr/bin/python3" ] && py=/usr/bin/python3
    fi
  fi
  io_out=""
  if [ -n "$py" ]; then
    io_out=$("$py" - <<'__DEVMON_IOHID__' 2>/dev/null
${MACOS_IOHID_PY}
__DEVMON_IOHID__
    )
  fi
  if [ -z "$io_out" ] || [ "$io_out" = "[]" ]; then
    if [ -x /usr/bin/osascript ]; then
      io_out=$(/usr/bin/osascript -l JavaScript <<'__DEVMON_IOHID_JXA__' 2>/dev/null
${MACOS_IOHID_JXA}
__DEVMON_IOHID_JXA__
      )
    fi
  fi
  [ -n "$io_out" ] && [ "$io_out" != "[]" ] && echo "iohid|$io_out"
fi
s netstat; netstat -ibn 2>/dev/null
s gpu; ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null | grep -o '"Device Utilization %"=[0-9]*' | head -n 1`

/** The whole per-tick script; it is sent on stdin to `sh -s`, so no remote quoting is involved. */
export function remoteSampleScript(o: ScriptOptions): string {
  return `export LC_ALL=C
s() { printf '\\n@@%s\\n' "$1"; }
s uname; uname -sm
if [ "$(uname -s)" = Darwin ]; then${DARWIN}
else${LINUX(o)}
fi
s end
`
}

/** On-demand diagnostics: top processes. */
export function remoteProcsScript(): string {
  return `export LC_ALL=C
if [ "$(uname -s)" = Darwin ]; then echo FMT=ps; ps -Aeo pid=,pcpu=,rss=,comm= 2>/dev/null | sort -k2 -nr | head -n 30
elif ps -eo pid=,pcpu=,rss=,args= >/dev/null 2>&1; then echo FMT=ps; ps -eo pid=,pcpu=,rss=,args= 2>/dev/null | sort -k2 -nr | head -n 30
else echo FMT=top; top -bn1 2>/dev/null | head -n 40; fi
`
}

export function parseSections(text: string): Map<string, string> {
  const out = new Map<string, string>()
  let key: string | null = null
  let buf: string[] = []
  for (const line of text.split('\n')) {
    const m = /^@@([\w-]+)$/.exec(line)
    if (m) {
      if (key) out.set(key, buf.join('\n').trim())
      key = m[1]
      buf = []
    } else if (key) buf.push(line)
  }
  if (key) out.set(key, buf.join('\n').trim())
  return out
}

/** Counters kept between ticks to turn cumulative values into rates. */
export interface RemoteCounters {
  at: number
  stat: ProcStat | null
  net: NetCounter[]
  disk: DiskCounter[]
  intelGpu?: IntelGpuSample | null
}

export interface RemoteResult {
  metrics: Metrics
  info: HostInfo
  caps: Partial<HostCapabilities>
  counters: RemoteCounters
  /** `uname -s` was Darwin. */
  darwin: boolean
  wsl: boolean
  /** First Linux tick included a 0.3 s sleep between two /proc/stat reads. */
  hadSleep: boolean
}

const archOf = (m: string): HostCapabilities['arch'] =>
  /arm64|aarch64/.test(m) ? 'arm64' : /x86_64|amd64/.test(m) ? 'x64' : /arm/.test(m) ? 'arm' : 'unknown'

/**
 * Turns one tick's output into metrics. `prev` holds the last tick's counters; pass null after
 * a reconnect or a sleep so no rate spans the gap.
 */
export function metricsFromSections(sec: Map<string, string>, prev: RemoteCounters | null, now: number): RemoteResult | null {
  const uname = sec.get('uname') ?? ''
  if (!uname) return null
  if (uname.startsWith('Darwin')) return darwinFromSections(sec, prev, now, uname)
  const stat = parseProcStat(sec.get('stat2') ?? sec.get('stat') ?? '')
  if (!stat) return null
  const first = sec.has('stat2') ? parseProcStat(sec.get('stat') ?? '') : null
  const base = first ?? prev?.stat ?? null
  const dt = first ? 0.3 : prev ? (now - prev.at) / 1000 : 0
  const cpu = base ? cpuDelta(base.total, stat.total) : null
  const cores = base ? coreDeltas(base.cores, stat.cores) : null
  const cg = parseCgroup(Object.fromEntries((sec.get('cgroup') ?? '').split('\n').map((l) => l.split('=')).filter((p) => p.length === 2).map(([k, v]) => [k.trim(), v.trim()])))
  let mem = memFromMeminfo(parseMeminfo(sec.get('meminfo') ?? ''))
  const kver = sec.get('kver') ?? ''
  const wsl = /microsoft/i.test(kver)
  if (mem) {
    mem = applyCgroupMem(mem, cg)
    if (wsl && mem.quota == null) mem = { ...mem, quota: 'wsl' }
  }
  const nproc = Number(sec.get('nproc')) || stat.cores.length || 1
  const validCpuLimit = cg.cpuLimit != null && Number.isFinite(cg.cpuLimit) && cg.cpuLimit > 0 ? cg.cpuLimit : null
  const cores2 = validCpuLimit != null ? Math.max(1, Math.round(validCpuLimit * 10) / 10) : nproc
  // A CPU quota caps the container below the host: scale usage to the quota.
  const cpuPct = cpu ? (validCpuLimit != null && validCpuLimit < nproc ? Math.min(100, (cpu.pct * nproc) / validCpuLimit) : cpu.pct) : null

  const mounts = realMounts(parseMounts(sec.get('mounts') ?? ''))
  const real = new Set(mounts.real.map((m) => m.mount))
  const fsOf = new Map(mounts.real.map((m) => [m.mount, m]))
  const df = parseDfP(sec.get('df') ?? '').filter((d) => real.has(d.mount) && d.sizeBytes > 0)
  const disks = df.map((d) => ({
    mount: d.mount,
    fs: fsOf.get(d.mount)?.fs ?? '',
    dev: (fsOf.get(d.mount)?.dev ?? d.dev).replace(/^\/dev\//, ''),
    sizeBytes: d.sizeBytes,
    usedBytes: d.sizeBytes - d.availBytes,
    availBytes: d.availBytes
  }))

  const hw = hwmonTemps(parseHwmonLines(sec.get('hwmon') ?? ''))
  const zones = thermalZoneTemps(sec.get('thermal') ?? '')
  let temps: TempReading[] = mergeTemps(hw, zones)
  const nvidia = sec.has('nvidia') ? parseNvidiaSmi(sec.get('nvidia') ?? '') : null
  if (nvidia?.tempC != null) temps = temps.filter((t) => t.src !== 'gpu').concat({ src: 'gpu', label: nvidia.name, c: nvidia.tempC })
  const drm = parseDrmBusy(sec.get('drm') ?? '')
  const intelCur = parseIntelGpuLines(sec.get('intelgpu2') ?? sec.get('intelgpu') ?? '')
  const intelFirst = sec.has('intelgpu2') ? parseIntelGpuLines(sec.get('intelgpu') ?? '') : null
  const intelPrev = intelFirst ?? prev?.intelGpu ?? null
  const intelDtMs = intelFirst ? 300 : prev ? now - prev.at : 0
  const intelUtil = intelCur && intelPrev ? intelGpuUtil(intelPrev.rc6Ms, intelCur.rc6Ms, intelDtMs) : null
  const gpuTempC = selectComponentTemp(temps, 'gpu')
  const tools = (sec.get('tools') ?? '').split('\n').map((s) => s.trim())
  const gpu =
    nvidia ??
    (drm.length
      ? { kind: 'amd' as const, name: 'AMD GPU', util: Math.max(...drm), tempC: gpuTempC }
      : intelCur
        ? { kind: 'intel' as const, name: 'Intel GPU', util: intelUtil, freqMhz: intelCur.freqMhz, tempC: gpuTempC }
        : null)

  const net = parseNetDev(sec.get('netdev') ?? '')
  const disk = parseDiskstats(sec.get('diskstats') ?? '')
  const rates = prev && dt > 0 ? netRates(prev.net, net, (now - prev.at) / 1000) : []
  const io = prev ? ioRate(prev.disk, disk, (now - prev.at) / 1000) : null
  const busybox = /busybox/i.test(sec.get('dfimpl') ?? '')

  const metrics: Metrics = {
    at: now,
    cpu: cpuPct,
    cores,
    cpuSplit: cpu ? { user: cpu.user, sys: cpu.sys, iowait: cpu.iowait } : null,
    load: parseLoadavg(sec.get('loadavg') ?? ''),
    mem,
    temps,
    disks,
    virtualFiltered: mounts.filtered,
    gpu,
    battery: null,
    net: rates[0] ? { rxBps: rates[0].rxBps, txBps: rates[0].txBps, iface: rates[0].iface } : null,
    io,
    rttMs: null,
    uptimeSec: parseUptime(sec.get('uptime') ?? '')
  }
  const info: HostInfo = {
    osLabel: osReleaseLabel(sec.get('osrelease') ?? '') ?? 'Linux',
    cpuModel: cpuModelFromCpuinfo(sec.get('cpuinfo') ?? '') ?? '',
    cores: Math.round(cores2) || nproc,
    hostname: (sec.get('hostname') ?? '').trim() || undefined
  }
  const caps: Partial<HostCapabilities> = {
    os: 'linux',
    arch: archOf(uname),
    shellFlavor: busybox ? 'busybox' : 'posix-gnu',
    cgroupQuota: mem?.quota === 'cgroup' && cg.version !== 'none' ? cg.version : 'none',
    thermalSource: hw.length ? 'hwmon' : zones.length ? 'thermal-zone' : nvidia?.tempC != null ? 'nvidia' : 'none',
    gpuSource: tools.includes('nvidia-smi') ? 'nvidia' : drm.length ? 'amd-drm' : intelCur ? 'intel-drm' : 'none'
  }
  return { metrics, info, caps, counters: { at: now, stat, net, disk, intelGpu: intelCur }, darwin: false, wsl, hadSleep: sec.has('stat2') }
}

function darwinFromSections(sec: Map<string, string>, prev: RemoteCounters | null, now: number, uname: string): RemoteResult {
  const sc = parseSysctl(sec.get('sysctl') ?? '')
  const ncpu = Number(sc['hw.ncpu']) || 1
  const total = Number(sc['hw.memsize']) || 0
  const mem = total ? memFromVmStat(parseVmStat(sec.get('vmstat') ?? ''), total, parseSwapUsage(sec.get('swap') ?? '')) : null
  const cpuSum = Number(sec.get('pscpu'))
  const mounts = parseMacMounts(sec.get('mounts') ?? '')
  const df = parseDfP(sec.get('df') ?? '').filter((d) => d.dev.startsWith('/dev/') && isMacUserVolume(d.mount, mounts) && d.sizeBytes > 0)
  const dataVol = df.find((d) => d.mount === '/System/Volumes/Data')
  const rootVol = df.find((d) => d.mount === '/')
  const primary = dataVol ?? rootVol
  const macDiskKey = (dev: string, sizeBytes: number, availBytes: number): string => {
    const clean = dev.replace(/^\/dev\//, '')
    const base = /^(disk\d+)(?:s\d+)*$/.exec(clean)?.[1] ?? clean
    return `${base}:${sizeBytes}:${availBytes}`
  }
  const seen = new Set<string>()
  const disks: Metrics['disks'] = []
  if (primary) {
    seen.add(macDiskKey(primary.dev, primary.sizeBytes, primary.availBytes))
    disks.push({
      mount: '/',
      fs: 'apfs',
      dev: primary.dev.replace(/^\/dev\//, ''),
      sizeBytes: primary.sizeBytes,
      usedBytes: Math.max(0, primary.sizeBytes - primary.availBytes),
      availBytes: primary.availBytes
    })
  }
  for (const d of df) {
    if (d.mount === '/' || d.mount === '/System/Volumes/Data') continue
    const k = macDiskKey(d.dev, d.sizeBytes, d.availBytes)
    if (seen.has(k)) continue
    seen.add(k)
    disks.push({
      mount: d.mount,
      fs: 'apfs',
      dev: d.dev.replace(/^\/dev\//, ''),
      sizeBytes: d.sizeBytes,
      usedBytes: Math.max(0, d.sizeBytes - d.availBytes),
      availBytes: d.availBytes
    })
  }
  const probeRaw = sec.get('probe') ?? ''
  const sep = probeRaw.indexOf('|')
  const probeKind = sep >= 0 ? probeRaw.slice(0, sep) : ''
  const probeVal = sep >= 0 ? probeRaw.slice(sep + 1) : ''
  let pt: ProbeTemps | null = null
  const temps: TempReading[] = []
  let thermalSource: HostCapabilities['thermalSource'] = 'none'
  if (probeKind === 'smctemp') {
    const [c = '', g = ''] = probeVal.split('|')
    pt = parseSmctemp(c, g)
  } else if (probeKind === 'macmon') {
    pt = parseMacmon(probeVal)
  } else if (probeKind === 'osx-cpu-temp') {
    pt = parseOsxCpuTemp(probeVal.split('|')[0] ?? '')
  } else if (probeKind === 'iohid') {
    const iohid = parseMacIohid(probeVal)
    if (iohid.length) {
      temps.push(...iohid)
      thermalSource = 'macos-iohid'
    }
  }
  if (pt?.cpu != null) temps.push({ src: 'cpu', label: `CPU · ${probeKind}`, c: pt.cpu })
  if (pt?.gpu != null) temps.push({ src: 'gpu', label: `GPU · ${probeKind}`, c: pt.gpu })
  if (pt && (pt.cpu != null || pt.gpu != null)) thermalSource = 'macos-probe'
  const batt = parsePmsetBatt(sec.get('batt') ?? '')
  const brand = sc['machdep.cpu.brand_string'] ?? ''
  const gpuUtil = parseIoregGpu(sec.get('gpu') ?? '')
  const gpuTempC = selectComponentTemp(temps, 'gpu')
  const nics = parseNetstatIb(sec.get('netstat') ?? '').filter((n) => isPhysicalMacNic(n.iface))
  const rates = prev ? netRates(prev.net, nics, (now - prev.at) / 1000) : []
  const apple = /Apple/.test(brand)
  const metrics: Metrics = {
    at: now,
    cpu: Number.isFinite(cpuSum) ? Math.min(100, cpuSum / ncpu) : null,
    cores: null,
    cpuSplit: null,
    load: parseMacLoad(sc['vm.loadavg']),
    mem,
    temps,
    disks,
    virtualFiltered: Math.max(0, parseDfP(sec.get('df') ?? '').length - disks.length),
    gpu: apple && gpuUtil != null ? { kind: 'apple', name: `${chipLabel(brand)} GPU`, util: gpuUtil, ...(gpuTempC != null ? { tempC: gpuTempC } : {}) } : null,
    battery: batt.battery,
    net: rates[0] ? { rxBps: rates[0].rxBps, txBps: rates[0].txBps, iface: rates[0].iface } : null,
    io: null,
    rttMs: null,
    uptimeSec: uptimeFromBoottime(sc['kern.boottime'], now)
  }
  const p = Number(sc['hw.perflevel0.logicalcpu']), e = Number(sc['hw.perflevel1.logicalcpu'])
  const info: HostInfo = {
    osLabel: `macOS ${(sec.get('sw') ?? '').trim()}`.trim(),
    cpuModel: brand,
    chipLabel: chipLabel(brand),
    cores: ncpu,
    ...(p > 0 && e > 0 ? { pCores: p, eCores: e } : {}),
    hostname: sc['kern.hostname']
  }
  const caps: Partial<HostCapabilities> = {
    ...defaultCaps('ssh'),
    os: 'darwin',
    arch: archOf(uname),
    shellFlavor: 'darwin-bsd',
    thermalSource,
    gpuSource: apple ? 'apple-silicon' : 'none',
    hasBattery: !!batt.battery
  }
  return { metrics, info, caps, counters: { at: now, stat: null, net: nics, disk: [] }, darwin: true, wsl: false, hadSleep: false }
}
