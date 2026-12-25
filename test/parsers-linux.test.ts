import { test } from 'node:test'
import assert from 'node:assert/strict'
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
  realMounts,
  thermalZoneTemps
} from '../src/worker/parsers/linux.ts'
import { selectComponentTemp, tempSevOf } from '../src/shared/health.ts'

const STAT_A = `cpu  1000 0 500 8000 100 0 0 0 0 0
cpu0 500 0 250 4000 50 0 0 0 0 0
cpu1 500 0 250 4000 50 0 0 0 0 0
intr 12345`
const STAT_B = `cpu  1300 0 600 8500 100 0 0 0 0 0
cpu0 450 0 250 4050 50 0 0 0 0 0
cpu1 850 0 350 4450 50 0 0 0 0 0`

test('proc/stat: total and per-core usage between two readings', () => {
  const a = parseProcStat(STAT_A)!
  const b = parseProcStat(STAT_B)!
  assert.equal(a.cores.length, 2)
  const d = cpuDelta(a.total, b.total)!
  // busy +400 of +900
  assert.equal(Math.round(d.pct * 10) / 10, 44.4)
  assert.equal(Math.round(d.user), 33)
  // cpu0's counters went backwards: that core reads 0, the others keep their rate
  assert.deepEqual(coreDeltas(a.cores, b.cores), [0, 50])
  // a hot-plugged core changes the set: no per-core rates this tick
  assert.equal(coreDeltas(a.cores, b.cores.slice(0, 1)), null)
  const c = parseProcStat(STAT_B.replace('cpu0 450', 'cpu0 550'))!
  const cores = coreDeltas(a.cores, c.cores)!
  assert.equal(cores.length, 2)
  assert.ok(cores.every((v) => v >= 0 && v <= 100))
})

test('proc/stat: counters that go backwards give no reading; huge core indices do not create sparse arrays', () => {
  const a = parseProcStat(STAT_B)!
  const b = parseProcStat(STAT_A)!
  assert.equal(cpuDelta(a.total, b.total), null)
  assert.equal(parseProcStat('garbage'), null)
  const sparse = parseProcStat('cpu  100 0 50 800 0 0 0 0\ncpu0 50 0 25 400 0 0 0 0\ncpu999999999 50 0 25 400 0 0 0 0\n')!
  assert.equal(sparse.cores.length, 1, 'out-of-range core index is ignored without sparse-array allocation')
})

const MEMINFO = `MemTotal:       16303428 kB
MemFree:         1046428 kB
MemAvailable:   10242516 kB
Buffers:          393212 kB
Cached:          8261132 kB
SReclaimable:     391200 kB
Shmem:            700000 kB
SwapTotal:       2097148 kB
SwapFree:        1048574 kB`

test('meminfo: used is total minus available, swap in bytes', () => {
  const m = memFromMeminfo(parseMeminfo(MEMINFO))!
  assert.equal(m.totalBytes, 16303428 * 1024)
  assert.equal(m.usedBytes, (16303428 - 10242516) * 1024)
  assert.equal(m.swapTotalBytes, 2097148 * 1024)
  assert.equal(m.swapUsedBytes, (2097148 - 1048574) * 1024)
  assert.ok(m.cacheBytes > 0 && m.cacheBytes <= m.totalBytes - m.usedBytes)
  assert.equal(m.quota, null)
})

test('meminfo: BusyBox / old kernels without MemAvailable still read', () => {
  const m = memFromMeminfo(parseMeminfo('MemTotal: 1000 kB\nMemFree: 200 kB\nBuffers: 100 kB\nCached: 300 kB'))!
  assert.equal(m.totalBytes, 1000 * 1024)
  assert.ok(m.usedBytes > 0 && m.usedBytes < m.totalBytes)
})

test('cgroup v2: memory.max and cpu.max become the denominators', () => {
  const cg = parseCgroup({ 'memory.max': String(2 * 1024 ** 3), 'memory.current': String(1024 ** 3), 'memory.stat.file': String(256 * 1024 ** 2), 'cpu.max': '150000 100000' })
  assert.equal(cg.version, 'v2')
  assert.equal(cg.cpuLimit, 1.5)
  const mem = applyCgroupMem(memFromMeminfo(parseMeminfo(MEMINFO))!, cg)
  assert.equal(mem.quota, 'cgroup')
  assert.equal(mem.totalBytes, 2 * 1024 ** 3)
  assert.equal(mem.usedBytes, 1024 ** 3 - 256 * 1024 ** 2)
})

test('cgroup v2: "max" and non-positive or malformed cpu.max values yield null limit', () => {
  const cg = parseCgroup({ 'memory.max': 'max', 'cpu.max': 'max 100000' })
  assert.equal(cg.version, 'v2')
  assert.equal(cg.memLimit, null)
  assert.equal(cg.cpuLimit, null)
  assert.equal(parseCgroup({ 'cpu.max': '0 100000' }).cpuLimit, null, 'zero quota does not divide by zero')
  assert.equal(parseCgroup({ 'cpu.max': '-100 100000' }).cpuLimit, null)
  assert.equal(parseCgroup({ 'cpu.max': '100000 0' }).cpuLimit, null)
  assert.equal(parseCgroup({ 'cpu.max': 'bad 100000' }).cpuLimit, null)
  const base = memFromMeminfo(parseMeminfo(MEMINFO))!
  assert.deepEqual(applyCgroupMem(base, cg), base)
})

test('cgroup v1: limit_in_bytes and cfs quota; the page-rounded LONG_MAX is unlimited', () => {
  const cg = parseCgroup({ 'memory.limit_in_bytes': String(512 * 1024 ** 2), 'memory.usage_in_bytes': String(300 * 1024 ** 2), 'memory.stat.cache': String(100 * 1024 ** 2), 'cpu.cfs_quota_us': '50000', 'cpu.cfs_period_us': '100000' })
  assert.equal(cg.version, 'v1')
  assert.equal(cg.cpuLimit, 0.5)
  assert.equal(cg.memLimit, 512 * 1024 ** 2)
  const unl = parseCgroup({ 'memory.limit_in_bytes': '9223372036854771712', 'cpu.cfs_quota_us': '-1', 'cpu.cfs_period_us': '100000' })
  assert.equal(unl.memLimit, null)
  assert.equal(unl.cpuLimit, null)
  assert.equal(parseCgroup({}).version, 'none')
})

const MOUNTS = `/dev/nvme0n1p2 / ext4 rw,relatime 0 0
proc /proc proc rw 0 0
sysfs /sys sysfs rw 0 0
tmpfs /run tmpfs rw 0 0
/dev/nvme0n1p1 /boot/efi vfat rw 0 0
/dev/loop3 /snap/core22/1380 squashfs ro 0 0
overlay /var/lib/docker/overlay2/abc/merged overlay rw 0 0
/dev/sda1 /mnt/data\\040disk ext4 rw 0 0
/dev/nvme0n1p2 /var/snap/bind ext4 rw 0 0
//nas/share /mnt/nas fuse.sshfs rw 0 0
drvfs /mnt/c 9p rw 0 0
/dev/sdb1 /media/usb vfat rw 0 0
tank/home /home zfs rw 0 0
cgroup2 /sys/fs/cgroup cgroup2 rw 0 0`

test('mounts: virtual, system, snap, loop, FUSE, bind duplicates are filtered', () => {
  const { real, filtered } = realMounts(parseMounts(MOUNTS))
  assert.deepEqual(real.map((m) => m.mount).sort(), ['/', '/home', '/media/usb', '/mnt/data disk'])
  assert.equal(filtered, 10)
})

test('mounts: read-only image filesystems and loop devices are filtered while real disks are kept', () => {
  const { real, filtered } = realMounts(
    parseMounts(`/dev/sda2 / ext4 rw,relatime 0 0
/dev/sda3 /home ext4 rw,relatime 0 0
/dev/sdb1 /data xfs rw,relatime 0 0
/dev/sdc1 /media/dev/ExternalSSD exfat rw,nosuid 0 0
/dev/sdd1 /srv/archive ext4 ro,relatime 0 0
/dev/loop0 /snap/core24/1643 squashfs ro,nodev 0 0
/dev/loop1 /mnt/image ext4 ro,relatime 0 0
/dev/loop2p1 /media/dev/Installer hfsplus ro,nosuid 0 0
/dev/sr0 /media/dev/UBUNTU\\04024_04 iso9660 ro,nosuid 0 0
/dev/sr1 /media/dev/DVD udf ro,nosuid 0 0
/dev/mapper/system /opt/system erofs ro 0 0
/dev/mmcblk0p3 /opt/rom cramfs ro 0 0
/dev/sde1 /opt/app squashfs ro 0 0`)
  )
  assert.deepEqual(real.map((m) => m.mount), ['/', '/home', '/data', '/media/dev/ExternalSSD', '/srv/archive'])
  assert.equal(filtered, 8)
})

test('df -kP: GNU and BusyBox output, mount points with spaces', () => {
  const gnu = parseDfP(`Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/nvme0n1p2   981876212 190537372 741396532      21% /
/dev/sda1        100000000  90000000  10000000      90% /mnt/data disk`)
  assert.equal(gnu.length, 2)
  assert.equal(gnu[1].mount, '/mnt/data disk')
  assert.equal(gnu[0].sizeBytes, 981876212 * 1024)
  const bb = parseDfP(`Filesystem           1024-blocks    Used Available Capacity Mounted on
/dev/root              7454720   3145728   3970560  44% /
tmpfs                    65536         0     65536   0% /dev`)
  assert.equal(bb.length, 2)
  assert.equal(bb[0].availBytes, 3970560 * 1024)
  const full = parseDfP('Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda2 1000 999 -40 105% /')
  assert.equal(full[0].availBytes, 0)
  assert.equal(full[0].mount, '/')
})

test('hwmon: chips are classified; acpitz denoising keeps coretemp Package id 0 and nvme Composite', () => {
  const chans = parseHwmonLines(`hwmon0|k10temp|Tctl|61250
hwmon1|nvme|Composite|38850
hwmon2|amdgpu|edge|47000
hwmon3|nct6798|CPUTIN|40500
hwmon4|nct6798|SYSTIN|33000
hwmon5|acpitz||-273000
hwmon6|drivetemp||36000
hwmon7|BAT0|battery|29000
broken line`)
  const t = hwmonTemps(chans)
  assert.deepEqual(
    t.map((x) => x.src),
    ['cpu', 'disk', 'gpu', 'cpu', 'other', 'disk', 'battery']
  )
  assert.equal(t[0].c, 61.3)
  const acpi = hwmonTemps(parseHwmonLines('hwmon1|acpitz||30000\nhwmon1|acpitz||29000\nhwmon1|acpitz||28000'))
  assert.deepEqual(acpi.map((x) => x.label), ['acpitz', 'acpitz #2', 'acpitz #3'], 'repeated unlabelled channels stay distinct')
  assert.ok(acpi.every((x) => x.src === 'other'), 'acpitz is classified as other by default')

  // Ubuntu-like real layout: hwmon1:acpitz=102°C + hwmon5:coretemp Package id 0=46°C + hwmon3:nvme Composite=33°C
  const ubuntuHw = hwmonTemps(parseHwmonLines(`hwmon1|acpitz||102000
hwmon3|nvme|Composite|33000
hwmon3|nvme|Sensor 2|46500
hwmon5|coretemp|Package id 0|46000
hwmon5|coretemp|Core 0|44000
hwmon5|coretemp|Core 1|45000`))
  const ubuntuZones = thermalZoneTemps('acpitz|102000\nx86_pkg_temp|46000')
  const mergedUbuntu = mergeTemps(ubuntuHw, ubuntuZones)
  assert.equal(selectComponentTemp(mergedUbuntu, 'cpu'), 46, 'selects coretemp Package id 0 instead of 102°C acpitz')
  assert.equal(selectComponentTemp(mergedUbuntu, 'disk'), 33, 'selects nvme Composite instead of Sensor 2')
  assert.equal(tempSevOf('cpu', selectComponentTemp(mergedUbuntu, 'cpu')), 'ok', 'no false CPU critical alert from acpitz')

  // Per-component physical thresholds
  assert.equal(tempSevOf('cpu', 79), 'ok')
  assert.equal(tempSevOf('cpu', 80), 'warn')
  assert.equal(tempSevOf('cpu', 92), 'crit')
  assert.equal(tempSevOf('gpu', 80), 'warn')
  assert.equal(tempSevOf('gpu', 92), 'crit')
  assert.equal(tempSevOf('disk', 59), 'ok')
  assert.equal(tempSevOf('disk', 60), 'warn')
  assert.equal(tempSevOf('disk', 70), 'crit')
  assert.equal(tempSevOf('battery', 39), 'ok')
  assert.equal(tempSevOf('battery', 40), 'warn')
  assert.equal(tempSevOf('battery', 45), 'crit')

  // Dual-socket servers: selectComponentTemp picks the highest Package id N reading
  const dualSocket = hwmonTemps(
    parseHwmonLines(
      'hwmon0|coretemp|Package id 0|52000\nhwmon0|coretemp|Core 0|50000\nhwmon1|coretemp|Package id 1|61000\nhwmon1|coretemp|Core 16|58000'
    )
  )
  assert.equal(selectComponentTemp(dualSocket, 'cpu'), 61, 'selects highest package temperature across dual sockets')

  // When hwmon already has CPU readings, non-CPU thermal zones (GPU/disk/battery) still merge while thermal-zone CPU/acpitz stay excluded
  const hwWithCpuOnly = hwmonTemps(parseHwmonLines('hwmon0|coretemp|Package id 0|47000'))
  const extraZones = thermalZoneTemps('acpitz|99000\nx86_pkg_temp|55000\ngpu-thermal|63000\nnvme-zone|41000\nbattery-zone|32000')
  const mergedWithZones = mergeTemps(hwWithCpuOnly, extraZones)
  assert.equal(selectComponentTemp(mergedWithZones, 'cpu'), 47, 'hwmon CPU reading stays authoritative')
  assert.equal(selectComponentTemp(mergedWithZones, 'gpu'), 63, 'merges dedicated GPU thermal_zone even when hwmon has CPU')
  assert.equal(selectComponentTemp(mergedWithZones, 'disk'), 41, 'merges dedicated disk thermal_zone even when hwmon has CPU')
  assert.equal(selectComponentTemp(mergedWithZones, 'battery'), 32, 'merges dedicated battery thermal_zone even when hwmon has CPU')
  assert.equal(mergedWithZones.some((x) => x.label === 'acpitz' || x.label === 'x86_pkg_temp'), false)

  // Fallback: when NO dedicated CPU sensor exists anywhere, acpitz acts as CPU fallback
  const acpiOnly = mergeTemps(acpi, [])
  assert.equal(selectComponentTemp(acpiOnly, 'cpu'), 30, 'acpitz falls back to cpu only when no dedicated CPU sensor exists')

  // ARM thermal zones fill missing hwmon CPU/GPU
  const arm = mergeTemps([], thermalZoneTemps('cpu-thermal|48300\ngpu-thermal|45000'))
  assert.deepEqual(arm.map((x) => [x.src, x.c]), [['cpu', 48.3], ['gpu', 45]])

  // Battery temp from /sys/class/power_supply/BAT0/temp (tenths of °C)
  const batPs = parsePowerSupply('BAT0|type|Battery\nBAT0|capacity|80\nBAT0|temp|315\n')
  assert.deepEqual(batteryTempsFromSupply(batPs), [{ src: 'battery', label: 'BAT0 temp', c: 31.5 }])
})

test('net/dev: physical interfaces only, rates from deltas, counter wrap skipped', () => {
  const a = parseNetDev(`Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  eth0: 100000 100 0 0 0 0 0 0 50000 50 0 0 0 0 0 0
docker0: 5 1 0 0 0 0 0 0 5 1 0 0 0 0 0 0
 wlan0: 10 1 0 0 0 0 0 0 10 1 0 0 0 0 0 0`)
  assert.equal(a.length, 4)
  const b = a.map((n) => (n.iface === 'eth0' ? { ...n, rx: n.rx + 20000, tx: n.tx + 4000 } : n.iface === 'wlan0' ? { ...n, rx: 0 } : n))
  const r = netRates(a, b, 2)
  assert.deepEqual(r, [{ iface: 'eth0', rxBps: 10000, txBps: 2000 }])
  assert.deepEqual(netRates(a, b, Number.NaN), [])
  assert.deepEqual(netRates(a, b, Number.POSITIVE_INFINITY), [])
  assert.deepEqual(netRates(a, [{ iface: 'eth0', rx: Number.NaN, tx: 100 }], 2), [])
})

test('diskstats: whole disks only, sectors to bytes', () => {
  const a = parseDiskstats(` 259       0 nvme0n1 1000 0 2000 0 500 0 4000 0 0 0 0
 259       1 nvme0n1p1 10 0 20 0 5 0 40 0 0 0 0
   7       0 loop0 1 0 2 0 0 0 0 0 0 0 0
   8       0 sda 10 0 100 0 10 0 100 0 0 0 0`)
  assert.deepEqual(a.map((d) => d.dev), ['nvme0n1', 'sda'])
  const b = a.map((d) => ({ ...d, readBytes: d.readBytes + 1024, writeBytes: d.writeBytes + 2048 }))
  assert.deepEqual(ioRate(a, b, 1), { readBps: 2048, writeBps: 4096 })
  assert.equal(ioRate([], b, 1), null)
  assert.equal(ioRate(a, b, Number.NaN), null)
  assert.equal(ioRate(a, b, 0), null)
  assert.deepEqual(ioRate(a, [{ dev: 'sda', readBytes: Number.NaN, writeBytes: Number.NaN }], 1), { readBps: 0, writeBps: 0 })
})

test('power_supply: battery state, watts, time left and AC', () => {
  const ps = parsePowerSupply(`BAT0|type|Battery
BAT0|status|Discharging
BAT0|capacity|42
BAT0|power_now|12500000
BAT0|energy_now|25000000
BAT0|energy_full|50000000
AC|type|Mains
AC|online|0
hidpp_battery_0|type|Battery
hidpp_battery_0|scope|Device
hidpp_battery_0|capacity|90`)
  const { battery, acOnline } = batteryFromSupply(ps)
  assert.equal(acOnline, false)
  assert.deepEqual(battery, { pct: 42, state: 'discharging', minutesLeft: 120, watts: 12.5, lowPower: false })
  const none = batteryFromSupply(parsePowerSupply(''))
  assert.deepEqual(none, { battery: null, acOnline: null })
})

test('os-release, cpuinfo (x86 and ARM), loadavg', () => {
  assert.equal(osReleaseLabel('NAME="Ubuntu"\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"'), 'Ubuntu 24.04')
  assert.equal(osReleaseLabel('NAME="Debian GNU/Linux"\nVERSION_ID="12"'), 'Debian 12')
  assert.equal(osReleaseLabel('NAME="Alpine Linux"\nVERSION_ID=3.20.3'), 'Alpine 3.20')
  assert.equal(cpuModelFromCpuinfo('model name\t: AMD Ryzen 9 7950X 16-Core Processor'), 'AMD Ryzen 9 7950X')
  assert.equal(cpuModelFromCpuinfo('model name\t: Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz'), 'Intel Core i7-8700')
  assert.equal(cpuModelFromCpuinfo('processor\t: 0\nModel\t\t: Raspberry Pi 4 Model B Rev 1.4'), 'Raspberry Pi 4 Model B Rev 1.4')
  assert.deepEqual(parseLoadavg('0.52 0.58 0.59 1/1024 12345'), [0.52, 0.58, 0.59])
  assert.equal(parseLoadavg(''), null)
})

test('AMD gpu_busy_percent: values per card; an empty section is no GPU', () => {
  assert.deepEqual(parseDrmBusy('card0|37\ncard1|5'), [37, 5])
  assert.deepEqual(parseDrmBusy(''), [])
  assert.deepEqual(parseDrmBusy('card0|\ncard1|n/a'), [])
})

test('Intel DRM i915/xe: multi-tile max busy, xe idle_residency, wraparound & suspend jump protection', () => {
  const s1 = parseIntelGpuLines(`rc6|card0/gt0|10000
rc6|card0/gt1|50000
freq|card0/gt0|2250
freq|card0/gt1|0
rc6|bad|notanumber
freq|card0/gt0|-10`)
  assert.ok(s1)
  assert.deepEqual(s1.rc6Ms, { 'card0/gt0': 10000, 'card0/gt1': 50000 })
  assert.equal(s1.freqMhz, 2250)

  // Over 1000ms: gt0 slept 250ms (75% busy), gt1 media tile slept 1000ms (0% busy) -> max = 75%
  const s2 = parseIntelGpuLines(`rc6|card0/gt0|10250
rc6|card0/gt1|51000
freq|card0/gt0|2250`)!
  assert.equal(intelGpuUtil(s1.rc6Ms, s2.rc6Ms, 1000), 75)

  // Small sysfs jitter (dRc6 slightly > dtMs, within 1.5x) clamps cleanly to 0%
  assert.equal(intelGpuUtil({ 'card0/gt0': 1000 }, { 'card0/gt0': 1260 }, 250), 0)

  // xe multi-tile layout
  const xe1 = parseIntelGpuLines('rc6|card0/tile0/gt0|4000\nfreq|card0/tile0/gt0|1800')!
  const xe2 = parseIntelGpuLines('rc6|card0/tile0/gt0|4300\nfreq|card0/tile0/gt0|1950')!
  assert.equal(xe2.freqMhz, 1950)
  assert.equal(intelGpuUtil(xe1.rc6Ms, xe2.rc6Ms, 1000), 70)

  // Wraparound (dRc6 < 0), non-positive dtMs, and suspend jump (dRc6 > dtMs * 1.5) return null
  assert.equal(intelGpuUtil({ 'card0/gt0': 5000 }, { 'card0/gt0': 100 }, 1000), null)
  assert.equal(intelGpuUtil({ 'card0/gt0': 5000 }, { 'card0/gt0': 5200 }, 0), null)
  assert.equal(intelGpuUtil({ 'card0/gt0': 5000 }, { 'card0/gt0': 5200 }, -50), null)
  assert.equal(intelGpuUtil({ 'card0/gt0': 5000 }, { 'card0/gt0': 6600 }, 1000), null)
  assert.equal(parseIntelGpuLines(''), null)
  assert.equal(parseIntelGpuLines('freq|card0/gt0|1200'), null)
})
