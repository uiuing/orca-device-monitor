// Stage 2 overhaul unit tests: JSON config export/import with cross-machine host rebinding,
// Engine.onSettingsChanged zero bounce-back settingsSet guarantee, and multi-GPU Detail rendering.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultPrefs, exportPrefsJson, importPrefsJson, PREFS_KEY, setPath } from '../src/shared/prefs.ts'
import { Engine, type Deps } from '../src/worker/engine.ts'
import type { LocalCollector, LocalSample } from '../src/worker/collectors/local.ts'
import { detailDynInner } from '../src/panel/render.ts'
import { S } from '../src/panel/state.ts'
import type { HostView } from '../src/shared/types.ts'

test('exportPrefsJson & importPrefsJson: cross-machine rebinding via hostname and SSH alias + defensive guards', () => {
  let prefs = defaultPrefs()
  prefs = setPath(prefs, 'display.tempUnit', 'F')
  prefs = setPath(prefs, 'alerts.enabled', true)
  prefs = setPath(prefs, 'statusBar.trackMode', 'pin-device')
  prefs = setPath(prefs, 'statusBar.pinnedHostId', 'runtime:env-old-1')
  prefs.hosts.order = ['local', 'runtime:env-old-1', 'ssh:opaque-old-2', 'custom:lab']
  prefs.hosts.pinnedIds = ['runtime:env-old-1']
  prefs.hosts.hiddenIds = ['ssh:opaque-old-2']
  prefs.hosts.overrides = {
    'runtime:env-old-1': { alias: '训练主节点', sshHost: 'gpu-box' },
    'ssh:opaque-old-2': { alias: '备份机' },
    'runtime:missing-host': { alias: '离线旧机' }
  }
  prefs.hosts.customSshHosts = [{ id: 'custom:lab', alias: 'Lab', sshHost: 'lab.internal' }]

  const machineAHosts = [
    { id: 'local', name: 'MacBook Pro' },
    { id: 'runtime:env-old-1', name: 'ubuntu-gpu', sshHost: 'gpu-box', info: { hostname: 'ubuntu-gpu-01' } },
    { id: 'ssh:opaque-old-2', name: 'backup-server', info: { hostname: 'backup-node' } }
  ]

  const exported = exportPrefsJson(prefs, machineAHosts, 1_750_000_000_000)
  const parsed = JSON.parse(exported) as { schema: string; hostHints: Record<string, unknown> }
  assert.equal(parsed.schema, 'vitals.prefs.v1')
  assert.ok(parsed.hostHints['runtime:env-old-1'])
  assert.equal(parsed.hostHints['local'], undefined)

  // Import onto Machine B where the same physical servers have brand-new opaque IDs!
  const machineBHosts = [
    { id: 'local', name: 'Mac Studio' },
    { id: 'runtime:env-new-999', name: 'ubuntu-gpu', sshHost: 'gpu-box', info: { hostname: 'ubuntu-gpu-01' } },
    { id: 'ssh:opaque-new-888', name: 'other-name', info: { hostname: 'backup-node' } }
  ]
  const res = importPrefsJson(exported, machineBHosts)
  assert.equal(res.ok, true)
  if (!res.ok) return
  assert.equal(res.reboundCount, 2)
  assert.equal(res.prefs.display.tempUnit, 'F')
  assert.equal(res.prefs.alerts.enabled, true)
  assert.equal(res.prefs.statusBar.pinnedHostId, 'runtime:env-new-999')
  assert.deepEqual(res.prefs.hosts.pinnedIds, ['runtime:env-new-999'])
  assert.deepEqual(res.prefs.hosts.hiddenIds, ['ssh:opaque-new-888'])
  assert.deepEqual(res.prefs.hosts.order, ['local', 'runtime:env-new-999', 'ssh:opaque-new-888', 'custom:lab'])
  assert.deepEqual(res.prefs.hosts.overrides['runtime:env-new-999'], { alias: '训练主节点', sshHost: 'gpu-box' })
  assert.deepEqual(res.prefs.hosts.overrides['ssh:opaque-new-888'], { alias: '备份机' })
  // Unmatched override is preserved intact so nothing is silently lost
  assert.deepEqual(res.prefs.hosts.overrides['runtime:missing-host'], { alias: '离线旧机' })

  // Legacy raw prefs JSON (without envelope) also imports cleanly
  const rawRes = importPrefsJson(JSON.stringify({ display: { tempUnit: 'F', chartWindow: '6h' }, metrics: { network: true } }), machineBHosts)
  assert.equal(rawRes.ok, true)
  if (rawRes.ok) {
    assert.equal(rawRes.prefs.display.tempUnit, 'F')
    assert.equal(rawRes.prefs.display.chartWindow, '6h')
    assert.equal(rawRes.prefs.metrics.network, true)
  }

  // Malformed, unrecognized, and oversized payloads are rejected safely
  assert.deepEqual(importPrefsJson('{not valid json', machineBHosts), { ok: false, error: 'invalid_json' })
  assert.deepEqual(importPrefsJson('[]', machineBHosts), { ok: false, error: 'invalid_format' })
  assert.deepEqual(importPrefsJson('{"hello":"world"}', machineBHosts), { ok: false, error: 'invalid_format' })
  assert.deepEqual(importPrefsJson('x'.repeat(600 * 1024), machineBHosts), { ok: false, error: 'too_large' })
})

test('Engine.onSettingsChanged syncs lastSynced values so subsequent unrelated setPref produces 0 settingsSet writes', async () => {
  const settings: Record<string, unknown> = { powerProfile: 'smart', statusBarEnabled: true }
  const storage = new Map<string, unknown>([[PREFS_KEY, defaultPrefs()]])
  const settingsWrites: [string, unknown][] = []

  const localCol: LocalCollector = {
    os: 'darwin',
    async sample(): Promise<LocalSample> {
      return {
        metrics: {
          at: 1000,
          cpu: 10,
          cores: [10],
          cpuSplit: { user: 8, sys: 2, iowait: 0 },
          load: [1, 1, 1],
          mem: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
          temps: [],
          disks: [],
          virtualFiltered: 0,
          gpu: null,
          battery: null,
          net: null,
          io: null,
          rttMs: null,
          uptimeSec: 100
        },
        info: { osLabel: 'macOS', cpuModel: 'Apple M3 Max', cores: 16 },
        caps: {
          os: 'darwin',
          arch: 'arm64',
          hostKind: 'local',
          transport: 'native-local',
          shellFlavor: 'darwin-bsd',
          cgroupQuota: 'none',
          thermalSource: 'none',
          gpuSource: 'none',
          hasBattery: false,
          hasHybridDgpu: false
        },
        power: { source: 'ac', pct: null },
        nics: []
      }
    },
    resetDeltas() {},
    async rediscover() {},
    async procs() {
      return []
    },
    async close() {}
  }

  const deps: Deps = {
    version: '0.1.3',
    now: () => 1000,
    setTimer: () => 1,
    clearTimer: () => undefined,
    log: () => undefined,
    storageGet: async (k) => storage.get(k) ?? null,
    storageSet: async (k, v) => {
      storage.set(k, v)
    },
    settingsGet: async (k) => settings[k],
    settingsSet: async (k, v) => {
      settingsWrites.push([k, v])
      settings[k] = v
    },
    listWorkspaces: async () => [],
    listAgents: async () => [],
    focusedWorkspace: async () => null,
    notify: async () => undefined,
    statusBarUpdate: async () => true,
    post: () => undefined,
    local: async () => localCol,
    wslDistros: async () => [],
    remote: () => {
      throw new Error('unused')
    },
    basic: async () => ({ ok: false, message: 'unused' })
  }

  const engine = new Engine(deps)
  await engine.start()
  settingsWrites.length = 0

  // External Orca Settings page flips powerProfile to eco
  settings.powerProfile = 'eco'
  await engine.onSettingsChanged()
  assert.equal(engine.prefs.power.profile, 'eco')
  assert.equal(settingsWrites.length, 0)

  // Unrelated panel pref change (metrics.disk) must NOT bounce-back write powerProfile or statusBarEnabled!
  await engine.setPref('metrics.disk', false)
  assert.equal(settingsWrites.length, 0, `expected 0 redundant settingsSet writes, got ${JSON.stringify(settingsWrites)}`)

  // Only changing statusBar.enabled writes strictly that 1 key
  await engine.setPref('statusBar.enabled', false)
  assert.deepEqual(settingsWrites, [['statusBarEnabled', false]])

  await engine.stop()
})

test('render detailDynInner: omits .dm-mgpu for single GPU and renders clean per-GPU rows for multi-GPU NVIDIA', () => {
  S.locale = 'en-US'
  S.prefs = defaultPrefs()

  const baseHost: HostView = {
    id: 'ssh:gpu-srv',
    name: 'gpu-srv',
    kind: 'ssh',
    status: 'full',
    lastSeen: 1000,
    period: 15,
    retryInSec: null,
    error: null,
    custom: false,
    sshHost: 'gpu-srv',
    info: { osLabel: 'Ubuntu 24.04', cpuModel: 'EPYC', cores: 32 },
    caps: {
      os: 'linux',
      arch: 'x64',
      hostKind: 'ssh',
      transport: 'ssh-persistent',
      shellFlavor: 'posix-gnu',
      cgroupQuota: 'none',
      thermalSource: 'hwmon',
      gpuSource: 'nvidia',
      hasBattery: false,
      hasHybridDgpu: false
    },
    workspaces: [],
    agents: [],
    metrics: {
      at: 1000,
      cpu: 20,
      cores: [20],
      cpuSplit: null,
      load: [1, 1, 1],
      mem: null,
      temps: [{ src: 'gpu', label: 'RTX 4090', c: 70 }],
      disks: [],
      virtualFiltered: 0,
      gpu: { kind: 'nvidia', name: 'RTX 4090', util: 45, vramUsedMiB: 8192, vramTotalMiB: 24576, powerW: 200, tempC: 70 },
      battery: null,
      net: null,
      io: null,
      rttMs: 2,
      uptimeSec: 1000
    }
  }

  const singleHtml = detailDynInner(baseHost)
  assert.equal(singleHtml.includes('dm-mgpu'), false, 'single GPU must not render multi-GPU breakdown')

  const multiHost: HostView = {
    ...baseHost,
    metrics: {
      ...baseHost.metrics!,
      gpu: {
        kind: 'nvidia',
        name: '2× RTX 4090',
        util: 88,
        vramUsedMiB: 32768,
        vramTotalMiB: 49152,
        powerW: 520,
        powerMaxW: 900,
        tempC: 74,
        gpus: [
          { name: 'RTX 4090', util: 88, vramUsedMiB: 20480, vramTotalMiB: 24576, powerW: 300, powerMaxW: 450, tempC: 74 },
          { name: 'RTX 4090', util: 35, vramUsedMiB: 12288, vramTotalMiB: 24576, powerW: 220, powerMaxW: 450, tempC: 60 }
        ]
      }
    }
  }
  const multiHtml = detailDynInner(multiHost)
  assert.ok(multiHtml.includes('class="dm-mgpu"'))
  assert.ok(multiHtml.includes('#0') && multiHtml.includes('#1'))
  assert.ok(multiHtml.includes('20.0/24.0G') && multiHtml.includes('12.0/24.0G'))
  assert.ok(multiHtml.includes('74°C') && multiHtml.includes('60°C'))
})
