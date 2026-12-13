// Status bar item (single right-aligned slot), Orca limits (text ≤ 64, tooltip ≤ 256),
// colon hierarchy, parenthesized temperatures, quiet-by-default threshold alerts (`alerts.enabled: false`),
// opt-in auto thermal & disk ≥90% alerts, zero text thermal ladders, tracking modes,
// and devmon.prefs.v6 normalization + v5/v4/v3/v2/v1 migration.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { HOTTEST_COOLDOWN_MS, pickTarget, statusItems, STATUS_ITEM_IDS, summary, TEXT_MAX, TIP_MAX, tooltip, type StatusContext } from '../src/shared/statusbar.ts'
import { customHostId, defaultPrefs, migratePrefsToV6, normalizePrefs, PREFS_KEY, setPath, validSshHost, type Prefs } from '../src/shared/prefs.ts'
import { activeAgents, aliasOf, attention, batterySev, hostMatches, hostOverrideOf, hostSevs, hostWorst, pressure, railCap, railHosts, sevOf, tempSevOf, thermalNorm, thermalSev, visibleHosts } from '../src/shared/health.ts'
import { jsLen, middleEllipsis } from '../src/shared/format.ts'
import { cadenceAc, GIB, host, metrics, powerAc } from './helpers.ts'
import type { HostView } from '../src/shared/types.ts'

const ICONS = new Set(['activity', 'gauge', 'zap', 'database', 'cloud', 'terminal', 'bot', 'warning', 'error', 'refresh'])
const TONES = new Set(['neutral', 'accent', 'success', 'warning', 'danger'])
const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))

const ctx = (over: Partial<StatusContext> = {}): StatusContext => ({
  prefs: defaultPrefs(),
  locale: 'zh-CN',
  hosts: [],
  focusId: 'local',
  cadence: cadenceAc,
  power: powerAc,
  now: 1_700_000_060_000,
  ...over
})

function hot(id: string, cpu: number): HostView {
  return host(id, { metrics: metrics({ cpu }) })
}

const longName = 'kubernetes-production-node-with-a-very-long-hostname-0005'
const busy = host(`ssh:${longName}`, {
  metrics: metrics({
    cpu: 97,
    mem: { totalBytes: 256 * GIB, usedBytes: 250 * GIB, cacheBytes: 0, swapTotalBytes: 8 * GIB, swapUsedBytes: 8 * GIB, quota: null },
    temps: [
      { src: 'cpu', label: 'k10temp Tctl', c: 99 },
      { src: 'gpu', label: 'nvidia', c: 91 },
      { src: 'disk', label: 'nvme Composite', c: 71 }
    ],
    gpu: { kind: 'nvidia', name: 'H100', util: 100, vramUsedMiB: 79000, vramTotalMiB: 81000, tempC: 91 },
    disks: [{ mount: '/var/lib/a-very-long-mount-point-name-for-container-images', fs: 'ext4', dev: 'sda1', sizeBytes: 100 * GIB, usedBytes: 99 * GIB, availBytes: GIB }]
  }),
  agents: Array.from({ length: 12 }, (_, i) => ({ terminalId: `t${i}`, title: `agent ${i}`, agent: 'claude', state: 'working' as const, since: 0, workspaceId: 'w', workspaceName: 'w', branch: null }))
})

function checkLimits(items: ReturnType<typeof statusItems>): void {
  for (const it of items) {
    assert.ok(STATUS_ITEM_IDS.includes(it.id), it.id)
    assert.ok(manifest.contributes.statusBarItems.some((s: { id: string }) => s.id === it.id), `${it.id} declared in the manifest`)
    assert.ok(jsLen(it.text) <= TEXT_MAX, `text ${jsLen(it.text)}: ${it.text}`)
    assert.ok(jsLen(it.tooltip) <= TIP_MAX, `tooltip ${jsLen(it.tooltip)}`)
    assert.ok(it.text.length > 0)
    assert.ok(ICONS.has(it.icon), it.icon)
    assert.ok(TONES.has(it.tone), it.tone)
    assert.doesNotMatch(it.text, /正常|Normal/)
    assert.doesNotMatch(it.tooltip, /正常|Normal/)
  }
}

test('quiet default (alerts.enabled=false): status bar strictly follows checked fields with neutral tone even at 95°C / 95% disk', () => {
  assert.deepEqual(STATUS_ITEM_IDS, ['devmon-summary'])
  const d = defaultPrefs()
  assert.equal(d.alerts.enabled, false, 'threshold alerts are off by default in v6')
  assert.equal(d.statusBar.fields.temp, false, 'CPU temp is off by default in status bar')
  assert.equal(d.statusBar.fields.disk, false, 'disk is off by default in status bar')
  assert.equal(d.statusBar.fields.gpu, false, 'gpu is off by default')
  assert.equal(d.statusBar.fields.gpuTemp, false, 'gpuTemp is off by default')
  assert.equal(d.metrics.disk, true, 'panel metrics.disk is on by default')

  // Extreme readings: CPU 96% @ 95°C, Mem 94%, Disk 95% @ 71°C, GPU 98% @ 91°C, Battery 46°C
  const extreme = host('local', {
    name: 'MacPro',
    metrics: metrics({
      cpu: 96,
      mem: { totalBytes: 64 * GIB, usedBytes: 60.16 * GIB, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
      disks: [{ mount: '/', fs: 'apfs', dev: 'Macintosh HD', sizeBytes: 1000 * GIB, usedBytes: 950 * GIB, availBytes: 50 * GIB }],
      gpu: { kind: 'apple', name: 'M3 Max GPU', util: 98, tempC: 91 },
      temps: [
        { src: 'cpu', label: 'PMU tdie1', c: 95 },
        { src: 'gpu', label: 'GPU SMC Tg05', c: 91 },
        { src: 'disk', label: 'NAND CH0 temp', c: 71 },
        { src: 'battery', label: 'BAT0 temp', c: 46 }
      ]
    })
  })
  const [zhQuiet] = statusItems(ctx({ locale: 'zh-CN' }), extreme)
  assert.equal(zhQuiet.text, 'MacPro: CPU 96% · 内存 94%')
  assert.equal(zhQuiet.tone, 'neutral', 'default alerts.enabled=false keeps neutral tone')
  assert.equal(zhQuiet.icon, 'activity', 'default alerts.enabled=false keeps regular activity icon')
  assert.doesNotMatch(zhQuiet.text, /95°C|91°C|71°C|46°C|磁盘|电池|GPU/)
  assert.match(zhQuiet.tooltip, /CPU 95°C/, 'tooltip retains real CPU temp reading')
  assert.match(zhQuiet.tooltip, /GPU 91°C/, 'tooltip retains real GPU temp reading')
  assert.match(zhQuiet.tooltip, /磁盘 71°C/, 'tooltip retains real Disk temp reading')
  checkLimits([zhQuiet])

  const [enQuiet] = statusItems(ctx({ locale: 'en-US' }), extreme)
  assert.equal(enQuiet.text, 'MacPro: CPU 96% · Mem 94%')
  assert.equal(enQuiet.tone, 'neutral')
  assert.equal(enQuiet.icon, 'activity')
  checkLimits([enQuiet])

  // Even when temp & disk fields are explicitly checked, alerts.enabled=false keeps neutral tone & regular icon
  let quietChecked = setPath(d, 'statusBar.fields.temp', true)
  quietChecked = setPath(quietChecked, 'statusBar.fields.disk', true)
  const [zhCheckedQuiet] = statusItems(ctx({ prefs: quietChecked, locale: 'zh-CN' }), extreme)
  assert.equal(zhCheckedQuiet.text, 'MacPro: CPU 96% (95°C) · 内存 94% · 磁盘 95%')
  assert.equal(zhCheckedQuiet.tone, 'neutral')
  assert.equal(zhCheckedQuiet.icon, 'activity')
  checkLimits([zhCheckedQuiet])

  // Basic mode with high memory stays calm cloud + neutral when alerts.enabled=false
  const hotBasic = host('runtime:gpu-box', {
    kind: 'paired',
    status: 'basic',
    metrics: metrics({ cpu: null, mem: { totalBytes: 64 * GIB, usedBytes: 62 * GIB, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null }, load: [18.5, 16.0, 14.0], temps: [], disks: [] })
  })
  const [basicQuiet] = statusItems(ctx({ locale: 'zh-CN' }), hotBasic)
  assert.equal(basicQuiet.tone, 'neutral')
  assert.equal(basicQuiet.icon, 'cloud')
  checkLimits([basicQuiet])

  // Online hosts do not enter attention() when alerts.enabled=false; offline/auth still do
  const off = host('ssh:down-1', { status: 'offline', metrics: null })
  const auth = host('ssh:down-2', { status: 'auth', metrics: null })
  assert.equal(hostWorst(d, extreme), 'ok')
  assert.deepEqual(hostSevs(d, extreme), { mem: 'ok', cpu: 'ok', disk: 'ok', temp: 'ok' })
  assert.equal(sevOf(d, 'cpu', 99), 'ok')
  assert.equal(tempSevOf('cpu', 99, d), 'ok')
  assert.equal(batterySev(5, d), 'ok')
  assert.deepEqual(
    attention(d, [extreme, hotBasic, off, auth]).map((h) => h.id),
    ['ssh:down-1', 'ssh:down-2']
  )

  // Enabling alerts.enabled=true restores attention grouping & threshold severity
  const alertsOn = setPath(d, 'alerts.enabled', true)
  assert.equal(hostWorst(alertsOn, extreme), 'crit')
  assert.equal(sevOf(alertsOn, 'cpu', 99), 'crit')
  assert.equal(tempSevOf('cpu', 99, alertsOn), 'crit')
  assert.equal(batterySev(5, alertsOn), 'crit')
  assert.ok(attention(alertsOn, [extreme, hotBasic, off, auth]).some((h) => h.id === 'local'))
})

test('alerts.enabled=true: restores colon hierarchy, parenthesized temps & auto-alerts', () => {
  const alertsOn = setPath(defaultPrefs(), 'alerts.enabled', true)

  // Calm host: disk at 89% (<90%) and CPU at 45°C (<80°C) stay hidden under default fields
  const mac89 = host('local', {
    name: 'MacPro',
    metrics: metrics({
      cpu: 7,
      mem: { totalBytes: 48 * GIB, usedBytes: 27 * GIB, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
      disks: [{ mount: '/', fs: 'apfs', dev: 'Macintosh HD', sizeBytes: 971 * GIB, usedBytes: 864 * GIB, availBytes: 107 * GIB }],
      gpu: { kind: 'apple', name: 'M3 Max GPU', util: 18, tempC: 42 },
      temps: [
        { src: 'cpu', label: 'PMU tdie1', c: 45 },
        { src: 'gpu', label: 'GPU SMC Tg05', c: 42 },
        { src: 'disk', label: 'NAND CH0 temp', c: 33 }
      ]
    })
  })
  const [zh89] = statusItems(ctx({ prefs: alertsOn, locale: 'zh-CN' }), mac89)
  assert.equal(zh89.id, 'devmon-summary')
  assert.equal(zh89.text, 'MacPro: CPU 7% · 内存 56%')
  assert.equal(zh89.tone, 'neutral', 'calm temps and 89% disk stay minimal')
  checkLimits([zh89])

  const [en89] = statusItems(ctx({ prefs: alertsOn, locale: 'en-US' }), mac89)
  assert.equal(en89.text, 'MacPro: CPU 7% · Mem 56%')
  checkLimits([en89])

  // High CPU temp (>=80°C warn) auto-surfaces parenthesized temp even when statusBar.fields.temp is false
  const hotCpu = host('local', {
    name: 'Ubuntu',
    metrics: metrics({
      cpu: 3,
      mem: { totalBytes: 64 * GIB, usedBytes: 6.4 * GIB, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
      temps: [{ src: 'cpu', label: 'coretemp Package id 0', c: 84 }]
    })
  })
  const [zhHotCpu] = statusItems(ctx({ prefs: alertsOn, locale: 'zh-CN' }), hotCpu)
  assert.equal(zhHotCpu.text, 'Ubuntu: CPU 3% (84°C) · 内存 10%')
  assert.equal(zhHotCpu.tone, 'warning')
  assert.equal(zhHotCpu.icon, 'warning')
  checkLimits([zhHotCpu])

  // High GPU temp (>=80°C warn) auto-surfaces even when gpu and gpuTemp are false
  const hotGpuOnly = host('local', {
    name: 'Ubuntu',
    metrics: metrics({
      cpu: 10,
      mem: { totalBytes: 64 * GIB, usedBytes: 12.8 * GIB, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
      gpu: { kind: 'intel', name: 'Intel GPU', util: 25, freqMhz: 2250, tempC: 85 },
      temps: [{ src: 'cpu', label: 'coretemp Package id 0', c: 55 }, { src: 'gpu', label: 'i915', c: 85 }]
    })
  })
  const [zhHotGpu] = statusItems(ctx({ prefs: alertsOn, locale: 'zh-CN' }), hotGpuOnly)
  assert.equal(zhHotGpu.text, 'Ubuntu: CPU 10% · 内存 20% · GPU 85°C')
  assert.equal(zhHotGpu.tone, 'warning')
  checkLimits([zhHotGpu])

  // Disk at 92% (>= 90% crit) auto-surfaces red alert even when statusBar.fields.disk is false
  const mac92 = host('local', {
    name: 'MacPro',
    metrics: metrics({
      cpu: 7,
      mem: { totalBytes: 48 * GIB, usedBytes: 27 * GIB, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
      disks: [{ mount: '/', fs: 'apfs', dev: 'Macintosh HD', sizeBytes: 1000 * GIB, usedBytes: 920 * GIB, availBytes: 80 * GIB }],
      temps: [{ src: 'cpu', label: 'PMU tdie1', c: 45 }]
    })
  })
  const [zh92] = statusItems(ctx({ prefs: alertsOn, locale: 'zh-CN' }), mac92)
  assert.equal(zh92.text, 'MacPro: CPU 7% · 内存 56% · 磁盘 92%')
  assert.equal(zh92.tone, 'danger', '>=90% disk triggers red danger alert even when disk field is off')
  assert.equal(zh92.icon, 'error')
  checkLimits([zh92])

  const [en92] = statusItems(ctx({ prefs: alertsOn, locale: 'en-US' }), mac92)
  assert.equal(en92.text, 'MacPro: CPU 7% · Mem 56% · Disk 92%')
  assert.equal(en92.tone, 'danger')
  checkLimits([en92])

  // Manual temp=true & disk=true show parenthesized CPU temp and 89% disk warning
  let withTempDisk = setPath(alertsOn, 'statusBar.fields.temp', true)
  withTempDisk = setPath(withTempDisk, 'statusBar.fields.disk', true)
  const [zhDiskOn] = statusItems(ctx({ prefs: withTempDisk, locale: 'zh-CN' }), mac89)
  assert.equal(zhDiskOn.text, 'MacPro: CPU 7% (45°C) · 内存 56% · 磁盘 89%')
  assert.equal(zhDiskOn.tone, 'warning')
  checkLimits([zhDiskOn])

  // Independent CPU temp vs GPU temp formatting combinations
  let bothGpu = setPath(alertsOn, 'statusBar.fields.temp', true)
  bothGpu = setPath(bothGpu, 'statusBar.fields.gpu', true)
  bothGpu = setPath(bothGpu, 'statusBar.fields.gpuTemp', true)
  const [zhBothGpu] = statusItems(ctx({ prefs: bothGpu, locale: 'zh-CN' }), mac89)
  assert.equal(zhBothGpu.text, 'MacPro: CPU 7% (45°C) · 内存 56% · GPU 18% (42°C)')
  checkLimits([zhBothGpu])

  // gpu=true, gpuTemp=false -> shows GPU util without calm GPU temp
  const gpuOnlyUtil = setPath(alertsOn, 'statusBar.fields.gpu', true)
  const [zhGpuUtil] = statusItems(ctx({ prefs: gpuOnlyUtil, locale: 'zh-CN' }), mac89)
  assert.equal(zhGpuUtil.text, 'MacPro: CPU 7% · 内存 56% · GPU 18%')
  checkLimits([zhGpuUtil])

  // gpu=false, gpuTemp=true -> degrades cleanly to GPU 42°C without bare parentheses
  const gpuOnlyTemp = setPath(alertsOn, 'statusBar.fields.gpuTemp', true)
  const [zhGpuTemp] = statusItems(ctx({ prefs: gpuOnlyTemp, locale: 'zh-CN' }), mac89)
  assert.equal(zhGpuTemp.text, 'MacPro: CPU 7% · 内存 56% · GPU 42°C')
  checkLimits([zhGpuTemp])

  // cpu=false, temp=true -> degrades cleanly to CPU 45°C without bare parentheses
  let cpuOnlyTemp = setPath(alertsOn, 'statusBar.fields.cpu', false)
  cpuOnlyTemp = setPath(cpuOnlyTemp, 'statusBar.fields.temp', true)
  const [zhCpuTemp] = statusItems(ctx({ prefs: cpuOnlyTemp, locale: 'zh-CN' }), mac89)
  assert.equal(zhCpuTemp.text, 'MacPro: CPU 45°C · 内存 56%')
  checkLimits([zhCpuTemp])

  // Without numeric temperature sensor: omits temperature cleanly even if temp=true, never prints 正常/Normal
  const macNoTemp = host('local', {
    name: 'MacPro',
    metrics: metrics({
      cpu: 12,
      mem: { totalBytes: 48 * GIB, usedBytes: 28 * GIB, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
      disks: [{ mount: '/', fs: 'apfs', dev: 'Macintosh HD', sizeBytes: 971 * GIB, usedBytes: 400 * GIB, availBytes: 571 * GIB }],
      temps: []
    })
  })
  const [noTempZh] = statusItems(ctx({ prefs: setPath(alertsOn, 'statusBar.fields.temp', true), locale: 'zh-CN' }), macNoTemp)
  assert.equal(noTempZh.text, 'MacPro: CPU 12% · 内存 58%')
  checkLimits([noTempZh])

  for (const locale of ['zh-CN', 'en-US'] as const) {
    let prefs = alertsOn
    for (const f of ['hostName', 'cpu', 'memory', 'disk', 'temp', 'gpu', 'gpuTemp']) prefs = setPath(prefs, `statusBar.fields.${f}`, true)
    const items = statusItems(ctx({ prefs, locale }), busy)
    assert.equal(items.length, 1)
    checkLimits(items)
  }
})

test('single item (alerts.enabled=true): per-component thermal alerts (cpu/gpu/disk/battery) are preserved under 64-char budget', () => {
  let prefs = setPath(defaultPrefs(), 'alerts.enabled', true)
  prefs = setPath(prefs, 'statusBar.fields.gpu', true)
  const s = summary(ctx({ prefs }), busy)
  assert.ok(jsLen(s.text) <= TEXT_MAX)
  assert.equal(s.sev, 'crit')
  assert.match(s.text, /CPU 97% \(99°C\)/)
  assert.match(s.text, /内存 98%/)
  assert.match(s.text, /磁盘 99% \(71°C\)/)
  assert.match(s.text, /GPU 100% \(91°C\)/)
  const tip = tooltip(ctx({ prefs }), busy)
  assert.match(tip, /CPU 99°C/)
  assert.match(tip, /GPU 91°C/)
  assert.match(tip, /磁盘 71°C/)

  // Battery thermal alert (46°C >= 45°C crit) surfaces even when CPU/Mem/Disk are calm
  const hotBat = host('local', {
    name: 'Laptop',
    metrics: metrics({
      cpu: 10,
      temps: [{ src: 'cpu', label: 'coretemp Package id 0', c: 45 }, { src: 'battery', label: 'BAT0 temp', c: 46 }]
    })
  })
  const [batItem] = statusItems(ctx({ prefs: setPath(defaultPrefs(), 'alerts.enabled', true), locale: 'zh-CN' }), hotBat)
  assert.equal(batItem.tone, 'danger')
  assert.match(batItem.text, /电池 46°C/)
  checkLimits([batItem])
})

test('single item (alerts.enabled=true): emoji alias with multiple critical alerts preserves all alerts within UTF-16 budget', () => {
  let prefs = setPath(defaultPrefs(), 'alerts.enabled', true)
  prefs = setPath(prefs, 'statusBar.fields.gpu', true)
  const emojiHost = host('ssh:emoji-box', {
    name: '🔥🚀⚡🌟💻🖥️📱🔋-prod-cluster-node-01',
    metrics: metrics({
      cpu: 96,
      mem: { totalBytes: 64 * GIB, usedBytes: 62 * GIB, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
      temps: [{ src: 'cpu', label: 'k10temp', c: 94 }],
      gpu: { kind: 'nvidia', name: 'RTX 4090', util: 88 },
      disks: [{ mount: '/', fs: 'ext4', dev: 'sda1', sizeBytes: 100 * GIB, usedBytes: 95 * GIB, availBytes: 5 * GIB }]
    })
  })
  const s = summary(ctx({ prefs, locale: 'zh-CN' }), emojiHost)
  assert.ok(jsLen(s.text) <= TEXT_MAX, `utf16 length ${jsLen(s.text)}: ${s.text}`)
  assert.match(s.text, /CPU 96% \(94°C\)/)
  assert.match(s.text, /内存 97%/)
  assert.match(s.text, /磁盘 95%/)
})

test('device names up to 16 characters show in full and longer ones keep head and tail', () => {
  const textFor = (name: string, over: Partial<HostView> = {}) => statusItems(ctx({ locale: 'en-US' }), host('ssh:box', { name, ...over }))[0].text
  for (const name of ['Mac Studio', 'Ubuntu Server', 'MacBook Pro 16', 'sixteen-chars-ok']) {
    assert.equal(textFor(name), `${name}: CPU 20% · Mem 38%`)
  }
  const long = 'render-farm-worker-node1'
  assert.equal(long.length, 24)
  assert.equal(textFor(long), 'render-farm-…de1: CPU 20% · Mem 38%')
  assert.equal('render-farm-…de1'.length, 16)
  assert.equal(textFor('Ubuntu Server', { status: 'auth', metrics: null }), 'Ubuntu Server: SSH auth failed')
  assert.equal(textFor('Ubuntu Server', { status: 'probing', metrics: null }), 'Ubuntu Server: probing')
})

test('a tight budget shortens the device name from 16 to 12 to 8 characters before any reading is dropped', () => {
  let prefs = defaultPrefs()
  for (const f of ['disk', 'temp', 'gpu', 'gpuTemp']) prefs = setPath(prefs, `statusBar.fields.${f}`, true)
  const textFor = (cpu: number, gpu: number) =>
    statusItems(
      ctx({ prefs, locale: 'zh-CN' }),
      host('ssh:box', {
        name: 'render-farm-worker-node1',
        metrics: metrics({
          cpu,
          gpu: { kind: 'nvidia', name: 'RTX 4090', util: gpu, tempC: 42 },
          temps: [{ src: 'cpu', label: 'k10temp Tctl', c: 45 }, { src: 'gpu', label: 'RTX 4090', c: 42 }]
        })
      })
    )[0].text
  assert.equal(textFor(7, 8), 'render-f…de1: CPU 7% (45°C) · 内存 38% · GPU 8% (42°C) · 磁盘 40%')
  assert.equal(textFor(100, 100), 'rend…de1: CPU 100% (45°C) · 内存 38% · GPU 100% (42°C) · 磁盘 40%')
  assert.ok(jsLen(textFor(100, 100)) <= TEXT_MAX)
})

test('every simultaneous alert survives the 64-unit budget in both locales', () => {
  let prefs = setPath(defaultPrefs(), 'alerts.enabled', true)
  for (const f of ['disk', 'temp', 'gpu', 'gpuTemp']) prefs = setPath(prefs, `statusBar.fields.${f}`, true)
  for (const [load, deg] of [[97, 95], [100, 100]]) {
    const all = host('ssh:box', {
      name: 'render-farm-worker-node1',
      metrics: metrics({
        cpu: load,
        mem: { totalBytes: 100 * GIB, usedBytes: load * GIB, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
        gpu: { kind: 'nvidia', name: 'RTX 4090', util: load, tempC: deg },
        disks: [{ mount: '/', fs: 'ext4', dev: 'sda1', sizeBytes: 100 * GIB, usedBytes: load * GIB, availBytes: (100 - load) * GIB }],
        temps: [
          { src: 'cpu', label: 'k10temp Tctl', c: deg },
          { src: 'gpu', label: 'RTX 4090', c: deg },
          { src: 'disk', label: 'nvme Composite', c: deg },
          { src: 'battery', label: 'BAT0 temp', c: 46 }
        ]
      })
    })
    for (const unit of ['C', 'F'] as const) {
      for (const locale of ['zh-CN', 'en-US'] as const) {
        const [item] = statusItems(ctx({ prefs: setPath(prefs, 'display.tempUnit', unit), locale }), all)
        checkLimits([item])
        assert.equal(item.tone, 'danger')
        assert.doesNotMatch(item.text, /…/)
        assert.equal(item.text.match(new RegExp(`${load}%`, 'g'))?.length, 4, item.text)
        assert.equal(item.text.match(/\d+°[CF]/g)?.length, 4, item.text)
        assert.match(item.text, unit === 'C' ? /(电池|Bat) 46°C$/ : /(电池|Bat) 115°F$/)
      }
    }

    // Four alerts leave room for a shortened name
    const { battery: _battery, ...rest } = all.metrics!
    const four = { ...all, metrics: { ...rest, battery: null, temps: [{ src: 'cpu' as const, label: 'k10temp Tctl', c: deg }] } }
    const [item] = statusItems(ctx({ prefs: setPath(prefs, 'statusBar.fields.gpuTemp', false), locale: 'en-US' }), four)
    checkLimits([item])
    assert.match(item.text, /^rend.*…de1: CPU/)
  }
})

test('tooltip uses inline separator, stays ≤256 chars, retains real readings when quiet and promotes alerts when enabled', () => {
  const tipQuiet = tooltip(ctx({ locale: 'en-US' }), busy)
  assert.ok(jsLen(tipQuiet) <= TIP_MAX)
  assert.doesNotMatch(tipQuiet, /[\r\n]/, 'tooltip stays single-line')
  assert.ok(tipQuiet.includes(' | '))
  assert.match(tipQuiet, /^kubernetes-production/)
  assert.match(tipQuiet, /CPU: 97%/)
  assert.match(tipQuiet, /RAM: /)
  assert.match(tipQuiet, /CPU 99°C/)

  const tipAlert = tooltip(ctx({ prefs: setPath(defaultPrefs(), 'alerts.enabled', true), locale: 'en-US' }), busy)
  assert.ok(jsLen(tipAlert) <= TIP_MAX)
  assert.match(tipAlert, /CPU: 97%/)
  assert.match(tipAlert, /RAM: /)
  assert.match(tipAlert, /Disk: /)
})

test('down hosts: offline and auth failures are danger with a reason', () => {
  const off = host('ssh:edge', { status: 'offline', lastSeen: 1_700_000_000_000, metrics: null, error: 'ssh: connect to host edge port 22: Connection timed out' })
  const [o] = statusItems(ctx({ locale: 'en-US' }), off)
  assert.equal(o.tone, 'danger')
  assert.equal(o.icon, 'error')
  assert.equal(o.text, 'edge: Offline (1m ago)')
  const auth = host('ssh:dev', { status: 'auth', metrics: null })
  const [a] = statusItems(ctx({ locale: 'zh-CN' }), auth)
  assert.equal(a.tone, 'danger')
  assert.equal(a.text, 'dev: SSH 鉴权失败')
  checkLimits([o, a])
})

test('basic mode shows memory and load, never a CPU number', () => {
  const b = host('runtime:gpu-box', { kind: 'paired', status: 'basic', metrics: metrics({ cpu: null, load: [7.5, 7.5, 7.5], temps: [], disks: [] }) })
  const [s] = statusItems(ctx({ locale: 'en-US' }), b)
  assert.match(s.text, /^gpu-box\(Basic\): Mem 38% · Load 7\.50$/)
  assert.equal(s.icon, 'cloud')
})

test('disabled status bar or no host hides every item', () => {
  assert.deepEqual(statusItems(ctx({ prefs: setPath(defaultPrefs(), 'statusBar.enabled', false) }), busy), [])
  assert.deepEqual(statusItems(ctx(), null), [])
})

test('activeAgents strictly filters to working / waiting / blocked and excludes done', () => {
  const h = host('local', {
    agents: [
      { terminalId: 't1', title: 'a', agent: 'Claude', state: 'working', since: 0, workspaceId: 'w1', workspaceName: 'w1', branch: 'main' },
      { terminalId: 't2', title: 'b', agent: 'Codex', state: 'waiting', since: 0, workspaceId: 'w2', workspaceName: 'w2', branch: null },
      { terminalId: 't3', title: 'c', agent: 'Gemini', state: 'blocked', since: 0, workspaceId: 'w3', workspaceName: 'w3', branch: null },
      { terminalId: 't4', title: 'd', agent: 'Idle', state: 'done', since: 0, workspaceId: 'w4', workspaceName: 'w4', branch: null }
    ]
  })
  assert.deepEqual(activeAgents(h).map((a) => a.terminalId), ['t1', 't2', 't3'])
})

test('tracking: follow agent, pin a device, auto-hottest with 10-point hysteresis', () => {
  const vis = [hot('local', 20), hot('ssh:a', 50), hot('ssh:b', 55)]
  const o = { panelOpen: true, onBattery: false }
  assert.equal(pickTarget(defaultPrefs(), vis, 'ssh:a', null, o).host?.id, 'ssh:a')
  const pin = setPath(setPath(defaultPrefs(), 'statusBar.trackMode', 'pin-device'), 'statusBar.pinnedHostId', 'ssh:b')
  assert.equal(pickTarget(pin, vis, 'local', null, o).host?.id, 'ssh:b')
  const auto = setPath(defaultPrefs(), 'statusBar.trackMode', 'auto-hottest')
  const first = pickTarget(auto, vis, 'local', null, o)
  assert.equal(first.host?.id, 'ssh:b')
  const vis2 = [hot('local', 20), hot('ssh:a', 64), hot('ssh:b', 55)]
  assert.equal(pickTarget(auto, vis2, 'local', first.hottestId, o).host?.id, 'ssh:b')
  const vis3 = [hot('local', 20), hot('ssh:a', 66), hot('ssh:b', 55)]
  assert.equal(pickTarget(auto, vis3, 'local', first.hottestId, o).host?.id, 'ssh:a')
  assert.equal(pickTarget(auto, vis3, 'local', 'ssh:b', { panelOpen: false, onBattery: true }).host?.id, 'local')

  const baseT = 1_700_000_000_000
  assert.equal(
    pickTarget(auto, vis3, 'local', 'ssh:b', { panelOpen: true, onBattery: false, now: baseT + 5000, lastSwitchAt: baseT }).host?.id,
    'ssh:b'
  )
  assert.equal(
    pickTarget(auto, vis3, 'local', 'ssh:b', { panelOpen: true, onBattery: false, now: baseT + HOTTEST_COOLDOWN_MS, lastSwitchAt: baseT }).host?.id,
    'ssh:a'
  )
  const visCrit = [hot('local', 20), hot('ssh:a', 95), hot('ssh:b', 80)]
  assert.equal(
    pickTarget(setPath(auto, 'alerts.enabled', true), visCrit, 'local', 'ssh:b', { panelOpen: true, onBattery: false, now: baseT + 1000, lastSwitchAt: baseT }).host?.id,
    'ssh:a'
  )
})

test('rail: up to six all fit; larger fleets converge to 3–5 tiles by priority', () => {
  const prefs = defaultPrefs()
  const five = ['local', 'ssh:a', 'ssh:b', 'ssh:c', 'ssh:d'].map((id) => hot(id, 10))
  assert.equal(railHosts(prefs, five, 'local', null, 320).shown.length, 5)
  const fleet = Array.from({ length: 32 }, (_, i) => hot(i ? `ssh:n${String(i).padStart(2, '0')}` : 'local', 10 + i))
  fleet[20] = host('ssh:n20', { status: 'offline', metrics: null })
  assert.deepEqual([280, 320, 360, 420, 600].map(railCap), [3, 3, 4, 5, 5])
  const p2 = setPath(prefs, 'hosts.pinnedIds', ['ssh:n03'])
  const r = railHosts(p2, fleet, 'local', 'ssh:n07', 360)
  assert.deepEqual(r.shown.map((h) => h.id), ['local', 'ssh:n03', 'ssh:n07', 'ssh:n20'])
  assert.equal(r.rest.length, 28)
  const wide = railHosts(p2, fleet, 'local', 'ssh:n07', 420)
  assert.equal(wide.shown.length, 5)
  assert.ok(wide.shown.some((h) => h.id === 'ssh:n31'))
})

test('visible hosts: hidden ones drop out; pinned → focused → online → down', () => {
  const hs = ['local', 'ssh:a', 'ssh:b', 'ssh:c', 'ssh:d'].map((id) => hot(id, 1))
  hs[4] = host('ssh:d', { status: 'offline', metrics: null })
  let prefs = setPath(defaultPrefs(), 'hosts.hiddenIds', ['ssh:a'])
  prefs = setPath(prefs, 'hosts.order', ['ssh:d', 'ssh:c', 'local'])
  prefs = setPath(prefs, 'hosts.pinnedIds', ['ssh:b'])
  assert.deepEqual(visibleHosts(prefs, hs, 'local').map((h) => h.id), ['ssh:b', 'local', 'ssh:c', 'ssh:d'])
  assert.deepEqual(visibleHosts(prefs, hs, 'ssh:a').map((h) => h.id), ['ssh:b', 'ssh:c', 'local', 'ssh:d'])
  assert.equal(hostMatches(hs[1], 'Prod API', 'prod'), true)
  assert.equal(hostMatches(hs[1], 'x', 'ubuntu'), true)
})

test('devmon.prefs.v6 normalization and clean migration from v5, v4, v3, v2 and v1', () => {
  assert.equal(PREFS_KEY, 'devmon.prefs.v6')
  const d = defaultPrefs()
  assert.deepEqual(d.alerts, { enabled: false })
  assert.deepEqual(d.metrics, { disk: true, network: false, battery: false })
  assert.equal(d.view.overviewDensity, 'cards')
  assert.equal(d.display.chartWindow, '1h')
  assert.deepEqual(d.statusBar.fields, { hostName: true, cpu: true, memory: true, disk: false, temp: false, gpu: false, gpuTemp: false })

  // v5 -> v6: preserves valid user v5 settings (including runtime:... SSH binding & tempUnit) while setting alerts.enabled=false
  const migratedFromV5 = migratePrefsToV6(
    {
      power: { profile: 'eco' },
      alerts: { enabled: true },
      view: { overviewDensity: 'compact' },
      metrics: { disk: true, network: true, battery: false },
      statusBar: {
        enabled: true,
        trackMode: 'pin-device',
        pinnedHostId: 'runtime:ubuntu-1',
        fields: { hostName: true, cpu: true, memory: true, disk: false, temp: false, gpu: true, gpuTemp: false }
      },
      hosts: {
        order: ['local', 'runtime:ubuntu-1', 'custom:lab'],
        pinnedIds: ['runtime:ubuntu-1'],
        hiddenIds: ['ssh:old'],
        overrides: { 'runtime:ubuntu-1': { alias: 'Ubuntu Lab', sshHost: 'ubuntu' }, 'ssh:bad': { sshHost: '-oProxyCommand=evil' } },
        customSshHosts: [{ id: 'custom:lab', alias: 'lab', sshHost: 'pi@10.0.0.5' }]
      },
      display: { tempUnit: 'F', chartWindow: '6h' }
    },
    'v5'
  )
  assert.equal(migratedFromV5.alerts.enabled, false, 'v5 -> v6 initializes alerts.enabled to false')
  assert.equal(migratedFromV5.power.profile, 'eco', 'v5 -> v6 preserves valid v5 cadence profile')
  assert.equal(migratedFromV5.view.overviewDensity, 'compact', 'v5 -> v6 preserves valid v5 density')
  assert.deepEqual(migratedFromV5.metrics, { disk: true, network: true, battery: false })
  assert.equal(migratedFromV5.statusBar.trackMode, 'pin-device')
  assert.equal(migratedFromV5.statusBar.pinnedHostId, 'runtime:ubuntu-1')
  assert.equal(migratedFromV5.statusBar.fields.temp, false)
  assert.equal(migratedFromV5.statusBar.fields.gpuTemp, false)
  assert.equal(migratedFromV5.statusBar.fields.disk, false)
  assert.equal(migratedFromV5.statusBar.fields.gpu, true)
  assert.equal(migratedFromV5.display.tempUnit, 'F')
  assert.equal(migratedFromV5.display.chartWindow, '6h')
  assert.deepEqual(migratedFromV5.hosts.overrides, { 'runtime:ubuntu-1': { alias: 'Ubuntu Lab', sshHost: 'ubuntu' } })
  assert.deepEqual(migratedFromV5.hosts.customSshHosts, [{ id: 'custom:lab', alias: 'lab', sshHost: 'pi@10.0.0.5' }])

  // v4..v1 -> v6: preserves hosts & tempUnit, resets old defaults to v6 defaults
  const migrated = migratePrefsToV6(
    {
      power: { profile: 'realtime' },
      alerts: { enabled: true },
      view: { overviewDensity: 'compact' },
      metrics: { disk: false, network: true, battery: true },
      statusBar: {
        enabled: false,
        trackMode: 'pin-device',
        pinnedHostId: 'runtime:ubuntu-1',
        fields: { hostName: true, cpu: true, memory: true, disk: true, temp: true, gpu: true, gpuTemp: true }
      },
      hosts: {
        order: ['local', 'runtime:ubuntu-1', 'custom:lab'],
        pinnedIds: ['runtime:ubuntu-1'],
        hiddenIds: ['ssh:old'],
        overrides: { 'runtime:ubuntu-1': { alias: 'Ubuntu Lab', sshHost: 'ubuntu' }, 'ssh:bad': { sshHost: '-oProxyCommand=evil' } },
        customSshHosts: [{ id: 'custom:lab', alias: 'lab', sshHost: 'pi@10.0.0.5' }]
      },
      display: { tempUnit: 'F', chartWindow: '6h' }
    },
    'legacy'
  )

  assert.equal(migrated.alerts.enabled, false, 'legacy migration sets alerts.enabled to false')
  assert.equal(migrated.power.profile, 'smart', 'resets cadence profile to v6 default smart')
  assert.equal(migrated.view.overviewDensity, 'cards', 'resets density to cards')
  assert.deepEqual(migrated.metrics, { disk: true, network: false, battery: false }, 'resets panel metrics to v6 defaults')
  assert.equal(migrated.statusBar.enabled, true, 'resets status bar to v6 default enabled')
  assert.equal(migrated.statusBar.trackMode, 'follow-agent', 'resets trackMode to follow-agent')
  assert.equal(migrated.statusBar.pinnedHostId, 'local')
  assert.equal(migrated.statusBar.fields.disk, false)
  assert.equal(migrated.statusBar.fields.temp, false, 'resets status bar temp to default false')
  assert.equal(migrated.statusBar.fields.gpu, false)
  assert.equal(migrated.statusBar.fields.gpuTemp, false)
  assert.equal(migrated.display.tempUnit, 'F', 'preserves tempUnit')
  assert.equal(migrated.display.chartWindow, '1h', 'resets chart window to 1h')
  assert.deepEqual(migrated.hosts.order, ['local', 'runtime:ubuntu-1', 'custom:lab'])
  assert.deepEqual(migrated.hosts.pinnedIds, ['runtime:ubuntu-1'])
  assert.deepEqual(migrated.hosts.hiddenIds, ['ssh:old'])
  assert.deepEqual(migrated.hosts.overrides, { 'runtime:ubuntu-1': { alias: 'Ubuntu Lab', sshHost: 'ubuntu' } })
  assert.deepEqual(migrated.hosts.customSshHosts, [{ id: 'custom:lab', alias: 'lab', sshHost: 'pi@10.0.0.5' }])

  // Legacy runtime:<envName> override fallback for paired hosts keyed by runtime:<envId>
  const pairedHost = host('runtime:env-uuid-ubuntu', { kind: 'paired', name: 'Ubuntu' })
  const legacyPrefs = setPath(defaultPrefs(), 'hosts.overrides', {
    'runtime:Ubuntu': { alias: 'Ubuntu Lab', sshHost: 'ubuntu-ssh' }
  })
  assert.deepEqual(hostOverrideOf(legacyPrefs, pairedHost), { alias: 'Ubuntu Lab', sshHost: 'ubuntu-ssh' })
  assert.equal(aliasOf(legacyPrefs, pairedHost), 'Ubuntu Lab')
  const directPrefs = setPath(legacyPrefs, 'hosts.overrides', {
    'runtime:Ubuntu': { alias: 'Ubuntu Lab', sshHost: 'ubuntu-ssh' },
    'runtime:env-uuid-ubuntu': { alias: 'Ubuntu Direct', sshHost: 'ubuntu-direct' }
  })
  assert.equal(aliasOf(directPrefs, pairedHost), 'Ubuntu Direct')

  // Normalization & boundary validation (including missing / invalid alerts)
  const junk = normalizePrefs({
    power: { profile: 'turbo' },
    alerts: { enabled: 'yes' },
    display: { chartWindow: '24h' },
    statusBar: { fields: { cpu: 'yes' }, trackMode: 'pin-device' },
    hosts: {
      overrides: { 'ssh:a': { alias: '  Production API server number one  ', sshHost: '-oProxyCommand=evil' } },
      customSshHosts: [{ alias: 'lab', sshHost: 'pi@10.0.0.5' }, { alias: 'lab', sshHost: 'pi@10.0.0.6' }, { alias: '', sshHost: 'x' }]
    }
  })
  assert.equal(junk.power.profile, 'smart')
  assert.equal(junk.alerts.enabled, false, 'non-boolean alerts.enabled falls back to false')
  assert.equal(normalizePrefs({ alerts: 'on' }).alerts.enabled, false, 'non-object alerts falls back to false')
  assert.equal(normalizePrefs({ alerts: null }).alerts.enabled, false, 'null alerts falls back to false')
  assert.equal(normalizePrefs({ alerts: { enabled: true } }).alerts.enabled, true, 'valid boolean true preserved')
  assert.equal(junk.display.chartWindow, '1h')
  assert.equal(junk.statusBar.trackMode, 'pin-device')
  assert.equal(junk.statusBar.fields.cpu, true)
  assert.deepEqual(junk.hosts.overrides['ssh:a'], { alias: 'Production API server nu' })
  assert.deepEqual(junk.hosts.customSshHosts, [{ id: 'custom:lab', alias: 'lab', sshHost: 'pi@10.0.0.5' }])
  assert.equal(validSshHost('-oProxyCommand=x'), false)
  assert.equal(validSshHost('user@host name'), false)
  assert.equal(validSshHost('user@-oProxyCommand=x'), false)
  assert.equal(validSshHost('@host'), false)
  assert.equal(validSshHost('user@'), false)
  assert.equal(validSshHost('a@b@c'), false)
  assert.equal(validSshHost('user@prod-01.internal'), true)
  assert.equal(validSshHost('prod-alias'), true)
  assert.equal(customHostId('My Lab Box!'), 'custom:my-lab-box')
  assert.notEqual(customHostId('生产服务器'), customHostId('测试服务器'))
  const round: Prefs = normalizePrefs(JSON.parse(JSON.stringify(junk)))
  assert.deepEqual(round, junk)
  assert.deepEqual(normalizePrefs(null), d)
})

test('short names keep head and tail', () => {
  assert.equal(middleEllipsis('render-farm-worker-node1', 16), 'render-farm-…de1')
  assert.equal(middleEllipsis('Ubuntu Server', 16), 'Ubuntu Server')
  assert.equal(middleEllipsis('k8s-node-05'), 'k8s-…-05')
  assert.equal(middleEllipsis('mac-mini'), 'mac-mini')
  assert.equal(middleEllipsis('gpu-train-01', 6), 'gp…-01')
  assert.equal(middleEllipsis('ubuntu-staging', 4), 'u…ng')
})

test('thermalSev, thermalNorm and pressure honor all four component threshold tiers and alerts.enabled toggle', () => {
  const quietPrefs = defaultPrefs()
  const alertsOn = setPath(defaultPrefs(), 'alerts.enabled', true)
  const calmHost = (temps: { src: 'cpu' | 'gpu' | 'disk' | 'battery'; label: string; c: number }[]) =>
    host('local', {
      metrics: metrics({
        cpu: 10,
        mem: { totalBytes: 32 * GIB, usedBytes: 8 * GIB, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
        disks: [{ mount: '/', fs: 'ext4', dev: 'nvme0n1', sizeBytes: 100 * GIB, usedBytes: 20 * GIB, availBytes: 80 * GIB }],
        temps
      })
    })

  // CPU [80, 92]
  const cpuOk = calmHost([{ src: 'cpu', label: 'coretemp Package id 0', c: 79 }])
  const cpuWarn = calmHost([{ src: 'cpu', label: 'coretemp Package id 0', c: 80 }])
  const cpuCrit = calmHost([{ src: 'cpu', label: 'coretemp Package id 0', c: 92 }])
  assert.equal(thermalSev(quietPrefs, cpuCrit), 'ok', 'thermalSev returns ok when alerts.enabled=false')
  assert.equal(thermalSev(alertsOn, cpuOk), 'ok')
  assert.equal(thermalSev(alertsOn, cpuWarn), 'warn')
  assert.equal(thermalSev(alertsOn, cpuCrit), 'crit')
  assert.ok(thermalNorm(cpuOk) < 75 && thermalNorm(cpuWarn) >= 75 && thermalNorm(cpuWarn) < 92 && thermalNorm(cpuCrit) >= 92)
  assert.equal(pressure(cpuCrit)?.k, 'temp')
  assert.ok((pressure(cpuCrit)?.v ?? 0) >= 92)

  // GPU [80, 92]
  const gpuOk = calmHost([{ src: 'gpu', label: 'RTX 4090', c: 79 }])
  const gpuWarn = calmHost([{ src: 'gpu', label: 'RTX 4090', c: 80 }])
  const gpuCrit = calmHost([{ src: 'gpu', label: 'RTX 4090', c: 92 }])
  assert.equal(thermalSev(quietPrefs, gpuCrit), 'ok')
  assert.equal(thermalSev(alertsOn, gpuOk), 'ok')
  assert.equal(thermalSev(alertsOn, gpuWarn), 'warn')
  assert.equal(thermalSev(alertsOn, gpuCrit), 'crit')
  assert.ok(thermalNorm(gpuWarn) >= 75 && thermalNorm(gpuCrit) >= 92)
  assert.equal(pressure(gpuWarn)?.k, 'temp')

  // Disk [60, 70]
  const diskOk = calmHost([{ src: 'disk', label: 'nvme Composite', c: 59 }])
  const diskWarn = calmHost([{ src: 'disk', label: 'nvme Composite', c: 60 }])
  const diskCrit = calmHost([{ src: 'disk', label: 'nvme Composite', c: 70 }])
  assert.equal(thermalSev(quietPrefs, diskCrit), 'ok')
  assert.equal(thermalSev(alertsOn, diskOk), 'ok')
  assert.equal(thermalSev(alertsOn, diskWarn), 'warn')
  assert.equal(thermalSev(alertsOn, diskCrit), 'crit')
  assert.ok(thermalNorm(diskOk) < 75 && thermalNorm(diskWarn) >= 75 && thermalNorm(diskCrit) >= 92)
  assert.equal(pressure(diskCrit)?.k, 'temp')

  // Battery [40, 45]
  const batOk = calmHost([{ src: 'battery', label: 'BAT0 temp', c: 39 }])
  const batWarn = calmHost([{ src: 'battery', label: 'BAT0 temp', c: 40 }])
  const batCrit = calmHost([{ src: 'battery', label: 'BAT0 temp', c: 45 }])
  assert.equal(thermalSev(quietPrefs, batCrit), 'ok')
  assert.equal(thermalSev(alertsOn, batOk), 'ok')
  assert.equal(thermalSev(alertsOn, batWarn), 'warn')
  assert.equal(thermalSev(alertsOn, batCrit), 'crit')
  assert.ok(thermalNorm(batOk) < 75 && thermalNorm(batWarn) >= 75 && thermalNorm(batCrit) >= 92)
  assert.equal(pressure(batCrit)?.k, 'temp')
})
