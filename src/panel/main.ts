// Panel entry: talks to the worker through `window.orca.plugin`, renders, and handles input.
// The page is closed whenever the panel is hidden (`whenHidden: "close"`), so it keeps no timers
// of its own beyond rendering; the worker holds the data and the history.

import { clamp } from '../shared/format.ts'
import { activeAgents, hostOverrideOf, OVERVIEW_SEARCH_ABOVE } from '../shared/health.ts'
import { normLocale } from '../shared/i18n.ts'
import { customHostId, exportPrefsJson, importPrefsJson, setPath, validSshHost, type Prefs } from '../shared/prefs.ts'
import type { HostHistoryResponse, Snapshot, SnapshotDelta } from '../shared/types.ts'
import { BUILD_VERSION, REPO_URL } from './constants.ts'
import {
  agentsInner,
  configMsgInner,
  detailDynCount,
  detailDynInner,
  detailHeadInner,
  detailStaticInner,
  detailView,
  diagInner,
  diagLive,
  dockSec,
  drawerInner,
  fleetLine,
  footInner,
  hostListInner,
  loadingInner,
  noticeInner,
  overviewCard,
  overviewGroups,
  overviewListInner,
  overviewView,
  sbPreview,
  sparkPlotInner,
  sparkValInner,
  sshCandidatesSection,
  topbar
} from './render.ts'
import {
  activeDiag,
  applyDelta,
  applySnapshot,
  bigFleet,
  currentView,
  detailHost,
  hostById,
  L,
  mergeHostHistory,
  rail,
  S,
  setLocale,
  visible,
  type SparkMetric
} from './state.ts'

interface Bridge {
  locale?: string
  plugin: {
    request(name: string, input?: unknown, options?: { timeoutMs?: number }): Promise<unknown>
    on(event: string, handler: (payload: unknown) => void): { dispose(): void }
  }
  on?(event: string, handler: (payload: unknown) => void): { dispose(): void }
  shell?: { openExternal(url: string): Promise<unknown> }
}

const orca = (globalThis as unknown as { orca?: Bridge }).orca
const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector(s) as T | null

// ---------------------------------------------------------------------------------------------
// Worker bridge

function request<T = unknown>(name: string, input?: unknown, timeoutMs = 20_000): Promise<T> {
  if (!orca) return Promise.reject(new Error('no bridge'))
  return orca.plugin.request(name, input ?? {}, { timeoutMs }) as Promise<T>
}

const fire = (name: string, input?: unknown) => void request(name, input).catch(() => undefined)

const fullHistoryInflight = new Set<string>()
async function fetchHostHistory(hostId: string): Promise<void> {
  if (!orca || !hostId || !hostById(hostId) || fullHistoryInflight.has(hostId)) return
  fullHistoryInflight.add(hostId)
  try {
    const res = await request<HostHistoryResponse>('devmon.hostHistory', { hostId })
    if (res?.history && hostById(hostId)) {
      mergeHostHistory(hostId, res.history)
      ;(pendingOverviewIds ??= new Set()).add(hostId)
      render()
    }
  } catch {
    // ignore transient history fetch error
  } finally {
    fullHistoryInflight.delete(hostId)
  }
}

function prefetch6hHistory(): void {
  const st = detailHost()
  if (currentView() === 'detail' && st) {
    void fetchHostHistory(st.id)
    return
  }
  const vis = visible()
  const targets = vis.length <= 6 ? vis.map((h) => h.id) : [S.focusId]
  for (const id of targets) void fetchHostHistory(id)
}

let uiTimer: ReturnType<typeof setTimeout> | null = null
let lastUi = ''
/** Tells the worker what is on screen, so it samples what is visible and pauses diagnostics when hidden. */
function syncUi(): void {
  if (uiTimer) return
  uiTimer = setTimeout(() => {
    uiTimer = null
    const view = currentView()
    const st = detailHost()
    const diag = view === 'detail' && st && activeDiag(st) ? { hostId: st.id, kind: activeDiag(st) } : null
    const payload = {
      stageId: view === 'detail' ? (st?.id ?? null) : null,
      view,
      diag,
      railIds: bigFleet() ? rail().shown.map((h) => h.id) : [],
      width: S.ui.width
    }
    const key = JSON.stringify(payload)
    if (key === lastUi) return
    lastUi = key
    fire('devmon.ui', payload)
  }, 60)
}

let unloading = false
let byeSent = false
let sessionTimer: ReturnType<typeof setTimeout> | null = null

function sendBye(): void {
  unloading = true
  if (sessionTimer) {
    clearTimeout(sessionTimer)
    sessionTimer = null
  }
  if (byeSent || !orca) return
  byeSent = true
  fire('devmon.bye')
}

window.addEventListener('pagehide', sendBye)
window.addEventListener('unload', sendBye)

async function session(): Promise<void> {
  while (!unloading) {
    let renewMs = 2500
    try {
      const res = await request<{ renewMs?: number }>('devmon.session', {}, 10_000)
      if (res && typeof res.renewMs === 'number' && Number.isFinite(res.renewMs)) {
        renewMs = Math.max(500, Math.min(10_000, res.renewMs))
      }
    } catch {
      renewMs = 1500
    }
    if (unloading) return
    await new Promise<void>((resolve) => {
      sessionTimer = setTimeout(() => {
        sessionTimer = null
        resolve()
      }, renewMs)
    })
  }
}

// ---------------------------------------------------------------------------------------------
// Rendering (unchanged fragments skip the DOM)

function setHTML(id: string, html: string): void {
  const el = document.getElementById(id) as (HTMLElement & { __h?: string }) | null
  if (!el || el.__h === html) return
  el.innerHTML = html
  el.__h = html
}

function focusKey(el: Element | null): string | null {
  if (!el || !(el instanceof HTMLElement) || !el.closest('.dm')) return null
  if (el.id) return '#' + CSS.escape(el.id)
  const d = el.dataset
  if (d.pref) return `[data-pref="${CSS.escape(d.pref)}"]`
  if (d.prefSet) return `[data-pref-set="${CSS.escape(d.prefSet)}"][data-v="${CSS.escape(d.v ?? '')}"]`
  if (d.hostAlias) return `[data-host-alias="${CSS.escape(d.hostAlias)}"]`
  if (d.hostSsh) return `[data-host-ssh="${CSS.escape(d.hostSsh)}"]`
  if (d.hostSshPick) return `[data-host-ssh-pick="${CSS.escape(d.hostSshPick)}"]`
  if (d.act) return `[data-act="${d.act}"]` + (d.id ? `[data-id="${CSS.escape(d.id)}"]` : '') + (d.k ? `[data-k="${d.k}"]` : '') + (d.v ? `[data-v="${CSS.escape(d.v)}"]` : '')
  return null
}

function withFocus(fn: () => void): void {
  const key = focusKey(document.activeElement)
  fn()
  if (key && (!document.activeElement || document.activeElement === document.body)) $(key)?.focus({ preventScroll: true })
}

/** Updates ONLY one sparkline tile's value readout and curve SVG on pointer hover/leave. */
function updateSparkTile(hostId: string, metric: SparkMetric, tall: boolean): void {
  const h = hostById(hostId)
  if (!h) return
  const key = CSS.escape(`${hostId}:${metric}`)
  const valEl = $<HTMLElement>(`[data-spark-val="${key}"]`)
  const plotEl = $<HTMLElement>(`[data-spark-plot="${key}"]`)
  if (valEl) valEl.innerHTML = sparkValInner(h, metric, tall)
  if (plotEl) plotEl.innerHTML = sparkPlotInner(h, metric, tall)
}

const cardHtmlCache = new Map<string, string>()
let lastOvLayoutKey = ''
let pendingOverviewIds: Set<string> | null = null

function computeOvLayoutKey(groups: ReturnType<typeof overviewGroups>): string {
  return JSON.stringify([S.prefs.view.overviewDensity, groups.map((g) => [g.label, g.list.map((h) => h.id)])])
}

function seedOverviewCache(): void {
  cardHtmlCache.clear()
  pendingOverviewIds = null
  if (currentView() !== 'overview') {
    lastOvLayoutKey = ''
    return
  }
  const groups = overviewGroups()
  lastOvLayoutKey = computeOvLayoutKey(groups)
  if (S.prefs.view.overviewDensity === 'cards') {
    for (const g of groups) {
      for (const h of g.list) cardHtmlCache.set(h.id, overviewCard(h))
    }
  }
}

/**
 * Incrementally patches only changed `.dm-card` elements in Overview cards mode so a 50-host
 * fleet does not rebuild all cards and SVGs on every 1 s delta. Falls back to full `#dm-ov`
 * replacement only when grouping, ordering, density, or search results change.
 */
function patchOverview(forceFull = false): void {
  const ovEl = document.getElementById('dm-ov') as (HTMLElement & { __h?: string }) | null
  if (!ovEl) return
  const groups = overviewGroups()
  const layoutKey = computeOvLayoutKey(groups)
  const density = S.prefs.view.overviewDensity
  const cardsContainer = ovEl.querySelector('.dm-cards')
  if (forceFull || density !== 'cards' || layoutKey !== lastOvLayoutKey || !cardsContainer) {
    pendingOverviewIds = null
    const html = overviewListInner()
    if (ovEl.__h !== html) {
      ovEl.innerHTML = html
      ovEl.__h = html
    }
    lastOvLayoutKey = layoutKey
    cardHtmlCache.clear()
    if (density === 'cards') {
      for (const g of groups) {
        for (const h of g.list) cardHtmlCache.set(h.id, overviewCard(h))
      }
    }
    return
  }

  const targetIds = pendingOverviewIds ? [...pendingOverviewIds] : groups.flatMap((g) => g.list.map((h) => h.id))
  pendingOverviewIds = null
  if (!targetIds.length) return

  const tpl = document.createElement('template')
  let patchedAny = false
  for (const id of targetIds) {
    const h = hostById(id)
    if (!h) continue
    const el = cardsContainer.querySelector<HTMLElement>(`.dm-card[data-id="${CSS.escape(id)}"]`)
    if (!el) continue
    const nextHtml = overviewCard(h)
    if (cardHtmlCache.get(id) === nextHtml) continue
    tpl.innerHTML = nextHtml
    const nextEl = tpl.content.firstElementChild as HTMLElement | null
    if (!nextEl) continue
    el.replaceWith(nextEl)
    cardHtmlCache.set(id, nextHtml)
    patchedAny = true
    if (activeSparkEl && activeSparkEl.dataset.sparkHost === id) {
      const m = activeSparkEl.dataset.sparkMetric
      activeSparkEl = m ? nextEl.querySelector<HTMLElement>(`.dm-spark[data-spark-metric="${CSS.escape(m)}"]`) : null
    }
  }
  if (patchedAny) ovEl.__h = undefined
}

function renderPanel(): void {
  clearActiveSpark()
  const root = $('#app')!
  const sc = $('#dm-scroll')
  const dw = $('#dm-dwb')
  const top = sc ? sc.scrollTop : 0
  const dtop = dw ? dw.scrollTop : 0
  document.documentElement.lang = S.locale
  withFocus(() => {
    if (!S.ready) {
      root.innerHTML = `<div class="dm" id="dm" lang="${S.locale}">${topbar()}<main class="dm-scroll" id="dm-scroll"><div class="dm-wrap">${loadingInner()}</div></main>${footInner()}</div>`
      cardHtmlCache.clear()
      lastOvLayoutKey = ''
      return
    }
    const view = currentView()
    root.innerHTML = `<div class="dm" id="dm" lang="${S.locale}">${topbar()}<div id="dm-notice">${noticeInner()}</div><main class="dm-scroll" id="dm-scroll"><div class="dm-wrap">${view === 'detail' ? detailView() : overviewView()}</div></main>${footInner()}<div class="dm-scrim" data-open="${S.ui.drawerOpen ? 1 : 0}" data-act="drawer-x" aria-hidden="true"></div><div class="dm-drawer" id="dm-drawer" data-open="${S.ui.drawerOpen ? 1 : 0}" ${S.ui.drawerOpen ? '' : 'aria-hidden="true" inert'}>${drawerInner()}</div></div>`
    const sc2 = $('#dm-scroll')
    if (sc2) sc2.scrollTop = top
    const dw2 = $('#dm-dwb')
    if (dw2) dw2.scrollTop = dtop
    seedOverviewCache()
  })
  syncUi()
}

function renderLive(): void {
  if (!$('#dm') || !S.ready) return renderPanel()
  withFocus(() => {
    setHTML('dm-fleet', fleetLine())
    setHTML('dm-notice', noticeInner())
    if (currentView() === 'overview') {
      patchOverview()
    } else {
      const h = detailHost()
      if (h) {
        setHTML('dm-idw', detailHeadInner(h))
        const ddyn = $('#dm-ddyn')
        if (ddyn) ddyn.dataset.cols = String(detailDynCount(h))
        setHTML('dm-ddyn', detailDynInner(h))
        const stHtml = detailStaticInner(h)
        const stEl = $('#dm-dstatic')
        if (stEl) stEl.hidden = !stHtml
        setHTML('dm-dstatic', stHtml)
        setHTML('dm-agents', agentsInner(h))
        if (activeDiag(h)) {
          setHTML('dm-dyn', diagInner(h))
          setHTML('dm-dlive', diagLive())
        }
      }
    }
    if (S.ui.drawerOpen) {
      setHTML('dm-sbprev', sbPreview())
      setHTML('dm-ssh-cands', sshCandidatesSection())
      setHTML('dm-cfg-msg', configMsgInner())
      // Never clobber the device list while the user is actively typing or choosing inside it.
      if (!document.activeElement?.closest('#dm-hl')) {
        setHTML('dm-hl', hostListInner())
      }
    }
  })
  syncUi()
}

/** Tracks only true outer-shell layout changes; per-host status/metric churn updates in-place
 *  via `renderLive()` so background remote jitter never destroys an open Settings drawer or
 *  rebuilds the whole `#app` tree. */
let shapeKey = ''
let lastVisBucket = 1
function shape(): string {
  const view = currentView()
  const h = detailHost()
  const visLen = visible().length
  const visBucket =
    view === 'overview'
      ? S.ui.drawerOpen
        ? lastVisBucket
        : visLen === 0
          ? 0
          : visLen > OVERVIEW_SEARCH_ABOVE
            ? 2
            : visLen >= 2
              ? 1
              : -1
      : lastVisBucket
  lastVisBucket = visBucket
  return JSON.stringify([
    S.ready,
    view,
    view === 'overview' ? visBucket : null,
    view === 'detail' ? [h?.id ?? null, h?.status ?? null, !!h?.metrics, h ? activeDiag(h) : null] : null,
    S.prefs.power.profile,
    S.prefs.alerts,
    S.prefs.view,
    S.prefs.metrics,
    S.prefs.display,
    S.statusBarSupported
  ])
}

function render(full = false): void {
  const k = shape()
  if (full || k !== shapeKey || !$('#dm')) {
    shapeKey = k
    renderPanel()
  } else renderLive()
}

// ---------------------------------------------------------------------------------------------
// Preferences

async function setPref(path: string, value: unknown): Promise<void> {
  const before = S.prefs
  S.prefs = setPath(S.prefs, path, value)
  if (path === 'statusBar.trackMode' && value === 'pin-device' && !visible().some((h) => h.id === S.prefs.statusBar.pinnedHostId)) {
    const st = detailHost() ?? visible()[0]
    if (st) S.prefs = setPath(S.prefs, 'statusBar.pinnedHostId', st.id)
    await savePrefs()
    return
  }
  render(true)
  try {
    const p = await request<Prefs>('devmon.prefs.set', { path, value })
    if (p) S.prefs = p
  } catch {
    S.prefs = before
  }
  render(true)
  if (path === 'display.chartWindow' && value === '6h') prefetch6hHistory()
}

async function savePrefs(): Promise<void> {
  render(true)
  try {
    const p = await request<Prefs>('devmon.prefs.replace', { prefs: S.prefs })
    if (p) S.prefs = p
  } catch {
    // keep the optimistic copy; the next delta corrects it
  }
  render(true)
}

const toggle = (arr: string[], id: string) => (arr.includes(id) ? arr.filter((x) => x !== id) : [...arr, id])

function updateHostOverride(id: string, mutate: (ov: { alias?: string; sshHost?: string }) => void): void {
  const h = hostById(id)
  const base = h ? hostOverrideOf(S.prefs, h) : S.prefs.hosts.overrides[id]
  const ov: { alias?: string; sshHost?: string } = { ...base }
  mutate(ov)
  if (ov.alias || ov.sshHost) S.prefs.hosts.overrides[id] = ov
  else delete S.prefs.hosts.overrides[id]
  if (h && id.startsWith('runtime:') && h.name) {
    const target = `runtime:${h.name}`.toLowerCase()
    for (const key of Object.keys(S.prefs.hosts.overrides)) {
      if (key !== id && key.toLowerCase() === target) delete S.prefs.hosts.overrides[key]
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Actions

let toastTimer: ReturnType<typeof setTimeout> | null = null
function clearToast(): void {
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  S.ui.toast = null
  if (S.ui.notice?.kind === 'info') S.ui.notice = null
}

function toast(t: string, preferNotice = false): void {
  if (toastTimer) clearTimeout(toastTimer)
  const h = detailHost()
  if (preferNotice || !h || !activeAgents(h).length) {
    S.ui.toast = null
    S.ui.notice = { t, kind: 'info' }
  } else {
    if (S.ui.notice?.kind === 'info') S.ui.notice = null
    S.ui.toast = t
  }
  if (h) setHTML('dm-agents', agentsInner(h))
  setHTML('dm-notice', noticeInner())
  toastTimer = setTimeout(() => {
    toastTimer = null
    S.ui.toast = null
    if (S.ui.notice?.kind === 'info') S.ui.notice = null
    const x = detailHost()
    if (x) setHTML('dm-agents', agentsInner(x))
    setHTML('dm-notice', noticeInner())
  }, 1800)
}

function openDrawer(): void {
  S.ui.drawerOpen = true
  renderPanel()
  $('#dm-drawer [data-act="drawer-x"]')?.focus({ preventScroll: true })
}

function closeDrawer(): void {
  S.ui.drawerOpen = false
  S.ui.configMsg = null
  render(true)
  $('.dm-top [data-act="drawer"]')?.focus({ preventScroll: true })
}

async function testHost(id: string): Promise<void> {
  S.ui.testResult[id] = { ok: false, t: '', busy: true }
  render(true)
  try {
    const r = await request<{ ok: boolean; text: string }>('devmon.hostTest', { id }, 30_000)
    S.ui.testResult[id] = { ok: r.ok, t: r.text }
  } catch (e) {
    S.ui.testResult[id] = { ok: false, t: String((e as Error)?.message ?? e) }
  }
  render(true)
}

async function act(name: string, el: HTMLElement): Promise<void> {
  const id = el.dataset.id ?? ''
  const v = el.dataset.v ?? ''
  const k = el.dataset.k ?? ''
  const h = detailHost()
  switch (name) {
    case 'open-detail':
      if (!id || !hostById(id)) break
      clearActiveSpark()
      clearToast()
      S.ui.selected = id
      S.ui.view = 'detail'
      S.ui.sparkHover = null
      S.ui.diag = null
      S.ui.coresMore = false
      S.ui.procMore = false
      S.diag = null
      render(true)
      $('#dm-scroll')?.scrollTo(0, 0)
      void fetchHostHistory(id)
      break
    case 'back-overview':
      clearActiveSpark()
      clearToast()
      S.ui.view = 'overview'
      S.ui.selected = null
      S.ui.sparkHover = null
      S.ui.diag = null
      S.diag = null
      render(true)
      break
    case 'exit-live':
      await setPref('power.profile', 'smart')
      break
    case 'refresh':
      fire('devmon.refresh', { ids: currentView() === 'overview' ? visible().map((x) => x.id) : h ? [h.id] : ['local'] })
      break
    case 'retry':
      fire('devmon.refresh', { ids: [id] })
      el.setAttribute('disabled', '')
      el.textContent = L('重试中…', 'Retrying…')
      break
    case 'drawer':
      openDrawer()
      break
    case 'drawer-x':
      closeDrawer()
      break
    case 'diag':
      S.ui.diag = S.ui.diag === k ? null : (k as typeof S.ui.diag)
      S.ui.procMore = false
      S.ui.coresMore = false
      S.diag = null
      if (h) setHTML('dm-dock', dockSec(h))
      shapeKey = shape()
      syncUi()
      break
    case 'cores-more':
      S.ui.coresMore = !S.ui.coresMore
      if (h) setHTML('dm-dyn', diagInner(h))
      break
    case 'proc-sort':
      S.ui.procSort = v === 'rss' ? 'rss' : 'cpu'
      if (h) setHTML('dm-dock', dockSec(h))
      break
    case 'proc-more':
      S.ui.procMore = !S.ui.procMore
      if (h) setHTML('dm-dyn', diagInner(h))
      break
    case 'dgpu-once':
      fire('devmon.dgpuOnce')
      break
    case 'bind-go': {
      const bar = el.closest('.dm-basic-bar')
      const sel = bar ? $<HTMLSelectElement>('[data-bind-pick]', bar) : null
      const inp = bar ? $<HTMLInputElement>('[data-bind-input]', bar) : null
      const val = (sel ? sel.value : inp ? inp.value : S.ui.bindDraft[id] ?? '').trim()
      if (!validSshHost(val)) {
        S.ui.testResult[id] = { ok: false, t: L('请填写 ~/.ssh/config 别名或 user@host', 'Enter a ~/.ssh/config alias or user@host') }
        renderPanel()
        break
      }
      S.ui.probing = true
      updateHostOverride(id, (ov) => {
        ov.sshHost = val
      })
      await savePrefs()
      await testHost(id)
      S.ui.probing = false
      render(true)
      break
    }
    case 'to-basic': {
      updateHostOverride(id, (ov) => {
        delete ov.sshHost
      })
      await savePrefs()
      break
    }
    case 'pin-host':
      S.prefs.hosts.pinnedIds = toggle(S.prefs.hosts.pinnedIds, id)
      await savePrefs()
      break
    case 'lock-sb': {
      const sb = S.prefs.statusBar
      if (sb.trackMode === 'pin-device' && sb.pinnedHostId === id) sb.trackMode = 'follow-agent'
      else {
        sb.trackMode = 'pin-device'
        sb.pinnedHostId = id
      }
      await savePrefs()
      break
    }
    case 'notice-x':
      if (S.ui.notice) {
        if (S.ui.notice.kind === 'info') clearToast()
        else S.ui.notice = null
      } else if (S.ui.toast) {
        clearToast()
      } else if (S.workerNotice) {
        fire('devmon.notice.dismiss', { id: S.workerNotice.id })
        S.workerNotice = null
      }
      if (h) setHTML('dm-agents', agentsInner(h))
      setHTML('dm-notice', noticeInner())
      break
    case 'star':
      if (orca?.shell) {
        try {
          await orca.shell.openExternal(REPO_URL)
        } catch {
          // cancelled or unavailable
        }
      }
      break
    case 'open-ws':
      if (el.dataset.ws) {
        fire('devmon.openWorkspace', { workspaceId: el.dataset.ws })
        toast(L('已切换工作区', 'Workspace opened'), true)
      }
      break
    case 'agent':
      fire('devmon.focusAgent', { terminalId: el.dataset.term || null, workspaceId: el.dataset.ws || null })
      toast(L('已聚焦终端', 'Terminal focused'))
      break
    case 'host-hide':
      S.prefs.hosts.hiddenIds = toggle(S.prefs.hosts.hiddenIds, id)
      if (S.ui.selected === id) {
        clearActiveSpark()
        clearToast()
        S.ui.selected = null
        S.ui.view = 'overview'
      }
      await savePrefs()
      break
    case 'host-del':
      S.prefs.hosts.customSshHosts = S.prefs.hosts.customSshHosts.filter((c) => c.id !== id)
      S.prefs.hosts.order = S.prefs.hosts.order.filter((x) => x !== id)
      S.prefs.hosts.pinnedIds = S.prefs.hosts.pinnedIds.filter((x) => x !== id)
      S.prefs.hosts.hiddenIds = S.prefs.hosts.hiddenIds.filter((x) => x !== id)
      delete S.prefs.hosts.overrides[id]
      delete S.ui.testResult[id]
      if (S.prefs.statusBar.pinnedHostId === id) {
        S.prefs.statusBar.pinnedHostId = 'local'
        if (S.prefs.statusBar.trackMode === 'pin-device') S.prefs.statusBar.trackMode = 'follow-agent'
      }
      if (S.ui.selected === id) {
        clearActiveSpark()
        clearToast()
        S.ui.selected = null
        S.ui.view = 'overview'
      }
      S.hosts = S.hosts.filter((x) => x.id !== id)
      S.history.delete(id)
      await savePrefs()
      break
    case 'host-test':
      await testHost(id)
      break
    case 'ssh-add-cand': {
      const aliasName = v.trim().slice(0, 24)
      if (!aliasName || !validSshHost(aliasName)) break
      const nid = customHostId(aliasName)
      if (S.prefs.hosts.customSshHosts.some((c) => c.id === nid)) break
      S.prefs.hosts.customSshHosts = [...S.prefs.hosts.customSshHosts, { id: nid, alias: aliasName, sshHost: aliasName }]
      await savePrefs()
      break
    }
    case 'host-add': {
      const ai = $<HTMLInputElement>('#dm-add-a')
      const si = $<HTMLInputElement>('#dm-add-s')
      const a = (ai?.value ?? '').trim().slice(0, 24)
      const s = (si?.value ?? '').trim()
      const bad = !a ? ai : !validSshHost(s) ? si : null
      if (bad) {
        bad.classList.add('bad')
        bad.style.borderColor = 'var(--dm-crit)'
        bad.focus()
        break
      }
      const nid = customHostId(a)
      if (S.prefs.hosts.customSshHosts.some((c) => c.id === nid)) break
      S.prefs.hosts.customSshHosts = [...S.prefs.hosts.customSshHosts, { id: nid, alias: a, sshHost: s }]
      await savePrefs()
      break
    }
    case 'cfg-export': {
      const json = exportPrefsJson(S.prefs, S.hosts)
      try {
        const blob = new Blob([json], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        const filename = 'device-monitor-config.json'
        a.download = filename
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        S.ui.configMsg = { ok: true, t: L(`已导出 ${filename}`, `Exported ${filename}`) }
      } catch {
        S.ui.configMsg = { ok: false, t: L('导出失败', 'Export failed') }
      }
      setHTML('dm-cfg-msg', configMsgInner())
      break
    }
    case 'cfg-import': {
      const inp = $<HTMLInputElement>('#dm-import-file')
      if (inp) {
        inp.value = ''
        inp.click()
      }
      break
    }
    default:
      break
  }
}

// ---------------------------------------------------------------------------------------------
// Delegated Sparkline Hover (rAF-coalesced for 120 Hz displays; updates ONLY the hovered tile)

let activeSparkEl: HTMLElement | null = null
let sparkRaf: number | null = null
let pendingSpark: { target: HTMLElement; clientX: number } | null = null

function cancelSparkRaf(): void {
  if (sparkRaf != null) {
    cancelAnimationFrame(sparkRaf)
    sparkRaf = null
  }
  pendingSpark = null
}

function clearActiveSpark(): void {
  cancelSparkRaf()
  if (!activeSparkEl) {
    S.ui.sparkHover = null
    return
  }
  const hostId = activeSparkEl.dataset.sparkHost ?? ''
  const metric = activeSparkEl.dataset.sparkMetric as SparkMetric | undefined
  const tall = activeSparkEl.dataset.sparkTall === '1'
  activeSparkEl = null
  S.ui.sparkHover = null
  if (hostId && metric) updateSparkTile(hostId, metric, tall)
}

function flushSparkHover(): void {
  sparkRaf = null
  const p = pendingSpark
  pendingSpark = null
  if (!p || !p.target.isConnected) return
  const target = p.target
  if (activeSparkEl && activeSparkEl !== target) clearActiveSpark()
  activeSparkEl = target
  const hostId = target.dataset.sparkHost ?? ''
  const metric = target.dataset.sparkMetric as SparkMetric | undefined
  const tall = target.dataset.sparkTall === '1'
  if (!hostId || !metric) return
  const rect = target.getBoundingClientRect()
  if (rect.width <= 0) return
  const frac = clamp((p.clientX - rect.left) / rect.width, 0, 1)
  if (
    S.ui.sparkHover &&
    S.ui.sparkHover.hostId === hostId &&
    S.ui.sparkHover.metric === metric &&
    Math.abs(S.ui.sparkHover.frac - frac) < 0.002
  ) {
    return
  }
  S.ui.sparkHover = { hostId, metric, frac }
  updateSparkTile(hostId, metric, tall)
}

document.addEventListener('mousemove', (e) => {
  const target = e.target instanceof Element ? e.target.closest<HTMLElement>('.dm-spark') : null
  if (!target) {
    cancelSparkRaf()
    if (activeSparkEl) clearActiveSpark()
    return
  }
  pendingSpark = { target, clientX: e.clientX }
  if (sparkRaf == null) sparkRaf = requestAnimationFrame(flushSparkHover)
})

document.addEventListener('mouseleave', () => {
  cancelSparkRaf()
  if (activeSparkEl) clearActiveSpark()
})

// ---------------------------------------------------------------------------------------------
// Events

document.addEventListener('click', (e) => {
  const t = e.target as HTMLElement
  const ps = t.closest<HTMLButtonElement>('[data-pref-set]')
  if (ps && !ps.disabled) {
    const path = ps.dataset.prefSet!
    const raw = ps.dataset.v!
    void setPref(path, /^\d+$/.test(raw) ? Number(raw) : raw)
    return
  }
  const a = t.closest<HTMLElement>('[data-act]')
  if (!a || a.tagName === 'INPUT' || a.tagName === 'SELECT' || (a as HTMLButtonElement).disabled) return
  // Ignore card-level open-detail if the click originated inside an inline control strip (e.g. SSH bind).
  if (a.dataset.act === 'open-detail' && t.closest('[data-stop-card="1"]')) return
  void act(a.dataset.act!, a)
})

document.addEventListener('change', (e) => {
  const t = e.target as HTMLInputElement | HTMLSelectElement
  if (t.id === 'dm-import-file' && t instanceof HTMLInputElement) {
    const file = t.files?.[0]
    if (!file) return
    if (file.size > 512 * 1024) {
      S.ui.configMsg = { ok: false, t: L('配置文件过大（上限 512 KB）', 'Config file too large (max 512 KB)') }
      setHTML('dm-cfg-msg', configMsgInner())
      return
    }
    void file
      .text()
      .then(async (raw) => {
        const res = importPrefsJson(raw, S.hosts)
        if (!res.ok) {
          S.ui.configMsg = {
            ok: false,
            t:
              res.error === 'too_large'
                ? L('配置文件过大（上限 512 KB）', 'Config file too large (max 512 KB)')
                : L('配置文件格式无效，未导入', 'Invalid config JSON; nothing imported')
          }
          setHTML('dm-cfg-msg', configMsgInner())
          return
        }
        S.prefs = res.prefs
        S.ui.configMsg = {
          ok: true,
          t:
            res.reboundCount > 0
              ? L(`已导入配置（自动匹配 ${res.reboundCount} 台设备）`, `Config imported (rebound ${res.reboundCount} hosts)`)
              : L('已导入配置', 'Config imported')
        }
        await savePrefs()
      })
      .catch(() => {
        S.ui.configMsg = { ok: false, t: L('读取文件失败', 'Failed to read file') }
        setHTML('dm-cfg-msg', configMsgInner())
      })
    return
  }
  const d = t.dataset
  if (d.pref) {
    const isCheck = t instanceof HTMLInputElement && t.type === 'checkbox'
    const raw: unknown = isCheck ? t.checked : /^\d+$/.test(t.value) && d.pref !== 'statusBar.pinnedHostId' ? Number(t.value) : t.value
    void setPref(d.pref, raw)
    return
  }
  if (d.bindPick != null) {
    S.ui.bindDraft[d.bindPick] = t.value
    return
  }
  if (d.hostAlias != null) {
    const id = d.hostAlias
    const nextAlias = t.value.trim().slice(0, 24)
    updateHostOverride(id, (ov) => {
      if (nextAlias) ov.alias = nextAlias
      else delete ov.alias
    })
    void savePrefs()
    return
  }
  if (d.hostSshPick != null) {
    const id = d.hostSshPick
    const val = t.value.trim()
    delete S.ui.testResult[id]
    if (!val || !validSshHost(val)) return
    updateHostOverride(id, (ov) => {
      ov.sshHost = val
    })
    void savePrefs().then(() => testHost(id))
    return
  }
  if (d.hostSsh != null) {
    const id = d.hostSsh
    const val = t.value.trim()
    delete S.ui.testResult[id]
    const custom = S.prefs.hosts.customSshHosts.find((c) => c.id === id)
    if (val && !validSshHost(val)) {
      S.ui.testResult[id] = { ok: false, t: L('SSH 目标格式不正确', 'Not a valid SSH destination') }
      setHTML('dm-hl', hostListInner())
      return
    }
    if (custom && val) custom.sshHost = val
    else {
      updateHostOverride(id, (ov) => {
        if (val) ov.sshHost = val
        else delete ov.sshHost
      })
    }
    void savePrefs()
  }
})

document.addEventListener('input', (e) => {
  const t = e.target as HTMLInputElement
  if (t.dataset.bindInput != null) {
    S.ui.bindDraft[t.dataset.bindInput] = t.value
    return
  }
  if (t.id === 'dm-ovq') {
    S.ui.ovQuery = t.value
    patchOverview(true)
  } else if (t.id === 'dm-hq') {
    S.ui.hostQuery = t.value
    setHTML('dm-hl', hostListInner())
  } else if (t.id === 'dm-pq') {
    S.ui.procQuery = t.value
    S.ui.procMore = false
    const h = detailHost()
    if (h) setHTML('dm-dyn', diagInner(h))
  }
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (S.ui.drawerOpen) {
      closeDrawer()
      return
    }
    if (currentView() === 'detail') {
      clearActiveSpark()
      clearToast()
      S.ui.view = 'overview'
      S.ui.selected = null
      S.ui.sparkHover = null
      S.ui.diag = null
      S.diag = null
      render(true)
      return
    }
  }
  const t = e.target as HTMLElement
  if ((e.key === 'Enter' || e.key === ' ') && (t.matches?.('.dm-card') || t.matches?.('.cmx-row'))) {
    e.preventDefault()
    void act('open-detail', t)
  }
})

let resizeTimer: ReturnType<typeof setTimeout> | null = null
window.addEventListener('resize', () => {
  if (resizeTimer) clearTimeout(resizeTimer)
  resizeTimer = setTimeout(() => {
    S.ui.width = window.innerWidth
    render(true)
  }, 80)
})

// ---------------------------------------------------------------------------------------------
// Boot

async function boot(): Promise<void> {
  S.version = BUILD_VERSION.startsWith('__') ? S.version : BUILD_VERSION
  S.canOpenExternal = Boolean(orca?.shell?.openExternal)
  setLocale(orca?.locale ?? navigator.language)
  S.ui.width = window.innerWidth || 360
  renderPanel()
  if (!orca) return
  orca.on?.('theme', () => {
    const wasConfirmed = S.localeConfirmed
    S.localeConfirmed = true
    const next = normLocale(orca.locale ?? navigator.language)
    const changed = next !== S.locale
    if (changed) setLocale(next)
    if (!wasConfirmed || changed) fire('devmon.locale', { locale: S.locale })
    render(true)
  })
  orca.plugin.on('devmon.delta', (payload) => {
    const d = payload as SnapshotDelta
    if (d.reset) return void hello()
    const prevFocus = S.focusId
    applyDelta(d)
    if (d.prefs || d.removed.length || Array.isArray(d.sshCandidates)) {
      pendingOverviewIds = null
    } else {
      const set = pendingOverviewIds ?? new Set<string>()
      for (const h of d.hosts) set.add(h.id)
      for (const id of Object.keys(d.points)) set.add(id)
      if (S.focusId !== prevFocus) {
        set.add(prevFocus)
        set.add(S.focusId)
      }
      pendingOverviewIds = set
    }
    if (S.ui.selected && !hostById(S.ui.selected)) {
      clearActiveSpark()
      S.ui.selected = null
      S.ui.view = 'overview'
    }
    render()
  })
  await hello()
  void session()
}

async function hello(): Promise<void> {
  try {
    const snap = await request<Snapshot>('devmon.hello', {
      locale: S.locale,
      localeConfirmed: S.localeConfirmed,
      width: S.ui.width
    })
    if (snap) {
      clearActiveSpark()
      applySnapshot(snap)
      render(true)
      if (currentView() === 'detail' && S.ui.selected) void fetchHostHistory(S.ui.selected)
      else if (S.prefs.display.chartWindow === '6h') prefetch6hHistory()
    }
  } catch {
    // Worker not ready yet; retry once.
    setTimeout(() => {
      if (!S.ready && !unloading) void hello()
    }, 600)
  }
}

void boot()
