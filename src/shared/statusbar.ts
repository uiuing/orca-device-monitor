// The status bar: single right-aligned item (`devmon-summary`) showing the tracked device's
// key metrics, icon, tone and single-line tooltip.
//
// Orca limits: text ≤ 64 and tooltip ≤ 256 UTF-16 code units, a fixed icon set and five tones.
// CPU temperature sits right beside CPU when a real sensor exists (never printing text thermal
// labels). When space runs out, the device name shortens first, then healthy optional fields are
// dropped; per-component warning or critical alerts (usage or temperature) are always preserved.

import { hardCut, jsLen, middleEllipsis, middleEllipsisUtf16, pct, tempStr } from './format.ts'
import {
  activeAgents,
  aliasOf,
  componentTemps,
  diskPct,
  effectiveDiskPct,
  hostWorst,
  isDown,
  memPct,
  pressure,
  sevOf,
  tempSevOf,
  tempSummary,
  thermalSev,
  tightestDisk,
  worstOf
} from './health.ts'
import { agoStr, kindLabel, powerWord, profWord, secStr, tempSrcWord, tr, type Tr } from './i18n.ts'
import type { Prefs } from './prefs.ts'
import type { Cadence, HostView, Locale, PowerState, Sev } from './types.ts'

export const TEXT_MAX = 64
export const TIP_MAX = 256
/** Device name limits in characters, tried in order until the whole text fits. */
export const NAME_STEPS = [16, 12, 8] as const
export const HOTTEST_COOLDOWN_MS = 10_000

export const STATUS_ITEM_IDS = ['devmon-summary'] as const
export type StatusItemId = (typeof STATUS_ITEM_IDS)[number]

export type StatusIcon = 'activity' | 'gauge' | 'zap' | 'database' | 'cloud' | 'terminal' | 'bot' | 'warning' | 'error' | 'refresh'
export type StatusTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface StatusItem {
  id: StatusItemId
  text: string
  icon: StatusIcon
  tone: StatusTone
  tooltip: string
}

export interface StatusContext {
  prefs: Prefs
  locale: Locale
  /** Visible hosts in stable order. */
  hosts: HostView[]
  focusId: string
  cadence: Cadence
  power: PowerState
  now: number
  /** Brief accent after auto-hottest switched device. */
  accent?: boolean
}

/** Short device name for tight panel columns (`k8s-node-05` → `k8s-…-05`). */
export const shortName = (prefs: Prefs, h: HostView): string => middleEllipsis(aliasOf(prefs, h))

/** A GPU whose readings are live (not paused to keep a hybrid dGPU asleep). */
export const gpuLive = (h: HostView): boolean => !!h.metrics?.gpu && !h.metrics.gpu.paused && h.metrics.gpu.util != null

const sevRank = (s: Sev): number => (s === 'crit' ? 2 : s === 'warn' ? 1 : 0)

/**
 * The device the status bar follows. Supports follow-agent (focused device), pin-device
 * (locked device), and auto-hottest (with 10-point hysteresis and 10 s cooldown).
 */
export function pickTarget(
  prefs: Prefs,
  vis: HostView[],
  focusId: string,
  hottestId: string | null,
  o: { panelOpen: boolean; onBattery: boolean; now?: number; lastSwitchAt?: number }
): { host: HostView | null; hottestId: string | null } {
  if (!vis.length) return { host: null, hottestId }
  const sb = prefs.statusBar
  if (sb.trackMode === 'pin-device') {
    const h = vis.find((x) => x.id === sb.pinnedHostId)
    if (h) return { host: h, hottestId }
  }
  if (sb.trackMode === 'auto-hottest' && !(!o.panelOpen && o.onBattery)) {
    const cur = vis.find((x) => x.id === hottestId)
    let best: { h: HostView; p: number; rank: number } | null = null
    for (const h of vis) {
      const p = pressure(h)
      if (!p) continue
      const rank = sevRank(hostWorst(prefs, h))
      if (!best || rank > best.rank || (rank === best.rank && p.v > best.p)) {
        best = { h, p: p.v, rank }
      }
    }
    if (best) {
      if (!cur) return { host: best.h, hottestId: best.h.id }
      if (best.h.id === cur.id) return { host: cur, hottestId }
      const curP = pressure(cur)
      const curRank = sevRank(hostWorst(prefs, cur))
      if (best.rank > curRank) return { host: best.h, hottestId: best.h.id }
      const inCooldown = o.now != null && o.lastSwitchAt != null && o.now - o.lastSwitchAt < HOTTEST_COOLDOWN_MS
      if (!curP || (!inCooldown && best.p >= curP.v + 10)) return { host: best.h, hottestId: best.h.id }
      return { host: cur, hottestId }
    }
  }
  return { host: vis.find((x) => x.id === focusId) ?? vis[0], hottestId }
}

const toneOf = (sev: Sev): StatusTone => (sev === 'crit' ? 'danger' : sev === 'warn' ? 'warning' : 'neutral')

const downText = (L: Tr, h: HostView, now: number): string =>
  h.status === 'auth'
    ? L('SSH 鉴权失败', 'SSH auth failed')
    : h.lastSeen
      ? `${L('离线', 'Offline')} (${agoStr(L, now - h.lastSeen)})`
      : L('离线', 'Offline')

interface Part {
  k: 'name' | 'cpu' | 'mem' | 'disk' | 'gpu' | 'bat' | 'load'
  t: string
  sev: Sev
  /** Optional healthy suffix (e.g. calm CPU temp) that can be shed if budget gets tight. */
  softTail?: string
}

/** Text of the single right-aligned status bar item, within TEXT_MAX (UTF-16 code units). */
export function summary(c: StatusContext, h: HostView): { text: string; sev: Sev; icon: StatusIcon } {
  const L = tr(c.locale)
  const en = c.locale === 'en-US'
  const f = c.prefs.statusBar.fields
  const unit = c.prefs.display.tempUnit
  const rawName = aliasOf(c.prefs, h)
  const nm = middleEllipsis(rawName, NAME_STEPS[0])
  if (isDown(h)) return { text: hardCut(`${nm}: ${downText(L, h, c.now)}`, TEXT_MAX), sev: 'crit', icon: 'error' }
  if (h.status === 'probing' || !h.metrics) return { text: hardCut(`${nm}: ${L('探测中', 'probing')}`, TEXT_MAX), sev: 'ok', icon: 'cloud' }
  const m = h.metrics
  const parts: Part[] = []
  const nameSuffix = h.status === 'basic' ? L('(基础)', '(Basic)') : ''
  const baseName = f.hostName ? nm + nameSuffix : h.status === 'basic' ? L('基础', 'Basic') : ''
  const name: Part | null = baseName ? { k: 'name', t: baseName, sev: 'ok' } : null
  if (name) parts.push(name)
  const mem = memPct(h)
  const memSev = sevOf(c.prefs, 'memory', mem)
  if (h.status === 'basic') {
    if (f.memory || memSev !== 'ok') parts.push({ k: 'mem', t: `${en ? 'Mem' : '内存'} ${pct(mem)}`, sev: memSev })
    if (m.load) parts.push({ k: 'load', t: `${en ? 'Load' : '负载'} ${m.load[0].toFixed(2)}`, sev: 'ok' })
  } else {
    const ct = componentTemps(h)
    const cpuUsageSev = sevOf(c.prefs, 'cpu', m.cpu)
    const cpuTSev = tempSevOf('cpu', ct.cpu, c.prefs)
    const wantCpuT = ct.cpu != null && (f.temp || cpuTSev !== 'ok')
    if (f.cpu || cpuUsageSev !== 'ok') {
      const base = `CPU ${pct(m.cpu)}`
      const tail = wantCpuT ? ` (${tempStr(ct.cpu, unit)})` : ''
      parts.push({
        k: 'cpu',
        t: base + tail,
        sev: worstOf([cpuUsageSev, wantCpuT ? cpuTSev : 'ok']),
        ...(tail && cpuTSev === 'ok' ? { softTail: tail } : {})
      })
    } else if (wantCpuT) {
      parts.push({ k: 'cpu', t: `CPU ${tempStr(ct.cpu, unit)}`, sev: cpuTSev })
    }

    if (f.memory || memSev !== 'ok') {
      parts.push({ k: 'mem', t: `${en ? 'Mem' : '内存'} ${pct(mem)}`, sev: memSev })
    }

    const gpuTSev = tempSevOf('gpu', ct.gpu, c.prefs)
    const wantGpuUtil = gpuLive(h) && f.gpu
    const wantGpuT = ct.gpu != null && (f.gpuTemp || gpuTSev !== 'ok')
    if (wantGpuUtil) {
      const tail = wantGpuT ? ` (${tempStr(ct.gpu, unit)})` : ''
      parts.push({
        k: 'gpu',
        t: `GPU ${pct(m.gpu!.util)}${tail}`,
        sev: wantGpuT ? gpuTSev : 'ok',
        ...(tail && gpuTSev === 'ok' ? { softTail: tail } : {})
      })
    } else if (wantGpuT) {
      parts.push({ k: 'gpu', t: `GPU ${tempStr(ct.gpu, unit)}`, sev: gpuTSev })
    }

    const d = tightestDisk(h)
    const dp = d ? diskPct(d) : null
    const diskUsageSev = sevOf(c.prefs, 'disk', d ? effectiveDiskPct(d) : null)
    const diskTSev = tempSevOf('disk', ct.disk, c.prefs)
    if (d && (f.disk || diskUsageSev === 'crit' || diskTSev !== 'ok')) {
      const tail = diskTSev !== 'ok' && ct.disk != null ? ` (${tempStr(ct.disk, unit)})` : ''
      parts.push({
        k: 'disk',
        t: `${en ? 'Disk' : '磁盘'} ${Math.round(dp!)}%${tail}`,
        sev: worstOf([diskUsageSev, diskTSev])
      })
    } else if (diskTSev !== 'ok' && ct.disk != null) {
      parts.push({ k: 'disk', t: `${en ? 'Disk' : '磁盘'} ${tempStr(ct.disk, unit)}`, sev: diskTSev })
    }

    const batTSev = tempSevOf('battery', ct.battery, c.prefs)
    if (batTSev !== 'ok' && ct.battery != null) {
      parts.push({ k: 'bat', t: `${en ? 'Bat' : '电池'} ${tempStr(ct.battery, unit)}`, sev: batTSev })
    }
  }

  let sep = ' · '
  const join = () => {
    const metricsText = parts.filter((p) => p.k !== 'name').map((p) => p.t).join(sep)
    const hasName = name && parts.includes(name)
    if (hasName && metricsText) return `${name.t}: ${metricsText}`
    if (hasName) return name.t
    return metricsText
  }
  // 1. Shorten the device name step by step so every reading stays visible.
  if (name && f.hostName) {
    for (const max of NAME_STEPS.slice(1)) {
      if (jsLen(join()) <= TEXT_MAX) break
      name.t = middleEllipsis(rawName, max) + nameSuffix
    }
  }
  // 2. Drop healthy optional metrics next; warning and critical metrics always survive.
  for (const k of ['gpu', 'load', 'disk', 'mem', 'cpu'] as const) {
    if (jsLen(join()) <= TEXT_MAX) break
    const i = parts.findIndex((p) => p.k === k && p.sev === 'ok')
    if (i >= 0) parts.splice(i, 1)
  }
  // 3. If still over budget, shed any healthy inline temperature suffix on alerting metrics.
  if (jsLen(join()) > TEXT_MAX) {
    for (const p of parts) {
      if (p.softTail && p.t.endsWith(p.softTail)) {
        p.t = p.t.slice(0, -p.softTail.length)
        p.softTail = undefined
      }
      if (jsLen(join()) <= TEXT_MAX) break
    }
  }
  // 4. Compact English labels before shrinking the host name further.
  if (jsLen(join()) > TEXT_MAX && en) {
    for (const p of parts) {
      if (p.k === 'cpu') p.t = p.t.replace(/^CPU /, 'C ')
      else if (p.k === 'mem') p.t = p.t.replace(/^Mem /, 'M ')
      else if (p.k === 'disk') p.t = p.t.replace(/^Disk /, 'D ')
      else if (p.k === 'gpu') p.t = p.t.replace(/^GPU /, 'G ')
    }
  }
  // 5. Shrink below the last step or drop the host name only when simultaneous alerts fill the bar.
  if (jsLen(join()) > TEXT_MAX && name && parts.includes(name)) {
    for (let max = Math.min(jsLen(name.t) - 1, 8); max >= 4 && jsLen(join()) > TEXT_MAX; max--) {
      name.t = middleEllipsisUtf16(rawName, max)
    }
    if (jsLen(join()) > TEXT_MAX) {
      const ni = parts.indexOf(name)
      if (ni >= 0) parts.splice(ni, 1)
    }
  }
  // 6. Five simultaneous alerts can exceed the budget without a name: tighten spacing, keep every value.
  if (jsLen(join()) > TEXT_MAX) for (const p of parts) p.t = p.t.replace(' (', '(')
  if (jsLen(join()) > TEXT_MAX) sep = ' '
  const text = hardCut(join() || middleEllipsisUtf16(nm, TEXT_MAX), TEXT_MAX)
  const sev = worstOf(parts.map((p) => p.sev))
  return { text, sev, icon: sev === 'crit' ? 'error' : sev === 'warn' ? 'warning' : h.status === 'basic' ? 'cloud' : 'activity' }
}

/** Single-line ` | `-separated tooltip; lower priorities drop first, alerts (10) never. */
export function tooltip(c: StatusContext, h: HostView): string {
  const L = tr(c.locale)
  const p = c.prefs
  const lines: string[] = []
  const prio: number[] = []
  const add = (t: string, n: number) => {
    lines.push(t)
    prio.push(n)
  }
  const track = {
    'follow-agent': L('跟随当前设备', 'Follow active'),
    'pin-device': L('已锁定', 'Locked'),
    'auto-hottest': L('最高负载', 'Hottest')
  }[p.statusBar.trackMode]
  add(`${aliasOf(p, h)} (${kindLabel(L, h.kind)} · ${track})`, 10)
  const m = h.metrics
  const memLine = () => {
    const mm = m?.mem
    if (!mm) return
    const mp = memPct(h)
    const tail = mm.quota === 'cgroup' ? L(' · 容器配额', ' · cgroup') : mm.swapTotalBytes ? ` · Swap ${Math.round((mm.swapUsedBytes / mm.swapTotalBytes) * 100)}%` : ''
    add(`${L('内存', 'RAM')}: ${(mm.usedBytes / 1024 ** 3).toFixed(1)} / ${(mm.totalBytes / 1024 ** 3).toFixed(1)} GiB (${pct(mp)})${tail}`, sevOf(p, 'memory', mp) === 'ok' ? 7 : 10)
  }
  if (h.status === 'offline') {
    add(L(`状态: 离线${h.lastSeen ? ` · 上次在线 ${agoStr(L, c.now - h.lastSeen)}` : ''}`, `Status: offline${h.lastSeen ? ` · last seen ${agoStr(L, c.now - h.lastSeen)}` : ''}`), 10)
    if (h.error) add(h.error, 9)
  } else if (h.status === 'auth') {
    add(L('状态: SSH 鉴权失败，已停止重试', 'Status: SSH auth failed, retries stopped'), 10)
    if (h.error) add(h.error, 9)
  } else if (h.status === 'basic' && m) {
    memLine()
    if (m.load) add(`${L('负载', 'Load')}: ${m.load[0].toFixed(2)} · ${L('基础模式，绑定 SSH 解锁完整指标', 'Basic mode, bind SSH for full metrics')}`, 8)
  } else if (h.status === 'full' && m) {
    const cores = h.info?.cores ?? m.cores?.length ?? 0
    add(`CPU: ${pct(m.cpu)} (${cores}${L('核', 'C')}${m.load ? `, ${L('负载', 'Load')} ${m.load[0].toFixed(2)}` : ''})`, sevOf(p, 'cpu', m.cpu) === 'ok' ? 8 : 10)
    memLine()
    const ts = tempSummary(h)
    if (ts.length) {
      add(
        `${L('温度', 'Temp')}: ${ts.map((t) => `${tempSrcWord(L, t.src)} ${tempStr(t.c, p.display.tempUnit)}`).join(' · ')}`,
        thermalSev(p, h) === 'ok' ? 6 : 10
      )
    }
    const d = tightestDisk(h)
    if (d) {
      const dp = diskPct(d)
      const purgeNote =
        d.purgeableBytes && d.purgeableBytes >= 1024 ** 3
          ? L(` +${(d.purgeableBytes / 1024 ** 3).toFixed(0)}G 可清除`, ` +${(d.purgeableBytes / 1024 ** 3).toFixed(0)}G purgeable`)
          : ''
      add(`${L('磁盘', 'Disk')}: ${d.mount} ${Math.round(dp)}% (${L('剩余', 'free')} ${(d.availBytes / 1024 ** 3).toFixed(0)} GiB${purgeNote})`, sevOf(p, 'disk', effectiveDiskPct(d)) === 'ok' ? 4 : 10)
    }
    if (m.gpu) {
      const g = m.gpu
      const gpuExtra = g.vramTotalMiB
        ? ` · ${L('显存', 'VRAM')} ${((g.vramUsedMiB ?? 0) / 1024).toFixed(1)}/${(g.vramTotalMiB / 1024).toFixed(1)} GiB`
        : g.freqMhz != null && g.freqMhz > 0
          ? ` · ${Math.round(g.freqMhz)} MHz`
          : ''
      add(
        gpuLive(h)
          ? `GPU: ${pct(g.util)}${gpuExtra}`
          : `GPU: ${g.paused ? L('省电已暂停', 'paused to save power') : '—'}`,
        3
      )
    }
    if (m.battery) add(`${L('电池', 'Battery')}: ${Math.round(m.battery.pct)}% · ${powerWord(L, h.kind === 'local' ? c.power.source : m.battery.state === 'discharging' ? 'battery' : 'ac')}`, 3)
  }
  const ags = activeAgents(h)
  if (ags.length) {
    const w = ags.filter((a) => a.state === 'working').length
    const q = ags.length - w
    add(`Agent: ${w} ${L('运行中', 'working')}${q ? ` · ${q} ${L('待确认', 'waiting')}` : ''}`, 5)
  }
  const per = h.kind === 'local' ? c.cadence.local : h.period ?? c.cadence.tracked
  add(`${L('刷新', 'Cadence')}: ${profWord(L, p.power.profile)} · ${powerWord(L, c.cadence.eff)} ${secStr(L, per)}`, 4)
  add(L('点击切换右侧边栏', 'Click to toggle sidebar'), 2)
  const sep = ' | '
  while (jsLen(lines.join(sep)) > TIP_MAX) {
    let mi = -1
    prio.forEach((n, i) => {
      if (n < 10 && (mi < 0 || n < prio[mi])) mi = i
    })
    if (mi < 0) break
    lines.splice(mi, 1)
    prio.splice(mi, 1)
  }
  return hardCut(lines.join(sep), TIP_MAX)
}

/** The single right-aligned status bar item for `h` (empty when disabled or no host). */
export function statusItems(c: StatusContext, h: HostView | null): StatusItem[] {
  if (!c.prefs.statusBar.enabled || !h) return []
  const tip = tooltip(c, h)
  const s = summary(c, h)
  return [{ id: 'devmon-summary', icon: s.icon, text: s.text, tone: s.sev === 'ok' && c.accent ? 'accent' : toneOf(s.sev), tooltip: tip }]
}
