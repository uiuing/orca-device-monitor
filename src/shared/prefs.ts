// User preferences, stored as one JSON value under `devmon.prefs.v6` in storage:own.
// `normalizePrefs` accepts any value and always returns a complete, valid object.
// `migratePrefsToV6` migrates cleanly from `devmon.prefs.v5` (preserving valid user settings while
// initializing `alerts.enabled` to `false`) as well as `devmon.prefs.v4`, `v3`, `v2`, or `v1`
// (preserving user-owned host customizations and temperature unit onto fresh v6 defaults).

import type { ChartWindow, Profile } from './types.ts'

export const PREFS_KEY = 'devmon.prefs.v6'
export const LEGACY_PREFS_V5_KEY = 'devmon.prefs.v5'
export const LEGACY_PREFS_V4_KEY = 'devmon.prefs.v4'
export const LEGACY_PREFS_V3_KEY = 'devmon.prefs.v3'
export const LEGACY_PREFS_V2_KEY = 'devmon.prefs.v2'
export const LEGACY_PREFS_V1_KEY = 'devmon.prefs.v1'
export const LOCALE_KEY = 'devmon.locale.v1'
export const REALTIME_AUTO_REVERT_MIN = 5

export const CHART_WINDOW_MS: Record<ChartWindow, number> = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000
}

export type TrackMode = 'follow-agent' | 'pin-device' | 'auto-hottest'
export type OverviewDensity = 'cards' | 'compact'
export type UsageThresholdKey = 'cpu' | 'memory' | 'disk'

export interface HostOverride {
  alias?: string
  sshHost?: string
}

export interface CustomSshHost {
  id: string
  alias: string
  sshHost: string
}

export interface Prefs {
  power: {
    profile: Profile
  }
  alerts: {
    enabled: boolean
  }
  view: {
    overviewDensity: OverviewDensity
  }
  metrics: {
    disk: boolean
    network: boolean
    battery: boolean
  }
  statusBar: {
    enabled: boolean
    trackMode: TrackMode
    pinnedHostId: string
    fields: {
      hostName: boolean
      cpu: boolean
      memory: boolean
      disk: boolean
      temp: boolean
      gpu: boolean
      gpuTemp: boolean
    }
  }
  hosts: {
    order: string[]
    pinnedIds: string[]
    hiddenIds: string[]
    overrides: Record<string, HostOverride>
    customSshHosts: CustomSshHost[]
  }
  display: {
    tempUnit: 'C' | 'F'
    chartWindow: ChartWindow
  }
}

export function defaultPrefs(): Prefs {
  return {
    power: { profile: 'smart' },
    alerts: { enabled: false },
    view: { overviewDensity: 'cards' },
    metrics: {
      disk: true,
      network: false,
      battery: false
    },
    statusBar: {
      enabled: true,
      trackMode: 'follow-agent',
      pinnedHostId: 'local',
      fields: {
        hostName: true,
        cpu: true,
        memory: true,
        disk: false,
        temp: false,
        gpu: false,
        gpuTemp: false
      }
    },
    hosts: {
      order: [],
      pinnedIds: [],
      hiddenIds: [],
      overrides: {},
      customSshHosts: []
    },
    display: {
      tempUnit: 'C',
      chartWindow: '1h'
    }
  }
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const pick = <T>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback)
const strList = (v: unknown, max = 512): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200))].slice(0, max) : []

/** Characters that never belong in an SSH destination; refusing them keeps it a single argument. */
export function validSshHost(s: string): boolean {
  if (!/^[A-Za-z0-9._@:\-[\]%]{1,255}$/.test(s) || s.startsWith('-')) return false
  const at = s.indexOf('@')
  if (at >= 0) {
    if (s.indexOf('@', at + 1) >= 0) return false
    const user = s.slice(0, at)
    const host = s.slice(at + 1)
    if (!user || !host || host.startsWith('-')) return false
  }
  return true
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const isSafeId = (id: string): boolean => id.length > 0 && id.length <= 200 && !FORBIDDEN_KEYS.has(id) && !/[\u0000-\u001f]/.test(id)

function normalizeOverrides(raw: unknown): Record<string, HostOverride> {
  const out: Record<string, HostOverride> = {}
  if (!isObj(raw)) return out
  for (const [id, o] of Object.entries(raw).slice(0, 512)) {
    if (!isObj(o) || !isSafeId(id)) continue
    const ov: HostOverride = {}
    if (typeof o.alias === 'string' && o.alias.trim()) ov.alias = o.alias.trim().slice(0, 24)
    if (typeof o.sshHost === 'string' && validSshHost(o.sshHost.trim())) ov.sshHost = o.sshHost.trim()
    if (ov.alias || ov.sshHost) out[id] = ov
  }
  return out
}

function normalizeCustomSshHosts(raw: unknown): CustomSshHost[] {
  const out: CustomSshHost[] = []
  if (!Array.isArray(raw)) return out
  const seen = new Set<string>()
  for (const c of raw.slice(0, 128)) {
    if (!isObj(c)) continue
    const alias = typeof c.alias === 'string' ? c.alias.trim().slice(0, 24) : ''
    const sshHost = typeof c.sshHost === 'string' ? c.sshHost.trim() : ''
    if (!alias || !validSshHost(sshHost)) continue
    const id = typeof c.id === 'string' && c.id.startsWith('custom:') && isSafeId(c.id) ? c.id : customHostId(alias)
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ id, alias, sshHost })
  }
  return out
}

export function normalizePrefs(input: unknown): Prefs {
  const d = defaultPrefs()
  if (!isObj(input)) return d
  const p = input as Obj
  const power = isObj(p.power) ? p.power : {}
  const alerts = isObj(p.alerts) ? p.alerts : {}
  const view = isObj(p.view) ? p.view : {}
  const metrics = isObj(p.metrics) ? p.metrics : {}
  const sb = isObj(p.statusBar) ? p.statusBar : {}
  const fields = isObj(sb.fields) ? sb.fields : {}
  const hosts = isObj(p.hosts) ? p.hosts : {}
  const display = isObj(p.display) ? p.display : {}

  return {
    power: {
      profile: pick(power.profile, ['smart', 'eco', 'realtime'] as const, d.power.profile)
    },
    alerts: {
      enabled: bool(alerts.enabled, d.alerts.enabled)
    },
    view: {
      overviewDensity: pick(view.overviewDensity, ['cards', 'compact'] as const, d.view.overviewDensity)
    },
    metrics: {
      disk: bool(metrics.disk, d.metrics.disk),
      network: bool(metrics.network, d.metrics.network),
      battery: bool(metrics.battery, d.metrics.battery)
    },
    statusBar: {
      enabled: bool(sb.enabled, d.statusBar.enabled),
      trackMode: pick(sb.trackMode, ['follow-agent', 'pin-device', 'auto-hottest'] as const, d.statusBar.trackMode),
      pinnedHostId: typeof sb.pinnedHostId === 'string' && sb.pinnedHostId ? sb.pinnedHostId : d.statusBar.pinnedHostId,
      fields: {
        hostName: bool(fields.hostName, d.statusBar.fields.hostName),
        cpu: bool(fields.cpu, d.statusBar.fields.cpu),
        memory: bool(fields.memory, d.statusBar.fields.memory),
        disk: bool(fields.disk, d.statusBar.fields.disk),
        temp: bool(fields.temp, d.statusBar.fields.temp),
        gpu: bool(fields.gpu, d.statusBar.fields.gpu),
        gpuTemp: bool(fields.gpuTemp, d.statusBar.fields.gpuTemp)
      }
    },
    hosts: {
      order: strList(hosts.order),
      pinnedIds: strList(hosts.pinnedIds),
      hiddenIds: strList(hosts.hiddenIds),
      overrides: normalizeOverrides(hosts.overrides),
      customSshHosts: normalizeCustomSshHosts(hosts.customSshHosts ?? hosts.customHosts)
    },
    display: {
      tempUnit: pick(display.tempUnit, ['C', 'F'] as const, d.display.tempUnit),
      chartWindow: pick(display.chartWindow, ['15m', '1h', '6h'] as const, d.display.chartWindow)
    }
  }
}

/**
 * Migrates a legacy `devmon.prefs.v5`, `v4`, `v3`, `v2`, or `v1` object onto `devmon.prefs.v6`:
 * - From `v5`: preserves valid user settings (hosts, display, cadence, density, panel metrics,
 *   status bar fields) while initializing `alerts.enabled` to `false`.
 * - From `v4`–`v1`: preserves user-owned host customizations (`order`, `pinnedIds`, `hiddenIds`,
 *   `overrides`, `customSshHosts`) and `display.tempUnit`, while resetting cadence, overview density,
 *   history window (`1h`), panel metric toggles (`disk: true`), status bar defaults (`temp: false`,
 *   `disk: false`, `gpuTemp: false`, `trackMode: 'follow-agent'`), and `alerts.enabled: false`.
 */
export function migratePrefsToV6(legacy: unknown, fromVersion: 'v5' | 'legacy' = 'legacy'): Prefs {
  const d = defaultPrefs()
  if (!isObj(legacy)) return d
  if (fromVersion === 'v5') {
    return normalizePrefs({
      ...legacy,
      alerts: { enabled: false }
    })
  }
  const hosts = isObj(legacy.hosts) ? legacy.hosts : {}
  const display = isObj(legacy.display) ? legacy.display : {}
  return normalizePrefs({
    ...d,
    hosts: {
      order: strList(hosts.order),
      pinnedIds: strList(hosts.pinnedIds),
      hiddenIds: strList(hosts.hiddenIds),
      overrides: normalizeOverrides(hosts.overrides),
      customSshHosts: normalizeCustomSshHosts(hosts.customSshHosts ?? hosts.customHosts)
    },
    display: {
      ...d.display,
      tempUnit: pick(display.tempUnit, ['C', 'F'] as const, d.display.tempUnit)
    }
  })
}

function fnv1aHex(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

export function customHostId(alias: string): string {
  const trimmed = alias.trim()
  const slug = trimmed.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!slug) return 'custom:' + fnv1aHex(trimmed)
  if (/[^\x00-\x7f]/.test(trimmed)) return 'custom:' + slug.slice(0, 39) + '-' + fnv1aHex(trimmed)
  return 'custom:' + slug.slice(0, 48)
}

/** Reads a dotted path such as `statusBar.fields.cpu`. */
export function getPath(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), obj)
}

/** Returns a copy of `prefs` with one dotted path set, then normalized. */
export function setPath(prefs: Prefs, path: string, value: unknown): Prefs {
  const copy = JSON.parse(JSON.stringify(prefs)) as Obj
  const keys = path.split('.')
  let o: Obj = copy
  for (const k of keys.slice(0, -1)) {
    if (!isObj(o[k])) o[k] = {}
    o = o[k] as Obj
  }
  o[keys[keys.length - 1]] = value
  return normalizePrefs(copy)
}

export interface HostIdentityHint {
  name?: string
  hostname?: string
  sshHost?: string
}

// Keep the original schema ID so old and new versions can import each other's settings.
export const PREFS_FILE_SCHEMA = 'vitals.prefs.v1'

export interface ExportedPrefsEnvelope {
  schema: typeof PREFS_FILE_SCHEMA
  exportedAt: string
  prefs: Prefs
  hostHints: Record<string, HostIdentityHint>
}

export interface HostIdentityLike {
  id: string
  name: string
  sshHost?: string | null
  info?: { hostname?: string } | null
}

const MAX_IMPORT_BYTES = 512 * 1024

/** Serializes preferences plus lightweight host identity hints for cross-machine rebinding. */
export function exportPrefsJson(prefs: Prefs, hosts: readonly HostIdentityLike[], now = Date.now()): string {
  const hostHints: Record<string, HostIdentityHint> = {}
  for (const h of hosts) {
    if (!h.id || h.id === 'local') continue
    const hint: HostIdentityHint = {}
    if (h.name) hint.name = h.name
    if (h.info?.hostname) hint.hostname = h.info.hostname
    if (h.sshHost) hint.sshHost = h.sshHost
    else if (h.id.startsWith('ssh:')) hint.sshHost = h.id.slice(4)
    if (hint.name || hint.hostname || hint.sshHost) hostHints[h.id] = hint
  }
  const envelope: ExportedPrefsEnvelope = {
    schema: PREFS_FILE_SCHEMA,
    exportedAt: new Date(now).toISOString(),
    prefs: normalizePrefs(prefs),
    hostHints
  }
  return JSON.stringify(envelope, null, 2)
}

export type ImportPrefsResult =
  | { ok: true; prefs: Prefs; reboundCount: number }
  | { ok: false; error: 'too_large' | 'invalid_json' | 'invalid_format' }

const PREF_TOP_KEYS = ['power', 'alerts', 'view', 'metrics', 'statusBar', 'hosts', 'display'] as const

/**
 * Parses and normalizes a Device Monitor configuration (supports both versioned
 * envelopes and raw prefs JSON). Rebinds cross-machine host IDs (`overrides`, `order`,
 * `pinnedIds`, `hiddenIds`, `statusBar.pinnedHostId`) using secondary hostname / SSH alias keys.
 */
export function importPrefsJson(rawJson: string, currentHosts: readonly HostIdentityLike[]): ImportPrefsResult {
  if (typeof rawJson !== 'string' || rawJson.length === 0) {
    return { ok: false, error: 'invalid_json' }
  }
  if (rawJson.length > MAX_IMPORT_BYTES) {
    return { ok: false, error: 'too_large' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return { ok: false, error: 'invalid_json' }
  }
  if (!isObj(parsed)) return { ok: false, error: 'invalid_format' }

  let rawPrefs: unknown
  let rawHints: Obj = {}
  if (parsed.schema === PREFS_FILE_SCHEMA) {
    if (!isObj(parsed.prefs)) return { ok: false, error: 'invalid_format' }
    rawPrefs = parsed.prefs
    if (isObj(parsed.hostHints)) rawHints = parsed.hostHints
  } else if (PREF_TOP_KEYS.some((k) => k in parsed)) {
    rawPrefs = parsed
  } else {
    return { ok: false, error: 'invalid_format' }
  }

  const base = normalizePrefs(rawPrefs)
  const exactIds = new Set(currentHosts.map((h) => h.id))
  const bySsh = new Map<string, string>()
  const byHost = new Map<string, string>()
  const byName = new Map<string, string>()
  for (const h of currentHosts) {
    if (!h.id || h.id === 'local') continue
    if (h.sshHost) bySsh.set(h.sshHost.toLowerCase(), h.id)
    if (h.id.startsWith('ssh:')) bySsh.set(h.id.slice(4).toLowerCase(), h.id)
    if (h.info?.hostname) byHost.set(h.info.hostname.toLowerCase(), h.id)
    if (h.name) byName.set(h.name.toLowerCase(), h.id)
  }

  const rebindMap = new Map<string, string>()
  const resolveId = (oldId: string): string => {
    if (!isSafeId(oldId) || oldId === 'local' || oldId.startsWith('custom:') || exactIds.has(oldId)) return oldId
    const cached = rebindMap.get(oldId)
    if (cached) return cached
    const hint = Object.hasOwn(rawHints, oldId) && isObj(rawHints[oldId]) ? (rawHints[oldId] as HostIdentityHint) : undefined
    const ov = Object.hasOwn(base.hosts.overrides, oldId) ? base.hosts.overrides[oldId] : undefined
    const sshCandidates = [ov?.sshHost, hint?.sshHost, oldId.startsWith('ssh:') ? oldId.slice(4) : undefined]
    for (const s of sshCandidates) {
      if (typeof s === 'string' && s.trim()) {
        const hit = bySsh.get(s.trim().toLowerCase())
        if (hit) {
          rebindMap.set(oldId, hit)
          return hit
        }
      }
    }
    const hostCandidates = [hint?.hostname, hint?.name, oldId.startsWith('runtime:') ? oldId.slice(8) : undefined]
    for (const nm of hostCandidates) {
      if (typeof nm === 'string' && nm.trim()) {
        const low = nm.trim().toLowerCase()
        const hit = byHost.get(low) ?? byName.get(low)
        if (hit) {
          rebindMap.set(oldId, hit)
          return hit
        }
      }
    }
    return oldId
  }

  const nextOverrides: Record<string, HostOverride> = {}
  for (const [id, ov] of Object.entries(base.hosts.overrides)) {
    if (!isSafeId(id)) continue
    const target = resolveId(id)
    if (isSafeId(target) && !Object.hasOwn(nextOverrides, target)) nextOverrides[target] = { ...ov }
  }
  const mapList = (list: string[]) => [...new Set(list.filter(isSafeId).map(resolveId).filter(isSafeId))]
  const rebound: Prefs = normalizePrefs({
    ...base,
    statusBar: {
      ...base.statusBar,
      pinnedHostId: resolveId(base.statusBar.pinnedHostId)
    },
    hosts: {
      ...base.hosts,
      order: mapList(base.hosts.order),
      pinnedIds: mapList(base.hosts.pinnedIds),
      hiddenIds: mapList(base.hosts.hiddenIds),
      overrides: nextOverrides
    }
  })
  return { ok: true, prefs: rebound, reboundCount: rebindMap.size }
}
