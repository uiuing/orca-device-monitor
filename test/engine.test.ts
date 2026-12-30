// The engine's scheduler, multi-source discovery, prefs v2 migration, protocol and lifecycle on
// a manual clock: discovery, large-fleet budget (≤ 4 SSH sessions, staggered, one command per
// host per tick), panel open/close, sleep detection, Live mode's 5-min return, failures and status bar.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Engine, PANEL_GRACE_MS, RESUME_GRACE_MS, SESSION_LEASE_MS, type Deps, type WorkspaceRow } from '../src/worker/engine.ts'
import { cleanupControlDir, CONTROL_PATH_MAX_BYTES, createControlDir, RemoteCollector, SshTransport, type Transport } from '../src/worker/remote.ts'
import { Ring, HISTORY_MS, RING_CAP } from '../src/worker/ring.ts'
import { AlertGate, ALERT_COOLDOWN_MS } from '../src/worker/alerts.ts'
import { defaultCaps } from '../src/worker/caps.ts'
import type { LocalCollector, LocalSample, SampleOptions } from '../src/worker/collectors/local.ts'
import { LinuxLocal } from '../src/worker/collectors/local-linux.ts'
import { NvidiaGate } from '../src/worker/collectors/nvidia.ts'
import { liveChildren, run, type ExecResult } from '../src/worker/exec.ts'
import type { OrcaCliDiscovery } from '../src/worker/orca-cli.ts'
import { sshTimingTitle } from '../src/panel/render.ts'
import { S as panelState } from '../src/panel/state.ts'
import type { HostView, PowerSource, Snapshot, SnapshotDelta } from '../src/shared/types.ts'
import { metrics } from './helpers.ts'

// ---------------------------------------------------------------------------------------------
// Manual clock

class Clock {
  t = 1_700_000_000_000
  private seq = 0
  timers = new Map<number, { at: number; fn: () => void }>()
  set = (fn: () => void, ms: number): number => {
    const id = ++this.seq
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn })
    return id
  }
  clear = (id: unknown): void => {
    this.timers.delete(id as number)
  }
  sleep = (ms: number): Promise<void> => new Promise((r) => this.set(r, ms))
  /** Runs every timer due within `ms`, in time order, letting promises settle in between. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    await settle()
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null
      for (const e of this.timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e
      if (!next) break
      this.timers.delete(next[0])
      this.t = Math.max(this.t, next[1].at)
      next[1].fn()
      await settle()
    }
    this.t = end
    await settle()
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

// ---------------------------------------------------------------------------------------------
// Fakes

const LINUX_TICK = (cpuBusy: number) => `
@@uname
Linux x86_64
@@osrelease
NAME="Ubuntu"
VERSION_ID="24.04"
@@hostname
node
@@nproc
4
@@stat
cpu  ${cpuBusy} 0 0 ${100000 - cpuBusy} 0 0 0 0
@@meminfo
MemTotal: 16000000 kB
MemAvailable: 8000000 kB
@@loadavg
0.50 0.40 0.30 1/100 1
@@mounts
/dev/sda1 / ext4 rw 0 0
@@df
Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/sda1 100000000 40000000 60000000 40% /
@@end
`

class FakeTransport implements Transport {
  static running = 0
  static maxRunning = 0
  static starts: { host: string; at: number }[] = []
  readonly measureRtt = true
  execs = 0
  closes = 0
  closeDelayMs = 0
  fail: 'auth' | 'offline' | null = null
  busy = 1000
  readonly name: string
  private readonly clock: Clock
  constructor(name: string, clock: Clock) {
    this.name = name
    this.clock = clock
  }
  async exec(script: string): Promise<ExecResult> {
    this.execs++
    FakeTransport.starts.push({ host: this.name, at: this.clock.t })
    FakeTransport.running++
    FakeTransport.maxRunning = Math.max(FakeTransport.maxRunning, FakeTransport.running)
    await this.clock.sleep(1500)
    FakeTransport.running--
    if (this.fail === 'auth') return { code: 255, stdout: '', stderr: `${this.name}: Permission denied (publickey).`, timedOut: false, ms: 400, missing: false }
    if (this.fail === 'offline') return { code: 255, stdout: '', stderr: `ssh: connect to host ${this.name} port 22: Connection refused`, timedOut: false, ms: 400, missing: false }
    if (script.includes('FMT=ps')) return { code: 0, stdout: 'FMT=ps\n  10 12.0 4096 node\n', stderr: '', timedOut: false, ms: 120, missing: false }
    assert.ok(script.includes('@@%s') && script.includes('s end'), 'one combined script per tick')
    this.busy += 2000
    return { code: 0, stdout: LINUX_TICK(this.busy), stderr: '', timedOut: false, ms: 400, missing: false }
  }
  async close(): Promise<void> {
    this.closes++
    if (this.closeDelayMs > 0) await new Promise((r) => setTimeout(r, this.closeDelayMs))
  }
}

class FakeLocal implements LocalCollector {
  readonly os = 'linux' as const
  samples = 0
  powerChecks = 0
  resets = 0
  rediscovers = 0
  source: PowerSource = 'ac'
  cpu = 10
  sampleDelayMs = 0
  lastOpts: SampleOptions[] = []
  private readonly clock: Clock
  constructor(clock: Clock) {
    this.clock = clock
  }
  async sample(o: SampleOptions): Promise<LocalSample> {
    this.samples++
    this.lastOpts.push({ ...o })
    if (this.sampleDelayMs > 0) await this.clock.sleep(this.sampleDelayMs)
    return {
      metrics: metrics({ at: this.clock.t, cpu: this.cpu }),
      info: { osLabel: 'Ubuntu 24.04', cpuModel: 'Test', cores: 2, hostname: 'umac' },
      caps: { ...defaultCaps('local'), os: 'linux' },
      power: { source: this.source, pct: this.source === 'ac' ? null : 50 },
      nics: []
    }
  }
  async readPowerOnly(): Promise<{ source: PowerSource; pct: number | null }> {
    this.powerChecks++
    return { source: this.source, pct: this.source === 'ac' ? null : 50 }
  }
  async procs() {
    return [{ pid: 1, name: 'init', cpu: 0, rssMiB: 10, cmd: '/sbin/init' }]
  }
  resetDeltas(): void {
    this.resets++
  }
  async rediscover(): Promise<void> {
    this.rediscovers++
  }
  async close(): Promise<void> {}
}

interface World {
  clock: Clock
  engine: Engine
  local: FakeLocal
  transports: Map<string, FakeTransport>
  posts: { event: string; payload: SnapshotDelta; at: number }[]
  notes: { title: string; body: string }[]
  sb: { id: string; visible: boolean; text?: string; tone?: string }[]
  storage: Map<string, unknown>
  settings: Map<string, unknown>
  logs: string[]
}

function ws(id: string, hostId: string | null, state = 'inactive'): WorkspaceRow {
  return { id, name: id, branch: 'main', hostId, status: { state, terminalCount: state === 'inactive' ? 0 : 1 } }
}

async function world(
  o: {
    workspaces?: WorkspaceRow[]
    storage?: Record<string, unknown>
    settings?: Record<string, unknown>
    settingsSetFails?: boolean
    onSettingsSet?: (engine: Engine, key: string, value: unknown) => void
    statusBar?: boolean
    wslDistros?: string[]
    orcaDiscovery?: OrcaCliDiscovery
    sshConfigAliases?: string[]
    readOrcaFocus?: () => Promise<string | null>
  } = {}
): Promise<World> {
  const clock = new Clock()
  const local = new FakeLocal(clock)
  const transports = new Map<string, FakeTransport>()
  const w = {
    clock,
    local,
    transports,
    posts: [],
    notes: [],
    sb: [],
    storage: new Map(Object.entries(o.storage ?? {})),
    settings: new Map(Object.entries(o.settings ?? {})),
    logs: []
  } as unknown as World
  const deps: Deps = {
    version: '0.1.5',
    now: () => clock.t,
    setTimer: clock.set,
    clearTimer: clock.clear,
    log: (m) => w.logs.push(m),
    storageGet: async (k) => w.storage.get(k) ?? null,
    storageSet: async (k, v) => void w.storage.set(k, JSON.parse(JSON.stringify(v))),
    settingsGet: async (k) => w.settings.get(k),
    settingsSet: async (k, v) => {
      if (o.settingsSetFails) throw new Error('settings read-only')
      w.settings.set(k, v)
      o.onSettingsSet?.(w.engine, k, v)
    },
    listWorkspaces: async () => o.workspaces ?? [],
    listAgents: async () => [{ terminalId: 't1', title: 'build', agent: 'claude', state: 'working', stateStartedAt: clock.t - 60_000 }],
    focusedWorkspace: async () => null,
    notify: async (title, body) => void w.notes.push({ title, body }),
    statusBarUpdate: async (item) => {
      w.sb.push(item)
      return o.statusBar ?? true
    },
    post: (event, payload) => void w.posts.push({ event, payload: payload as SnapshotDelta, at: clock.t }),
    local: async () => local,
    wslDistros: async () => o.wslDistros ?? [],
    orcaDiscovery: async () => o.orcaDiscovery ?? { localName: null, environments: [], sshHosts: [] },
    sshConfigAliases: async () => o.sshConfigAliases ?? [],
    ...(o.readOrcaFocus ? { readOrcaFocus: o.readOrcaFocus } : {}),
    remote: (target) => {
      const name = target.kind === 'ssh' ? target.dest : target.distro
      const t = new FakeTransport(name, clock)
      transports.set(name, t)
      return new RemoteCollector(t)
    },
    basic: async () => ({ ok: true, ms: 42, reading: { cores: 32, metrics: metrics({ cpu: null, at: clock.t, load: [7, 7, 7], temps: [], disks: [] }) } })
  }
  w.engine = new Engine(deps)
  await w.engine.start()
  return w
}

const fleetWorkspaces = (n: number) => Array.from({ length: n }, (_, i) => ws(`w${i}`, `ssh:node-${String(i).padStart(2, '0')}`))

function resetCounters(): void {
  FakeTransport.running = 0
  FakeTransport.maxRunning = 0
  FakeTransport.starts = []
}

// ---------------------------------------------------------------------------------------------

test('multi-source discovery: friendly local name, paired Ubuntu dedupe, ~/.ssh/config sole sshCandidates source', async () => {
  resetCounters()
  const w = await world({
    workspaces: [
      ws('a', null, 'active'),
      ws('b', 'runtime:env-uuid-ubuntu'),
      ws('c', 'runtime:Ubuntu'),
      ws('d', 'ssh:prod')
    ],
    orcaDiscovery: {
      localName: 'MacPro',
      environments: [{ id: 'env-uuid-ubuntu', name: 'Ubuntu' }],
      sshHosts: [{ id: 'ssh-1739991234567-k4m9x2', name: 'extra-box' }]
    },
    sshConfigAliases: ['ubuntu', 'lab-server', 'github.com']
  })
  w.engine.panelEnter('p1')
  await w.clock.advance(3000)
  const s = w.engine.snapshot()
  // Only local + paired Ubuntu (deduped!) + workspace ssh:prod — NOT unbound ~/.ssh/config entries
  assert.deepEqual(
    s.hosts.map((h) => [h.id, h.kind, h.name]),
    [
      ['local', 'local', 'MacPro'],
      ['runtime:env-uuid-ubuntu', 'paired', 'Ubuntu'],
      ['ssh:prod', 'ssh', 'prod']
    ]
  )
  // Friendly local name survives local sample hostname ('umac')
  assert.equal(s.hosts[0].name, 'MacPro')
  // Both runtime:env-uuid-ubuntu and runtime:Ubuntu workspaces attach to the single canonical paired host
  const ubuntu = s.hosts.find((h) => h.id === 'runtime:env-uuid-ubuntu')!
  assert.equal(ubuntu.workspaces.length, 2)
  assert.equal(ubuntu.status, 'basic')
  assert.equal(ubuntu.metrics?.rttMs, 42, 'RTT captured from basic-mode Orca CLI duration')
  assert.equal(ubuntu.metrics?.cpu, null)
  // ~/.ssh/config is the sole source of sshCandidates; opaque Orca SSH target IDs never enter sshCandidates
  assert.deepEqual(s.sshCandidates, ['ubuntu', 'lab-server'])
  assert.equal(s.sshCandidates.includes('ssh-1739991234567-k4m9x2'), false)
  assert.equal(s.sshCandidates.includes('extra-box'), false)

  // Binding SSH override upgrades paired Ubuntu immediately to full SSH telemetry
  const expectedSshTransport = process.platform === 'win32' ? 'ssh-direct' : 'ssh-controlmaster'
  assert.equal(ubuntu.caps.transport, 'orca-basic')
  await w.engine.setPref('hosts.overrides', { 'runtime:env-uuid-ubuntu': { sshHost: 'ubuntu' } })
  await w.clock.advance(3000)
  const upgraded = w.engine.snapshot().hosts.find((h) => h.id === 'runtime:env-uuid-ubuntu')!
  assert.equal(upgraded.status, 'full')
  assert.equal(upgraded.sshHost, 'ubuntu')
  assert.equal(upgraded.caps.transport, expectedSshTransport)
  assert.ok(w.transports.has('ubuntu'))
  await w.engine.stop()
})

test('paired host caps.transport transitions between orca-basic and ssh across bind, testHost and revert to basic', async () => {
  resetCounters()
  const expectedSshTransport = process.platform === 'win32' ? 'ssh-direct' : 'ssh-controlmaster'
  const w = await world({
    orcaDiscovery: {
      localName: 'MacPro',
      environments: [{ id: 'env-paired-01', name: 'Ubuntu' }],
      sshHosts: []
    },
    sshConfigAliases: ['ubuntu']
  })
  w.engine.panelEnter('p1')
  await w.clock.advance(3000)

  // Initial basic mode
  const initial = w.engine.snapshot().hosts.find((h) => h.id === 'runtime:env-paired-01')!
  assert.equal(initial.kind, 'paired')
  assert.equal(initial.status, 'basic')
  assert.equal(initial.caps.transport, 'orca-basic')

  // Bind SSH alias -> upgrades to full with SSH transport
  await w.engine.setPref('hosts.overrides', { 'runtime:env-paired-01': { sshHost: 'ubuntu' } })
  await w.clock.advance(3000)
  const bound = w.engine.snapshot().hosts.find((h) => h.id === 'runtime:env-paired-01')!
  assert.equal(bound.status, 'full')
  assert.equal(bound.sshHost, 'ubuntu')
  assert.equal(bound.caps.transport, expectedSshTransport)

  // Explicit testHost preserves SSH transport
  const testPromise = w.engine.testHost('runtime:env-paired-01')
  await w.clock.advance(2000)
  const res = await testPromise
  assert.equal(res.ok, true)
  const tested = w.engine.snapshot().hosts.find((h) => h.id === 'runtime:env-paired-01')!
  assert.equal(tested.status, 'full')
  assert.equal(tested.caps.transport, expectedSshTransport)

  // Revert to basic mode (clear sshHost override) -> restores orca-basic
  await w.engine.setPref('hosts.overrides', {})
  await w.clock.advance(3000)
  const reverted = w.engine.snapshot().hosts.find((h) => h.id === 'runtime:env-paired-01')!
  assert.equal(reverted.status, 'basic')
  assert.equal(reverted.sshHost, null)
  assert.equal(reverted.caps.transport, 'orca-basic')

  await w.engine.stop()
})

test('startup migration: legacy devmon.prefs.v5, v4, v3, v2 and v1 migrate cleanly to devmon.prefs.v6 and sync settings:own', async () => {
  // v5 -> v6: preserves valid v5 user settings (including MacPro runtime:... Ubuntu SSH binding & tempUnit) and defaults alerts.enabled to false
  const legacyV5 = {
    power: { profile: 'eco' },
    view: { overviewDensity: 'compact' },
    metrics: { disk: true, network: true, battery: false },
    statusBar: {
      enabled: true,
      trackMode: 'pin-device',
      pinnedHostId: 'runtime:env-ubuntu',
      fields: { hostName: true, cpu: true, memory: true, disk: false, temp: false, gpu: true, gpuTemp: false }
    },
    hosts: {
      order: ['local', 'runtime:env-ubuntu', 'custom:mybox'],
      pinnedIds: ['custom:mybox'],
      hiddenIds: ['ssh:hidden'],
      overrides: { local: { alias: 'My MacPro' }, 'runtime:env-ubuntu': { sshHost: 'ubuntu' } },
      customSshHosts: [{ id: 'custom:mybox', alias: 'mybox', sshHost: 'u@10.0.0.2' }]
    },
    display: { tempUnit: 'F', chartWindow: '6h' }
  }
  const w5 = await world({
    storage: { 'devmon.prefs.v5': legacyV5 },
    settings: { powerProfile: 'realtime', statusBarEnabled: false }
  })
  assert.equal(w5.engine.prefs.alerts.enabled, false, 'v5 -> v6 initializes alerts.enabled to false')
  assert.equal(w5.engine.prefs.power.profile, 'eco', 'v5 -> v6 preserves valid v5 cadence')
  assert.equal(w5.engine.prefs.view.overviewDensity, 'compact', 'v5 -> v6 preserves valid v5 density')
  assert.deepEqual(w5.engine.prefs.metrics, { disk: true, network: true, battery: false })
  assert.equal(w5.engine.prefs.statusBar.enabled, true)
  assert.equal(w5.engine.prefs.statusBar.trackMode, 'pin-device')
  assert.equal(w5.engine.prefs.statusBar.pinnedHostId, 'runtime:env-ubuntu')
  assert.equal(w5.engine.prefs.statusBar.fields.temp, false)
  assert.equal(w5.engine.prefs.statusBar.fields.gpuTemp, false)
  assert.equal(w5.engine.prefs.statusBar.fields.disk, false)
  assert.equal(w5.engine.prefs.statusBar.fields.gpu, true)
  assert.equal(w5.engine.prefs.display.tempUnit, 'F')
  assert.equal(w5.engine.prefs.display.chartWindow, '6h')
  assert.deepEqual(w5.engine.prefs.hosts.overrides, { local: { alias: 'My MacPro' }, 'runtime:env-ubuntu': { sshHost: 'ubuntu' } })
  assert.deepEqual(w5.storage.get('devmon.prefs.v6'), w5.engine.prefs, 'migrated v5 prefs persisted under devmon.prefs.v6')
  assert.equal(w5.settings.get('powerProfile'), 'eco')
  assert.equal(w5.settings.get('statusBarEnabled'), true)
  await w5.engine.stop()

  const legacyV4 = {
    power: { profile: 'realtime' },
    view: { overviewDensity: 'compact' },
    metrics: { disk: false, network: true, battery: true },
    statusBar: {
      enabled: false,
      trackMode: 'pin-device',
      pinnedHostId: 'custom:mybox',
      fields: { disk: true, temp: true, gpu: true, gpuTemp: true }
    },
    hosts: {
      order: ['local', 'runtime:env-ubuntu', 'custom:mybox'],
      pinnedIds: ['custom:mybox'],
      hiddenIds: ['ssh:hidden'],
      overrides: { local: { alias: 'My MacPro' }, 'runtime:env-ubuntu': { sshHost: 'ubuntu' } },
      customSshHosts: [{ id: 'custom:mybox', alias: 'mybox', sshHost: 'u@10.0.0.2' }]
    },
    display: { tempUnit: 'F', chartWindow: '6h' }
  }
  const w4 = await world({
    storage: { 'devmon.prefs.v4': legacyV4 },
    settings: { powerProfile: 'realtime', statusBarEnabled: false }
  })
  assert.equal(w4.engine.prefs.alerts.enabled, false, 'v4 -> v6 initializes alerts.enabled to false')
  assert.equal(w4.engine.prefs.power.profile, 'smart', 'stale settings:own powerProfile does not overwrite migrated v6 smart')
  assert.equal(w4.engine.prefs.statusBar.enabled, true, 'v6 default enables status bar on legacy migration')
  assert.equal(w4.engine.prefs.view.overviewDensity, 'cards')
  assert.equal(w4.engine.prefs.display.chartWindow, '1h')
  assert.deepEqual(w4.engine.prefs.metrics, { disk: true, network: false, battery: false })
  assert.equal(w4.engine.prefs.statusBar.fields.temp, false, 'v4 -> v6 resets statusBar.fields.temp to false')
  assert.equal(w4.engine.prefs.statusBar.fields.disk, false)
  assert.equal(w4.engine.prefs.statusBar.fields.gpuTemp, false)
  assert.equal(w4.engine.prefs.statusBar.trackMode, 'follow-agent')
  assert.equal(w4.engine.prefs.statusBar.pinnedHostId, 'local')
  assert.equal(w4.engine.prefs.display.tempUnit, 'F')
  assert.deepEqual(w4.engine.prefs.hosts.pinnedIds, ['custom:mybox'])
  assert.deepEqual(w4.engine.prefs.hosts.overrides, { local: { alias: 'My MacPro' }, 'runtime:env-ubuntu': { sshHost: 'ubuntu' } })
  assert.equal(w4.engine.prefs.hosts.customSshHosts.length, 1)
  assert.deepEqual(w4.storage.get('devmon.prefs.v6'), w4.engine.prefs, 'migrated prefs persisted under devmon.prefs.v6')
  assert.equal(w4.settings.get('powerProfile'), 'smart')
  assert.equal(w4.settings.get('statusBarEnabled'), true)
  await w4.engine.stop()

  // Legacy v3 fallback when v6, v5 and v4 are absent
  const w3 = await world({
    storage: { 'devmon.prefs.v3': legacyV4 },
    settings: { powerProfile: 'realtime', statusBarEnabled: false }
  })
  assert.equal(w3.engine.prefs.alerts.enabled, false)
  assert.equal(w3.engine.prefs.power.profile, 'smart')
  assert.equal(w3.engine.prefs.statusBar.fields.temp, false)
  assert.equal(w3.engine.prefs.display.tempUnit, 'F')
  assert.deepEqual(w3.engine.prefs.hosts.overrides, { local: { alias: 'My MacPro' }, 'runtime:env-ubuntu': { sshHost: 'ubuntu' } })
  await w3.engine.stop()

  // Legacy v2 fallback when v6, v5, v4 and v3 are absent
  const w2 = await world({
    storage: { 'devmon.prefs.v2': legacyV4 },
    settings: { powerProfile: 'realtime', statusBarEnabled: false }
  })
  assert.equal(w2.engine.prefs.alerts.enabled, false)
  assert.equal(w2.engine.prefs.power.profile, 'smart')
  assert.equal(w2.engine.prefs.display.tempUnit, 'F')
  assert.equal(w2.engine.prefs.statusBar.fields.temp, false)
  assert.equal(w2.engine.prefs.statusBar.fields.disk, false)
  assert.equal(w2.engine.prefs.metrics.disk, true)
  await w2.engine.stop()

  // Legacy v1 fallback when v6, v5, v4, v3, v2 are absent + read-only settings:own
  const ro = await world({
    storage: { 'devmon.prefs.v1': legacyV4 },
    settings: { powerProfile: 'realtime', statusBarEnabled: false },
    settingsSetFails: true
  })
  assert.equal(ro.engine.prefs.alerts.enabled, false)
  assert.equal(ro.engine.prefs.power.profile, 'smart')
  assert.equal(ro.engine.prefs.statusBar.enabled, true)
  assert.equal(ro.engine.prefs.display.tempUnit, 'F')
  assert.equal(ro.engine.prefs.display.chartWindow, '1h')
  assert.equal(ro.engine.prefs.statusBar.fields.temp, false)
  assert.equal(ro.engine.prefs.statusBar.fields.disk, false)
  await ro.engine.stop()
})

test('paired runtime overrides fall back to legacy runtime:<envName> for both alias and SSH binding', async () => {
  resetCounters()
  const w = await world({
    storage: {
      'devmon.prefs.v6': {
        hosts: {
          overrides: {
            'runtime:Ubuntu': { alias: 'Ubuntu Lab', sshHost: 'ubuntu-ssh' }
          }
        }
      }
    },
    orcaDiscovery: {
      localName: 'MacPro',
      environments: [{ id: 'env-uuid-ubuntu', name: 'Ubuntu' }],
      sshHosts: []
    }
  })
  w.engine.panelEnter('p1')
  await w.clock.advance(3000)
  const snap = w.engine.snapshot()
  const ubuntu = snap.hosts.find((h) => h.id === 'runtime:env-uuid-ubuntu')!
  assert.equal(w.engine.aliasOf(ubuntu), 'Ubuntu Lab', 'aliasOf falls back to runtime:<envName>')
  assert.equal(ubuntu.status, 'full', 'bindTransport upgrades paired host via runtime:<envName> sshHost')
  assert.equal(ubuntu.sshHost, 'ubuntu-ssh')
  assert.ok(w.transports.has('ubuntu-ssh'))
  await w.engine.stop()
})

test('canonicalHostId decodes percent-encoded runtime names safely without throwing on malformed escapes', async () => {
  resetCounters()
  const w = await world({
    workspaces: [
      ws('w-encoded', 'runtime:GPU%20Box'),
      ws('w-bad-pct', 'runtime:bad%E0%A4%A'),
      ws('w-eph', 'runtime:env-eph-01'),
      ws('w-wsl', 'runtime:env-wsl-ubuntu')
    ],
    wslDistros: ['Ubuntu-24.04'],
    orcaDiscovery: {
      localName: 'MacPro',
      environments: [{ id: 'env-uuid-gpu', name: 'GPU Box' }],
      sshHosts: [],
      excludedEnvs: [
        { id: 'env-eph-01', name: 'ephemeral-sandbox', reason: 'ephemeral-vm' },
        { id: 'env-wsl-ubuntu', name: 'Ubuntu-24.04', reason: 'wsl' }
      ]
    }
  })
  const snap = w.engine.snapshot()
  const ids = snap.hosts.map((h) => h.id)
  assert.ok(ids.includes('runtime:env-uuid-gpu'))
  assert.equal(ids.includes('runtime:GPU%20Box'), false, 'percent-encoded runtime name collapses to canonical env ID')
  assert.equal(snap.hosts.find((h) => h.id === 'runtime:env-uuid-gpu')?.workspaces.length, 1)
  assert.ok(ids.includes('runtime:bad%E0%A4%A'), 'malformed percent-encoding does not throw')
  assert.equal(ids.includes('runtime:env-eph-01'), false, 'excluded ephemeral-vm environment does not create a host')
  assert.equal(ids.includes('runtime:env-wsl-ubuntu'), false, 'excluded wsl environment does not duplicate native wsl host')
  assert.equal(snap.hosts.find((h) => h.id === 'wsl:Ubuntu-24.04')?.workspaces.length, 1)
  await w.engine.stop()
})

test('discovery: this machine, SSH hosts of workspaces and paired servers in basic mode', async () => {
  resetCounters()
  const w = await world({ workspaces: [ws('a', null, 'active'), ws('b', 'ssh:prod'), ws('c', 'runtime:gpu-box'), ws('d', 'ssh:prod')] })
  assert.equal(w.engine.snapshot().hosts.find((h) => h.id === 'ssh:prod')?.status, 'probing', 'remote hosts wait for the panel')
  w.engine.panelEnter('p1')
  await w.clock.advance(3000)
  const s = w.engine.snapshot()
  assert.deepEqual(s.hosts.map((h) => [h.id, h.kind]), [['local', 'local'], ['ssh:prod', 'ssh'], ['runtime:gpu-box', 'paired']])
  const prod = s.hosts.find((h) => h.id === 'ssh:prod')!
  assert.equal(prod.status, 'full')
  assert.equal(prod.sshHost, 'prod', 'an ssh: host binds to its alias')
  assert.equal(prod.metrics?.rttMs, 400, 'RTT estimated from single combined SSH command')
  assert.equal(w.transports.get('prod')!.execs, 1, 'strictly one transport invocation per host per tick')
  assert.equal(prod.workspaces.length, 2)
  const gpu = s.hosts.find((h) => h.id === 'runtime:gpu-box')!
  assert.equal(gpu.status, 'basic')
  assert.equal(gpu.metrics?.cpu, null, 'basic mode has no CPU number')
  assert.equal(s.hosts[0].agents.length, 1, 'agents of the active local workspace')
  assert.equal(s.version, '0.1.5')
  assert.equal(s.repository, 'https://github.com/uiuing/orca-device-monitor')
  await w.engine.stop()
  assert.equal(w.clock.timers.size, 0, 'stop clears every timer')
})

test('large fleet: at most 4 SSH sessions, 150 ms apart, one command per host per tick', async () => {
  resetCounters()
  const w = await world({ workspaces: fleetWorkspaces(32) })
  w.engine.panelEnter('p1')
  await w.clock.advance(6000)
  assert.ok(FakeTransport.maxRunning <= 4, `max concurrent ${FakeTransport.maxRunning}`)
  assert.equal(FakeTransport.maxRunning, 4)
  const starts = FakeTransport.starts.map((s) => s.at).sort((a, b) => a - b)
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 150, 'launches are staggered')
  const perHost = new Map<string, number>()
  for (const s of FakeTransport.starts) perHost.set(s.host, (perHost.get(s.host) ?? 0) + 1)
  assert.ok([...perHost.values()].every((n) => n === 1), 'each host ran exactly one combined command')
  await w.engine.stop()
})

test('large fleet: local 15s, rail hosts 30s, off-rail 60s, overview view 30s', async () => {
  resetCounters()
  const w = await world({ workspaces: fleetWorkspaces(32) })
  w.engine.panelEnter('p1')
  w.engine.setUi({ stageId: 'local', view: 'detail', railIds: ['local', 'ssh:node-00', 'ssh:node-01', 'ssh:node-02'], width: 360 })
  await w.clock.advance(20_000)
  const per = (id: string) => w.engine.snapshot().hosts.find((h) => h.id === id)!.period
  assert.equal(per('local'), 15)
  assert.equal(per('ssh:node-01'), 30)
  assert.equal(per('ssh:node-20'), 60)
  const ledger = w.engine.snapshot().ledger
  assert.deepEqual(
    ledger.filter((r) => r.key === 'rail' || r.key === 'rest').map((r) => [r.key, r.n, r.period]),
    [['rail', 3, 30], ['rest', 29, 60]]
  )
  const before = new Map([...w.transports].map(([k, t]) => [k, t.execs]))
  await w.clock.advance(120_000)
  const ran = (n: string) => w.transports.get(n)!.execs - before.get(n)!
  assert.ok(ran('node-01') >= 3 && ran('node-01') <= 5, `rail ${ran('node-01')}`)
  assert.ok(ran('node-20') >= 1 && ran('node-20') <= 3, `off rail ${ran('node-20')}`)
  w.engine.setUi({ view: 'overview' })
  await w.clock.advance(1000)
  assert.equal(per('ssh:node-20'), 30)
  await w.engine.stop()
})

test('panel closed: remote polling stops unless auto-hottest needs it, then ≥ 60 s', async () => {
  resetCounters()
  const w = await world({ workspaces: fleetWorkspaces(10) })
  w.engine.panelEnter('p1')
  await w.clock.advance(5000)
  w.engine.panelLeave('p1')
  await w.clock.advance(2000)
  assert.equal(w.engine.panelOpen, true, 'a short gap between session requests is not a close')
  await w.clock.advance(1000)
  assert.equal(w.engine.panelOpen, false)
  const execs = () => [...w.transports.values()].reduce((n, t) => n + t.execs, 0)
  const n0 = execs()
  await w.clock.advance(300_000)
  assert.equal(execs(), n0, 'no remote samples with the panel closed and nothing watching')
  assert.equal(w.engine.snapshot().hosts.find((h) => h.id === 'ssh:node-05')!.period, null)
  await w.engine.setPref('statusBar.trackMode', 'auto-hottest')
  await w.clock.advance(1000)
  assert.equal(w.engine.snapshot().hosts.find((h) => h.id === 'ssh:node-05')!.period, 60)
  await w.engine.stop()
})

test('sleep: a wall-clock jump waits 2s grace without premature SSH calls before restaggering', async () => {
  resetCounters()
  const w = await world({ workspaces: fleetWorkspaces(3) })
  w.engine.panelEnter('p1')
  await w.clock.advance(5000)
  const resets = w.local.resets
  const execsBefore = [...w.transports.values()].reduce((n, t) => n + t.execs, 0)
  w.clock.t += 45 * 60_000 // machine slept
  await w.clock.advance(1000)
  assert.ok(w.logs.some((l) => /wall-clock jump/.test(l)))
  assert.ok(w.local.resets > resets, 'local deltas reset')
  assert.equal(w.local.rediscovers, 1, 'local sources rediscovered')
  assert.ok([...w.transports.values()].every((t) => t.closes >= 1), 'SSH connections closed')
  const execsDuringGrace = [...w.transports.values()].reduce((n, t) => n + t.execs, 0)
  assert.equal(execsDuringGrace, execsBefore, 'no premature SSH calls fire during the 2s stabilization grace')
  await w.clock.advance(RESUME_GRACE_MS + 3500)
  const execsAfter = [...w.transports.values()].reduce((n, t) => n + t.execs, 0)
  assert.ok(execsAfter > execsBefore, 'hosts resume polling after the 2s grace window')
  assert.ok(w.engine.snapshot().hosts.every((h) => h.status === 'full'), 'every host healthy again')
  await w.engine.stop()
})

test('Live 5s: returns to Standard 15s 2 minutes after the panel closes, with a notice and a notification', async () => {
  const w = await world()
  w.engine.panelEnter('p1')
  await w.engine.setPref('power.profile', 'realtime')
  assert.equal(w.settings.get('powerProfile'), 'realtime', 'mirrored to Settings page')
  assert.ok(w.engine.snapshot().power.realtimeUntil! > w.clock.t)
  assert.equal(w.engine.cadence().local, 5)
  w.engine.panelLeave('p1')
  await w.clock.advance(2500 + 119_000)
  assert.equal(w.engine.prefs.power.profile, 'realtime')
  await w.clock.advance(2000)
  assert.equal(w.engine.prefs.power.profile, 'smart')
  assert.equal(w.engine.notice?.reason, 'panelClosed')
  assert.equal(w.notes.length, 1)
  assert.equal(w.notes[0].title, 'Device Monitor')
  assert.match(w.notes[0].body, /实时 5s 已自动回落到标准 15s|Live 5s reverted to Standard 15s/)
  assert.equal(w.settings.get('powerProfile'), 'smart')
  assert.equal((w.storage.get('devmon.prefs.v6') as { power: { profile: string } }).power.profile, 'smart')
  await w.engine.stop()
})

test('Live 5s: unplugging or the fixed 5-minute time limit returns to Standard 15s', async () => {
  const w = await world({ storage: { 'devmon.prefs.v6': { power: { profile: 'realtime' } } } })
  w.engine.panelEnter('p1')
  await w.clock.advance(6000)
  w.local.source = 'battery'
  await w.clock.advance(6000)
  assert.equal(w.engine.prefs.power.profile, 'smart')
  assert.equal(w.engine.notice?.reason, 'battery')
  w.local.source = 'ac'
  await w.clock.advance(31_000)
  await w.engine.setPref('power.profile', 'realtime')
  await w.clock.advance(5 * 60_000 + 1000)
  assert.equal(w.engine.prefs.power.profile, 'smart')
  assert.equal(w.engine.notice?.reason, 'timeout')
  assert.equal(w.engine.notice?.minutes, 5)
  await w.engine.stop()
})

test('failures: offline after three misses with backoff; auth failures stop until a manual retry', async () => {
  resetCounters()
  const w = await world({ workspaces: [ws('a', 'ssh:edge'), ws('b', 'ssh:dev')] })
  w.engine.panelEnter('p1')
  await w.clock.advance(3000)
  const edge = w.transports.get('edge')!
  const dev = w.transports.get('dev')!
  edge.fail = 'offline'
  dev.fail = 'auth'
  await w.clock.advance(120_000)
  const view = (id: string) => w.engine.snapshot().hosts.find((h) => h.id === id)!
  assert.equal(view('ssh:edge').status, 'offline')
  assert.match(view('ssh:edge').error ?? '', /Connection refused/)
  assert.equal(view('ssh:edge').metrics, null)
  assert.ok(view('ssh:edge').retryInSec != null)
  assert.equal(view('ssh:dev').status, 'auth')
  const devExecs = dev.execs
  await w.clock.advance(10 * 60_000)
  assert.equal(dev.execs, devExecs, 'no retries against a host that rejects the key')
  const edgeExecs = edge.execs
  assert.ok(edgeExecs < 25, `offline retries back off (${edgeExecs})`)
  dev.fail = null
  w.engine.sampleNow(['ssh:dev'])
  assert.equal(view('ssh:dev').status, 'probing', 'a manual retry shows as probing')
  await w.clock.advance(2000)
  assert.equal(view('ssh:dev').status, 'full')
  await w.engine.stop()
})

test('AlertGate: two critical samples in a row, then ten minutes of cooldown', () => {
  const g = new AlertGate()
  assert.equal(g.observe('h', 'crit', false, 0), false)
  assert.equal(g.observe('h', 'crit', false, 1), true)
  assert.equal(g.observe('h', 'crit', false, 2), false)
  assert.equal(g.observe('h', 'ok', false, 3), false)
  assert.equal(g.observe('x', 'ok', true, 0), true, 'offline alerts at once')
  assert.equal(g.observe('h', 'crit', false, ALERT_COOLDOWN_MS + 5), false)
  assert.equal(g.observe('h', 'crit', false, ALERT_COOLDOWN_MS + 6), true)
})

test('protocol: hello snapshot then coalesced deltas, at most one per second', async () => {
  const w = await world({ workspaces: [ws('a', 'ssh:prod')] })
  w.engine.panelEnter('p1')
  const snap: Snapshot = w.engine.snapshot()
  assert.equal(snap.panelOpen, true)
  assert.ok(Array.isArray(snap.history.local.t))
  assert.equal(JSON.stringify(snap).length < 256 * 1024, true, 'fits one answer')
  w.posts.length = 0
  await w.clock.advance(65_000)
  const deltas = w.posts.filter((p) => p.event === 'devmon.delta')
  assert.ok(deltas.length >= 3)
  for (let i = 1; i < deltas.length; i++) assert.ok(deltas[i].at - deltas[i - 1].at >= 1000 || deltas[i].payload.prefs || deltas[i].payload.diag, 'rate limited')
  const seqs = deltas.map((d) => d.payload.seq)
  assert.deepEqual(seqs, seqs.slice().sort((a, b) => a - b), 'sequence numbers rise')
  const pts = deltas.flatMap((d) => d.payload.points.local?.t ?? [])
  assert.equal(new Set(pts).size, pts.length, 'no history point is sent twice')
  assert.ok(deltas.every((d) => JSON.stringify(d.payload).length < 256 * 1024))
  // diagnostics are collected only while a section is open in detail view
  w.engine.setUi({ view: 'detail', stageId: 'local', diag: { hostId: 'local', kind: 'procs' } })
  await w.clock.advance(1500)
  assert.equal(w.engine.diag?.procs?.length, 1)
  w.engine.setUi({ view: 'overview' })
  assert.equal(w.engine.diag, null, 'leaving detail view stops diagnostics immediately')
  w.engine.panelLeave('p1')
  await w.clock.advance(5000)
  const after = w.posts.length
  await w.clock.advance(60_000)
  assert.equal(w.posts.length, after, 'nothing is posted with no panel open')
  await w.engine.stop()
})

test('status bar: single right-aligned item, unchanged updates skipped, Web clients skipped', async () => {
  const w = await world()
  await w.clock.advance(4000)
  const ids = new Set(w.sb.map((s) => s.id))
  assert.deepEqual([...ids], ['devmon-summary'])
  assert.ok(w.sb.every((s) => s.id === 'devmon-summary'))
  await w.engine.setPref('statusBar.enabled', false)
  await w.clock.advance(1000)
  assert.equal(w.sb.at(-1)?.visible, false)
  await w.engine.stop()

  const web = await world({ statusBar: false })
  await web.clock.advance(10_000)
  assert.equal(web.sb.length, 1, 'one refused update and nothing more')
  assert.equal(web.engine.statusBarSupported, false)
  assert.ok(web.logs.some((l) => /status bar not available/.test(l)))
  await web.engine.stop()
})

test('status bar click: always toggles sidebar and hands tracked device to panel', async () => {
  resetCounters()
  const w = await world({ workspaces: [ws('a', 'ssh:prod'), ws('b', 'ssh:db')] })
  w.engine.panelEnter('p1')
  await w.clock.advance(4000)
  w.engine.panelLeave('p1')
  await w.clock.advance(3000)
  await w.engine.setPref('statusBar.trackMode', 'pin-device')
  await w.engine.setPref('statusBar.pinnedHostId', 'ssh:prod')
  assert.equal(await w.engine.statusBarClick(), 'toggle')
  assert.equal(w.engine.snapshot().stageId, 'ssh:prod', 'the panel opens on the tracked device')
  await w.engine.stop()
})

test('history ring: six hours (21600s) and 1500-point fixed cap', () => {
  assert.equal(HISTORY_MS, 21_600_000)
  assert.equal(RING_CAP, 1500)
  const r = new Ring()
  for (let i = 0; i < 2000; i++) r.push({ t: i * 15_000, cpu: 1, mem: 1, gpu: null, net: null })
  assert.ok(r.size <= RING_CAP)
  const all = r.all()
  assert.ok(all[all.length - 1].t - all[0].t <= HISTORY_MS)
  assert.equal(r.since(all[all.length - 2].t).length, 1)
})

test('panel unmount lifecycle: explicit bye and lease expiration both revert Live mode on schedule', async () => {
  const w1 = await world()
  w1.engine.panelHeartbeat('p1', SESSION_LEASE_MS)
  await w1.engine.setPref('power.profile', 'realtime')
  assert.equal(w1.engine.panelOpen, true)
  w1.engine.panelBye('p1')
  assert.equal(w1.engine.panelOpen, false)
  await w1.clock.advance(119_000)
  assert.equal(w1.engine.prefs.power.profile, 'realtime')
  await w1.clock.advance(2000)
  assert.equal(w1.engine.prefs.power.profile, 'smart')
  assert.equal(w1.engine.notice?.reason, 'panelClosed')
  await w1.engine.stop()

  const w2 = await world()
  w2.engine.panelHeartbeat('p2', SESSION_LEASE_MS)
  await w2.engine.setPref('power.profile', 'realtime')
  assert.equal(w2.engine.panelOpen, true)
  await w2.clock.advance(SESSION_LEASE_MS - 1000)
  w2.engine.panelHeartbeat('p2', SESSION_LEASE_MS)
  assert.equal(w2.engine.panelOpen, true)
  await w2.clock.advance(SESSION_LEASE_MS + PANEL_GRACE_MS + 100)
  assert.equal(w2.engine.panelOpen, false)
  await w2.clock.advance(120_000 + 1000)
  assert.equal(w2.engine.prefs.power.profile, 'smart')
  assert.equal(w2.engine.notice?.reason, 'panelClosed')
  await w2.engine.stop()
})

test('locale confirmation: unconfirmed fallback does not pollute persisted locale', async () => {
  const w = await world({ storage: { 'devmon.locale.v1': 'zh-CN' } })
  assert.equal(w.engine.locale, 'zh-CN')
  w.engine.setLocale('en-US', false)
  assert.equal(w.engine.locale, 'zh-CN', 'unconfirmed pre-hello fallback ignored')
  assert.equal(w.storage.get('devmon.locale.v1'), 'zh-CN')
  w.engine.setLocale('en-US', true)
  assert.equal(w.engine.locale, 'en-US', 'confirmed host locale updates worker')
  assert.equal(w.storage.get('devmon.locale.v1'), 'en-US')
  await w.engine.stop()
})

test('SSH ControlPath stays under 80 bytes with 0700 private dir, parallel stop and cleanup', async () => {
  const longRuntime = '/var/folders/very/deeply/nested/macos/temporary/runtime/directory/path/exceeding/limit'
  const dir = createControlDir(longRuntime)
  try {
    const t = new SshTransport('user@production-cluster-node-with-very-long-hostname.example.com', true, dir)
    assert.ok(Buffer.byteLength(t.controlPath) < CONTROL_PATH_MAX_BYTES, `controlPath too long: ${t.controlPath}`)
    const mode = statSync(dirname(t.controlPath)).mode & 0o777
    assert.equal(mode, 0o700)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  resetCounters()
  const w = await world({ workspaces: fleetWorkspaces(4) })
  const sock = new SshTransport('prod-a', true)
  const sessionDir = dirname(sock.controlPath)
  assert.ok(existsSync(sessionDir))
  assert.equal(statSync(sessionDir).mode & 0o777, 0o700)
  assert.ok(Buffer.byteLength(sock.controlPath) < CONTROL_PATH_MAX_BYTES)
  for (const t of w.transports.values()) t.closeDelayMs = 150
  const t0 = Date.now()
  await w.engine.stop()
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 450, `parallel close took ${elapsed}ms`)
  assert.equal(existsSync(sessionDir), false, 'private control socket directory removed on stop')
  cleanupControlDir()
})

test('closed-panel remote tracking still detects battery unplug and reverts Live mode', async () => {
  resetCounters()
  const w = await world({ workspaces: [ws('a', 'ssh:prod')] })
  w.engine.panelEnter('p1')
  await w.clock.advance(3000)
  await w.engine.setPref('statusBar.trackMode', 'pin-device')
  await w.engine.setPref('statusBar.pinnedHostId', 'ssh:prod')
  await w.engine.setPref('power.profile', 'realtime')
  w.engine.panelBye('p1')
  assert.equal(w.engine.panelOpen, false)
  const localRow = w.engine.snapshot().ledger.find((r) => r.key === 'local')
  assert.deepEqual(localRow, { key: 'local', period: 30, flag: 'powerOnly' })
  const samplesBefore = w.local.samples
  w.local.source = 'battery'
  await w.clock.advance(31_000)
  assert.ok(w.local.powerChecks >= 1)
  assert.equal(w.local.samples, samplesBefore)
  assert.equal(w.engine.prefs.power.profile, 'smart')
  assert.equal(w.engine.notice?.reason, 'battery')
  await w.engine.stop()
})

test('clean timer teardown on stop clears stagger, lease and delta timers', async () => {
  resetCounters()
  const w = await world({ workspaces: fleetWorkspaces(6) })
  w.engine.panelHeartbeat('p1', SESSION_LEASE_MS)
  await w.clock.advance(100)
  assert.ok(w.clock.timers.size >= 4)
  const samplesAtStop = w.local.samples
  const sbAtStop = w.sb.length
  const postsAtStop = w.posts.length
  const execsAtStop = [...w.transports.values()].reduce((n, t) => n + t.execs, 0)
  await w.engine.stop()
  await w.clock.advance(20_000)
  assert.equal(w.clock.timers.size, 0, 'no timers remain after stop')
  assert.equal(w.local.samples, samplesAtStop)
  assert.equal(w.sb.length, sbAtStop)
  assert.equal(w.posts.length, postsAtStop)
  assert.equal([...w.transports.values()].reduce((n, t) => n + t.execs, 0), execsAtStop)
})

test('first-frame battery protection skips nvidia-smi, desktop Eco keeps GPU active, hybrid Eco pauses GPU, failed one-shot keeps old timestamp', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devmon-bat-'))
  try {
    mkdirSync(join(root, 'proc/sys/kernel'), { recursive: true })
    mkdirSync(join(root, 'proc/net'), { recursive: true })
    mkdirSync(join(root, 'etc'), { recursive: true })
    mkdirSync(join(root, 'sys/class/power_supply/BAT0'), { recursive: true })
    mkdirSync(join(root, 'sys/class/power_supply/AC'), { recursive: true })
    writeFileSync(join(root, 'proc/stat'), 'cpu  100 0 50 800 0 0 0 0\ncpu0 100 0 50 800 0 0 0 0\n')
    writeFileSync(join(root, 'proc/meminfo'), 'MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\n')
    writeFileSync(join(root, 'proc/loadavg'), '0.20 0.20 0.20 1/100 1\n')
    writeFileSync(join(root, 'proc/uptime'), '1200.0 2400.0\n')
    writeFileSync(join(root, 'proc/net/dev'), '')
    writeFileSync(join(root, 'proc/diskstats'), '')
    writeFileSync(join(root, 'proc/mounts'), '')
    writeFileSync(join(root, 'proc/cpuinfo'), 'model name\t: Test CPU\n')
    writeFileSync(join(root, 'proc/sys/kernel/osrelease'), '6.8.0-generic\n')
    writeFileSync(join(root, 'proc/sys/kernel/hostname'), 'laptop\n')
    writeFileSync(join(root, 'etc/os-release'), 'NAME="Ubuntu"\nVERSION_ID="24.04"\n')
    writeFileSync(join(root, 'sys/class/power_supply/BAT0/type'), 'Battery\n')
    writeFileSync(join(root, 'sys/class/power_supply/BAT0/status'), 'Discharging\n')
    writeFileSync(join(root, 'sys/class/power_supply/BAT0/capacity'), '65\n')
    writeFileSync(join(root, 'sys/class/power_supply/AC/type'), 'Mains\n')
    writeFileSync(join(root, 'sys/class/power_supply/AC/online'), '0\n')

    let nvCalls = 0
    const gate = new NvidiaGate(async () => {
      nvCalls++
      return { code: 0, stdout: 'NVIDIA GeForce RTX 4070 Laptop, 40, 2000, 8192, 55, 25, 115\n', stderr: '', timedOut: false, ms: 5, missing: false }
    })
    const local = new LinuxLocal(root, { nvidia: gate, forceNvidia: true })
    const sample = await local.sample({ now: 1000, dgpuAllowed: true, dgpuOnce: false, blockDgpuOnBattery: true, diskMaxAgeSec: 60, panelOpen: true, wantNetwork: false })
    assert.equal(sample.power.source, 'battery')
    assert.equal(nvCalls, 0)
    assert.equal(sample.metrics.gpu?.paused, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  let failNext = false
  let calls = 0
  const gate2 = new NvidiaGate(async () => {
    calls++
    if (failNext) return { code: 1, stdout: '', stderr: 'failed', timedOut: false, ms: 5, missing: false }
    return { code: 0, stdout: 'NVIDIA GeForce RTX 4090, 50, 4000, 24564, 62, 120, 450\n', stderr: '', timedOut: false, ms: 5, missing: false }
  })
  // Desktop (hybrid=false): never paused even when policy says allowed=false (Eco mode).
  const desktopAc = await gate2.read(1000, false, true, false)
  assert.equal(desktopAc?.util, 50)
  assert.equal(desktopAc?.paused, false)
  assert.equal(calls, 1)
  const desktopEco = await gate2.read(2000, false, false, false)
  assert.equal(calls, 2)
  assert.equal(desktopEco?.paused, false)
  assert.equal(desktopEco?.util, 50)

  // Hybrid laptop (hybrid=true): paused when allowed=false; failed one-shot keeps null timestamp.
  const hybridEco = await gate2.read(2500, true, false, false)
  assert.equal(calls, 2)
  assert.equal(hybridEco?.paused, true)
  failNext = true
  const failedShot = await gate2.read(3000, true, false, true)
  assert.equal(calls, 3)
  assert.equal(failedShot?.oneShotAt, null)
  failNext = false
  const okShot = await gate2.read(4000, true, false, true)
  assert.equal(okShot?.oneShotAt, 4000)
})

test('dgpuOnce clicked during an in-flight local sample is not lost', async () => {
  const w = await world()
  w.local.sampleDelayMs = 500
  w.engine.panelEnter('p1')
  await w.clock.advance(100)
  w.engine.requestDgpuOnce()
  await w.clock.advance(1200)
  assert.ok(w.local.lastOpts.some((o) => o.dgpuOnce === true))
  await w.engine.stop()
})

test('follow-agent falls back to host with active agent when no workspace is focused', async () => {
  resetCounters()
  const w = await world({ workspaces: [ws('a', 'ssh:prod', 'working'), ws('b', 'ssh:idle', 'inactive')] })
  assert.equal(w.engine.focusId, 'ssh:prod')
  assert.equal(w.engine.trackedId, 'ssh:prod')
  await w.engine.stop()
})

test('official Orca focus overrides local workspace and active agents, and updates on 5s poll', async () => {
  resetCounters()
  let currentFocus: string | null = 'runtime:env-uuid-ubuntu'
  const w = await world({
    workspaces: [ws('a', 'ssh:prod', 'working')],
    orcaDiscovery: {
      localName: 'MacPro',
      environments: [{ id: 'env-uuid-ubuntu', name: 'Ubuntu' }],
      sshHosts: []
    },
    readOrcaFocus: async () => currentFocus
  })
  assert.equal(w.engine.focusId, 'runtime:env-uuid-ubuntu', 'official profile-state.db focus takes priority')
  assert.equal(w.engine.trackedId, 'runtime:env-uuid-ubuntu')
  currentFocus = 'ssh:prod'
  await w.clock.advance(5500)
  assert.equal(w.engine.focusId, 'ssh:prod', '5s mtime-cached focus check updates focusId')
  assert.equal(w.engine.trackedId, 'ssh:prod')
  await w.engine.stop()
})

test('remote concurrency cap covers testHost and remote collectDiag; aborted exec does not spawn', async () => {
  resetCounters()
  const w = await world({ workspaces: fleetWorkspaces(8) })
  w.engine.panelEnter('p1')
  w.engine.setUi({ view: 'detail', stageId: 'ssh:node-00', diag: { hostId: 'ssh:node-00', kind: 'procs' } })
  const testP = w.engine.testHost('ssh:node-01')
  await w.clock.advance(5000)
  const testRes = await testP
  assert.equal(testRes.ok, true)
  assert.ok(FakeTransport.maxRunning <= 4)

  const ac = new AbortController()
  ac.abort()
  const res = await run('sh', ['-c', 'sleep 10'], { timeoutMs: 5000, signal: ac.signal })
  assert.equal(res.code, null)
  assert.equal(liveChildren(), 0)
  await w.engine.stop()
})

function countObjectNodes(root: unknown): number {
  const seen = new WeakSet<object>()
  let count = 0
  const walk = (v: unknown): void => {
    if (v === null || typeof v !== 'object') return
    if (seen.has(v)) return
    seen.add(v)
    count++
    if (Array.isArray(v)) {
      for (const item of v) walk(item)
    } else {
      for (const val of Object.values(v)) walk(val)
    }
  }
  walk(root)
  return count
}

test('IPC budget: 32-host full 6h (1500-point) columnar snapshot stays < 5000 objects and < 512 KiB; hostHistory returns full 1500 points', async () => {
  resetCounters()
  const w = await world({ workspaces: fleetWorkspaces(31) })
  assert.equal(w.engine.hosts.size, 32)
  const baseT = w.clock.t - (RING_CAP - 1) * 14_400
  for (const [, h] of w.engine.hosts) {
    h.view.status = 'full'
    h.view.metrics = metrics({
      at: baseT + (RING_CAP - 1) * 14_400,
      cpu: 42.3,
      temps: [
        { src: 'cpu', label: 'coretemp Package id 0', c: 55.2 },
        { src: 'disk', label: 'nvme Composite', c: 36.1 }
      ]
    })
    for (let i = 0; i < RING_CAP; i++) {
      h.ring.push({
        t: baseT + i * 14_400,
        cpu: 20 + (i % 60),
        mem: 40 + (i % 25),
        gpu: i % 2 === 0 ? 35 : null,
        net: 1024 * (10 + (i % 50))
      })
    }
    assert.equal(h.ring.size, RING_CAP)
  }

  const snap = w.engine.snapshot()
  const snapObjects = countObjectNodes(snap)
  const snapBytes = Buffer.byteLength(JSON.stringify(snap), 'utf8')
  assert.ok(snapObjects < 5000, `32-host snapshot object nodes ${snapObjects} must be < 5000`)
  assert.ok(snapBytes < 512 * 1024, `32-host snapshot bytes ${snapBytes} must be < 512 KiB`)

  // Each downsampled host keeps exact first & last timestamps and <= 120 points for >6 hosts
  const localCols = snap.history.local
  assert.ok(localCols.t.length >= 90 && localCols.t.length <= 120, `downsampled length ${localCols.t.length}`)
  assert.equal(localCols.t[0], baseT, 'preserves first timestamp')
  assert.equal(localCols.t[localCols.t.length - 1], baseT + (RING_CAP - 1) * 14_400, 'preserves last timestamp')

  // On-demand single-host history returns all 1,500 points in columnar format well within IPC budget
  const fullPayload = { hostId: 'local', history: w.engine.hostHistory('local') }
  assert.equal(fullPayload.history.t.length, RING_CAP)
  assert.equal(fullPayload.history.cpu.length, RING_CAP)
  assert.equal(fullPayload.history.t[0], baseT)
  assert.equal(fullPayload.history.t[RING_CAP - 1], baseT + (RING_CAP - 1) * 14_400)
  const fullObjects = countObjectNodes(fullPayload)
  const fullBytes = Buffer.byteLength(JSON.stringify(fullPayload), 'utf8')
  assert.ok(fullObjects < 20, `single-host columnar history uses ${fullObjects} object nodes`)
  assert.ok(fullBytes < 512 * 1024, `single-host 1500-point bytes ${fullBytes} must be < 512 KiB`)
  await w.engine.stop()

  // Small fleet (1-6 hosts) exports up to 300 downsampled points per host
  const small = await world({ workspaces: fleetWorkspaces(3) })
  const lh = small.engine.hosts.get('local')!
  for (let i = 0; i < RING_CAP; i++) {
    lh.ring.push({ t: baseT + i * 14_400, cpu: 30, mem: 50, gpu: null, net: null })
  }
  const smallSnap = small.engine.snapshot()
  assert.equal(smallSnap.history.local.t.length, 300)
  assert.equal(smallSnap.history.local.t[0], baseT)
  assert.equal(smallSnap.history.local.t[299], baseT + (RING_CAP - 1) * 14_400)
  await small.engine.stop()
})

test('devmon.prefs.v5 & v4 migration ignores synchronous re-entrant onSettingsChanged echoes', async () => {
  // v5 -> v6 re-entrant guard check
  let v5ReentrantCalls = 0
  const w5 = await world({
    storage: {
      'devmon.prefs.v5': {
        power: { profile: 'eco' },
        statusBar: { enabled: true },
        hosts: { overrides: { 'runtime:Ubuntu': { sshHost: 'ubuntu' } } },
        display: { tempUnit: 'F', chartWindow: '1h' }
      }
    },
    settings: { powerProfile: 'realtime', statusBarEnabled: false },
    onSettingsSet: (engine) => {
      v5ReentrantCalls++
      void engine.onSettingsChanged()
    }
  })
  await settle()
  assert.ok(v5ReentrantCalls >= 2, 're-entrant onSettingsChanged fired during v5 -> v6 migration writes')
  assert.equal(w5.engine.prefs.alerts.enabled, false)
  assert.equal(w5.engine.prefs.power.profile, 'eco', 'migrated v5 power.profile is not overwritten by re-entrant echo')
  assert.equal(w5.engine.prefs.statusBar.enabled, true, 'migrated v5 statusBar.enabled is not overwritten by stale echo')
  assert.equal(w5.engine.prefs.display.tempUnit, 'F')
  assert.deepEqual(w5.engine.prefs.hosts.overrides, { 'runtime:Ubuntu': { sshHost: 'ubuntu' } })
  await w5.engine.stop()

  const realV1Fixture = {
    power: { profile: 'realtime', realtimeAutoRevertMin: 10 },
    statusBar: {
      enabled: false,
      density: 'compact',
      trackMode: 'pin-device',
      pinnedHostId: 'custom:db-box',
      clickAction: 'open-cockpit',
      fields: { hostName: true, cpu: true, memory: true, disk: false, temp: true, gpu: true }
    },
    thresholds: { cpu: [60, 80], memory: [70, 85], disk: [75, 90] },
    alerts: { enabled: true, cooldownMin: 5 },
    hosts: {
      order: ['local', 'custom:db-box'],
      pinnedIds: ['custom:db-box'],
      hiddenIds: ['ssh:legacy-hidden'],
      overrides: { local: { alias: 'Workstation' }, 'runtime:Ubuntu': { sshHost: 'ubuntu' } },
      customHosts: [{ id: 'custom:db-box', alias: 'db-box', sshHost: 'ops@10.0.1.5' }]
    },
    display: { tempUnit: 'F', chartWindowSec: 600 }
  }

  let reentrantCalls = 0
  const w = await world({
    storage: { 'devmon.prefs.v4': realV1Fixture },
    settings: { powerProfile: 'realtime', statusBarEnabled: false },
    onSettingsSet: (engine) => {
      // Simulate Orca synchronously firing onDidChange after the first setting write
      // while the second setting in settings:own still holds the stale pre-migration value.
      reentrantCalls++
      void engine.onSettingsChanged()
    }
  })
  await settle()

  assert.ok(reentrantCalls >= 2, 're-entrant onSettingsChanged fired during migration writes')
  assert.equal(w.engine.prefs.alerts.enabled, false, 'legacy alerts.enabled=true resets to v6 default false')
  assert.equal(w.engine.prefs.power.profile, 'smart', 'migrated power.profile is not overwritten by re-entrant echo')
  assert.equal(w.engine.prefs.statusBar.enabled, true, 'migrated statusBar.enabled is not overwritten by stale echo')
  assert.equal(w.settings.get('powerProfile'), 'smart')
  assert.equal(w.settings.get('statusBarEnabled'), true)
  assert.equal(w.engine.prefs.display.tempUnit, 'F', 'v4 tempUnit preserved')
  assert.equal(w.engine.prefs.display.chartWindow, '1h', 'v6 chartWindow default applied')
  assert.deepEqual(w.engine.prefs.metrics, { disk: true, network: false, battery: false })
  assert.equal(w.engine.prefs.statusBar.fields.temp, false, 'v6 default resets temp to false')
  assert.equal(w.engine.prefs.statusBar.fields.disk, false)
  assert.equal(w.engine.prefs.statusBar.fields.gpuTemp, false)
  assert.deepEqual(w.engine.prefs.hosts.pinnedIds, ['custom:db-box'])
  assert.deepEqual(w.engine.prefs.hosts.hiddenIds, ['ssh:legacy-hidden'])
  assert.deepEqual(w.engine.prefs.hosts.overrides, { local: { alias: 'Workstation' }, 'runtime:Ubuntu': { sshHost: 'ubuntu' } })
  assert.deepEqual(w.engine.prefs.hosts.customSshHosts, [{ id: 'custom:db-box', alias: 'db-box', sshHost: 'ops@10.0.1.5' }])

  // After migration finishes, legitimate user setting changes still apply normally
  w.settings.set('powerProfile', 'eco')
  await w.engine.onSettingsChanged()
  assert.equal(w.engine.prefs.power.profile, 'eco', 'subsequent user settings change applies cleanly')
  await w.engine.stop()
})

test('LinuxLocal Intel DRM: multi-tile i915, legacy gt_rc6_residency_ms, xe driver & resetDeltas', async () => {
  const mkBase = (root: string) => {
    mkdirSync(join(root, 'proc/sys/kernel'), { recursive: true })
    mkdirSync(join(root, 'proc/net'), { recursive: true })
    mkdirSync(join(root, 'etc'), { recursive: true })
    writeFileSync(join(root, 'proc/stat'), 'cpu  100 0 50 800 0 0 0 0\ncpu0 100 0 50 800 0 0 0 0\n')
    writeFileSync(join(root, 'proc/meminfo'), 'MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\n')
    writeFileSync(join(root, 'proc/loadavg'), '0.20 0.20 0.20 1/100 1\n')
    writeFileSync(join(root, 'proc/uptime'), '1200.0 2400.0\n')
    writeFileSync(join(root, 'proc/net/dev'), '')
    writeFileSync(join(root, 'proc/diskstats'), '')
    writeFileSync(join(root, 'proc/mounts'), '')
    writeFileSync(join(root, 'proc/cpuinfo'), 'model name\t: Intel Core Ultra 7\n')
    writeFileSync(join(root, 'proc/sys/kernel/osrelease'), '6.14.0-generic\n')
    writeFileSync(join(root, 'proc/sys/kernel/hostname'), 'ubuntu\n')
    writeFileSync(join(root, 'etc/os-release'), 'NAME="Ubuntu"\nVERSION_ID="24.04"\n')
  }
  const opts = (now: number) => ({ now, dgpuAllowed: true, dgpuOnce: false, blockDgpuOnBattery: true, diskMaxAgeSec: 60, panelOpen: true, wantNetwork: false })

  // 1. Multi-tile i915 (gt0 active, gt1 idle) + resetDeltas + wraparound
  const r1 = mkdtempSync(join(tmpdir(), 'devmon-i915-'))
  try {
    mkBase(r1)
    mkdirSync(join(r1, 'sys/class/drm/card0/device'), { recursive: true })
    mkdirSync(join(r1, 'sys/class/drm/card0/gt/gt0'), { recursive: true })
    mkdirSync(join(r1, 'sys/class/drm/card0/gt/gt1'), { recursive: true })
    writeFileSync(join(r1, 'sys/class/drm/card0/device/vendor'), '0x8086\n')
    writeFileSync(join(r1, 'sys/class/drm/card0/gt/gt0/rc6_residency_ms'), '10000\n')
    writeFileSync(join(r1, 'sys/class/drm/card0/gt/gt1/rc6_residency_ms'), '50000\n')
    writeFileSync(join(r1, 'sys/class/drm/card0/gt/gt0/rps_act_freq_mhz'), '2250\n')
    writeFileSync(join(r1, 'sys/class/drm/card0/gt/gt1/rps_act_freq_mhz'), '0\n')

    const local = new LinuxLocal(r1)
    const s1 = await local.sample(opts(1000))
    assert.equal(s1.caps.gpuSource, 'intel-drm')
    assert.equal(s1.metrics.gpu?.kind, 'intel')
    assert.equal(s1.metrics.gpu?.util, null, 'first sample without delay initializes baseline')
    assert.equal(s1.metrics.gpu?.freqMhz, 2250)
    assert.equal(s1.metrics.gpu?.tempC, null)

    // 1000ms later: gt0 slept 300ms (70% busy), gt1 slept 1000ms (0% busy) -> max = 70%
    writeFileSync(join(r1, 'sys/class/drm/card0/gt/gt0/rc6_residency_ms'), '10300\n')
    writeFileSync(join(r1, 'sys/class/drm/card0/gt/gt1/rc6_residency_ms'), '51000\n')
    const s2 = await local.sample(opts(2000))
    assert.equal(s2.metrics.gpu?.util, 70)

    // resetDeltas clears rc6 baseline so next sample returns util=null rather than spanning gap
    local.resetDeltas()
    writeFileSync(join(r1, 'sys/class/drm/card0/gt/gt0/rc6_residency_ms'), '10500\n')
    writeFileSync(join(r1, 'sys/class/drm/card0/gt/gt1/rc6_residency_ms'), '52000\n')
    const s3 = await local.sample(opts(3000))
    assert.equal(s3.metrics.gpu?.util, null)
  } finally {
    rmSync(r1, { recursive: true, force: true })
  }

  // 2. Legacy kernel gt_rc6_residency_ms + gt_act_freq_mhz
  const r2 = mkdtempSync(join(tmpdir(), 'devmon-i915-legacy-'))
  try {
    mkBase(r2)
    mkdirSync(join(r2, 'sys/class/drm/card0/device'), { recursive: true })
    writeFileSync(join(r2, 'sys/class/drm/card0/device/vendor'), '0x8086\n')
    writeFileSync(join(r2, 'sys/class/drm/card0/gt_rc6_residency_ms'), '2000\n')
    writeFileSync(join(r2, 'sys/class/drm/card0/gt_act_freq_mhz'), '1100\n')

    const local = new LinuxLocal(r2)
    await local.sample(opts(1000))
    writeFileSync(join(r2, 'sys/class/drm/card0/gt_rc6_residency_ms'), '2400\n')
    const s2 = await local.sample(opts(2000))
    assert.equal(s2.caps.gpuSource, 'intel-drm')
    assert.equal(s2.metrics.gpu?.util, 60)
    assert.equal(s2.metrics.gpu?.freqMhz, 1100)
  } finally {
    rmSync(r2, { recursive: true, force: true })
  }

  // 3. xe driver device/tile0/gt0/gtidle/idle_residency_ms + freq0/act_freq
  const r3 = mkdtempSync(join(tmpdir(), 'devmon-xe-'))
  try {
    mkBase(r3)
    mkdirSync(join(r3, 'sys/class/drm/card0/device/tile0/gt0/gtidle'), { recursive: true })
    mkdirSync(join(r3, 'sys/class/drm/card0/device/tile0/gt0/freq0'), { recursive: true })
    writeFileSync(join(r3, 'sys/class/drm/card0/device/vendor'), '0x8086\n')
    writeFileSync(join(r3, 'sys/class/drm/card0/device/tile0/gt0/gtidle/idle_residency_ms'), '8000\n')
    writeFileSync(join(r3, 'sys/class/drm/card0/device/tile0/gt0/freq0/act_freq'), '1950\n')

    const local = new LinuxLocal(r3)
    await local.sample(opts(1000))
    writeFileSync(join(r3, 'sys/class/drm/card0/device/tile0/gt0/gtidle/idle_residency_ms'), '8200\n')
    const s2 = await local.sample(opts(2000))
    assert.equal(s2.caps.gpuSource, 'intel-drm')
    assert.equal(s2.metrics.gpu?.util, 80)
    assert.equal(s2.metrics.gpu?.freqMhz, 1950)
  } finally {
    rmSync(r3, { recursive: true, force: true })
  }
})

test('remote SSH RTT deducts remote script execution time (exect/execms/execup), clamps to >= 1ms, handles null remoteExecMs, and refreshes staticInfo on reboot', async () => {
  const clock = new Clock()
  const local = new FakeLocal(clock)
  const scripts: string[] = []
  const responses: { stdout: string; ms: number }[] = [
    // Tick 1: primary Linux @@exect path with 0.3s sleep included (343ms) -> rttMs = 355 - 343 = 12ms, sampleMs = 355 - 300 = 55ms
    {
      ms: 355,
      stdout: `@@uname\nLinux x86_64\n@@osrelease\nNAME="Ubuntu"\nVERSION_ID="26.04"\n@@kver\n6.19.0\n@@hostname\nubuntu-lan\n@@cpuinfo\nmodel name : Intel Core Ultra 7\n@@nproc\n16\n@@stat\ncpu 100 0 100 800 0 0 0 0\n@@stat2\ncpu 200 0 150 900 0 0 0 0\n@@meminfo\nMemTotal: 64000000 kB\nMemAvailable: 50000000 kB\n@@uptime\n5000.00 10000.00\n@@exect\n1798233833.694120000 1798233834.037450000\n@@end\n`
    },
    // Tick 2: steady-state primary Linux @@exect (43ms across second boundary) omits static sections; out.ms=55 -> rttMs=12, sampleMs=55
    {
      ms: 55,
      stdout: `@@uname\nLinux x86_64\n@@stat\ncpu 300 0 200 1200 0 0 0 0\n@@meminfo\nMemTotal: 64000000 kB\nMemAvailable: 49000000 kB\n@@uptime\n5015.00 10100.00\n@@exect\n1798233833.994120000 1798233834.037450000\n@@end\n`
    },
    // Tick 3: clock jitter (execms > out.ms) clamps rttMs to 1ms
    {
      ms: 45,
      stdout: `@@uname\nLinux x86_64\n@@stat\ncpu 400 0 250 1500 0 0 0 0\n@@meminfo\nMemTotal: 64000000 kB\nMemAvailable: 49000000 kB\n@@uptime\n5030.00 10200.00\n@@execms\n50\n@@end\n`
    },
    // Tick 4: BusyBox /proc/uptime execup fallback (40ms) + remote reboot (uptime 12.00 < 5030)
    {
      ms: 53,
      stdout: `@@uname\nLinux x86_64\n@@stat\ncpu 50 0 10 400 0 0 0 0\n@@meminfo\nMemTotal: 64000000 kB\nMemAvailable: 55000000 kB\n@@uptime\n12.00 80.00\n@@execup\n12.00 12.04\n@@end\n`
    },
    // Tick 5: post-reboot automatically requests staticInfo again
    {
      ms: 50,
      stdout: `@@uname\nLinux x86_64\n@@osrelease\nNAME="Ubuntu"\nVERSION_ID="26.10"\n@@kver\n6.20.0\n@@hostname\nubuntu-lan\n@@cpuinfo\nmodel name : Intel Core Ultra 7\n@@nproc\n16\n@@stat\ncpu 150 0 20 800 0 0 0 0\n@@meminfo\nMemTotal: 64000000 kB\nMemAvailable: 55000000 kB\n@@uptime\n27.00 160.00\n@@execms\n38\n@@end\n`
    },
    // Tick 6: missing remote timing (remoteExecMs == null, e.g. Darwin / fallback) -> sampleMs=null, rttMs=out.ms
    {
      ms: 182,
      stdout: `@@uname\nLinux x86_64\n@@stat\ncpu 250 0 30 900 0 0 0 0\n@@meminfo\nMemTotal: 64000000 kB\nMemAvailable: 55000000 kB\n@@uptime\n42.00 240.00\n@@end\n`
    }
  ]

  const transport: Transport = {
    measureRtt: true,
    async exec(script: string): Promise<ExecResult> {
      scripts.push(script)
      const next = responses.shift() ?? responses[0]
      return { code: 0, stdout: next.stdout, stderr: '', timedOut: false, ms: next.ms, missing: false }
    },
    async close() {}
  }

  const engine = new Engine({
    version: '0.1.5',
    now: () => clock.t,
    setTimer: clock.set,
    clearTimer: clock.clear,
    log: () => {},
    storageGet: async () => null,
    storageSet: async () => {},
    settingsGet: async () => undefined,
    settingsSet: async () => {},
    listWorkspaces: async () => [ws('u1', 'ssh:ubuntu-lan')],
    listAgents: async () => [],
    focusedWorkspace: async () => null,
    notify: async () => {},
    statusBarUpdate: async () => true,
    post: () => {},
    local: async () => local,
    wslDistros: async () => [],
    orcaDiscovery: async () => ({ localName: null, environments: [], sshHosts: [] }),
    sshConfigAliases: async () => [],
    remote: () => new RemoteCollector(transport),
    basic: async () => ({ ok: false, message: 'unused' })
  })

  await engine.start()
  engine.panelEnter('p1')
  const host = () => engine.snapshot().hosts.find((h) => h.id === 'ssh:ubuntu-lan')!

  // Tick 1 (@@exect + hadSleep)
  await clock.advance(200)
  assert.equal(scripts.length, 1)
  assert.ok(scripts[0].includes('s osrelease'), 'tick 1 requests staticInfo')
  assert.equal(host().metrics?.rttMs, 12, 'tick 1 deducts @@exect (including 0.3s sleep) without double subtraction')
  assert.equal(host().metrics?.sampleMs, 55, 'tick 1 sampleMs excludes artificial 0.3s sleep')
  assert.equal(host().info?.osLabel, 'Ubuntu 26.04')
  assert.equal(host().info?.cores, 16)

  // Tick 2 (steady-state @@exect)
  engine.sampleNow(['ssh:ubuntu-lan'])
  await clock.advance(200)
  assert.equal(scripts.length, 2)
  assert.ok(!scripts[1].includes('s osrelease'), 'tick 2 skips static host metadata')
  assert.equal(host().metrics?.rttMs, 12, 'steady-state @@exect computes 55 - 43 = 12 ms')
  assert.equal(host().metrics?.sampleMs, 55)
  assert.equal(host().info?.osLabel, 'Ubuntu 26.04', 'cached osLabel preserved on steady-state tick')
  assert.equal(host().info?.cpuModel, 'Intel Core Ultra 7')
  assert.equal(host().info?.hostname, 'ubuntu-lan')

  // Tick 3 (clock jitter lower bound)
  engine.sampleNow(['ssh:ubuntu-lan'])
  await clock.advance(200)
  assert.equal(host().metrics?.rttMs, 1, 'clamped to 1 ms lower bound when remoteExecMs >= out.ms')
  assert.equal(host().metrics?.sampleMs, 45)

  // Tick 4 (execup fallback + remote reboot detected)
  engine.sampleNow(['ssh:ubuntu-lan'])
  await clock.advance(200)
  assert.equal(host().metrics?.rttMs, 13, 'BusyBox execup fallback computes 53 - 40 = 13 ms')
  assert.equal(host().metrics?.sampleMs, 53)

  // Tick 5 (post-reboot refreshes staticInfo)
  engine.sampleNow(['ssh:ubuntu-lan'])
  await clock.advance(200)
  assert.equal(scripts.length, 5)
  assert.ok(scripts[4].includes('s osrelease'), 'post-reboot tick automatically re-queries staticInfo')
  assert.equal(host().info?.osLabel, 'Ubuntu 26.10')
  assert.equal(host().metrics?.rttMs, 12)

  // Tick 6 (remoteExecMs == null fallback)
  engine.sampleNow(['ssh:ubuntu-lan'])
  await clock.advance(200)
  assert.equal(host().metrics?.rttMs, 182, 'without remoteExecMs, rttMs falls back to end-to-end sample duration')
  assert.equal(host().metrics?.sampleMs, null, 'without remoteExecMs, sampleMs stays null so UI does not mislabel total sample as RTT')

  await engine.stop()
})

test('sshTimingTitle: distinguishes deducted RTT + sample duration from fallback total sample duration', () => {
  const prevLocale = panelState.locale
  const makeHost = (rttMs: number | null, sampleMs?: number | null): HostView => ({
    id: 'ssh:box',
    kind: 'ssh',
    name: 'box',
    status: 'full',
    caps: defaultCaps('ssh'),
    info: null,
    metrics: metrics({ rttMs, ...(sampleMs !== undefined ? { sampleMs } : {}) }),
    lastSeen: 1,
    error: null,
    retryInSec: null,
    agents: [],
    workspaces: [],
    period: 15,
    custom: false,
    sshHost: 'box'
  })
  try {
    panelState.locale = 'zh-CN'
    assert.equal(sshTimingTitle(makeHost(12, 55)), 'SSH 往返 12 ms · 采样 55 ms')
    assert.equal(sshTimingTitle(makeHost(182, null)), 'SSH 采样 182 ms')
    assert.equal(sshTimingTitle(makeHost(182)), 'SSH 采样 182 ms')
    assert.equal(sshTimingTitle(makeHost(null, null)), '')

    panelState.locale = 'en-US'
    assert.equal(sshTimingTitle(makeHost(12, 55)), 'SSH RTT 12 ms · Sample 55 ms')
    assert.equal(sshTimingTitle(makeHost(182, null)), 'SSH sample 182 ms')
    assert.equal(sshTimingTitle(makeHost(null, null)), '')
  } finally {
    panelState.locale = prevLocale
  }
})
