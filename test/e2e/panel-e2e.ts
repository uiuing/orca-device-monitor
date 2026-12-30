// End-to-end run of the built panel (dist/panel.html) in headless Chrome over the DevTools
// protocol. A mock `window.orca` serves snapshots made by the real engine (test/e2e/fleet.ts).
//
// Matrix: zh-CN / en-US × widths 320 / 360 / 420 / 780 / 1386 × themes × 1 / 5 / 32 devices.
// Verifies default All-Devices Overview, zero home clutter ("点击切入驾驶舱" / [紧凑 | 标准] /
// bright 2px top bar), strict dynamic/static separation, sparkline hover & restore with zero
// Y-axis numeric clutter, thin disk/battery bars + per-component °C temps, Detail view with
// ← 返回, single-page 6-group Settings drawer, zero "正常"/"Normal" strings, delayed locale,
// dynamic theme, and sandbox CSP srcdoc.
//
//   node test/e2e/panel-e2e.ts            run, print a report, delete the screenshots
//   KEEP_SHOTS=1 node test/e2e/panel-e2e.ts   keep them (the path is printed) for inspection

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backfillColumns, fleet, realSnapshot } from './fleet.ts'
import type { HistColumns, Snapshot } from '../../src/shared/types.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const panelPath = join(root, 'dist/panel.html')
const panelUrl = 'file://' + panelPath
const work = mkdtempSync(join(tmpdir(), 'devmon-e2e-'))
const shots = join(work, 'shots')
mkdirSync(shots)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const THEMES: Record<string, { light: boolean; vars: string }> = {
  light: {
    light: true,
    vars: '--orca-background:#ffffff;--orca-foreground:#0a0a0a;--orca-card:#ffffff;--orca-card-foreground:#0a0a0a;--orca-popover:#ffffff;--orca-popover-foreground:#0a0a0a;--orca-primary:#171717;--orca-primary-foreground:#fafafa;--orca-secondary:#f5f5f5;--orca-secondary-foreground:#171717;--orca-muted:#f5f5f5;--orca-muted-foreground:#696969;--orca-accent:#f5f5f5;--orca-accent-foreground:#171717;--orca-destructive:#e40014;--orca-destructive-foreground:#ffffff;--orca-border:#e5e5e5;--orca-input:#e5e5e5;--orca-ring:#a1a1a1'
  },
  dark: {
    light: false,
    vars: '--orca-background:#0a0a0a;--orca-foreground:#f0f0f0;--orca-card:#171717;--orca-card-foreground:#f0f0f0;--orca-popover:#171717;--orca-popover-foreground:#f0f0f0;--orca-primary:#e5e5e5;--orca-primary-foreground:#171717;--orca-secondary:#262626;--orca-secondary-foreground:#f0f0f0;--orca-muted:#262626;--orca-muted-foreground:#acacac;--orca-accent:#404040;--orca-accent-foreground:#f0f0f0;--orca-destructive:#ff6568;--orca-destructive-foreground:#ffffff;--orca-border:rgb(255 255 255 / 0.07);--orca-input:rgb(255 255 255 / 0.15);--orca-ring:#737373'
  },
  tokyo: {
    light: false,
    vars: '--orca-background:#1a1b26;--orca-foreground:#c0caf5;--orca-card:#1a1b26;--orca-card-foreground:#c0caf5;--orca-popover:#1f2335;--orca-popover-foreground:#c0caf5;--orca-primary:#7aa2f7;--orca-primary-foreground:#1a1b26;--orca-secondary:#24283b;--orca-secondary-foreground:#c0caf5;--orca-muted:#24283b;--orca-muted-foreground:#8b95c4;--orca-accent:#292e42;--orca-accent-foreground:#c0caf5;--orca-destructive:#f7768e;--orca-destructive-foreground:#1a1b26;--orca-border:rgb(122 162 247 / 0.2);--orca-input:rgb(122 162 247 / 0.28);--orca-ring:#7aa2f7'
  },
  solarized: {
    light: true,
    vars: '--orca-background:#fdf6e3;--orca-foreground:#3b3228;--orca-card:#fdf6e3;--orca-card-foreground:#3b3228;--orca-popover:#fffaf0;--orca-popover-foreground:#3b3228;--orca-primary:#3b3228;--orca-primary-foreground:#fdf6e3;--orca-secondary:#eee8d5;--orca-secondary-foreground:#3b3228;--orca-muted:#eee8d5;--orca-muted-foreground:#6b604e;--orca-accent:#e6dec8;--orca-accent-foreground:#3b3228;--orca-destructive:#cb2c24;--orca-destructive-foreground:#fffaf0;--orca-border:#e2d7bd;--orca-input:#d7cab0;--orca-ring:#a8957a'
  }
}
const FONTS = '--orca-radius:10px;--orca-font-sans:-apple-system,"Segoe UI","Noto Sans CJK SC","Noto Sans SC",sans-serif;--orca-font-mono:ui-monospace,"DejaVu Sans Mono",monospace'

interface Cfg {
  locale: string
  runtime: 'desktop' | 'web'
  theme: string
  snap: Snapshot
  fullHistory?: Record<string, HistColumns>
}

function mockScript(cfg: Cfg): string {
  const t = THEMES[cfg.theme]
  return `(() => {
  const cfg = ${JSON.stringify({ locale: cfg.locale, runtime: cfg.runtime })};
  const snap = ${JSON.stringify(cfg.snap)};
  const fullHistory = ${JSON.stringify(cfg.fullHistory ?? {})};
  const theme = () => {
    const de = document.documentElement;
    if (!de || de.dataset.mockTheme) return !!de;
    de.dataset.mockTheme = '1';
    de.classList.add(${JSON.stringify(t.light ? 'light' : 'dark')});
    de.setAttribute('style', ${JSON.stringify(t.vars + ';' + FONTS)});
    return true;
  };
  if (!theme()) { const mo = new MutationObserver(() => { if (theme()) mo.disconnect(); }); mo.observe(document, { childList: true, subtree: true }); }
  const calls = [], listeners = {}, hostListeners = {};
  let curLocale = cfg.locale;
  window.__calls = calls;
  window.__setLocale = (l) => { curLocale = l; };
  window.__emit = (ev, p) => (listeners[ev] || []).forEach((h) => h(p));
  window.__emitHost = (ev, p) => (hostListeners[ev] || []).forEach((h) => h(p));
  const orcaObj = {
    api: { major: 1, minor: 10 },
    plugin: {
      request(name, input) {
        calls.push({ name, input: input === undefined ? null : JSON.parse(JSON.stringify(input)) });
        if (name === 'devmon.hello') return Promise.resolve(JSON.parse(JSON.stringify(snap)));
        if (name === 'devmon.session') return new Promise(() => {});
        if (name === 'devmon.prefs.set' || name === 'devmon.prefs.replace') return Promise.resolve(null);
        if (name === 'devmon.hostHistory') {
          const hid = input && typeof input.hostId === 'string' ? input.hostId : '';
          const cols = fullHistory[hid] || snap.history[hid] || { t: [], cpu: [], mem: [], gpu: [], net: [] };
          return Promise.resolve({ hostId: hid, history: JSON.parse(JSON.stringify(cols)) });
        }
        if (name === 'devmon.hostTest') return Promise.resolve({ ok: true, text: '✓ Connected · Ubuntu 24.04' });
        return Promise.resolve({ ok: true });
      },
      on(ev, h) { (listeners[ev] = listeners[ev] || []).push(h); return { dispose() {} }; }
    },
    on(ev, h) { (hostListeners[ev] = hostListeners[ev] || []).push(h); return { dispose() {} }; },
    storage: { get: async () => null, set: async () => {}, delete: async () => {}, keys: async () => [], onDidChange: () => ({ dispose() {} }) },
    settings: { get: async () => undefined, set: async () => {}, onDidChange: () => ({ dispose() {} }) },
    ${cfg.runtime === 'desktop' ? `shell: { openExternal(url) { calls.push({ name: 'openExternal', input: url }); return Promise.resolve({ opened: true }); } },` : ''}
  };
  Object.defineProperty(orcaObj, 'locale', { get: () => curLocale, enumerable: true });
  window.orca = orcaObj;
})();`
}

// ---------------------------------------------------------------------------------------------
// Chrome over CDP

const port = 9400 + Math.floor(Math.random() * 400)
const chromeCandidates = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
].filter((p): p is string => Boolean(p))
const chromeBin = chromeCandidates.find((p) => existsSync(p)) ?? 'google-chrome'
const chrome = spawn(
  chromeBin,
  ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-pings', `--user-data-dir=${join(work, 'profile')}`, 'about:blank'],
  { stdio: 'ignore' }
)

async function pageWs(): Promise<string> {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`)
      const list = (await r.json()) as { type: string; webSocketDebuggerUrl: string }[]
      const p = list.find((t) => t.type === 'page')
      if (p) return p.webSocketDebuggerUrl
    } catch {
      // waiting for browser
    }
    await sleep(150)
  }
  throw new Error('chrome did not start')
}

const ws = new WebSocket(await pageWs())
await new Promise((r) => ws.addEventListener('open', r, { once: true }))
let seq = 0
const pending = new Map<number, (v: { result?: Record<string, unknown>; error?: unknown }) => void>()
const consoleErrors: string[] = []
const pageErrors: string[] = []
const external: string[] = []
ws.addEventListener('message', (m) => {
  const d = JSON.parse(String(m.data))
  if (d.id && pending.has(d.id)) {
    pending.get(d.id)!(d)
    pending.delete(d.id)
    return
  }
  const p = d.params
  if (d.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'assert')) consoleErrors.push(p.args.map((a: { value?: unknown; description?: string }) => a.value ?? a.description).join(' '))
  if (d.method === 'Log.entryAdded' && p.entry.level === 'error') consoleErrors.push(`${p.entry.text} ${p.entry.url ?? ''}`)
  if (d.method === 'Runtime.exceptionThrown') pageErrors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text)
  if (d.method === 'Network.requestWillBeSent') {
    const u = p.request.url as string
    if (!/^(file:|data:|about:)/.test(u)) external.push(u)
  }
})
function send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const id = ++seq
  return new Promise((res, rej) => {
    pending.set(id, (d) => (d.error ? rej(new Error(`${method}: ${JSON.stringify(d.error)}`)) : res(d.result ?? {})))
    ws.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate<T = unknown>(expression: string): Promise<T> {
  const r = (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })) as { result: { value: T }; exceptionDetails?: unknown }
  if (r.exceptionDetails) throw new Error('evaluate failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 600))
  return r.result.value
}
await send('Runtime.enable')
await send('Log.enable')
await send('Network.enable')
await send('Page.enable')

let initId: string | null = null
async function open(cfg: Cfg, width: number, height = 900, scale = 2): Promise<void> {
  if (initId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: initId })
  initId = ((await send('Page.addScriptToEvaluateOnNewDocument', { source: mockScript(cfg) })) as { identifier: string }).identifier
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false })
  await send('Page.navigate', { url: panelUrl })
  for (let i = 0; i < 60; i++) {
    await sleep(50)
    const ok = await evaluate<boolean>(`!!document.querySelector('#dm #dm-ov, #dm .dm-detail-hd')`).catch(() => false)
    if (ok) break
  }
  await sleep(120)
}

async function shot(name: string): Promise<void> {
  const r = (await send('Page.captureScreenshot', { format: 'png' })) as { data: string }
  writeFileSync(join(shots, `${name}.png`), Buffer.from(r.data, 'base64'))
}

async function mouse(type: 'mouseMoved', x: number, y: number): Promise<void> {
  await send('Input.dispatchMouseEvent', { type, x, y })
}
async function click(sel: string): Promise<void> {
  const box = await evaluate<{ x: number; y: number } | null>(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`)
  if (!box) throw new Error(`no element ${sel}`)
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y })
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  await sleep(90)
}
async function key(k: 'ArrowDown' | 'ArrowUp' | 'Enter' | 'Escape'): Promise<void> {
  const code = { ArrowDown: 40, ArrowUp: 38, Enter: 13, Escape: 27 }[k]
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code: k, windowsVirtualKeyCode: code })
  if (k === 'Enter') await send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r' })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, windowsVirtualKeyCode: code })
  await sleep(80)
}

// ---------------------------------------------------------------------------------------------
// Assertions

const failures: string[] = []
let checks = 0
function check(ok: unknown, what: string): void {
  checks++
  if (!ok) failures.push(what)
}

const PROBE = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  let keyframes = 0, infinite = 0, pcs = 0;
  for (const ss of Array.from(document.styleSheets)) {
    for (const r of Array.from(ss.cssRules)) {
      if (r.type === CSSRule.KEYFRAMES_RULE) keyframes++;
      if (/infinite/.test(r.cssText)) infinite++;
      if (/prefers-color-scheme/.test(r.cssText)) pcs++;
    }
  }
  const text = q('#dm') ? q('#dm').innerText : '';
  const foot = q('.dm-foot');
  const wrap = q('.dm-wrap');
  const wrapRect = wrap ? wrap.getBoundingClientRect() : null;
  const sparks = qa('.dm-spark');
  const yAxisClutter = sparks.filter((s) => /\\b(100|50)\\b|100°/.test(s.innerText)).length;
  const diskSparks = qa('.dm-cap-row[data-k="disk"] .dm-spark').length;
  const diskBars = qa('.dm-cap-row[data-k="disk"] .dm-bar').length;
  const tickSvgs = qa('.vt .sc svg, .cms .m > svg').length;
  const mergedTrace = qa('.dm-trace').length;
  const brand = q('.dm-brand b');
  const brandTitle = brand?.textContent || '';
  const brandFits = !!brand && brand.clientWidth > 0 && brand.scrollWidth <= brand.clientWidth && brand.clientHeight >= parseFloat(getComputedStyle(brand).fontSize);
  const parseRgb = (s) => {
    const m1 = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/.exec(s || '');
    if (m1) return [+m1[1], +m1[2], +m1[3]];
    const m2 = /color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)/.exec(s || '');
    if (m2) return [Math.round(+m2[1] * 255), Math.round(+m2[2] * 255), Math.round(+m2[3] * 255)];
    return null;
  };
  const lum = (rgb) => {
    const c = rgb.map((v) => { const n = v / 255; return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4); });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const cr = (a, b) => {
    if (!a || !b) return 0;
    const l1 = lum(a), l2 = lum(b);
    return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
  };
  const dmEl = q('.dm');
  const firstCard = q('.dm-card');
  const firstTile = q('.dm-tile');
  const firstDim = q('.dm-card-sub');
  const canvasBg = dmEl ? getComputedStyle(dmEl).backgroundColor : '';
  const cardBg = firstCard ? getComputedStyle(firstCard).backgroundColor : '';
  const tileBg = firstTile ? getComputedStyle(firstTile).backgroundColor : '';
  const fgCol = firstCard ? getComputedStyle(firstCard).color : '';
  const dimCol = firstDim ? getComputedStyle(firstDim).color : '';
  const gradIds = qa('svg linearGradient[id]').map((g) => g.id);
  const dupGradIds = gradIds.length - new Set(gradIds).size;
  const sparkWinOverlays = qa('.dm-spark-win').length;
  return {
    isOverview: !!q('#dm-ov'),
    brandTitle,
    brandFits,
    canvasBg,
    cardBg,
    tileBg,
    fgCardContrast: cr(parseRgb(fgCol), parseRgb(cardBg)),
    dimCardContrast: cr(parseRgb(dimCol), parseRgb(cardBg)),
    dupGradIds,
    sparkWinOverlays,
    cards: qa('.dm-card').length,
    ovSearch: !!q('#dm-ovq'),
    hasLegacyBanner: /点击切入驾驶舱|click to open/i.test(text) || !!q('.dm-cmp-tool'),
    hasThermalLadderWords: /正常|温热|偏高|过热|\\bNominal\\b|\\bNormal\\b/.test(text),
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
    footH: foot ? Math.round(foot.getBoundingClientRect().height) : 0,
    footText: foot ? foot.innerText : '',
    star: !!q('.dm-star'),
    repo: q('.dm-repo') ? q('.dm-repo').textContent : null,
    keyframes, infinite, pcs,
    animations: document.getAnimations().length,
    banned: ['计算', '热压', '存储'].filter((w) => text.includes(w)),
    lang: document.documentElement.lang,
    wrapW: wrapRect ? Math.round(wrapRect.width) : 0,
    wrapCenterDelta: wrapRect ? Math.abs((wrapRect.left + wrapRect.right) / 2 - window.innerWidth / 2) : 0,
    sparks: sparks.length,
    yAxisClutter,
    diskSparks,
    diskBars,
    tickSvgs,
    mergedTrace
  };
})()`

interface Probe {
  isOverview: boolean
  brandTitle: string
  brandFits: boolean
  canvasBg: string
  cardBg: string
  tileBg: string
  fgCardContrast: number
  dimCardContrast: number
  dupGradIds: number
  sparkWinOverlays: number
  cards: number
  ovSearch: boolean
  hasLegacyBanner: boolean
  hasThermalLadderWords: boolean
  overflowX: boolean
  footH: number
  footText: string
  star: boolean
  repo: string | null
  keyframes: number
  infinite: number
  pcs: number
  animations: number
  banned: string[]
  lang: string
  wrapW: number
  wrapCenterDelta: number
  sparks: number
  yAxisClutter: number
  diskSparks: number
  diskBars: number
  tickSvgs: number
  mergedTrace: number
}

// ---------------------------------------------------------------------------------------------
// Run

const t0 = Date.now()
const base = await realSnapshot()
const local = base.hosts.find((h) => h.id === 'local')!
const snaps: Record<number, Snapshot> = { 1: fleet(base, 1), 5: fleet(base, 5), 32: fleet(base, 32) }
const report: Record<string, unknown> = {
  realLocal: {
    status: local.status,
    os: local.info?.osLabel,
    cpu: local.metrics?.cpu != null ? Math.round(local.metrics.cpu) : null,
    cores: local.metrics?.cores?.length ?? 0,
    temps: local.metrics?.temps.length ?? 0,
    disks: local.metrics?.disks.map((d) => d.mount) ?? []
  }
}

// 1. Responsive matrix across ALL 5 widths: 320, 360, 420, 780, 1386
let combos = 0
for (const locale of ['zh-CN', 'en-US']) {
  for (const width of [320, 360, 420, 780, 1386]) {
    const themeList = width === 360 || width === 1386 ? Object.keys(THEMES) : ['dark', 'light']
    for (const theme of themeList) {
      for (const n of [1, 5, 32]) {
        await open({ locale, runtime: 'desktop', theme, snap: snaps[n] }, width)
        const p = await evaluate<Probe>(PROBE)
        const tag = `${locale}/${width}/${theme}/${n}`
        combos++
        check(p.isOverview, `${tag}: default home is All-Devices Overview`)
        check(p.brandTitle === 'Device Monitor', `${tag}: topbar brand title is Device Monitor (${p.brandTitle})`)
        check(p.brandFits, `${tag}: full brand title fits the top bar`)
        check(p.cardBg !== p.canvasBg && p.tileBg !== p.cardBg, `${tag}: surface elevation distinct (canvas=${p.canvasBg}, card=${p.cardBg}, tile=${p.tileBg})`)
        check(p.fgCardContrast >= 6.5 && p.dimCardContrast >= 3.0, `${tag}: theme contrast passes (fg=${p.fgCardContrast}, dim=${p.dimCardContrast})`)
        check(p.dupGradIds === 0 && p.sparkWinOverlays === 0, `${tag}: unique SVG gradient IDs and zero sparkline window overlays (dup=${p.dupGradIds}, ov=${p.sparkWinOverlays})`)
        check(p.cards === n, `${tag}: renders ${n} device cards (${p.cards})`)
        check(!p.hasLegacyBanner, `${tag}: no legacy "点击切入驾驶舱" or [紧凑 | 标准] home bar`)
        check(!p.hasThermalLadderWords, `${tag}: zero "正常"/"Normal" thermal ladder strings`)
        check(!p.overflowX, `${tag}: no horizontal overflow`)
        check(p.lang === locale, `${tag}: lang follows orca.locale (${p.lang})`)
        check(p.keyframes === 0 && p.infinite === 0 && p.pcs === 0 && p.animations === 0, `${tag}: zero keyframes / infinite / prefers-color-scheme / animations`)
        check(p.footH === 27, `${tag}: footer is 27px (${p.footH})`)
        check(p.footText.includes('v0.1.5') && p.star, `${tag}: footer shows v0.1.5 and star`)
        check(!p.banned.length, `${tag}: banned wording ${p.banned.join(',')}`)
        check(p.sparks >= 2, `${tag}: dynamic tiles render sparklines`)
        check(p.yAxisClutter === 0, `${tag}: zero Y-axis numeric clutter inside sparklines`)
        check(p.diskSparks === 0 && p.diskBars >= 1, `${tag}: disk renders as thin capacity bar with NO sparkline`)
        check(p.tickSvgs === 0 && p.mergedTrace === 0, `${tag}: zero 40-tick bars and zero merged multi-axis chart`)
        if (n <= 8) check(!p.ovSearch, `${tag}: no Overview search box for <= 8 hosts`)
        if (n === 32) check(p.ovSearch, `${tag}: >8 hosts renders Overview search box`)
        if (width >= 620) {
          check(p.wrapW <= 780, `${tag}: .dm-wrap width <= 780px (${p.wrapW})`)
          check(p.wrapCenterDelta <= 2, `${tag}: .dm-wrap centered (delta=${p.wrapCenterDelta})`)
        }
      }
    }
  }
}
report.matrix = combos

const liveSnap = structuredClone(snaps[5])
liveSnap.prefs.power.profile = 'realtime'
for (const locale of ['zh-CN', 'en-US']) {
  await open({ locale, runtime: 'desktop', theme: 'dark', snap: liveSnap }, 320)
  const p = await evaluate<Probe>(PROBE)
  check(await evaluate("!!document.querySelector('#dm-live-badge')"), `${locale}/320: live control is present`)
  check(p.brandFits && !p.overflowX, `${locale}/320: full brand title fits with the live control`)
}

const SAMPLE_PROCS = [
  { pid: 101, name: 'python', cpu: 143.0, rssMiB: 676, cmd: 'python3 train.py --epochs 20' },
  { pid: 102, name: 'node', cpu: 4.9, rssMiB: 72, cmd: 'node /opt/orca-server/index.js' },
  { pid: 103, name: 'node', cpu: 1.6, rssMiB: 48, cmd: 'node worker.mjs' },
  { pid: 104, name: 'mysqld', cpu: 0.9, rssMiB: 233, cmd: '/usr/sbin/mysqld' },
  { pid: 105, name: 'agy', cpu: 0.6, rssMiB: 306, cmd: 'agy --session daemon' },
  { pid: 106, name: 'nginx', cpu: 0.4, rssMiB: 42, cmd: 'nginx: worker process' },
  { pid: 107, name: 'redis-server', cpu: 0.3, rssMiB: 128, cmd: 'redis-server 127.0.0.1:6379' },
  { pid: 108, name: 'sshd', cpu: 0.2, rssMiB: 18, cmd: 'sshd: deploy@pts/0' },
  { pid: 109, name: 'postgres', cpu: 0.2, rssMiB: 192, cmd: 'postgres: writer process' },
  { pid: 110, name: 'cargo', cpu: 0.1, rssMiB: 210, cmd: 'cargo check --workspace' }
]

// 2. 4-theme × 3-width (360 / 520 / 1200) visual & geometry verification: Overview + Detail (with Processes) + Settings Drawer
const THEME_NAMES = ['light', 'dark', 'tokyo', 'solarized'] as const
for (const width of [360, 520, 1200]) {
  for (const theme of THEME_NAMES) {
    await open({ locale: 'zh-CN', runtime: 'desktop', theme, snap: snaps[5] }, width)
    const cardGeom = await evaluate<{
      gpuTrainH: number
      macMiniH: number
      localH: number
      gpuTrainTops: number[]
      macMiniTops: number[]
      canvasBg: string
      cardBg: string
      tileBg: string
      sshPillGpu: string
      sshPillMac: string
      basicPill: string
      localPill: string
    }>(`(() => {
      const hOf = (id) => {
        const el = document.querySelector('.dm-card[data-id="' + id + '"]');
        return el ? Math.round(el.getBoundingClientRect().height * 10) / 10 : 0;
      };
      const topsOf = (id) => Array.from(document.querySelectorAll('.dm-card[data-id="' + id + '"] .dm-dyn-grid .dm-tile')).map((t) => Math.round(t.getBoundingClientRect().top * 10) / 10);
      const pillOf = (id) => (document.querySelector('.dm-card[data-id="' + id + '"] .dm-card-right .dm-pill') || {}).textContent || '';
      const dm = document.querySelector('.dm');
      const c = document.querySelector('.dm-card[data-id="ssh:gpu-train-01"]');
      const t = document.querySelector('.dm-card[data-id="ssh:gpu-train-01"] .dm-tile');
      return {
        gpuTrainH: hOf('ssh:gpu-train-01'),
        macMiniH: hOf('ssh:mac-mini'),
        localH: hOf('local'),
        gpuTrainTops: topsOf('ssh:gpu-train-01'),
        macMiniTops: topsOf('ssh:mac-mini'),
        canvasBg: dm ? getComputedStyle(dm).backgroundColor : '',
        cardBg: c ? getComputedStyle(c).backgroundColor : '',
        tileBg: t ? getComputedStyle(t).backgroundColor : '',
        sshPillGpu: pillOf('ssh:gpu-train-01').trim(),
        sshPillMac: pillOf('ssh:mac-mini').trim(),
        basicPill: pillOf('runtime:ubuntu-staging').trim(),
        localPill: pillOf('local').trim()
      };
    })()`)
    if (theme === 'light' && (width === 360 || width === 1200)) {
      report[`cardHeight_${width}`] = { gpuTrain: cardGeom.gpuTrainH, macMini: cardGeom.macMiniH, local: cardGeom.localH, gpuTrainTops: cardGeom.gpuTrainTops }
    }
    check(cardGeom.gpuTrainH > 0 && cardGeom.gpuTrainH <= 175, `${width}/${theme}: full CPU+Mem+GPU+Disk card height <= 175px (${cardGeom.gpuTrainH}px)`)
    check(cardGeom.macMiniH > 0 && cardGeom.macMiniH <= 175, `${width}/${theme}: mac-mini CPU+Mem+GPU+Disk card height <= 175px (${cardGeom.macMiniH}px)`)
    check(
      cardGeom.gpuTrainTops.length === 3 && Math.max(...cardGeom.gpuTrainTops) - Math.min(...cardGeom.gpuTrainTops) <= 1,
      `${width}/${theme}: 3-col CPU/Mem/GPU tiles stay strictly on one row (tops=${cardGeom.gpuTrainTops.join(',')})`
    )
    check(
      cardGeom.macMiniTops.length === 3 && Math.max(...cardGeom.macMiniTops) - Math.min(...cardGeom.macMiniTops) <= 1,
      `${width}/${theme}: mac-mini 3-col tiles stay strictly on one row (tops=${cardGeom.macMiniTops.join(',')})`
    )
    check(cardGeom.cardBg !== cardGeom.canvasBg && cardGeom.tileBg !== cardGeom.cardBg, `${width}/${theme}: elevated card & tile layering distinct (canvas=${cardGeom.canvasBg}, card=${cardGeom.cardBg}, tile=${cardGeom.tileBg})`)
    check(cardGeom.sshPillGpu === 'SSH · 18 ms' && cardGeom.sshPillMac === 'SSH · 3 ms', `${width}/${theme}: SSH cards explicitly show SSH · <rtt> ms (${cardGeom.sshPillGpu} / ${cardGeom.sshPillMac})`)
    check(cardGeom.basicPill.startsWith('基础'), `${width}/${theme}: paired basic card shows 基础 pill (${cardGeom.basicPill})`)
    check(cardGeom.localPill === '', `${width}/${theme}: local card omits redundant transport pill (${cardGeom.localPill})`)
    await shot(`visual-${width}-overview-${theme}`)

    // Click into gpu-train-01 Detail View + open Processes diagnostics with realistic process icons
    await click('.dm-card[data-id="ssh:gpu-train-01"]')
    await sleep(120)
    await click('.chip[data-k="procs"]')
    await sleep(80)
    await evaluate(`window.__emit('devmon.delta', {
      seq: 99, hosts: [], points: {}, removed: [],
      diag: { hostId: 'ssh:gpu-train-01', kind: 'procs', at: Date.now(), procs: ${JSON.stringify(SAMPLE_PROCS)} },
      power: { source: 'ac', pct: null, profile: 'smart', realtimeUntil: null },
      cadence: { local: 15, tracked: 15, others: 30, diag: 15, dgpu: true, disk: 60, eff: 'ac' },
      focusId: 'local', trackedId: 'local', ledger: [], locale: 'zh-CN'
    })`)
    await sleep(90)
    const det = await evaluate<{
      back: boolean
      backTxt: string
      subtitle: string
      subtitleClipped: boolean
      dynCards: number
      staticRows: number
      hasAgent: boolean
      thermalBad: boolean
      over: boolean
      chipKinds: string[]
      cpuTempTitle: string
      gpuTempTitle: string
      hasLockBtn: boolean
      hasWsBtn: boolean
      procIcons: number
      canvasBg: string
      dcardBg: string
    }>(`(() => {
      const b = document.querySelector('.dm-back-btn');
      const txt = document.querySelector('#dm').innerText;
      const cpuT = document.querySelector('[data-temp-src="cpu"]');
      const gpuT = document.querySelector('[data-temp-src="gpu"]');
      const dm = document.querySelector('.dm');
      const dc = document.querySelector('.dm-dcard');
      const subEl = document.querySelector('.dm-detail-hd .l2');
      return {
        back: !!b,
        backTxt: b ? b.innerText.trim() : '',
        subtitle: subEl ? (subEl.textContent || '') : '',
        subtitleClipped: subEl ? subEl.scrollWidth > subEl.clientWidth + 1 : false,
        dynCards: document.querySelectorAll('.dm-dcard').length,
        staticRows: document.querySelectorAll('.dm-static-row').length,
        hasAgent: document.querySelectorAll('#dm-agents .ag').length > 0,
        thermalBad: /正常|温热|偏高|过热|\\bNormal\\b/.test(txt),
        over: document.documentElement.scrollWidth > window.innerWidth,
        chipKinds: Array.from(document.querySelectorAll('.dm-dock .chip')).map((c) => c.dataset.k || ''),
        cpuTempTitle: cpuT ? (cpuT.getAttribute('title') || '') : '',
        gpuTempTitle: gpuT ? (gpuT.getAttribute('title') || '') : '',
        hasLockBtn: !!document.querySelector('.dm-detail-acts [data-act="lock-sb"]'),
        hasWsBtn: !!document.querySelector('.dm-detail-acts [data-act="open-ws"]'),
        procIcons: document.querySelectorAll('.ptab .dm-proc-ic').length,
        canvasBg: dm ? getComputedStyle(dm).backgroundColor : '',
        dcardBg: dc ? getComputedStyle(dc).backgroundColor : ''
      };
    })()`)
    check(det.back && det.backTxt.includes('返回'), `${width}/${theme}: Detail view has ← 返回 button`)
    check(det.subtitle.includes('SSH 18 ms') && !det.subtitleClipped, `${width}/${theme}: Detail subtitle explicitly shows SSH before RTT without truncation (${det.subtitle})`)
    check(det.hasLockBtn && det.hasWsBtn, `${width}/${theme}: Detail header renders both functional icon buttons`)
    check(det.dynCards === 3 && det.staticRows === 1 && det.hasAgent && !det.thermalBad && !det.over, `${width}/${theme}: Detail view dynamic/static split clean`)
    check(det.dcardBg !== det.canvasBg, `${width}/${theme}: Detail metric cards elevate above canvas`)
    check(det.chipKinds.join(',') === 'procs,disk,cores,sensors', `${width}/${theme}: Diagnostics has strictly 4 chips (${det.chipKinds.join(',')})`)
    check(det.cpuTempTitle.includes('CPU') && det.gpuTempTitle.includes('GPU'), `${width}/${theme}: CPU/GPU temps clearly distinguished (${det.cpuTempTitle} / ${det.gpuTempTitle})`)
    check(det.procIcons === 8, `${width}/${theme}: Processes table renders 8 per-process inline SVG icons (${det.procIcons})`)
    await shot(`visual-${width}-detail-${theme}`)

    // Open macOS System Settings 3-section drawer
    await click('.dm-top [data-act="drawer"]')
    await sleep(260)
    const dw = await evaluate<{ open: boolean; sections: string[]; displaySubs: string[]; width: number; height: number; hasLang: boolean; has1h: boolean; hasCardsOpt: boolean; alertsExists: boolean; alertsChecked: boolean; hasAlertsSub: boolean; hasSbAutoAlertHint: boolean; sbDiskChecked: boolean; sbTempChecked: boolean; sbGpuTempExists: boolean; panelDiskChecked: boolean }>(`(() => {
      const d = document.querySelector('#dm-drawer');
      const r = d.getBoundingClientRect();
      const alertsEl = d.querySelector('[data-pref="alerts.enabled"]');
      const sbDisk = d.querySelector('[data-pref="statusBar.fields.disk"]');
      const sbTemp = d.querySelector('[data-pref="statusBar.fields.temp"]');
      const sbGpuT = d.querySelector('[data-pref="statusBar.fields.gpuTemp"]');
      const panelDisk = d.querySelector('[data-pref="metrics.disk"]');
      const sbSub = d.querySelector('.dw-sub-wrap[data-sub="statusbar"]');
      return {
        open: d.dataset.open === '1',
        sections: Array.from(d.querySelectorAll('.dw-sec')).map((s) => s.dataset.sec || ''),
        displaySubs: Array.from(d.querySelectorAll('.dw-sub-wrap')).map((s) => s.dataset.sub || ''),
        width: Math.round(r.width),
        height: Math.round(r.height),
        hasLang: /语言|Language/i.test(d.innerText),
        has1h: !!d.querySelector('[data-pref-set="display.chartWindow"][data-v="1h"][aria-pressed="true"]'),
        hasCardsOpt: !!d.querySelector('[data-pref-set="view.overviewDensity"][data-v="cards"][aria-pressed="true"]'),
        alertsExists: !!alertsEl,
        alertsChecked: !!(alertsEl && alertsEl.checked),
        hasAlertsSub: d.innerText.includes('开启后高温或高占用时显示高亮，并在状态栏自动提示'),
        hasSbAutoAlertHint: !!(sbSub && /关闭温度或磁盘时|auto-alerts/.test(sbSub.innerText)),
        sbDiskChecked: !!(sbDisk && sbDisk.checked),
        sbTempChecked: !!(sbTemp && sbTemp.checked),
        sbGpuTempExists: !!sbGpuT,
        panelDiskChecked: !!(panelDisk && panelDisk.checked)
      };
    })()`)
    check(dw.open && dw.sections.join(',') === 'general,display,devices', `${width}/${theme}: Settings drawer has 3 macOS sections (${dw.sections.join(',')})`)
    check(dw.displaySubs.join(',') === 'statusbar,panel', `${width}/${theme}: Display section splits into statusbar & panel (${dw.displaySubs.join(',')})`)
    check(dw.height >= 880 && !dw.hasLang && dw.has1h && dw.hasCardsOpt && dw.alertsExists && !dw.alertsChecked && dw.hasAlertsSub && !dw.hasSbAutoAlertHint && !dw.sbDiskChecked && !dw.sbTempChecked && dw.sbGpuTempExists && dw.panelDiskChecked, `${width}/${theme}: Settings v6 defaults verified (alerts off, no misleading auto-alert hint)`)
    if (width === 1200) {
      check(dw.width <= 420 && dw.width >= 360, `1200/${theme}: Settings drawer constrained to <=420px (${dw.width}px)`)
    }
    await shot(`visual-${width}-settings-${theme}`)
    await key('Escape')
    await click('.dm-back-btn')
    await sleep(80)
    check(await evaluate<boolean>(`!!document.querySelector('#dm-ov')`), `${width}/${theme}: ← 返回 returns to All-Devices Overview`)
  }
}

// 2b. Verify 320px single-row 3-col alignment, Detail workspace switch vs pin-host fallback, and Intel GPU freqMhz subtitle
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: snaps[5] }, 320)
const row320 = await evaluate<{ tops: number[]; h: number; over: boolean }>(`(() => {
  const c = document.querySelector('.dm-card[data-id="ssh:gpu-train-01"]');
  const tops = Array.from(c.querySelectorAll('.dm-dyn-grid .dm-tile')).map((t) => Math.round(t.getBoundingClientRect().top * 10) / 10);
  return { tops, h: Math.round(c.getBoundingClientRect().height * 10) / 10, over: document.documentElement.scrollWidth > window.innerWidth };
})()`)
check(row320.tops.length === 3 && Math.max(...row320.tops) - Math.min(...row320.tops) <= 1 && !row320.over, `320px: 3-col CPU/Mem/GPU tiles stay strictly on one row without overflow (tops=${row320.tops.join(',')}, h=${row320.h}px)`)

await click('.dm-card[data-id="ssh:gpu-train-01"]')
await sleep(100)
await click('.dm-detail-acts [data-act="lock-sb"]')
await sleep(80)
await click('.dm-detail-acts [data-act="open-ws"]')
await sleep(80)
const detBtnCheck = await evaluate<{ locked: string; wsOpened: boolean; noticeTxt: string }>(`({
  locked: (document.querySelector('.dm-detail-acts [data-act="lock-sb"]') || {}).getAttribute('aria-pressed') || '',
  wsOpened: window.__calls.some((c) => c.name === 'devmon.openWorkspace' && c.input && c.input.workspaceId === 'ssh:gpu-train-01-ws0'),
  noticeTxt: (document.querySelector('#dm-notice .dm-notice.info[role="status"]') || {}).innerText || ''
})`)
check(detBtnCheck.locked === 'true' && detBtnCheck.wsOpened && detBtnCheck.noticeTxt.includes('已切换工作区'), `Detail header buttons lock status bar, switch workspace and show feedback (${detBtnCheck.noticeTxt})`)
await click('.dm-back-btn')
await sleep(80)
check((await evaluate<number>(`document.querySelectorAll('#dm-notice .dm-notice').length`)) === 0, 'Returning to Overview clears Detail workspace feedback notice')
await click('.dm-card[data-id="ssh:mac-mini"]')
await sleep(100)
await click('.dm-detail-acts [data-act="pin-host"]')
await sleep(80)
check((await evaluate<string>(`(document.querySelector('.dm-detail-acts [data-act="pin-host"]') || {}).getAttribute('aria-pressed') || ''`)) === 'true', 'Detail header 2nd button falls back to Overview pin-host when host has no running workspace')

// Paired host bound to SSH + running workspace with zero active agents
const pairedSshSnap = JSON.parse(JSON.stringify(snaps[5])) as Snapshot
const pairedBox = pairedSshSnap.hosts.find((h) => h.id === 'runtime:ubuntu-staging')!
pairedBox.status = 'full'
pairedBox.sshHost = 'ubuntu-staging'
pairedBox.caps.transport = 'ssh-controlmaster'
pairedBox.metrics = JSON.parse(JSON.stringify(pairedSshSnap.hosts.find((h) => h.id === 'ssh:gpu-train-01')!.metrics))
pairedBox.metrics!.rttMs = 14
pairedBox.agents = []
pairedBox.workspaces = [{ id: 'ws-paired-active', name: 'infra', branch: 'main', state: 'active' }]
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: pairedSshSnap }, 360)
const pairedOvPill = await evaluate<string>(`((document.querySelector('.dm-card[data-id="runtime:ubuntu-staging"] .dm-card-right .dm-pill') || {}).textContent || '').trim()`)
check(pairedOvPill === 'SSH · 14 ms', `SSH-bound paired host Overview pill shows SSH · 14 ms (${pairedOvPill})`)
await click('.dm-card[data-id="runtime:ubuntu-staging"]')
await sleep(100)
const pairedDetSub = await evaluate<string>(`((document.querySelector('.dm-detail-hd .l2') || {}).textContent || '').trim()`)
check(pairedDetSub.includes('SSH 14 ms') && !pairedDetSub.includes('基础'), `SSH-bound paired host Detail subtitle shows SSH 14 ms (${pairedDetSub})`)
await click('.dm-detail-acts [data-act="open-ws"]')
await sleep(80)
const zeroAgentWs = await evaluate<{ wsOpened: boolean; agentsEmpty: boolean; noticeTxt: string }>(`({
  wsOpened: window.__calls.some((c) => c.name === 'devmon.openWorkspace' && c.input && c.input.workspaceId === 'ws-paired-active'),
  agentsEmpty: document.querySelector('#dm-agents').children.length === 0,
  noticeTxt: (document.querySelector('#dm-notice .dm-notice.info[role="status"]') || {}).innerText || ''
})`)
check(zeroAgentWs.wsOpened && zeroAgentWs.agentsEmpty && zeroAgentWs.noticeTxt.includes('已切换工作区'), `Detail open-ws with 0 active agents still displays feedback notice (${zeroAgentWs.noticeTxt})`)
await click('#dm-notice [data-act="notice-x"]')
await sleep(60)
check((await evaluate<number>(`document.querySelectorAll('#dm-notice .dm-notice').length`)) === 0, 'Dismissing workspace feedback notice clears #dm-notice')
await click('.dm-top [data-act="drawer"]')
await sleep(220)
const pairedDrawerTxt = await evaluate<string>(`(() => {
  const rows = Array.from(document.querySelectorAll('#dm-hl .hrow'));
  const row = rows.find((r) => r.innerText.includes('ubuntu-staging'));
  return row ? row.innerText : '';
})()`)
check(pairedDrawerTxt.includes('SSH 复用') && !pairedDrawerTxt.includes('基础模式'), `SSH-bound paired host Settings row shows SSH 复用 (${pairedDrawerTxt})`)

const intelSnap = JSON.parse(JSON.stringify(snaps[1])) as Snapshot
intelSnap.hosts[0].metrics!.gpu = { kind: 'intel', name: 'Intel GPU', util: 28, freqMhz: 2250, tempC: null }
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: intelSnap }, 360)
await click('.dm-card[data-id="local"]')
await sleep(100)
const intelSub = await evaluate<string>(`(document.querySelector('.dm-dcard[data-k="gpu"] .dm-dcard-sub') || {}).innerText || ''`)
check(intelSub.includes('Intel GPU') && intelSub.includes('2250 MHz'), `Detail GPU subtitle shows Intel GPU freqMhz (${intelSub})`)

// 3. Sparkline hover swaps ONLY that tile's readout to historical HH:MM · val and restores live value on leave
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: snaps[5] }, 360, 900, 1)
const liveBefore = await evaluate<{ cpu: string; mem: string }>(`({
  cpu: document.querySelector('[data-spark-val="local:cpu"]').innerText.trim(),
  mem: document.querySelector('[data-spark-val="local:mem"]').innerText.trim()
})`)
const sparkBox = await evaluate<{ x: number; y: number; w: number }>(`(() => {
  const r = document.querySelector('.dm-spark[data-spark-host="local"][data-spark-metric="cpu"]').getBoundingClientRect();
  return { x: r.left, y: r.top + r.height / 2, w: r.width };
})()`)
await mouse('mouseMoved', sparkBox.x + sparkBox.w * 0.4, sparkBox.y)
await sleep(60)
const hoveredState = await evaluate<{ cpu: string; mem: string; cross: number; dot: number }>(`({
  cpu: document.querySelector('[data-spark-val="local:cpu"]').innerText.trim(),
  mem: document.querySelector('[data-spark-val="local:mem"]').innerText.trim(),
  cross: document.querySelectorAll('.dm-spark[data-spark-host="local"][data-spark-metric="cpu"] .dm-spark-cross').length,
  dot: document.querySelectorAll('.dm-spark[data-spark-host="local"][data-spark-metric="cpu"] .dm-spark-dot').length
})`)
check(/\d\d:\d\d\s*·\s*\d+%/.test(hoveredState.cpu), `sparkline hover shows historical HH:MM · val (${hoveredState.cpu})`)
check(hoveredState.mem === liveBefore.mem, `hovering CPU sparkline leaves Memory tile readout unchanged (${hoveredState.mem})`)
check(hoveredState.cross === 1 && hoveredState.dot === 1, `hover renders crosshair and point dot`)

await mouse('mouseMoved', 2, 2)
await sleep(60)
const restoredState = await evaluate<{ cpu: string; cross: number }>(`({
  cpu: document.querySelector('[data-spark-val="local:cpu"]').innerText.trim(),
  cross: document.querySelectorAll('.dm-spark-cross').length
})`)
check(restoredState.cpu === liveBefore.cpu && restoredState.cross === 0, `leaving sparkline restores live value immediately (${restoredState.cpu})`)

// 3b. Window switch 1h -> 6h, hovering 6h sparklines, detail devmon.hostHistory flow & Escape clearing hover state
const fullHist5: Record<string, HistColumns> = {}
for (const [i, h] of snaps[5].hosts.entries()) {
  fullHist5[h.id] = h.metrics ? backfillColumns(h, i) : { t: [], cpu: [], mem: [], gpu: [], net: [] }
}
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: snaps[5], fullHistory: fullHist5 }, 360, 900, 1)
await click('.dm-top [data-act="drawer"]')
await sleep(220)
await click('#dm-drawer [data-pref-set="display.chartWindow"][data-v="6h"]')
await sleep(160)
await key('Escape')
await sleep(120)
const win6hState = await evaluate<{ tag: string; histCalls: string[] }>(`({
  tag: (document.querySelector('.dm-spark[data-spark-host="local"][data-spark-metric="cpu"]') || {}).dataset?.sparkWin || '',
  histCalls: window.__calls.filter((c) => c.name === 'devmon.hostHistory').map((c) => c.input && c.input.hostId)
})`)
check(win6hState.tag.trim() === '6h', `switching 1h -> 6h updates sparkline window state (${win6hState.tag})`)
check(win6hState.histCalls.includes('local'), `switching to 6h requests devmon.hostHistory (${win6hState.histCalls.join(',')})`)

const spark6hBox = await evaluate<{ x: number; y: number; w: number }>(`(() => {
  const r = document.querySelector('.dm-spark[data-spark-host="local"][data-spark-metric="cpu"]').getBoundingClientRect();
  return { x: r.left, y: r.top + r.height / 2, w: r.width };
})()`)
await mouse('mouseMoved', spark6hBox.x + spark6hBox.w * 0.25, spark6hBox.y)
await sleep(60)
const hov6h = await evaluate<{ cpu: string; cross: number }>(`({
  cpu: document.querySelector('[data-spark-val="local:cpu"]').innerText.trim(),
  cross: document.querySelectorAll('.dm-spark[data-spark-host="local"][data-spark-metric="cpu"] .dm-spark-cross').length
})`)
check(/\d\d:\d\d\s*·\s*\d+%/.test(hov6h.cpu) && hov6h.cross === 1, `hovering 6h sparkline shows historical readout (${hov6h.cpu})`)

// Enter Detail view for ssh:gpu-train-01 -> triggers devmon.hostHistory, hover on detail sparkline, then Escape clears hover
await click('.dm-card[data-id="ssh:gpu-train-01"]')
await sleep(140)
const detHistCalls = await evaluate<string[]>(`window.__calls.filter((c) => c.name === 'devmon.hostHistory').map((c) => c.input && c.input.hostId)`)
check(detHistCalls.includes('ssh:gpu-train-01'), `entering Detail view requests devmon.hostHistory for ssh:gpu-train-01`)
const detSparkBox = await evaluate<{ x: number; y: number; w: number }>(`(() => {
  const r = document.querySelector('.dm-spark[data-spark-host="ssh:gpu-train-01"][data-spark-metric="cpu"]').getBoundingClientRect();
  return { x: r.left, y: r.top + r.height / 2, w: r.width };
})()`)
await mouse('mouseMoved', detSparkBox.x + detSparkBox.w * 0.35, detSparkBox.y)
await sleep(60)
check((await evaluate<number>(`document.querySelectorAll('.dm-spark-cross').length`)) === 1, 'detail 6h sparkline shows hover crosshair')
await key('Escape')
await sleep(100)
const afterEsc = await evaluate<{ isOverview: boolean; cross: number; hovReadouts: number }>(`({
  isOverview: !!document.querySelector('#dm-ov'),
  cross: document.querySelectorAll('.dm-spark-cross').length,
  hovReadouts: document.querySelectorAll('.dm-hov-t').length
})`)
check(afterEsc.isOverview && afterEsc.cross === 0 && afterEsc.hovReadouts === 0, 'Escape from Detail returns to Overview with sparkline hover cleared')

// 4. Scrim closes drawer at 780px & paired basic host inline SSH dropdown works on Overview card
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: snaps[5] }, 780)
await click('.dm-top [data-act="drawer"]')
await sleep(260)
const dw780 = await evaluate<{ open: boolean; width: number; scrimOpen: boolean; scrimTarget: boolean }>(`(() => {
  const d = document.querySelector('#dm-drawer');
  const sc = document.querySelector('.dm-scrim');
  const r = d.getBoundingClientRect();
  const sr = sc.getBoundingClientRect();
  const hit = document.elementFromPoint(sr.left + 40, sr.top + sr.height / 2);
  return { open: d.dataset.open === '1', width: Math.round(r.width), scrimOpen: sc.dataset.open === '1', scrimTarget: hit === sc };
})()`)
check(dw780.open && dw780.width <= 420 && dw780.scrimOpen && dw780.scrimTarget, `780px: Settings drawer <=420px with exposed .dm-scrim`)
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 40, y: 450 })
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 40, y: 450, button: 'left', clickCount: 1 })
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 40, y: 450, button: 'left', clickCount: 1 })
await sleep(260)
check((await evaluate<string>(`document.querySelector('#dm-drawer').dataset.open`)) === '0', `780px: clicking .dm-scrim closes drawer`)

const basicCard = await evaluate<{ bar: boolean; opts: string[] }>(`({
  bar: !!document.querySelector('.dm-card[data-id="runtime:ubuntu-staging"] .dm-basic-bar'),
  opts: Array.from(document.querySelectorAll('.dm-card[data-id="runtime:ubuntu-staging"] [data-bind-pick] option')).map((o) => o.value)
})`)
check(basicCard.bar && basicCard.opts.includes('ubuntu-staging'), `paired basic card has inline ~/.ssh/config alias dropdown`)

// 5. Battery auto-surface on Overview (hidden at 100% full, shown while discharging or <=20%; always shown on Detail)
const batHighSnap = JSON.parse(JSON.stringify(snaps[1])) as Snapshot
batHighSnap.hosts[0].metrics!.battery = { pct: 100, state: 'full', minutesLeft: null, watts: null, lowPower: false }
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: batHighSnap }, 360)
check(!(await evaluate<boolean>(`!!document.querySelector('.dm-cap-row[data-k="battery"]')`)), 'Overview hides 100% full battery when metrics.battery is off')
await click('.dm-card[data-id="local"]')
await sleep(100)
check(await evaluate<boolean>(`!!document.querySelector('.dm-static-row[data-k="battery"]')`), 'Detail view always shows laptop battery')
check(await evaluate<boolean>(`document.querySelectorAll('#dm-agents .ag').length === 0 && document.querySelector('#dm-agents').children.length === 0`), 'Detail view omits Agents section when 0 active agents')

const batDischargingSnap = JSON.parse(JSON.stringify(snaps[1])) as Snapshot
batDischargingSnap.hosts[0].metrics!.battery = { pct: 75, state: 'discharging', minutesLeft: 210, watts: 14, lowPower: false }
batDischargingSnap.hosts[0].metrics!.temps.push({ src: 'battery', label: 'BAT0 temp', c: 29 })
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: batDischargingSnap }, 360)
const batShow = await evaluate<{ exists: boolean; text: string }>(`(() => { const el = document.querySelector('.dm-cap-row[data-k="battery"]'); return { exists: !!el, text: el ? el.innerText : '' }; })()`)
check(batShow.exists && batShow.text.includes('29°C'), `Overview auto-surfaces discharging battery with battery temp (${batShow.text})`)

// 5b. Panel metrics.disk decoupling: toggling metrics.disk off hides disk in Overview & Detail independently from status bar
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: snaps[5] }, 360)
check((await evaluate<number>(`document.querySelectorAll('.dm-cap-row[data-k="disk"]').length`)) >= 1, 'Overview shows disk rows by default (metrics.disk=true)')
await click('.dm-top [data-act="drawer"]')
await sleep(220)
await evaluate(`(() => { const inp = document.querySelector('[data-pref="metrics.disk"]'); inp.checked = false; inp.dispatchEvent(new Event('change', { bubbles: true })); })()`)
await sleep(120)
await key('Escape')
await sleep(120)
check((await evaluate<number>(`document.querySelectorAll('.dm-cap-row[data-k="disk"]').length`)) === 0, 'Turning off metrics.disk hides disk rows on Overview')
await click('.dm-card[data-id="ssh:gpu-train-01"]')
await sleep(120)
check((await evaluate<number>(`document.querySelectorAll('.dm-static-row[data-k="disk"]').length`)) === 0, 'Turning off metrics.disk hides disk rows on Detail')

// 6. Diagnostics dock on Detail view: open starts collection, leaving Detail via ← 返回 stops immediately
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: snaps[5] }, 360)
await click('.dm-card[data-id="local"]')
await sleep(100)
await click('.chip[data-k="procs"]')
await sleep(140)
const uiCalls = () => evaluate<{ view: string; diag: { hostId: string; kind: string } | null }[]>(`window.__calls.filter((c) => c.name === 'devmon.ui').map((c) => c.input)`)
check((await uiCalls()).at(-1)?.diag?.kind === 'procs', 'opening Processes chip requests worker collection')
await click('.dm-back-btn')
await sleep(140)
const afterBack = (await uiCalls()).at(-1)
check(afterBack?.view === 'overview' && afterBack?.diag === null, 'leaving Detail via ← 返回 stops diagnostics immediately')

// 7. Large fleet (32 hosts): quiet-by-default only groups down hosts, all-online fleet has no alert group, alerts.enabled=true restores full attention group
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: snaps[32] }, 360)
const lf = await evaluate<{ firstGroup: string; cards: number; onlineSevHighlights: number; downCards: number }>(`({
  firstGroup: (document.querySelector('.dm-ov-gh') || {}).innerText || '',
  cards: document.querySelectorAll('.dm-card').length,
  onlineSevHighlights: document.querySelectorAll('.dm-card:not(.is-down) .sev-warn, .dm-card:not(.is-down) .sev-crit').length,
  downCards: document.querySelectorAll('.dm-card.is-down').length
})`)
check(lf.firstGroup.includes('需要关注') && lf.firstGroup.includes('2') && lf.cards === 32 && lf.downCards === 2 && lf.onlineSevHighlights === 0, `32 hosts (alerts off): only 2 down hosts enter 需要关注 and 0 online threshold highlights (${lf.firstGroup}, onlineSev=${lf.onlineSevHighlights})`)
await evaluate(`(() => { const i = document.querySelector('#dm-ovq'); i.value = 'k8s'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`)
await sleep(80)
check((await evaluate<number>(`document.querySelectorAll('.dm-card').length`)) === 8, 'Overview search narrows 32 hosts to 8 k8s nodes')

// 7b. High-temp / high-disk (CPU 95°C, Disk 95%) quiet-default vs alerts.enabled=true across Overview, Detail, Compact, Settings & 360/1386px visual shots
const hotSnap = JSON.parse(JSON.stringify(snaps[5])) as Snapshot
const hotLocal = hotSnap.hosts.find((h) => h.id === 'local')!
hotLocal.name = 'MacPro'
hotLocal.metrics!.cpu = 96
hotLocal.metrics!.mem = { totalBytes: 64 * 1024 ** 3, usedBytes: 60.16 * 1024 ** 3, cacheBytes: 2 * 1024 ** 3, swapTotalBytes: 8 * 1024 ** 3, swapUsedBytes: 2.8 * 1024 ** 3, quota: null }
hotLocal.metrics!.load = [36, 30, 24]
hotLocal.metrics!.disks = [{ mount: '/', fs: 'apfs', dev: 'disk3s5', sizeBytes: 1000 * 1024 ** 3, usedBytes: 950 * 1024 ** 3, availBytes: 50 * 1024 ** 3 }]
hotLocal.metrics!.temps = [
  { src: 'cpu', label: 'PMU tdie1', c: 95 },
  { src: 'gpu', label: 'GPU SMC Tg05', c: 91 },
  { src: 'disk', label: 'NAND CH0 temp', c: 71 },
  { src: 'battery', label: 'BAT0 temp', c: 46 }
]
hotLocal.metrics!.gpu = { kind: 'apple', name: 'M3 Max GPU', util: 94, tempC: 91 }
hotLocal.metrics!.battery = { pct: 15, state: 'discharging', minutesLeft: 35, watts: 22, lowPower: true }
hotSnap.hosts.find((h) => h.id === 'ssh:gpu-train-01')!.metrics!.temps = [
  { src: 'cpu', label: 'k10temp Tctl', c: 95 },
  { src: 'gpu', label: 'RTX 4090', c: 93 },
  { src: 'disk', label: 'nvme Composite', c: 72 }
]
hotSnap.hosts.find((h) => h.id === 'ssh:gpu-train-01')!.metrics!.disks[0].usedBytes = 950 * 1024 ** 3
hotSnap.hosts.find((h) => h.id === 'ssh:gpu-train-01')!.metrics!.disks[0].availBytes = 50 * 1024 ** 3

for (const w of [360, 1386]) {
  await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: hotSnap }, w)
  const quietOv = await evaluate<{ sevWarnCrit: number; cpuTempTxt: string; diskTxt: string; thermIcons: number }>(`({
    sevWarnCrit: document.querySelectorAll('.dm-card:not(.is-down) .sev-warn, .dm-card:not(.is-down) .sev-crit').length,
    cpuTempTxt: (document.querySelector('.dm-card[data-id="local"] [data-temp-src="cpu"]') || {}).textContent || '',
    diskTxt: (document.querySelector('.dm-card[data-id="local"] .dm-cap-row[data-k="disk"]') || {}).innerText || '',
    thermIcons: document.querySelectorAll('.dm-temp-pill svg').length
  })`)
  check(quietOv.sevWarnCrit === 0 && quietOv.thermIcons === 0 && quietOv.cpuTempTxt.includes('95°C') && quietOv.diskTxt.includes('95%'), `${w}px quiet-hot Overview: renders 95°C & 95% with zero sev-warn/sev-crit highlights and zero thermometer icons (${quietOv.sevWarnCrit})`)
  await shot(`quiet-hot-${w}-overview`)

  await click('.dm-top [data-act="drawer"]')
  await sleep(260)
  const quietDw = await evaluate<{ checked: boolean; sbPrev: string; hasAutoHint: boolean; hasAlertsLabel: boolean; hasAlertsDesc: boolean }>(`(() => {
    const d = document.querySelector('#dm-drawer');
    const sbSub = d.querySelector('.dw-sub-wrap[data-sub="statusbar"]');
    return {
      checked: !!d.querySelector('[data-pref="alerts.enabled"]').checked,
      sbPrev: (d.querySelector('#dm-sbprev .pv') || {}).textContent || '',
      hasAutoHint: !!(sbSub && sbSub.innerText.includes('关闭温度或磁盘时')),
      hasAlertsLabel: d.innerText.includes('异常告警'),
      hasAlertsDesc: d.innerText.includes('开启后高温或高占用时显示高亮，并在状态栏自动提示')
    };
  })()`)
  check(!quietDw.checked && quietDw.hasAlertsLabel && quietDw.hasAlertsDesc && !quietDw.hasAutoHint, `${w}px quiet-hot Settings: alerts switch off with accurate copy and no auto-alert hint`)
  check(quietDw.sbPrev === 'MacPro: CPU 96% · 内存 94%', `${w}px quiet-hot Settings preview strictly matches checked fields (${quietDw.sbPrev})`)
  await shot(`quiet-hot-${w}-settings`)
  await key('Escape')
  await sleep(120)
}

// Settings preview shows full device names up to 16 characters and shortens longer ones
for (const [name, shown] of [['Mac Studio', 'Mac Studio'], ['Ubuntu Server', 'Ubuntu Server'], ['render-farm-worker-node1', 'render-farm-…de1']]) {
  const named = JSON.parse(JSON.stringify(hotSnap)) as Snapshot
  named.hosts.find((h) => h.id === 'local')!.name = name
  await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: named }, 360)
  await click('.dm-top [data-act="drawer"]')
  await sleep(220)
  const prev = await evaluate<string>(`(document.querySelector('#dm-sbprev .pv') || {}).textContent || ''`)
  check(prev === `${shown}: CPU 96% · 内存 94%`, `Settings preview renders ${name} as ${shown} (${prev})`)
  await key('Escape')
  await sleep(120)
}

// Verify Detail view has zero sev-warn/sev-crit highlights when alerts.enabled=false, then toggling alerts ON restores all highlights & status bar auto-alerts
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: hotSnap }, 360)
await click('.dm-card[data-id="local"]')
await sleep(120)
check((await evaluate<number>(`document.querySelectorAll('#dm-ddyn .sev-warn, #dm-ddyn .sev-crit, #dm-dstatic .sev-warn, #dm-dstatic .sev-crit').length`)) === 0, 'Detail view (alerts off): zero sev-warn/sev-crit even at 95°C, 95% disk, 35% swap, high load, 15% battery')

await click('.dm-top [data-act="drawer"]')
await sleep(220)
await evaluate(`(() => { const inp = document.querySelector('[data-pref="alerts.enabled"]'); inp.checked = true; inp.dispatchEvent(new Event('change', { bubbles: true })); })()`)
await sleep(120)
const enabledDw = await evaluate<{ checked: boolean; sbPrev: string; hasAutoHint: boolean }>(`(() => {
  const d = document.querySelector('#dm-drawer');
  const sbSub = d.querySelector('.dw-sub-wrap[data-sub="statusbar"]');
  return {
    checked: !!d.querySelector('[data-pref="alerts.enabled"]').checked,
    sbPrev: (d.querySelector('#dm-sbprev .pv') || {}).textContent || '',
    hasAutoHint: !!(sbSub && sbSub.innerText.includes('关闭温度或磁盘时'))
  };
})()`)
check(enabledDw.checked && enabledDw.hasAutoHint && enabledDw.sbPrev.includes('95°C') && enabledDw.sbPrev.includes('磁盘 95%'), `Enabling alerts.enabled restores status bar auto-alerts and hint (${enabledDw.sbPrev})`)
await key('Escape')
await sleep(120)
check((await evaluate<number>(`document.querySelectorAll('#dm-ddyn .sev-warn, #dm-ddyn .sev-crit, #dm-dstatic .sev-warn, #dm-dstatic .sev-crit').length`)) >= 5, 'Detail view (alerts on): restores threshold highlights across CPU/temp/disk/swap/load/battery')
await click('.dm-back-btn')
await sleep(100)
const alertsOnOv = await evaluate<{ sevCount: number; thermIcons: number }>(`({
  sevCount: document.querySelectorAll('.dm-card:not(.is-down) .sev-warn, .dm-card:not(.is-down) .sev-crit').length,
  thermIcons: document.querySelectorAll('.dm-temp-pill.sev-crit svg, .dm-temp-pill.sev-warn svg').length
})`)
check(alertsOnOv.sevCount >= 5 && alertsOnOv.thermIcons >= 2, `Overview (alerts on): restores threshold highlights and thermometer temp pills (sev=${alertsOnOv.sevCount}, therm=${alertsOnOv.thermIcons})`)
const hotAlertsLight = JSON.parse(JSON.stringify(hotSnap)) as Snapshot
hotAlertsLight.prefs.alerts.enabled = true
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'light', snap: hotAlertsLight }, 520)
await shot('visual-520-alerts-on-light')

// All-online 32-host fleet (even with CPU 95°C & Disk 95%) has zero 需要关注 group when alerts.enabled=false; enabling alerts restores it
const allOnline32 = JSON.parse(JSON.stringify(snaps[32])) as Snapshot
allOnline32.hosts = allOnline32.hosts.filter((h) => h.status === 'full' || h.status === 'basic')
allOnline32.hosts[0].metrics!.temps = [{ src: 'cpu', label: 'coretemp Package id 0', c: 95 }]
allOnline32.hosts[0].metrics!.disks[0].usedBytes = allOnline32.hosts[0].metrics!.disks[0].sizeBytes * 0.95
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: allOnline32 }, 360)
const online32Quiet = await evaluate<{ firstGroup: string; sevCount: number }>(`({
  firstGroup: (document.querySelector('.dm-ov-gh') || {}).innerText || '',
  sevCount: document.querySelectorAll('.dm-card .sev-warn, .dm-card .sev-crit').length
})`)
check(online32Quiet.firstGroup.includes('全部设备') && !online32Quiet.firstGroup.includes('需要关注') && online32Quiet.sevCount === 0, `all-online >8 fleet (alerts off): no 需要关注 group and 0 threshold highlights (${online32Quiet.firstGroup})`)

const alertsOn32 = JSON.parse(JSON.stringify(snaps[32])) as Snapshot
alertsOn32.prefs.alerts.enabled = true
await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: alertsOn32 }, 360)
const lfAlertsOn = await evaluate<{ firstGroup: string; sevCount: number }>(`({
  firstGroup: (document.querySelector('.dm-ov-gh') || {}).innerText || '',
  sevCount: document.querySelectorAll('.dm-card:not(.is-down) .sev-warn, .dm-card:not(.is-down) .sev-crit').length
})`)
const lfAlertsOnCount = Number((lfAlertsOn.firstGroup.match(/(\d+)/) ?? [])[1] ?? 0)
check(lfAlertsOn.firstGroup.includes('需要关注') && lfAlertsOnCount >= 7 && lfAlertsOn.sevCount >= 4, `32 hosts (alerts on): restores full 需要关注 group (>=7 hosts, got ${lfAlertsOnCount}) and highlights (${lfAlertsOn.firstGroup})`)

const compactSnap = JSON.parse(JSON.stringify(snaps[32])) as Snapshot
compactSnap.prefs.view.overviewDensity = 'compact'
await open({ locale: 'en-US', runtime: 'desktop', theme: 'dark', snap: compactSnap }, 360)
const cmpCheck = await evaluate<{ rows: number; over: boolean; bad: boolean; onlineSev: number; downSev: number }>(`({
  rows: document.querySelectorAll('.cmx-row').length,
  over: document.documentElement.scrollWidth > window.innerWidth,
  bad: /正常|\\bNormal\\b/.test(document.querySelector('#dm').innerText),
  onlineSev: document.querySelectorAll('.cmx-row .c:not(.span).sev-warn, .cmx-row .c:not(.span).sev-crit').length,
  downSev: document.querySelectorAll('.cmx-row .c.span.sev-crit').length
})`)
check(cmpCheck.rows === 32 && !cmpCheck.over && !cmpCheck.bad && cmpCheck.onlineSev === 0 && cmpCheck.downSev === 2, `compact list mode (alerts off) keeps 0 online highlights and 2 down indicators (onlineSev=${cmpCheck.onlineSev}, downSev=${cmpCheck.downSev})`)

// Verify English Settings copy for alerts toggle (off -> no auto-alert hint, on -> shows hint)
await click('.dm-top [data-act="drawer"]')
await sleep(220)
const enDw = await evaluate<{ hasLabel: boolean; hasDesc: boolean; hasHintOff: boolean }>(`(() => {
  const d = document.querySelector('#dm-drawer');
  const sbSub = d.querySelector('.dw-sub-wrap[data-sub="statusbar"]');
  return {
    hasLabel: d.innerText.includes('Threshold alerts'),
    hasDesc: d.innerText.includes('Highlight high load or temps and auto-alert in the status bar'),
    hasHintOff: !!(sbSub && sbSub.innerText.includes('auto-alerts'))
  };
})()`)
check(enDw.hasLabel && enDw.hasDesc && !enDw.hasHintOff, 'en-US Settings drawer shows Threshold alerts copy and omits auto-alert hint when off')

// 8. Delayed host hello locale race & dynamic theme switch
await open({ locale: 'en-US', runtime: 'desktop', theme: 'dark', snap: snaps[5] }, 360)
await evaluate(`window.__setLocale('zh-CN'); window.__emitHost('theme', { colorScheme: 'dark' });`)
await sleep(120)
check((await evaluate<string>(`document.documentElement.lang`)) === 'zh-CN', 'delayed theme event updates locale to zh-CN')
const zhText = await evaluate<string>(`document.querySelector('#dm').innerText`)
check(zhText.includes('Device Monitor') && zhText.includes('台设备'), 're-renders Device Monitor with zh-CN strings')

await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'light', snap: snaps[5] }, 360)
const readThemeSnap = () =>
  evaluate<{ bg: string; cardBg: string; tileBg: string; memStop: string }>(`(() => {
    const dm = document.querySelector('.dm');
    const c = document.querySelector('.dm-card');
    const t = document.querySelector('.dm-tile');
    const stop = document.querySelector('[data-k="mem"] linearGradient stop');
    return {
      bg: getComputedStyle(document.body).backgroundColor,
      cardBg: c ? getComputedStyle(c).backgroundColor : '',
      tileBg: t ? getComputedStyle(t).backgroundColor : '',
      memStop: stop ? getComputedStyle(stop).stopColor : ''
    };
  })()`)
const snapLight = await readThemeSnap()
const switchThemeTo = async (name: 'dark' | 'tokyo' | 'solarized') => {
  const th = THEMES[name]
  await evaluate(`(() => {
    const de = document.documentElement;
    de.classList.remove('light', 'dark');
    de.classList.add(${JSON.stringify(th.light ? 'light' : 'dark')});
    de.setAttribute('style', ${JSON.stringify(th.vars + ';' + FONTS)});
    window.__emitHost('theme', { colorScheme: ${JSON.stringify(th.light ? 'light' : 'dark')} });
  })()`)
  await sleep(100)
  return readThemeSnap()
}
const snapDark = await switchThemeTo('dark')
const snapTokyo = await switchThemeTo('tokyo')
const snapSolar = await switchThemeTo('solarized')
check(
  snapLight.bg !== snapDark.bg && snapDark.bg === 'rgb(10, 10, 10)' && snapDark.cardBg !== snapDark.bg,
  `dynamic light -> dark switch updates canvas & elevated card (${snapDark.bg} / ${snapDark.cardBg})`
)
check(
  snapTokyo.bg === 'rgb(26, 27, 38)' && snapTokyo.cardBg !== snapTokyo.bg && snapTokyo.tileBg !== snapTokyo.cardBg,
  `dynamic dark -> tokyo switch updates surfaces even when --card === --background (${snapTokyo.bg} / ${snapTokyo.cardBg} / ${snapTokyo.tileBg})`
)
check(
  snapSolar.bg !== snapLight.bg && snapSolar.cardBg !== snapSolar.bg && snapSolar.memStop !== snapDark.memStop,
  `dynamic tokyo -> solarized switch updates warm surfaces and SVG gradient stop-color (${snapSolar.memStop} vs ${snapDark.memStop})`
)

// 9. Footer desktop star vs Web plain text + real sandbox="allow-scripts" strict CSP srcdoc
await open({ locale: 'en-US', runtime: 'desktop', theme: 'dark', snap: snaps[1] }, 360)
await click('.dm-star')
await sleep(100)
const opened = await evaluate<unknown[]>(`window.__calls.filter((c) => c.name === 'openExternal').map((c) => c.input)`)
check(opened.length === 1 && opened[0] === 'https://github.com/uiuing/orca-device-monitor', 'desktop star opens repo externally')

// 10. Stage 2: 32-host incremental card patching, drawer stability under status jitter, multi-GPU detail, config export/import
{
  const snap32 = JSON.parse(JSON.stringify(snaps[32])) as Snapshot
  await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: snap32 }, 420, 900, 1)
  await evaluate(`(() => {
    window.__cardRefs = {};
    for (const el of document.querySelectorAll('#dm-ov .dm-card')) {
      window.__cardRefs[el.dataset.id] = el;
    }
  })()`)
  const targetHost = JSON.parse(JSON.stringify(snap32.hosts.find((h) => h.id === 'ssh:k8s-node-03')!))
  targetHost.metrics.cpu = 77
  await evaluate(`window.__emit('devmon.delta', {
    seq: 201,
    hosts: [${JSON.stringify(targetHost)}],
    points: {},
    removed: [],
    power: ${JSON.stringify(snap32.power)},
    cadence: ${JSON.stringify(snap32.cadence)},
    focusId: ${JSON.stringify(snap32.focusId)},
    trackedId: ${JSON.stringify(snap32.trackedId)},
    ledger: [],
    locale: 'zh-CN'
  })`)
  await sleep(80)
  const inc = await evaluate<{ total: number; preserved: number; targetReplaced: boolean; targetCpu: string }>(`(() => {
    const cards = Array.from(document.querySelectorAll('#dm-ov .dm-card'));
    let preserved = 0;
    let targetReplaced = false;
    let targetCpu = '';
    for (const el of cards) {
      const id = el.dataset.id;
      if (id === 'ssh:k8s-node-03') {
        targetReplaced = window.__cardRefs[id] !== el;
        targetCpu = (el.querySelector('[data-spark-val="ssh:k8s-node-03:cpu"]') || {}).textContent || '';
      } else if (window.__cardRefs[id] === el) {
        preserved++;
      }
    }
    return { total: cards.length, preserved, targetReplaced, targetCpu };
  })()`)
  check(
    inc.total === 32 && inc.targetReplaced && inc.preserved === 31 && inc.targetCpu.includes('77%'),
    `32-host incremental patch updates only 1 changed card (preserved=${inc.preserved}/31, cpu=${inc.targetCpu})`
  )

  // Open Settings drawer, focus alias input inside #dm-hl, then flip a remote host status -> drawer & input survive untouched
  await click('.dm-top [data-act="drawer"]')
  await sleep(220)
  await evaluate(`(() => {
    window.__drawerRef = document.querySelector('#dm-drawer');
    const inp = document.querySelector('#dm-hl input[data-host-alias="local"]');
    if (inp) { inp.focus(); inp.value = 'MyMacTyping'; }
    window.__aliasInputRef = inp;
  })()`)
  const jitterHost = JSON.parse(JSON.stringify(snap32.hosts.find((h) => h.id === 'ssh:k8s-node-04')!))
  jitterHost.status = 'probing'
  await evaluate(`window.__emit('devmon.delta', {
    seq: 202,
    hosts: [${JSON.stringify(jitterHost)}],
    points: {},
    removed: [],
    power: ${JSON.stringify(snap32.power)},
    cadence: ${JSON.stringify(snap32.cadence)},
    focusId: ${JSON.stringify(snap32.focusId)},
    trackedId: ${JSON.stringify(snap32.trackedId)},
    ledger: [],
    locale: 'zh-CN'
  })`)
  await sleep(90)
  const dwStay = await evaluate<{ sameDrawer: boolean; sameInput: boolean; val: string; hasExport: boolean; hasImport: boolean }>(`({
    sameDrawer: document.querySelector('#dm-drawer') === window.__drawerRef,
    sameInput: document.activeElement === window.__aliasInputRef,
    val: (document.querySelector('#dm-hl input[data-host-alias="local"]') || {}).value || '',
    hasExport: !!document.querySelector('#dm-drawer [data-act="cfg-export"]'),
    hasImport: !!document.querySelector('#dm-drawer [data-act="cfg-import"]')
  })`)
  check(
    dwStay.sameDrawer && dwStay.sameInput && dwStay.val === 'MyMacTyping' && dwStay.hasExport && dwStay.hasImport,
    `background host status jitter does not destroy open Settings drawer or active input (sameDrawer=${dwStay.sameDrawer}, sameInput=${dwStay.sameInput}, val=${dwStay.val})`
  )

  // Multi-GPU Detail breakdown card
  const mgpuSnap = JSON.parse(JSON.stringify(snaps[5])) as Snapshot
  const gpuHost = mgpuSnap.hosts.find((h) => h.id === 'ssh:gpu-train-01')!
  gpuHost.metrics!.gpu = {
    kind: 'nvidia',
    name: '2× RTX 4090',
    util: 86,
    vramUsedMiB: 32768,
    vramTotalMiB: 49152,
    powerW: 540,
    powerMaxW: 900,
    tempC: 72,
    gpus: [
      { name: 'RTX 4090', util: 86, vramUsedMiB: 20480, vramTotalMiB: 24576, powerW: 310, powerMaxW: 450, tempC: 72 },
      { name: 'RTX 4090', util: 42, vramUsedMiB: 12288, vramTotalMiB: 24576, powerW: 230, powerMaxW: 450, tempC: 61 }
    ]
  }
  await open({ locale: 'zh-CN', runtime: 'desktop', theme: 'dark', snap: mgpuSnap }, 420, 900, 1)
  await click('.dm-card[data-id="ssh:gpu-train-01"]')
  await sleep(120)
  const mgpu = await evaluate<{ rows: number; text: string }>(`({
    rows: document.querySelectorAll('.dm-dcard[data-k="gpu"] .dm-mgpu-r').length,
    text: (document.querySelector('.dm-dcard[data-k="gpu"] .dm-mgpu') || {}).textContent || ''
  })`)
  check(
    mgpu.rows === 2 && mgpu.text.includes('#0') && mgpu.text.includes('#1') && mgpu.text.includes('72°C') && mgpu.text.includes('61°C'),
    `multi-GPU Detail card renders per-GPU rows cleanly (rows=${mgpu.rows}, text=${mgpu.text})`
  )
}

await send('Page.navigate', { url: 'about:blank' })
await sleep(200)
const html = readFileSync(panelPath, 'utf8')
const STRICT_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
const sandboxSnap = JSON.parse(JSON.stringify(snaps[1])) as Snapshot
sandboxSnap.statusBarSupported = false
const sandboxPrelude = `<meta http-equiv="Content-Security-Policy" content="${STRICT_CSP}"><script>
${mockScript({ locale: 'en-US', runtime: 'web', theme: 'dark', snap: sandboxSnap })}
window.addEventListener('load', () => {
  setTimeout(() => {
    window.parent.postMessage({
      kind: 'sandbox-probe',
      origin: String(location.origin),
      panel: !!document.querySelector('#dm #dm-ov'),
      lang: document.documentElement.lang,
      repo: (document.querySelector('.dm-repo') || {}).textContent || null
    }, '*');
  }, 400);
});
</script>`
const sandboxDoc = html.replace('<head>', '<head>\n' + sandboxPrelude)
const srcdoc = await evaluate<{ origin: string; panel: boolean; lang: string; repo: string | null }>(`new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('sandbox frame timeout')), 8000);
  window.addEventListener('message', (ev) => {
    if (ev.data && ev.data.kind === 'sandbox-probe') {
      clearTimeout(timer);
      resolve(ev.data);
    }
  });
  const f = document.createElement('iframe');
  f.setAttribute('sandbox', 'allow-scripts');
  f.style.cssText = 'width:360px;height:800px;border:0';
  f.srcdoc = ${JSON.stringify(sandboxDoc)};
  document.body.appendChild(f);
})`)
check(
  srcdoc.panel && srcdoc.origin === 'null' && srcdoc.lang === 'en-US' && srcdoc.repo === 'github.com/uiuing/orca-device-monitor',
  `sandbox="allow-scripts" + strict CSP srcdoc frame renders cleanly`
)

await sleep(200)
check(consoleErrors.length === 0, `console errors: ${consoleErrors.slice(0, 5).join(' | ')}`)
check(pageErrors.length === 0, `page errors: ${pageErrors.slice(0, 5).join(' | ')}`)
check(external.length === 0, `external requests: ${external.slice(0, 5).join(' | ')}`)

report.checks = checks
report.failures = failures
report.consoleErrors = consoleErrors.length
report.pageErrors = pageErrors.length
report.externalRequests = external.length
report.seconds = Math.round((Date.now() - t0) / 1000)
report.screenshots = process.env.KEEP_SHOTS ? shots : 'deleted'
console.log(JSON.stringify(report, null, 1))

ws.close()
chrome.kill('SIGKILL')
await sleep(300)
if (process.env.KEEP_SHOTS) rmSync(join(work, 'profile'), { recursive: true, force: true })
else rmSync(work, { recursive: true, force: true })
process.exit(failures.length ? 1 : 0)
