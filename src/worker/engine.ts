// The sampling engine: host discovery, the power-aware scheduler, history, alerts, the status
// bar and the snapshot the panel draws. Orca's API and the collectors come in through `Deps`,
// so tests drive the whole engine with fakes and a manual clock.

import { hostname } from 'node:os'
import { aliasOf, hostOverrideOf, hostSevs, hostWorst, isDown, isHidden, memPct, railHosts, visibleHosts } from '../shared/health.ts'
import { emptyHistColumns } from '../shared/history.ts'
import { normLocale, tr } from '../shared/i18n.ts'
import {
  LEGACY_PREFS_V1_KEY,
  LEGACY_PREFS_V2_KEY,
  LEGACY_PREFS_V3_KEY,
  LEGACY_PREFS_V4_KEY,
  LEGACY_PREFS_V5_KEY,
  LOCALE_KEY,
  migratePrefsToV6,
  normalizePrefs,
  PREFS_KEY,
  REALTIME_AUTO_REVERT_MIN,
  setPath,
  validSshHost,
  type Prefs
} from '../shared/prefs.ts'
import { pickTarget, statusItems, STATUS_ITEM_IDS, type StatusItem } from '../shared/statusbar.ts'
import type {
  AgentView,
  Cadence,
  DiagKind,
  DiagPayload,
  HistColumns,
  HistPoint,
  HostView,
  Locale,
  Notice,
  PowerSource,
  Snapshot,
  SnapshotDelta,
  ViewMode,
  WorkspaceView
} from '../shared/types.ts'
import { AlertGate } from './alerts.ts'
import { defaultCaps } from './caps.ts'
import type { LocalCollector, LocalSample } from './collectors/local.ts'
import { liveChildren } from './exec.ts'
import { isGitHostingDomain, type ExcludedOrcaEnv, type OrcaCliDiscovery, type OrcaEnvEntry } from './orca-cli.ts'
import { backoffSec, cadence, isTimeJump, ledger, localPowerCheckSec, periodOf, realtimeRevert, type PolicyInput } from './policy.ts'
import { cleanupControlDir, runtimeEnvironment, SSH_CLOSE_TIMEOUT_MS, type orcaBasic, type RemoteCollector, type SampleOutcome } from './remote.ts'
import type { RemoteResult } from './collectors/remote-script.ts'
import { Ring } from './ring.ts'

export const REPOSITORY = 'https://github.com/uiuing/orca-device-monitor'
export const MAX_REMOTE_CONCURRENCY = 4
export const MAX_AGENT_RPC_CONCURRENCY = 6
export const SESSION_LEASE_MS = 6000
export const SESSION_RENEW_MS = 2500
export const PANEL_GRACE_MS = 2500
export const RESUME_GRACE_MS = 2000
export const FOCUS_POLL_MS = 5000
const STAGGER_MS = 150
const DELTA_MIN_MS = 1000
const OFFLINE_AFTER = 3
const MAX_PEAKS = 128
const STALE_LOCAL_DELTA_MS = 5 * 60_000

export interface WorkspaceRow {
  id: string
  name: string
  branch: string | null
  hostId: string | null
  status?: { state: string; terminalCount: number } | null
}

export interface AgentRow {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: AgentView['state']
  stateStartedAt: number
}

/** Everything the engine needs from the outside world. */
export interface Deps {
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  log(msg: string): void
  storageGet(key: string): Promise<unknown>
  storageSet(key: string, value: unknown): Promise<void>
  settingsGet(key: string): Promise<unknown>
  settingsSet(key: string, value: unknown): Promise<void>
  /** Workspaces on every host, null when the host API is unavailable. */
  listWorkspaces(): Promise<WorkspaceRow[] | null>
  listAgents(workspaceId: string): Promise<AgentRow[] | null>
  focusedWorkspace(): Promise<string | null>
  notify(title: string, body: string): Promise<void>
  /** Resolves false when the client has no status bar (Orca Web, headless). */
  statusBarUpdate(item: { id: string; visible: boolean } & Partial<StatusItem>): Promise<boolean>
  post(event: string, payload: unknown): void
  local(): Promise<LocalCollector>
  /** Running WSL distributions on Windows. */
  wslDistros(): Promise<string[]>
  /** Paired servers and friendly local host name from the Orca CLI. */
  orcaDiscovery?: () => Promise<OrcaCliDiscovery>
  /** Read-only non-wildcard host aliases read from ~/.ssh/config. */
  sshConfigAliases?: () => Promise<string[]>
  /** Official Orca remote focus reader (`profile-state.db` via read-only `node:sqlite`). */
  readOrcaFocus?: () => Promise<string | null>
  remote(target: { kind: 'ssh'; dest: string } | { kind: 'wsl'; distro: string }): RemoteCollector
  basic(environment: string): ReturnType<typeof orcaBasic>
  version: string
}

type Transport = 'local' | 'remote' | 'basic' | 'none'

interface HostState {
  view: HostView
  transport: Transport
  remote: RemoteCollector | null
  remoteKey: string | null
  env: string | null
  ring: Ring
  failures: number
  nextAt: number
  inflight: boolean
  /** The host was found by discovery this round (custom hosts are always kept). */
  seen: boolean
  peaks: Map<string, number>
  nics: { iface: string; rxBps: number; txBps: number }[]
}

export interface UiState {
  stageId: string | null
  view: ViewMode
  diag: { hostId: string; kind: DiagKind } | null
  railIds: string[]
  width: number
}

const emptyView = (id: string, kind: HostView['kind'], name: string): HostView => ({
  id,
  kind,
  name,
  status: 'probing',
  caps: defaultCaps(kind),
  info: null,
  metrics: null,
  lastSeen: null,
  error: null,
  retryInSec: null,
  agents: [],
  workspaces: [],
  period: null,
  custom: false,
  sshHost: null
})

/** Orca's `hostId` of a workspace → the engine's host id. */
export function hostIdOf(orcaHostId: string | null | undefined): string {
  if (!orcaHostId || orcaHostId === 'local') return 'local'
  return orcaHostId
}

/** Display name of a discovered host id (`ssh:prod` → `prod`). */
export function nameOf(id: string): string {
  return id.replace(/^(ssh|runtime|wsl|custom):/, '') || id
}

export class Engine {
  readonly deps: Deps
  prefs: Prefs = normalizePrefs(null)
  locale: Locale
  hosts = new Map<string, HostState>()
  order: string[] = []
  focusId = 'local'
  hottestId: string | null = null
  trackedId: string | null = null
  source: PowerSource = 'ac'
  batteryPct: number | null = null
  realtimeUntil: number | null = null
  panelSessions = new Map<string, number>()
  panelLeases = new Map<string, number>()
  panelOpen = false
  panelClosedSince: number | null = null
  ui: UiState = { stageId: null, view: 'overview', diag: null, railIds: [], width: 360 }
  notice: Notice | null = null
  diag: DiagPayload | null = null
  statusBarSupported = true
  sshCandidates: string[] = []
  seq = 0
  private noticeSeq = 0
  private localePersisted = false
  private hottestSwitchAt = 0
  private focusedWorkspaceId: string | null = null
  private orcaFocusHostId: string | null = null
  private focusPollNextAt = 0
  private focusPollInflight = false
  private localFriendlyName: string | null = null
  private envById = new Map<string, OrcaEnvEntry>()
  private envByName = new Map<string, OrcaEnvEntry>()
  private sshHostById = new Map<string, string>()
  private excludedEnvById = new Map<string, ExcludedOrcaEnv>()
  private excludedEnvByName = new Map<string, ExcludedOrcaEnv>()
  private wslByLower = new Map<string, string>()
  private alertGate = new AlertGate()
  private lastSyncedProfile: string | null = null
  private lastSyncedSbEnabled: boolean | null = null
  private local: LocalCollector | null = null
  private timers = new Set<unknown>()
  private timer: unknown = null
  private timerSetAt = 0
  private timerDelay = 0
  private resuming = false
  private resumeUntil = 0
  private powerCheckNextAt = 0
  private powerCheckInflight = false
  private queue: string[] = []
  private running = 0
  private slotWaiters: ((ok: boolean) => void)[] = []
  private lastLaunch = 0
  private deltaTimer: unknown = null
  private lastDeltaAt = 0
  private dirty = new Set<string>()
  private removed = new Set<string>()
  private lastPosted = new Map<string, number>()
  private prefsDirty = false
  private sshCandidatesDirty = false
  private sbCache = new Map<string, string>()
  private sbAccentUntil = 0
  private diagNextAt = 0
  private diagInflight = false
  private dgpuOnce = false
  private closeTimer: unknown = null
  private leaseTimer: unknown = null
  private discoverAt = 0
  private agentsTimer: unknown = null
  private orcaRefreshPending = false
  private stopped = false
  private migratingSettings = false
  private workspaces: WorkspaceRow[] = []

  constructor(deps: Deps) {
    this.deps = deps
    this.locale = normLocale(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '')
  }

  private setTrackedTimer(fn: () => void, ms: number): unknown {
    if (this.stopped) return null
    let handle: unknown = null
    handle = this.deps.setTimer(() => {
      this.timers.delete(handle)
      if (this.stopped) return
      fn()
    }, ms)
    this.timers.add(handle)
    return handle
  }

  private clearTrackedTimer(handle: unknown): void {
    if (handle == null) return
    this.timers.delete(handle)
    this.deps.clearTimer(handle)
  }

  // ---------------------------------------------------------------------------------------
  // Lifecycle

  async start(): Promise<void> {
    const [storedV6, storedLocale] = await Promise.all([this.deps.storageGet(PREFS_KEY), this.deps.storageGet(LOCALE_KEY)])
    let migrated = false
    if (storedV6 != null) {
      this.prefs = normalizePrefs(storedV6)
    } else {
      const legacyV5 = await this.deps.storageGet(LEGACY_PREFS_V5_KEY).catch(() => null)
      if (legacyV5 != null) {
        this.prefs = migratePrefsToV6(legacyV5, 'v5')
        migrated = true
        await this.deps.storageSet(PREFS_KEY, this.prefs as never).catch(() => undefined)
      } else {
        const legacyV4 = await this.deps.storageGet(LEGACY_PREFS_V4_KEY).catch(() => null)
        const legacyV3 = legacyV4 ?? (await this.deps.storageGet(LEGACY_PREFS_V3_KEY).catch(() => null))
        const legacyV2 = legacyV3 ?? (await this.deps.storageGet(LEGACY_PREFS_V2_KEY).catch(() => null))
        const legacy = legacyV2 ?? (await this.deps.storageGet(LEGACY_PREFS_V1_KEY).catch(() => null))
        if (legacy != null) {
          this.prefs = migratePrefsToV6(legacy, 'legacy')
          migrated = true
          await this.deps.storageSet(PREFS_KEY, this.prefs as never).catch(() => undefined)
        } else {
          this.prefs = normalizePrefs(null)
        }
      }
    }
    if (typeof storedLocale === 'string') {
      this.locale = normLocale(storedLocale)
      this.localePersisted = true
    }
    if (migrated) {
      this.migratingSettings = true
      try {
        await Promise.all([
          this.deps.settingsSet('powerProfile', this.prefs.power.profile).catch(() => undefined),
          this.deps.settingsSet('statusBarEnabled', this.prefs.statusBar.enabled).catch(() => undefined)
        ])
        this.lastSyncedProfile = this.prefs.power.profile
        this.lastSyncedSbEnabled = this.prefs.statusBar.enabled
      } finally {
        this.migratingSettings = false
      }
    } else {
      await this.reconcileSettings()
      this.lastSyncedProfile = this.prefs.power.profile
      this.lastSyncedSbEnabled = this.prefs.statusBar.enabled
    }
    if (this.prefs.power.profile === 'realtime') this.realtimeUntil = this.deps.now() + REALTIME_AUTO_REVERT_MIN * 60_000
    this.ensureHost('local', 'local', hostname() || 'localhost').transport = 'local'
    // Sync status bar immediately so the right-aligned slot initializes cleanly.
    this.updateTracked()
    await this.updateStatusBar().catch((e) => this.deps.log(`statusBar init failed: ${String(e)}`))
    this.local = await this.deps.local()
    await this.discover()
    await this.refreshOrca()
    this.wake()
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const t of [...this.timers]) this.deps.clearTimer(t)
    this.timers.clear()
    this.timer = this.deltaTimer = this.closeTimer = this.leaseTimer = this.agentsTimer = null
    for (const wake of this.slotWaiters.splice(0)) wake(false)
    const closeWithCap = (p: Promise<void>) =>
      new Promise<void>((resolve) => {
        const cap = setTimeout(resolve, SSH_CLOSE_TIMEOUT_MS)
        cap.unref?.()
        p.finally(() => {
          clearTimeout(cap)
          resolve()
        })
      })
    await Promise.allSettled(
      [...this.hosts.values()]
        .filter((h) => h.remote)
        .map((h) => closeWithCap(h.remote!.transport.close().catch(() => undefined)))
    )
    cleanupControlDir()
    await this.local?.close().catch(() => undefined)
  }

  // ---------------------------------------------------------------------------------------
  // Hosts

  private ensureHost(id: string, kind: HostView['kind'], name: string): HostState {
    let h = this.hosts.get(id)
    if (!h) {
      h = {
        view: emptyView(id, kind, name),
        transport: 'none',
        remote: null,
        remoteKey: null,
        env: null,
        ring: new Ring(),
        failures: 0,
        nextAt: 0,
        inflight: false,
        seen: true,
        peaks: new Map(),
        nics: []
      }
      this.hosts.set(id, h)
      this.order.push(id)
      this.dirty.add(id)
    }
    h.seen = true
    return h
  }

  /** Returns the display alias for a host, supporting legacy `runtime:<envName>` override keys. */
  aliasOf(h: HostView): string {
    return aliasOf(this.prefs, h)
  }

  /** Binds each remote host to its transport: SSH (alias / Orca target mapping), WSL, Orca basic mode, or none. */
  private bindTransport(h: HostState): void {
    const v = h.view
    if (v.kind === 'local') return
    const override = hostOverrideOf(this.prefs, v)?.sshHost
    const custom = this.prefs.hosts.customSshHosts.find((c) => c.id === v.id)
    const env = v.id.startsWith('runtime:') ? runtimeEnvironment(v.id) : null
    let dest: string | null = override ?? custom?.sshHost ?? null
    if (!dest && v.id.startsWith('ssh:')) {
      const rawId = nameOf(v.id)
      const mapped = this.sshHostById.get(rawId)
      if (mapped && validSshHost(mapped)) dest = mapped
      else if (validSshHost(rawId)) dest = rawId
    }
    if (!dest && env) {
      const envEntry = this.envById.get(env)
      const targetId = envEntry?.sshTargetId
      const mapped = targetId ? this.sshHostById.get(targetId) : undefined
      if (mapped && validSshHost(mapped)) dest = mapped
    }
    let key: string | null = null
    if (v.kind === 'wsl') key = `wsl:${nameOf(v.id)}`
    else if (dest) key = `ssh:${dest}`
    if (key !== h.remoteKey) {
      void h.remote?.transport.close().catch(() => undefined)
      h.remote = key ? this.deps.remote(key.startsWith('wsl:') ? { kind: 'wsl', distro: nameOf(v.id) } : { kind: 'ssh', dest: dest! }) : null
      h.remoteKey = key
      h.failures = 0
      h.nextAt = 0
      if (v.status !== 'probing') v.status = 'probing'
      v.error = null
      this.dirty.add(v.id)
    }
    v.sshHost = dest
    h.env = env
    h.transport = h.remote ? 'remote' : env ? 'basic' : 'none'
    if (h.transport === 'none') {
      v.status = 'offline'
      v.error = this.tr('未配置 SSH 目标', 'No SSH destination set')
      v.retryInSec = null
    }
    const nextTransport: HostView['caps']['transport'] =
      h.transport === 'basic'
        ? 'orca-basic'
        : v.kind === 'wsl'
          ? 'wsl-exec'
          : h.remote?.transport.transportKind ??
            (process.platform === 'win32'
              ? 'ssh-direct'
              : v.caps.transport === 'ssh-direct'
                ? 'ssh-direct'
                : 'ssh-controlmaster')
    if (v.caps.transport !== nextTransport || v.caps.hostKind !== v.kind) {
      this.dirty.add(v.id)
    }
    v.caps = { ...v.caps, hostKind: v.kind, transport: nextTransport }
  }

  private decodeRuntimeKey(rawKey: string): string {
    try {
      return decodeURIComponent(rawKey)
    } catch {
      return rawKey
    }
  }

  private excludedRuntime(id: string): ExcludedOrcaEnv | undefined {
    if (!id.startsWith('runtime:')) return undefined
    const rawKey = id.slice('runtime:'.length)
    const decoded = this.decodeRuntimeKey(rawKey)
    return (
      this.excludedEnvById.get(rawKey) ??
      this.excludedEnvById.get(decoded) ??
      this.excludedEnvByName.get(decoded.toLowerCase()) ??
      this.excludedEnvByName.get(rawKey.toLowerCase())
    )
  }

  private canonicalHostId(orcaHostId: string | null | undefined): string {
    const raw = hostIdOf(orcaHostId)
    if (raw === 'local') return 'local'
    if (raw.startsWith('runtime:')) {
      const rawKey = raw.slice('runtime:'.length)
      const decoded = this.decodeRuntimeKey(rawKey)
      if (this.envById.has(rawKey)) return `runtime:${rawKey}`
      if (decoded !== rawKey && this.envById.has(decoded)) return `runtime:${decoded}`
      const byName = this.envByName.get(decoded.toLowerCase()) ?? this.envByName.get(rawKey.toLowerCase())
      if (byName) return `runtime:${byName.id}`
      const ex = this.excludedRuntime(raw)
      if (ex?.reason === 'wsl') {
        const wsl = this.wslByLower.get(ex.name.toLowerCase())
        if (wsl) return `wsl:${wsl}`
      }
    }
    return raw
  }

  /**
   * Finds hosts: this machine, paired Orca servers (via CLI environment/host list),
   * hosts of Orca workspaces, running WSL distributions, and user-added custom SSH hosts.
   * Read-only `~/.ssh/config` aliases are exposed as candidates without auto-adding them.
   */
  async discover(): Promise<void> {
    this.discoverAt = this.deps.now()
    for (const h of this.hosts.values()) if (h.view.kind !== 'local') h.seen = false
    const [ws, orcaDisco, wslList, sshAliases] = await Promise.all([
      this.deps.listWorkspaces().catch(() => null),
      this.deps.orcaDiscovery ? this.deps.orcaDiscovery().catch(() => null) : Promise.resolve(null),
      this.deps.wslDistros().catch(() => [] as string[]),
      this.deps.sshConfigAliases ? this.deps.sshConfigAliases().catch(() => [] as string[]) : Promise.resolve([] as string[])
    ])
    if (ws) this.workspaces = ws

    this.envById.clear()
    this.envByName.clear()
    this.sshHostById.clear()
    this.excludedEnvById.clear()
    this.excludedEnvByName.clear()
    this.wslByLower.clear()
    for (const d of wslList) this.wslByLower.set(d.toLowerCase(), d)

    if (orcaDisco) {
      if (orcaDisco.localName) {
        this.localFriendlyName = orcaDisco.localName
        const localHost = this.hosts.get('local')
        if (localHost && localHost.view.name !== orcaDisco.localName) {
          localHost.view.name = orcaDisco.localName
          this.dirty.add('local')
        }
      }
      for (const sh of orcaDisco.sshHosts ?? []) {
        if (sh.id && sh.name) this.sshHostById.set(sh.id, sh.name)
      }
      for (const ex of orcaDisco.excludedEnvs ?? []) {
        this.excludedEnvById.set(ex.id, ex)
        this.excludedEnvByName.set(ex.name.toLowerCase(), ex)
      }
      for (const env of orcaDisco.environments) {
        this.envById.set(env.id, env)
        this.envByName.set(env.name.toLowerCase(), env)
        const id = `runtime:${env.id}`
        const h = this.ensureHost(id, 'paired', env.name)
        if (h.view.name !== env.name) {
          h.view.name = env.name
          this.dirty.add(id)
        }
      }
    }

    for (const d of wslList) this.ensureHost(`wsl:${d}`, 'wsl', d)
    for (const w of this.workspaces) {
      const id = this.canonicalHostId(w.hostId)
      if (id === 'local' || id.startsWith('wsl:')) continue
      if (this.excludedRuntime(id)) continue
      const kind: HostView['kind'] = id.startsWith('runtime:') ? 'paired' : 'ssh'
      const env = id.startsWith('runtime:') ? this.envById.get(id.slice('runtime:'.length)) : undefined
      const sshMappedName = id.startsWith('ssh:') ? this.sshHostById.get(nameOf(id)) : undefined
      const displayName = env?.name ?? sshMappedName ?? nameOf(id)
      const h = this.ensureHost(id, kind, displayName)
      if ((env || sshMappedName) && h.view.name !== displayName) {
        h.view.name = displayName
        this.dirty.add(id)
      }
    }
    for (const c of this.prefs.hosts.customSshHosts) {
      const h = this.ensureHost(c.id, 'ssh', c.alias)
      h.view.custom = true
      h.view.name = c.alias
    }

    // Collect read-only ~/.ssh/config alias candidates for Settings & one-click paired-host binding.
    const nextCandidates: string[] = []
    const seenCand = new Set<string>()
    for (const alias of sshAliases) {
      if (!validSshHost(alias) || isGitHostingDomain(alias) || seenCand.has(alias)) continue
      seenCand.add(alias)
      nextCandidates.push(alias)
    }
    if (JSON.stringify(nextCandidates) !== JSON.stringify(this.sshCandidates)) {
      this.sshCandidates = nextCandidates
      this.sshCandidatesDirty = true
    }

    for (const [id, h] of [...this.hosts]) {
      if (h.view.kind === 'local' || h.seen) continue
      // A host with no workspace left and no saved destination is gone.
      void h.remote?.transport.close().catch(() => undefined)
      this.alertGate.forget(id)
      this.hosts.delete(id)
      this.order = this.order.filter((x) => x !== id)
      this.dirty.delete(id)
      this.lastPosted.delete(id)
      this.removed.add(id)
    }
    for (const h of this.hosts.values()) this.bindTransport(h)
    this.attachWorkspaces()
  }

  private attachWorkspaces(): void {
    const by = new Map<string, WorkspaceView[]>()
    for (const w of this.workspaces) {
      const id = this.canonicalHostId(w.hostId)
      const list = by.get(id) ?? []
      list.push({ id: w.id, name: w.name, branch: w.branch, state: w.status?.state ?? 'inactive' })
      by.set(id, list)
    }
    for (const h of this.hosts.values()) {
      const next = by.get(h.view.id) ?? []
      if (JSON.stringify(next) !== JSON.stringify(h.view.workspaces)) {
        h.view.workspaces = next
        this.dirty.add(h.view.id)
      }
    }
  }

  /** Workspaces, agents and the focused workspace from Orca. */
  async refreshOrca(): Promise<void> {
    this.orcaRefreshPending = false
    const ws = await this.deps.listWorkspaces().catch(() => null)
    if (ws) {
      this.workspaces = ws
      const known = new Set(this.hosts.keys())
      if (
        ws.some((w) => {
          const id = this.canonicalHostId(w.hostId)
          return !known.has(id) && !this.excludedRuntime(id)
        })
      ) {
        await this.discover()
      }
      this.attachWorkspaces()
    }
    const [focused, orcaFocus] = await Promise.all([
      this.deps.focusedWorkspace().catch(() => null),
      this.deps.readOrcaFocus ? this.deps.readOrcaFocus().catch(() => null) : Promise.resolve(null)
    ])
    this.orcaFocusHostId = orcaFocus
    this.setFocusWorkspace(focused)
    const agents = new Map<string, AgentView[]>()
    const busy = this.workspaces.filter((w) => w.status && w.status.state !== 'inactive' && w.status.terminalCount > 0).slice(0, 24)
    let cursor = 0
    const workerCount = Math.min(MAX_AGENT_RPC_CONCURRENCY, busy.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < busy.length && !this.stopped) {
          const w = busy[cursor++]
          const rows = await this.deps.listAgents(w.id).catch(() => null)
          if (!rows) continue
          const hid = this.canonicalHostId(w.hostId)
          const list = agents.get(hid) ?? []
          for (const a of rows) {
            list.push({ terminalId: a.terminalId, title: a.title, agent: a.agent, state: a.state, since: a.stateStartedAt, workspaceId: w.id, workspaceName: w.name, branch: w.branch })
          }
          agents.set(hid, list)
        }
      })
    )
    for (const h of this.hosts.values()) {
      const next = (agents.get(h.view.id) ?? []).sort((a, b) => Number(a.state === 'done') - Number(b.state === 'done') || a.since - b.since)
      if (JSON.stringify(next) !== JSON.stringify(h.view.agents)) {
        h.view.agents = next
        this.dirty.add(h.view.id)
      }
    }
    this.resolveFocus()
    this.afterChange()
  }

  /** Debounced Orca refresh after workspace and agent events. Deferred when UI is inactive. */
  scheduleOrcaRefresh(): void {
    if (this.stopped) return
    if (!this.isUiActive()) {
      this.orcaRefreshPending = true
      return
    }
    if (this.agentsTimer != null) return
    this.agentsTimer = this.setTrackedTimer(() => {
      this.agentsTimer = null
      void this.refreshOrca().catch((e) => this.deps.log(`refresh failed: ${String(e)}`))
    }, 400)
  }

  /** Reads Orca's official profile-state focus (mtime-cached, 0 SQLite queries when unchanged). */
  async syncOrcaFocus(): Promise<void> {
    if (!this.deps.readOrcaFocus || this.stopped || this.focusPollInflight) return
    this.focusPollInflight = true
    try {
      const next = await this.deps.readOrcaFocus().catch(() => null)
      if (this.stopped) return
      if (next !== this.orcaFocusHostId) {
        this.orcaFocusHostId = next
        this.resolveFocus()
      }
    } finally {
      this.focusPollInflight = false
    }
  }

  setFocusWorkspace(workspaceId: string | null | undefined): void {
    this.focusedWorkspaceId = workspaceId ?? null
    this.resolveFocus()
  }

  private resolveFocus(): void {
    let next: string | null = null
    // 1. Official Orca profile-state.db focus (activeWorkspaceExecutionHostId > workspaceHostScope)
    if (this.orcaFocusHostId) {
      const id = this.canonicalHostId(this.orcaFocusHostId)
      if (this.hosts.has(id) && !isHidden(this.prefs, id)) next = id
    }
    // 2. Local workspace.readContext matching
    if (!next && this.focusedWorkspaceId) {
      const w = this.workspaces.find((x) => x.id === this.focusedWorkspaceId)
      if (w) {
        const id = this.canonicalHostId(w.hostId)
        if (this.hosts.has(id) && !isHidden(this.prefs, id)) next = id
      }
    }
    // 3. Active Agent host fallback
    if (!next) {
      const vis = this.views().filter((h) => !isHidden(this.prefs, h.id))
      const working = vis.find((h) => h.agents.some((a) => a.state === 'working'))
      const active = working ?? vis.find((h) => h.agents.some((a) => a.state !== 'done'))
      // 4. Local host fallback
      next = active ? active.id : 'local'
    }
    if (next !== this.focusId) {
      this.focusId = next
      this.afterChange(true)
    }
  }

  // ---------------------------------------------------------------------------------------
  // Policy

  views(): HostView[] {
    return this.order.map((id) => this.hosts.get(id)!.view)
  }

  visible(): HostView[] {
    return visibleHosts(this.prefs, this.views(), this.focusId)
  }

  private policyInput(): PolicyInput {
    return {
      profile: this.prefs.power.profile,
      source: this.source,
      panelOpen: this.panelOpen,
      view: this.ui.view,
      trackMode: this.prefs.statusBar.trackMode
    }
  }

  cadence(): Cadence {
    return cadence(this.policyInput())
  }

  private updateTracked(): void {
    const vis = this.visible()
    const now = this.deps.now()
    const t = pickTarget(this.prefs, vis, this.focusId, this.hottestId, {
      panelOpen: this.panelOpen,
      onBattery: this.source !== 'ac',
      now,
      lastSwitchAt: this.hottestSwitchAt
    })
    if (t.hottestId !== this.hottestId) {
      if (this.hottestId != null) this.sbAccentUntil = now + 3000
      this.hottestSwitchAt = now
    }
    this.hottestId = t.hottestId
    this.trackedId = t.host?.id ?? null
  }

  /** Seconds between samples for a host, ignoring whether it is down. */
  periodFor(h: HostState, c: Cadence): number | null {
    const v = h.view
    const vis = this.visible()
    const stageId = this.ui.stageId ?? this.focusId
    const onRail = this.ui.railIds.length ? this.ui.railIds.includes(v.id) : railHosts(this.prefs, vis, this.focusId, stageId, this.ui.width).shown.some((x) => x.id === v.id)
    const per = periodOf(
      c,
      { isLocal: v.kind === 'local', isTracked: v.id === this.trackedId, isStage: this.panelOpen && v.id === stageId, onRail, down: false, hidden: isHidden(this.prefs, v.id) },
      { panelOpen: this.panelOpen, view: this.ui.view, bigFleet: vis.length > 6 }
    )
    if (per == null) return null
    // Basic mode asks Orca, not the host: no faster than every 30 s.
    return h.transport === 'basic' ? Math.max(per, 30) : per
  }

  // ---------------------------------------------------------------------------------------
  // Scheduler

  /** True when at least one UI surface (panel or status bar) actively consumes telemetry. */
  isUiActive(): boolean {
    return this.panelOpen || (this.prefs.statusBar.enabled && this.statusBarSupported)
  }

  /** Whether any UI consumer or alert policy requires temperature probes right now. */
  private wantsTemps(): boolean {
    return (
      this.panelOpen ||
      this.prefs.statusBar.fields.temp ||
      this.prefs.statusBar.fields.gpuTemp ||
      this.prefs.alerts.enabled
    )
  }

  private wantsAllSensors(hostId: string): boolean {
    return this.panelOpen && this.ui.view === 'detail' && this.ui.diag?.hostId === hostId && this.ui.diag.kind === 'sensors'
  }

  /** Runs due samples and arms the next wake-up. Zero-idle when no UI surface is active. */
  wake(): void {
    if (this.stopped || this.resuming) return
    if (this.timer != null) this.clearTrackedTimer(this.timer)
    this.timer = null
    const now = this.deps.now()
    if (this.timerSetAt && isTimeJump(this.timerDelay / 1000, now - this.timerSetAt)) {
      this.timerSetAt = 0
      this.resuming = true
      void this.handleResume(now).catch((e) => {
        this.resuming = false
        this.deps.log(`resume failed: ${String(e)}`)
      })
      return
    }
    this.checkRealtime(now)
    this.updateTracked()

    // True zero-idle: when the panel is closed AND the status bar is disabled or unsupported,
    // pause all host polling, power heartbeats, focus polling, and periodic discovery.
    if (!this.isUiActive()) {
      this.queue.length = 0
      for (const h of this.hosts.values()) {
        if (h.view.period !== null) {
          h.view.period = null
          this.dirty.add(h.view.id)
        }
        h.view.retryInSec = null
      }
      let idleNext = Number.POSITIVE_INFINITY
      if (this.prefs.power.profile === 'realtime' && this.realtimeUntil) idleNext = Math.min(idleNext, this.realtimeUntil)
      if (this.panelClosedSince != null && this.prefs.power.profile === 'realtime') idleNext = Math.min(idleNext, this.panelClosedSince + 120_000)
      if (Number.isFinite(idleNext)) {
        const delay = Math.max(250, Math.min(60_000, idleNext - now))
        this.timerSetAt = now
        this.timerDelay = delay
        this.timer = this.setTrackedTimer(() => this.wake(), delay)
      } else {
        this.timerSetAt = 0
        this.timerDelay = 0
      }
      return
    }

    if (this.orcaRefreshPending) {
      this.orcaRefreshPending = false
      void this.refreshOrca().catch((e) => this.deps.log(`refresh failed: ${String(e)}`))
    }
    if (now - this.discoverAt > 5 * 60_000) {
      void this.discover()
        .then(() => {
          if (!this.stopped) this.afterChange()
        })
        .catch((e) => this.deps.log(`discover failed: ${String(e)}`))
    }
    const c = this.cadence()
    let next = Number.POSITIVE_INFINITY
    let localSampled = false
    for (const h of this.hosts.values()) {
      const v = h.view
      const base = this.periodFor(h, c)
      let per = base
      if (base != null && isDown(v)) per = v.status === 'auth' ? null : backoffSec(h.failures)
      if (v.period !== base) {
        v.period = base
        this.dirty.add(v.id)
      }
      if (v.kind === 'local' && per != null) localSampled = true
      if (per == null || h.transport === 'none') {
        v.retryInSec = null
        continue
      }
      if (now < this.resumeUntil) {
        if (h.nextAt < this.resumeUntil) h.nextAt = this.resumeUntil
      } else if (h.nextAt - now > per * 1000) {
        h.nextAt = now + per * 1000
      }
      if (now >= this.resumeUntil && now >= h.nextAt && !h.inflight) {
        h.nextAt = now + per * 1000
        if (h.transport === 'local') void this.sampleLocal(h).catch((e) => this.deps.log(`local sample failed: ${String(e)}`))
        else if (!this.queue.includes(v.id)) this.queue.push(v.id)
      }
      if (isDown(v)) v.retryInSec = Math.max(0, Math.round((h.nextAt - now) / 1000))
      next = Math.min(next, h.nextAt)
    }
    if (!this.panelOpen && !localSampled && this.local?.readPowerOnly) {
      if (now >= this.resumeUntil && now >= this.powerCheckNextAt && !this.powerCheckInflight) {
        this.powerCheckNextAt = now + localPowerCheckSec(this.source) * 1000
        void this.checkLocalPower(now).catch((e) => this.deps.log(`power check failed: ${String(e)}`))
      }
      next = Math.min(next, Math.max(this.powerCheckNextAt, this.resumeUntil))
    }
    if (now >= this.resumeUntil) this.pump()
    if (this.deps.readOrcaFocus) {
      if (now >= this.resumeUntil && now >= this.focusPollNextAt && !this.focusPollInflight) {
        this.focusPollNextAt = now + FOCUS_POLL_MS
        void this.syncOrcaFocus().catch((e) => this.deps.log(`focus sync failed: ${String(e)}`))
      }
      next = Math.min(next, Math.max(this.focusPollNextAt, this.resumeUntil))
    }
    if (this.panelOpen && this.ui.view === 'detail' && this.ui.diag && c.diag != null) {
      if (now >= this.resumeUntil && now >= this.diagNextAt && !this.diagInflight) {
        this.diagNextAt = now + c.diag * 1000
        void this.collectDiag().catch((e) => this.deps.log(`diag failed: ${String(e)}`))
      }
      next = Math.min(next, Math.max(this.diagNextAt, this.resumeUntil))
    }
    if (this.prefs.power.profile === 'realtime' && this.realtimeUntil) next = Math.min(next, this.realtimeUntil)
    if (this.panelClosedSince != null && this.prefs.power.profile === 'realtime') next = Math.min(next, this.panelClosedSince + 120_000)
    const delay = Number.isFinite(next) ? Math.max(250, Math.min(60_000, next - now)) : 60_000
    this.timerSetAt = now
    this.timerDelay = delay
    this.timer = this.setTrackedTimer(() => this.wake(), delay)
  }

  private async checkLocalPower(now: number): Promise<void> {
    if (!this.local?.readPowerOnly || this.stopped) return
    this.powerCheckInflight = true
    try {
      const pw = await this.local.readPowerOnly(now)
      if (this.stopped) return
      const prev = this.source
      this.source = pw.source
      this.batteryPct = pw.pct
      if (prev !== this.source) {
        this.checkRealtime(this.deps.now())
        this.afterChange(true)
        this.wake()
      }
    } finally {
      this.powerCheckInflight = false
    }
  }

  private acquireRemoteSlot(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false)
    if (this.running < MAX_REMOTE_CONCURRENCY) {
      this.running++
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      this.slotWaiters.push((ok) => {
        if (ok && !this.stopped) {
          this.running++
          resolve(true)
        } else {
          resolve(false)
        }
      })
    })
  }

  private releaseRemoteSlot(): void {
    this.running = Math.max(0, this.running - 1)
    if (this.stopped) return
    const next = this.slotWaiters.shift()
    if (next) next(true)
    else this.pump()
  }

  /** Priority order for queued remote hosts: tracked/stage (0) > online/probing (1) > offline retry (2). */
  private queuePriority(id: string): number {
    const stageId = this.ui.stageId ?? this.focusId
    if (id === this.trackedId || (this.panelOpen && id === stageId)) return 0
    const h = this.hosts.get(id)
    if (!h || isDown(h.view)) return 2
    return 1
  }

  private dequeueNext(): string | undefined {
    if (!this.queue.length) return undefined
    let bestIdx = 0
    let bestPrio = this.queuePriority(this.queue[0])
    for (let i = 1; i < this.queue.length; i++) {
      if (bestPrio === 0) break
      const p = this.queuePriority(this.queue[i])
      if (p < bestPrio) {
        bestPrio = p
        bestIdx = i
      }
    }
    return this.queue.splice(bestIdx, 1)[0]
  }

  /** Remote samples: at most four at once, dequeued by priority, started 150 ms apart. */
  private pump(): void {
    if (this.stopped || this.resuming) return
    while (this.running < MAX_REMOTE_CONCURRENCY && this.queue.length) {
      const id = this.dequeueNext()!
      const h = this.hosts.get(id)
      if (!h || h.inflight) continue
      const wait = Math.max(0, this.lastLaunch + STAGGER_MS - this.deps.now())
      this.lastLaunch = this.deps.now() + wait
      this.running++
      h.inflight = true
      const go = () => {
        if (this.stopped) {
          h.inflight = false
          this.releaseRemoteSlot()
          return
        }
        void this.sampleRemote(h)
          .catch((e) => this.deps.log(`remote sample failed: ${String(e)}`))
          .finally(() => {
            h.inflight = false
            this.releaseRemoteSlot()
          })
      }
      if (wait) this.setTrackedTimer(go, wait)
      else go()
    }
  }

  /** Pauses scheduling during wake-from-sleep teardown and waits a 2 s stabilization grace. */
  private async handleResume(now: number): Promise<void> {
    this.queue.length = 0
    await this.onResume(now)
    if (this.stopped) return
    const after = this.deps.now()
    this.resumeUntil = after + RESUME_GRACE_MS
    let i = 0
    for (const h of this.hosts.values()) h.nextAt = this.resumeUntil + i++ * STAGGER_MS
    this.resuming = false
    this.timerSetAt = after
    this.timerDelay = RESUME_GRACE_MS
    this.timer = this.setTrackedTimer(() => this.wake(), RESUME_GRACE_MS)
  }

  /** After a sleep: no rate may span the gap, and SSH connections are likely dead. */
  private async onResume(_now: number): Promise<void> {
    this.deps.log('wall-clock jump detected; resetting counters and connections')
    this.local?.resetDeltas()
    await this.local?.rediscover().catch(() => undefined)
    const closes: Promise<void>[] = []
    for (const h of this.hosts.values()) {
      h.remote?.resetDeltas()
      if (h.remote) closes.push(h.remote.transport.close().catch(() => undefined))
      h.failures = 0
    }
    await Promise.allSettled(closes)
  }

  /** Samples a host immediately (refresh button, status bar click, host test). */
  sampleNow(ids: string[]): void {
    const now = this.deps.now()
    for (const id of ids) {
      const h = this.hosts.get(id)
      if (!h) continue
      if (h.view.status === 'auth') h.view.status = 'probing'
      if (h.view.status === 'offline') h.failures = Math.min(h.failures, OFFLINE_AFTER - 1)
      h.nextAt = now
    }
    this.wake()
  }

  // ---------------------------------------------------------------------------------------
  // Sampling

  private async sampleLocal(h: HostState): Promise<void> {
    if (!this.local || this.stopped) return
    h.inflight = true
    const dgpuOnce = this.dgpuOnce
    this.dgpuOnce = false
    try {
      const c = this.cadence()
      const wantAllSensors = this.wantsAllSensors(h.view.id)
      const s = await this.local.sample({
        now: this.deps.now(),
        dgpuAllowed: c.dgpu,
        dgpuOnce,
        blockDgpuOnBattery: true,
        diskMaxAgeSec: c.disk,
        panelOpen: this.panelOpen,
        wantNetwork: this.prefs.metrics.network || wantAllSensors,
        wantTemps: this.wantsTemps(),
        wantAllSensors
      })
      if (this.stopped) return
      this.applyLocal(h, s)
    } catch (e) {
      h.view.error = String((e as Error)?.message ?? e)
      this.deps.log(`local sample failed: ${h.view.error}`)
    } finally {
      h.inflight = false
      if (this.dgpuOnce && !this.stopped) this.sampleNow(['local'])
    }
  }

  applyLocal(h: HostState, s: LocalSample): void {
    const v = h.view
    v.metrics = s.metrics
    v.info = s.info
    v.caps = s.caps
    v.kind = s.caps.hostKind === 'wsl' ? 'wsl' : 'local'
    v.status = 'full'
    v.lastSeen = s.metrics.at
    v.error = null
    if (!this.localFriendlyName && s.info.hostname && v.name !== s.info.hostname) v.name = s.info.hostname
    h.nics = s.nics
    const prev = this.source
    this.source = s.power.source
    this.batteryPct = s.power.pct
    this.recordSample(h)
    if (prev !== this.source) {
      this.checkRealtime(this.deps.now())
      this.wake()
    }
  }

  private applyRemoteTiming(m: NonNullable<HostView['metrics']>, outMs: number, r: RemoteResult, measureRtt: boolean): void {
    if (!measureRtt || !Number.isFinite(outMs)) {
      m.rttMs = null
      m.sampleMs = null
      return
    }
    const sample = r.hadSleep ? Math.max(1, outMs - 300) : Math.max(0, outMs)
    if (r.remoteExecMs != null && Number.isFinite(r.remoteExecMs)) {
      m.sampleMs = Math.round(sample)
      m.rttMs = Math.max(1, Math.round(outMs - r.remoteExecMs))
    } else {
      m.sampleMs = null
      m.rttMs = Math.round(sample)
    }
  }

  private async sampleRemote(h: HostState): Promise<void> {
    const v = h.view
    const now = this.deps.now()
    if (h.transport === 'basic' && h.env) {
      const r = await this.deps.basic(h.env)
      if (this.stopped || h.transport !== 'basic') return
      if (r.ok) {
        v.metrics = r.reading.metrics
        if (r.ms != null && Number.isFinite(r.ms)) v.metrics.rttMs = Math.max(0, Math.round(r.ms))
        v.info = v.info ?? { osLabel: '', cpuModel: '', cores: r.reading.cores }
        v.info.cores = r.reading.cores
        v.status = 'basic'
        v.caps = { ...defaultCaps('paired'), transport: 'orca-basic' }
        this.succeeded(h, now)
      } else this.failed(h, 'offline', r.message)
      return
    }
    const remote = h.remote
    if (!remote) return
    const c = this.cadence()
    const wantAllSensors = this.wantsAllSensors(v.id)
    const out: SampleOutcome = await remote.sample(now, {
      diskMaxAgeSec: c.disk,
      wantAllSensors,
      wantNetwork: this.prefs.metrics.network || wantAllSensors,
      wantTemps: this.wantsTemps(),
      dgpuAllowed: c.dgpu
    })
    if (this.stopped || h.remote !== remote) return
    if (!out.ok) {
      this.failed(h, out.error, out.message)
      return
    }
    const r = out.result
    v.metrics = r.metrics
    v.info = r.info
    const activeTransport = remote.transport.transportKind ?? v.caps.transport
    v.caps = { ...defaultCaps(v.kind), ...r.caps, hostKind: v.kind, transport: activeTransport }
    v.status = 'full'
    this.applyRemoteTiming(v.metrics, out.ms, r, remote.transport.measureRtt !== false)
    h.nics = r.metrics.net ? [{ iface: r.metrics.net.iface, rxBps: r.metrics.net.rxBps, txBps: r.metrics.net.txBps }] : []
    this.succeeded(h, now)
  }

  private succeeded(h: HostState, now: number): void {
    h.failures = 0
    h.view.lastSeen = now
    h.view.error = null
    h.view.retryInSec = null
    this.recordSample(h)
  }

  private failed(h: HostState, kind: 'auth' | 'offline', message: string): void {
    const v = h.view
    h.failures++
    v.error = message
    if (kind === 'auth') {
      v.status = 'auth'
      h.remote?.resetDeltas()
    } else if (h.failures >= OFFLINE_AFTER || v.status === 'offline') {
      v.status = 'offline'
      v.metrics = null
      h.remote?.resetDeltas()
    }
    if (isDown(v)) {
      const now = this.deps.now()
      h.nextAt = now + (v.status === 'auth' ? 365 * 86_400_000 : backoffSec(h.failures) * 1000)
      if (this.prefs.alerts.enabled && this.alertGate.observe(v.id, 'crit', true, now)) {
        const L = tr(this.locale)
        const name = this.aliasOf(v)
        const body =
          v.status === 'auth'
            ? L(`${name} SSH 鉴权失败，已停止重试。`, `${name}: SSH authentication failed; retries stopped.`)
            : L(`${name} 已离线。`, `${name} went offline.`)
        void this.deps.notify('Device Monitor', body).catch(() => undefined)
      }
    }
    this.dirty.add(v.id)
    this.afterChange()
  }

  private maybeNotifyCritical(h: HostState): void {
    const v = h.view
    const m = v.metrics
    if (!this.prefs.alerts.enabled || !m || v.status !== 'full') return
    const sev = hostWorst(this.prefs, v)
    if (!this.alertGate.observe(v.id, sev, false, m.at)) return
    const L = tr(this.locale)
    const sevs = hostSevs(this.prefs, v)
    const reasons: string[] = []
    if (sevs.cpu === 'crit' && m.cpu != null) reasons.push(`CPU ${Math.round(m.cpu)}%`)
    if (sevs.mem === 'crit') {
      const mp = memPct(v)
      if (mp != null) reasons.push(`${L('内存', 'Memory')} ${Math.round(mp)}%`)
    }
    if (sevs.disk === 'crit') reasons.push(L('磁盘空间不足', 'Disk critically full'))
    if (sevs.temp === 'crit') reasons.push(L('温度过高', 'Critical temperature'))
    const detail = reasons.length ? reasons.join(' · ') : L('资源达到临界告警', 'Critical resource alert')
    void this.deps.notify('Device Monitor', `${this.aliasOf(v)}: ${detail}`).catch(() => undefined)
  }

  private recordSample(h: HostState): void {
    const v = h.view
    const m = v.metrics
    if (m) {
      for (const t of m.temps) {
        const k = `${t.src}|${t.label}`
        if (!h.peaks.has(k) && h.peaks.size >= MAX_PEAKS) {
          const oldest = h.peaks.keys().next().value
          if (oldest !== undefined) h.peaks.delete(oldest)
        }
        h.peaks.set(k, Math.max(h.peaks.get(k) ?? t.c, t.c))
      }
      const p: HistPoint = {
        t: m.at,
        cpu: m.cpu != null ? Math.round(m.cpu * 10) / 10 : null,
        mem: memPct(v) != null ? Math.round(memPct(v)! * 10) / 10 : null,
        gpu: m.gpu && !m.gpu.paused && m.gpu.util != null ? m.gpu.util : null,
        net: m.net ? Math.round(m.net.rxBps) : null
      }
      h.ring.push(p)
      this.maybeNotifyCritical(h)
    }
    this.dirty.add(v.id)
    this.afterChange()
  }

  // ---------------------------------------------------------------------------------------
  // Diagnostics

  private async collectDiag(): Promise<void> {
    const d = this.ui.diag
    if (!d || this.stopped || this.ui.view !== 'detail') return
    const h = this.hosts.get(d.hostId)
    if (!h || h.view.status !== 'full') return
    this.diagInflight = true
    const out: DiagPayload = { hostId: d.hostId, kind: d.kind, at: this.deps.now(), error: null }
    const needsSlot = h.transport === 'remote' && d.kind === 'procs'
    let gotSlot = false
    try {
      if (needsSlot) {
        gotSlot = await this.acquireRemoteSlot()
        if (!gotSlot) return
      }
      if (d.kind === 'procs') out.procs = h.transport === 'local' ? await this.local!.procs() : await h.remote!.procs()
      else if (d.kind === 'sensors') {
        out.sensors = (h.view.metrics?.temps ?? []).map((t) => ({ label: t.label, src: t.src, c: t.c, peak: h.peaks.get(`${t.src}|${t.label}`) ?? t.c }))
        out.nics = h.nics
      }
    } catch (e) {
      out.error = String((e as Error)?.message ?? e)
    } finally {
      if (gotSlot) this.releaseRemoteSlot()
      this.diagInflight = false
    }
    if (!this.stopped && this.ui.view === 'detail' && this.ui.diag?.hostId === d.hostId && this.ui.diag.kind === d.kind) {
      this.diag = out
      this.afterChange(true)
    }
  }

  // ---------------------------------------------------------------------------------------
  // Power profile

  private checkRealtime(now: number): void {
    const why = realtimeRevert(
      { profile: this.prefs.power.profile, source: this.source },
      now,
      this.realtimeUntil,
      this.panelOpen ? null : this.panelClosedSince
    )
    if (!why) return
    this.prefs = setPath(this.prefs, 'power.profile', 'smart')
    this.realtimeUntil = null
    this.notice = { id: ++this.noticeSeq, kind: 'revert', reason: why, minutes: REALTIME_AUTO_REVERT_MIN }
    this.prefsDirty = true
    void this.persistPrefs().catch((e) => this.deps.log(`persistPrefs failed: ${String(e)}`))
    const L = tr(this.locale)
    const reason =
      why === 'battery'
        ? L('已切换为电池供电', 'switched to battery')
        : why === 'timeout'
          ? L(`已满 ${REALTIME_AUTO_REVERT_MIN} 分钟`, `${REALTIME_AUTO_REVERT_MIN} min elapsed`)
          : L('面板已关闭 2 分钟', 'panel closed for 2 min')
    void this.deps.notify('Device Monitor', L(`实时 5s 已自动回落到标准 15s：${reason}。`, `Live 5s reverted to Standard 15s: ${reason}.`)).catch(() => undefined)
    this.afterChange(true)
  }

  // ---------------------------------------------------------------------------------------
  // Preferences and settings

  private async reconcileSettings(): Promise<void> {
    const [profile, sb] = await Promise.all([this.deps.settingsGet('powerProfile').catch(() => undefined), this.deps.settingsGet('statusBarEnabled').catch(() => undefined)])
    if (profile === 'smart' || profile === 'eco' || profile === 'realtime') this.prefs = setPath(this.prefs, 'power.profile', profile)
    if (typeof sb === 'boolean') this.prefs = setPath(this.prefs, 'statusBar.enabled', sb)
  }

  /** A setting changed in Orca's Settings page. */
  async onSettingsChanged(): Promise<void> {
    if (this.migratingSettings) return
    const before = JSON.stringify([this.prefs.power.profile, this.prefs.statusBar.enabled])
    const wasRealtime = this.prefs.power.profile === 'realtime'
    await this.reconcileSettings()
    this.lastSyncedProfile = this.prefs.power.profile
    this.lastSyncedSbEnabled = this.prefs.statusBar.enabled
    if (JSON.stringify([this.prefs.power.profile, this.prefs.statusBar.enabled]) === before) return
    if (!wasRealtime && this.prefs.power.profile === 'realtime') this.realtimeUntil = this.deps.now() + REALTIME_AUTO_REVERT_MIN * 60_000
    this.prefsDirty = true
    await this.deps.storageSet(PREFS_KEY, this.prefs as never)
    this.afterChange(true)
    this.wake()
  }

  /** Preferences were written to storage by someone else (another panel, a sync). */
  async onStorageChanged(): Promise<void> {
    const next = normalizePrefs(await this.deps.storageGet(PREFS_KEY))
    if (JSON.stringify(next) === JSON.stringify(this.prefs)) return
    this.applyPrefs(next)
  }

  /** Validates and applies one change from the panel. */
  async setPref(path: string, value: unknown): Promise<Prefs> {
    if (typeof path !== 'string' || !/^[a-zA-Z.]{1,64}$/.test(path)) throw Object.assign(new Error('invalid path'), { code: 'invalid_params' })
    this.applyPrefs(setPath(this.prefs, path, value))
    await this.persistPrefs()
    return this.prefs
  }

  /** Replaces the whole preference object (host order, overrides, custom hosts). */
  async replacePrefs(value: unknown): Promise<Prefs> {
    this.applyPrefs(normalizePrefs(value))
    await this.persistPrefs()
    return this.prefs
  }

  private applyPrefs(next: Prefs): void {
    const prev = this.prefs
    this.prefs = next
    if (prev.power.profile !== 'realtime' && next.power.profile === 'realtime') this.realtimeUntil = this.deps.now() + REALTIME_AUTO_REVERT_MIN * 60_000
    if (next.power.profile !== 'realtime') this.realtimeUntil = null
    if (JSON.stringify(prev.hosts) !== JSON.stringify(next.hosts)) {
      void this.discover()
        .then(() => {
          if (!this.stopped) this.afterChange(true)
        })
        .catch((e) => this.deps.log(`discover failed: ${String(e)}`))
      for (const h of this.hosts.values()) this.bindTransport(h)
    }
    if (prev.alerts.enabled && !next.alerts.enabled) {
      for (const id of this.hosts.keys()) this.alertGate.forget(id)
    }
    if (!this.hosts.has(this.focusId) || isHidden(next, this.focusId)) this.focusId = 'local'
    this.prefsDirty = true
    this.sbCache.clear()
    this.afterChange(true)
    this.wake()
  }

  private async persistPrefs(): Promise<void> {
    await this.deps.storageSet(PREFS_KEY, this.prefs as never)
    const writes: Promise<unknown>[] = []
    if (this.lastSyncedProfile !== this.prefs.power.profile) {
      writes.push(this.deps.settingsSet('powerProfile', this.prefs.power.profile).catch(() => undefined))
      this.lastSyncedProfile = this.prefs.power.profile
    }
    if (this.lastSyncedSbEnabled !== this.prefs.statusBar.enabled) {
      writes.push(this.deps.settingsSet('statusBarEnabled', this.prefs.statusBar.enabled).catch(() => undefined))
      this.lastSyncedSbEnabled = this.prefs.statusBar.enabled
    }
    if (!writes.length) return
    this.migratingSettings = true
    try {
      await Promise.all(writes)
    } finally {
      this.migratingSettings = false
    }
  }

  setLocale(raw: unknown, confirmed = true): void {
    if (!confirmed) return
    const next = normLocale(raw)
    const changed = next !== this.locale
    this.locale = next
    if (changed || !this.localePersisted) {
      this.localePersisted = true
      void this.deps.storageSet('devmon.locale.v1', next).catch(() => undefined)
    }
    if (changed) {
      this.sbCache.clear()
      this.afterChange(true)
    }
  }

  // ---------------------------------------------------------------------------------------
  // Panel sessions

  private hasActivePanel(): boolean {
    return this.panelSessions.size > 0 || this.panelLeases.size > 0
  }

  private openPanelNow(): void {
    if (this.closeTimer != null) {
      this.clearTrackedTimer(this.closeTimer)
      this.closeTimer = null
    }
    if (!this.panelOpen) {
      this.panelOpen = true
      this.panelClosedSince = null
      // Only reset local deltas after a long idle/unpolled gap (>5 min) so opening the panel doesn't stall 250 ms.
      const localHost = this.hosts.get('local')
      if (localHost?.view.lastSeen != null && this.deps.now() - localHost.view.lastSeen > STALE_LOCAL_DELTA_MS) {
        this.local?.resetDeltas()
      }
      this.wake()
    }
  }

  private closePanelNow(): void {
    if (this.closeTimer != null) {
      this.clearTrackedTimer(this.closeTimer)
      this.closeTimer = null
    }
    if (!this.panelOpen) return
    this.panelOpen = false
    this.panelClosedSince = this.deps.now()
    this.ui.diag = null
    this.diag = null
    this.wake()
  }

  private scheduleCloseGrace(): void {
    if (this.hasActivePanel() || this.closeTimer != null || !this.panelOpen) return
    // A session request is renewed right after it ends; only a lasting gap means the panel closed.
    this.closeTimer = this.setTrackedTimer(() => {
      this.closeTimer = null
      if (this.hasActivePanel()) return
      this.closePanelNow()
    }, PANEL_GRACE_MS)
  }

  private scheduleLeaseReap(): void {
    if (this.leaseTimer != null) {
      this.clearTrackedTimer(this.leaseTimer)
      this.leaseTimer = null
    }
    if (!this.panelLeases.size) return
    let earliest = Number.POSITIVE_INFINITY
    for (const exp of this.panelLeases.values()) earliest = Math.min(earliest, exp)
    const delay = Math.max(0, earliest - this.deps.now())
    this.leaseTimer = this.setTrackedTimer(() => {
      this.leaseTimer = null
      this.reapLeases()
    }, delay)
  }

  private reapLeases(): void {
    const now = this.deps.now()
    for (const [id, exp] of [...this.panelLeases]) {
      if (exp <= now) this.panelLeases.delete(id)
    }
    if (this.panelLeases.size) this.scheduleLeaseReap()
    else this.scheduleCloseGrace()
  }

  /** A panel opened or renewed its short-lived lease. */
  panelHeartbeat(panelId: string, leaseMs = SESSION_LEASE_MS): void {
    if (this.stopped) return
    this.panelLeases.set(panelId, this.deps.now() + leaseMs)
    this.openPanelNow()
    this.scheduleLeaseReap()
  }

  /** A panel explicitly notified departure (`pagehide` / `unload` / signal abort). */
  panelBye(panelId: string): void {
    this.panelLeases.delete(panelId)
    this.panelSessions.delete(panelId)
    this.scheduleLeaseReap()
    if (!this.hasActivePanel()) this.closePanelNow()
  }

  /** A panel opened (hello) or holds its session request. */
  panelEnter(panelId: string): void {
    if (this.stopped) return
    this.panelSessions.set(panelId, (this.panelSessions.get(panelId) ?? 0) + 1)
    this.openPanelNow()
  }

  panelLeave(panelId: string): void {
    const n = (this.panelSessions.get(panelId) ?? 1) - 1
    if (n > 0) this.panelSessions.set(panelId, n)
    else this.panelSessions.delete(panelId)
    this.scheduleCloseGrace()
  }

  setUi(input: Partial<UiState>): void {
    const prevDiag = JSON.stringify(this.ui.diag)
    if (typeof input.stageId === 'string' || input.stageId === null) this.ui.stageId = input.stageId && this.hosts.has(input.stageId) ? input.stageId : null
    if (input.view === 'overview' || input.view === 'detail') this.ui.view = input.view
    if (Array.isArray(input.railIds)) this.ui.railIds = input.railIds.filter((x) => typeof x === 'string').slice(0, 8)
    if (typeof input.width === 'number' && Number.isFinite(input.width)) this.ui.width = Math.max(200, Math.min(2000, input.width))
    if (input.diag === null || this.ui.view === 'overview') this.ui.diag = null
    else if (input.diag && typeof input.diag.hostId === 'string' && ['cores', 'disk', 'sensors', 'procs'].includes(input.diag.kind)) this.ui.diag = { hostId: input.diag.hostId, kind: input.diag.kind }
    if (JSON.stringify(this.ui.diag) !== prevDiag) {
      this.diag = null
      this.diagNextAt = 0
    }
    this.wake()
  }

  requestDgpuOnce(): void {
    this.dgpuOnce = true
    this.sampleNow(['local'])
  }

  // ---------------------------------------------------------------------------------------
  // Output: status bar and panel

  /** Records a change; the status bar updates now, open panels get a delta at most once a second. */
  afterChange(force = false): void {
    if (this.stopped) return
    this.updateTracked()
    void this.updateStatusBar().catch((e) => this.deps.log(`statusBar update failed: ${String(e)}`))
    if (!this.panelOpen) return
    const now = this.deps.now()
    if (this.deltaTimer != null) return
    const wait = force ? 0 : Math.max(0, this.lastDeltaAt + DELTA_MIN_MS - now)
    this.deltaTimer = this.setTrackedTimer(() => {
      this.deltaTimer = null
      this.postDelta()
    }, wait)
  }

  private ledger() {
    const vis = this.visible()
    const tracked = this.trackedId ? this.hosts.get(this.trackedId)?.view : null
    const stageId = this.ui.stageId ?? this.focusId
    const remotes = vis.filter((h) => h.kind !== 'local' && h.id !== this.trackedId && h.id !== stageId && !isDown(h))
    const rail = new Set(this.ui.railIds.length ? this.ui.railIds : railHosts(this.prefs, vis, this.focusId, stageId, this.ui.width).shown.map((h) => h.id))
    return ledger({
      cadence: this.cadence(),
      panelOpen: this.panelOpen,
      view: this.ui.view,
      bigFleet: vis.length > 6,
      trackedRemote: tracked && tracked.kind !== 'local' ? { name: this.aliasOf(tracked) } : null,
      remotes: remotes.map((h) => ({ onRail: rail.has(h.id) })),
      hasRemote: vis.some((h) => h.kind !== 'local'),
      diagOpen: !!this.ui.diag,
      hasHybrid: vis.some((h) => h.caps.hasHybridDgpu)
    })
  }

  private power() {
    return { source: this.source, pct: this.batteryPct, profile: this.prefs.power.profile, realtimeUntil: this.realtimeUntil }
  }

  snapshot(): Snapshot {
    this.updateTracked()
    const maxPoints = this.hosts.size <= 6 ? 300 : 100
    const history: Record<string, HistColumns> = {}
    for (const [id, h] of this.hosts) {
      const cols = h.ring.columns(maxPoints)
      history[id] = cols
      this.lastPosted.set(id, cols.t.length ? cols.t[cols.t.length - 1] : (this.lastPosted.get(id) ?? 0))
    }
    this.dirty.clear()
    this.removed.clear()
    this.prefsDirty = false
    this.sshCandidatesDirty = false
    return {
      version: this.deps.version,
      repository: REPOSITORY,
      seq: ++this.seq,
      locale: this.locale,
      prefs: this.prefs,
      power: this.power(),
      cadence: this.cadence(),
      focusId: this.focusId,
      trackedId: this.trackedId,
      hosts: this.views(),
      history,
      diag: this.diag,
      ledger: this.ledger(),
      notice: this.notice,
      statusBarSupported: this.statusBarSupported,
      panelOpen: this.panelOpen,
      stageId: this.ui.stageId,
      sshCandidates: this.sshCandidates
    }
  }

  /** Returns the full up-to-1,500-point columnar 6h history for a single host on demand. */
  hostHistory(hostId: string): HistColumns {
    const h = this.hosts.get(hostId)
    return h ? h.ring.columns() : emptyHistColumns()
  }

  delta(): SnapshotDelta {
    const points: Record<string, HistColumns> = {}
    const hosts: HostView[] = []
    for (const id of this.dirty) {
      const h = this.hosts.get(id)
      if (!h) continue
      hosts.push(h.view)
      const cols = h.ring.columnsSince(this.lastPosted.get(id) ?? 0)
      if (cols.t.length) points[id] = cols
      this.lastPosted.set(id, cols.t.length ? cols.t[cols.t.length - 1] : (this.lastPosted.get(id) ?? 0))
    }
    const d: SnapshotDelta = {
      seq: ++this.seq,
      hosts,
      points,
      removed: [...this.removed],
      diag: this.diag,
      power: this.power(),
      cadence: this.cadence(),
      focusId: this.focusId,
      trackedId: this.trackedId,
      ledger: this.ledger(),
      notice: this.notice,
      locale: this.locale,
      ...(this.prefsDirty ? { prefs: this.prefs } : {}),
      ...(this.sshCandidatesDirty ? { sshCandidates: this.sshCandidates } : {})
    }
    this.dirty.clear()
    this.removed.clear()
    this.prefsDirty = false
    this.sshCandidatesDirty = false
    return d
  }

  private postDelta(): void {
    if (!this.panelOpen) return
    this.lastDeltaAt = this.deps.now()
    try {
      this.deps.post('devmon.delta', this.delta())
    } catch (e) {
      this.deps.log(`post failed: ${String(e)}`)
    }
  }

  dismissNotice(id: number): void {
    if (this.notice?.id === id) this.notice = null
  }

  /** Current status bar items (what `statusBar.update` receives). */
  statusItems(): StatusItem[] {
    const tracked = this.trackedId ? this.hosts.get(this.trackedId)?.view ?? null : null
    const now = this.deps.now()
    return statusItems(
      {
        prefs: this.prefs,
        locale: this.locale,
        hosts: this.visible(),
        focusId: this.focusId,
        cadence: this.cadence(),
        power: this.power(),
        now,
        accent: this.sbAccentUntil > now
      },
      tracked
    )
  }

  private sbBusy = false
  private sbAgain = false

  async updateStatusBar(): Promise<void> {
    if (!this.statusBarSupported) return
    if (this.sbBusy) {
      this.sbAgain = true
      return
    }
    this.sbBusy = true
    try {
      do {
        this.sbAgain = false
        const items = this.statusItems()
        const byId = new Map(items.map((i) => [i.id, i]))
        for (const id of STATUS_ITEM_IDS) {
          const it = byId.get(id)
          const payload = it ? { id, visible: true, text: it.text, icon: it.icon, tone: it.tone, tooltip: it.tooltip } : { id, visible: false }
          const key = JSON.stringify(payload)
          if (this.sbCache.get(id) === key) continue
          const ok = await this.deps.statusBarUpdate(payload)
          if (!ok) {
            this.statusBarSupported = false
            this.deps.log('status bar not available in this client; status bar updates skipped')
            if (!this.panelOpen) this.wake()
            return
          }
          this.sbCache.set(id, key)
        }
      } while (this.sbAgain)
    } finally {
      this.sbBusy = false
    }
  }

  /** The status bar item was pressed: always toggles the Device Monitor sidebar panel. */
  async statusBarClick(): Promise<'toggle'> {
    if (!this.panelOpen && this.trackedId) this.ui.stageId = this.trackedId !== this.focusId ? this.trackedId : null
    return 'toggle'
  }

  /** Tests a host's SSH destination now and reports what was found. */
  async testHost(id: string): Promise<{ ok: boolean; text: string }> {
    const h = this.hosts.get(id)
    const L = tr(this.locale)
    if (!h) return { ok: false, text: L('未知设备', 'Unknown device') }
    this.bindTransport(h)
    if (!h.remote) return { ok: false, text: L('请先填写 SSH 别名或 user@host', 'Enter an SSH alias or user@host first') }
    const gotSlot = await this.acquireRemoteSlot()
    if (!gotSlot) return { ok: false, text: L('已取消', 'Cancelled') }
    let out: SampleOutcome
    try {
      h.remote.resetDeltas()
      out = await h.remote.sample(this.deps.now())
    } finally {
      this.releaseRemoteSlot()
    }
    if (!out.ok) {
      this.failed(h, out.error, out.message)
      return { ok: false, text: out.message }
    }
    h.view.metrics = out.result.metrics
    this.applyRemoteTiming(h.view.metrics, out.ms, out.result, h.remote.transport.measureRtt !== false)
    h.view.info = out.result.info
    const activeTransport = h.remote.transport.transportKind ?? h.view.caps.transport
    h.view.caps = { ...defaultCaps(h.view.kind), ...out.result.caps, hostKind: h.view.kind, transport: activeTransport }
    h.view.status = 'full'
    this.succeeded(h, this.deps.now())
    const c = h.view.caps
    const bits = [
      out.result.info.osLabel,
      c.thermalSource !== 'none' ? L('温度可读', 'thermal') : L('无温度', 'no thermal'),
      c.gpuSource !== 'none' ? 'GPU' : L('无 GPU', 'no GPU')
    ].filter(Boolean)
    return { ok: true, text: `✓ ${L('已连通', 'Connected')} · ${bits.join(' · ')}` }
  }

  /** For tests and the smoke run: child processes still alive. */
  liveChildren(): number {
    return liveChildren()
  }

  private tr(zh: string, en: string): string {
    return tr(this.locale)(zh, en)
  }
}
