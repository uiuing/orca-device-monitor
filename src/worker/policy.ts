// Power policy: profile × panel state × power source → sampling periods. Pure functions, so
// the whole matrix is covered by tests and the scheduler only asks "how often for this host".

import type { Prefs } from '../shared/prefs.ts'
import type { Cadence, LedgerRow, PowerSource, Profile, ViewMode } from '../shared/types.ts'

export interface PolicyInput {
  profile: Profile
  source: PowerSource
  panelOpen: boolean
  view: ViewMode
  trackMode: Prefs['statusBar']['trackMode']
}

export const LOCAL_POWER_CHECK_SEC = 30

/** Closed-panel power-only heartbeat interval (30s on AC, 60s on battery/low). */
export function localPowerCheckSec(source: PowerSource): number {
  return source === 'ac' ? LOCAL_POWER_CHECK_SEC : 60
}

/** The sampling plan for the current profile, panel state and power source (periods in seconds). */
export function cadence(p: PolicyInput): Cadence {
  const eff: PowerSource = p.source
  let c: Omit<Cadence, 'dgpu' | 'disk' | 'eff'>
  if (p.profile === 'realtime') {
    if (eff === 'low') {
      c = p.panelOpen
        ? { local: 60, tracked: 60, others: null, diag: null }
        : { local: 120, tracked: 120, others: null, diag: null }
    } else if (eff === 'battery') {
      c = p.panelOpen
        ? { local: 30, tracked: 30, others: 30, diag: 30 }
        : { local: 60, tracked: 60, others: null, diag: null }
    } else {
      c = p.panelOpen
        ? { local: 5, tracked: 5, others: 15, diag: 5 }
        : { local: 5, tracked: 5, others: null, diag: null }
    }
  } else if (p.profile === 'eco') {
    c = p.panelOpen
      ? { local: 60, tracked: 60, others: null, diag: eff === 'ac' ? 30 : eff === 'battery' ? 60 : null }
      : { local: eff === 'low' ? 120 : 60, tracked: eff === 'low' ? 120 : 60, others: null, diag: null }
  } else if (eff === 'low') {
    c = p.panelOpen
      ? { local: 60, tracked: 60, others: null, diag: null }
      : { local: 120, tracked: 120, others: null, diag: null }
  } else if (eff === 'battery') {
    c = p.panelOpen
      ? { local: 30, tracked: 30, others: 30, diag: 30 }
      : { local: 60, tracked: 60, others: null, diag: null }
  } else {
    const background = p.trackMode === 'auto-hottest'
    c = p.panelOpen
      ? { local: 15, tracked: 15, others: 30, diag: 15 }
      : { local: 30, tracked: 30, others: background ? 60 : null, diag: null }
  }
  return { ...c, dgpu: dgpuAllowed(p), disk: p.source === 'ac' ? 60 : 180, eff }
}

/** Whether a hybrid (switchable) dGPU may be polled automatically right now. */
export function dgpuAllowed(p: PolicyInput): boolean {
  if (p.source !== 'ac') return false
  if (p.profile === 'eco') return false
  return true
}

export interface HostRole {
  isLocal: boolean
  isTracked: boolean
  isStage: boolean
  onRail: boolean
  down: boolean
  hidden: boolean
}

export interface FleetContext {
  panelOpen: boolean
  view: ViewMode
  /** More than six visible hosts. */
  bigFleet: boolean
}

/**
 * Seconds between samples for one host, or null when it is not polled. Offline and
 * auth-failed hosts are paused here; their retries follow the backoff schedule instead.
 */
export function periodOf(c: Cadence, role: HostRole, ctx: FleetContext): number | null {
  if (role.hidden || role.down) return null
  if (!ctx.panelOpen) {
    if (role.isTracked) return role.isLocal ? c.local : c.tracked
    if (c.others == null) return null
    return Math.max(c.others, 60)
  }
  if (role.isLocal) return c.local
  if (role.isTracked || role.isStage) return c.tracked
  if (c.others == null || !ctx.bigFleet) return c.others
  if (ctx.view === 'overview') return Math.max(c.others, 30)
  return role.onRail ? c.others : Math.max(c.others * 2, 60)
}

/** Seconds to wait before the n-th retry of an offline host (10s → 30s → 60s → 180s → 300s). */
export function backoffSec(failures: number): number {
  if (failures <= 3) return 10
  if (failures === 4) return 30
  if (failures === 5) return 60
  if (failures === 6) return 180
  return 300
}

/** A wall-clock gap this large between ticks means the machine slept. */
export function isTimeJump(expectedSec: number, actualMs: number): boolean {
  return actualMs > Math.max(expectedSec * 2.5, 15) * 1000
}

export type RevertReason = 'timeout' | 'battery' | 'panelClosed'

/** Why Live mode must fall back to Standard now, or null to keep it. */
export function realtimeRevert(
  p: { profile: Profile; source: PowerSource },
  now: number,
  realtimeUntil: number | null,
  panelClosedSince: number | null
): RevertReason | null {
  if (p.profile !== 'realtime') return null
  if (p.source !== 'ac') return 'battery'
  if (realtimeUntil != null && now >= realtimeUntil) return 'timeout'
  if (panelClosedSince != null && now - panelClosedSince >= 120_000) return 'panelClosed'
  return null
}

export interface LedgerInput {
  cadence: Cadence
  panelOpen: boolean
  view: ViewMode
  bigFleet: boolean
  trackedRemote: { name: string } | null
  /** Remote hosts other than the tracked and stage hosts, online. */
  remotes: { onRail: boolean }[]
  hasRemote: boolean
  diagOpen: boolean
  hasHybrid: boolean
}

/** Summary of active sampling intervals for diagnostics and tests. */
export function ledger(i: LedgerInput): LedgerRow[] {
  const c = i.cadence
  const localRow: LedgerRow =
    !i.panelOpen && i.trackedRemote != null
      ? c.others == null
        ? { key: 'local', period: localPowerCheckSec(c.eff), flag: 'powerOnly' }
        : { key: 'local', period: Math.max(c.others, 60) }
      : { key: 'local', period: c.local }
  const rows: LedgerRow[] = [localRow]
  if (i.trackedRemote) rows.push({ key: 'tracked', name: i.trackedRemote.name, period: c.tracked })
  if (i.bigFleet && c.others != null) {
    const n = i.remotes.length
    if (!i.panelOpen) rows.push({ key: 'restClosed', n, period: Math.max(c.others, 60) })
    else if (i.view === 'overview') rows.push({ key: 'compare', n, period: Math.max(c.others, 30) })
    else {
      const onRail = i.remotes.filter((r) => r.onRail).length
      if (onRail) rows.push({ key: 'rail', n: onRail, period: c.others })
      rows.push({ key: 'rest', n: n - onRail, period: Math.max(c.others * 2, 60) })
    }
  } else if (i.hasRemote) rows.push({ key: 'others', period: c.others })
  rows.push({ key: 'diag', period: i.diagOpen && i.panelOpen ? c.diag : null, ...(i.diagOpen ? { flag: 'diagOpen' as const } : {}) })
  if (i.hasHybrid) rows.push({ key: 'dgpu', period: null, ...(c.dgpu ? { flag: 'allowed' as const } : {}) })
  rows.push({ key: 'disk', period: c.disk })
  return rows
}
