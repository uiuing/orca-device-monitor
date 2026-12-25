// The combined per-tick script that SSH and WSL hosts run, executed here for real through the
// local `sh` (dash on Debian/Ubuntu) and through BusyBox ash with only BusyBox applets on PATH,
// then parsed exactly as a remote tick is.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { metricsFromSections, parseRemoteExecMs, parseSections, remoteProcsScript, remoteSampleScript } from '../src/worker/collectors/remote-script.ts'
import { parseBusyboxTop, parsePs } from '../src/worker/parsers/tools.ts'

const linux = process.platform === 'linux'
const busybox = linux && spawnSync('busybox', ['--help']).status === 0

function sh(script: string, shell: string[] = ['sh', '-s'], env?: NodeJS.ProcessEnv): string {
  const r = spawnSync(shell[0], shell.slice(1), { input: script, encoding: 'utf8', env: env ?? process.env, timeout: 20_000 })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}

test('sections: markers split output; text before the first marker is ignored', () => {
  const s = parseSections('noise\n@@uname\nLinux x86_64\n@@stat\ncpu 1 2 3\n\n@@end\n')
  assert.deepEqual([...s.keys()], ['uname', 'stat', 'end'])
  assert.equal(s.get('uname'), 'Linux x86_64')
  assert.equal(s.get('end'), '')
})

test('first tick reads CPU twice so it already has usage; later ticks use the last counters', { skip: !linux }, async () => {
  const t0 = Date.now()
  const first = metricsFromSections(parseSections(sh(remoteSampleScript({ first: true, nvidia: true }))), null, t0)
  assert.ok(first, 'parsed')
  assert.equal(first.darwin, false)
  const m = first.metrics
  assert.ok(m.cpu != null && m.cpu >= 0 && m.cpu <= 100, `cpu ${m.cpu}`)
  assert.equal(m.cores?.length, Number(sh('nproc')), 'one reading per core')
  assert.ok(m.mem && m.mem.totalBytes > 0 && m.mem.usedBytes > 0)
  assert.ok(m.load)
  assert.ok(m.disks.length >= 1, 'at least one real disk')
  assert.ok(m.disks.every((d) => !/^(tmpfs|overlay|squashfs|proc|sysfs)$/.test(d.fs) && !d.mount.startsWith('/snap/')), JSON.stringify(m.disks))
  assert.ok(m.virtualFiltered > 0, 'virtual mounts were filtered')
  assert.equal(first.caps.os, 'linux')
  assert.equal(first.caps.shellFlavor, 'posix-gnu')
  assert.ok(first.info.osLabel.length > 0)
  if (existsSync('/sys/class/hwmon/hwmon0')) assert.ok(m.temps.length > 0, 'hwmon temperatures')

  await new Promise((r) => setTimeout(r, 1100))
  const t1 = Date.now()
  const second = metricsFromSections(parseSections(sh(remoteSampleScript({ first: false, nvidia: false }))), first.counters, t1)!
  assert.ok(second.metrics.cpu != null)
  assert.ok(second.metrics.io != null, 'disk IO rate from diskstats deltas')
  assert.ok(second.counters.at === t1)
})

test('the same script on BusyBox ash with only BusyBox applets', { skip: !busybox }, () => {
  const bin = mkdtempSync(join(tmpdir(), 'devmon-bb-'))
  try {
    const list = sh('', ['busybox', '--list']).split('\n').filter(Boolean)
    for (const a of list) symlinkSync(spawnSync('sh', ['-c', 'command -v busybox'], { encoding: 'utf8' }).stdout.trim(), join(bin, a))
    const env = { PATH: bin, HOME: process.env.HOME ?? '/' }
    const out = sh(remoteSampleScript({ first: true, nvidia: true }), ['busybox', 'sh', '-s'], env)
    const r = metricsFromSections(parseSections(out), null, Date.now())!
    assert.equal(r.caps.shellFlavor, 'busybox')
    assert.ok(r.metrics.cpu != null)
    assert.ok(r.metrics.mem && r.metrics.mem.totalBytes > 0)
    assert.ok(r.metrics.disks.length >= 1, 'BusyBox df -kP parsed')
    assert.ok(r.metrics.disks.every((d) => !d.mount.startsWith('/snap/')))
    const ps = sh(remoteProcsScript(), ['busybox', 'sh', '-s'], env)
    const [head, ...rest] = ps.split('\n')
    const rows = head.trim() === 'FMT=top' ? parseBusyboxTop(rest.join('\n')) : parsePs(rest.join('\n'))
    assert.ok(rows.length > 0, 'top processes')
  } finally {
    rmSync(bin, { recursive: true, force: true })
  }
})

test('a container with cgroup v2 limits: quota becomes the denominator', () => {
  const sec = parseSections(`@@uname
Linux aarch64
@@nproc
8
@@stat
cpu  100 0 100 800 0 0 0 0
cpu0 100 0 100 800 0 0 0 0
@@stat2
cpu  300 0 200 900 0 0 0 0
cpu0 300 0 200 900 0 0 0 0
@@meminfo
MemTotal: 33554432 kB
MemAvailable: 16777216 kB
@@cgroup
memory.max=1073741824
memory.current=536870912
memory.stat.file=134217728
cpu.max=200000 100000
@@kver
5.15.0-1050-raspi
@@end
`)
  const r = metricsFromSections(sec, null, 1000)!
  assert.equal(r.caps.arch, 'arm64')
  assert.equal(r.caps.cgroupQuota, 'v2')
  assert.equal(r.metrics.mem?.quota, 'cgroup')
  assert.equal(r.metrics.mem?.totalBytes, 1024 ** 3)
  assert.equal(r.info.cores, 2)
  // host CPU 75% over 8 cores = 6 cores busy, capped by a 2-core quota
  assert.equal(r.metrics.cpu, 100)
  assert.equal(r.metrics.gpu, null, 'no GPU without nvidia-smi or DRM busy files')
})

test('WSL2 kernels mark memory as a WSL limit', () => {
  const sec = parseSections('@@uname\nLinux x86_64\n@@stat\ncpu 1 0 1 10 0 0 0 0\n@@meminfo\nMemTotal: 8000000 kB\nMemAvailable: 4000000 kB\n@@kver\n5.15.153.1-microsoft-standard-WSL2\n@@end\n')
  const r = metricsFromSections(sec, null, 1000)!
  assert.equal(r.wsl, true)
  assert.equal(r.metrics.mem?.quota, 'wsl')
  assert.equal(r.metrics.cpu, null, 'no CPU until a second reading')
})

test('remote macOS: no /proc; vm_stat, native IOHID, CLI probes and APFS volumes', () => {
  const out = `@@uname
Darwin arm64
@@sw
15.2
@@sysctl
hw.ncpu: 12
hw.memsize: 38654705664
machdep.cpu.brand_string: Apple M4 Pro
vm.loadavg: { 3.10 2.80 2.50 }
kern.boottime: { sec = 1700000000, usec = 0 } Tue
kern.hostname: mac-mini
hw.perflevel0.logicalcpu: 8
hw.perflevel1.logicalcpu: 4
@@vmstat
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages wired down: 200000.
Pages purgeable: 1000.
File-backed pages: 300000.
Anonymous pages: 900000.
Pages occupied by compressor: 100000.
@@swap
vm.swapusage: total = 1024.00M  used = 0.00M  free = 1024.00M
@@pscpu
240
@@df
Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/disk3s1s1   971350180  10912340 600000000     2%    /
devfs                  213       213         0   100%    /dev
/dev/disk3s6     971350180   2097172 600000000     1%    /System/Volumes/VM
/dev/disk3s5     971350180 350000000 600000000    37%    /System/Volumes/Data
/dev/disk5s1     976486400 400000000 576486400    41%    /Volumes/Backup
@@batt
Now drawing from 'AC Power'
@@probe
@@netstat
Name  Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
en0   1500  <Link#11>     a4:83:e7:00:00:01  5000     0    9000000     4000     0    1000000     0
@@gpu
"Device Utilization %"=31
@@end
`
  const r = metricsFromSections(parseSections(out), null, 1_700_003_600_000)!
  assert.equal(r.darwin, true)
  assert.equal(r.caps.os, 'darwin')
  assert.equal(r.caps.thermalSource, 'none')
  assert.deepEqual(r.metrics.temps, [])
  assert.equal(r.metrics.cpu, 20)
  assert.deepEqual(r.metrics.disks.map((d) => d.mount), ['/', '/Volumes/Backup'])
  assert.equal(r.metrics.disks[0].dev, 'disk3s5', 'prefers /System/Volumes/Data over sealed / snapshot')
  assert.equal(r.metrics.gpu?.util, 31)
  assert.equal(r.metrics.gpu?.name, 'M4 Pro GPU')
  assert.equal(r.info.pCores, 8)
  assert.equal(r.info.eCores, 4)
  assert.equal(r.metrics.uptimeSec, 3600)

  // Native IOHID + AppleSMC output parses real °C for CPU, GPU, NAND disk, and battery while filtering tcal
  const iohidPayload = JSON.stringify([
    ['PMU tdie1', 46.2],
    ['PMU tcal', 35.0],
    ['GPU SMC Tg05', 51.0],
    ['NAND CH0 temp', 33.4],
    ['gas gauge battery', 29.1]
  ])
  const iohid = metricsFromSections(parseSections(out.replace('@@probe\n', `@@probe\niohid|${iohidPayload}\n`)), null, 1)!
  assert.equal(iohid.caps.thermalSource, 'macos-iohid')
  assert.deepEqual(
    iohid.metrics.temps.map((t) => [t.src, t.c]),
    [['cpu', 46.2], ['gpu', 51], ['disk', 33.4], ['battery', 29.1]]
  )
  assert.equal(iohid.metrics.gpu?.tempC, 51)

  // Installed CLI probes also work (smctemp, macmon, osx-cpu-temp)
  const probed = metricsFromSections(parseSections(out.replace('@@probe\n', '@@probe\nsmctemp|58.2|51.0\n')), null, 1)!
  assert.equal(probed.caps.thermalSource, 'macos-probe')
  assert.deepEqual(probed.metrics.temps.map((t) => [t.src, t.c]), [['cpu', 58.2], ['gpu', 51]])

  const macmon = metricsFromSections(
    parseSections(out.replace('@@probe\n', '@@probe\nmacmon|{"temp":{"cpu_temp_avg":57.4,"gpu_temp_avg":48.9}}\n')),
    null,
    1
  )!
  assert.equal(macmon.caps.thermalSource, 'macos-probe')
  assert.deepEqual(macmon.metrics.temps.map((t) => [t.src, t.c]), [['cpu', 57.4], ['gpu', 48.9]])

  const macmonBad = metricsFromSections(parseSections(out.replace('@@probe\n', '@@probe\nmacmon|not-json\n')), null, 1)!
  assert.equal(macmonBad.caps.thermalSource, 'none')

  const script = remoteSampleScript({ first: false, nvidia: false })
  const idxSmc = script.indexOf('command -v smctemp')
  const idxMacmon = script.indexOf('command -v macmon')
  const idxOsx = script.indexOf('command -v osx-cpu-temp')
  const idxBrewPy = script.indexOf('/opt/homebrew/bin/python3')
  const idxCltGuard = script.indexOf('/Library/Developer/CommandLineTools/usr/bin/python3')
  const idxIohid = script.indexOf('/usr/bin/python3')
  const idxJxa = script.indexOf('/usr/bin/osascript -l JavaScript')
  assert.ok(idxSmc > 0 && idxMacmon > idxSmc && idxOsx > idxMacmon && idxBrewPy > idxOsx && idxIohid > idxBrewPy, 'Darwin probe priority is smctemp -> macmon -> osx-cpu-temp -> Homebrew python3 -> CLT-guarded /usr/bin/python3')
  assert.ok(idxCltGuard > idxBrewPy && idxJxa > idxCltGuard, 'Darwin probe guards /usr/bin/python3 against CLT stub and includes JXA fallback')
  assert.ok(script.includes('AppleSMC'), 'Darwin probe includes rootless AppleSMC GPU temp query')
  assert.doesNotMatch(script, /\bdocker\b|\bpodman\b/, 'remote script does not probe docker/podman')

  // Two external 1 TB SSDs on distinct base devices (disk5 vs disk6) both appear even with
  // identical capacity and free space, while same-container APFS sibling mounts (disk3s*) dedupe.
  const sameCapDf = [
    'Filesystem     1024-blocks      Used Available Capacity Mounted on',
    '/dev/disk3s1s1   976562500  10912340 600000000     2%    /',
    '/dev/disk3s5     976562500 376562500 600000000    39%    /System/Volumes/Data',
    '/dev/disk3s7     976562500  12000000 600000000     2%    /Volumes/ContainerSibling',
    '/dev/disk5s1     976562500 400000000 576562500    41%    /Volumes/SSD-A',
    '/dev/disk6s1     976562500 400000000 576562500    41%    /Volumes/SSD-B'
  ].join('\n')
  const sameCapOut = out.replace(/@@df[\s\S]*?@@batt/, `@@df\n${sameCapDf}\n@@batt`)
  const sameCapRes = metricsFromSections(parseSections(sameCapOut), null, 1_700_003_600_000)!
  assert.deepEqual(
    sameCapRes.metrics.disks.map((d) => [d.mount, d.dev]),
    [
      ['/', 'disk3s5'],
      ['/Volumes/SSD-A', 'disk5s1'],
      ['/Volumes/SSD-B', 'disk6s1']
    ]
  )
})

const darwinSections = (mounts: string, df: string) =>
  parseSections(`@@uname
Darwin arm64
@@mounts
${mounts}
@@df
Filesystem     1024-blocks      Used Available Capacity Mounted on
${df}
@@end
`)
const usedPct = (d: { usedBytes: number; sizeBytes: number }) => Math.round((d.usedBytes / d.sizeBytes) * 100)

test('remote macOS: a full read-only DMG is ignored while the Data volume and a writable external SSD are kept', () => {
  const root = '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)'
  const dmgMount = '/dev/disk4s1 on /Volumes/T3 Code (Beta) 0.1.16 Installer (hfs, local, nodev, nosuid, read-only, noowners, quarantine)'
  const rootDf = '/dev/disk3s1s1   971350180  10912340 718799133     2%    /'
  const dmgDf = '/dev/disk4s1        657408    654234      3174   100%    /Volumes/T3 Code (Beta) 0.1.16 Installer'
  const r = metricsFromSections(
    darwinSections(
      [
        root,
        '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)',
        '/dev/disk5s1 on /Volumes/ExternalSSD (apfs, local, nodev, nosuid, journaled, noowners)',
        dmgMount,
        '/dev/disk6 on /Volumes/ISO Image (cd9660, local, nodev, nosuid)'
      ].join('\n'),
      [
        rootDf,
        '/dev/disk3s5     971350180 252551047 718799133    26%    /System/Volumes/Data',
        '/dev/disk5s1    1000000000 400000000 600000000    40%    /Volumes/ExternalSSD',
        dmgDf,
        '/dev/disk6         6000000   6000000         0   100%    /Volumes/ISO Image'
      ].join('\n')
    ),
    null,
    1000
  )!
  assert.deepEqual(r.metrics.disks.map((d) => [d.mount, d.dev, usedPct(d)]), [['/', 'disk3s5', 26], ['/Volumes/ExternalSSD', 'disk5s1', 40]])

  const rootOnly = metricsFromSections(darwinSections(`${root}\n${dmgMount}`, `${rootDf}\n${dmgDf}`), null, 1000)!
  assert.deepEqual(rootOnly.metrics.disks.map((d) => [d.mount, d.dev]), [['/', 'disk3s1s1']])

  const script = remoteSampleScript({ first: false, nvidia: false })
  assert.match(script, /^s mounts; \/sbin\/mount 2>\/dev\/null$/m, 'mount attributes travel in the same batch')
})

test('remote Linux: snap, loop and image mounts are ignored while writable disks are kept', () => {
  const r = metricsFromSections(
    parseSections(`@@uname
Linux x86_64
@@stat
cpu 1 0 1 10 0 0 0 0
@@mounts
/dev/sda2 / ext4 rw,relatime 0 0
/dev/sdb1 /data xfs rw,relatime 0 0
/dev/loop0 /snap/core24/1643 squashfs ro,nodev 0 0
/dev/loop1 /mnt/image ext4 ro,relatime 0 0
/dev/sr0 /media/dev/DVD udf ro,nosuid 0 0
/dev/mapper/system /opt/system erofs ro 0 0
@@df
Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/sda2        100000000  30000000  70000000      30% /
/dev/sdb1        200000000  80000000 120000000      40% /data
/dev/loop0           65536     65536         0     100% /snap/core24/1643
/dev/loop1         1000000   1000000         0     100% /mnt/image
/dev/sr0           4000000   4000000         0     100% /media/dev/DVD
/dev/mapper/system  900000    900000         0     100% /opt/system
@@end
`),
    null,
    1000
  )!
  assert.deepEqual(r.metrics.disks.map((d) => [d.mount, usedPct(d)]), [['/', 30], ['/data', 40]])
  assert.equal(r.metrics.virtualFiltered, 4)
})

test('cgroup cpu.max with zero quota never produces NaN CPU', () => {
  const sec = parseSections(`@@uname
Linux x86_64
@@nproc
4
@@stat
cpu  100 0 100 800 0 0 0 0
@@stat2
cpu  200 0 200 900 0 0 0 0
@@meminfo
MemTotal: 8000000 kB
MemAvailable: 4000000 kB
@@cgroup
cpu.max=0 100000
@@end
`)
  const r = metricsFromSections(sec, null, 1000)!
  assert.ok(r.metrics.cpu != null && Number.isFinite(r.metrics.cpu))
})

test('unreadable output is rejected rather than shown as zeros', () => {
  assert.equal(metricsFromSections(parseSections(''), null, 1), null)
  assert.equal(metricsFromSections(parseSections('@@uname\nLinux x86_64\n@@end\n'), null, 1), null)
})

test('remote Linux Intel DRM: first-frame intelgpu/intelgpu2 delta, incremental delta, jump reset & priority', () => {
  const baseHeader = `@@uname
Linux x86_64
@@nproc
8
@@stat
cpu  100 0 100 800 0 0 0 0
@@meminfo
MemTotal: 16000000 kB
MemAvailable: 8000000 kB`

  // First tick with 0.3s sleep between intelgpu and intelgpu2: gt0 slept 90ms (70% busy), gt1 slept 300ms (0% busy)
  const firstSec = parseSections(`${baseHeader}
@@intelgpu
rc6|card0/gt0|10000
rc6|card0/gt1|50000
freq|card0/gt0|2250
@@stat2
cpu  150 0 150 900 0 0 0 0
@@intelgpu2
rc6|card0/gt0|10090
rc6|card0/gt1|50300
freq|card0/gt0|2250
freq|card0/gt1|0
@@end
`)
  const r1 = metricsFromSections(firstSec, null, 10_000)!
  assert.equal(r1.caps.gpuSource, 'intel-drm')
  assert.equal(r1.metrics.gpu?.kind, 'intel')
  assert.equal(r1.metrics.gpu?.util, 70)
  assert.equal(r1.metrics.gpu?.freqMhz, 2250)
  assert.equal(r1.metrics.gpu?.tempC, null, 'honest null temp when no GPU hwmon exists')
  assert.deepEqual(r1.counters.intelGpu?.rc6Ms, { 'card0/gt0': 10090, 'card0/gt1': 50300 })

  // Second tick 1000ms later: gt0 slept 600ms -> 40% busy
  const secondSec = parseSections(`${baseHeader}
@@intelgpu
rc6|card0/gt0|10690
rc6|card0/gt1|51300
freq|card0/gt0|1800
@@end
`)
  const r2 = metricsFromSections(secondSec, r1.counters, 11_000)!
  assert.equal(r2.metrics.gpu?.util, 40)
  assert.equal(r2.metrics.gpu?.freqMhz, 1800)

  // Third tick with suspend jump (> 1.5 * dtMs) discards delta (util=null) and resets baseline
  const jumpSec = parseSections(`${baseHeader}
@@intelgpu
rc6|card0/gt0|15000
rc6|card0/gt1|60000
freq|card0/gt0|1200
@@end
`)
  const r3 = metricsFromSections(jumpSec, r2.counters, 12_000)!
  assert.equal(r3.metrics.gpu?.util, null)
  assert.equal(r3.counters.intelGpu?.rc6Ms['card0/gt0'], 15000)

  // Fourth tick after baseline reset produces valid reading again (slept 200ms over 1000ms -> 80% busy)
  const recoverSec = parseSections(`${baseHeader}
@@intelgpu
rc6|card0/gt0|15200
rc6|card0/gt1|61000
freq|card0/gt0|2100
@@end
`)
  const r4 = metricsFromSections(recoverSec, r3.counters, 13_000)!
  assert.equal(r4.metrics.gpu?.util, 80)

  // Priority: AMD drm gpu_busy_percent takes precedence over Intel DRM
  const amdOverIntel = parseSections(`${baseHeader}
@@drm
card1|64
@@intelgpu
rc6|card0/gt0|10000
@@intelgpu2
rc6|card0/gt0|10150
@@end
`)
  const rAmd = metricsFromSections(amdOverIntel, null, 20_000)!
  assert.equal(rAmd.caps.gpuSource, 'amd-drm')
  assert.equal(rAmd.metrics.gpu?.kind, 'amd')
  assert.equal(rAmd.metrics.gpu?.util, 64)
})

test('remote Linux script: valid POSIX syntax, builtin read replaces cat in loops, staticInfo and os specialization', () => {
  const full = remoteSampleScript({ first: true, nvidia: true, staticInfo: true })
  const steady = remoteSampleScript({ first: false, nvidia: false, staticInfo: false, os: 'linux' })
  const darwinOnly = remoteSampleScript({ first: false, nvidia: false, os: 'darwin' })

  // Valid POSIX sh syntax across all modes
  for (const [label, script] of [['full', full], ['steady-linux', steady], ['darwin-only', darwinOnly]] as const) {
    const check = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' })
    assert.equal(check.status, 0, `${label} syntax error: ${check.stderr}`)
  }

  // No $(cat ...) subprocess forks remain in the Linux script
  const linuxPart = full.slice(full.indexOf('rf() {'))
  assert.doesNotMatch(linuxPart, /\$\(cat\b/, 'no $(cat ...) forks inside Linux remote script')
  assert.match(linuxPart, /read -r _v/, 'uses POSIX builtin read -r helper')
  assert.ok(!steady.includes('AppleSMC'), 'linux-only steady script omits Darwin IOHID/AppleSMC payload')
  assert.ok(Buffer.byteLength(steady) < 6000 && Buffer.byteLength(steady) * 3 < Buffer.byteLength(full), `linux-only steady script stays compact (${Buffer.byteLength(steady)} B vs ${Buffer.byteLength(full)} B)`)

  // staticInfo=true includes static sections; staticInfo=false omits them
  for (const sec of ['s osrelease', 's kver', 's hostname', 's cpuinfo', 's nproc', 's dfimpl']) {
    assert.ok(full.includes(sec), `full script includes ${sec}`)
    assert.ok(!steady.includes(sec), `steady script omits ${sec}`)
  }
  assert.ok(steady.includes('stat /proc/stat') && steady.includes('s hwmon') && steady.includes('s thermal'))
})

test('remote Linux hwmon + thermal POSIX shell block: skips redundant thermal_zone when hwmon has CPU, preserves fallback & non-CPU zones', () => {
  const full = remoteSampleScript({ first: false, nvidia: false, staticInfo: false })
  const rfMatch = /rf\(\) \{[\s\S]*?\n\}/.exec(full)
  const hwBlockMatch = /s hwmon[\s\S]*?(?=\ns cgroup)/.exec(full)
  assert.ok(rfMatch && hwBlockMatch, 'extracted rf() and hwmon/thermal shell blocks')

  const runOnMockSys = (root: string): Map<string, string> => {
    const script = [
      's() { printf "\\n@@%s\\n" "$1"; }',
      rfMatch[0],
      hwBlockMatch[0]
        .replaceAll('/sys/class/hwmon', `${root}/hwmon`)
        .replaceAll('/sys/class/thermal', `${root}/thermal`),
      's end'
    ].join('\n')
    const r = spawnSync('sh', ['-s'], { input: script, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return parseSections(r.stdout)
  }

  // Case 1: hwmon has dedicated coretemp (without trailing newline!) -> thermal skips acpitz/iwlwifi, keeps gpu-thermal
  const dir1 = mkdtempSync(join(tmpdir(), 'devmon-sys-cpu-'))
  try {
    mkdirSync(join(dir1, 'hwmon/hwmon0'), { recursive: true })
    writeFileSync(join(dir1, 'hwmon/hwmon0/name'), 'coretemp') // intentionally no trailing newline
    writeFileSync(join(dir1, 'hwmon/hwmon0/temp1_label'), 'Package id 0')
    writeFileSync(join(dir1, 'hwmon/hwmon0/temp1_input'), '42000')
    mkdirSync(join(dir1, 'hwmon/hwmon1'), { recursive: true })
    mkdirSync(join(dir1, 'hwmon/hwmon1/device/block/nvme0n1'), { recursive: true })
    writeFileSync(join(dir1, 'hwmon/hwmon1/name'), 'nvme\n')
    writeFileSync(join(dir1, 'hwmon/hwmon1/temp1_label'), 'Composite\n')
    writeFileSync(join(dir1, 'hwmon/hwmon1/temp1_input'), '35000\n')

    mkdirSync(join(dir1, 'thermal/thermal_zone0'), { recursive: true })
    writeFileSync(join(dir1, 'thermal/thermal_zone0/type'), 'acpitz\n')
    writeFileSync(join(dir1, 'thermal/thermal_zone0/temp'), '25000\n')
    mkdirSync(join(dir1, 'thermal/thermal_zone1'), { recursive: true })
    writeFileSync(join(dir1, 'thermal/thermal_zone1/type'), 'iwlwifi_1\n')
    writeFileSync(join(dir1, 'thermal/thermal_zone1/temp'), '31000\n')
    mkdirSync(join(dir1, 'thermal/thermal_zone2'), { recursive: true })
    writeFileSync(join(dir1, 'thermal/thermal_zone2/type'), 'gpu-thermal\n')
    writeFileSync(join(dir1, 'thermal/thermal_zone2/temp'), '51000\n')

    const sec = runOnMockSys(dir1)
    assert.match(sec.get('hwmon') ?? '', /^hwmon0\|coretemp\|Package id 0\|42000$/m)
    assert.match(sec.get('hwmon') ?? '', /^hwmon1\|nvme\|Composite\|35000\|nvme0n1$/m)
    assert.equal(sec.get('thermal'), 'gpu-thermal|51000', 'skips acpitz/iwlwifi while preserving non-CPU gpu-thermal')
  } finally {
    rmSync(dir1, { recursive: true, force: true })
  }

  // Case 2: hwmon has only acpitz (no dedicated CPU sensor) -> full thermal_zone fallback runs
  const dir2 = mkdtempSync(join(tmpdir(), 'devmon-sys-fallback-'))
  try {
    mkdirSync(join(dir2, 'hwmon/hwmon0'), { recursive: true })
    writeFileSync(join(dir2, 'hwmon/hwmon0/name'), 'acpitz\n')
    writeFileSync(join(dir2, 'hwmon/hwmon0/temp1_input'), '25000\n')
    mkdirSync(join(dir2, 'thermal/thermal_zone0'), { recursive: true })
    writeFileSync(join(dir2, 'thermal/thermal_zone0/type'), 'cpu-thermal\n')
    writeFileSync(join(dir2, 'thermal/thermal_zone0/temp'), '48500\n')
    mkdirSync(join(dir2, 'thermal/thermal_zone1'), { recursive: true })
    writeFileSync(join(dir2, 'thermal/thermal_zone1/type'), 'acpitz\n')
    writeFileSync(join(dir2, 'thermal/thermal_zone1/temp'), '26000\n')

    const sec = runOnMockSys(dir2)
    assert.match(sec.get('thermal') ?? '', /cpu-thermal\|48500/)
    assert.match(sec.get('thermal') ?? '', /acpitz\|26000/)
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})

test('remote Linux static metadata cache: steady-state ticks preserve all host info, honor live cgroup, and invalidate on reboot', () => {
  const tick1 = parseSections(`@@uname
Linux x86_64
@@osrelease
NAME="Ubuntu"
VERSION_ID="26.04"
@@kver
6.19.0-generic
@@hostname
ubuntu-box
@@cpuinfo
model name\t: Intel(R) Core(TM) Ultra 7 255H
@@nproc
16
@@stat
cpu  100 0 100 800 0 0 0 0
@@stat2
cpu  200 0 150 900 0 0 0 0
@@meminfo
MemTotal: 65536000 kB
MemAvailable: 50000000 kB
@@uptime
5000.25 40000.00
@@dfimpl
busybox
@@execms
342
@@end
`)
  const r1 = metricsFromSections(tick1, null, 10_000)!
  assert.equal(r1.info.osLabel, 'Ubuntu 26.04')
  assert.equal(r1.info.cpuModel, 'Intel Core Ultra 7 255H')
  assert.equal(r1.info.cores, 16)
  assert.equal(r1.info.hostname, 'ubuntu-box')
  assert.equal(r1.caps.shellFlavor, 'busybox')
  assert.equal(r1.remoteExecMs, 342)
  assert.ok(r1.counters.staticInfo, 'cached staticInfo after full tick')

  // Steady-state tick omits osrelease/kver/hostname/cpuinfo/nproc/dfimpl
  const tick2 = parseSections(`@@uname
Linux x86_64
@@stat
cpu  350 0 200 1200 0 0 0 0
@@meminfo
MemTotal: 65536000 kB
MemAvailable: 48000000 kB
@@uptime
5015.30 40120.00
@@cgroup
cpu.max=400000 100000
@@execms
36
@@end
`)
  const r2 = metricsFromSections(tick2, r1.counters, 25_000)!
  assert.equal(r2.info.osLabel, 'Ubuntu 26.04')
  assert.equal(r2.info.cpuModel, 'Intel Core Ultra 7 255H')
  assert.equal(r2.info.cores, 4, 'live cgroup cpu quota still applied over cached nproc')
  assert.equal(r2.info.hostname, 'ubuntu-box')
  assert.equal(r2.caps.shellFlavor, 'busybox')
  assert.equal(r2.remoteExecMs, 36)
  assert.ok(r2.counters.staticInfo, 'staticInfo retained while uptime advances')

  // Remote reboot (uptime drops from 5015 -> 18) invalidates cached staticInfo for the next tick
  const tick3 = parseSections(`@@uname
Linux x86_64
@@stat
cpu  50 0 20 500 0 0 0 0
@@meminfo
MemTotal: 65536000 kB
MemAvailable: 60000000 kB
@@uptime
18.10 120.00
@@end
`)
  const r3 = metricsFromSections(tick3, r2.counters, 40_000)!
  assert.equal(r3.counters.staticInfo, undefined, 'reboot invalidates cached staticInfo so next tick re-queries')
})

test('parseRemoteExecMs: parses @@exect (sub-100ms leading zeros safe), @@execms, @@execup, and rejects invalid/backward values', () => {
  assert.equal(parseRemoteExecMs(parseSections('@@exect\n1798233833.994120000 1798233834.037450000\n@@end')), 43)
  assert.equal(parseRemoteExecMs(parseSections('@@exect\n1798233834.003144308 1798233834.047374913\n@@end')), 44)
  assert.equal(parseRemoteExecMs(parseSections('@@exect\n1798233834.500000000 1798233834.400000000\n@@end')), null)
  // Backward clock steps (cross-second or sub-millisecond) must return null and never -0
  assert.equal(parseRemoteExecMs(parseSections('@@exect\n100.000000000 99.999900000\n@@end')), null)
  assert.equal(parseRemoteExecMs(parseSections('@@exect\n100.500100000 100.500000000\n@@end')), null)
  assert.equal(Object.is(parseRemoteExecMs(parseSections('@@exect\n100.500000000 100.500000000\n@@end')), 0), true)
  assert.equal(parseRemoteExecMs(parseSections('@@execms\n42\n@@end')), 42)
  assert.equal(parseRemoteExecMs(parseSections('@@execms\n0\n@@end')), 0)
  assert.equal(parseRemoteExecMs(parseSections('@@execup\n1234.50 1234.54\n@@end')), 40)
  assert.equal(parseRemoteExecMs(parseSections('@@execms\n-5\n@@execup\n10.00 10.03\n@@end')), 30)
  assert.equal(parseRemoteExecMs(parseSections('@@execms\n9999999\n@@end')), null)
  assert.equal(parseRemoteExecMs(parseSections('@@execup\n20.00 19.50\n@@end')), null)
  assert.equal(parseRemoteExecMs(parseSections('@@uname\nDarwin arm64\n@@end')), null)
})
