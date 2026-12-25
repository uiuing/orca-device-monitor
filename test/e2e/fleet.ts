// Snapshots for the panel end-to-end run. The first host is this machine, sampled by the real
// engine and the real local collector; the other hosts are copies of that real HostView with
// their readings, kind and status changed, so every structure the panel receives is exactly
// what the worker produces.

import { createLocalCollector } from '../../src/worker/collectors/local.ts'
import { Engine, type Deps } from '../../src/worker/engine.ts'
import { downsamplePoints, emptyHistColumns, pointsToColumns } from '../../src/shared/history.ts'
import type { HistColumns, HistPoint, HostView, Snapshot } from '../../src/shared/types.ts'

const GIB = 1024 ** 3

export function fakeDeps(over: Partial<Deps> = {}): Deps {
  return {
    version: '0.1.2',
    now: () => Date.now(),
    setTimer: (fn, ms) => {
      const t = setTimeout(fn, ms)
      t.unref?.()
      return t
    },
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    log: () => undefined,
    storageGet: async () => null,
    storageSet: async () => undefined,
    settingsGet: async () => undefined,
    settingsSet: async () => undefined,
    listWorkspaces: async () => [],
    listAgents: async () => [],
    focusedWorkspace: async () => null,
    notify: async () => undefined,
    statusBarUpdate: async () => true,
    post: () => undefined,
    local: () => createLocalCollector(),
    wslDistros: async () => [],
    remote: () => {
      throw new Error('no remote in this run')
    },
    basic: async () => ({ ok: false, message: 'unused' }),
    ...over
  }
}

/** Samples this machine twice through the real engine and returns its snapshot. */
export async function realSnapshot(): Promise<Snapshot> {
  const e = new Engine(fakeDeps())
  await e.start()
  e.panelEnter('e2e')
  await new Promise((r) => setTimeout(r, 300))
  e.sampleNow(['local'])
  await new Promise((r) => setTimeout(r, 1200))
  e.sampleNow(['local'])
  await new Promise((r) => setTimeout(r, 1200))
  const snap = e.snapshot()
  await e.stop()
  return snap
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

/** Six hours of columnar points ending at the latest real sample, following the host's own values. */
export function backfillColumns(h: HostView, seed: number, maxPoints?: number): HistColumns {
  const m = h.metrics
  const end = m?.at ?? Date.now()
  const out: HistPoint[] = []
  const cpu = m?.cpu ?? 20
  const mem = m?.mem ? (m.mem.usedBytes / m.mem.totalBytes) * 100 : 40
  const cpuT = m?.temps.find((t) => t.src === 'cpu')?.c ?? null
  for (let i = 720; i >= 0; i--) {
    const w = Math.sin((i + seed) / 14) * 8 + Math.cos((i * 7 + seed) / 23) * 5
    out.push({
      t: end - i * 30_000,
      cpu: h.status === 'full' ? Math.max(1, Math.min(100, cpu + w)) : null,
      mem: Math.max(1, Math.min(100, mem + w / 4)),
      gpu: m?.gpu && !m.gpu.paused && m.gpu.util != null ? Math.max(0, Math.min(100, m.gpu.util + w)) : null,
      temp: cpuT != null ? cpuT + w / 3 : null,
      rtt: m?.rttMs != null ? Math.max(1, Math.round(m.rttMs + w / 2)) : null,
      net: (m?.net?.rxBps ?? 40_000) * (1 + w / 20)
    })
  }
  return pointsToColumns(maxPoints != null ? downsamplePoints(out, maxPoints) : out)
}

interface Variant {
  id: string
  name: string
  kind?: HostView['kind']
  status?: HostView['status']
  cpu?: number
  memPct?: number
  memGiB?: number
  diskPct?: number
  temps?: { src: 'cpu' | 'gpu' | 'disk' | 'battery'; c: number }[]
  mac?: boolean
  gpu?: { util: number; vram?: [number, number]; power?: [number, number]; tempC?: number; apple?: boolean } | 'paused'
  os?: string
  cores?: number
  agents?: { agent: string; state: 'working' | 'waiting'; ws: string; branch: string; min: number }[]
  rtt?: number
  quota?: 'cgroup' | 'wsl'
  error?: string
  extraDisk?: boolean
}

function variant(base: HostView, v: Variant, now: number): HostView {
  const h = clone(base)
  h.id = v.id
  h.name = v.name
  h.kind = v.kind ?? 'ssh'
  h.status = v.status ?? 'full'
  h.caps.hostKind = h.kind
  h.caps.transport = h.status === 'basic' ? 'orca-basic' : 'ssh-controlmaster'
  h.caps.hasBattery = false
  h.error = v.error ?? null
  h.sshHost = h.kind === 'ssh' ? v.name : null
  h.info = { osLabel: v.os ?? 'Ubuntu 24.04 LTS', cpuModel: 'AMD EPYC 7313P', cores: v.cores ?? 16, hostname: v.name }
  h.agents = (v.agents ?? []).map((a, i) => ({
    terminalId: `${v.id}-t${i}`,
    title: a.agent,
    agent: a.agent,
    state: a.state,
    since: now - a.min * 60_000,
    workspaceId: `${v.id}-ws${i}`,
    workspaceName: a.ws,
    branch: a.branch
  }))
  h.workspaces = h.agents.map((a) => ({ id: a.workspaceId, name: a.workspaceName, branch: a.branch, state: 'working' }))
  if (h.status === 'offline' || h.status === 'auth' || h.status === 'probing') {
    h.metrics = null
    h.lastSeen = h.status === 'offline' ? now - 180_000 : null
    h.retryInSec = h.status === 'offline' ? 30 : null
    return h
  }
  const m = h.metrics!
  const total = (v.memGiB ?? 64) * GIB
  m.mem = { totalBytes: total, usedBytes: total * ((v.memPct ?? 35) / 100), cacheBytes: total * 0.12, swapTotalBytes: 8 * GIB, swapUsedBytes: 0, quota: v.quota ?? null }
  m.battery = null
  m.rttMs = v.rtt ?? 6
  if (h.status === 'basic') {
    m.cpu = null
    m.cores = null
    m.cpuSplit = null
    m.temps = []
    m.disks = []
    m.gpu = null
    m.net = null
    m.io = null
    m.load = [1.2, 1.1, 0.9]
    return h
  }
  const cores = v.cores ?? 16
  m.cpu = v.cpu ?? 30
  m.cores = Array.from({ length: cores }, (_, i) => Math.max(0, Math.min(100, (v.cpu ?? 30) * (0.6 + ((i * 37) % 11) / 14))))
  m.cpuSplit = { user: (v.cpu ?? 30) * 0.7, sys: (v.cpu ?? 30) * 0.25, iowait: (v.cpu ?? 30) * 0.05 }
  m.load = [(cores * (v.cpu ?? 30)) / 100, (cores * (v.cpu ?? 30)) / 110, (cores * (v.cpu ?? 30)) / 120]
  const size = 1000 * GIB
  m.disks = [
    { mount: '/', fs: 'ext4', dev: 'nvme0n1p2', sizeBytes: size, usedBytes: size * ((v.diskPct ?? 40) / 100), availBytes: size * (1 - (v.diskPct ?? 40) / 100) },
    ...(v.extraDisk ? [{ mount: '/data', fs: 'xfs', dev: 'nvme1n1', sizeBytes: 2 * size, usedBytes: 2 * size * 0.64, availBytes: 2 * size * 0.36 }] : [])
  ]
  m.virtualFiltered = 14
  m.temps = (v.temps ?? []).map((t) => ({
    src: t.src,
    label: t.src === 'cpu' ? (v.mac ? 'PMU tdie1' : 'k10temp Tctl') : t.src === 'gpu' ? (v.mac ? 'GPU MTR Temp' : 'RTX 4090') : t.src === 'battery' ? 'gas gauge battery' : 'nvme Composite',
    c: t.c
  }))
  if (v.mac) {
    h.info.osLabel = v.os ?? 'macOS 15.2'
    h.info.chipLabel = 'M4 Pro'
    h.info.cpuModel = 'Apple M4 Pro'
    h.caps.os = 'darwin'
    h.caps.thermalSource = m.temps.length ? 'macos-iohid' : 'none'
  }
  m.gpu =
    v.gpu === 'paused'
      ? { kind: 'nvidia', name: 'RTX 4070 Laptop', util: null, paused: true, oneShotAt: null }
      : v.gpu
        ? v.gpu.apple
          ? { kind: 'apple', name: 'M4 Pro GPU', util: v.gpu.util, tempC: v.gpu.tempC ?? null }
          : { kind: 'nvidia', name: 'RTX 4090', util: v.gpu.util, vramUsedMiB: (v.gpu.vram?.[0] ?? 0) * 1024, vramTotalMiB: (v.gpu.vram?.[1] ?? 0) * 1024, powerW: v.gpu.power?.[0] ?? null, powerMaxW: v.gpu.power?.[1] ?? null, tempC: v.gpu.tempC ?? null, paused: false, oneShotAt: null }
        : null
  m.net = { rxBps: 6.2 * 1024 * 1024, txBps: 2.4 * 1024 * 1024, iface: 'eno1' }
  m.io = { readBps: 22 * 1024 * 1024, writeBps: 9 * 1024 * 1024 }
  return h
}

const FIVE: Variant[] = [
  {
    id: 'ssh:ubuntu-prod',
    name: 'ubuntu-prod',
    kind: 'ssh',
    cpu: 34,
    memPct: 30,
    temps: [
      { src: 'cpu', c: 54 },
      { src: 'disk', c: 41 }
    ],
    extraDisk: true,
    agents: [
      { agent: 'Claude', state: 'working', ws: 'billing-svc', branch: 'main', min: 68 },
      { agent: 'Codex', state: 'waiting', ws: 'infra-ops', branch: 'chore/rotate-certs', min: 6 }
    ]
  },
  {
    id: 'ssh:gpu-train-01',
    name: 'gpu-train-01',
    cpu: 94,
    memPct: 89,
    memGiB: 128,
    diskPct: 93,
    cores: 32,
    temps: [
      { src: 'cpu', c: 89 },
      { src: 'gpu', c: 86 }
    ],
    gpu: { util: 96, vram: [22.1, 24], power: [418, 450], tempC: 86 },
    agents: [{ agent: 'Codex', state: 'working', ws: 'train-llm', branch: 'exp/lr-sweep', min: 192 }],
    rtt: 18
  },
  { id: 'runtime:ubuntu-staging', name: 'ubuntu-staging', kind: 'paired', status: 'basic', memPct: 30, memGiB: 32, cores: 8 },
  {
    id: 'ssh:mac-mini',
    name: 'mac-mini',
    mac: true,
    cpu: 22,
    memPct: 61,
    memGiB: 32,
    diskPct: 89,
    temps: [
      { src: 'cpu', c: 46 },
      { src: 'gpu', c: 49 },
      { src: 'disk', c: 33 }
    ],
    gpu: { util: 18, tempC: 49, apple: true },
    cores: 12,
    rtt: 3
  }
]

function bigFleetVariants(): Variant[] {
  const out: Variant[] = [...FIVE]
  const groups: [string, number, number][] = [
    ['k8s-node', 8, 0],
    ['build-runner', 6, 1],
    ['gpu-train', 3, 2],
    ['db-replica', 3, 3],
    ['edge-cache', 4, 4],
    ['dev-box', 3, 5]
  ]
  let i = 0
  for (const [pre, n] of groups) {
    for (let k = 1; k <= n; k++) {
      i++
      const name = `${pre}-${String(pre === 'gpu-train' ? k + 1 : k).padStart(2, '0')}`
      const v: Variant = {
        id: `ssh:${name}`,
        name,
        kind: pre === 'k8s-node' ? 'paired' : 'ssh',
        cpu: 8 + ((i * 29) % 52),
        memPct: 18 + ((i * 17) % 48),
        diskPct: 22 + ((i * 13) % 46),
        os: pre === 'edge-cache' ? 'Alpine 3.20' : 'Ubuntu 22.04 LTS',
        temps: pre === 'edge-cache' ? [] : [{ src: 'cpu', c: 42 + ((i * 11) % 22) }],
        cores: pre === 'edge-cache' ? 4 : 24,
        rtt: 5 + ((i * 7) % 38)
      }
      if (name === 'build-runner-03') {
        v.cpu = 93
        v.agents = [{ agent: 'Codex', state: 'working', ws: 'ci-matrix', branch: 'fix/flaky-e2e', min: 41 }]
      }
      if (name === 'k8s-node-05') v.memPct = 86
      if (name === 'db-replica-02') v.diskPct = 95
      if (name === 'edge-cache-04') {
        v.status = 'offline'
        v.error = 'ssh: connect to host edge-cache-04 port 22: Connection timed out'
      }
      if (name === 'dev-box-02') {
        v.status = 'auth'
        v.error = 'deploy@dev-box-02: Permission denied (publickey).'
      }
      if (name === 'k8s-node-02') v.agents = [{ agent: 'Claude', state: 'waiting', ws: 'helm-charts', branch: 'chore/bump-ingress', min: 3 }]
      out.push(v)
    }
  }
  return out
}

/** A snapshot with `n` devices (1, 5 or 32): this machine plus remote copies. */
export function fleet(base: Snapshot, n: number): Snapshot {
  const snap = clone(base)
  snap.sshCandidates = ['ubuntu-staging', 'lab-box', 'dev-server']
  const local = snap.hosts.find((h) => h.id === 'local')!
  // Include an idle worktree and a completed agent on single-host view to verify they never clutter the cockpit.
  local.workspaces = [{ id: 'idle-ws', name: 'idle-repo', branch: 'main', state: 'inactive' }]
  local.agents = [{ terminalId: 'done-t0', title: 'Done', agent: 'Claude', state: 'done', since: Date.now() - 300_000, workspaceId: 'idle-ws', workspaceName: 'idle-repo', branch: 'main' }]
  snap.history.local = backfillColumns(local, 0, n <= 6 ? 300 : 100)
  if (n <= 1) return snap
  const now = local.metrics?.at ?? Date.now()
  const list = (n <= 5 ? FIVE : bigFleetVariants()).slice(0, n - 1)
  local.agents = [
    { terminalId: 'local-t0', title: 'Claude', agent: 'Claude', state: 'working', since: now - 12 * 60_000, workspaceId: 'local-ws0', workspaceName: 'orca-plugins', branch: 'feat/device-monitor' }
  ]
  const cap = n <= 6 ? 300 : 100
  for (const [i, v] of list.entries()) {
    const h = variant(local, v, now)
    snap.hosts.push(h)
    snap.history[h.id] = h.metrics ? backfillColumns(h, i + 1, cap) : emptyHistColumns()
  }
  snap.focusId = 'local'
  snap.trackedId = 'local'
  snap.ledger = [
    { key: 'local', period: 15 },
    ...(n > 6
      ? ([
          { key: 'rail', n: 3, period: 30 },
          { key: 'rest', n: n - 5, period: 60 }
        ] as const)
      : ([{ key: 'others', period: 30 }] as const)),
    { key: 'diag', period: null },
    { key: 'disk', period: 60 }
  ]
  return snap
}
