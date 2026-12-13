// Number and text formatting shared by the panel, the status bar and the tooltip.

export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))
export const f1 = (v: number): string => (Math.round(v * 10) / 10).toFixed(1)
export const pct = (v: number | null | undefined): string => (v == null || !Number.isFinite(v) ? '—' : `${Math.round(v)}%`)

export const GIB = 1024 ** 3
export const MIB = 1024 ** 2

export function toUnitTemp(c: number, unit: 'C' | 'F'): number {
  return Math.round(unit === 'F' ? (c * 9) / 5 + 32 : c)
}

export function tempStr(c: number | null | undefined, unit: 'C' | 'F', withUnit = true): string {
  if (c == null || !Number.isFinite(c)) return '—'
  const n = toUnitTemp(c, unit)
  return withUnit ? `${n}°${unit}` : String(n)
}

/** Capacity in GiB/TiB, `short` gives `460G` / `1.8T`. */
export function capStr(bytes: number, short = false): string {
  const g = bytes / GIB
  if (g >= 1024) return `${(g / 1024).toFixed(1)}${short ? 'T' : ' TiB'}`
  if (g >= 100) return `${Math.round(g)}${short ? 'G' : ' GiB'}`
  if (g >= 1) return `${f1(g)}${short ? 'G' : ' GiB'}`
  return `${Math.round(bytes / MIB)}${short ? 'M' : ' MiB'}`
}

/** Compact used / total capacity string, e.g. `827 / 926G`, `27 / 48G`, `1.2 / 1.8T`. */
export function diskUsageStr(usedBytes: number, sizeBytes: number): string {
  const totalG = sizeBytes / GIB
  if (totalG >= 1024) {
    const usedG = usedBytes / GIB
    if (usedG >= 1024) return `${(usedG / 1024).toFixed(1)} / ${(totalG / 1024).toFixed(1)}T`
    return `${capStr(usedBytes, true)} / ${(totalG / 1024).toFixed(1)}T`
  }
  if (totalG >= 100) {
    const usedG = usedBytes / GIB
    const usedPart = usedG >= 100 ? String(Math.round(usedG)) : usedG >= 1 ? f1(usedG) : capStr(usedBytes, true)
    return `${usedPart} / ${Math.round(totalG)}G`
  }
  if (totalG >= 1) {
    const usedG = usedBytes / GIB
    const usedPart = usedG >= 1 ? f1(usedG) : capStr(usedBytes, true)
    return `${usedPart} / ${f1(totalG)}G`
  }
  return `${Math.round(usedBytes / MIB)} / ${Math.round(sizeBytes / MIB)}M`
}

/** Compact memory used / total string, e.g. `27 / 48G` or `1.4 / 2.0G`. */
export function memUsageStr(usedBytes: number, totalBytes: number): string {
  const totalG = totalBytes / GIB
  const usedG = usedBytes / GIB
  if (totalG >= 16) return `${Math.round(usedG)} / ${Math.round(totalG)}G`
  if (totalG >= 1) return `${f1(usedG)} / ${f1(totalG)}G`
  return `${Math.round(usedBytes / MIB)} / ${Math.round(totalBytes / MIB)}M`
}

/** Ultra-compact memory used string for narrow overview tiles, e.g. `31G`, `3.2G`, `512M`. */
export function memUsedShortStr(usedBytes: number): string {
  const usedG = usedBytes / GIB
  if (usedG >= 10) return `${Math.round(usedG)}G`
  if (usedG >= 1) return `${f1(usedG)}G`
  return `${Math.round(usedBytes / MIB)}M`
}

/** Tight memory used/total ratio for wide overview tiles, e.g. `31/48G` or `1.4/2.0G`. */
export function memRatioTightStr(usedBytes: number, totalBytes: number): string {
  const totalG = totalBytes / GIB
  const usedG = usedBytes / GIB
  if (totalG >= 16) return `${Math.round(usedG)}/${Math.round(totalG)}G`
  if (totalG >= 1) return `${f1(usedG)}/${f1(totalG)}G`
  return `${Math.round(usedBytes / MIB)}/${Math.round(totalBytes / MIB)}M`
}

/** Gibibytes with one decimal, e.g. `18.4`. */
export const gib = (bytes: number): string => f1(bytes / GIB)

/** Rate in bytes per second, shown as bytes or bits per the user's unit. */
export function rateStr(bps: number, unit: 'bytes' | 'bits'): string {
  if (!Number.isFinite(bps) || bps < 0) bps = 0
  if (unit === 'bits') {
    const b = (bps * 8) / 1e6
    if (b < 1) return `${Math.round(b * 1000)} Kbps`
    return `${b < 100 ? f1(b) : Math.round(b)} Mbps`
  }
  const mb = bps / MIB
  if (mb < 1) return `${Math.round(bps / 1024)} KB/s`
  return `${mb < 100 ? f1(mb) : Math.round(mb)} MB/s`
}

/**
 * Short device name for tight spots: at most 8 characters; a longer name keeps its head and
 * its tail so numbered nodes stay distinct (`k8s-node-05` → `k8s-…-05`).
 */
export function middleEllipsis(name: string, max = 8): string {
  const chars = [...name]
  if (chars.length <= max) return name
  const tail = Math.min(3, max - 2)
  const head = max - tail - 1
  return chars.slice(0, head).join('') + '…' + chars.slice(-tail).join('')
}

/**
 * Middle-elides `text` so the result fits within `maxUnits` UTF-16 code units without
 * splitting surrogate pairs.
 */
export function middleEllipsisUtf16(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text
  if (maxUnits <= 1) return maxUnits === 1 ? '…' : ''
  const chars = [...text]
  const budget = maxUnits - 1
  const tailBudget = Math.min(Math.floor(budget / 2), Math.max(1, Math.min(3, budget - 1)))
  let tail = ''
  let tailIdx = chars.length
  while (tailIdx > 0) {
    const ch = chars[tailIdx - 1]
    if (tail.length + ch.length > tailBudget) break
    tail = ch + tail
    tailIdx--
  }
  const headBudget = budget - tail.length
  let head = ''
  for (let i = 0; i < tailIdx; i++) {
    const ch = chars[i]
    if (head.length + ch.length > headBudget) break
    head += ch
  }
  return head + '…' + tail
}

export const pad2 = (n: number): string => String(n).padStart(2, '0')

export function clockStr(t: number): string {
  const d = new Date(t)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function hhmmStr(t: number): string {
  const d = new Date(t)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** Truncates to `max` characters, ending with an ellipsis when cut. */
export function hardCut(s: string, max: number): string {
  if (s.length <= max) return s
  let cut = s.slice(0, max - 1)
  // Never leave half of a surrogate pair behind.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
  return cut + '…'
}

/** Length as the host counts it: UTF-16 code units, like `String.prototype.length`. */
export const jsLen = (s: string): number => s.length
