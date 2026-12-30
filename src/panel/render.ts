// HTML for every part of the panel. Pure functions of the panel state that return strings; the
// caller diffs them into the DOM. Every dynamic value goes through `esc`.

import { capStr, clamp, clockStr, diskUsageStr, f1, GIB, hhmmStr, memUsageStr, memUsedShortStr, pct, rateStr, tempStr } from '../shared/format.ts'
import {
  activeAgents,
  attention,
  batterySev,
  batteryTemp,
  cpuTemp,
  diskPct,
  diskTemp,
  effectiveDiskPct,
  gpuTemp,
  hostMatches,
  hostOverrideOf,
  isDown,
  isHidden,
  memPct,
  OVERVIEW_SEARCH_ABOVE,
  sevOf,
  sortedByUserOrder,
  tempSevOf,
  tightestDisk
} from '../shared/health.ts'
import { agentWord, agoStr, durStr, kindLabel, profWord, statusWord, tempSrcWord, upShort } from '../shared/i18n.ts'
import { CHART_WINDOW_MS, getPath } from '../shared/prefs.ts'
import { shortName, statusItems } from '../shared/statusbar.ts'
import type { HistPoint, HostView, Sev } from '../shared/types.ts'
import { REPO_TEXT, REPO_URL } from './constants.ts'
import { ic, procIcon } from './icons.ts'
import {
  activeDiag,
  alias,
  chartNow,
  currentView,
  detailHost,
  diagList,
  hist,
  hostById,
  L,
  S,
  visible,
  type SparkMetric
} from './state.ts'

export const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const unit = () => S.prefs.display.tempUnit
const T = (c: number | null | undefined, withUnit = true) => tempStr(c, unit(), withUnit)
const netStr = (bps: number) => rateStr(bps, 'bytes')
const memTotalG = (h: HostView) => (h.metrics?.mem?.totalBytes ?? 0) / GIB
const sname = (h: HostView) => shortName(S.prefs, h)
const statusDot = (h: HostView) => `<span class="sdot ${h.status}" aria-hidden="true"></span>`
const matches = (h: HostView, q: string) => hostMatches(h, alias(h), q)

// ---------------------------------------------------------------------------------------------
// Thin capacity bar (quasi-static metrics: Disk, Battery)

function capBar(percent: number | null | undefined, sev: Sev = 'ok'): string {
  const w = percent == null || !Number.isFinite(percent) ? 0 : clamp(percent, 0, 100)
  return `<div class="dm-bar" aria-hidden="true"><i class="sev-${sev}" style="width:${f1(w)}%"></i></div>`
}

// ---------------------------------------------------------------------------------------------
// Dedicated metric sparkline (dynamic metrics: CPU, Memory, GPU, Network)

interface SparkSeriesData {
  pts: { t: number; v: number }[]
  t0: number
  spanMs: number
  maxVal: number
  color: string
  hovered: { t: number; v: number; xPct: number; yPct: number } | null
}

function metricStrokeColor(metric: SparkMetric, sev: Sev): string {
  if (sev === 'crit') return 'var(--dm-crit)'
  if (sev === 'warn') return 'var(--dm-warn)'
  if (metric === 'mem') return 'var(--dm-info)'
  if (metric === 'gpu') return 'var(--dm-heat)'
  if (metric === 'net') return 'var(--dm-ok)'
  return 'var(--dm-cpu-line)'
}

/** Globally unique, SVG-safe gradient id for each host + metric + view variant. */
function sparkGradId(hostId: string, metric: SparkMetric, tall: boolean): string {
  let out = `dmg-${tall ? 'd' : 'o'}-${metric}-`
  for (let i = 0; i < hostId.length; i++) {
    const c = hostId.charCodeAt(i)
    const ch = hostId[i]
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || ch === '-') out += ch
    else out += `_${c.toString(16)}_`
  }
  return out
}

function metricValueOf(p: HistPoint, metric: SparkMetric): number | null {
  const v = p[metric]
  return v != null && Number.isFinite(v) ? v : null
}

function liveMetricValue(h: HostView, metric: SparkMetric): number | null {
  const m = h.metrics
  if (!m) return null
  if (metric === 'cpu') return m.cpu
  if (metric === 'mem') return memPct(h)
  if (metric === 'gpu') return m.gpu && !m.gpu.paused ? m.gpu.util : null
  if (metric === 'net') return m.net ? m.net.rxBps : null
  return null
}

function liveMetricSev(h: HostView, metric: SparkMetric): Sev {
  if (metric === 'cpu') return sevOf(S.prefs, 'cpu', h.metrics?.cpu)
  if (metric === 'mem') return sevOf(S.prefs, 'memory', memPct(h))
  return 'ok'
}

function computeSparkData(h: HostView, metric: SparkMetric, tall: boolean): SparkSeriesData {
  const winMs = CHART_WINDOW_MS[S.prefs.display.chartWindow]
  const now = chartNow(h)
  const raw = hist(h.id)
  const inWin: { t: number; v: number }[] = []
  for (const p of raw) {
    if (p.t < now - winMs) continue
    const v = metricValueOf(p, metric)
    if (v != null) inWin.push({ t: p.t, v })
  }
  // Cold-start X-axis scaling: spread early points cleanly across the width instead of bunching at the right edge.
  const spanMs =
    inWin.length >= 2
      ? Math.min(winMs, Math.max(60_000, inWin[inWin.length - 1].t - inWin[0].t))
      : winMs
  const t0 = now - spanMs
  const pts = inWin.filter((p) => p.t >= t0 - 15_000)
  const maxVal = metric === 'net' ? Math.max(...pts.map((p) => p.v), 1024) : 100
  const sev = liveMetricSev(h, metric)
  const color = metricStrokeColor(metric, sev)

  let hovered: SparkSeriesData['hovered'] = null
  const hov = S.ui.sparkHover
  if (hov && hov.hostId === h.id && hov.metric === metric && pts.length > 0) {
    const targetT = t0 + clamp(hov.frac, 0, 1) * spanMs
    let best = pts[0]
    let bestDiff = Math.abs(best.t - targetT)
    for (const p of pts) {
      const d = Math.abs(p.t - targetT)
      if (d < bestDiff) {
        best = p
        bestDiff = d
      }
    }
    const W = 200
    const H = tall ? 44 : 24
    const padTop = tall ? 4 : 2
    const padBot = tall ? 4 : 2
    const xPx = clamp(1 + ((best.t - t0) / spanMs) * (W - 3), 1, W - 2)
    const xPct = (xPx / W) * 100
    const yPx = H - padBot - (clamp(best.v, 0, maxVal) / maxVal) * (H - padTop - padBot)
    hovered = { t: best.t, v: best.v, xPct, yPct: (yPx / H) * 100 }
  }

  return { pts, t0, spanMs, maxVal, color, hovered }
}

function tempPill(src: 'cpu' | 'gpu', c: number | null): string {
  if (c == null) return ''
  const sev = tempSevOf(src, c, S.prefs)
  const therm = sev === 'warn' || sev === 'crit' ? ic('therm', 10) : ''
  const label = src === 'cpu' ? L('CPU 温度', 'CPU Temp') : L('GPU 温度', 'GPU Temp')
  return `<span class="dm-temp-pill num sev-${sev}" data-temp-src="${src}" title="${esc(`${label} · ${src.toUpperCase()} ${T(c)}`)}">${therm}${T(c)}</span>`
}

/** GPU temperature pill: live °C when active, or restrained dormant badge when hardware power-gates GPU die sensors at idle. */
function gpuTempPill(h: HostView): string {
  const c = gpuTemp(h)
  if (c != null) return tempPill('gpu', c)
  if (h.metrics?.gpu?.tempDormant) {
    return `<span class="dm-temp-pill is-dormant" data-temp-src="gpu" data-temp-state="dormant" title="${esc(L('GPU 温度 · GPU 已断电休眠（空闲时硬件关闭温度传感器）', 'GPU Temp · GPU power-gated (idle; hardware thermal sensor off)'))}">${L('休眠', 'Idle')}</span>`
  }
  return ''
}

/** Renders the readout inside a dynamic metric tile (live by default; historical `HH:MM · val` on hover). */
export function sparkValInner(h: HostView, metric: SparkMetric, tall = false): string {
  const data = computeSparkData(h, metric, tall)
  if (data.hovered) {
    const valStr = metric === 'net' ? netStr(data.hovered.v) : `${Math.round(data.hovered.v)}%`
    return `<span class="dm-hov-t num">${hhmmStr(data.hovered.t)}</span><span class="dm-hov-sep">·</span><span class="dm-hov-v num">${esc(valStr)}</span>`
  }
  const lv = liveMetricValue(h, metric)
  if (metric === 'net') {
    if (lv == null) return `<span class="dim">—</span>`
    const [n, u = ''] = netStr(lv).split(' ')
    return `<span class="dm-live-v num">↓ ${esc(n)}<small>${esc(u)}</small></span>`
  }
  const sev = liveMetricSev(h, metric)
  return `<span class="dm-live-v num sev-${sev}">${lv == null ? '—' : Math.round(lv)}${lv == null ? '' : '<small>%</small>'}</span>`
}

/** Renders the SVG curve + soft vertical gradient area fill + baseline (zero overlapping window label). */
export function sparkPlotInner(h: HostView, metric: SparkMetric, tall = false): string {
  const W = 200
  const H = tall ? 44 : 24
  const padTop = tall ? 4 : 2
  const padBot = tall ? 4 : 2
  const data = computeSparkData(h, metric, tall)
  const X = (t: number) => clamp(1 + ((t - data.t0) / data.spanMs) * (W - 3), 1, W - 2)
  const Y = (v: number) => H - padBot - (clamp(v, 0, data.maxVal) / data.maxVal) * (H - padTop - padBot)
  const gid = sparkGradId(h.id, metric, tall)

  let svg = `<svg class="dm-spark-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">`
  svg += `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" style="stop-color:${data.color};stop-opacity:var(--dm-grad-top-op)"/><stop offset="100%" style="stop-color:${data.color};stop-opacity:var(--dm-grad-bot-op)"/></linearGradient></defs>`
  svg += `<line x1="0" x2="${W}" y1="${H - 0.5}" y2="${H - 0.5}" style="stroke:var(--dm-hair-soft)" stroke-width="1" vector-effect="non-scaling-stroke"/>`
  if (data.pts.length >= 2) {
    const coords = data.pts.map((p) => `${f1(X(p.t))},${f1(Y(p.v))}`)
    const firstX = f1(X(data.pts[0].t))
    const lastX = f1(X(data.pts[data.pts.length - 1].t))
    svg += `<path d="M${firstX},${H - 0.5} L${coords.join(' L')} L${lastX},${H - 0.5} Z" fill="url(#${gid})"/>`
    svg += `<polyline points="${coords.join(' ')}" fill="none" style="stroke:${data.color}" stroke-width="${tall ? 1.65 : 1.4}" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
  } else if (data.pts.length === 1) {
    const y = f1(Y(data.pts[0].v))
    svg += `<line x1="1" x2="${W - 2}" y1="${y}" y2="${y}" style="stroke:${data.color}" stroke-width="1.25" stroke-opacity=".55" stroke-dasharray="2 3" vector-effect="non-scaling-stroke"/>`
  }
  svg += '</svg>'
  const cross = data.hovered
    ? `<span class="dm-spark-cross" style="left:${f1(data.hovered.xPct)}%"></span><span class="dm-spark-dot" style="left:${f1(data.hovered.xPct)}%;top:${f1(data.hovered.yPct)}%;background:${data.color}"></span>`
    : ''
  return `${svg}${cross}`
}

function sparkWrap(h: HostView, metric: SparkMetric, tall = false): string {
  const key = `${h.id}:${metric}`
  return `<div class="dm-spark ${tall ? 'tall' : ''}" data-spark-host="${esc(h.id)}" data-spark-metric="${metric}" data-spark-tall="${tall ? '1' : '0'}" data-spark-win="${S.prefs.display.chartWindow}"><div class="dm-spark-body" data-spark-plot="${esc(key)}">${sparkPlotInner(h, metric, tall)}</div></div>`
}

// ---------------------------------------------------------------------------------------------
// Top bar, notice, footer

export function fleetLine(): string {
  const vis = visible()
  if (vis.length < 2) return ''
  return L(`${vis.length} 台设备`, `${vis.length} devices`)
}

export function topbar(): string {
  const view = currentView()
  const live = S.prefs.power.profile === 'realtime'
  const liveBadge = live
    ? `<button class="dm-live" type="button" id="dm-live-badge" data-act="exit-live" title="${L('点击退出实时模式，返回标准 15s', 'Click to return to Standard 15s')}">${ic('bolt', 11)}<span>${L('实时 5s', 'Live 5s')}</span>${ic('x', 10)}</button>`
    : ''
  const left =
    view === 'detail'
      ? `<div class="dm-brand"><button class="dm-back-btn" type="button" data-act="back-overview">${ic('back', 14)}<span>${L('返回', 'Back')}</span></button></div>`
      : `<div class="dm-brand"><span class="dm-brand-badge" aria-hidden="true">${ic('mark', 16)}</span><span class="t"><b class="ellip">Device Monitor</b>${visible().length >= 2 ? `<small class="ellip" id="dm-fleet">${fleetLine()}</small>` : ''}</span></div>`
  return `<header class="dm-top ${view === 'detail' ? 'is-detail' : ''}"><div class="dm-top-in">
    ${left}
    ${liveBadge}
    <button class="dm-ib round" type="button" data-act="refresh" title="${L('立即刷新', 'Refresh now')}" aria-label="${L('立即刷新', 'Refresh now')}">${ic('refresh', 14)}</button>
    <button class="dm-ib round" type="button" data-act="drawer" title="${L('设置', 'Settings')}" aria-label="${L('设置', 'Settings')}" aria-expanded="${S.ui.drawerOpen}">${ic('sliders', 14)}</button>
  </div></header>`
}

export function footInner(): string {
  const star = S.canOpenExternal
    ? `<button class="dm-star" type="button" data-act="star" title="${REPO_URL}">${ic('star', 11)}Star on GitHub</button>`
    : `<span class="dm-repo ellip">${REPO_TEXT}</span>`
  return `<footer class="dm-foot" id="dm-foot"><div class="dm-foot-in"><span class="num">v${esc(S.version)}</span>${star}</div></footer>`
}

export function noticeInner(): string {
  const wn = S.workerNotice
  let text: string | null = null
  let info = false
  if (S.ui.notice) {
    text = S.ui.notice.t
    info = S.ui.notice.kind === 'info'
  } else if (S.ui.toast && currentView() === 'detail') {
    const h = detailHost()
    if (!h || !activeAgents(h).length) {
      text = S.ui.toast
      info = true
    }
  } else if (wn && wn.kind === 'revert') {
    const why =
      wn.reason === 'battery'
        ? L('已切换为电池供电', 'switched to battery')
        : wn.reason === 'timeout'
          ? L(`已满 ${wn.minutes ?? 5} 分钟`, `${wn.minutes ?? 5} min elapsed`)
          : L('面板已关闭 2 分钟', 'panel closed for 2 min')
    text = L(`实时 5s 已自动回落到标准 15s：${why}。`, `Live 5s reverted to Standard 15s: ${why}.`)
  }
  if (!text) return ''
  return `<div class="dm-notice ${info ? 'info' : ''}" role="status"><div class="dm-notice-in">${ic(info ? 'link' : 'alert', 13)}<p>${esc(text)}</p><button class="dm-ib" type="button" data-act="notice-x" aria-label="${L('关闭提示', 'Dismiss')}">${ic('x', 12)}</button></div></div>`
}

// ---------------------------------------------------------------------------------------------
// Shared host badges, specs & inline SSH bind

const isSshTransport = (h: HostView): boolean =>
  h.caps.transport === 'ssh-persistent' || h.caps.transport === 'ssh-controlmaster' || h.caps.transport === 'ssh-direct'

function hostBadge(h: HostView, skipDown = false): string {
  if (h.status === 'offline') return skipDown ? '' : `<span class="tag crit">${L('离线', 'Offline')}</span>`
  if (h.status === 'auth') return skipDown ? '' : `<span class="tag crit">${L('鉴权失败', 'Auth failed')}</span>`
  if (h.status === 'basic') return `<span class="tag warn">${L('基础模式', 'Basic')}</span>`
  const q = h.metrics?.mem?.quota
  if (q === 'cgroup') return `<span class="tag">${L(`容器 ${Math.round(memTotalG(h))}G`, `Container ${Math.round(memTotalG(h))}G`)}</span>`
  if (q === 'wsl') return `<span class="tag">WSL2 ${Math.round(memTotalG(h))}G</span>`
  return ''
}

export function sshTimingTitle(h: HostView): string {
  const rtt = h.metrics?.rttMs
  if (rtt == null) return ''
  const r = Math.round(rtt)
  const sample = h.metrics?.sampleMs
  if (sample == null) return L(`SSH 采样 ${r} ms`, `SSH sample ${r} ms`)
  const s = Math.round(sample)
  return L(`SSH 往返 ${r} ms · 采样 ${s} ms`, `SSH RTT ${r} ms · Sample ${s} ms`)
}

function overviewRightPill(h: HostView): string {
  if (h.status === 'offline') return `<span class="dm-pill crit">${L('离线', 'Offline')}</span>`
  if (h.status === 'auth') return `<span class="dm-pill crit">${L('鉴权失败', 'Auth failed')}</span>`
  if (h.status === 'probing') return `<span class="dm-pill">${L('探测中', 'Probing')}</span>`
  const rtt = h.metrics?.rttMs
  if (isSshTransport(h)) {
    const tip = sshTimingTitle(h)
    return `<span class="dm-pill" data-transport="ssh"${tip ? ` title="${esc(tip)}"` : ''}>${rtt != null ? `SSH · ${Math.round(rtt)} ms` : 'SSH'}</span>`
  }
  if (h.caps.transport === 'orca-basic' || h.status === 'basic') {
    const lbl = L('基础', 'Basic')
    return `<span class="dm-pill" data-transport="basic">${rtt != null ? `${lbl} · ${Math.round(rtt)} ms` : lbl}</span>`
  }
  if (h.caps.transport === 'wsl-exec') {
    return `<span class="dm-pill" data-transport="wsl">WSL</span>`
  }
  return ''
}

function overviewSpecLine(h: HostView): string {
  const spec: string[] = []
  const info = h.info
  if (info?.osLabel) spec.push(esc(info.osLabel))
  if (info?.chipLabel) spec.push(esc(info.chipLabel))
  else if (info?.cores) spec.push(esc(L(`${info.cores} 核`, `${info.cores} cores`)))
  if (memTotalG(h)) spec.push(`${Math.round(memTotalG(h))}G`)
  if (h.metrics?.mem?.quota === 'cgroup') spec.push(esc(L('容器', 'Container')))
  if (!spec.length) spec.push(esc(kindLabel(L, h.kind)))
  return spec.join(' · ')
}

function detailSpecLine(h: HostView): string {
  const live = h.status === 'full' || h.status === 'basic'
  const spec: string[] = []
  const info = h.info
  if (info?.osLabel) spec.push(esc(info.osLabel))
  if (info?.chipLabel) spec.push(esc(info.chipLabel))
  if (info?.cores) spec.push(esc(L(`${info.cores} 核`, `${info.cores} cores`)))
  if (memTotalG(h)) spec.push(`${Math.round(memTotalG(h))}G`)
  if (isSshTransport(h)) {
    const tip = live ? sshTimingTitle(h) : ''
    const lbl = live && h.metrics?.rttMs != null ? `SSH ${Math.round(h.metrics.rttMs)} ms` : 'SSH'
    spec.push(tip ? `<span title="${esc(tip)}">${lbl}</span>` : lbl)
  } else if (h.caps.transport === 'orca-basic' || h.status === 'basic') {
    const lbl = L('基础', 'Basic')
    spec.push(live && h.metrics?.rttMs != null ? `${lbl} ${Math.round(h.metrics.rttMs)} ms` : lbl)
  } else if (h.caps.transport === 'wsl-exec') {
    spec.push('WSL')
  } else if (h.kind === 'local' && h.metrics?.uptimeSec) {
    spec.push(esc(upShort(L, h.metrics.uptimeSec)))
  }
  if (!spec.length) spec.push(esc(kindLabel(L, h.kind)))
  return spec.join(' · ')
}

function targetWorkspaceId(h: HostView): string | null {
  const ag = activeAgents(h)[0]
  if (ag?.workspaceId) return ag.workspaceId
  const running = h.workspaces.find((w) => w.state && w.state !== 'inactive' && w.state !== 'archived' && w.state !== 'closed')
  return running?.id ?? null
}

function defaultBindCandidate(h: HostView): string {
  const draft = S.ui.bindDraft[h.id]
  if (draft != null) return draft
  const ov = hostOverrideOf(S.prefs, h)?.sshHost
  if (ov) return ov
  const lower = h.name.toLowerCase()
  const matched = S.sshCandidates.find((c) => c.toLowerCase() === lower)
  return matched ?? S.sshCandidates[0] ?? ''
}

function basicBindStrip(h: HostView): string {
  if (h.status !== 'basic') return ''
  const cands = S.sshCandidates
  const val = defaultBindCandidate(h)
  const err = S.ui.testResult[h.id] && !S.ui.testResult[h.id].ok && !S.ui.testResult[h.id].busy ? S.ui.testResult[h.id].t : ''
  const picker = cands.length
    ? `<select class="sel bind-sel" data-bind-pick="${esc(h.id)}" aria-label="${L('选择 SSH 别名', 'Choose SSH alias')}">${cands.map((c) => `<option value="${esc(c)}" ${c === val ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>`
    : `<input class="field-in bind-in" data-bind-input="${esc(h.id)}" value="${esc(val)}" placeholder="${L('SSH 别名或 user@host', 'SSH alias or user@host')}" aria-label="SSH">`
  return `<div class="dm-basic-bar" data-stop-card="1">
    <span class="bb-txt">${statusDot(h)}<span>${L('在线 · 基础模式，绑定 SSH 解锁完整指标', 'Online · Basic mode, bind SSH for full metrics')}</span></span>
    <span class="bb-act">${picker}<button class="mini-btn pri" type="button" data-act="bind-go" data-id="${esc(h.id)}" ${S.ui.probing ? 'disabled' : ''}>${S.ui.probing ? L('绑定中…', 'Binding…') : L('绑定 SSH', 'Bind SSH')}</button></span>
    ${err ? `<div class="err-line">${esc(err)}</div>` : ''}
  </div>`
}

function batteryMetaText(b: NonNullable<HostView['metrics']>['battery']): string {
  if (!b) return ''
  const state =
    b.state === 'charging'
      ? L('充电中', 'Charging')
      : b.state === 'full'
        ? L('已充满', 'Full')
        : b.state === 'plugged'
          ? L('已接电源', 'Plugged in')
          : b.state === 'discharging'
            ? `${L('放电', 'Discharging')}${b.minutesLeft ? ` · ${Math.floor(b.minutesLeft / 60)}h${String(b.minutesLeft % 60).padStart(2, '0')}m` : ''}${b.watts ? ` · ${f1(b.watts)}W` : ''}`
            : L('电池', 'Battery')
  return b.lowPower ? `${state} · ${L('低电量模式', 'Low Power')}` : state
}

// ---------------------------------------------------------------------------------------------
// Default Home: All-Devices Overview (strict dynamic vs static separation)

export function overviewCard(h: HostView): string {
  const m = h.metrics
  const ag = activeAgents(h)
  const focus = h.id === S.focusId
  const down = isDown(h)
  const fx = focus ? `<span class="fx" title="${L('当前聚焦设备', 'Active focused device')}" aria-label="${L('当前聚焦', 'Focused')}">${ic('focus', 12)}</span>` : ''
  const agPill = ag.length ? `<span class="dm-ag-pill num" title="${ag.length} Agent">${ic('bot', 10)}${ag.length}</span>` : ''
  const rightPill = overviewRightPill(h)

  let body = ''
  if (down || h.status === 'probing' || !m) {
    const msg =
      h.status === 'auth'
        ? L('SSH 鉴权失败，已停止重试', 'SSH authentication failed; retries stopped')
        : h.status === 'offline'
          ? `${L('离线', 'Offline')}${h.lastSeen ? ` · ${L('上次在线', 'last seen')} ${agoStr(L, Date.now() - h.lastSeen)}` : ''}`
          : L('正在探测设备与传感器…', 'Probing device and sensors…')
    const actBtn =
      down
        ? `<button class="mini-btn" type="button" data-act="retry" data-id="${esc(h.id)}" data-stop-card="1">${L('重试', 'Retry')}</button>`
        : ''
    body = `<div class="dm-card-state ${down ? 'crit' : ''}"><span class="ellip">${esc(msg)}</span>${actBtn}</div>`
  } else if (h.status === 'basic') {
    const memTile = m.mem
      ? `<div class="dm-tile" data-k="mem">
          <div class="dm-tile-top">
            <span class="dm-tile-lb">${ic('mem', 12)}${L('内存', 'Mem')}</span>
            <span class="dm-tile-aux num"><span class="dm-aux-short">${memUsedShortStr(m.mem.usedBytes)}</span><span class="dm-aux-full">${memUsageStr(m.mem.usedBytes, m.mem.totalBytes)}</span></span>
          </div>
          <div class="dm-tile-val" data-spark-val="${esc(h.id)}:mem">${sparkValInner(h, 'mem', false)}</div>
          ${sparkWrap(h, 'mem', false)}
        </div>`
      : ''
    const loadInfo = m.load ? `<div class="dm-basic-meta num">${L('负载', 'Load')} <b>${m.load[0].toFixed(2)}</b></div>` : ''
    body = `<div class="dm-dyn-grid" data-cols="1">${memTile}</div>${loadInfo}${basicBindStrip(h)}`
  } else {
    // Category 1: Dynamic fluctuating metrics (CPU / Memory / optional GPU) — forced single row
    const dt = diskTemp(h)
    const bt = batteryTemp(h)
    const tiles: string[] = []

    // CPU tile
    tiles.push(`<div class="dm-tile" data-k="cpu">
      <div class="dm-tile-top">
        <span class="dm-tile-lb">${ic('cpu', 12)}CPU</span>
        ${tempPill('cpu', cpuTemp(h))}
      </div>
      <div class="dm-tile-val" data-spark-val="${esc(h.id)}:cpu">${sparkValInner(h, 'cpu', false)}</div>
      ${sparkWrap(h, 'cpu', false)}
    </div>`)

    // Memory tile
    if (m.mem) {
      const mem = m.mem
      tiles.push(`<div class="dm-tile" data-k="mem">
        <div class="dm-tile-top">
          <span class="dm-tile-lb">${ic('mem', 12)}${L('内存', 'Mem')}</span>
          <span class="dm-tile-aux num"><span class="dm-aux-short">${memUsedShortStr(mem.usedBytes)}</span><span class="dm-aux-full">${memUsageStr(mem.usedBytes, mem.totalBytes)}</span></span>
        </div>
        <div class="dm-tile-val" data-spark-val="${esc(h.id)}:mem">${sparkValInner(h, 'mem', false)}</div>
        ${sparkWrap(h, 'mem', false)}
      </div>`)
    }

    // GPU tile (ONLY when device has a GPU)
    if (m.gpu) {
      const g = m.gpu
      if (g.paused) {
        const shot = g.oneShotAt != null && g.util != null
        const btn = h.kind === 'local' ? `<button class="mini-btn" type="button" data-act="dgpu-once" data-id="${esc(h.id)}" data-stop-card="1">${shot ? L('再测', 'Again') : L('单次检测', 'Check')}</button>` : ''
        tiles.push(`<div class="dm-tile dm-tile-gpu-paused" data-k="gpu">
          <div class="dm-tile-top">
            <span class="dm-tile-lb">${ic('gpu', 12)}GPU</span>
            <span class="dm-temp-pill">${L('暂停', 'Paused')}</span>
          </div>
          <div class="dm-tile-val"><span class="dm-live-v num dim">${shot ? `${Math.round(g.util!)}<small>%</small>` : '—'}</span></div>
          <div class="dm-gpu-pause-row"><span class="dim ellip">${esc(L('省电暂停', 'Power saving'))}</span>${btn}</div>
        </div>`)
      } else {
        tiles.push(`<div class="dm-tile" data-k="gpu">
          <div class="dm-tile-top">
            <span class="dm-tile-lb">${ic('gpu', 12)}GPU</span>
            ${gpuTempPill(h)}
          </div>
          <div class="dm-tile-val" data-spark-val="${esc(h.id)}:gpu">${sparkValInner(h, 'gpu', false)}</div>
          ${sparkWrap(h, 'gpu', false)}
        </div>`)
      }
    }

    // Category 2: Single-line horizontal capacity strips (Disk + conditional Battery)
    const statics: string[] = []
    const d = tightestDisk(h)
    if (S.prefs.metrics.disk && d) {
      const dp = diskPct(d)
      const dSev = sevOf(S.prefs, 'disk', effectiveDiskPct(d))
      const dTempVal = d.tempC ?? (m.disks.length === 1 ? dt : null)
      const dTempHtml =
        dTempVal != null
          ? ` · <span class="sev-${tempSevOf('disk', dTempVal, S.prefs)}" data-temp-src="disk" title="${esc(`${L('磁盘温度', 'Disk Temp')} ${T(dTempVal)}`)}">${T(dTempVal)}</span>`
          : ''
      const freeStr = capStr(d.availBytes, true)
      statics.push(`<div class="dm-cap-row" data-k="disk">
        <span class="dm-cap-lb">${ic('disk', 12)}<span>${L('磁盘', 'Disk')}</span></span>
        ${capBar(dp, dSev)}
        <span class="dm-cap-val num"><b class="sev-${dSev}">${Math.round(dp)}%</b> · <span class="dm-free-full">${L(`剩 ${freeStr}`, `${freeStr} free`)}</span><span class="dm-free-short">${freeStr}</span>${dTempHtml}</span>
      </div>`)
    }

    const b = m.battery
    if (b && (b.state === 'discharging' || b.pct <= 20 || S.prefs.metrics.battery)) {
      const bs = batterySev(b.pct, S.prefs)
      const bTempHtml =
        bt != null
          ? ` · <span class="sev-${tempSevOf('battery', bt, S.prefs)}" data-temp-src="battery" title="${esc(`${L('电池温度', 'Battery Temp')} ${T(bt)}`)}">${T(bt)}</span>`
          : ''
      statics.push(`<div class="dm-cap-row" data-k="battery">
        <span class="dm-cap-lb">${ic(b.pct <= 20 ? 'batlow' : 'battery', 12)}<span>${L('电池', 'Battery')}</span></span>
        ${capBar(b.pct, bs)}
        <span class="dm-cap-val num"><b class="sev-${bs}">${Math.round(b.pct)}%</b><span class="dm-free-full"> · ${esc(batteryMetaText(b))}</span>${bTempHtml}</span>
      </div>`)
    }

    body = `<div class="dm-dyn-grid" data-cols="${tiles.length}">${tiles.join('')}</div>${statics.length ? `<div class="dm-static-list">${statics.join('')}</div>` : ''}`
  }

  return `<article class="dm-card ${focus ? 'is-focus' : ''} ${down ? 'is-down' : ''}" data-act="open-detail" data-id="${esc(h.id)}" tabindex="0" role="button" aria-label="${esc(alias(h))}">
    <div class="dm-card-hd">
      <div class="dm-card-id">
        <div class="dm-card-title">${statusDot(h)}<h3 class="ellip">${esc(alias(h))}</h3>${fx}${agPill}</div>
        <div class="dm-card-sub ellip">${overviewSpecLine(h)}</div>
      </div>
      ${rightPill ? `<div class="dm-card-right">${rightPill}</div>` : ''}
    </div>
    ${body}
  </article>`
}

export function overviewGroups(): { label: string | null; list: HostView[] }[] {
  const all = visible()
  if (all.length <= OVERVIEW_SEARCH_ABOVE) return [{ label: null, list: all }]
  const list = all.filter((h) => matches(h, S.ui.ovQuery))
  const att = attention(S.prefs, list)
  const rest = list.filter((h) => !att.includes(h))
  return [
    { label: L('需要关注', 'Needs attention'), list: att },
    { label: att.length ? L('其余', 'Others') : L('全部设备', 'All devices'), list: rest }
  ].filter((g) => g.list.length)
}

function compactCell(text: string, sev: Sev = 'ok', dim = false, title = ''): string {
  return `<div class="c num ${dim ? 'dim' : 'sev-' + sev}" role="cell"${title ? ` title="${esc(title)}"` : ''}><span class="t">${esc(text)}</span></div>`
}

export function overviewListInner(): string {
  const groups = overviewGroups()
  if (!groups.length) return `<div class="empty-line" style="padding:10px 12px">${L('没有匹配的设备', 'No matching device')}</div>`

  if (S.prefs.view.overviewDensity === 'compact') {
    const showDisk = S.prefs.metrics.disk
    const cols = showDisk
      ? ['CPU', L('内存', 'Mem'), L('磁盘', 'Disk'), L('温度', 'Temp'), 'GPU']
      : ['CPU', L('内存', 'Mem'), L('温度', 'Temp'), 'GPU']
    const tpl = showDisk
      ? 'minmax(0,1fr) 40px 40px 40px 44px 38px 28px'
      : 'minmax(0,1fr) 42px 42px 46px 40px 28px'
    const spanN = cols.length
    let s = `<div class="cmx" style="grid-template-columns:${tpl}" role="table" aria-label="${L('设备一览', 'Devices')}">`
    s += `<div class="hd l" role="columnheader">${L('设备', 'Device')}</div>${cols.map((c) => `<div class="hd" role="columnheader">${c}</div>`).join('')}<div class="hd" role="columnheader" style="padding-right:12px" title="Agent" aria-label="Agent">${ic('bot', 11)}</div>`
    for (const g of groups) {
      if (g.label) s += `<div class="cmg" role="presentation" style="grid-column:1/-1">${g.label} · <b class="num">${g.list.length}</b></div>`
      for (const h of g.list) {
        const m = h.metrics
        const ag = activeAgents(h).length
        s += `<div class="cmx-row" role="row" data-act="open-detail" data-id="${esc(h.id)}" tabindex="0" aria-label="${esc(alias(h))}">`
        s += `<div class="c l" role="cell">${statusDot(h)}<span class="ellip">${esc(sname(h))}</span>${h.id === S.focusId ? ic('focus', 10) : ''}</div>`
        if (isDown(h) || h.status === 'probing' || !m) {
          const downTxt = `${statusWord(L, h.status)}${h.status === 'offline' && h.lastSeen ? ' · ' + agoStr(L, Date.now() - h.lastSeen) : ''}`
          s += `<div class="c span ${isDown(h) ? 'sev-crit' : ''}" role="cell" style="grid-column:span ${spanN}">${esc(downTxt)}</div>`
        } else if (h.status === 'basic') {
          const mp = memPct(h)
          s += compactCell('—', 'ok', true)
          s += compactCell(pct(mp), sevOf(S.prefs, 'memory', mp))
          if (showDisk) s += compactCell('—', 'ok', true)
          s += compactCell('—', 'ok', true)
          s += compactCell('—', 'ok', true)
        } else {
          const mp = memPct(h)
          const d = tightestDisk(h)
          const dp = d ? diskPct(d) : null
          const ct = cpuTemp(h)
          const gt = gpuTemp(h)
          s += compactCell(pct(m.cpu), sevOf(S.prefs, 'cpu', m.cpu))
          s += compactCell(pct(mp), sevOf(S.prefs, 'memory', mp))
          if (showDisk) s += dp != null ? compactCell(`${Math.round(dp)}%`, sevOf(S.prefs, 'disk', effectiveDiskPct(d!))) : compactCell('—', 'ok', true)
          s += ct != null ? compactCell(T(ct), tempSevOf('cpu', ct, S.prefs), false, `CPU ${T(ct)}`) : compactCell('—', 'ok', true)
          const gpuTitle =
            gt != null
              ? `GPU ${pct(m.gpu?.util)} · GPU ${T(gt)}`
              : m.gpu?.tempDormant
                ? `GPU ${pct(m.gpu?.util)} · ${L('GPU 已断电休眠', 'GPU power-gated (idle)')}`
                : ''
          s += m.gpu ? (m.gpu.paused ? compactCell(L('停', 'off'), 'ok', true) : compactCell(pct(m.gpu.util), 'ok', false, gpuTitle)) : compactCell('—', 'ok', true)
        }
        s += `<div class="c num e ${ag ? '' : 'dim'}" role="cell">${ag || '·'}</div>`
        s += '</div>'
      }
    }
    return s + '</div>'
  }

  let s = '<div class="dm-cards">'
  for (const g of groups) {
    if (g.label) s += `<div class="dm-ov-gh">${g.label} · <b class="num">${g.list.length}</b></div>`
    s += g.list.map(overviewCard).join('')
  }
  return s + '</div>'
}

export function overviewView(): string {
  const vis = visible()
  if (!vis.length) {
    return `<div class="dm-state" style="margin-top:12px"><h3>${L('没有可见设备', 'No visible device')}</h3><p>${L('所有设备都被隐藏了。', 'All devices are hidden.')}</p><div class="acts"><button class="mini-btn" type="button" data-act="drawer">${L('管理设备', 'Manage devices')}</button></div></div>`
  }
  const search =
    vis.length > OVERVIEW_SEARCH_ABOVE
      ? `<div class="dm-ov-q"><label class="search">${ic('search', 12)}<input id="dm-ovq" type="search" value="${esc(S.ui.ovQuery)}" placeholder="${L(`搜索 ${vis.length} 台设备`, `Search ${vis.length} devices`)}" aria-label="${L('搜索设备', 'Search devices')}" autocomplete="off"></label></div>`
      : ''
  return `${search}<div id="dm-ov">${overviewListInner()}</div>`
}

// ---------------------------------------------------------------------------------------------
// Detail View (same dynamic/static split + Active Agents + Diagnostics dock)

export function detailHeadInner(h: HostView): string {
  const focus = h.id === S.focusId
  const lockOn = S.prefs.statusBar.trackMode === 'pin-device' && S.prefs.statusBar.pinnedHostId === h.id
  const pinOn = S.prefs.hosts.pinnedIds.includes(h.id)
  const fx = focus ? `<span class="fx" title="${L('当前聚焦设备', 'Active focused device')}" aria-label="${L('当前聚焦', 'Focused')}">${ic('focus', 13)}</span>` : ''
  const wsId = targetWorkspaceId(h)
  const lockBtn = S.statusBarSupported
    ? `<button class="dm-ib sq" type="button" data-act="lock-sb" data-id="${esc(h.id)}" aria-pressed="${lockOn}" title="${lockOn ? L('取消锁定底部状态栏', 'Unlock status bar tracking') : L('锁定到底部状态栏跟踪此设备', 'Lock status bar to this device')}" aria-label="${lockOn ? L('取消锁定状态栏', 'Unlock status bar') : L('锁定到底部状态栏', 'Lock to status bar')}">${ic('pin', 14)}</button>`
    : ''
  const secondBtn = wsId
    ? `<button class="dm-ib sq" type="button" data-act="open-ws" data-ws="${esc(wsId)}" title="${L('切换到此设备的 Orca 工作区', 'Switch to Orca workspace on this device')}" aria-label="${L('切换工作区', 'Switch workspace')}">${ic('window', 14)}</button>`
    : `<button class="dm-ib sq" type="button" data-act="pin-host" data-id="${esc(h.id)}" aria-pressed="${pinOn}" title="${pinOn ? L('取消一览置顶', 'Unpin from Overview top') : L('置顶到一览首位', 'Pin to Overview top')}" aria-label="${pinOn ? L('取消置顶', 'Unpin') : L('置顶', 'Pin')}">${ic('window', 14)}</button>`
  return `<div class="dm-detail-hd-row">
      <div class="dm-detail-id">
        <div class="l1">${statusDot(h)}<h2><span class="ellip">${esc(alias(h))}</span></h2>${fx}${hostBadge(h)}</div>
      </div>
      <div class="dm-detail-acts">${lockBtn}${secondBtn}</div>
    </div>
    <div class="l2 ellip">${detailSpecLine(h)}</div>
    ${basicBindStrip(h)}`
}

export function detailDynInner(h: HostView): string {
  const v = h.metrics
  if (!v) return ''
  const cards: string[] = []
  const cores = h.info?.cores ?? 0

  if (h.status === 'basic') {
    if (v.mem) {
      cards.push(`<div class="dm-dcard" data-k="mem">
        <div class="dm-dcard-hd"><span class="dm-dcard-lb">${ic('mem', 13)}${L('内存', 'Memory')}</span><span class="dm-dcard-aux num">${memUsageStr(v.mem.usedBytes, v.mem.totalBytes)}</span></div>
        <div class="dm-dcard-val" data-spark-val="${esc(h.id)}:mem">${sparkValInner(h, 'mem', true)}</div>
        ${sparkWrap(h, 'mem', true)}
        <div class="dm-dcard-sub">${L('基础模式仅采集内存与负载', 'Basic mode reports memory and load only')}</div>
      </div>`)
    }
    if (v.load) {
      const lv = v.load[0]
      cards.push(`<div class="dm-dcard" data-k="load">
        <div class="dm-dcard-hd"><span class="dm-dcard-lb">${ic('activity', 13)}${L('系统负载', 'Load average')}</span><span class="dm-dcard-aux num">${L(`${cores} 核`, `${cores} cores`)}</span></div>
        <div class="dm-dcard-val"><span class="dm-live-v num ${S.prefs.alerts.enabled && cores && lv > cores ? 'sev-warn' : ''}">${lv.toFixed(2)}</span></div>
        <div class="dm-dcard-sub num">1m ${v.load[0].toFixed(2)} · 5m ${v.load[1].toFixed(2)} · 15m ${v.load[2].toFixed(2)}</div>
      </div>`)
    }
    return cards.join('')
  }

  // 1. CPU
  const loadSub = v.load
    ? `${L('负载', 'Load')} <b class="num ${S.prefs.alerts.enabled && cores && v.load[0] > cores ? 'sev-warn' : ''}">${v.load[0].toFixed(2)}</b> · ${L(`${cores} 核`, `${cores} cores`)}`
    : L(`${cores} 核`, `${cores} cores`)
  cards.push(`<div class="dm-dcard" data-k="cpu">
    <div class="dm-dcard-hd"><span class="dm-dcard-lb">${ic('cpu', 13)}CPU</span>${tempPill('cpu', cpuTemp(h))}</div>
    <div class="dm-dcard-val" data-spark-val="${esc(h.id)}:cpu">${sparkValInner(h, 'cpu', true)}</div>
    ${sparkWrap(h, 'cpu', true)}
    <div class="dm-dcard-sub">${loadSub}</div>
  </div>`)

  // 2. Memory
  if (v.mem) {
    const mem = v.mem
    const swap = mem.swapTotalBytes ? Math.round((mem.swapUsedBytes / mem.swapTotalBytes) * 100) : null
    const tail = mem.quota === 'wsl' ? L('WSL2 配额', 'WSL2 limit') : mem.quota === 'cgroup' ? L('容器配额', 'container limit') : swap != null ? `Swap <b class="num ${S.prefs.alerts.enabled && swap > 10 ? 'sev-warn' : ''}">${swap}%</b>` : ''
    const sub = `<b class="num">${f1(mem.usedBytes / GIB)} / ${Math.round(mem.totalBytes / GIB)}G</b>${tail ? ` · ${tail}` : ''}`
    cards.push(`<div class="dm-dcard" data-k="mem">
      <div class="dm-dcard-hd"><span class="dm-dcard-lb">${ic('mem', 13)}${L('内存', 'Memory')}</span><span class="dm-dcard-aux num">${memUsageStr(mem.usedBytes, mem.totalBytes)}</span></div>
      <div class="dm-dcard-val" data-spark-val="${esc(h.id)}:mem">${sparkValInner(h, 'mem', true)}</div>
      ${sparkWrap(h, 'mem', true)}
      <div class="dm-dcard-sub">${sub}</div>
    </div>`)
  }

  // 3. GPU (when device has GPU)
  if (v.gpu) {
    const g = v.gpu
    if (g.paused) {
      const shot = g.oneShotAt != null && g.util != null
      const why = S.prefs.power.profile === 'eco' && S.power.source === 'ac' ? L('省电模式已暂停', 'Paused by Eco') : L('电池供电已暂停', 'Paused on battery')
      const btn = h.kind === 'local' ? `<button class="mini-btn" type="button" data-act="dgpu-once" data-id="${esc(h.id)}">${shot ? L('再测', 'Again') : L('单次检测', 'Check once')}</button>` : ''
      cards.push(`<div class="dm-dcard" data-k="gpu">
        <div class="dm-dcard-hd"><span class="dm-dcard-lb">${ic('gpu', 13)}GPU</span><span class="tag">${L('已暂停', 'Paused')}</span></div>
        <div class="dm-dcard-val"><span class="dm-live-v num ${shot ? '' : 'dim'}">${shot ? `${Math.round(g.util!)}<small>%</small>` : L('暂停', 'Paused')}</span></div>
        <div class="dm-gpu-pause-row">${ic('moon', 12)}<span class="dim ellip">${esc(why)}</span>${btn}</div>
        <div class="dm-dcard-sub">${shot ? `${L('单次读数', 'One-shot')} <b class="num">${clockStr(g.oneShotAt!)}</b>` : esc(g.name)}</div>
      </div>`)
    } else {
      const parts: string[] = []
      if (g.vramTotalMiB) parts.push(`${L('显存', 'VRAM')} <b class="num">${f1((g.vramUsedMiB ?? 0) / 1024)}/${f1(g.vramTotalMiB / 1024)}G</b>`)
      if (g.powerW != null) parts.push(`<b class="num">${Math.round(g.powerW)}${g.powerMaxW ? `/${Math.round(g.powerMaxW)}` : ''}W</b>`)
      if (g.freqMhz != null && Number.isFinite(g.freqMhz) && g.freqMhz > 0) {
        if (!parts.length) parts.push(esc(g.name))
        parts.push(`<b class="num">${Math.round(g.freqMhz)} MHz</b>`)
      }
      const multiRows =
        g.gpus && g.gpus.length > 1
          ? `<div class="dm-mgpu" aria-label="${L('多卡明细', 'Per-GPU breakdown')}">${g.gpus
              .map((d, idx) => {
                const uStr = d.util != null ? `${Math.round(d.util)}%` : '—'
                const vStr = d.vramTotalMiB
                  ? `${f1((d.vramUsedMiB ?? 0) / 1024)}/${f1(d.vramTotalMiB / 1024)}G`
                  : esc(d.name)
                const tStr = d.tempC != null ? T(d.tempC) : '—'
                const tSev = d.tempC != null ? tempSevOf('gpu', d.tempC, S.prefs) : 'ok'
                const tip = [
                  `GPU ${idx}`,
                  d.name,
                  d.powerW != null ? `${Math.round(d.powerW)}${d.powerMaxW ? `/${Math.round(d.powerMaxW)}` : ''}W` : ''
                ]
                  .filter(Boolean)
                  .join(' · ')
                return `<div class="dm-mgpu-r num" title="${esc(tip)}"><span class="dm-mgpu-id">#${idx}</span><span class="dm-mgpu-u">${uStr}</span><span class="dm-mgpu-v">${vStr}</span><span class="dm-mgpu-t sev-${tSev}">${tStr}</span></div>`
              })
              .join('')}</div>`
          : ''
      cards.push(`<div class="dm-dcard" data-k="gpu">
        <div class="dm-dcard-hd"><span class="dm-dcard-lb">${ic('gpu', 13)}GPU</span>${gpuTempPill(h)}</div>
        <div class="dm-dcard-val" data-spark-val="${esc(h.id)}:gpu">${sparkValInner(h, 'gpu', true)}</div>
        ${sparkWrap(h, 'gpu', true)}
        <div class="dm-dcard-sub">${parts.length ? parts.join(' · ') : esc(g.name)}</div>
        ${multiRows}
      </div>`)
    }
  }

  // 4. Optional Network throughput (only when enabled in Settings)
  if (S.prefs.metrics.network && v.net) {
    cards.push(`<div class="dm-dcard" data-k="net">
      <div class="dm-dcard-hd"><span class="dm-dcard-lb">${ic('net', 13)}${L('网络', 'Network')}</span><span class="dm-dcard-aux num">${esc(v.net.iface)}</span></div>
      <div class="dm-dcard-val" data-spark-val="${esc(h.id)}:net">${sparkValInner(h, 'net', true)}</div>
      ${sparkWrap(h, 'net', true)}
      <div class="dm-dcard-sub">↑ <b class="num">${netStr(v.net.txBps)}</b> · ${esc(v.net.iface)}</div>
    </div>`)
  }

  return cards.join('')
}

export function detailStaticInner(h: HostView): string {
  const v = h.metrics
  if (!v || h.status !== 'full') return ''
  const rows: string[] = []
  const dt = diskTemp(h)
  const bt = batteryTemp(h)

  // All real physical disk partitions (when panel disk toggle is enabled)
  if (S.prefs.metrics.disk && v.disks.length) {
    v.disks.forEach((d, idx) => {
      const dp = diskPct(d)
      const dSev = sevOf(S.prefs, 'disk', effectiveDiskPct(d))
      const freeStr = capStr(d.availBytes, true)
      const purgeNote =
        d.purgeableBytes && d.purgeableBytes >= 1024 ** 3
          ? ` (+${capStr(d.purgeableBytes, true)} ${L('可清除', 'purgeable')})`
          : ''
      const perDiskTemp = d.tempC ?? (v.disks.length === 1 && idx === 0 ? dt : null)
      const dTempHtml =
        perDiskTemp != null
          ? ` · <span class="sev-${tempSevOf('disk', perDiskTemp, S.prefs)}" data-temp-src="disk" title="${esc(`${L('磁盘温度', 'Disk Temp')} ${T(perDiskTemp)}`)}">${T(perDiskTemp)}</span>`
          : ''
      rows.push(`<div class="dm-static-row" data-k="disk">
        <div class="dm-cap-top">
          <span class="dm-cap-lb">${ic('disk', 13)}<b class="num">${esc(d.mount)}</b> <span class="num sev-${dSev}">${Math.round(dp)}%</span></span>
          <span class="dm-cap-meta num ellip" title="${esc(`${diskUsageStr(d.usedBytes, d.sizeBytes)} · ${L('物理剩余', 'Physical free')} ${freeStr}${purgeNote}`)}">${diskUsageStr(d.usedBytes, d.sizeBytes)} · <span class="dm-free-full">${L(`剩 ${freeStr}`, `${freeStr} free`)}${esc(purgeNote)}</span><span class="dm-free-short">${freeStr}</span>${dTempHtml}</span>
        </div>
        ${capBar(dp, dSev)}
      </div>`)
    })
  }

  // Laptop battery ALWAYS shown on Detail view when present
  if (v.battery) {
    const b = v.battery
    const bs = batterySev(b.pct, S.prefs)
    const bTempHtml =
      bt != null
        ? ` · <span class="sev-${tempSevOf('battery', bt, S.prefs)}" data-temp-src="battery" title="${esc(`${L('电池温度', 'Battery Temp')} ${T(bt)}`)}">${T(bt)}</span>`
        : ''
    rows.push(`<div class="dm-static-row" data-k="battery">
      <div class="dm-cap-top">
        <span class="dm-cap-lb">${ic(b.pct <= 20 ? 'batlow' : 'battery', 13)}${L('电池', 'Battery')} <b class="num sev-${bs}">${Math.round(b.pct)}%</b></span>
        <span class="dm-cap-meta ellip">${esc(batteryMetaText(b))}${bTempHtml}</span>
      </div>
      ${capBar(b.pct, bs)}
    </div>`)
  }

  return rows.join('')
}

/** Active Orca agents only. Renders nothing when there are zero active agents on this host. */
export function agentsInner(h: HostView): string {
  const ags = activeAgents(h)
  if (!ags.length) return ''
  const now = Date.now()
  let s = `<section class="dm-sec" aria-label="Agent"><div class="dm-h"><span>${L('活跃 Agent', 'Active agents')} · <b class="num">${ags.length}</b></span>${S.ui.toast ? `<span role="status" style="color:var(--dm-ok)">${esc(S.ui.toast)}</span>` : ''}</div>`
  s += ags
    .map((a) => {
      const st = a.state === 'blocked' ? 'waiting' : a.state
      return `<button class="ag" type="button" data-act="agent" data-ws="${esc(a.workspaceId)}" data-term="${esc(a.terminalId ?? '')}" title="${L('聚焦此 Agent 终端', 'Focus this agent terminal')}">
    <span class="gd ${st}"></span>
    <span class="who ellip">${esc(a.agent || a.title || 'Agent')} <span class="s ${st}">${agentWord(L, a.state)}</span></span>
    <span class="ws num ellip">${esc(a.workspaceName)}${a.branch ? ' · ' + esc(a.branch) : ''}</span>
    <span class="du">${durStr(L, now - a.since)}</span>
  </button>`
    })
    .join('')
  return s + '</section>'
}

// ---------------------------------------------------------------------------------------------
// Lightweight Diagnostics Dock

export function diagLive(): string {
  const cad = S.cadence
  if (cad.diag == null) return L('已暂停', 'Paused')
  return `${L('采集中', 'Live')} · ${cad.diag}s`
}

function coreCell(u: number): string {
  const s = sevOf(S.prefs, 'cpu', u)
  return s === 'crit'
    ? `color-mix(in srgb, var(--dm-crit) ${Math.round(55 + u * 0.4)}%, transparent)`
    : s === 'warn'
      ? `color-mix(in srgb, var(--dm-warn) ${Math.round(45 + u * 0.4)}%, transparent)`
      : `color-mix(in srgb, var(--dm-fg) ${Math.round(10 + u * 0.62)}%, transparent)`
}

const memStr = (mib: number) => (!Number.isFinite(mib) ? '—' : mib >= 1024 ? `${f1(mib / 1024)}G` : `${Math.round(mib)}M`)
const waiting = () => `<div class="empty-line">${L('正在读取…', 'Reading…')}</div>`

export function diagInner(h: HostView): string {
  const k = activeDiag(h)
  const v = h.metrics
  if (!k || !v) return ''
  const diag = S.diag && S.diag.hostId === h.id && S.diag.kind === k ? S.diag : null
  if (k === 'cores') {
    const cs = v.cores ?? []
    if (!cs.length) return `<div class="empty-line">${L('此设备不提供分核读数', 'No per-core readings on this host')}</div>`
    const fold = cs.length > 32 && !S.ui.coresMore
    const shown = fold ? cs.slice(0, 16) : cs
    const rows: [string, number[], number][] = []
    const pc = h.info?.pCores
    const ec = h.info?.eCores
    if (!fold && pc && ec && pc + ec === shown.length) {
      // Apple Silicon Darwin kernel numbers efficiency cores first (0..eCores-1), then performance cores.
      rows.push(['E', shown.slice(0, ec), 0])
      rows.push(['P', shown.slice(ec), ec])
    } else for (let i = 0; i < shown.length; i += 8) rows.push([String(i), shown.slice(i, i + 8), i])
    let s = `<div class="cores">${rows
      .map(
        ([lb, list, off]) =>
          `<div class="row"><span class="num">${lb}</span><div class="cells" style="grid-template-columns:repeat(8,minmax(0,1fr))">${list.map((u, i) => `<i style="background:${coreCell(u)}" title="${L('核', 'core')} ${off + i} · ${Math.round(u)}%"></i>`).join('')}</div></div>`
      )
      .join('')}</div>`
    if (cs.length > 32)
      s += `<div class="more"><button class="linkbtn" type="button" data-act="cores-more" style="font-size:10.5px">${S.ui.coresMore ? L('收起到前 16 核', 'Show first 16 cores') : L(`展开全部 ${cs.length} 核`, `Show all ${cs.length} cores`)}</button></div>`
    const sp = v.cpuSplit
    if (sp) {
      const io = sp.iowait
      s += `<div class="split" aria-hidden="true"><i style="width:${sp.user}%;background:var(--dm-tick-on)"></i><i style="width:${sp.sys}%;background:var(--dm-info)"></i>${io ? `<i style="width:${io}%;background:var(--dm-warn)"></i>` : ''}</div>`
      s += `<div class="legend-row"><span><i style="background:var(--dm-tick-on)"></i>user <span class="num">${f1(sp.user)}%</span></span><span><i style="background:var(--dm-info)"></i>sys <span class="num">${f1(sp.sys)}%</span></span>${io ? `<span><i style="background:var(--dm-warn)"></i>iowait <span class="num">${f1(io)}%</span></span>` : ''}<span>idle <span class="num">${f1(Math.max(0, 100 - (v.cpu ?? 0)))}%</span></span></div>`
    }
    if (rows[0]?.[0] === 'E') s += `<div class="legend-row">${L('E 能效核 · P 性能核', 'E efficiency · P performance')}</div>`
    return s
  }
  if (k === 'disk') {
    let s = v.disks
      .map((d) => {
        const u = diskPct(d)
        const sev = sevOf(S.prefs, 'disk', effectiveDiskPct(d))
        const purgeNote =
          d.purgeableBytes && d.purgeableBytes >= 1024 ** 3
            ? ` · +${capStr(d.purgeableBytes, true)} ${L('可清除', 'purgeable')}`
            : ''
        const tempNote = d.tempC != null ? ` · ${T(d.tempC)}` : ''
        return `<div class="dm-diag-disk"><div class="dm-cap-top"><b class="num">${esc(d.mount)}</b><span class="dim ellip" style="flex:1">${esc(d.fs)} · ${esc(d.dev)}</span><span class="num sev-${sev}">${Math.round(u)}%</span></div>${capBar(u, sev)}<div class="dim num" style="font-size:10.5px;margin-top:3px">${diskUsageStr(d.usedBytes, d.sizeBytes)} · ${L('剩', 'free')} ${capStr(d.availBytes, true)}${esc(purgeNote)}${esc(tempNote)}</div></div>`
      })
      .join('')
    if (v.io) s += `<div class="kv" style="margin-top:6px"><div>${L('读', 'Read')}</div><div class="r num">${netStr(v.io.readBps)}</div><div></div><div>${L('写', 'Write')}</div><div class="r num">${netStr(v.io.writeBps)}</div><div></div></div>`
    if (v.virtualFiltered) s += `<div class="legend-row">${L(`已过滤 ${v.virtualFiltered} 个虚拟或系统挂载`, `${v.virtualFiltered} virtual or system mounts filtered`)}</div>`
    return s
  }
  if (k === 'sensors') {
    let s = ''
    const sensors = diag?.sensors ?? v.temps.map((t) => ({ label: t.label, src: t.src, c: t.c, peak: t.c }))
    if (sensors.length) {
      s += `<div class="kv"><div class="h">${L('传感器', 'Sensor')}</div><div class="h r">${L('当前', 'Now')}</div><div class="h r">${L('峰值', 'Peak')}</div>`
      s += sensors
        .map((t) => `<div title="${esc(t.label)}">${esc(tempSrcWord(L, t.src))} · ${esc(t.label)}</div><div class="r num sev-${tempSevOf(t.src, t.c, S.prefs)}">${T(t.c)}</div><div class="r num dim">${T(Math.max(t.peak, t.c))}</div>`)
        .join('')
      s += '</div>'
    } else s += `<div class="legend-row" style="margin-top:0">${L('暂无可读的温度传感器。', 'No readable temperature sensors.')}</div>`
    if (v.gpu?.tempDormant && !sensors.some((t) => t.src === 'gpu')) {
      s += `<div class="legend-row">${L('GPU 已断电休眠（空闲时硬件关闭温度传感器）', 'GPU power-gated while idle (hardware thermal sensor off)')}</div>`
    }
    const nics = diag?.nics ?? (v.net ? [v.net] : [])
    s += `<div class="kv" style="margin-top:8px"><div class="h">${L('网卡', 'NIC')}</div><div class="h r">↓</div><div class="h r">↑</div>`
    s += nics.length ? nics.map((n) => `<div>${esc(n.iface)}</div><div class="r num">${netStr(n.rxBps)}</div><div class="r num">${netStr(n.txBps)}</div>`).join('') : `<div class="dim">—</div><div></div><div></div>`
    return s + '</div>'
  }
  if (k === 'procs') {
    if (!diag) return waiting()
    if (diag.error) return `<div class="empty-line sev-crit">${esc(diag.error)}</div>`
    const q = S.ui.procQuery.trim().toLowerCase()
    let ps = (diag.procs ?? []).filter((p) => !q || p.name.toLowerCase().includes(q) || p.cmd.toLowerCase().includes(q))
    ps = ps.slice().sort((a, b) => (S.ui.procSort === 'cpu' ? b.cpu - a.cpu : (Number.isFinite(b.rssMiB) ? b.rssMiB : -1) - (Number.isFinite(a.rssMiB) ? a.rssMiB : -1)))
    const total = ps.length
    ps = ps.slice(0, S.ui.procMore ? 15 : 8)
    let s = `<div class="ptab"><div class="h">${L('进程', 'Process')}</div><div class="h r">CPU</div><div class="h r">RSS</div>`
    s += ps.map((p) => `<div class="pcell" title="${esc(p.cmd)}">${procIcon(p.name)}<span>${esc(p.name)}</span></div><div class="r num">${f1(p.cpu)}%</div><div class="r num">${memStr(p.rssMiB)}</div>`).join('')
    s += '</div>'
    if (!ps.length) s += `<div class="empty-line">${L('没有匹配的进程', 'No matching process')}</div>`
    if (total > 8)
      s += `<div class="more"><button class="linkbtn" type="button" data-act="proc-more" style="font-size:10.5px">${S.ui.procMore ? L('收起到 Top 8', 'Show Top 8') : L(`展开到 Top ${Math.min(15, total)}`, `Show Top ${Math.min(15, total)}`)}</button></div>`
    return s
  }
  return ''
}

const DIAG_ICON: Record<string, string> = {
  procs: 'procs',
  disk: 'layers',
  cores: 'activity',
  sensors: 'therm'
}

export function dockSec(h: HostView): string {
  const list = diagList(h)
  if (!list.length) return ''
  const open = activeDiag(h)
  let s = `<section class="dm-dock" aria-label="${L('诊断', 'Diagnostics')}"><div class="chips">`
  s += list
    .map(
      (d) =>
        `<button class="chip" type="button" data-act="diag" data-k="${d.k}" aria-expanded="${open === d.k}">${open === d.k ? '<span class="zz" aria-hidden="true"></span>' : ic(DIAG_ICON[d.k] ?? 'procs', 12)}<span>${d.label}</span></button>`
    )
    .join('')
  s += '</div>'
  if (open) {
    s += `<div class="dbody"><div class="dh"><span class="live" id="dm-dlive">${diagLive()}</span><button class="dm-ib" type="button" data-act="diag" data-k="${open}" aria-label="${L('收起', 'Close')}" style="width:22px;height:22px">${ic('x', 12)}</button></div><div class="dc">`
    if (open === 'procs')
      s += `<div class="ptool"><label class="search">${ic('search', 12)}<input id="dm-pq" type="search" value="${esc(S.ui.procQuery)}" placeholder="${L('筛选进程或命令行', 'Filter name or command')}" aria-label="${L('筛选进程', 'Filter processes')}"></label><div class="seg" role="group" aria-label="${L('排序', 'Sort')}"><button type="button" data-act="proc-sort" data-v="cpu" aria-pressed="${S.ui.procSort === 'cpu'}">CPU</button><button type="button" data-act="proc-sort" data-v="rss" aria-pressed="${S.ui.procSort === 'rss'}">${L('内存', 'RSS')}</button></div></div>`
    s += `<div id="dm-dyn">${diagInner(h)}</div></div></div>`
  }
  return s + '</section>'
}

export function stateBlock(h: HostView): string {
  const now = Date.now()
  const code = h.error ? `<code>${esc(h.error)}</code>` : ''
  if (h.status === 'offline') {
    const seen = h.lastSeen ? ` · ${L('上次在线', 'last seen')} ${agoStr(L, now - h.lastSeen)}` : ''
    const retry = h.retryInSec != null ? L(`，${h.retryInSec}s 后自动重试`, `; next retry in ${h.retryInSec}s`) : ''
    return `<div class="dm-state crit" role="alert"><h3>${statusDot(h)}${L('离线', 'Offline')}${esc(seen)}</h3><p>${L(`连续采集失败，按 10s → 30s → 60s → 180s → 300s 退避重试${retry}。`, `Sampling failed repeatedly; retrying with 10s → 30s → 60s → 180s → 300s backoff${retry}.`)}</p>${code}<div class="acts"><button class="mini-btn pri" type="button" data-act="retry" data-id="${esc(h.id)}">${L('重试连接', 'Retry now')}</button><button class="mini-btn" type="button" data-act="drawer">${L('检查配置', 'Check config')}</button></div></div>`
  }
  if (h.status === 'auth') {
    const toBasic = h.kind === 'paired' ? `<button class="mini-btn" type="button" data-act="to-basic" data-id="${esc(h.id)}">${L('暂用基础模式', 'Use basic mode')}</button>` : ''
    return `<div class="dm-state crit" role="alert"><h3>${statusDot(h)}${L('SSH 鉴权失败', 'SSH authentication failed')}</h3><p>${L('密钥被拒绝，已停止自动重试。修复 ~/.ssh/config 或密钥后重新测试。', 'Key rejected; automatic retries stopped. Fix ~/.ssh/config or the key, then test again.')}</p>${code}<div class="acts"><button class="mini-btn pri" type="button" data-act="drawer">${L('检查 SSH 配置', 'Check SSH config')}</button><button class="mini-btn" type="button" data-act="retry" data-id="${esc(h.id)}">${L('重新测试', 'Test again')}</button>${toBasic}</div></div>`
  }
  if (h.status === 'probing')
    return `<div class="dm-state"><h3>${statusDot(h)}${L('正在识别设备', 'Identifying device')}</h3><p>${L('正在检测系统环境与可用传感器，完成后自动展示指标。', 'Checking system environment and available sensors; metrics appear automatically.')}</p></div>`
  return ''
}

export function detailDynCount(h: HostView): number {
  const v = h.metrics
  if (!v) return 0
  if (h.status === 'basic') return (v.mem ? 1 : 0) + (v.load ? 1 : 0)
  return 1 + (v.mem ? 1 : 0) + (v.gpu ? 1 : 0) + (S.prefs.metrics.network && v.net ? 1 : 0)
}

export function detailView(): string {
  const h = detailHost()
  if (!h) return overviewView()
  const live = (h.status === 'full' || h.status === 'basic') && !!h.metrics
  let s = `<section class="dm-detail-hd" id="dm-idw" aria-label="${L('设备', 'Device')}">${detailHeadInner(h)}</section>`
  s += stateBlock(h)
  if (live) {
    s += `<section class="dm-detail-dyn" id="dm-ddyn" data-cols="${detailDynCount(h)}" aria-label="${L('实时指标', 'Live metrics')}">${detailDynInner(h)}</section>`
    const staticHtml = detailStaticInner(h)
    s += `<section class="dm-detail-static" id="dm-dstatic" ${staticHtml ? '' : 'hidden'} aria-label="${L('磁盘与电池', 'Disk and battery')}">${staticHtml}</section>`
  }
  if (h.status !== 'probing') s += `<div id="dm-agents">${agentsInner(h)}</div>`
  if (live) s += `<div id="dm-dock">${dockSec(h)}</div>`
  return s
}

// ---------------------------------------------------------------------------------------------
// Single-page Settings drawer (3 sections: General, Display [Status bar + Sidebar panel], Devices)

const getPref = (path: string) => getPath(S.prefs, path)
const noTags = (s: string) => s.replace(/<[^>]+>/g, '')
const fdSw = (path: string, label: string, desc = '', dis = false) =>
  `<div class="fd ${dis ? 'off' : ''}"><div class="fl"><b>${label}</b>${desc ? `<small>${desc}</small>` : ''}</div><label class="sw"><input type="checkbox" role="switch" data-pref="${path}" ${getPref(path) ? 'checked' : ''} ${dis ? 'disabled' : ''} aria-label="${esc(noTags(label))}"><i></i></label></div>`
const fdSeg = (path: string, label: string, desc: string, opts: [string | number, string, boolean?][], dis = false) =>
  `<div class="fd stack ${dis ? 'off' : ''}"><div class="fl"><b>${label}</b>${desc ? `<small>${desc}</small>` : ''}</div><div class="segw" role="group" aria-label="${esc(noTags(label))}">${opts.map(([v, t, d]) => `<button type="button" data-pref-set="${path}" data-v="${v}" aria-pressed="${String(getPref(path)) === String(v)}" ${dis || d ? 'disabled' : ''}>${t}</button>`).join('')}</div></div>`
const fdSel = (path: string, label: string, desc: string, opts: [string | number, string][], dis = false) =>
  `<div class="fd ${dis ? 'off' : ''}"><div class="fl"><b>${label}</b>${desc ? `<small>${desc}</small>` : ''}</div><select class="sel" data-pref="${path}" ${dis ? 'disabled' : ''} aria-label="${esc(noTags(label))}">${opts.map(([v, t]) => `<option value="${esc(v)}" ${String(getPref(path)) === String(v) ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></div>`

export function sbPreview(): string {
  if (!S.statusBarSupported) return ''
  const target = hostById(S.trackedId) ?? detailHost() ?? visible()[0] ?? null
  const items = statusItems({ prefs: S.prefs, locale: S.locale, hosts: visible(), focusId: S.focusId, cadence: S.cadence, power: S.power, now: Date.now() }, target)
  if (!items.length) return `<div class="pv dim">${L('状态栏已关闭', 'Status bar off')}</div>`
  const it = items[0]
  return `<div class="pv">${esc(it.text)}</div><div class="pc"><span>${esc(it.tooltip.split(' | ')[0])}</span><span class="num">${it.text.length}/64</span></div>`
}

export function hostsSorted(): HostView[] {
  return sortedByUserOrder(S.prefs, S.hosts)
}

const transportLabel = (h: HostView) => {
  const t = h.caps.transport
  if (h.metrics?.mem?.quota === 'cgroup') return L('容器配额', 'container limit')
  return t === 'native-local'
    ? ''
    : t === 'orca-basic'
      ? L('基础模式', 'Basic')
      : t === 'ssh-persistent'
        ? L('SSH 常驻', 'SSH persistent')
        : t === 'ssh-direct'
          ? L('SSH 直连', 'SSH direct')
          : t === 'wsl-exec'
            ? 'WSL'
            : L('SSH 复用', 'SSH shared')
}

function unboundSshCandidates(): string[] {
  const used = new Set<string>()
  for (const h of S.hosts) {
    if (h.sshHost) used.add(h.sshHost)
    if (h.id.startsWith('ssh:')) used.add(h.id.slice(4))
  }
  for (const ov of Object.values(S.prefs.hosts.overrides)) {
    if (ov.sshHost) used.add(ov.sshHost)
  }
  for (const c of S.prefs.hosts.customSshHosts) {
    used.add(c.sshHost)
    used.add(c.alias)
  }
  return S.sshCandidates.filter((a) => !used.has(a))
}

export function hostListInner(): string {
  const list = hostsSorted()
  const shown = list.filter((h) => matches(h, S.ui.hostQuery))
  if (!shown.length) return `<div class="empty-line">${L('没有匹配的设备', 'No matching device')}</div>`
  const cands = S.sshCandidates
  return shown
    .map((h) => {
      const hid = isHidden(S.prefs, h.id)
      const ov = hostOverrideOf(S.prefs, h) ?? {}
      const res = S.ui.testResult[h.id]
      const tl = transportLabel(h)
      const sshVal = ov.sshHost ?? (h.custom ? (h.sshHost ?? '') : '')
      const showSsh = h.kind !== 'local' && h.kind !== 'wsl'
      const candSelect =
        h.kind === 'paired' && cands.length
          ? `<select class="sel hsel" data-host-ssh-pick="${esc(h.id)}" aria-label="${L('选择 ~/.ssh/config 别名', 'Choose ~/.ssh/config alias')}"><option value="">${L('选择 SSH 别名…', 'Select SSH alias…')}</option>${cands.map((c) => `<option value="${esc(c)}" ${c === sshVal ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>`
          : ''
      const testLabel = res?.busy
        ? L('测试中…', 'Testing…')
        : h.kind === 'paired' && !sshVal
          ? L('绑定并测试', 'Bind & test')
          : L('测试', 'Test')
      return `<div class="hrow ${hid ? 'hidden' : ''}">${statusDot(h)}<div class="hn"><b>${esc(alias(h))}</b><small class="num">${kindLabel(L, h.kind)}${tl ? ' · ' + tl : ''}</small></div>
        <div class="ha"><button class="dm-ib" type="button" data-act="host-hide" data-id="${esc(h.id)}" aria-pressed="${hid}" aria-label="${hid ? L('取消隐藏', 'Show') : L('隐藏并停采', 'Hide & stop sampling')}">${ic(hid ? 'eyeoff' : 'eye', 13)}</button>${h.custom ? `<button class="dm-ib" type="button" data-act="host-del" data-id="${esc(h.id)}" title="${L('删除设备', 'Delete device')}" aria-label="${L('删除设备', 'Delete device')}">${ic('trash', 13)}</button>` : ''}</div>
        <div class="hx" ${!showSsh ? 'style="grid-template-columns:minmax(0,1fr)"' : ''}><input class="field-in" data-host-alias="${esc(h.id)}" value="${esc(ov.alias ?? '')}" maxlength="24" placeholder="${L('别名', 'Alias')}" aria-label="${L('别名', 'Alias')}">${showSsh ? `<input class="field-in" data-host-ssh="${esc(h.id)}" value="${esc(sshVal)}" placeholder="${L('SSH 别名或 user@host', 'SSH alias or user@host')}" aria-label="SSH"><button class="mini-btn" type="button" data-act="host-test" data-id="${esc(h.id)}" ${res?.busy ? 'disabled' : ''}>${testLabel}</button>` : ''}</div>
        ${candSelect ? `<div class="hpick">${candSelect}</div>` : ''}
        ${res && !res.busy ? `<div class="res ${res.ok ? '' : 'sev-crit'}" style="${res.ok ? 'color:var(--dm-ok)' : ''}">${esc(res.t)}</div>` : ''}
      </div>`
    })
    .join('')
}

export function sshCandidatesSection(): string {
  const cands = unboundSshCandidates()
  if (!cands.length) return ''
  return `<div class="dw-sub">${L('发现 ~/.ssh/config 主机（点击添加监控）', 'Found in ~/.ssh/config (click to add)')}</div><div class="cand-chips">${cands
    .slice(0, 16)
    .map((c) => `<button class="chip" type="button" data-act="ssh-add-cand" data-v="${esc(c)}">${ic('plus', 11)}${esc(c)}</button>`)
    .join('')}</div>`
}

export function configMsgInner(): string {
  const m = S.ui.configMsg
  if (!m) return ''
  return `<div class="dm-cfg-msg ${m.ok ? '' : 'err'}">${esc(m.t)}</div>`
}

export function drawerBody(): string {
  const sb = S.prefs.statusBar
  const noBar = !S.statusBarSupported
  const barOff = noBar || !sb.enabled
  const rtBlocked = S.power.source !== 'ac'
  const visHosts: [string, string][] = visible().map((h) => [h.id, alias(h)])
  const allHosts = hostsSorted()
  const fieldChecks: [keyof typeof sb.fields, string][] = [
    ['cpu', 'CPU'],
    ['memory', L('内存', 'Mem')],
    ['gpu', 'GPU'],
    ['temp', L('CPU 温度', 'CPU Temp')],
    ['gpuTemp', L('GPU 温度', 'GPU Temp')],
    ['disk', L('磁盘', 'Disk')]
  ]

  // 1. General (常规)
  const secGeneral = `<section class="dw-sec" data-sec="general">
    <div class="dw-sec-h">${L('常规', 'General')}</div>
    <div class="dw-group">
      ${fdSeg(
        'power.profile',
        L('刷新频率', 'Refresh cadence'),
        rtBlocked
          ? L('电池供电时自动降频，接通电源后可开启实时 5s。', 'Throttled on battery; plug in AC to enable Live 5s.')
          : L('电池供电和收起面板时自动降频；实时 5s 满 5 分钟自动回落。', 'Throttles automatically on battery or when closed; Live 5s reverts after 5 min.'),
        [
          ['smart', profWord(L, 'smart')],
          ['eco', profWord(L, 'eco')],
          ['realtime', profWord(L, 'realtime'), rtBlocked]
        ]
      )}
      ${fdSeg('display.chartWindow', L('趋势时间窗', 'Trend window'), '', [
        ['15m', '15m'],
        ['1h', '1h'],
        ['6h', '6h']
      ])}
      ${fdSeg('display.tempUnit', L('温度单位', 'Temperature unit'), '', [
        ['C', '°C'],
        ['F', '°F']
      ])}
      ${fdSw(
        'alerts.enabled',
        L('异常告警', 'Threshold alerts'),
        L('开启后高温或高占用时显示高亮，并在状态栏自动提示', 'Highlight high load or temps and auto-alert in the status bar')
      )}
      <div class="fd">
        <div class="fl"><b>${L('配置备份', 'Backup')}</b><small>${L('导出或导入 JSON 配置（跨机自动按主机名/SSH 匹配）', 'Export or import JSON (rebinds hosts across machines)')}</small></div>
        <div class="dm-cfg-acts">
          <button class="mini-btn" type="button" data-act="cfg-export">${L('导出', 'Export')}</button>
          <button class="mini-btn" type="button" data-act="cfg-import">${L('导入', 'Import')}</button>
        </div>
        <input type="file" id="dm-import-file" accept=".json,application/json" hidden>
        <div id="dm-cfg-msg" style="grid-column:1/-1">${configMsgInner()}</div>
      </div>
    </div>
  </section>`

  // 2. Display (显示) — two independent sub-groups: Status bar & Sidebar panel
  const subStatusBar = `<div class="dw-sub-wrap" data-sub="statusbar">
    <div class="dw-sub-h">${L('底部状态栏', 'Status bar')}</div>
    ${noBar ? `<div class="web-note">${L('当前客户端不支持底部状态栏，以下设置只在桌面端生效。', 'This client has no status bar; these settings apply on desktop.')}</div>` : ''}
    <div class="dw-group">
      ${fdSw('statusBar.enabled', L('显示在状态栏', 'Show in status bar'), '', noBar)}
      ${fdSeg(
        'statusBar.trackMode',
        L('跟踪设备', 'Tracked device'),
        '',
        [
          ['follow-agent', L('跟随当前', 'Follow active')],
          ['pin-device', L('锁定设备', 'Lock device')]
        ],
        barOff
      )}
      ${sb.trackMode === 'pin-device' ? fdSel('statusBar.pinnedHostId', L('锁定目标', 'Locked device'), '', visHosts, barOff) : ''}
      <div class="fd stack ${barOff ? 'off' : ''}">
        <div class="fl">
          <b>${L('显示字段', 'Fields')}</b>
          ${S.prefs.alerts.enabled ? `<small>${L('关闭温度或磁盘时，仅在高温或磁盘 ≥90% 时自动告警', 'When Temp or Disk is off, auto-alerts on high temp or disk ≥90%')}</small>` : ''}
        </div>
        <div class="fchecks">${fieldChecks
          .map(
            ([k, lbl]) =>
              `<label class="fchk"><input type="checkbox" data-pref="statusBar.fields.${k}" ${sb.fields[k] ? 'checked' : ''} ${barOff ? 'disabled' : ''}><span>${lbl}</span></label>`
          )
          .join('')}</div>
      </div>
      ${noBar ? '' : `<div class="fd stack preview-row"><div class="preview" id="dm-sbprev">${sbPreview()}</div></div>`}
    </div>
  </div>`

  const subPanel = `<div class="dw-sub-wrap" data-sub="panel">
    <div class="dw-sub-h">${L('右侧面板', 'Sidebar panel')}</div>
    <div class="dw-group">
      ${fdSeg('view.overviewDensity', L('一览布局', 'Overview layout'), '', [
        ['cards', L('曲线视图', 'Sparklines')],
        ['compact', L('紧凑列表', 'Compact list')]
      ])}
      ${fdSw('metrics.disk', L('磁盘容量', 'Disk capacity'), L('在一览与详情中展示磁盘余量与盘温', 'Show disk capacity and drive temp in Overview & Detail'))}
      ${fdSw('metrics.network', L('网络速率', 'Network rate'), L('在详情页展示实时下载与上传速率', 'Show live download and upload rates on Detail'))}
      ${fdSw('metrics.battery', L('电池状态', 'Battery status'), L('关闭时在放电或电量 ≤20% 时自动显示', 'When off, auto-shows while discharging or ≤20%'))}
    </div>
  </div>`

  const secDisplay = `<section class="dw-sec" data-sec="display">
    <div class="dw-sec-h">${L('显示', 'Display')}</div>
    ${subStatusBar}
    ${subPanel}
  </section>`

  // 3. Devices (设备)
  const hostSearch =
    allHosts.length > OVERVIEW_SEARCH_ABOVE
      ? `<label class="search dw-search">${ic('search', 12)}<input id="dm-hq" type="search" value="${esc(S.ui.hostQuery)}" placeholder="${L('筛选设备', 'Filter devices')}" aria-label="${L('筛选设备', 'Filter devices')}" autocomplete="off"></label>`
      : ''
  const secDevices = `<section class="dw-sec" data-sec="devices">
    <div class="dw-sec-h">${L('设备', 'Devices')}</div>
    ${hostSearch}
    <div class="dw-group"><div id="dm-hl">${hostListInner()}</div></div>
    <div id="dm-ssh-cands">${sshCandidatesSection()}</div>
    <div class="dw-sub">${L('手动添加 SSH 主机', 'Add SSH host manually')}</div>
    <div class="addh"><input class="field-in" id="dm-add-a" placeholder="${L('别名', 'Alias')}" maxlength="24" aria-label="${L('别名', 'Alias')}"><input class="field-in" id="dm-add-s" placeholder="user@host" aria-label="SSH"><button class="mini-btn pri" type="button" data-act="host-add" aria-label="${L('添加', 'Add')}">${ic('plus', 12)}</button></div>
  </section>`

  return secGeneral + secDisplay + secDevices
}

export function drawerInner(): string {
  return `<div class="dw-top"><button class="dm-ib" type="button" data-act="drawer-x" aria-label="${L('关闭设置', 'Close settings')}">${ic('back', 15)}</button><b>${L('设置', 'Settings')}</b></div>
    <div class="dw-body" id="dm-dwb">${drawerBody()}</div>`
}

export function loadingInner(): string {
  return `<div class="dm-state" style="margin-top:12px"><h3>${L('正在连接', 'Connecting')}</h3><p>${L('正在读取本机读数…', 'Reading this machine…')}</p></div>`
}
