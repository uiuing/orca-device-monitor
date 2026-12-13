// Wording in both supported languages. The language always follows Orca (`window.orca.locale`
// in the panel, synced to the worker; `LANG` before that), so there is no language setting.
// Every string is written as a zh/en pair at its point of use, which keeps both languages
// complete by construction.

import type { AgentState, HostKind, HostStatus, Locale, PowerSource, Profile, TempSource } from './types.ts'

export type Tr = (zh: string, en: string) => string

/** `zh`, `zh-CN`, `zh_TW.UTF-8` → zh-CN; everything else → en-US. */
export function normLocale(s: unknown): Locale {
  return typeof s === 'string' && /^zh/i.test(s.trim()) ? 'zh-CN' : 'en-US'
}

export const tr = (locale: Locale): Tr => (zh, en) => (locale === 'en-US' ? en : zh)

export const profWord = (L: Tr, p: Profile): string => ({ smart: L('标准 15s', 'Standard 15s'), eco: L('省电 60s', 'Eco 60s'), realtime: L('实时 5s', 'Live 5s') })[p]

export const powerWord = (L: Tr, s: PowerSource): string => ({ ac: L('插电', 'AC'), battery: L('电池', 'Battery'), low: L('低电量', 'Low') })[s]

export const secStr = (L: Tr, s: number | null): string => (s == null ? L('暂停', 'paused') : `${s}s`)

export const kindLabel = (L: Tr, k: HostKind): string =>
  k === 'local' ? L('本机', 'Local') : k === 'wsl' ? 'WSL2' : k === 'paired' ? L('配对服务器', 'Paired') : 'SSH'

export const statusWord = (L: Tr, st: HostStatus): string =>
  ({ full: L('在线', 'online'), basic: L('基础模式', 'basic'), offline: L('离线', 'offline'), auth: L('鉴权失败', 'auth failed'), probing: L('探测中', 'probing') })[st]

export const agentWord = (L: Tr, st: AgentState): string =>
  ({ working: L('运行中', 'working'), waiting: L('待确认', 'waiting'), blocked: L('待确认', 'blocked'), done: L('已完成', 'done') })[st]

export const tempSrcWord = (L: Tr, s: TempSource): string =>
  ({ cpu: 'CPU', gpu: 'GPU', disk: L('磁盘', 'Disk'), battery: L('电池', 'Battery'), other: L('其他', 'Other') })[s]

/** Elapsed time: `12 分` / `12m`, `1 时 8 分` / `1h 8m`. */
export function durStr(L: Tr, ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min < 60) return L(`${min} 分`, `${min}m`)
  const h = Math.floor(min / 60)
  return L(`${h} 时 ${min % 60} 分`, `${h}h ${min % 60}m`)
}

/** "3 minutes ago" in its shortest form. */
export function agoStr(L: Tr, ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return L(`${s} 秒前`, `${s}s ago`)
  const m = Math.round(s / 60)
  if (m < 60) return L(`${m} 分钟前`, `${m}m ago`)
  const h = Math.round(m / 60)
  return h < 48 ? L(`${h} 小时前`, `${h}h ago`) : L(`${Math.round(h / 24)} 天前`, `${Math.round(h / 24)}d ago`)
}

/** Uptime for the identity line: `3天` / `3d`, `5时` / `5h`. */
export function upShort(L: Tr, sec: number): string {
  const d = Math.floor(sec / 86400)
  const h = Math.floor(sec / 3600)
  return d ? L(`${d}天`, `${d}d`) : L(`${h}时`, `${h}h`)
}
