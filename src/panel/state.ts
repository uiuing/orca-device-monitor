// Panel state: the worker's snapshot (kept current by deltas) plus local UI state, and the
// derived views the renderers share.

import { HISTORY_MAX_POINTS, HISTORY_WINDOW_MS } from './constants.ts'
import { aliasOf, isHidden, railHosts, visibleHosts } from '../shared/health.ts'
import { columnsToPoints } from '../shared/history.ts'
import { normLocale, tr, type Tr } from '../shared/i18n.ts'
import { normalizePrefs, type Prefs } from '../shared/prefs.ts'
import type {
  Cadence,
  DiagKind,
  DiagPayload,
  HistColumns,
  HistPoint,
  HostView,
  LedgerRow,
  Locale,
  Notice,
  PowerState,
  Snapshot,
  SnapshotDelta,
  ViewMode
} from '../shared/types.ts'

export type SparkMetric = 'cpu' | 'mem' | 'gpu' | 'net'

export interface SparkHover {
  hostId: string
  metric: SparkMetric
  frac: number
}

export interface Ui {
  view: ViewMode
  selected: string | null
  drawerOpen: boolean
  diag: DiagKind | null
  procSort: 'cpu' | 'rss'
  procQuery: string
  procMore: boolean
  coresMore: boolean
  sparkHover: SparkHover | null
  ovQuery: string
  hostQuery: string
  testResult: Record<string, { ok: boolean; t: string; busy?: boolean }>
  bindDraft: Record<string, string>
  probing: boolean
  toast: string | null
  notice: { t: string; kind: 'warn' | 'info' } | null
  configMsg: { t: string; ok: boolean } | null
  width: number
}

export interface State {
  ready: boolean
  version: string
  repository: string
  locale: Locale
  localeConfirmed: boolean
  canOpenExternal: boolean
  prefs: Prefs
  power: PowerState
  cadence: Cadence
  focusId: string
  trackedId: string | null
  hosts: HostView[]
  sshCandidates: string[]
  history: Map<string, HistPoint[]>
  diag: DiagPayload | null
  ledger: LedgerRow[]
  workerNotice: Notice | null
  statusBarSupported: boolean
  ui: Ui
}

export const S: State = {
  ready: false,
  version: '0.1.3',
  repository: 'https://github.com/uiuing/orca-device-monitor',
  locale: 'en-US',
  localeConfirmed: false,
  canOpenExternal: false,
  prefs: normalizePrefs(null),
  power: { source: 'ac', pct: null, profile: 'smart', realtimeUntil: null },
  cadence: { local: 15, tracked: 15, others: 30, diag: 15, dgpu: true, disk: 60, eff: 'ac' },
  focusId: 'local',
  trackedId: null,
  hosts: [],
  sshCandidates: [],
  history: new Map(),
  diag: null,
  ledger: [],
  workerNotice: null,
  statusBarSupported: true,
  ui: {
    view: 'overview',
    selected: null,
    drawerOpen: false,
    diag: null,
    procSort: 'cpu',
    procQuery: '',
    procMore: false,
    coresMore: false,
    sparkHover: null,
    ovQuery: '',
    hostQuery: '',
    testResult: {},
    bindDraft: {},
    probing: false,
    toast: null,
    notice: null,
    configMsg: null,
    width: 360
  }
}

export const L: Tr = (zh, en) => tr(S.locale)(zh, en)

export function setLocale(raw: unknown): void {
  S.locale = normLocale(raw)
}

export function applySnapshot(s: Snapshot): void {
  S.ready = true
  S.version = s.version || S.version
  S.repository = s.repository || S.repository
  S.prefs = normalizePrefs(s.prefs)
  S.power = s.power
  S.cadence = s.cadence
  S.focusId = s.focusId
  S.trackedId = s.trackedId
  S.hosts = s.hosts
  S.sshCandidates = Array.isArray(s.sshCandidates) ? s.sshCandidates : []
  S.history = new Map(Object.entries(s.history ?? {}).map(([id, cols]) => [id, columnsToPoints(cols)]))
  S.diag = s.diag
  S.ledger = s.ledger
  S.workerNotice = s.notice
  S.statusBarSupported = s.statusBarSupported
  if (s.stageId && s.hosts.some((h) => h.id === s.stageId)) {
    S.ui.selected = s.stageId
    S.ui.view = 'detail'
  }
}

export function applyDelta(d: SnapshotDelta): void {
  const byId = new Map(S.hosts.map((h, i) => [h.id, i]))
  for (const h of d.hosts) {
    const i = byId.get(h.id)
    if (i == null) S.hosts.push(h)
    else S.hosts[i] = h
  }
  if (d.removed.length) {
    S.hosts = S.hosts.filter((h) => !d.removed.includes(h.id))
    for (const id of d.removed) S.history.delete(id)
  }
  for (const [id, cols] of Object.entries(d.points)) {
    const pts = columnsToPoints(cols)
    if (!pts.length) continue
    const cur = S.history.get(id) ?? []
    const last = cur.length ? cur[cur.length - 1].t : 0
    for (const p of pts) if (p.t > last) cur.push(p)
    const cut = (cur.length ? cur[cur.length - 1].t : 0) - HISTORY_WINDOW_MS
    while (cur.length && cur[0].t < cut) cur.shift()
    if (cur.length > HISTORY_MAX_POINTS) cur.splice(0, cur.length - HISTORY_MAX_POINTS)
    S.history.set(id, cur)
  }
  if (d.diag !== undefined) S.diag = d.diag
  S.power = d.power
  S.cadence = d.cadence
  S.focusId = d.focusId
  S.trackedId = d.trackedId
  S.ledger = d.ledger
  if (d.prefs) S.prefs = normalizePrefs(d.prefs)
  if (d.notice !== undefined) S.workerNotice = d.notice
  if (Array.isArray(d.sshCandidates)) S.sshCandidates = d.sshCandidates
}

/** Merges full-resolution on-demand columnar history while preserving any newer delta points. */
export function mergeHostHistory(hostId: string, cols: HistColumns): void {
  const full = columnsToPoints(cols)
  if (!full.length) return
  const cur = S.history.get(hostId) ?? []
  const lastFull = full[full.length - 1].t
  for (const p of cur) {
    if (p.t > lastFull) full.push(p)
  }
  const cut = full[full.length - 1].t - HISTORY_WINDOW_MS
  while (full.length && full[0].t < cut) full.shift()
  if (full.length > HISTORY_MAX_POINTS) full.splice(0, full.length - HISTORY_MAX_POINTS)
  S.history.set(hostId, full)
}

// ---------------------------------------------------------------------------------------------
// Derived

export const visible = (): HostView[] => visibleHosts(S.prefs, S.hosts, S.focusId)
export const hostById = (id: string | null | undefined): HostView | undefined => (id ? S.hosts.find((h) => h.id === id) : undefined)
export const alias = (h: HostView): string => aliasOf(S.prefs, h)
export const bigFleet = (): boolean => visible().length > 6
export const hiddenCount = (): number => S.hosts.filter((h) => isHidden(S.prefs, h.id)).length

export function detailHost(): HostView | undefined {
  const vis = visible()
  if (!S.ui.selected) return undefined
  return vis.find((h) => h.id === S.ui.selected) ?? hostById(S.ui.selected)
}

export function currentView(): ViewMode {
  if (S.ui.view === 'detail' && detailHost()) return 'detail'
  return 'overview'
}

export function rail(): { shown: HostView[]; rest: HostView[] } {
  const railWidth = Math.min(S.ui.width, 780)
  return railHosts(S.prefs, visible(), S.focusId, detailHost()?.id ?? null, railWidth)
}

export const hist = (id: string): HistPoint[] => S.history.get(id) ?? []

/** The chart's right edge: the newest sample, so a clock difference between the client and the
 *  worker's machine never shifts the trace. */
export function chartNow(h: HostView): number {
  const pts = hist(h.id)
  return pts.length ? pts[pts.length - 1].t : (h.metrics?.at ?? Date.now())
}

/** Diagnostics sections available for a host: Processes, Disk, Cores, Sensors. */
export function diagList(h: HostView): { k: DiagKind; label: string }[] {
  if (h.status !== 'full' || !h.metrics) return []
  return [
    { k: 'procs', label: L('进程', 'Processes') },
    { k: 'disk', label: L('磁盘', 'Disk') },
    { k: 'cores', label: L('分核', 'Cores') },
    { k: 'sensors', label: L('传感器', 'Sensors') }
  ]
}

export function activeDiag(h: HostView | undefined): DiagKind | null {
  if (!h || !S.ui.diag || currentView() !== 'detail') return null
  return diagList(h).some((d) => d.k === S.ui.diag) ? S.ui.diag : null
}
