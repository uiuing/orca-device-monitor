// The single combined POSIX shell command a remote host runs per tick, its persistent-session
// fast path, a lightweight Windows PowerShell remote probe, and the unified parsers that turn
// sectioned/JSON output into Metrics.

import { selectComponentTemp } from '../../shared/health.ts'
import { defaultCaps } from '../caps.ts'
import type { DiskInfo, HostCapabilities, HostInfo, Metrics, TempReading } from '../../shared/types.ts'
import {
  applyCgroupMem,
  attachDiskTemps,
  batteryFromSupply,
  batteryTempsFromSupply,
  cgroupCpuPct,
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
  parsePowerSupply,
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
  macCpuDelta,
  MACOS_IOHID_JXA,
  MACOS_IOHID_PY,
  memFromVmStat,
  parseIoregGpu,
  parseMacCpuTicks,
  parseMacIohid,
  parseMacLoad,
  parseMacMemPressure,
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
  type MacCoreTicks,
  type ProbeTemps
} from '../parsers/darwin.ts'
import { NVIDIA_QUERY, parseNvidiaSmi } from '../parsers/tools.ts'
import { parseWinBattery, windowsLabel } from '../parsers/win32.ts'

export interface ScriptOptions {
  /** Read CPU counters twice ~0.3s apart so the very first sample already has CPU usage. */
  first: boolean
  /** Query nvidia-smi this tick. */
  nvidia: boolean
  /** Include static host metadata (os-release, kernel version, hostname, CPU model, nproc, df flavor). Defaults to true. */
  staticInfo?: boolean
  /** Restrict emitted script to a known target OS (skips shipping Darwin probes to Linux hosts). */
  os?: 'linux' | 'darwin'
  /** Read disk capacity (`df` + mounts) and disk SMART/NVMe temperatures this tick. Defaults to true. */
  wantDisk?: boolean
  /** Include all hwmon sensors (including acpitz / Wi-Fi) for the Sensors diagnostic view. Defaults to false. */
  wantAllSensors?: boolean
  /** Include network interface counters (`/proc/net/dev` or `netstat -ibn`). Defaults to true. */
  wantNetwork?: boolean
  /** Include temperature probes. Defaults to true. */
  wantTemps?: boolean
}

const LINUX_DF_MOUNTS = `set --
while read -r d m f rest; do
case "$d:$f" in /dev/loop*:*) continue ;; /dev/*:*|*:zfs|*:btrfs) ;; *) continue ;; esac
case "$f" in squashfs|overlay*|nfs*|cifs|smb*|fuse*|9p|virtiofs|iso9660|udf|erofs|cramfs) continue ;; esac
case "$m" in /proc/*|/sys/*|/dev/*|/run/*|/snap/*|/boot/*) continue ;; /*) set -- "$@" "$(printf '%b' "$m")" ;; esac
done </proc/mounts
[ "$#" -gt 0 ] && df -kP "$@" 2>/dev/null`

const LINUX_DF_SAFE = `if df -kPl / >/dev/null 2>&1; then df -kPl 2>/dev/null
else
${LINUX_DF_MOUNTS}
fi`

const LINUX_CPU_PATHS = `_cg=/sys/fs/cgroup
_cp=$_cg/cpu; _ac=$_cg/cpuacct
for _dir in "$_cg/cpu,cpuacct" "$_cg/cpuacct,cpu"; do
  if [ -d "$_dir" ]; then _cp=$_dir; _ac=$_dir; break; fi
done`

const LINUX_NVIDIA_CMD = `(if timeout 1 true >/dev/null 2>&1; then timeout 2 nvidia-smi ${NVIDIA_QUERY} 2>/dev/null; else nvidia-smi ${NVIDIA_QUERY} 2>/dev/null; fi)`

const LINUX = (o: ScriptOptions) => {
  const wantDisk = o.wantDisk !== false
  const wantNet = o.wantNetwork !== false
  const wantTemps = o.wantTemps !== false
  const wantAll = o.wantAllSensors === true
  const procPairs = [
    'stat /proc/stat',
    'meminfo /proc/meminfo',
    'diskstats /proc/diskstats',
    ...(wantNet ? ['netdev /proc/net/dev'] : []),
    ...(wantDisk ? ['mounts /proc/mounts'] : [])
  ]
  const procAwk = `_pf="${procPairs.join(' ')}"
if ! _PF="$_pf" awk 'BEGIN{n=split(ENVIRON["_PF"],a," ");for(i=1;i<=n;i+=2){printf "\\n@@%s\\n",a[i];while((getline l<a[i+1])>0)print l;close(a[i+1])}}' 2>/dev/null; then
set -- $_pf
while [ "$#" -gt 1 ]; do s "$1"; cat "$2" 2>/dev/null; shift 2; done
fi`

  return `
rf() {
  _v=""; [ -r "$1" ] || return 1; { read -r _v < "$1"; } 2>/dev/null || [ -n "$_v" ]
}
igpu() {
for c in /sys/class/drm/card*; do
[ -d "$c" ]||continue; cn=\${c##*/}; case "$cn" in card[0-9]|card[0-9][0-9]) ;; *) continue ;; esac
drv=$(readlink "$c/device/driver" 2>/dev/null); drv=\${drv##*/}; rf "$c/device/vendor"
case "$drv:$_v" in i915:*|xe:*|*:0x8086|*:0X8086) ;; *) continue ;; esac
f0=0
for g in "$c"/gt/gt*/rc6_residency_ms; do rf "$g"||continue; gn=\${g%/rc6_residency_ms}; printf 'rc6|%s/%s|%s\\n' "$cn" "\${gn##*/}" "$_v"; f0=1; done
[ "$f0" = 0 ]&&for g in "$c"/device/tile*/gt*/gtidle/idle_residency_ms; do rf "$g"||continue; r=\${g#"$c"/device/}; printf 'rc6|%s/%s|%s\\n' "$cn" "\${r%/gtidle/idle_residency_ms}" "$_v"; f0=1; done
[ "$f0" = 0 ]&&for lf in "$c/gt_rc6_residency_ms" "$c/power/rc6_residency_ms"; do rf "$lf"&&{ printf 'rc6|%s/gt0|%s\\n' "$cn" "$_v"; break; }; done
f1=0
for f in "$c"/gt/gt*/rps_act_freq_mhz; do rf "$f"||continue; gn=\${f%/rps_act_freq_mhz}; printf 'freq|%s/%s|%s\\n' "$cn" "\${gn##*/}" "$_v"; f1=1; done
[ "$f1" = 0 ]&&for f in "$c"/device/tile*/gt*/freq0/act_freq "$c"/device/tile*/gt*/freq0/cur_freq; do rf "$f"||continue; r=\${f#"$c"/device/}; printf 'freq|%s/%s|%s\\n' "$cn" "\${r%/freq0/*}" "$_v"; f1=1; done
[ "$f1" = 0 ]&&for f in "$c/gt_act_freq_mhz" "$c/gt_cur_freq_mhz"; do rf "$f"&&{ printf 'freq|%s/gt0|%s\\n' "$cn" "$_v"; break; }; done
done
}${o.staticInfo !== false ? `
s osrelease; cat /etc/os-release 2>/dev/null
s kver; rf /proc/sys/kernel/osrelease && printf '%s\\n' "$_v"
s hostname; rf /proc/sys/kernel/hostname && printf '%s\\n' "$_v"
s cpuinfo; grep -m1 -E '^(model name|Model|Hardware|cpu model)' /proc/cpuinfo 2>/dev/null
s nproc; nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo` : ''}
${procAwk}
${LINUX_CPU_PATHS}
s intelgpu; igpu${o.first ? `
_cg_u1=""
if [ -r "$_cg/cpu.max" ] && [ -r "$_cg/cpu.stat" ]; then while read -r _k _val; do [ "$_k" = "usage_usec" ] && { _cg_u1="$_val"; break; }; done < "$_cg/cpu.stat" 2>/dev/null
elif [ -r "$_ac/cpuacct.usage" ]; then rf "$_ac/cpuacct.usage" && _cg_u1="$_v"; fi
sleep 0.3
s stat2; cat /proc/stat 2>/dev/null
s intelgpu2; igpu` : ''}
s loadavg; rf /proc/loadavg && printf '%s\\n' "$_v"
s uptime; rf /proc/uptime && printf '%s\\n' "$_v"${wantDisk ? `
s df
${LINUX_DF_SAFE}` : ''}${o.staticInfo !== false ? `
s dfimpl; { df --help 2>&1; readlink -f "$(command -v df)" 2>/dev/null; } | grep -m1 -io busybox` : ''}${wantTemps ? `
s hwmon
hw_cpu=0
for d in /sys/class/hwmon/hwmon*; do
[ -d "$d" ]||continue; rf "$d/name"
case "$_v" in k10temp*|coretemp*|zenpower*|cpu_thermal*|cpu-thermal*|soc_thermal*|soc-thermal*|cputemp*|apple_soc*|scpi_sensors*|bcm2835_thermal*|thinkpad_cpu*|aml_thermal*|mtktscpu*|tegra*|cpu[0-9]*_thermal*) hw_cpu=1; break ;; esac
done
for d in /sys/class/hwmon/hwmon*; do
[ -d "$d" ]||continue; rf "$d/name"; n=$_v
${wantAll ? '' : '[ "$hw_cpu" = 1 ]&&case "$n" in acpitz|iwlwifi*) continue ;; esac\n'}${wantDisk || wantAll ? '' : 'case "$n" in nvme|drivetemp) continue ;; esac\n'}bdev=""
case "$n" in nvme|drivetemp)
_dp=$(readlink -f "$d/device" 2>/dev/null); _bn=\${_dp##*/}
case "$_bn" in nvme[0-9]*|sd[a-z]*|hd[a-z]*|vd[a-z]*|mmcblk[0-9]*) bdev="$_bn" ;; *) for _bd in "$d"/device/block/*; do [ -e "$_bd" ]&&{ bdev=\${_bd##*/}; break; }; done ;; esac ;; esac
for f in "$d"/temp*_input; do
[ -r "$f" ]||continue; rf "\${f%_input}_label"; l=$_v; rf "$f"
[ -n "$bdev" ]&&printf '%s|%s|%s|%s|%s\\n' "\${d##*/}" "$n" "$l" "$_v" "$bdev"||printf '%s|%s|%s|%s\\n' "\${d##*/}" "$n" "$l" "$_v"
done
done
s thermal
for z in /sys/class/thermal/thermal_zone*; do
[ -r "$z/temp" ]||continue; rf "$z/type"; t=$_v
[ "$hw_cpu" = 1 ]&&case "$t" in *[Gg][Pp][Uu]*|*[Nn][Vv][Mm][Ee]*|*[Dd][Ii][Ss][Kk]*|*[Ss][Ss][Dd]*|*[Bb][Aa][Tt]*) ;; *) continue ;; esac
rf "$z/temp"&&printf '%s|%s\\n' "$t" "$_v"
done` : ''}
s power
for ps in /sys/class/power_supply/*; do
[ -d "$ps" ]||continue; pn=\${ps##*/}; rf "$ps/type"||continue; pt=$_v; printf '%s|type|%s\\n' "$pn" "$pt"
case "$pt" in Mains|USB*|mains|usb*) rf "$ps/online"&&printf '%s|online|%s\\n' "$pn" "$_v" ;; Battery|battery) for k in present scope capacity status temp; do rf "$ps/$k"&&printf '%s|%s|%s\\n' "$pn" "$k" "$_v"; done ;; esac
done
s cgroup
cgk() { [ -r "$1" ]&&while read -r _k _val; do [ "$_k" = "$2" ]&&{ printf '%s=%s\\n' "$3" "$_val"; break; }; done < "$1" 2>/dev/null; }
_cg_m=""
if rf $_cg/memory.max; then
_cg_m="$_v"; printf 'memory.max=%s\\n' "$_v"
[ "$_v" != "max" ]&&{ rf $_cg/memory.current&&printf 'memory.current=%s\\n' "$_v"; cgk $_cg/memory.stat file memory.stat.file; }
fi
if rf "$_cg/cpu.max"; then
printf 'cpu.max=%s\\n' "$_v"
case "$_v" in max*) ;; *) cgk "$_cg/cpu.stat" usage_usec cpu.stat.usage_usec${o.first ? '; [ -n "$_cg_u1" ]&&printf \'cpu.stat.usage_usec1=%s\\n\' "$_cg_u1"' : ''} ;; esac
fi
if [ -z "$_cg_m" ]&&rf $_cg/memory/memory.limit_in_bytes; then
printf 'memory.limit_in_bytes=%s\\n' "$_v"
case "$_v" in 922337203685477*) ;; *) rf $_cg/memory/memory.usage_in_bytes&&printf 'memory.usage_in_bytes=%s\\n' "$_v"; cgk $_cg/memory/memory.stat cache memory.stat.cache ;; esac
fi
if rf "$_cp/cpu.cfs_quota_us"; then
printf 'cpu.cfs_quota_us=%s\\n' "$_v"
case "$_v" in -*) ;; *) rf "$_cp/cpu.cfs_period_us"&&printf 'cpu.cfs_period_us=%s\\n' "$_v"; rf "$_ac/cpuacct.usage"&&printf 'cpuacct.usage=%s\\n' "$_v"${o.first ? '; [ -n "$_cg_u1" ]&&printf \'cpuacct.usage1=%s\\n\' "$_cg_u1"' : ''} ;; esac
fi
s drm; for c in /sys/class/drm/card*/device/gpu_busy_percent; do rf "$c"&&printf '%s|%s\\n' "$c" "$_v"; done
s tools; command -v nvidia-smi >/dev/null 2>&1&&echo nvidia-smi${o.nvidia ? `
command -v nvidia-smi >/dev/null 2>&1&&{ s nvidia; ${LINUX_NVIDIA_CMD}; }` : ''}`
}

/**
 * One-time initialization block loaded into a persistent `ssh -T ... sh -s` session.
 * Discovers OS, hwmon/DRM/power_supply paths, df `-l` support, and cgroup state ONCE so
 * every steady-state tick executes a single short `_dm_tick` call in ~3–6 ms.
 */
export function persistentSessionInitScript(): string {
  return `export LC_ALL=C
s() { printf '\\n@@%s\\n' "$1"; }
rf() {
  _v=""
  [ -r "$1" ] || return 1
  { read -r _v < "$1"; } 2>/dev/null || [ -n "$_v" ]
}
_dm_u=$(uname -sm 2>/dev/null)
_dm_awk=0; command -v awk >/dev/null 2>&1 && _dm_awk=1
_dm_has_nv=0; command -v nvidia-smi >/dev/null 2>&1 && _dm_has_nv=1
_dm_has_to=0; [ "$_dm_has_nv" = 1 ] && timeout 1 true >/dev/null 2>&1 && _dm_has_to=1
_dm_df_local=0; df -kPl / >/dev/null 2>&1 && _dm_df_local=1
_dm_rc6=""; _dm_freq=""; _dm_drm=""
_dm_hw_cpu=0; _dm_hw_fast=""; _dm_hw_disk=""; _dm_hw_all=""; _dm_tz=""
_dm_ps_mains=""; _dm_ps_bat=""
case "$_dm_u" in
  Linux*)
    ${LINUX_CPU_PATHS}
    for c in /sys/class/drm/card*; do
      [ -d "$c" ] || continue
      cn=\${c##*/}
      case "$cn" in card[0-9]|card[0-9][0-9]) ;; *) continue ;; esac
      if [ -r "$c/device/gpu_busy_percent" ]; then
        _dm_drm="$_dm_drm $c/device/gpu_busy_percent"
        continue
      fi
      drv=$(readlink "$c/device/driver" 2>/dev/null); drv=\${drv##*/}
      rf "$c/device/vendor"; ven=$_v
      case "$drv:$ven" in i915:*|xe:*|*:0x8086|*:0X8086) ;; *) continue ;; esac
      found=0
      for g in "$c"/gt/gt*/rc6_residency_ms; do
        [ -r "$g" ] || continue
        gn=\${g%/rc6_residency_ms}; gn=\${gn##*/}
        _dm_rc6="$_dm_rc6 $cn/$gn:$g"
        found=1
      done
      if [ "$found" = 0 ]; then
        for g in "$c"/device/tile*/gt*/gtidle/idle_residency_ms; do
          [ -r "$g" ] || continue
          rest=\${g#"$c"/device/}; tk=\${rest%/gtidle/idle_residency_ms}
          _dm_rc6="$_dm_rc6 $cn/$tk:$g"
          found=1
        done
      fi
      if [ "$found" = 0 ]; then
        for lf in "$c/gt_rc6_residency_ms" "$c/power/rc6_residency_ms"; do
          [ -r "$lf" ] && { _dm_rc6="$_dm_rc6 $cn/gt0:$lf"; break; }
        done
      fi
      ffound=0
      for f in "$c"/gt/gt*/rps_act_freq_mhz; do
        [ -r "$f" ] || continue
        gn=\${f%/rps_act_freq_mhz}; gn=\${gn##*/}
        _dm_freq="$_dm_freq $cn/$gn:$f"
        ffound=1
      done
      if [ "$ffound" = 0 ]; then
        for f in "$c"/device/tile*/gt*/freq0/act_freq "$c"/device/tile*/gt*/freq0/cur_freq; do
          [ -r "$f" ] || continue
          rest=\${f#"$c"/device/}; tk=\${rest%/freq0/*}
          _dm_freq="$_dm_freq $cn/$tk:$f"
          ffound=1
        done
      fi
      if [ "$ffound" = 0 ]; then
        for f in "$c/gt_act_freq_mhz" "$c/gt_cur_freq_mhz"; do
          [ -r "$f" ] && { _dm_freq="$_dm_freq $cn/gt0:$f"; break; }
        done
      fi
    done
    for d in /sys/class/hwmon/hwmon*; do
      [ -d "$d" ] || continue
      rf "$d/name"; n=$_v
      case "$n" in
        k10temp*|coretemp*|zenpower*|cpu_thermal*|cpu-thermal*|soc_thermal*|soc-thermal*|cputemp*|apple_soc*|scpi_sensors*|bcm2835_thermal*|thinkpad_cpu*|aml_thermal*|mtktscpu*|tegra*|cpu[0-9]*_thermal*)
          _dm_hw_cpu=1; break ;;
      esac
    done
    for d in /sys/class/hwmon/hwmon*; do
      [ -d "$d" ] || continue
      rf "$d/name"; n=$_v
      bdev=""
      case "$n" in
        nvme|drivetemp)
          _devp=$(readlink -f "$d/device" 2>/dev/null)
          _bn=\${_devp##*/}
          case "$_bn" in
            nvme[0-9]*|sd[a-z]*|hd[a-z]*|vd[a-z]*|mmcblk[0-9]*) bdev="$_bn" ;;
            *) for _bd in "$d"/device/block/*; do [ -e "$_bd" ] && { bdev=\${_bd##*/}; break; }; done ;;
          esac
          ;;
      esac
      for f in "$d"/temp*_input; do
        [ -r "$f" ] || continue
        rf "\${f%_input}_label"; l=$_v
        _row="\${d##*/}|$n|$l|$f|$bdev"
        _dm_hw_all="$_dm_hw_all\${_dm_hw_all:+
}$_row"
        case "$n" in
          nvme|drivetemp) _dm_hw_disk="$_dm_hw_disk\${_dm_hw_disk:+
}$_row" ;;
          acpitz|iwlwifi*)
            if [ "$_dm_hw_cpu" = 0 ]; then _dm_hw_fast="$_dm_hw_fast\${_dm_hw_fast:+
}$_row"; fi
            ;;
          *) _dm_hw_fast="$_dm_hw_fast\${_dm_hw_fast:+
}$_row" ;;
        esac
      done
    done
    for z in /sys/class/thermal/thermal_zone*; do
      [ -r "$z/temp" ] || continue
      rf "$z/type"; t=$_v
      if [ "$_dm_hw_cpu" = 1 ]; then
        case "$t" in
          *[Gg][Pp][Uu]*|*[Nn][Vv][Mm][Ee]*|*[Dd][Ii][Ss][Kk]*|*[Ss][Ss][Dd]*|*[Bb][Aa][Tt]*) ;;
          *) continue ;;
        esac
      fi
      _dm_tz="$_dm_tz\${_dm_tz:+
}$t|$z/temp"
    done
    for ps in /sys/class/power_supply/*; do
      [ -d "$ps" ] || continue
      rf "$ps/type" || continue
      case "$_v" in
        Mains|USB*|mains|usb*) _dm_ps_mains="$_dm_ps_mains $ps" ;;
        Battery|battery) _dm_ps_bat="$_dm_ps_bat $ps" ;;
      esac
    done
    ;;
esac
_dm_linux_tick() {
  _first=$1 _stat=$2 _disk=$3 _net=$4 _temps=$5 _all=$6 _nv=$7
  _t0=$(date +%s.%N 2>/dev/null); _u0=""
  case "$_t0" in ''|.*|*.|*[!0-9.]*|*.*.*) _t0="" ;; *.*) ;; *) _t0="" ;; esac
  [ -z "$_t0" ] && rf /proc/uptime && _u0=\${_v%% *}
  printf '\\n@@uname\\n%s\\n' "$_dm_u"
  if [ "$_stat" = 1 ]; then
    s osrelease; cat /etc/os-release 2>/dev/null
    s kver; rf /proc/sys/kernel/osrelease && printf '%s\\n' "$_v"
    s hostname; rf /proc/sys/kernel/hostname && printf '%s\\n' "$_v"
    s cpuinfo; grep -m1 -E '^(model name|Model|Hardware|cpu model)' /proc/cpuinfo 2>/dev/null
    s nproc; nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo
    s dfimpl; { df --help 2>&1; readlink -f "$(command -v df)" 2>/dev/null; } | grep -m1 -io busybox
  fi
  _pf="stat /proc/stat meminfo /proc/meminfo diskstats /proc/diskstats"
  [ "$_net" = 1 ] && _pf="$_pf netdev /proc/net/dev"
  [ "$_disk" = 1 ] && _pf="$_pf mounts /proc/mounts"
  _hwf=""; _hwd=""; _tzl=""
  if [ "$_temps" = 1 ]; then
    if [ "$_all" = 1 ]; then _hwf="$_dm_hw_all"; else _hwf="$_dm_hw_fast"; fi
    [ "$_disk" = 1 ] && [ "$_all" = 0 ] && _hwd="$_dm_hw_disk"
    _tzl="$_dm_tz"
  fi
  if [ "$_dm_awk" = 1 ] &&
    _PF="$_pf" _HWF="$_hwf" _HWD="$_hwd" _TZL="$_tzl" awk 'BEGIN{
      pf=ENVIRON["_PF"]; hwf=ENVIRON["_HWF"]; hwd=ENVIRON["_HWD"]; tzl=ENVIRON["_TZL"];
      n=split(pf,a," ");
      for(i=1;i<=n;i+=2){printf "\\n@@%s\\n",a[i]; while((getline l<a[i+1])>0) print l; close(a[i+1])}
      if(hwf!="" || hwd!=""){
        printf "\\n@@hwmon\\n";
        if(hwf!=""){m=split(hwf,r,"\\n"); for(i=1;i<=m;i++){split(r[i],c,"|"); if(c[4]!="" && (getline v<c[4])>0){close(c[4]); if(c[5]!="") printf "%s|%s|%s|%s|%s\\n",c[1],c[2],c[3],v,c[5]; else printf "%s|%s|%s|%s\\n",c[1],c[2],c[3],v}}}
        if(hwd!=""){m=split(hwd,r,"\\n"); for(i=1;i<=m;i++){split(r[i],c,"|"); if(c[4]!="" && (getline v<c[4])>0){close(c[4]); if(c[5]!="") printf "%s|%s|%s|%s|%s\\n",c[1],c[2],c[3],v,c[5]; else printf "%s|%s|%s|%s\\n",c[1],c[2],c[3],v}}}
      }
      if(tzl!=""){
        printf "\\n@@thermal\\n";
        m=split(tzl,r,"\\n"); for(i=1;i<=m;i++){split(r[i],c,"|"); if(c[2]!="" && (getline v<c[2])>0){close(c[2]); printf "%s|%s\\n",c[1],v}}
      }
    }' 2>/dev/null; then :
  else
    _dm_awk=0
    s stat; cat /proc/stat 2>/dev/null
    s meminfo; cat /proc/meminfo 2>/dev/null
    s diskstats; cat /proc/diskstats 2>/dev/null
    [ "$_net" = 1 ] && { s netdev; cat /proc/net/dev 2>/dev/null; }
    [ "$_disk" = 1 ] && { s mounts; cat /proc/mounts 2>/dev/null; }
    if [ -n "$_hwf$_hwd" ]; then
      s hwmon
      for _hl in "$_hwf" "$_hwd"; do
        [ -n "$_hl" ] || continue
        printf '%s\\n' "$_hl" | while IFS='|' read -r _c _n _l _f _bd; do
          [ -n "$_f" ] && rf "$_f" || continue
          if [ -n "$_bd" ]; then printf '%s|%s|%s|%s|%s\\n' "$_c" "$_n" "$_l" "$_v" "$_bd"
          else printf '%s|%s|%s|%s\\n' "$_c" "$_n" "$_l" "$_v"; fi
        done
      done
    fi
    if [ -n "$_tzl" ]; then
      s thermal
      printf '%s\\n' "$_tzl" | while IFS='|' read -r _t _f; do
        [ -n "$_f" ] && rf "$_f" && printf '%s|%s\\n' "$_t" "$_v"
      done
    fi
  fi
  if [ -n "$_dm_rc6$_dm_freq" ]; then
    s intelgpu
    for item in $_dm_rc6; do k=\${item%%:*}; p=\${item#*:}; rf "$p" && printf 'rc6|%s|%s\\n' "$k" "$_v"; done
    for item in $_dm_freq; do k=\${item%%:*}; p=\${item#*:}; rf "$p" && printf 'freq|%s|%s\\n' "$k" "$_v"; done
  fi
  if [ "$_first" = 1 ]; then
    _cg_u1=""
    if [ -r "$_cg/cpu.max" ] && [ -r "$_cg/cpu.stat" ]; then
      while read -r _k _val; do [ "$_k" = "usage_usec" ] && { _cg_u1="$_val"; break; }; done < "$_cg/cpu.stat" 2>/dev/null
    elif [ -r "$_ac/cpuacct.usage" ]; then
      rf "$_ac/cpuacct.usage" && _cg_u1="$_v"
    fi
    sleep 0.3
    s stat2; cat /proc/stat 2>/dev/null
    if [ -n "$_dm_rc6$_dm_freq" ]; then
      s intelgpu2
      for item in $_dm_rc6; do k=\${item%%:*}; p=\${item#*:}; rf "$p" && printf 'rc6|%s|%s\\n' "$k" "$_v"; done
      for item in $_dm_freq; do k=\${item%%:*}; p=\${item#*:}; rf "$p" && printf 'freq|%s|%s\\n' "$k" "$_v"; done
    fi
  fi
  s loadavg; rf /proc/loadavg && printf '%s\\n' "$_v"
  s uptime; rf /proc/uptime && printf '%s\\n' "$_v"
  if [ "$_disk" = 1 ]; then
    s df
    if [ "$_dm_df_local" = 1 ]; then
      df -kPl 2>/dev/null
    else
      ${LINUX_DF_MOUNTS}
    fi
  fi
  if [ -n "$_dm_ps_mains$_dm_ps_bat" ]; then
    s power
    for ps in $_dm_ps_mains; do
      pn=\${ps##*/}
      printf '%s|type|Mains\\n' "$pn"
      rf "$ps/online" && printf '%s|online|%s\\n' "$pn" "$_v"
    done
    for ps in $_dm_ps_bat; do
      pn=\${ps##*/}
      printf '%s|type|Battery\\n' "$pn"
      for k in present scope capacity status temp; do rf "$ps/$k" && printf '%s|%s|%s\\n' "$pn" "$k" "$_v"; done
    done
  fi
  s cgroup
  _cg_mmax=""
  if rf $_cg/memory.max; then
    _cg_mmax="$_v"
    printf 'memory.max=%s\\n' "$_v"
    if [ "$_v" != "max" ]; then
      rf $_cg/memory.current && printf 'memory.current=%s\\n' "$_v"
      if [ -r $_cg/memory.stat ]; then
        while read -r _k _val; do [ "$_k" = "file" ] && { printf 'memory.stat.file=%s\\n' "$_val"; break; }; done < $_cg/memory.stat 2>/dev/null
      fi
    fi
  fi
  if rf "$_cg/cpu.max"; then
    printf 'cpu.max=%s\\n' "$_v"
    case "$_v" in
      max*) ;;
      *)
        if [ -r "$_cg/cpu.stat" ]; then
          while read -r _k _val; do [ "$_k" = "usage_usec" ] && { printf 'cpu.stat.usage_usec=%s\\n' "$_val"; break; }; done < "$_cg/cpu.stat" 2>/dev/null
        fi
        [ "$_first" = 1 ] && [ -n "$_cg_u1" ] && printf 'cpu.stat.usage_usec1=%s\\n' "$_cg_u1"
        ;;
    esac
  fi
  if [ -z "$_cg_mmax" ] && rf $_cg/memory/memory.limit_in_bytes; then
    printf 'memory.limit_in_bytes=%s\\n' "$_v"
    case "$_v" in
      922337203685477*) ;;
      *)
        rf $_cg/memory/memory.usage_in_bytes && printf 'memory.usage_in_bytes=%s\\n' "$_v"
        if [ -r $_cg/memory/memory.stat ]; then
          while read -r _k _val; do [ "$_k" = "cache" ] && { printf 'memory.stat.cache=%s\\n' "$_val"; break; }; done < $_cg/memory/memory.stat 2>/dev/null
        fi
        ;;
    esac
  fi
  if rf "$_cp/cpu.cfs_quota_us"; then
    printf 'cpu.cfs_quota_us=%s\\n' "$_v"
    case "$_v" in
      -*) ;;
      *)
        rf "$_cp/cpu.cfs_period_us" && printf 'cpu.cfs_period_us=%s\\n' "$_v"
        rf "$_ac/cpuacct.usage" && printf 'cpuacct.usage=%s\\n' "$_v"
        [ "$_first" = 1 ] && [ -n "$_cg_u1" ] && printf 'cpuacct.usage1=%s\\n' "$_cg_u1"
        ;;
    esac
  fi
  if [ -n "$_dm_drm" ]; then
    s drm
    for c in $_dm_drm; do rf "$c" && printf '%s|%s\\n' "$c" "$_v"; done
  fi
  s tools
  [ "$_dm_has_nv" = 1 ] && echo nvidia-smi
  if [ "$_nv" = 1 ] && [ "$_dm_has_nv" = 1 ]; then
    s nvidia
    if [ "$_dm_has_to" = 1 ]; then timeout 2 nvidia-smi ${NVIDIA_QUERY} 2>/dev/null; else nvidia-smi ${NVIDIA_QUERY} 2>/dev/null; fi
  fi
  if [ -n "$_t0" ]; then
    _t1=$(date +%s.%N 2>/dev/null)
    case "$_t1" in ''|.*|*.|*[!0-9.]*|*.*.*) ;; *.*) s exect; printf '%s %s\\n' "$_t0" "$_t1" ;; esac
  elif [ -n "$_u0" ] && rf /proc/uptime; then
    _u1=\${_v%% *}
    [ -n "$_u1" ] && { s execup; printf '%s %s\\n' "$_u0" "$_u1"; }
  fi
  s end
}
`
}

/** Single-line persistent-session tick invocation for Linux hosts (~25 bytes on the wire). */
export function persistentLinuxTickCommand(o: ScriptOptions): string {
  const b = (v: boolean | undefined, def: boolean) => ((v ?? def) ? '1' : '0')
  return `_dm_linux_tick ${b(o.first, false)} ${b(o.staticInfo, true)} ${b(o.wantDisk, true)} ${b(o.wantNetwork, true)} ${b(o.wantTemps, true)} ${b(o.wantAllSensors, false)} ${b(o.nvidia, true)}`
}

/**
 * Compact Python 3 ctypes helper for remote macOS: reads exact kernel per-core CPU ticks via
 * `host_processor_info(PROCESSOR_CPU_LOAD_INFO)` (with optional 0.25s first-tick delta) and
 * optionally reads temperatures via AppleSMC + IOHID in the same single subprocess.
 */
export const MACOS_REMOTE_CPU_PY = [
  'import ctypes, json, sys, time',
  'first = len(sys.argv) > 1 and sys.argv[1] == "1"',
  'libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")',
  'libc.mach_host_self.restype = ctypes.c_uint32',
  'libc.host_processor_info.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.POINTER(ctypes.c_uint32)), ctypes.POINTER(ctypes.c_uint32)]',
  'libc.host_processor_info.restype = ctypes.c_int',
  'libc.vm_deallocate.argtypes = [ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t]',
  'libc.vm_deallocate.restype = ctypes.c_int',
  'try: tp = ctypes.c_uint32.in_dll(libc, "mach_task_self_").value',
  'except Exception:',
  '  libc.task_self_trap.restype = ctypes.c_uint32',
  '  tp = libc.task_self_trap()',
  'def read_cpu():',
  '  ncpu = ctypes.c_uint32(0); info = ctypes.POINTER(ctypes.c_uint32)(); cnt = ctypes.c_uint32(0)',
  '  if libc.host_processor_info(libc.mach_host_self(), 2, ctypes.byref(ncpu), ctypes.byref(info), ctypes.byref(cnt)) != 0: return []',
  '  rows = [f"{info[i*4]} {info[i*4+1]} {info[i*4+2]} {info[i*4+3]}" for i in range(ncpu.value)]',
  '  libc.vm_deallocate(tp, ctypes.cast(info, ctypes.c_void_p), cnt.value * 4)',
  '  return rows',
  'c1 = read_cpu()',
  'if not c1: sys.exit(1)',
  'print("\\n@@maccpu\\n" + "\\n".join(c1))',
  'if first:',
  '  time.sleep(0.25)',
  '  c2 = read_cpu()',
  '  if c2: print("\\n@@maccpu2\\n" + "\\n".join(c2))'
].join('\n')

export function persistentDarwinTickCommand(o: ScriptOptions): string {
  return `_dm_darwin_tick ${+o.first} ${+(o.staticInfo !== false)} ${+(o.wantDisk !== false)} ${+(o.wantNetwork !== false)} ${+(o.wantTemps !== false)}`
}

const DARWIN = (o: ScriptOptions) => {
  // perf(darwin): retain the probes and heredocs in the same shell that runs the first sample.
  const combinedPy = MACOS_IOHID_PY.replace(
    'print(json.dumps(out))',
    `if out: print("iohid|" + json.dumps(out))\n${MACOS_REMOTE_CPU_PY}\nif not out: sys.exit(3)`
  )
  return `
_dm_clock=none
if [ -n "$ZSH_VERSION" ] && zmodload zsh/datetime 2>/dev/null && [ -n "$EPOCHREALTIME" ]; then
  _dm_clock=zsh
elif command -v perl >/dev/null 2>&1; then _dm_clock=perl
fi
_dm_probe=""
if command -v smctemp >/dev/null 2>&1; then _dm_probe=smctemp
elif command -v macmon >/dev/null 2>&1; then _dm_probe=macmon
elif command -v osx-cpu-temp >/dev/null 2>&1; then _dm_probe=osx-cpu-temp
fi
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
_dm_darwin_tick() {
_dm_t0=""
case "$_dm_clock" in
  zsh) _dm_t0=$EPOCHREALTIME ;;
  perl) _dm_t0=$(perl -MTime::HiRes=time -e 'printf "%.6f", time' 2>/dev/null) ;;
esac
s uname; printf '%s\\n' "$_dm_mac"
if [ "$2" = 1 ]; then
s sw; sw_vers -productVersion 2>/dev/null
s sysctl; sysctl hw.ncpu hw.memsize machdep.cpu.brand_string vm.loadavg kern.boottime kern.hostname hw.perflevel0.logicalcpu hw.perflevel1.logicalcpu kern.memorystatus_vm_pressure_level 2>/dev/null
else
s sysctl; sysctl vm.loadavg kern.memorystatus_vm_pressure_level 2>/dev/null
fi
s vmstat; vm_stat 2>/dev/null
s swap; sysctl vm.swapusage 2>/dev/null
if [ "$3" = 1 ]; then
s mounts; /sbin/mount 2>/dev/null
s df; df -kPl 2>/dev/null || df -kP / /System/Volumes/Data 2>/dev/null
fi
s batt; pmset -g batt 2>/dev/null
_dm_got_cpu=0
_dm_got_temp=0
s probe
case "$5:$_dm_probe" in
  1:smctemp)
    _c=$(smctemp -c 2>/dev/null); _g=$(smctemp -g 2>/dev/null)
    if [ -n "$_c$_g" ]; then printf 'smctemp|%s|%s\\n' "$_c" "$_g"; _dm_got_temp=1; fi ;;
  1:macmon)
    _m=$(macmon pipe -s 1 -i 200 2>/dev/null | head -n 1)
    if [ -n "$_m" ]; then printf 'macmon|%s\\n' "$_m"; _dm_got_temp=1; fi ;;
  1:osx-cpu-temp)
    _c=$(osx-cpu-temp 2>/dev/null)
    if [ -n "$_c" ]; then printf 'osx-cpu-temp|%s|\\n' "$_c"; _dm_got_temp=1; fi ;;
esac
if [ -n "$py" ]; then
  if [ "$5" = 1 ] && [ "$_dm_got_temp" = 0 ]; then
    "$py" - "$1" <<'__DEVMON_IOHID__' 2>/dev/null
${combinedPy}
__DEVMON_IOHID__
    case $? in 0) _dm_got_cpu=1; _dm_got_temp=1 ;; 3) _dm_got_cpu=1 ;; esac
  else
    "$py" - "$1" <<'__DEVMON_MACCPU__' 2>/dev/null
${MACOS_REMOTE_CPU_PY}
__DEVMON_MACCPU__
    [ $? = 0 ] && _dm_got_cpu=1
  fi
fi
if [ "$5" = 1 ] && [ "$_dm_got_temp" = 0 ] && [ -x /usr/bin/osascript ]; then
  io_out=$(/usr/bin/osascript -l JavaScript <<'__DEVMON_IOHID_JXA__' 2>/dev/null
${MACOS_IOHID_JXA}
__DEVMON_IOHID_JXA__
  )
  if [ -n "$io_out" ] && [ "$io_out" != "[]" ]; then s probe; printf 'iohid|%s\\n' "$io_out"; fi
fi
if [ "$_dm_got_cpu" = 0 ]; then
  s pscpu; ps -A -o %cpu= 2>/dev/null
fi
if [ "$4" = 1 ]; then s netstat; netstat -ibn 2>/dev/null; fi
s gpu; ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null | grep -o '"Device Utilization %"[[:space:]]*=[[:space:]]*[0-9]*' | head -n 1
if [ -n "$_dm_t0" ]; then
  case "$_dm_clock" in
    zsh) _dm_t1=$EPOCHREALTIME ;;
    perl) _dm_t1=$(perl -MTime::HiRes=time -e 'printf "%.6f", time' 2>/dev/null) ;;
  esac
  [ -n "$_dm_t1" ] && { s exect; printf '%s %s\\n' "$_dm_t0" "$_dm_t1"; }
fi
s end
}
${persistentDarwinTickCommand(o)}`
}

const LINUX_TIMER_START = `t0=$(date +%s.%N 2>/dev/null)
u0=""
case "$t0" in
  ''|.*|*.|*[!0-9.]*|*.*.*) t0="" ;;
  *.*) ;;
  *) t0="" ;;
esac
if [ -z "$t0" ] && [ -r /proc/uptime ]; then
  { read -r u0 _ < /proc/uptime; } 2>/dev/null || u0=""
fi`

const LINUX_TIMER_END = `if [ -n "$t0" ]; then
  t1=$(date +%s.%N 2>/dev/null)
  case "$t1" in ''|.*|*.|*[!0-9.]*|*.*.*) ;; *.*) s exect; printf '%s %s\\n' "$t0" "$t1" ;; esac
elif [ -n "$u0" ] && [ -r /proc/uptime ]; then
  { read -r u1 _ < /proc/uptime; } 2>/dev/null || u1=""
  [ -n "$u1" ] && { s execup; printf '%s %s\\n' "$u0" "$u1"; }
fi`

/** The whole per-tick script; it is sent on stdin to `sh -s`, so no remote quoting is involved. */
export function remoteSampleScript(o: ScriptOptions): string {
  if (o.os === 'linux') {
    const unameLine = o.staticInfo === false ? `s uname; printf 'Linux\\n'` : `s uname; uname -sm`
    return `export LC_ALL=C
s() { printf '\\n@@%s\\n' "$1"; }
${LINUX_TIMER_START}
${unameLine}${LINUX(o)}
${LINUX_TIMER_END}
s end
`
  }
  if (o.os === 'darwin') {
    return `export LC_ALL=C
s() { printf '\\n@@%s\\n' "$1"; }
_dm_mac=$(uname -sm)${DARWIN(o)}
`
  }
  return `export LC_ALL=C
s() { printf '\\n@@%s\\n' "$1"; }
u=$(uname -sm)
case "$u" in
  Darwin*) _dm_mac="$u"${DARWIN(o)}
    ;;
  *)
s uname; printf '%s\\n' "$u"
${LINUX_TIMER_START}${LINUX(o)}
${LINUX_TIMER_END}
s end
    ;;
esac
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

/** PowerShell script for remote Windows OpenSSH targets (executed via `-EncodedCommand` UTF-16LE base64). */
export function remoteWinSampleScript(o: { wantDisk?: boolean; wantNetwork?: boolean; nvidia?: boolean } = {}): string {
  const wantDisk = o.wantDisk !== false
  const wantNet = o.wantNetwork === true
  const wantNv = o.nvidia !== false
  const psNvidiaArgs = NVIDIA_QUERY.split(' ')
    .map((a) => `'${a}'`)
    .join(' ')
  return `$ErrorActionPreference='SilentlyContinue'
$sw=[System.Diagnostics.Stopwatch]::StartNew()
$os=Get-CimInstance Win32_OperatingSystem
$cpu=Get-CimInstance Win32_Processor | Select-Object -First 1
$perf=Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'"
$cpuPct=if($perf -and $null -ne $perf.PercentProcessorTime){[double]$perf.PercentProcessorTime}elseif($cpu -and $null -ne $cpu.LoadPercentage){[double]$cpu.LoadPercentage}else{$null}
$disks=${wantDisk ? `@(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Where-Object {$_.Size -gt 0} | ForEach-Object {@{m=$_.DeviceID;fs=$_.FileSystem;s=[double]$_.Size;f=[double]$_.FreeSpace}})` : '$null'}
$batt=@(Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus,EstimatedRunTime)
$nics=${wantNet ? `@(Get-NetAdapter -Physical | Where-Object Status -eq 'Up' | Get-NetAdapterStatistics | ForEach-Object {@{i=$_.Name;r=[double]$_.ReceivedBytes;t=[double]$_.SentBytes}})` : '$null'}
$nv=${wantNv ? `if(Get-Command nvidia-smi -ErrorAction SilentlyContinue){(& nvidia-smi ${psNvidiaArgs} 2>$null) -join "\`n"}else{$null}` : '$null'}
$up=if($os.LastBootUpTime){[math]::Max(0,[int]((Get-Date)-$os.LastBootUpTime).TotalSeconds)}else{$null}
$sw.Stop()
@{
  osVer=[string]$os.Version
  arch=[string]$env:PROCESSOR_ARCHITECTURE
  host=[string]$env:COMPUTERNAME
  cpuModel=if($cpu){[string]$cpu.Name}else{''}
  cores=[int][Environment]::ProcessorCount
  cpu=$cpuPct
  memTotal=if($os){[double]$os.TotalVisibleMemorySize*1024}else{0}
  memFree=if($os){[double]$os.FreePhysicalMemory*1024}else{0}
  disks=$disks
  batt=$batt
  nics=$nics
  nv=$nv
  up=$up
  execMs=[math]::Round($sw.Elapsed.TotalMilliseconds)
} | ConvertTo-Json -Depth 4 -Compress`
}

export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

export function parseSections(text: string): Map<string, string> {
  const out = new Map<string, string>()
  let key: string | null = null
  let buf: string[] = []
  for (const line of text.split(/\r?\n/)) {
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

/** Static host metadata cached across steady-state ticks until reconnect, reset, or reboot. */
export interface RemoteStaticInfo {
  osLabel: string
  cpuModel: string
  chipLabel?: string
  nproc: number
  pCores?: number
  eCores?: number
  memTotal?: number
  bootSec?: number
  hostname?: string
  arch?: HostCapabilities['arch']
  wsl: boolean
  busybox: boolean
}

/** Counters kept between ticks to turn cumulative values into rates and reuse throttled fields. */
export interface RemoteCounters {
  at: number
  stat: ProcStat | null
  macCpu?: MacCoreTicks[] | null
  cgroupCpuUsec?: number | null
  net: NetCounter[]
  disk: DiskCounter[]
  intelGpu?: IntelGpuSample | null
  uptimeSec?: number | null
  staticInfo?: RemoteStaticInfo
  cachedDisks?: { at: number; list: DiskInfo[]; filtered: number }
  cachedDiskTemps?: TempReading[]
  gpuName?: string
  hasHybridDgpu?: boolean
}

export interface RemoteResult {
  metrics: Metrics
  info: HostInfo
  caps: Partial<HostCapabilities>
  counters: RemoteCounters
  /** `uname -s` was Darwin. */
  darwin: boolean
  wsl: boolean
  /** First tick included an artificial ~0.25–0.3 s sleep between two CPU counter reads. */
  hadSleep: boolean
  /** Remote script execution time in ms when measured on the target host, else null. */
  remoteExecMs: number | null
}

const MAX_REMOTE_EXEC_MS = 600_000

function parseTimestampPairMs(raw: string | undefined): number | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  const parts = trimmed.split(/\s+/)
  if (parts.length < 2) return null
  const pa = /^(\d+)\.(\d+)$/.exec(parts[0])
  const pb = /^(\d+)\.(\d+)$/.exec(parts[1])
  if (!pa || !pb) return null
  const secDiff = Number(pb[1]) - Number(pa[1])
  if (!Number.isFinite(secDiff) || secDiff < 0 || secDiff > 601) return null
  const fracA = Number(pa[2].padEnd(6, '0').slice(0, 6)) / 1000
  const fracB = Number(pb[2].padEnd(6, '0').slice(0, 6)) / 1000
  const deltaMs = secDiff * 1000 + (fracB - fracA)
  if (!Number.isFinite(deltaMs) || deltaMs < 0 || deltaMs > MAX_REMOTE_EXEC_MS) return null
  return Math.round(deltaMs)
}

/** Parses remote script execution duration from `@@exect` (`date +%s.%N` pair), `@@execms`, or `@@execup` (`/proc/uptime` pair). */
export function parseRemoteExecMs(sec: Map<string, string>): number | null {
  const exect = parseTimestampPairMs(sec.get('exect'))
  if (exect != null) return exect
  const msRaw = sec.get('execms')?.trim()
  if (msRaw != null && msRaw !== '') {
    const ms = Number(msRaw)
    if (Number.isFinite(ms) && ms >= 0 && ms <= MAX_REMOTE_EXEC_MS) return ms
  }
  return parseTimestampPairMs(sec.get('execup'))
}

const archOf = (m: string): HostCapabilities['arch'] =>
  /arm64|aarch64/i.test(m) ? 'arm64' : /x86_64|amd64/i.test(m) ? 'x64' : /\barm/i.test(m) ? 'arm' : 'unknown'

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
  const cached = prev?.staticInfo
  const cgKv = Object.fromEntries(
    (sec.get('cgroup') ?? '')
      .split('\n')
      .map((l) => l.split('='))
      .filter((p) => p.length === 2)
      .map(([k, v]) => [k.trim(), v.trim()])
  )
  const cg = parseCgroup(cgKv)
  let mem = memFromMeminfo(parseMeminfo(sec.get('meminfo') ?? ''))
  const wsl = sec.has('kver') ? /microsoft/i.test(sec.get('kver') ?? '') : (cached?.wsl ?? false)
  if (mem) {
    mem = applyCgroupMem(mem, cg)
    if (wsl && mem.quota == null) mem = { ...mem, quota: 'wsl' }
  }
  const parsedNproc = sec.has('nproc') ? Number(sec.get('nproc')) : Number.NaN
  const nproc = Number.isFinite(parsedNproc) && parsedNproc > 0 ? parsedNproc : (cached?.nproc ?? (stat.cores.length || 1))
  const validCpuLimit = cg.cpuLimit != null && Number.isFinite(cg.cpuLimit) && cg.cpuLimit > 0 ? cg.cpuLimit : null
  const cores2 = validCpuLimit != null ? Math.max(1, Math.round(validCpuLimit * 10) / 10) : nproc

  // Container CPU accounting: prefer true cgroup CPU usage delta (`cpu.stat usage_usec` or `cpuacct.usage`)
  // so host background load never inflates an idle container to 100%; fall back to host scaling only when absent.
  const firstCgUsecRaw = cgKv['cpu.stat.usage_usec1'] ?? (cgKv['cpuacct.usage1'] ? String(Number(cgKv['cpuacct.usage1']) / 1000) : undefined)
  const firstCgUsec = firstCgUsecRaw != null && Number.isFinite(Number(firstCgUsecRaw)) ? Number(firstCgUsecRaw) : null
  const cgPrevUsec = first ? firstCgUsec : (prev?.cgroupCpuUsec ?? null)
  const containerCpu = validCpuLimit != null ? cgroupCpuPct(cgPrevUsec, cg.cpuUsageUsec, dt, validCpuLimit) : null
  const cpuPct =
    containerCpu != null
      ? Math.round(containerCpu * 10) / 10
      : cpu
        ? validCpuLimit != null && validCpuLimit < nproc
          ? Math.min(100, (cpu.pct * nproc) / validCpuLimit)
          : cpu.pct
        : null

  const hw = hwmonTemps(parseHwmonLines(sec.get('hwmon') ?? ''))
  const zones = thermalZoneTemps(sec.get('thermal') ?? '')
  const powerMap = parsePowerSupply(sec.get('power') ?? '')
  const { battery } = batteryFromSupply(powerMap)
  const batTemps = batteryTempsFromSupply(powerMap)
  let temps: TempReading[] = mergeTemps(hw, zones)
  if (!temps.some((t) => t.src === 'battery') && batTemps.length) {
    temps = temps.concat(batTemps)
  }
  // Carry forward cached disk temperatures on non-disk ticks so NVMe SMART reads stay throttled.
  const hasFreshDiskTemps = temps.some((t) => t.src === 'disk')
  const cachedDiskTemps = hasFreshDiskTemps ? temps.filter((t) => t.src === 'disk') : prev?.cachedDiskTemps
  if (!hasFreshDiskTemps && prev?.cachedDiskTemps?.length && (sec.has('hwmon') || sec.has('thermal'))) {
    temps = temps.concat(prev.cachedDiskTemps)
  }

  let disks: DiskInfo[]
  let virtualFiltered: number
  let nextCachedDisks = prev?.cachedDisks
  if (sec.has('df') && sec.has('mounts')) {
    const mounts = realMounts(parseMounts(sec.get('mounts') ?? ''))
    const real = new Set(mounts.real.map((m) => m.mount))
    const fsOf = new Map(mounts.real.map((m) => [m.mount, m]))
    const df = parseDfP(sec.get('df') ?? '').filter((d) => real.has(d.mount) && d.sizeBytes > 0)
    // Use `d.usedBytes` directly from `df -kP` (matches `df -h` and local Linux without counting 5% root reserve as used).
    const rawDisks: DiskInfo[] = df.map((d) => ({
      mount: d.mount,
      fs: fsOf.get(d.mount)?.fs ?? '',
      dev: (fsOf.get(d.mount)?.dev ?? d.dev).replace(/^\/dev\//, ''),
      sizeBytes: d.sizeBytes,
      usedBytes: Math.min(d.sizeBytes, d.usedBytes),
      availBytes: d.availBytes
    }))
    disks = attachDiskTemps(rawDisks, temps)
    virtualFiltered = mounts.filtered
    nextCachedDisks = { at: now, list: disks, filtered: virtualFiltered }
  } else if (prev?.cachedDisks) {
    disks = attachDiskTemps(prev.cachedDisks.list, temps)
    virtualFiltered = prev.cachedDisks.filtered
  } else {
    disks = []
    virtualFiltered = 0
  }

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
  const hasNvidia = tools.includes('nvidia-smi') || !!nvidia || !!prev?.hasHybridDgpu
  const isHybridDgpu = hasNvidia && !!battery
  const gpu =
    nvidia ??
    (!sec.has('nvidia') && (isHybridDgpu || prev?.hasHybridDgpu)
      ? { kind: 'nvidia' as const, name: prev?.gpuName ?? 'NVIDIA GPU', util: null, paused: true, oneShotAt: null }
      : drm.length
        ? { kind: 'amd' as const, name: 'AMD GPU', util: Math.max(...drm), tempC: gpuTempC }
        : intelCur
          ? { kind: 'intel' as const, name: 'Intel GPU', util: intelUtil, freqMhz: intelCur.freqMhz, tempC: gpuTempC }
          : null)

  const net = sec.has('netdev') ? parseNetDev(sec.get('netdev') ?? '') : []
  const disk = parseDiskstats(sec.get('diskstats') ?? '')
  const rates = sec.has('netdev') && prev && prev.net.length && dt > 0 ? netRates(prev.net, net, (now - prev.at) / 1000) : []
  const io = prev ? ioRate(prev.disk, disk, (now - prev.at) / 1000) : null
  const busybox = sec.has('dfimpl') ? /busybox/i.test(sec.get('dfimpl') ?? '') : (cached?.busybox ?? false)
  const uptimeSec = parseUptime(sec.get('uptime') ?? '')
  const rebooted = prev?.uptimeSec != null && uptimeSec != null && uptimeSec + 5 < prev.uptimeSec
  const osLabel = sec.has('osrelease') ? (osReleaseLabel(sec.get('osrelease') ?? '') ?? 'Linux') : (cached?.osLabel ?? 'Linux')
  const cpuModel = sec.has('cpuinfo') ? (cpuModelFromCpuinfo(sec.get('cpuinfo') ?? '') ?? '') : (cached?.cpuModel ?? '')
  const hostname = sec.has('hostname') ? ((sec.get('hostname') ?? '').trim() || undefined) : cached?.hostname
  const parsedArch = archOf(uname)
  const arch = parsedArch !== 'unknown' ? parsedArch : (cached?.arch ?? 'unknown')
  const hasFullStatic = sec.has('osrelease') && sec.has('kver') && sec.has('nproc')
  const nextStatic: RemoteStaticInfo | undefined = rebooted
    ? undefined
    : hasFullStatic
      ? { osLabel, cpuModel, nproc, ...(hostname ? { hostname } : {}), arch, wsl, busybox }
      : cached

  const metrics: Metrics = {
    at: now,
    cpu: cpuPct,
    cores,
    cpuSplit: cpu ? { user: cpu.user, sys: cpu.sys, iowait: cpu.iowait } : null,
    load: parseLoadavg(sec.get('loadavg') ?? ''),
    mem,
    temps,
    disks,
    virtualFiltered,
    gpu,
    battery,
    net: rates[0] ? { rxBps: rates[0].rxBps, txBps: rates[0].txBps, iface: rates[0].iface } : null,
    io,
    rttMs: null,
    uptimeSec
  }
  const info: HostInfo = {
    osLabel,
    cpuModel,
    cores: Math.round(cores2) || nproc,
    hostname
  }
  const caps: Partial<HostCapabilities> = {
    os: 'linux',
    arch,
    shellFlavor: busybox ? 'busybox' : 'posix-gnu',
    cgroupQuota: mem?.quota === 'cgroup' || validCpuLimit != null ? cg.version : 'none',
    thermalSource: hw.length ? 'hwmon' : zones.length ? 'thermal-zone' : nvidia?.tempC != null ? 'nvidia' : 'none',
    gpuSource: hasNvidia ? 'nvidia' : drm.length ? 'amd-drm' : intelCur ? 'intel-drm' : 'none',
    hasBattery: !!battery,
    hasHybridDgpu: isHybridDgpu
  }
  const gpuName = nvidia?.name ?? prev?.gpuName
  return {
    metrics,
    info,
    caps,
    counters: {
      at: now,
      stat,
      cgroupCpuUsec: cg.cpuUsageUsec,
      net,
      disk,
      intelGpu: intelCur,
      uptimeSec,
      ...(nextStatic ? { staticInfo: nextStatic } : {}),
      ...(nextCachedDisks ? { cachedDisks: nextCachedDisks } : {}),
      ...(cachedDiskTemps?.length ? { cachedDiskTemps } : {}),
      ...(gpuName ? { gpuName } : {}),
      ...(isHybridDgpu ? { hasHybridDgpu: true } : {})
    },
    darwin: false,
    wsl,
    hadSleep: sec.has('stat2'),
    remoteExecMs: parseRemoteExecMs(sec)
  }
}

function darwinFromSections(sec: Map<string, string>, prev: RemoteCounters | null, now: number, uname: string): RemoteResult {
  const sc = parseSysctl(sec.get('sysctl') ?? '')
  const cached = prev?.staticInfo
  const ncpu = Number(sc['hw.ncpu']) || cached?.nproc || 1
  const total = Number(sc['hw.memsize']) || cached?.memTotal || 0
  const pressure = parseMacMemPressure(sc['kern.memorystatus_vm_pressure_level'])
  const mem = total
    ? memFromVmStat(parseVmStat(sec.get('vmstat') ?? ''), total, parseSwapUsage(sec.get('swap') ?? ''), pressure)
    : null

  // Prefer real kernel CPU tick deltas from `host_processor_info` (`@@maccpu` / `@@maccpu2`), falling back to `ps %cpu`.
  const curMacCpu = parseMacCpuTicks(sec.get('maccpu2') ?? sec.get('maccpu') ?? '')
  const firstMacCpu = sec.has('maccpu2') ? parseMacCpuTicks(sec.get('maccpu') ?? '') : null
  const prevMacCpu = firstMacCpu ?? prev?.macCpu ?? null
  const kernelCpu = curMacCpu && prevMacCpu ? macCpuDelta(prevMacCpu, curMacCpu) : null
  const psCpu = sec.get('pscpu')?.trim()
  const cpuSum = psCpu ? psCpu.split(/\s+/).reduce((sum, value) => sum + Number(value), 0) : NaN
  const cpuPct = kernelCpu ? kernelCpu.pct : Number.isFinite(cpuSum) ? Math.min(100, cpuSum / ncpu) : null

  let disks: Metrics['disks']
  let virtualFiltered: number
  let nextCachedDisks = prev?.cachedDisks
  if (sec.has('df')) {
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
    disks = []
    if (primary) {
      seen.add(macDiskKey(primary.dev, primary.sizeBytes, primary.availBytes))
      disks.push({
        mount: '/',
        fs: mounts.get(primary.mount)?.fs ?? 'apfs',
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
        fs: mounts.get(d.mount.trim().normalize('NFC'))?.fs ?? 'apfs',
        dev: d.dev.replace(/^\/dev\//, ''),
        sizeBytes: d.sizeBytes,
        usedBytes: Math.max(0, d.sizeBytes - d.availBytes),
        availBytes: d.availBytes
      })
    }
    virtualFiltered = Math.max(0, parseDfP(sec.get('df') ?? '').length - disks.length)
    nextCachedDisks = { at: now, list: disks, filtered: virtualFiltered }
  } else if (prev?.cachedDisks) {
    disks = prev.cachedDisks.list
    virtualFiltered = prev.cachedDisks.filtered
  } else {
    disks = []
    virtualFiltered = 0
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
  const brand = sc['machdep.cpu.brand_string'] ?? cached?.cpuModel ?? ''
  const gpuUtil = parseIoregGpu(sec.get('gpu') ?? '')
  const gpuTempC = selectComponentTemp(temps, 'gpu')
  const nics = sec.has('netstat') ? parseNetstatIb(sec.get('netstat') ?? '').filter((n) => isPhysicalMacNic(n.iface)) : []
  const rates = sec.has('netstat') && prev && prev.net.length ? netRates(prev.net, nics, (now - prev.at) / 1000) : []
  const apple = /Apple/.test(brand)

  const parsedBoot = /sec = (\d+)/.exec(String(sc['kern.boottime'] ?? ''))
  const bootSec = parsedBoot ? Number(parsedBoot[1]) : cached?.bootSec
  const uptimeSec = sc['kern.boottime']
    ? uptimeFromBoottime(sc['kern.boottime'], now)
    : bootSec != null
      ? Math.max(0, Math.round(now / 1000 - bootSec))
      : null

  const p = Number(sc['hw.perflevel0.logicalcpu']) || cached?.pCores || 0
  const e = Number(sc['hw.perflevel1.logicalcpu']) || cached?.eCores || 0
  const osLabel = sec.has('sw') ? `macOS ${(sec.get('sw') ?? '').trim()}`.trim() : (cached?.osLabel ?? 'macOS')
  const hostname = sc['kern.hostname'] ?? cached?.hostname
  const parsedArch = archOf(uname)
  const arch = parsedArch !== 'unknown' ? parsedArch : (cached?.arch ?? 'unknown')
  const cLabel = chipLabel(brand) || cached?.chipLabel || ''
  const hasFullStatic = sec.has('sw') && !!sc['hw.ncpu'] && !!sc['hw.memsize']
  const nextStatic: RemoteStaticInfo | undefined = hasFullStatic
    ? {
        osLabel,
        cpuModel: brand,
        chipLabel: cLabel,
        nproc: ncpu,
        ...(p > 0 && e > 0 ? { pCores: p, eCores: e } : {}),
        memTotal: total,
        ...(bootSec != null ? { bootSec } : {}),
        ...(hostname ? { hostname } : {}),
        arch,
        wsl: false,
        busybox: false
      }
    : cached

  const gpuTempDormant = apple && gpuTempC == null && thermalSource !== 'none' && probeKind !== 'osx-cpu-temp' && temps.length > 0
  const metrics: Metrics = {
    at: now,
    cpu: cpuPct,
    cores: kernelCpu ? kernelCpu.cores : null,
    cpuSplit: kernelCpu ? { user: kernelCpu.user, sys: kernelCpu.sys, iowait: 0 } : null,
    load: parseMacLoad(sc['vm.loadavg']),
    mem,
    temps,
    disks,
    virtualFiltered,
    gpu:
      apple && gpuUtil != null
        ? {
            kind: 'apple',
            name: `${cLabel} GPU`,
            util: gpuUtil,
            ...(gpuTempC != null ? { tempC: gpuTempC } : gpuTempDormant ? { tempDormant: true } : {})
          }
        : null,
    battery: batt.battery,
    net: rates[0] ? { rxBps: rates[0].rxBps, txBps: rates[0].txBps, iface: rates[0].iface } : null,
    io: null,
    rttMs: null,
    uptimeSec
  }
  const info: HostInfo = {
    osLabel,
    cpuModel: brand,
    chipLabel: cLabel,
    cores: ncpu,
    ...(p > 0 && e > 0 ? { pCores: p, eCores: e } : {}),
    hostname
  }
  const caps: Partial<HostCapabilities> = {
    ...defaultCaps('ssh'),
    os: 'darwin',
    arch,
    shellFlavor: 'darwin-bsd',
    thermalSource,
    gpuSource: apple ? 'apple-silicon' : 'none',
    hasBattery: !!batt.battery
  }
  return {
    metrics,
    info,
    caps,
    counters: {
      at: now,
      stat: null,
      macCpu: curMacCpu,
      net: nics,
      disk: [],
      uptimeSec,
      ...(nextStatic ? { staticInfo: nextStatic } : {}),
      ...(nextCachedDisks ? { cachedDisks: nextCachedDisks } : {})
    },
    darwin: true,
    wsl: false,
    hadSleep: sec.has('maccpu2'),
    remoteExecMs: parseRemoteExecMs(sec)
  }
}

/** Parses JSON emitted by `remoteWinSampleScript()` on a Windows OpenSSH target. */
export function metricsFromWinJson(
  raw: string,
  prev: RemoteCounters | null,
  now: number,
  opts: { nvidiaPaused?: boolean } = {}
): RemoteResult | null {
  const trimmed = raw.trim()
  const jsonStart = trimmed.indexOf('{')
  if (jsonStart < 0) return null
  let data: {
    osVer?: string
    arch?: string
    host?: string
    cpuModel?: string
    cores?: number
    cpu?: number | null
    memTotal?: number
    memFree?: number
    disks?: { m?: string; fs?: string; s?: number; f?: number }[] | null
    batt?: unknown
    nics?: { i?: string; r?: number; t?: number }[] | null
    nv?: string | null
    up?: number | null
    execMs?: number | null
  }
  try {
    data = JSON.parse(trimmed.slice(jsonStart))
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || !data.memTotal || data.memTotal <= 0) return null
  const total = Number(data.memTotal)
  const free = Math.max(0, Math.min(total, Number(data.memFree ?? 0)))
  const cpuVal = data.cpu != null && Number.isFinite(Number(data.cpu)) ? Math.max(0, Math.min(100, Number(data.cpu))) : null
  const batt = parseWinBattery(JSON.stringify(data.batt ?? null))
  const parsedGpu = typeof data.nv === 'string' && data.nv.trim() ? parseNvidiaSmi(data.nv) : null
  const gpu =
    parsedGpu ??
    (opts.nvidiaPaused
      ? { kind: 'nvidia' as const, name: prev?.gpuName ?? 'NVIDIA GPU', util: null, paused: true, oneShotAt: null }
      : null)
  const temps: TempReading[] = parsedGpu?.tempC != null ? [{ src: 'gpu', label: parsedGpu.name, c: parsedGpu.tempC }] : []
  let disks: DiskInfo[]
  let nextCachedDisks = prev?.cachedDisks
  if (Array.isArray(data.disks)) {
    disks = data.disks
      .filter((d) => d && d.m && Number(d.s) > 0)
      .map((d) => {
        const s = Number(d.s)
        const f = Math.max(0, Math.min(s, Number(d.f ?? 0)))
        return {
          mount: String(d.m),
          fs: String(d.fs || 'ntfs').toLowerCase(),
          dev: String(d.m),
          sizeBytes: s,
          usedBytes: s - f,
          availBytes: f
        }
      })
    nextCachedDisks = { at: now, list: disks, filtered: 0 }
  } else {
    disks = prev?.cachedDisks?.list ?? []
  }
  const nics: NetCounter[] = Array.isArray(data.nics)
    ? data.nics
        .filter((n) => n && n.i)
        .map((n) => ({ iface: String(n.i), rx: Number(n.r ?? 0), tx: Number(n.t ?? 0) }))
    : []
  const rates = Array.isArray(data.nics) && prev && prev.net.length ? netRates(prev.net, nics, (now - prev.at) / 1000) : []
  const osLabel = windowsLabel(String(data.osVer ?? ''))
  const cores = Math.max(1, Math.round(Number(data.cores) || 1))
  const arch = archOf(String(data.arch ?? ''))
  const execMs = data.execMs != null && Number.isFinite(Number(data.execMs)) && Number(data.execMs) >= 0 ? Math.round(Number(data.execMs)) : null
  return {
    metrics: {
      at: now,
      cpu: cpuVal,
      cores: null,
      cpuSplit: null,
      load: null,
      mem: {
        totalBytes: total,
        usedBytes: total - free,
        cacheBytes: 0,
        swapTotalBytes: 0,
        swapUsedBytes: 0,
        quota: null
      },
      temps,
      disks,
      virtualFiltered: 0,
      gpu,
      battery: batt.battery,
      net: rates[0] ? { rxBps: rates[0].rxBps, txBps: rates[0].txBps, iface: rates[0].iface } : null,
      io: null,
      rttMs: null,
      uptimeSec: data.up != null && Number.isFinite(Number(data.up)) ? Number(data.up) : null
    },
    info: {
      osLabel,
      cpuModel: String(data.cpuModel ?? '').trim(),
      cores,
      hostname: data.host || undefined
    },
    caps: {
      os: 'win32',
      arch,
      shellFlavor: 'win-native',
      thermalSource: parsedGpu?.tempC != null ? 'nvidia' : 'none',
      gpuSource: gpu ? 'nvidia' : 'none',
      hasBattery: !!batt.battery,
      hasHybridDgpu: (!!gpu && !!batt.battery) || !!opts.nvidiaPaused
    },
    counters: {
      at: now,
      stat: null,
      net: nics,
      disk: [],
      ...(nextCachedDisks ? { cachedDisks: nextCachedDisks } : {}),
      ...(parsedGpu?.name || prev?.gpuName ? { gpuName: parsedGpu?.name ?? prev?.gpuName } : {}),
      ...((!!gpu && !!batt.battery) || !!opts.nvidiaPaused ? { hasHybridDgpu: true } : {})
    },
    darwin: false,
    wsl: false,
    hadSleep: false,
    remoteExecMs: execMs
  }
}
