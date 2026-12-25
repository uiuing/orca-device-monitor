// Severity, per-component thermal evaluation, pressure and fleet ordering.
// Pure functions over HostView, shared by the worker and the panel.

import { clamp } from './format.ts'
import type { HostOverride, Prefs, UsageThresholdKey } from './prefs.ts'
import type { HostView, Sev, TempReading, TempSource } from './types.ts'

export const BUILTIN_THRESHOLDS: Record<UsageThresholdKey, [number, number]> = {
  cpu: [75, 90],
  memory: [80, 92],
  disk: [80, 90]
}

export const TEMP_THRESHOLDS: Record<TempSource, [number, number]> = {
  cpu: [80, 92],
  gpu: [80, 92],
  disk: [60, 70],
  battery: [40, 45],
  other: [80, 92]
}

/** More visible hosts than this shows Overview search and puts attention hosts first. */
export const OVERVIEW_SEARCH_ABOVE = 8
/** More visible hosts than this switches scheduling to large-fleet pacing. */
export const RAIL_ALL = 6

export function sevOf(prefs: Prefs | null, key: UsageThresholdKey, v: number | null | undefined): Sev {
  if (prefs && !prefs.alerts.enabled) return 'ok'
  if (v == null || !Number.isFinite(v)) return 'ok'
  const [w, c] = BUILTIN_THRESHOLDS[key]
  return v >= c ? 'crit' : v >= w ? 'warn' : 'ok'
}

export function tempSevOf(src: TempSource, c: number | null | undefined, prefs?: Prefs | null): Sev {
  if (prefs && !prefs.alerts.enabled) return 'ok'
  if (c == null || !Number.isFinite(c)) return 'ok'
  const [w, cr] = TEMP_THRESHOLDS[src] ?? TEMP_THRESHOLDS.other
  return c >= cr ? 'crit' : c >= w ? 'warn' : 'ok'
}

export function worstOf(list: Sev[]): Sev {
  return list.includes('crit') ? 'crit' : list.includes('warn') ? 'warn' : 'ok'
}

export const isDown = (h: HostView): boolean => h.status === 'offline' || h.status === 'auth'

export function memPct(h: HostView): number | null {
  const m = h.metrics?.mem
  if (!m || !m.totalBytes) return null
  return (m.usedBytes / m.totalBytes) * 100
}

export function diskPct(d: { sizeBytes: number; usedBytes: number }): number {
  return d.sizeBytes > 0 ? (d.usedBytes / d.sizeBytes) * 100 : 0
}

/** Effective disk usage percentage for alerts, deducting macOS APFS purgeable space when known. */
export function effectiveDiskPct(d: { sizeBytes: number; usedBytes: number; purgeableBytes?: number | null }): number {
  if (d.sizeBytes <= 0) return 0
  const purgeable = d.purgeableBytes && d.purgeableBytes > 0 ? d.purgeableBytes : 0
  return (Math.max(0, d.usedBytes - purgeable) / d.sizeBytes) * 100
}

/** The tightest real partition. */
export function tightestDisk(h: HostView) {
  const ds = h.metrics?.disks ?? []
  let best = ds[0]
  for (const d of ds) if (effectiveDiskPct(d) > effectiveDiskPct(best)) best = d
  return best ?? null
}

/** Temperatures the host reports, GPU readings dropped while dGPU polling is paused. */
export function temps(h: HostView): TempReading[] {
  const m = h.metrics
  if (!m || h.status !== 'full') return []
  return m.temps.filter((t) => !(t.src === 'gpu' && m.gpu?.paused && !m.gpu.oneShotAt))
}

function p90OrMax(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b)
  if (sorted.length >= 4) {
    return sorted[Math.floor((sorted.length - 1) * 0.9)]
  }
  return sorted[sorted.length - 1]
}

/**
 * Deterministic representative temperature for one hardware component:
 * - cpu: prefers Package id 0 / Tctl / k10temp|zenpower Tdie; otherwise p90 for >=4 die/core sensors or max.
 * - disk: prefers NVMe Composite; otherwise max.
 * - gpu: p90 for >=4 sensors, otherwise max.
 * - battery / other: max.
 */
export function selectComponentTemp(list: TempReading[], src: TempSource): number | null {
  const matching = list.filter((t) => t.src === src && Number.isFinite(t.c))
  if (!matching.length) return null
  if (src === 'cpu') {
    const pkg = matching.filter((t) => /package id \d+|\btctl\b|\b(?:k10temp|zenpower)\s+tdie\b/i.test(t.label))
    if (pkg.length) return Math.max(...pkg.map((t) => t.c))
    return p90OrMax(matching.map((t) => t.c))
  }
  if (src === 'disk') {
    const comp = matching.filter((t) => /\bcomposite\b/i.test(t.label))
    if (comp.length) return Math.max(...comp.map((t) => t.c))
    return Math.max(...matching.map((t) => t.c))
  }
  if (src === 'gpu') {
    return p90OrMax(matching.map((t) => t.c))
  }
  return Math.max(...matching.map((t) => t.c))
}

export function cpuTemp(h: HostView): number | null {
  return selectComponentTemp(temps(h), 'cpu')
}

export function gpuTemp(h: HostView): number | null {
  return selectComponentTemp(temps(h), 'gpu')
}

export function diskTemp(h: HostView): number | null {
  return selectComponentTemp(temps(h), 'disk')
}

export function batteryTemp(h: HostView): number | null {
  return selectComponentTemp(temps(h), 'battery')
}

export interface ComponentTemps {
  cpu: number | null
  gpu: number | null
  disk: number | null
  battery: number | null
}

export function componentTemps(h: HostView): ComponentTemps {
  const list = temps(h)
  return {
    cpu: selectComponentTemp(list, 'cpu'),
    gpu: selectComponentTemp(list, 'gpu'),
    disk: selectComponentTemp(list, 'disk'),
    battery: selectComponentTemp(list, 'battery')
  }
}

/** One representative reading per physical component in CPU · GPU · Disk · Battery order. */
export function tempSummary(h: HostView): TempReading[] {
  const ct = componentTemps(h)
  const out: TempReading[] = []
  if (ct.cpu != null) out.push({ src: 'cpu', label: 'CPU', c: ct.cpu })
  if (ct.gpu != null) out.push({ src: 'gpu', label: 'GPU', c: ct.gpu })
  if (ct.disk != null) out.push({ src: 'disk', label: 'Disk', c: ct.disk })
  if (ct.battery != null) out.push({ src: 'battery', label: 'Battery', c: ct.battery })
  return out
}

export function thermalSev(prefs: Prefs | null, h: HostView): Sev {
  if (prefs && !prefs.alerts.enabled) return 'ok'
  if (h.status !== 'full' || !h.metrics) return 'ok'
  const ct = componentTemps(h)
  return worstOf([
    tempSevOf('cpu', ct.cpu, prefs),
    tempSevOf('gpu', ct.gpu, prefs),
    tempSevOf('disk', ct.disk, prefs),
    tempSevOf('battery', ct.battery, prefs)
  ])
}

function normComponentTemp(src: TempSource, c: number | null): number {
  if (c == null || !Number.isFinite(c)) return 0
  const [warn, crit] = TEMP_THRESHOLDS[src]
  const low = Math.max(0, warn - (crit - warn) * 3)
  if (c <= low) return 0
  if (c >= crit) return clamp(92 + ((c - crit) / Math.max(1, crit - warn)) * 8, 92, 100)
  if (c >= warn) return 75 + ((c - warn) / Math.max(1, crit - warn)) * 17
  return ((c - low) / Math.max(1, warn - low)) * 75
}

export function thermalNorm(h: HostView): number {
  if (h.status !== 'full' || !h.metrics) return 0
  const ct = componentTemps(h)
  return Math.max(
    normComponentTemp('cpu', ct.cpu),
    normComponentTemp('gpu', ct.gpu),
    normComponentTemp('disk', ct.disk),
    normComponentTemp('battery', ct.battery)
  )
}

export interface HostSevs {
  conn?: Sev
  cpu?: Sev
  mem?: Sev
  disk?: Sev
  temp?: Sev
}

export function hostSevs(prefs: Prefs, h: HostView): HostSevs {
  if (isDown(h)) return { conn: 'crit' }
  if (h.status === 'probing' || !h.metrics) return {}
  const out: HostSevs = { mem: sevOf(prefs, 'memory', memPct(h)) }
  if (h.status === 'full') {
    out.cpu = sevOf(prefs, 'cpu', h.metrics.cpu)
    const d = tightestDisk(h)
    out.disk = d ? sevOf(prefs, 'disk', effectiveDiskPct(d)) : 'ok'
    out.temp = thermalSev(prefs, h)
  }
  return out
}

export const hostWorst = (prefs: Prefs, h: HostView): Sev => worstOf(Object.values(hostSevs(prefs, h)) as Sev[])

export type PressureKey = 'cpu' | 'mem' | 'disk' | 'temp'

/** Composite pressure `max(CPU, memory, tightest disk, normalized per-component temperature)`. */
export function pressure(h: HostView): { v: number; k: PressureKey } | null {
  if (isDown(h) || h.status === 'probing' || !h.metrics) return null
  const mem = memPct(h)
  if (h.status === 'basic') return mem == null ? null : { v: mem, k: 'mem' }
  const d = tightestDisk(h)
  const cands: { v: number; k: PressureKey }[] = [
    { v: h.metrics.cpu ?? 0, k: 'cpu' },
    { v: mem ?? 0, k: 'mem' },
    { v: d ? effectiveDiskPct(d) : 0, k: 'disk' },
    { v: thermalNorm(h), k: 'temp' }
  ]
  return cands.reduce((a, b) => (b.v > a.v ? b : a))
}

export function pressureSev(prefs: Prefs, h: HostView, k: PressureKey): Sev {
  const s = hostSevs(prefs, h)
  return (k === 'cpu' ? s.cpu : k === 'mem' ? s.mem : k === 'disk' ? s.disk : s.temp) ?? 'ok'
}

/** 0 critical or offline, 1 warning, 2 healthy. */
export function attentionRank(prefs: Prefs, h: HostView): number {
  const w = hostWorst(prefs, h)
  return w === 'crit' ? 0 : w === 'warn' ? 1 : 2
}

/** Hosts that need attention: critical and offline first, then warnings, each by pressure. */
export function attention(prefs: Prefs, list: HostView[]): HostView[] {
  return list
    .filter((h) => attentionRank(prefs, h) < 2)
    .sort(
      (a, b) =>
        attentionRank(prefs, a) - attentionRank(prefs, b) ||
        (pressure(b)?.v ?? 101) - (pressure(a)?.v ?? 101)
    )
}

export const activeAgents = (h: HostView) =>
  h.agents.filter((a) => a.state === 'working' || a.state === 'waiting' || a.state === 'blocked')
export const workingAgents = (h: HostView) => h.agents.filter((a) => a.state === 'working')

export function isHidden(prefs: Prefs, id: string): boolean {
  return prefs.hosts.hiddenIds.includes(id)
}

/** User order: explicit order first, then discovery order. */
export function sortedByUserOrder(prefs: Prefs, all: HostView[]): HostView[] {
  const order = prefs.hosts.order
  const idx = (h: HostView) => {
    const i = order.indexOf(h.id)
    return i < 0 ? 1000 + all.indexOf(h) : i
  }
  return all.slice().sort((a, b) => idx(a) - idx(b))
}

/**
 * Visible hosts in stable order: pinned (user order) → focused device → others online
 * → offline / auth failed.
 */
export function visibleHosts(prefs: Prefs, all: HostView[], focusId: string): HostView[] {
  const pins = prefs.hosts.pinnedIds
  const list = sortedByUserOrder(prefs, all).filter((h) => !isHidden(prefs, h.id))
  const rank = (h: HostView) => (pins.includes(h.id) ? 0 : h.id === focusId ? 1 : isDown(h) ? 3 : 2)
  const pos = new Map(list.map((h, i) => [h.id, i]))
  return list.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (rank(a) === 0 ? pins.indexOf(a.id) - pins.indexOf(b.id) : 0) ||
      pos.get(a.id)! - pos.get(b.id)!
  )
}

/** Priority subset of hosts for large-fleet scheduling cadence. */
export function railCap(panelWidth: number): number {
  return clamp(Math.floor((panelWidth - 64) / 66), 3, 5)
}

export function railHosts(
  prefs: Prefs,
  vis: HostView[],
  focusId: string,
  stageId: string | null,
  panelWidth: number
): { shown: HostView[]; rest: HostView[] } {
  if (vis.length <= RAIL_ALL) return { shown: vis, rest: [] }
  const cap = railCap(panelWidth)
  const pick: HostView[] = []
  const add = (h: HostView | undefined) => {
    if (h && pick.length < cap && !pick.includes(h)) pick.push(h)
  }
  for (const id of prefs.hosts.pinnedIds) add(vis.find((h) => h.id === id))
  add(vis.find((h) => h.id === focusId))
  add(vis.find((h) => h.id === stageId))
  attention(prefs, vis).forEach(add)
  vis
    .slice()
    .sort((a, b) => (pressure(b)?.v ?? 0) - (pressure(a)?.v ?? 0))
    .forEach(add)
  return { shown: vis.filter((h) => pick.includes(h)), rest: vis.filter((h) => !pick.includes(h)) }
}

/** Case-insensitive match on alias, hostname, id and OS name. */
export function hostMatches(h: HostView, alias: string, q: string): boolean {
  const s = q.trim().toLowerCase()
  if (!s) return true
  return [alias, h.name, h.id, h.info?.osLabel ?? '', h.info?.hostname ?? ''].some((x) => x.toLowerCase().includes(s))
}

/**
 * Resolves user-configured overrides for a host. For paired runtime hosts (`runtime:<envId>`),
 * falls back to legacy `runtime:<envName>` keys when no direct `runtime:<envId>` entry exists.
 */
export function hostOverrideOf(prefs: Prefs, h: Pick<HostView, 'id' | 'name'>): HostOverride | undefined {
  const direct = prefs.hosts.overrides[h.id]
  if (direct) return direct
  if (h.id.startsWith('runtime:') && h.name) {
    const legacyKey = `runtime:${h.name}`
    if (legacyKey !== h.id) {
      const exact = prefs.hosts.overrides[legacyKey]
      if (exact) return exact
      const lower = legacyKey.toLowerCase()
      for (const [k, v] of Object.entries(prefs.hosts.overrides)) {
        if (k.toLowerCase() === lower) return v
      }
    }
  }
  return undefined
}

export function aliasOf(prefs: Prefs, h: HostView): string {
  return hostOverrideOf(prefs, h)?.alias || h.name
}

export function batterySev(pct: number, prefs?: Prefs | null): Sev {
  if (prefs && !prefs.alerts.enabled) return 'ok'
  return pct <= 10 ? 'crit' : pct <= 20 ? 'warn' : 'ok'
}
