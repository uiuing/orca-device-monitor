// Worker entry: wires Orca's worker API to the engine. Every host method is called by its
// literal name, so `orca plugin validate` can check each against the declared capabilities.

import { readFile } from 'node:fs/promises'
import { PREFS_KEY } from '../shared/prefs.ts'
import { killAll } from './exec.ts'
import { createLocalCollector } from './collectors/local.ts'
import { Engine, SESSION_LEASE_MS, SESSION_RENEW_MS, type AgentRow, type Deps, type WorkspaceRow } from './engine.ts'
import { discoverOrcaCli, readSshConfigAliases } from './orca-cli.ts'
import { OrcaFocusReader } from './orca-focus.ts'
import { listWslDistros, orcaBasic, RemoteCollector, SshTransport, WslTransport } from './remote.ts'

/** The parts of Orca's worker API this plugin uses. */
export interface WorkerApi {
  host: {
    call(method: string, params?: unknown, options?: { signal?: AbortSignal }): Promise<unknown>
    has(method: string): boolean
  }
  panels: {
    handle(name: string, handler: (input: unknown, ctx: { panel: { id: string }; signal: AbortSignal }) => unknown): { dispose(): void }
    post(event: string, payload?: unknown, options?: { panel?: string }): void
  }
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: never): Promise<void>
    onDidChange(listener: (change: { key: string }) => void): { dispose(): void }
  }
  settings: {
    get(key: string): Promise<unknown>
    set(key: string, value: never): Promise<void>
    onDidChange(listener: (change: { key: string }) => void): { dispose(): void }
  }
  events: { on(event: string, handler: (payload: unknown) => void): { dispose(): void } }
  commands: { register(id: string, handler: (args: unknown, ctx: { signal: AbortSignal }) => unknown): { dispose(): void } }
  log(message: string): void
}

let engine: Engine | null = null

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'cancelled' })
}

/** Version from the manifest next to this file's package root. */
async function manifestVersion(): Promise<string> {
  try {
    const raw = await readFile(new URL('../../orca-plugin.json', import.meta.url), 'utf8')
    const v = (JSON.parse(raw) as { version?: unknown }).version
    return typeof v === 'string' ? v : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= 512 ? v : null)

export function makeDeps(orca: WorkerApi, version: string): Deps {
  const focusReader = new OrcaFocusReader()
  const can = (m: string) => {
    try {
      return orca.host.has(m)
    } catch {
      return false
    }
  }
  return {
    version,
    now: () => Date.now(),
    setTimer: (fn, ms) => {
      const t = setTimeout(fn, ms)
      t.unref?.()
      return t
    },
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    log: (m) => orca.log(m),
    storageGet: (k) => orca.storage.get(k),
    storageSet: (k, v) => orca.storage.set(k, v as never),
    settingsGet: (k) => orca.settings.get(k),
    settingsSet: (k, v) => orca.settings.set(k, v as never),
    async listWorkspaces() {
      if (!can('workspace.list')) return null
      const r = obj(await orca.host.call('workspace.list', { includeStatus: true }))
      const list = Array.isArray(r.workspaces) ? r.workspaces : []
      return list.map((w): WorkspaceRow => {
        const o = obj(w)
        const st = obj(o.status)
        return {
          id: String(o.id ?? ''),
          name: String(o.name ?? ''),
          branch: typeof o.branch === 'string' ? o.branch : null,
          hostId: typeof o.hostId === 'string' ? o.hostId : null,
          status: o.status ? { state: String(st.state ?? 'inactive'), terminalCount: Number(st.terminalCount ?? 0) } : null
        }
      })
    },
    async listAgents(workspaceId) {
      if (!can('agents.list')) return null
      const r = obj(await orca.host.call('agents.list', { workspaceId }))
      const list = Array.isArray(r.agents) ? r.agents : []
      return list.map((a): AgentRow => {
        const o = obj(a)
        const state = o.state === 'working' || o.state === 'blocked' || o.state === 'waiting' || o.state === 'done' ? o.state : 'done'
        return {
          terminalId: typeof o.terminalId === 'string' ? o.terminalId : null,
          title: typeof o.title === 'string' ? o.title : null,
          agent: typeof o.agent === 'string' ? o.agent : null,
          state,
          stateStartedAt: Number(o.stateStartedAt ?? Date.now())
        }
      })
    },
    async focusedWorkspace() {
      if (!can('workspace.readContext')) return null
      const r = obj(await orca.host.call('workspace.readContext', {}))
      return typeof r.workspaceId === 'string' ? r.workspaceId : null
    },
    async notify(title, body) {
      if (!can('notifications.show')) return
      await orca.host.call('notifications.show', { title, body })
    },
    async statusBarUpdate(item) {
      if (!can('statusBar.update')) return false
      try {
        await orca.host.call('statusBar.update', item)
        return true
      } catch (e) {
        const code = (e as { code?: string })?.code
        // Clients without a status bar (Orca Web, a headless server) refuse every update.
        if (code === 'unavailable' || code === 'not_supported' || code === 'unsupported' || code === 'not_permitted') return false
        orca.log(`statusBar.update failed: ${String((e as Error)?.message ?? e)}`)
        return true
      }
    },
    post: (event, payload) => orca.panels.post(event, payload as never),
    local: () => createLocalCollector(),
    wslDistros: () => listWslDistros(),
    orcaDiscovery: () => discoverOrcaCli(),
    sshConfigAliases: () => readSshConfigAliases(),
    readOrcaFocus: () => focusReader.read(),
    remote: (t) => new RemoteCollector(t.kind === 'ssh' ? new SshTransport(t.dest) : new WslTransport(t.distro)),
    basic: (env) => orcaBasic(env)
  }
}

/** Registers the panel requests, events and the status bar command. */
export function wire(orca: WorkerApi, e: Engine): void {
  orca.panels.handle('devmon.hello', (input, { panel, signal }) => {
    checkAborted(signal)
    const i = obj(input)
    if (typeof i.locale === 'string') e.setLocale(i.locale, i.localeConfirmed !== false)
    e.panelHeartbeat(panel.id, SESSION_LEASE_MS)
    e.setUi({ width: Number(i.width) || 360 })
    return e.snapshot()
  })

  orca.panels.handle('devmon.locale', (input, { signal }) => {
    checkAborted(signal)
    const i = obj(input)
    if (typeof i.locale === 'string') e.setLocale(i.locale, true)
    return { locale: e.locale }
  })

  orca.panels.handle('devmon.session', (_input, { panel, signal }) => {
    checkAborted(signal)
    e.panelHeartbeat(panel.id, SESSION_LEASE_MS)
    return { leaseMs: SESSION_LEASE_MS, renewMs: SESSION_RENEW_MS }
  })

  orca.panels.handle('devmon.bye', (_input, { panel }) => {
    e.panelBye(panel.id)
    return { ok: true }
  })

  orca.panels.handle('devmon.prefs.set', async (input, { signal }) => {
    checkAborted(signal)
    const i = obj(input)
    const path = str(i.path)
    if (!path) throw Object.assign(new Error('path required'), { code: 'invalid_params' })
    return e.setPref(path, i.value)
  })

  orca.panels.handle('devmon.prefs.replace', (input, { signal }) => {
    checkAborted(signal)
    return e.replacePrefs(obj(input).prefs)
  })

  orca.panels.handle('devmon.ui', (input, { signal }) => {
    checkAborted(signal)
    const i = obj(input)
    const d = i.diag === null ? null : i.diag ? obj(i.diag) : undefined
    const rawView = i.view === 'detail' || i.view === 'cockpit' ? 'detail' : i.view === 'overview' || i.view === 'compare' ? 'overview' : undefined
    e.setUi({
      stageId: i.stageId === null ? null : str(i.stageId) ?? undefined,
      view: rawView,
      railIds: Array.isArray(i.railIds) ? (i.railIds as string[]) : undefined,
      width: typeof i.width === 'number' ? i.width : undefined,
      diag: d === undefined ? undefined : d === null ? null : { hostId: String(d.hostId ?? ''), kind: d.kind as never }
    })
    return { ok: true }
  })

  orca.panels.handle('devmon.refresh', (input, { signal }) => {
    checkAborted(signal)
    const ids = obj(input).ids
    e.sampleNow(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : ['local'])
    return { ok: true }
  })

  orca.panels.handle('devmon.dgpuOnce', (_input, { signal }) => {
    checkAborted(signal)
    e.requestDgpuOnce()
    return { ok: true }
  })

  orca.panels.handle('devmon.hostTest', (input, { signal }) => {
    checkAborted(signal)
    const id = str(obj(input).id)
    if (!id) throw Object.assign(new Error('id required'), { code: 'invalid_params' })
    return e.testHost(id)
  })

  orca.panels.handle('devmon.hostHistory', (input, { signal }) => {
    checkAborted(signal)
    const hostId = str(obj(input).hostId)
    if (!hostId) throw Object.assign(new Error('hostId required'), { code: 'invalid_params' })
    return { hostId, history: e.hostHistory(hostId) }
  })

  orca.panels.handle('devmon.notice.dismiss', (input, { signal }) => {
    checkAborted(signal)
    e.dismissNotice(Number(obj(input).id))
    return { ok: true }
  })

  orca.panels.handle('devmon.focusAgent', async (input, { signal }) => {
    checkAborted(signal)
    const i = obj(input)
    const terminalId = str(i.terminalId)
    if (terminalId && orca.host.has('terminal.focus')) {
      const r = obj(await orca.host.call('terminal.focus', { terminalId }, { signal }))
      if (r.focused) return { ok: true }
    }
    const workspaceId = str(i.workspaceId)
    if (workspaceId && orca.host.has('workspace.open')) {
      checkAborted(signal)
      await orca.host.call('workspace.open', { workspaceId }, { signal })
      return { ok: true }
    }
    return { ok: false }
  })

  orca.panels.handle('devmon.openWorkspace', async (input, { signal }) => {
    checkAborted(signal)
    const workspaceId = str(obj(input).workspaceId)
    if (!workspaceId || !orca.host.has('workspace.open')) return { ok: false }
    await orca.host.call('workspace.open', { workspaceId }, { signal })
    return { ok: true }
  })

  orca.commands.register('devmon.statusBarClick', async (_args, { signal }) => {
    checkAborted(signal)
    const r = await e.statusBarClick()
    checkAborted(signal)
    if (r === 'toggle' && orca.host.has('commands.run')) await orca.host.call('commands.run', { action: 'sidebar.right.toggle' }, { signal })
    return r
  })

  orca.commands.register('devmon.refresh', (_args, { signal }) => {
    checkAborted(signal)
    e.sampleNow([...e.hosts.keys()])
    return 'ok'
  })

  orca.events.on('workspace.changed', (payload) => {
    const ctx = obj(obj(payload).context)
    e.setFocusWorkspace(typeof ctx.workspaceId === 'string' ? ctx.workspaceId : null)
    e.scheduleOrcaRefresh()
  })
  orca.events.on('agent.status.changed', () => e.scheduleOrcaRefresh())
  orca.storage.onDidChange(({ key }) => {
    if (key === PREFS_KEY) void e.onStorageChanged().catch(() => undefined)
  })
  orca.settings.onDidChange(() => void e.onSettingsChanged().catch(() => undefined))
}

export default async function activate(orca: WorkerApi): Promise<void> {
  const e = new Engine(makeDeps(orca, await manifestVersion()))
  engine = e
  wire(orca, e)
  try {
    await e.start()
  } catch (err) {
    orca.log(`start failed: ${String((err as Error)?.stack ?? err)}`)
  }
}

export async function deactivate(): Promise<void> {
  const e = engine
  engine = null
  await e?.stop().catch(() => undefined)
  killAll()
}
