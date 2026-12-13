// Shared builders for the unit tests.

import { defaultCaps } from '../src/worker/caps.ts'
import type { Cadence, HostView, Metrics, PowerState } from '../src/shared/types.ts'

export const GIB = 1024 ** 3

export function metrics(over: Partial<Metrics> = {}): Metrics {
  return {
    at: 1_700_000_000_000,
    cpu: 20,
    cores: [10, 30],
    cpuSplit: { user: 15, sys: 5, iowait: 0 },
    load: [0.5, 0.4, 0.3],
    mem: { totalBytes: 16 * GIB, usedBytes: 6 * GIB, cacheBytes: 2 * GIB, swapTotalBytes: 2 * GIB, swapUsedBytes: 0, quota: null },
    temps: [{ src: 'cpu', label: 'k10temp Tctl', c: 52 }],
    disks: [{ mount: '/', fs: 'ext4', dev: 'nvme0n1p2', sizeBytes: 500 * GIB, usedBytes: 200 * GIB, availBytes: 300 * GIB }],
    virtualFiltered: 12,
    gpu: null,
    battery: null,
    net: { rxBps: 1000, txBps: 500, iface: 'eth0' },
    io: null,
    rttMs: null,
    uptimeSec: 3600,
    ...over
  }
}

export function host(id: string, over: Partial<HostView> = {}): HostView {
  const kind = over.kind ?? (id === 'local' ? 'local' : 'ssh')
  return {
    id,
    kind,
    name: id.replace(/^\w+:/, ''),
    status: 'full',
    caps: defaultCaps(kind),
    info: { hostname: id, osLabel: 'Ubuntu 24.04', cpuModel: 'Test CPU', cores: 2 },
    metrics: metrics(),
    lastSeen: 1_700_000_000_000,
    error: null,
    retryInSec: null,
    agents: [],
    workspaces: [],
    period: 5,
    custom: false,
    sshHost: null,
    ...over
  }
}

export const cadenceAc: Cadence = { local: 15, tracked: 15, others: 30, diag: 15, dgpu: true, disk: 60, eff: 'ac' }
export const powerAc: PowerState = { source: 'ac', pct: null, profile: 'smart', realtimeUntil: null }
