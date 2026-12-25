import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LinuxLocal } from '../src/worker/collectors/local-linux.ts'
import { PowerShellHelper, PS_UTF8 } from '../src/worker/collectors/ps-helper.ts'
import {
  metricsFromSections, metricsFromWinJson, parseSections, persistentDarwinTickCommand,
  persistentLinuxTickCommand, persistentSessionInitScript, remoteSampleScript
} from '../src/worker/collectors/remote-script.ts'
import { liveChildren } from '../src/worker/exec.ts'
import { MACOS_IOHID_JXA } from '../src/worker/parsers/darwin.ts'
import { parseCgroup } from '../src/worker/parsers/linux.ts'
import { parseWinBattery, parseWinProcs } from '../src/worker/parsers/win32.ts'
import { RemoteCollector, SshTransport } from '../src/worker/remote.ts'
import { defaultPersistentSshArgs, SshSessionPool } from '../src/worker/ssh-pool.ts'

const mac = process.platform === 'darwin'
const posix = process.platform !== 'win32'

test('Darwin retains a short tick across option changes, reloads on reconnect and tolerates missing zsh or datetime', { skip: !mac }, async () => {
  const command = defaultPersistentSshArgs('mac').args.at(-1)!
  const zsh = spawnSync('/bin/zsh', ['--emulate', 'sh', '-f', '-c', 'zmodload zsh/datetime']).status === 0
  for (const [bootstrap, fast] of [
    [command, zsh],
    [command.replaceAll('/bin/zsh', '/nonexistent/zsh'), false],
    [command.replace('zsh/datetime', 'zsh/no_such_module'), false]
  ] as const) {
    const pool = new SshSessionPool({ spawnArgs: () => ({ cmd: 'sh', args: ['-c', bootstrap] }) })
    const tr = new SshTransport('mac', false, undefined, { pool })
    const rc = new RemoteCollector(tr)
    const scripts: string[] = []
    const exec = tr.exec.bind(tr)
    tr.exec = (script, ms) => {
      scripts.push(script)
      return exec(script, ms)
    }
    try {
      const first = await rc.sample(1000, { wantTemps: false, wantNetwork: false })
      assert.ok(first.ok && first.result.darwin && first.result.metrics.mem)
      assert.equal((await exec('printf %s "$_dm_clock"', 2000)).stdout === 'zsh', fast)
      const next = await rc.sample(6000, { wantNetwork: true, wantTemps: false })
      assert.ok(next.ok && next.result.metrics.mem)
      assert.equal(scripts[1], '_dm_darwin_tick 0 0 0 1 0')
      if (fast) assert.ok(next.result.remoteExecMs != null)
      pool.close('mac')
      const after = await rc.sample(11000, { wantTemps: false })
      assert.ok(after.ok && after.result.metrics.mem)
      assert.match(scripts[2], /_dm_darwin_tick\(\)/)
      assert.ok((await rc.sample(16000, { wantTemps: false })).ok)
      assert.equal(scripts[3], scripts[1])
    } finally {
      await tr.close()
    }
  }
})

test('JXA returns a JSON array even when IOHID reports null events', { skip: !mac }, () => {
  const r = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript'], { input: MACOS_IOHID_JXA, encoding: 'utf8', timeout: 5000 })
  assert.equal(r.status, 0, r.signal ?? r.stderr)
  assert.ok(Array.isArray(JSON.parse(r.stdout)))
})

test('Darwin Intel without usable Python, awk, perl or zsh preserves CPU, memory and HFS disk', { skip: !posix }, () => {
  const opts = { first: false, nvidia: false, wantNetwork: false, wantTemps: false, os: 'darwin' } as const
  const script = remoteSampleScript(opts).replace('_dm_darwin_tick() {', 'py=/does/not/exist\n_dm_darwin_tick() {')
    .replace('/sbin/mount', 'mount')
  const input = `PATH=/does/not/exist
uname() { echo Darwin x86_64; }
sysctl() { echo 'hw.ncpu: 4
hw.memsize: 1024000
machdep.cpu.brand_string: Intel Core i7'; }
vm_stat() { echo 'Pages active: 10.'; }
ps() { printf '10.5\\n  39.5\\n'; }
mount() { echo '/dev/disk0s2 on / (hfs, local)'; }
df() { [ "$1" = -kP ] || return 1; echo 'Filesystem ...
/dev/disk0s2 1000 400 600 40% /'; }
${script}
${persistentDarwinTickCommand(opts)}
`
  const r = spawnSync('sh', ['-s'], { input, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.match(/@@end/g)?.length, 2)
  const result = metricsFromSections(parseSections(r.stdout), null, 1000)!
  assert.equal(result.caps.arch, 'x64')
  assert.equal(result.metrics.cpu, 12.5)
  assert.equal(result.metrics.mem?.usedBytes, 40960)
  assert.equal(result.metrics.disks[0].fs, 'hfs')
  assert.equal(result.remoteExecMs, null)
})

test('Linux without working awk, df -l, timeout or date %N keeps local disks, CPU, memory and cgroup v1', { skip: !posix }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'vitals-sh-'))
  try {
    for (const d of ['proc', 'sys/fs/cgroup/cpu,cpuacct', 'bin']) mkdirSync(join(root, d), { recursive: true })
    const put = (file: string, data: string) => writeFileSync(join(root, file), data + '\n', { mode: 0o700 })
    put('proc/stat', 'cpu 100 0 100 1000')
    put('proc/uptime', '100.02 200.03')
    put('proc/meminfo', 'MemTotal: 8000000 kB\nMemAvailable: 4000000 kB')
    put('proc/mounts', [
      '/dev/sdb /data\\040disk ext4 rw 0 0',
      'server:/share /mnt nfs rw 0 0',
      ...['proc', 'sys', 'dev', 'run', 'snap', 'boot', 'boot/efi'].map((m) => `/dev/sda /${m} ext4 rw 0 0`)
    ].join('\n'))
    put('sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us', '50000')
    put('sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us', '100000')
    put('sys/fs/cgroup/cpu,cpuacct/cpuacct.usage', '1000000000')
    symlinkSync('/bin/cat', join(root, 'bin/cat'))
    put('bin/nvidia-smi', '#!/bin/sh\necho "GPU, 12, 1, 2, 50, 4, 8"')
    put('bin/timeout', '#!/bin/sh\nexit 1')
    const pre = `PATH="${root}/bin"
uname() { echo Linux aarch64; }
date() { echo 1000.%N; }
df() { [ "$1" = -kP ] && [ "$#" = 2 ] && [ "$2" = "/data disk" ] || return 1
echo 'Filesystem ...
/dev/sdb 1000 400 600 40% /data disk'; }
`
    const o = { first: false, staticInfo: false, wantNetwork: false, nvidia: true }
    for (const sample of [remoteSampleScript(o), persistentSessionInitScript() + persistentLinuxTickCommand(o)]) {
      const script = sample.replaceAll('/proc/', root + '/proc/').replaceAll('/sys/', root + '/sys/') + '\n'
      const missing = spawnSync('sh', ['-s'], { input: pre + script.replaceAll('/proc/mounts', '/proc/no-mounts'), encoding: 'utf8' })
      assert.equal(missing.status, 0, missing.stderr)
      assert.doesNotMatch(missing.stderr, /no-mounts/)
      assert.equal(parseSections(missing.stdout).get('df'), '')
      for (const awk of ['', 'awk() { return 1; }\n']) {
        const input = pre + awk + script
        const r = spawnSync('sh', ['-s'], { input, encoding: 'utf8' })
        assert.equal(r.status, 0, r.stderr)
        const sections = parseSections(r.stdout)
        assert.ok(sections.has('end') && sections.has('execup'))
        const result = metricsFromSections(sections, null, 1000)!
        assert.equal(result.caps.arch, 'arm64')
        assert.equal(result.caps.cgroupQuota, 'v1')
        assert.equal(result.counters.cgroupCpuUsec, 1e6)
        assert.equal(result.metrics.mem?.usedBytes, 4000000 * 1024)
        assert.equal(result.metrics.disks[0].mount, '/data disk')
        assert.equal(result.metrics.gpu?.util, 12)
      }
    }
    const local = new LinuxLocal(root)
    const options = { dgpuAllowed: false, dgpuOnce: false, diskMaxAgeSec: 60, panelOpen: false, wantNetwork: false }
    await local.sample({ ...options, now: 1000 })
    put('sys/fs/cgroup/cpu,cpuacct/cpuacct.usage', '1250000000')
    assert.equal((await local.sample({ ...options, now: 2000 })).metrics.cpu, 50)
    assert.equal(parseCgroup({ 'memory.max': '1000', 'memory.current': '0' }).memUsage, 0)
    assert.equal(parseCgroup({ 'memory.limit_in_bytes': '1000', 'memory.usage_in_bytes': '0' }).memUsage, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('PowerShell UTF-8 framing, empty battery, pending shutdown and localized process names', async () => {
  assert.match(PS_UTF8, /^try \{ \[Console\]::OutputEncoding=.*? \} catch \{\}; \$OutputEncoding=\[System\.Text\.UTF8Encoding\]::new\(\$false\)/)
  const helper = new PowerShellHelper(process.execPath, ['-e', `
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const marker=line.match(/@@devmon-\\d+@@/)
      if(marker && line.startsWith(${JSON.stringify(PS_UTF8)}) && !line.includes('WAIT'))
        process.stdout.write('\\ufeff{"Id":2,"ProcessName":"应用程序"}\\r\\n'+marker[0]+'\\r\\n')
    })
  `])
  try {
    assert.equal(parseWinProcs((await helper.query('LIST'))!)[0].name, '应用程序')
    const pending = helper.query('WAIT')
    await helper.close()
    assert.equal(await pending, null)
    assert.equal(await helper.query('LIST'), null)
    assert.equal(liveChildren(), 0)
  } finally {
    helper.stop()
  }
  assert.equal(parseWinBattery('[]').battery, null)
  assert.equal(parseWinBattery('{"EstimatedChargeRemaining":255}').battery, null)
  assert.equal(parseWinBattery('{"BatteryStatus":2,"EstimatedChargeRemaining":80}').battery?.state, 'plugged')
  const sample = { host: '电脑', memTotal: 100, memFree: 40, batt: [], nics: [{ i: '以太网', r: 10, t: 20 }] }
  const a = metricsFromWinJson('\ufeff' + JSON.stringify(sample), null, 1000)!
  assert.equal(a.info.hostname, '电脑')
  const b = metricsFromWinJson(JSON.stringify({ ...sample, nics: null }), a.counters, 2000)!
  assert.equal(metricsFromWinJson(JSON.stringify(sample), b.counters, 3000)!.metrics.net, null)
})

test('OpenSSH retries pwsh once and keeps UTF-8 on Windows when sh and powershell are unavailable', { skip: !posix }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'vitals-ssh-'))
  const path = process.env.PATH
  const transport = new SshTransport('win-test', false)
  try {
    const log = join(root, 'commands')
    writeFileSync(join(root, 'ssh'), `#!/usr/bin/env node
const args = process.argv.slice(2)
const shell = args[args.indexOf('win-test') + 1].split(' ')[0]
require('node:fs').appendFileSync(${JSON.stringify(log)}, shell + '\\n')
if (shell !== 'pwsh') {
  console.error("'" + shell + "' 不是内部或外部命令")
  process.exit(1)
}
const script = Buffer.from(args.at(-1), 'base64').toString('utf16le')
if (!script.startsWith(${JSON.stringify(PS_UTF8)})) process.exit(2)
console.log(JSON.stringify({host:'主机', osVer:'10.0.22631', memTotal:4096, memFree:1024, batt:[], cpu:15, arch:'ARM64'}))
`, { mode: 0o700 })
    process.env.PATH = root + ':' + path
    const short = await transport.execPowerShell('Get-Process', 999)
    assert.equal(short.code, 1)
    assert.equal(readFileSync(log, 'utf8').trim(), 'powershell')
    const collector = new RemoteCollector(transport)
    for (const now of [1000, 6000]) {
      const sample = await collector.sample(now)
      assert.ok(sample.ok)
      assert.equal(sample.result.info.hostname, '主机')
      assert.equal(sample.result.caps.arch, 'arm64')
      assert.equal(sample.result.metrics.battery, null)
    }
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['powershell', 'sh', 'powershell', 'pwsh', 'pwsh'])
  } finally {
    process.env.PATH = path
    await transport.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('A shell that exits cleanly before the SSH frame terminator cannot confirm a persistent session', async () => {
  const pool = new SshSessionPool({ spawnArgs: () => ({ cmd: process.execPath, args: ['-e', 'process.exit(0)'] }) })
  try {
    const session = pool.get('closed-shell')
    const r = await session.exec('echo waiting', 3000)
    assert.equal(r.code, null)
    assert.equal(session.succeededOnce, false)
    assert.equal(pool.size, 0)
  } finally {
    pool.closeAll()
  }
})
