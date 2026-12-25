// Stage 1 overhaul tests: persistent SSH session pool, Windows SSH PowerShell fallback,
// Linux/macOS/Windows local & remote collector optimizations, container cgroup accuracy,
// multi-GPU & multi-disk attribution, zero-idle scheduling, priority queue, Orca SSH
// mappings, AlertGate notifications, and APFS purgeable space handling.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { effectiveDiskPct, sevOf } from '../src/shared/health.ts'
import { emptyHistColumns, pointsToColumns } from '../src/shared/history.ts'
import { defaultPrefs, setPath } from '../src/shared/prefs.ts'
import { SshSessionPool } from '../src/worker/ssh-pool.ts'
import { liveChildren, type ExecResult } from '../src/worker/exec.ts'
import { cleanupStaleControlDirs, isWindowsShellError, RemoteCollector, type Transport } from '../src/worker/remote.ts'
import {
  metricsFromSections,
  metricsFromWinJson,
  parseSections,
  persistentLinuxTickCommand,
  persistentSessionInitScript,
  remoteSampleScript,
  remoteWinSampleScript
} from '../src/worker/collectors/remote-script.ts'
import { LinuxLocal } from '../src/worker/collectors/local-linux.ts'
import { readMacDisks } from '../src/worker/collectors/local-darwin.ts'
import { parseMacHelperTemps } from '../src/worker/collectors/macos-helper.ts'
import { parseWinFixedDrives, statfsWithTimeout } from '../src/worker/collectors/local-win32.ts'
import { attachDiskTemps, cgroupCpuPct, hwmonTemps, parseHwmonLines, parseMounts, realMounts } from '../src/worker/parsers/linux.ts'
import { macCpuDelta, parseMacCpuTicks, parseMacMemPressure, parsePmsetBatt } from '../src/worker/parsers/darwin.ts'
import { parseNvidiaSmi } from '../src/worker/parsers/tools.ts'
import { isGitHostingDomain, parseOrcaEnvironments } from '../src/worker/orca-cli.ts'
import { Engine, type Deps } from '../src/worker/engine.ts'
import type { LocalCollector, LocalSample, SampleOptions } from '../src/worker/collectors/local.ts'
import { defaultCaps } from '../src/worker/caps.ts'
import { metrics } from './helpers.ts'

class FakeClock {
  private t: number
  private id = 0
  timers = new Map<number, { at: number; fn: () => void }>()
  constructor(start = 1_000_000) {
    this.t = start
  }
  now(): number {
    return this.t
  }
  setTimer(fn: () => void, ms: number): number {
    const id = ++this.id
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn })
    return id
  }
  clearTimer(id: unknown): void {
    this.timers.delete(Number(id))
  }
  async flush(): Promise<void> {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }
  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    for (;;) {
      let nextId: number | null = null
      let nextAt = end + 1
      for (const [id, t] of this.timers) {
        if (t.at <= end && t.at < nextAt) {
          nextAt = t.at
          nextId = id
        }
      }
      if (nextId == null) break
      const item = this.timers.get(nextId)!
      this.timers.delete(nextId)
      this.t = Math.max(this.t, item.at)
      item.fn()
      await this.flush()
    }
    this.t = end
    await this.flush()
  }
}

test('SshSessionPool: persistent framing, shell state reuse, LRU eviction, timeout recovery, buffer cap, and clean shutdown', async () => {
  const pool = new SshSessionPool({
    maxSessions: 2,
    idleMs: 1500,
    maxBufferBytes: 8192,
    spawnArgs: () => ({ cmd: '/bin/sh', args: ['-s'] })
  })
  try {
    const s1 = pool.get('host-a')
    // Define a shell variable once and verify it persists on the next call
    const r1 = await s1.exec('_x=42; echo "val=$_x"', 3000)
    assert.equal(r1.code, 0)
    assert.equal(r1.stdout.trim(), 'val=42')
    assert.equal(s1.succeededOnce, true)

    const r2 = await s1.exec('echo "still=$_x"', 3000)
    assert.equal(r2.code, 0)
    assert.equal(r2.stdout.trim(), 'still=42')

    // Non-zero exit code is captured cleanly without tearing down the session
    const r3 = await s1.exec('(exit 7)', 3000)
    assert.equal(r3.code, 7)
    const r4 = await s1.exec('echo alive', 3000)
    assert.equal(r4.code, 0)
    assert.equal(r4.stdout.trim(), 'alive')

    // LRU eviction when maxSessions=2 is exceeded
    const s2 = pool.get('host-b')
    assert.equal((await s2.exec('echo b', 3000)).stdout.trim(), 'b')
    assert.equal(pool.size, 2)
    const s3 = pool.get('host-c')
    assert.equal((await s3.exec('echo c', 3000)).stdout.trim(), 'c')
    assert.equal(pool.size, 2, 'evicted oldest idle session to stay within LRU cap')

    // Timeout kills the stuck session and the next call reconnects cleanly
    const sTimeout = pool.get('host-b')
    const rt = await sTimeout.exec('exec sleep 5', 120)
    assert.equal(rt.timedOut, true)
    const rRecover = await pool.get('host-b').exec('echo recovered', 3000)
    assert.equal(rRecover.code, 0)
    assert.equal(rRecover.stdout.trim(), 'recovered')

    // Buffer cap (min 64 KiB) aborts runaway output cleanly (~102 KiB > 64 KiB)
    const rBuf = await pool.get('host-b').exec('yes 0123456789abcdef | head -n 6000', 3000)
    assert.equal(rBuf.code, null)
    assert.match(rBuf.stderr, /buffer limit exceeded/)
  } finally {
    pool.closeAll()
  }
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(liveChildren(), 0, 'no leaked persistent shell processes')
})

test('cleanupStaleControlDirs: removes dead-PID dm-<pid>-* directories while keeping live-PID directories', () => {
  const base = mkdtempSync(join(tmpdir(), 'devmon-stale-'))
  try {
    const deadDir = join(base, 'dm-9999999-dead01')
    const liveDir = join(base, `dm-${process.pid}-live01`)
    const otherDir = join(base, 'unrelated-dir')
    mkdirSync(deadDir)
    mkdirSync(liveDir)
    mkdirSync(otherDir)
    const removed = cleanupStaleControlDirs(base)
    assert.equal(removed, 1)
    assert.equal(existsSync(deadDir), false, 'stale dead-PID control dir removed')
    assert.equal(existsSync(liveDir), true, 'current worker control dir preserved')
    assert.equal(existsSync(otherDir), true, 'unrelated dir untouched')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('Windows SSH detection & PowerShell remote collector fallback', async () => {
  assert.equal(isWindowsShellError("'sh' is not recognized as an internal or external command"), true)
  assert.equal(isWindowsShellError("The term 'sh' is not recognized as the name of a cmdlet"), true)
  assert.equal(isWindowsShellError('Permission denied (publickey)'), false)

  const winPayload = JSON.stringify({
    osVer: '10.0.22631',
    arch: 'AMD64',
    host: 'WIN-WORKSTATION',
    cpuModel: 'Intel Core Ultra 7 265K',
    cores: 20,
    cpu: 34.5,
    memTotal: 64 * 1024 ** 3,
    memFree: 40 * 1024 ** 3,
    disks: [{ m: 'C:', fs: 'NTFS', s: 1000 * 1024 ** 3, f: 600 * 1024 ** 3 }],
    batt: [{ EstimatedChargeRemaining: 85, BatteryStatus: 2, EstimatedRunTime: 71582788 }],
    nics: [{ i: 'Ethernet', r: 1_000_000, t: 500_000 }],
    nv: 'NVIDIA GeForce RTX 4090, 42, 6144, 24564, 58, 120, 450',
    up: 86400,
    execMs: 112
  })

  let shCalls = 0
  let psCalls = 0
  const tr: Transport = {
    measureRtt: true,
    async exec(): Promise<ExecResult> {
      shCalls++
      return { code: 1, stdout: '', stderr: "'sh' is not recognized as an internal or external command", timedOut: false, ms: 12, missing: false }
    },
    async execPowerShell(): Promise<ExecResult> {
      psCalls++
      return { code: 0, stdout: winPayload, stderr: '', timedOut: false, ms: 125, missing: false }
    },
    async close() {}
  }

  const rc = new RemoteCollector(tr)
  const first = await rc.sample(10_000, { wantNetwork: true })
  assert.equal(first.ok, true)
  assert.equal(shCalls, 1)
  assert.equal(psCalls, 1)
  if (first.ok) {
    assert.equal(first.result.info.osLabel, 'Windows 11')
    assert.equal(first.result.info.hostname, 'WIN-WORKSTATION')
    assert.equal(first.result.metrics.cpu, 34.5)
    assert.equal(first.result.metrics.disks.length, 1)
    assert.equal(first.result.metrics.gpu?.name, 'RTX 4090')
    assert.equal(first.result.remoteExecMs, 112)
  }
  // Second tick goes straight to PowerShell without retrying sh -s
  const second = await rc.sample(20_000, { wantNetwork: true })
  assert.equal(second.ok, true)
  assert.equal(shCalls, 1, 'remembers Windows target and skips sh -s')
  assert.equal(psCalls, 2)
  assert.ok(remoteWinSampleScript().includes('DriveType=3'), 'remote Windows script only queries local fixed drives')
  assert.equal(metricsFromWinJson('not json', null, 1000), null)
})

test('persistent Linux init & tick scripts: valid POSIX syntax, df -kPl, remote battery, true d.usedBytes, and cgroup CPU usage_usec', () => {
  const init = persistentSessionInitScript()
  const tick = persistentLinuxTickCommand({ first: false, nvidia: false, staticInfo: false, wantDisk: false, wantNetwork: false, wantTemps: true, wantAllSensors: false })
  const check = spawnSync('sh', ['-n'], { input: `${init}\n${tick}\n`, encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
  assert.ok(tick.length < 40, `single-line persistent tick is tiny (${tick.length} B)`)
  assert.ok(remoteSampleScript({ first: false, nvidia: false, os: 'linux' }).includes('df -kPl'), 'remote Linux uses df -kPl')

  // Container cgroup v2 CPU accounting via cpu.stat usage_usec (ignores busy host /proc/stat)
  const t0 = metricsFromSections(
    parseSections(`@@uname
Linux x86_64
@@nproc
16
@@stat
cpu  1000 0 500 1000 0 0 0 0
@@meminfo
MemTotal: 67108864 kB
MemAvailable: 33554432 kB
@@mounts
/dev/nvme0n1p7 / ext4 rw,relatime 0 0
/dev/nvme1n1p1 /data ext4 rw,relatime 0 0
@@df
Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/nvme0n1p7   664410040 254780020 375000000      41% /
/dev/nvme1n1p1   500000000 100000000 375000000      22% /data
@@hwmon
hwmon3|nvme|Composite|36000|nvme0
hwmon4|nvme|Composite|51000|nvme1
hwmon5|coretemp|Package id 0|48000
@@power
AC|type|Mains
AC|online|1
BAT0|type|Battery
BAT0|capacity|99
BAT0|status|Not charging
@@cgroup
memory.max=2147483648
memory.current=1073741824
memory.stat.file=268435456
cpu.max=200000 100000
cpu.stat.usage_usec=1000000
@@end
`),
    null,
    10_000
  )!
  // Disk uses true df Used (254780020 KiB), NOT size - avail (289410040 KiB, which inflates by 5% root reserve)
  assert.equal(t0.metrics.disks[0].usedBytes, 254780020 * 1024)
  // Per-disk NVMe temperature attribution matches each drive independently
  assert.equal(t0.metrics.disks[0].tempC, 36)
  assert.equal(t0.metrics.disks[1].tempC, 51)
  // Remote Linux battery is parsed cleanly (`Not charging` < 100% -> `plugged`)
  assert.deepEqual(t0.metrics.battery, { pct: 99, state: 'plugged', minutesLeft: null, watts: null, lowPower: false })

  // Next tick: host CPU is 90% busy, but container only used 200,000 usec over 1s on a 2-core quota -> 10% CPU!
  const t1 = metricsFromSections(
    parseSections(`@@uname
Linux
@@stat
cpu  1900 0 1400 1100 0 0 0 0
@@meminfo
MemTotal: 67108864 kB
MemAvailable: 33554432 kB
@@cgroup
memory.max=2147483648
memory.current=1073741824
memory.stat.file=268435456
cpu.max=200000 100000
cpu.stat.usage_usec=1200000
@@end
`),
    t0.counters,
    11_000
  )!
  assert.equal(t1.metrics.cpu, 10, 'container CPU uses true cgroup usage_usec delta instead of inflated host /proc/stat')
  // Disks carried forward on non-disk ticks
  assert.equal(t1.metrics.disks.length, 2)
  assert.equal(cgroupCpuPct(1_000_000, 1_200_000, 1, 2), 10)
})

test('LinuxLocal: live container cgroup memory updates every tick, container CPU quota, and network FS filtering', async () => {
  // Network filesystems filtered by VIRTUAL_FS
  const mounts = realMounts(
    parseMounts(`/dev/sda1 / ext4 rw 0 0
//fileserver/share /mnt/smb cifs rw 0 0
//fileserver/share2 /mnt/smb3 smb3 rw 0 0
192.168.1.5:/export /mnt/nfs nfs4 rw 0 0
user@host:/home /mnt/ssh sshfs rw 0 0
ceph-mon:/ /mnt/ceph ceph rw 0 0`)
  )
  assert.deepEqual(mounts.real.map((m) => m.mount), ['/'])
  assert.equal(mounts.filtered, 5)

  const root = mkdtempSync(join(tmpdir(), 'devmon-cg-live-'))
  try {
    mkdirSync(join(root, 'proc/sys/kernel'), { recursive: true })
    mkdirSync(join(root, 'proc/net'), { recursive: true })
    mkdirSync(join(root, 'etc'), { recursive: true })
    mkdirSync(join(root, 'sys/fs/cgroup'), { recursive: true })
    mkdirSync(join(root, 'sys/class/hwmon/hwmon0'), { recursive: true })
    mkdirSync(join(root, 'sys/class/hwmon/hwmon1'), { recursive: true })
    writeFileSync(join(root, 'proc/stat'), 'cpu  100 0 50 800 0 0 0 0\ncpu0 100 0 50 800 0 0 0 0\n')
    writeFileSync(join(root, 'proc/meminfo'), 'MemTotal: 33554432 kB\nMemAvailable: 16777216 kB\n')
    writeFileSync(join(root, 'proc/loadavg'), '0.50 0.50 0.50 1/100 1\n')
    writeFileSync(join(root, 'proc/uptime'), '1200.0 2400.0\n')
    writeFileSync(join(root, 'proc/net/dev'), '')
    writeFileSync(join(root, 'proc/diskstats'), '')
    writeFileSync(join(root, 'proc/mounts'), '')
    writeFileSync(join(root, 'proc/cpuinfo'), 'model name\t: Test CPU\n')
    writeFileSync(join(root, 'proc/sys/kernel/osrelease'), '6.8.0-generic\n')
    writeFileSync(join(root, 'proc/sys/kernel/hostname'), 'container1\n')
    writeFileSync(join(root, 'etc/os-release'), 'NAME="Ubuntu"\nVERSION_ID="24.04"\n')
    writeFileSync(join(root, 'sys/fs/cgroup/memory.max'), String(2 * 1024 ** 3))
    writeFileSync(join(root, 'sys/fs/cgroup/memory.current'), String(512 * 1024 ** 2))
    writeFileSync(join(root, 'sys/fs/cgroup/memory.stat'), 'anon 268435456\nfile 134217728\n')
    writeFileSync(join(root, 'sys/fs/cgroup/cpu.max'), '200000 100000')
    writeFileSync(join(root, 'sys/fs/cgroup/cpu.stat'), 'usage_usec 1000000\n')
    writeFileSync(join(root, 'sys/class/hwmon/hwmon0/name'), 'coretemp\n')
    writeFileSync(join(root, 'sys/class/hwmon/hwmon0/temp1_label'), 'Package id 0\n')
    writeFileSync(join(root, 'sys/class/hwmon/hwmon0/temp1_input'), '45000\n')
    writeFileSync(join(root, 'sys/class/hwmon/hwmon1/name'), 'acpitz\n')
    writeFileSync(join(root, 'sys/class/hwmon/hwmon1/temp1_input'), '99000\n')

    const local = new LinuxLocal(root)
    const s1 = await local.sample({ now: 10_000, dgpuAllowed: true, dgpuOnce: false, diskMaxAgeSec: 60, panelOpen: true, wantNetwork: false })
    assert.equal(s1.metrics.mem?.quota, 'cgroup')
    assert.equal(s1.metrics.mem?.usedBytes, 512 * 1024 ** 2 - 134217728)
    // acpitz is skipped when coretemp exists and wantAllSensors is false
    assert.equal(s1.metrics.temps.some((t) => /acpitz/i.test(t.label)), false)

    // Mutate cgroup memory.current & cpu.stat between ticks; LinuxLocal must reflect live values!
    writeFileSync(join(root, 'sys/fs/cgroup/memory.current'), String(1024 ** 3))
    writeFileSync(join(root, 'sys/fs/cgroup/cpu.stat'), 'usage_usec 1500000\n')
    const s2 = await local.sample({ now: 11_000, dgpuAllowed: true, dgpuOnce: false, diskMaxAgeSec: 60, panelOpen: true, wantNetwork: false, wantAllSensors: true })
    assert.equal(s2.metrics.mem?.usedBytes, 1024 ** 3 - 134217728, 'live container memory updates instead of freezing at startup')
    assert.equal(s2.metrics.cpu, 25, '500ms used over 1s on 2-core quota = 25%')
    assert.equal(s2.metrics.temps.some((t) => /acpitz/i.test(t.label)), true, 'wantAllSensors includes acpitz for Sensors diagnostics')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('macOS & multi-GPU/multi-disk/Windows parsers: host_processor_info, plugged 80%, pressure, APFS purgeable, multi-GPU NVIDIA', async () => {
  // Remote macOS kernel CPU tick delta
  const c1 = parseMacCpuTicks('1000 500 8500 0\n2000 1000 7000 0\n')!
  const c2 = parseMacCpuTicks('1200 600 9200 0\n2500 1500 7000 0\n')!
  const delta = macCpuDelta(c1, c2)!
  assert.equal(delta.cores.length, 2)
  assert.equal(Math.round(delta.cores[0]), 30)
  assert.equal(Math.round(delta.cores[1]), 100)
  assert.equal(Math.round(delta.pct), 65)

  // macOS memory pressure
  assert.equal(parseMacMemPressure('1'), 'normal')
  assert.equal(parseMacMemPressure('2'), 'warn')
  assert.equal(parseMacMemPressure('4'), 'critical')
  assert.equal(parseMacMemPressure(''), null)

  // macOS 80% charge limit -> plugged (not full); 100% -> full
  const cap80 = parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; AC attached; not charging present: true")
  assert.equal(cap80.battery?.state, 'plugged')
  const cap100 = parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true")
  assert.equal(cap100.battery?.state, 'full')

  // macOS APFS purgeable space avoids false critical disk alert
  const bsize = 4096
  const gib = (g: number) => Math.round((g * 1024 ** 3) / bsize)
  const macDisks = await readMacDisks(
    async () => ({ blocks: gib(1000), bsize, bavail: gib(80) }),
    async () => [],
    async () => Promise.reject(new Error('EINVAL')),
    async () => '',
    async () => 250 * 1024 ** 3 // 250 GiB important available -> 170 GiB purgeable!
  )
  assert.equal(macDisks.list.length, 1)
  const d0 = macDisks.list[0]
  assert.equal(Math.round((d0.purgeableBytes ?? 0) / 1024 ** 3), 170)
  const alertsOn = setPath(defaultPrefs(), 'alerts.enabled', true)
  // Physical used = 92% (would alert crit), but effective used after deducting 170 GiB purgeable = 75% (ok!)
  assert.equal(sevOf(alertsOn, 'disk', effectiveDiskPct(d0)), 'ok')

  // Multi-GPU NVIDIA aggregation
  const multi = parseNvidiaSmi(
    'NVIDIA GeForce RTX 4090, 40, 8192, 24564, 58, 180.5, 450\nNVIDIA GeForce RTX 4090, 85, 16384, 24564, 72, 310.5, 450\n'
  )!
  assert.equal(multi.name, '2× RTX 4090')
  assert.equal(multi.util, 85)
  assert.equal(multi.vramUsedMiB, 24576)
  assert.equal(multi.vramTotalMiB, 49128)
  assert.equal(multi.tempC, 72)
  assert.equal(multi.powerW, 491)
  assert.equal(multi.gpus?.length, 2)

  // Multi-disk attachDiskTemps avoids prefix collision (nvme1 must not match nvme10)
  const temps = hwmonTemps(parseHwmonLines('hwmon0|nvme|Composite|40000|nvme1\nhwmon1|nvme|Composite|55000|nvme10'))
  const attached = attachDiskTemps(
    [
      { mount: '/', fs: 'ext4', dev: 'nvme1n1p1', sizeBytes: 100, usedBytes: 50, availBytes: 50 },
      { mount: '/big', fs: 'ext4', dev: 'nvme10n1p1', sizeBytes: 100, usedBytes: 50, availBytes: 50 }
    ],
    temps
  )
  assert.equal(attached[0].tempC, 40)
  assert.equal(attached[1].tempC, 55)

  // Windows fixed drives & statfsWithTimeout guard
  assert.deepEqual(parseWinFixedDrives('["C:\\\\","d:","invalid"]'), ['C:\\', 'D:\\'])
  assert.deepEqual(parseWinFixedDrives('"C:\\\\"'), ['C:\\'])
  const hung = await statfsWithTimeout('Z:\\', () => new Promise(() => undefined), 40)
  assert.equal(hung, null, 'hung SMB drive times out cleanly')

  // Chinese & international git hosting domains filtered
  for (const domain of ['codeup.aliyun.com', 'e.coding.net', 'coding.net', 'gitcode.com', 'atomgit.com', 'cnb.cool', 'git.sr.ht']) {
    assert.equal(isGitHostingDomain(domain), true, `${domain} filtered as git host`)
  }
  assert.equal(isGitHostingDomain('tengen-pc-sy-u7-64g-ubuntu'), false)

  // HistColumns omits unused temp & rtt columns
  const empty = emptyHistColumns()
  assert.deepEqual(Object.keys(empty).sort(), ['cpu', 'gpu', 'mem', 'net', 't'])
  const cols = pointsToColumns([{ t: 1, cpu: 10, mem: 20, gpu: null, net: null }])
  assert.deepEqual(Object.keys(cols).sort(), ['cpu', 'gpu', 'mem', 'net', 't'])

  // parseOrcaEnvironments extracts orcadDeployment.sshTargetId
  const envs = parseOrcaEnvironments(
    JSON.stringify({
      result: {
        environments: [
          { id: 'env-1', name: 'ubuntu-box', orcadDeployment: { sshTargetId: 'ssh-opaque-1' } }
        ]
      }
    })
  )
  assert.equal(envs[0]?.sshTargetId, 'ssh-opaque-1')
})

test('Engine: zero-idle when no UI, no resetDeltas on panel open, priority queue, Orca SSH auto-bind, AlertGate, and slim settingsSet', async () => {
  const clock = new FakeClock(1_000_000)
  const store = new Map<string, unknown>()
  const settingsCalls: [string, unknown][] = []
  const notifications: [string, string][] = []
  let localSamples = 0
  let localResetCalls = 0
  let localCpuVal = 20
  let discoverCalls = 0
  let focusCalls = 0
  const remoteStarts: string[] = []
  const remoteTransports = new Map<string, { fail: boolean; resolve?: () => void }>()

  const fakeLocal: LocalCollector = {
    os: 'darwin',
    async sample(o: SampleOptions): Promise<LocalSample> {
      localSamples++
      return {
        metrics: metrics({ at: o.now ?? clock.now(), cpu: localCpuVal }),
        info: { osLabel: 'macOS 15', cpuModel: 'Apple M3 Max', cores: 16, hostname: 'mac' },
        caps: defaultCaps('local'),
        power: { source: 'ac', pct: 80 },
        nics: []
      }
    },
    async readPowerOnly() {
      return { source: 'ac', pct: 80 }
    },
    async procs() {
      return []
    },
    resetDeltas() {
      localResetCalls++
    },
    async rediscover() {},
    async close() {}
  }

  const deps: Deps = {
    version: '0.1.4-test',
    now: () => clock.now(),
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (t) => clock.clearTimer(t),
    log: () => {},
    storageGet: async (k) => store.get(k),
    storageSet: async (k, v) => {
      store.set(k, v)
    },
    settingsGet: async () => undefined,
    settingsSet: async (k, v) => {
      settingsCalls.push([k, v])
    },
    listWorkspaces: async () => [
      { id: 'w1', name: 'proj', branch: 'main', hostId: 'ssh:ssh-opaque-42', status: { state: 'active', terminalCount: 1 } }
    ],
    listAgents: async () => [],
    focusedWorkspace: async () => null,
    notify: async (t, b) => {
      notifications.push([t, b])
    },
    statusBarUpdate: async () => true,
    post: () => {},
    local: async () => fakeLocal,
    wslDistros: async () => [],
    orcaDiscovery: async () => {
      discoverCalls++
      return {
        localName: 'MacPro',
        environments: [{ id: 'env-ubuntu', name: 'ubuntu-lab', sshTargetId: 'ssh-opaque-99' }],
        sshHosts: [
          { id: 'ssh-opaque-42', name: 'dev-server-42' },
          { id: 'ssh-opaque-99', name: 'ubuntu-lab-ssh' }
        ]
      }
    },
    readOrcaFocus: async () => {
      focusCalls++
      return null
    },
    remote: (t) => {
      const dest = t.kind === 'ssh' ? t.dest : t.distro
      remoteTransports.set(dest, { fail: false })
      return new RemoteCollector({
        measureRtt: true,
        transportKind: 'ssh-persistent',
        async exec(): Promise<ExecResult> {
          remoteStarts.push(dest)
          return {
            code: 0,
            stdout: '@@uname\nLinux x86_64\n@@stat\ncpu 100 0 50 850 0 0 0 0\n@@meminfo\nMemTotal: 8000000 kB\nMemAvailable: 4000000 kB\n@@end\n',
            stderr: '',
            timedOut: false,
            ms: 4,
            missing: false
          }
        },
        async close() {}
      })
    },
    basic: async () => ({ ok: false, message: 'unused' })
  }

  const engine = new Engine(deps)
  await engine.start()

  // 1. Orca SSH host ID mapping & paired sshTargetId auto-binding
  const wsHost = engine.hosts.get('ssh:ssh-opaque-42')
  assert.equal(wsHost?.view.name, 'dev-server-42', 'resolves opaque ssh:<id> display name from orcaDisco.sshHosts')
  assert.equal(wsHost?.view.sshHost, 'dev-server-42', 'resolves opaque ssh:<id> destination from orcaDisco.sshHosts')
  const pairedHost = engine.hosts.get('runtime:env-ubuntu')
  assert.equal(pairedHost?.view.sshHost, 'ubuntu-lab-ssh', 'auto-binds paired server via orcadDeployment.sshTargetId')
  assert.equal(pairedHost?.transport, 'remote', 'paired server automatically upgrades from basic to SSH')

  // 2. Slim persistPrefs: changing display.chartWindow writes 0 settingsSet calls
  settingsCalls.length = 0
  await engine.setPref('display.chartWindow', '6h')
  assert.equal(settingsCalls.length, 0, 'unrelated pref change does not double-write settings:own')

  // 3. Opening panel after recent background sample does NOT call local.resetDeltas()
  await clock.advance(1000)
  const resetsBeforeOpen = localResetCalls
  engine.panelEnter('p1')
  assert.equal(localResetCalls, resetsBeforeOpen, 'opening panel after recent sample skips wasteful resetDeltas()')

  // 4. AlertGate: quiet by default; when alerts.enabled=true, 2 consecutive critical samples trigger 1 notification
  localCpuVal = 96
  await clock.advance(35_000)
  assert.equal(notifications.length, 0, 'alerts.enabled=false sends zero desktop notifications')
  await engine.setPref('alerts.enabled', true)
  await clock.advance(16_000) // 1st critical sample (streak=1)
  assert.equal(notifications.length, 0, 'single critical sample waits for consecutive confirmation')
  await clock.advance(16_000) // 2nd critical sample (streak=2 -> notify!)
  assert.equal(notifications.length, 1, 'two consecutive critical samples fire AlertGate notification')
  await clock.advance(60_000) // within 10-min cooldown -> stays silent
  assert.equal(notifications.length, 1, 'AlertGate cooldown suppresses duplicate notifications')

  // 5. True zero-idle when panel closed AND status bar disabled
  engine.panelBye('p1')
  await engine.setPref('statusBar.enabled', false)
  assert.equal(engine.isUiActive(), false)
  const samplesAtIdle = localSamples
  const discoverAtIdle = discoverCalls
  const focusAtIdle = focusCalls
  const remoteAtIdle = remoteStarts.length
  await clock.advance(10 * 60_000) // 10 full minutes with no UI!
  assert.equal(localSamples, samplesAtIdle, 'zero local samples when UI inactive')
  assert.equal(discoverCalls, discoverAtIdle, 'zero discover calls when UI inactive')
  assert.equal(focusCalls, focusAtIdle, 'zero focus polls when UI inactive')
  assert.equal(remoteStarts.length, remoteAtIdle, 'zero remote SSH samples when UI inactive')

  // Re-opening panel after >5 min idle resets stale local deltas and immediately resumes sampling
  const resetsBeforeWake = localResetCalls
  engine.panelHeartbeat('p2')
  assert.equal(localResetCalls, resetsBeforeWake + 1, 'resets stale local deltas after >5 min idle pause')
  await clock.advance(500)
  assert.ok(localSamples > samplesAtIdle, 'resumes sampling immediately on panel open')

  await engine.stop()
})

test('Engine: priority queue dequeues tracked/stage before online and offline retries; refreshOrca runs concurrently', async () => {
  const clock = new FakeClock(2_000_000)
  const store = new Map<string, unknown>()
  let maxAgentInflight = 0
  let curAgentInflight = 0
  const execOrder: string[] = []
  const gates = new Map<string, () => void>()

  const fakeLocal: LocalCollector = {
    os: 'darwin',
    async sample(o: SampleOptions): Promise<LocalSample> {
      return {
        metrics: metrics({ at: o.now ?? clock.now(), cpu: 10 }),
        info: { osLabel: 'macOS 15', cpuModel: 'Apple M3 Max', cores: 16, hostname: 'mac' },
        caps: defaultCaps('local'),
        power: { source: 'ac', pct: 90 },
        nics: []
      }
    },
    async procs() { return [] },
    resetDeltas() {},
    async rediscover() {},
    async close() {}
  }

  const workspaces = Array.from({ length: 10 }, (_, i) => ({
    id: `w${i}`,
    name: `ws-${i}`,
    branch: 'main',
    hostId: `ssh:h${i}`,
    status: { state: 'active', terminalCount: 1 }
  }))

  const deps: Deps = {
    version: '0.1.4-test',
    now: () => clock.now(),
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (t) => clock.clearTimer(t),
    log: () => {},
    storageGet: async (k) => store.get(k),
    storageSet: async (k, v) => { store.set(k, v) },
    settingsGet: async () => undefined,
    settingsSet: async () => {},
    listWorkspaces: async () => workspaces,
    listAgents: async () => {
      curAgentInflight++
      maxAgentInflight = Math.max(maxAgentInflight, curAgentInflight)
      await new Promise((r) => setTimeout(r, 5))
      curAgentInflight--
      return []
    },
    focusedWorkspace: async () => 'w9', // focus on the LAST host h9!
    notify: async () => {},
    statusBarUpdate: async () => true,
    post: () => {},
    local: async () => fakeLocal,
    wslDistros: async () => [],
    remote: (t) => {
      const dest = t.kind === 'ssh' ? t.dest : t.distro
      return new RemoteCollector({
        measureRtt: true,
        async exec(): Promise<ExecResult> {
          execOrder.push(dest)
          await new Promise<void>((resolve) => {
            gates.set(dest, resolve)
          })
          return {
            code: 0,
            stdout: '@@uname\nLinux x86_64\n@@stat\ncpu 10 0 5 85 0 0 0 0\n@@meminfo\nMemTotal: 8000000 kB\nMemAvailable: 4000000 kB\n@@end\n',
            stderr: '',
            timedOut: false,
            ms: 2,
            missing: false
          }
        },
        async close() {}
      })
    },
    basic: async () => ({ ok: false, message: 'unused' })
  }

  const engine = new Engine(deps)
  await engine.start()
  assert.ok(maxAgentInflight > 1 && maxAgentInflight <= 6, `refreshOrca ran concurrently (max inflight=${maxAgentInflight})`)

  // Open panel, settle all initial probes, then trigger all 10 hosts simultaneously
  engine.panelEnter('p1')
  await clock.advance(2000)
  for (let round = 0; round < 5 && gates.size > 0; round++) {
    const fns = [...gates.values()]
    gates.clear()
    for (const fn of fns) fn()
    await clock.advance(600)
  }

  // Mark h0..h3 offline so they are low priority, keep h9 tracked/focused!
  for (let i = 0; i < 4; i++) {
    const hs = engine.hosts.get(`ssh:h${i}`)!
    hs.view.status = 'offline'
    hs.failures = 3
  }
  execOrder.length = 0
  // Force all 10 remote hosts due at the exact same timestamp so queue ordering is purely priority-driven
  engine.sampleNow(workspaces.map((w) => w.hostId!))
  await clock.advance(800)
  // First launched remote MUST be h9 (tracked/stage priority 0), followed by online hosts (h4..h8), NOT offline h0..h3!
  assert.equal(execOrder[0], 'h9', `tracked host dequeued first (order=${execOrder.join(',')})`)
  assert.ok(!execOrder.slice(0, 4).includes('h0'), `offline host did not block online/tracked hosts (order=${execOrder.join(',')})`)

  for (const fn of gates.values()) fn()
  await engine.stop()
})

test('GPU thermal dormancy: honest power-gated state without fake temps & remote hybrid pause preservation', () => {
  // 1. MacThermalHelper payload: power-gated idle vs active GPU vs legacy array
  const dormant = parseMacHelperTemps(JSON.stringify({ t: [['CPU SMC Tp04', 47.2]], gd: true }))
  assert.equal(dormant.gpuTempDormant, true)
  assert.equal(dormant.temps.some((t) => t.src === 'gpu'), false, 'never fakes a GPU temperature when power-gated')

  const active = parseMacHelperTemps(JSON.stringify({ t: [['CPU SMC Tp04', 49.1], ['GPU SMC Tg05', 58.3]], gd: false }))
  assert.equal(active.gpuTempDormant, false)
  assert.equal(active.temps.find((t) => t.src === 'gpu')?.c, 58.3)

  const legacy = parseMacHelperTemps(JSON.stringify([['CPU SMC Tp04', 45.0]]))
  assert.equal(legacy.gpuTempDormant, false)

  // 2. Remote Apple Silicon macOS: idle (IOHID/SMC CPU-only) -> tempDormant=true, active -> tempC, osx-cpu-temp -> not dormant
  const mkDarwin = (probe: string) =>
    parseSections(
      [
        '@@uname',
        'Darwin arm64',
        '@@sysctl',
        'hw.ncpu: 16',
        'hw.memsize: 51539607552',
        'machdep.cpu.brand_string: Apple M3 Max',
        'vm.loadavg: { 1.2 1.1 1.0 }',
        '@@vmstat',
        'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
        'Pages active: 100000.',
        'Pages wired down: 50000.',
        '@@gpu',
        '"Device Utilization %"=0',
        '@@probe',
        probe,
        '@@end'
      ].join('\n')
    )
  const macIdle = metricsFromSections(mkDarwin('iohid|[["PMU tdie1", 43.5]]'), null, 1_000_000)!
  assert.equal(macIdle.metrics.gpu?.tempC, undefined)
  assert.equal(macIdle.metrics.gpu?.tempDormant, true)
  assert.equal(macIdle.metrics.temps.some((t) => t.src === 'gpu'), false)

  const macActive = metricsFromSections(mkDarwin('iohid|[["PMU tdie1", 46.0], ["GPU SMC Tg05", 54.2]]'), macIdle.counters, 1_005_000)!
  assert.equal(macActive.metrics.gpu?.tempC, 54.2)
  assert.equal(macActive.metrics.gpu?.tempDormant, undefined)

  const macCpuOnlyTool = metricsFromSections(mkDarwin('osx-cpu-temp|48.0°C'), null, 1_000_000)!
  assert.equal(macCpuOnlyTool.metrics.gpu?.tempDormant, undefined)

  // 3. Remote Linux hybrid laptop: pausing nvidia-smi preserves paused GPU card instead of vanishing to null
  const linuxHybrid1 = parseSections(
    [
      '@@uname',
      'Linux x86_64',
      '@@stat',
      'cpu  100 0 50 1000 0 0 0 0',
      '@@meminfo',
      'MemTotal: 16777216 kB',
      'MemAvailable: 8388608 kB',
      '@@power',
      'BAT0|type|Battery',
      'BAT0|capacity|80',
      'BAT0|status|Discharging',
      '@@tools',
      'nvidia-smi',
      '@@nvidia',
      'NVIDIA GeForce RTX 4070 Laptop GPU, 15, 512, 8192, 48, 22.5, 115.0',
      '@@end'
    ].join('\n')
  )
  const r1 = metricsFromSections(linuxHybrid1, null, 2_000_000)!
  assert.equal(r1.metrics.gpu?.kind, 'nvidia')
  assert.equal(r1.caps.hasHybridDgpu, true)
  assert.equal(r1.metrics.gpu?.paused, undefined)

  const linuxHybrid2 = parseSections(
    [
      '@@uname',
      'Linux x86_64',
      '@@stat',
      'cpu  110 0 55 1100 0 0 0 0',
      '@@meminfo',
      'MemTotal: 16777216 kB',
      'MemAvailable: 8388608 kB',
      '@@power',
      'BAT0|type|Battery',
      'BAT0|capacity|79',
      'BAT0|status|Discharging',
      '@@end'
    ].join('\n')
  )
  const r2 = metricsFromSections(linuxHybrid2, r1.counters, 2_015_000)!
  assert.equal(r2.metrics.gpu?.kind, 'nvidia')
  assert.equal(r2.metrics.gpu?.paused, true)
  assert.equal(r2.metrics.gpu?.name, 'RTX 4070 Laptop GPU')
})
