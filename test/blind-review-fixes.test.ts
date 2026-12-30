// Regression tests for all blind-review P0, P1, and P2 fixes:
// - P0-1: POSIX ENVIRON passing to awk (multiline & backslash safe in BSD/strict awk) + no-awk fallback
// - P1-1: SshTransport never downgrades on code=255 or after persistentVerified across idle eviction
// - P1-2: Multilingual Windows OpenSSH detection (zh-CN/zh-TW/ja/PowerShell + language-agnostic probe)
// - P1-3: Remote Windows PowerShell nvidia-smi arg quoting & hybrid GPU Eco pause/resume
// - P1-4: Prototype-pollution key filtering, Object.hasOwn safety, non-string & overlong id guards
// - P2-1/2/6: Deferred scheduleOrcaRefresh when UI inactive, unsigned c_uint32 & CLI-probe CPU ticks, /Volumes/.timemachine filter

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MACOS_REMOTE_CPU_PY,
  persistentSessionInitScript,
  remoteSampleScript,
  remoteWinSampleScript
} from '../src/worker/collectors/remote-script.ts'
import { isWindowsShellError, RemoteCollector, SshTransport, type Transport } from '../src/worker/remote.ts'
import { SshSessionPool } from '../src/worker/ssh-pool.ts'
import { importPrefsJson, normalizePrefs, PREFS_FILE_SCHEMA } from '../src/shared/prefs.ts'
import { isMacSystemVolume, MACOS_IOHID_PY } from '../src/worker/parsers/darwin.ts'
import { Engine, type Deps } from '../src/worker/engine.ts'
import type { LocalCollector, LocalSample } from '../src/worker/collectors/local.ts'
import type { ExecResult } from '../src/worker/exec.ts'

test('[P0-1] persistent Linux awk ENVIRON handles multiline + backslashes in strict POSIX/BSD awk and no-awk fallback emits temps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'devmon-p01-'))
  try {
    const f1 = join(dir, 'temp1_input')
    const f2 = join(dir, 'temp2_input')
    const f3 = join(dir, 'nvme_input')
    const z1 = join(dir, 'tz0_temp')
    writeFileSync(f1, '48500\n')
    writeFileSync(f2, '52000\n')
    writeFileSync(f3, '36000\n')
    writeFileSync(z1, '41000\n')

    const init = persistentSessionInitScript()
    assert.ok(!init.includes('awk -v pf='), 'must pass multiline sensor tables via ENVIRON, never awk -v')
    assert.ok(init.includes('ENVIRON["_HWF"]'), 'uses POSIX ENVIRON["_HWF"]')

    // Test 1: Real BSD/POSIX awk with multiline _dm_hw_fast containing backslashes + _dm_hw_disk + _dm_tz
    const scriptAwk = `${init}
_dm_u="Linux x86_64"
_dm_awk=1
_dm_hw_fast="hwmon0|coretemp|Core\\\\0|${f1}|
hwmon0|coretemp|Core\\\\1|${f2}|"
_dm_hw_disk="hwmon1|nvme|Composite|${f3}|nvme0n1"
_dm_tz="acpitz|${z1}
gpu_zone|${z1}"
_dm_linux_tick 0 0 1 0 1 0 0
`
    const rAwk = spawnSync('/bin/sh', ['-s'], { input: scriptAwk, encoding: 'utf8', timeout: 5000 })
    assert.equal(rAwk.status, 0, `strict awk failed: ${rAwk.stderr}`)
    assert.ok(rAwk.stdout.includes('@@hwmon\n'), 'awk branch emits @@hwmon')
    assert.ok(rAwk.stdout.includes('hwmon0|coretemp|Core\\0|48500'), 'preserves literal backslash in label')
    assert.ok(rAwk.stdout.includes('hwmon0|coretemp|Core\\1|52000'), 'reads 2nd multiline hwmon row')
    assert.ok(rAwk.stdout.includes('hwmon1|nvme|Composite|36000|nvme0n1'), 'reads disk hwmon row with bdev')
    assert.ok(rAwk.stdout.includes('@@thermal\nacpitz|41000\ngpu_zone|41000'), 'reads multiline thermal zones')

    // Test 2: _dm_awk=0 fallback emits full @@hwmon and @@thermal using builtin rf()
    const scriptNoAwk = `${init}
_dm_u="Linux x86_64"
_dm_awk=0
_dm_hw_fast="hwmon0|coretemp|Package id 0|${f1}|
hwmon0|coretemp|Core 1|${f2}|"
_dm_hw_disk="hwmon1|nvme|Composite|${f3}|nvme0n1"
_dm_tz="acpitz|${z1}"
_dm_linux_tick 0 0 1 0 1 0 0
`
    const rNoAwk = spawnSync('/bin/sh', ['-s'], { input: scriptNoAwk, encoding: 'utf8', timeout: 5000 })
    assert.equal(rNoAwk.status, 0, `no-awk fallback failed: ${rNoAwk.stderr}`)
    assert.ok(rNoAwk.stdout.includes('@@hwmon\n'), 'no-awk branch emits @@hwmon')
    assert.ok(rNoAwk.stdout.includes('hwmon0|coretemp|Package id 0|48500'), 'no-awk reads fast hwmon')
    assert.ok(rNoAwk.stdout.includes('hwmon1|nvme|Composite|36000|nvme0n1'), 'no-awk reads disk hwmon with bdev')
    assert.ok(rNoAwk.stdout.includes('@@thermal\nacpitz|41000'), 'no-awk emits @@thermal')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[P1-1] SshTransport never permanently downgrades on exit 255 or after persistentVerified across idle eviction', async () => {
  let mode: 'offline255' | 'online' | 'err1' = 'offline255'
  const pool = new SshSessionPool({
    spawnArgs: () => {
      if (mode === 'offline255') return { cmd: '/bin/sh', args: ['-c', 'echo "ssh: connect to host x: Operation timed out" >&2; exit 255'] }
      if (mode === 'err1') return { cmd: '/bin/sh', args: ['-c', 'echo "transient shell error" >&2; exit 1'] }
      return { cmd: '/bin/sh', args: ['-s'] }
    }
  })

  const tr = new SshTransport('mock-host', false, undefined, { persistent: true, pool })
  try {
    // 1. Initial offline exit 255 must NOT downgrade usePersistent
    const r1 = await tr.exec('echo hi', 3000)
    assert.equal(r1.code, 255)
    assert.equal(tr.persistent, true, 'exit 255 on first attempt keeps persistent enabled')
    assert.equal(tr.transportKind, 'ssh-persistent')

    // 2. Host comes online -> succeeds over persistent SSH and sets persistentVerified=true
    mode = 'online'
    const r2 = await tr.exec('echo online-ok', 3000)
    assert.equal(r2.code, 0)
    assert.equal(r2.stdout.trim(), 'online-ok')
    assert.equal(tr.persistent, true)

    // 3. Simulate idle eviction deleting the session from the pool, then reconnect hits exit 255 or exit 1
    pool.close('mock-host')
    mode = 'offline255'
    const r3 = await tr.exec('echo retry1', 3000)
    assert.equal(r3.code, 255)
    assert.equal(tr.persistent, true, 'exit 255 after idle eviction keeps persistent enabled')

    pool.close('mock-host')
    mode = 'err1'
    const r4 = await tr.exec('echo retry2', 3000)
    assert.notEqual(r4.code, 0)
    assert.equal(tr.persistent, true, 'persistentVerified prevents downgrade even on non-255 error after eviction')
  } finally {
    await tr.close()
    pool.closeAll()
  }
})

test('[P1-2] Windows OpenSSH detection covers Chinese/non-English shells and language-agnostic probe', async () => {
  // Explicit multilingual regex matches
  assert.equal(isWindowsShellError("'sh' 不是内部或外部命令，也不是可运行的程序或批处理文件。"), true)
  assert.equal(isWindowsShellError("'sh' 不是內部或外部命令、可執行的程式或批次檔。"), true)
  assert.equal(isWindowsShellError('sh : 无法将“sh”项识别为 cmdlet、函数、脚本文件或可运行程序的名称。'), true)
  assert.equal(isWindowsShellError('FullyQualifiedErrorId : CommandNotFoundException'), true)
  assert.equal(isWindowsShellError('ObjectNotFound: (sh:String)'), true)
  assert.equal(isWindowsShellError("'sh' は、内部コマンドまたは外部コマンド、操作可能なプログラムまたはバッチ ファイルとして認識されていません。"), true)

  // Language-agnostic fallback (e.g. German cmd.exe without matching WIN_SHELL_RE)
  let shCalls = 0
  let psCalls = 0
  const winJson = JSON.stringify({
    osVer: '10.0.22631',
    arch: 'AMD64',
    host: 'WIN-ZH-PC',
    cpuModel: 'AMD Ryzen 9 7950X',
    cores: 32,
    cpu: 18,
    memTotal: 64 * 1024 ** 3,
    memFree: 40 * 1024 ** 3,
    disks: [{ m: 'C:', fs: 'NTFS', s: 1000 * 1024 ** 3, f: 400 * 1024 ** 3 }],
    batt: [],
    nics: [],
    nv: null,
    up: 1200,
    execMs: 35
  })
  const tr: Transport = {
    async exec(): Promise<ExecResult> {
      shCalls++
      return {
        code: 1,
        stdout: '',
        stderr: 'Der Befehl "sh" ist entweder falsch geschrieben oder konnte nicht gefunden werden.',
        timedOut: false,
        ms: 5,
        missing: false
      }
    },
    async execPowerShell(): Promise<ExecResult> {
      psCalls++
      return { code: 0, stdout: winJson, stderr: '', timedOut: false, ms: 40, missing: false }
    },
    async close() {}
  }

  const rc = new RemoteCollector(tr)
  const s1 = await rc.sample(100_000)
  assert.equal(s1.ok, true)
  if (s1.ok) {
    assert.equal(s1.result.caps.os, 'win32')
    assert.equal(s1.result.info.hostname, 'WIN-ZH-PC')
  }
  assert.equal(shCalls, 1)
  assert.equal(psCalls, 1)

  // Subsequent ticks go directly to PowerShell without probing sh again
  const s2 = await rc.sample(115_000)
  assert.equal(s2.ok, true)
  assert.equal(shCalls, 1)
  assert.equal(psCalls, 2)
})

test('[P1-3] Remote Windows PowerShell quotes nvidia-smi args and resumes GPU cleanly after Eco pause', async () => {
  const script = remoteWinSampleScript({ nvidia: true, wantDisk: true, wantNetwork: false })
  assert.ok(script.includes("'--query-gpu=name,utilization.gpu"), 'PowerShell single-quotes --query-gpu arg')
  assert.ok(script.includes("'--format=csv,noheader,nounits'"), 'PowerShell single-quotes --format arg')

  const seenScripts: string[] = []
  const mkWinJson = (withNv: boolean) =>
    JSON.stringify({
      osVer: '10.0.22631',
      arch: 'AMD64',
      host: 'WIN-HYBRID-LAPTOP',
      cpuModel: 'Intel Core Ultra 9',
      cores: 16,
      cpu: 14,
      memTotal: 32 * 1024 ** 3,
      memFree: 18 * 1024 ** 3,
      disks: [{ m: 'C:', fs: 'NTFS', s: 512 * 1024 ** 3, f: 200 * 1024 ** 3 }],
      batt: [{ EstimatedChargeRemaining: 82, BatteryStatus: 2, EstimatedRunTime: 71582788 }],
      nics: [],
      nv: withNv ? 'NVIDIA GeForce RTX 4070 Laptop GPU, 44, 2048, 8192, 62, 48.0, 115.0' : null,
      up: 3600,
      execMs: 28
    })

  const tr: Transport = {
    async exec(): Promise<ExecResult> {
      return { code: 1, stdout: '', stderr: "'sh' 不是内部或外部命令", timedOut: false, ms: 4, missing: false }
    },
    async execPowerShell(s): Promise<ExecResult> {
      seenScripts.push(s)
      const queriesNv = s.includes('nvidia-smi')
      return { code: 0, stdout: mkWinJson(queriesNv), stderr: '', timedOut: false, ms: 30, missing: false }
    },
    async close() {}
  }

  const rc = new RemoteCollector(tr)
  // Tick 1 (Standard): discovers hybrid NVIDIA GPU
  const r1 = await rc.sample(100_000, { dgpuAllowed: true })
  assert.equal(r1.ok, true)
  if (!r1.ok) return
  assert.equal(r1.result.metrics.gpu?.kind, 'nvidia')
  assert.equal(r1.result.metrics.gpu?.util, 44)
  assert.equal(r1.result.caps.hasHybridDgpu, true)

  // Tick 2 (Eco): pauses dGPU without querying nvidia-smi, preserves paused card instead of dropping GPU
  const r2 = await rc.sample(115_000, { dgpuAllowed: false })
  assert.equal(r2.ok, true)
  if (!r2.ok) return
  assert.equal(seenScripts[1].includes('nvidia-smi'), false, 'Eco mode skips nvidia-smi on hybrid Windows laptop')
  assert.equal(r2.result.metrics.gpu?.kind, 'nvidia')
  assert.equal(r2.result.metrics.gpu?.paused, true)
  assert.equal(r2.result.metrics.gpu?.name, 'RTX 4070 Laptop GPU')

  // Tick 3 (Standard restored): resumes live NVIDIA telemetry!
  const r3 = await rc.sample(130_000, { dgpuAllowed: true })
  assert.equal(r3.ok, true)
  if (!r3.ok) return
  assert.equal(seenScripts[2].includes('nvidia-smi'), true, 'switching back from Eco resumes nvidia-smi')
  assert.equal(r3.result.metrics.gpu?.util, 44)
  assert.equal(r3.result.metrics.gpu?.paused, undefined)
})

test('[P1-4] Prefs import & normalization reject prototype pollution keys, non-strings, and overlong custom IDs', () => {
  const malicious = JSON.stringify({
    schema: PREFS_FILE_SCHEMA,
    prefs: {
      hosts: {
        overrides: {
          ['__proto__']: { alias: 'pwn', sshHost: 'evil.example' },
          constructor: { alias: 'bad1' },
          prototype: { alias: 'bad2' },
          toString: { alias: 'safe-host-id' },
          'ssh:good': { alias: 'GoodBox', sshHost: 'good.local' }
        },
        customSshHosts: [
          { id: 'custom:' + 'a'.repeat(250), alias: 'LongId', sshHost: 'long.local' },
          { id: 'custom:bad\u0000id', alias: 'CtrlId', sshHost: 'ctrl.local' }
        ]
      }
    },
    hostHints: {
      ['__proto__']: { name: 'evil' }
    }
  })

  const res = importPrefsJson(malicious, [{ id: 'local', name: 'Local' }])
  assert.equal(res.ok, true)
  if (!res.ok) return
  assert.equal(({} as Record<string, unknown>).alias, undefined, 'Object.prototype not polluted')
  assert.equal(Object.getPrototypeOf(res.prefs.hosts.overrides), Object.prototype, 'overrides prototype intact')
  assert.equal(Object.hasOwn(res.prefs.hosts.overrides, '__proto__'), false)
  assert.equal(Object.hasOwn(res.prefs.hosts.overrides, 'constructor'), false)
  assert.equal(Object.hasOwn(res.prefs.hosts.overrides, 'prototype'), false)
  assert.equal(res.prefs.hosts.overrides['toString']?.alias, 'safe-host-id')
  assert.equal(res.prefs.hosts.overrides['ssh:good']?.alias, 'GoodBox')
  assert.equal(res.prefs.hosts.customSshHosts[0].id, 'custom:longid', 'overlong id regenerated safely')
  assert.equal(res.prefs.hosts.customSshHosts[1].id, 'custom:ctrlid', 'control-char id regenerated safely')

  // Non-string inputs never throw TypeError
  assert.deepEqual(importPrefsJson(null as unknown as string, []), { ok: false, error: 'invalid_json' })
  assert.deepEqual(importPrefsJson(undefined as unknown as string, []), { ok: false, error: 'invalid_json' })
  assert.deepEqual(importPrefsJson(12345 as unknown as string, []), { ok: false, error: 'invalid_json' })

  const norm = normalizePrefs({ hosts: { overrides: JSON.parse('{"__proto__":{"alias":"x"},"ok":{"alias":"y"}}') } })
  assert.equal(Object.hasOwn(norm.hosts.overrides, '__proto__'), false)
  assert.equal(norm.hosts.overrides['ok']?.alias, 'y')
})

test('[P2-1, P2-2, P2-6] Deferred refreshOrca when UI inactive, unsigned macOS CPU ticks + CLI probe CPU + /Volumes/.timemachine filter', async () => {
  // P2-2 checks
  assert.ok(MACOS_REMOTE_CPU_PY.includes('ctypes.POINTER(ctypes.c_uint32)'), 'uses unsigned c_uint32 for host_processor_info ticks')
  assert.ok(!MACOS_REMOTE_CPU_PY.includes('c_int32'), 'no signed c_int32 overflow risk')
  assert.ok(MACOS_IOHID_PY.includes('b"#KEY"'), 'remote MACOS_IOHID_PY enumerates #KEY dynamically')
  const darwinScript = remoteSampleScript({ os: 'darwin', wantTemps: true, first: false, nvidia: false })
  assert.ok(darwinScript.includes('_dm_got_temp=1'), 'tracks CLI temp probe separately from Python CPU ticks')
  assert.ok(darwinScript.includes('__DEVMON_MACCPU__'), 'runs host_processor_info even when CLI temp probe handled temps')

  // P2-6 check
  assert.equal(isMacSystemVolume('/Volumes/.timemachine'), true)
  assert.equal(isMacSystemVolume('/Volumes/.timemachine/2026-12-26'), true)
  assert.equal(isMacSystemVolume('/.timemachine'), true)
  assert.equal(isMacSystemVolume('/Volumes/ExternalSSD'), false)

  // P2-1 check: scheduleOrcaRefresh defers when UI inactive and flushes on panel open
  let listWsCalls = 0
  const timers = new Map<number, () => void>()
  let tid = 0
  const localCol: LocalCollector = {
    os: 'darwin',
    async sample(): Promise<LocalSample> {
      return {
        metrics: {
          at: 1000, cpu: 5, cores: [5], cpuSplit: null, load: [1, 1, 1],
          mem: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
          temps: [], disks: [], virtualFiltered: 0, gpu: null, battery: null, net: null, io: null, rttMs: null, uptimeSec: 10
        },
        info: { osLabel: 'macOS', cpuModel: 'Apple M3 Max', cores: 16 },
        caps: { os: 'darwin', arch: 'arm64', hostKind: 'local', transport: 'native-local', shellFlavor: 'darwin-bsd', cgroupQuota: 'none', thermalSource: 'none', gpuSource: 'none', hasBattery: false, hasHybridDgpu: false },
        power: { source: 'ac', pct: null },
        nics: []
      }
    },
    resetDeltas() {},
    async rediscover() {},
    async procs() { return [] },
    async close() {}
  }
  const deps: Deps = {
    version: '0.1.5',
    now: () => 1000,
    setTimer: (fn) => {
      const id = ++tid
      timers.set(id, fn)
      return id
    },
    clearTimer: (id) => {
      timers.delete(id as number)
    },
    log: () => undefined,
    storageGet: async () => null,
    storageSet: async () => undefined,
    settingsGet: async () => undefined,
    settingsSet: async () => undefined,
    listWorkspaces: async () => {
      listWsCalls++
      return []
    },
    listAgents: async () => [],
    focusedWorkspace: async () => null,
    notify: async () => undefined,
    statusBarUpdate: async () => false,
    post: () => undefined,
    local: async () => localCol,
    wslDistros: async () => [],
    remote: () => { throw new Error('unused') },
    basic: async () => ({ ok: false, message: 'unused' })
  }

  const engine = new Engine(deps)
  await engine.start()
  // Panel closed + statusBarSupported=false -> UI inactive
  assert.equal(engine.isUiActive(), false)
  const callsAfterStart = listWsCalls
  engine.scheduleOrcaRefresh()
  assert.equal(listWsCalls, callsAfterStart, 'deferred while UI inactive')
  assert.equal(timers.size, 0, 'no debounce timer armed while UI inactive')

  // Opening panel flushes deferred refreshOrca immediately
  engine.panelEnter('p1')
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(listWsCalls > callsAfterStart, 'flushed deferred refreshOrca on panel open')
  await engine.stop()
})
