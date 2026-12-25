// The real worker entry, activated the way Orca activates it (orca/testing's mountWorker over a
// mock host that refuses what Orca refuses). Runs only under `orca plugin test`, which provides
// the `orca/testing` module.

import { test } from 'node:test'
import assert from 'node:assert/strict'

interface Kit {
  mockHost(o?: Record<string, unknown>): { calls: readonly { method: string; params: unknown }[]; refusals: readonly unknown[]; callsOf(m: string): unknown[]; data(): { storage: Record<string, unknown>; settings: Record<string, unknown> } }
  mountWorker(
    module: unknown,
    o?: { host?: unknown }
  ): Promise<{
    request(name: string, input?: unknown, caller?: { panel?: string }): Promise<unknown>
    command(id: string, args?: unknown): Promise<unknown>
    emit(event: string, payload: unknown): Promise<void>
    deactivate(): Promise<void>
    posts: readonly { event: string; payload?: unknown }[]
    logs: readonly string[]
    refusals: readonly unknown[]
  }>
}

const kit = (await import('orca/testing' as string).catch(() => null)) as Kit | null
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('worker: hello, prefs v6, single right status bar item, events and clean shutdown', { skip: !kit && 'needs orca plugin test' }, async () => {
  const { mockHost, mountWorker } = kit!
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'w1', kind: 'worktree', name: 'orca-plugins', path: '/work/orca-plugins', branch: 'main', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: Date.now() } }
        ],
        truncated: false
      },
      'agents.list': { agents: [{ terminalId: 't1', title: 'build', agent: 'claude', state: 'working', stateStartedAt: Date.now() - 60_000 }] },
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'orca-plugins', terminals: [{ id: 't1' }] },
      'commands.run': { ran: true }
    }
  })
  const main = await import('../src/worker/index.ts')
  const worker = await mountWorker(main, { host })

  const snap = (await worker.request('devmon.hello', { locale: 'en-US', runtime: 'desktop', width: 360 }, { panel: 'device-monitor' })) as {
    version: string
    locale: string
    hosts: { id: string; agents: unknown[] }[]
    prefs: { power: { profile: string }; alerts: { enabled: boolean }; view: { overviewDensity: string }; metrics: { disk: boolean; network: boolean; battery: boolean }; display: { chartWindow: string }; statusBar: { fields: { disk: boolean; temp: boolean; gpuTemp: boolean } } }
    sshCandidates: string[]
  }
  assert.equal(snap.version, '0.1.2')
  assert.equal(snap.locale, 'en-US')
  assert.equal(snap.hosts[0].id, 'local')
  assert.equal(snap.hosts[0].agents.length, 1)
  assert.equal(snap.prefs.power.profile, 'smart')
  assert.equal(snap.prefs.alerts.enabled, false)
  assert.equal(snap.prefs.view.overviewDensity, 'cards')
  assert.equal(snap.prefs.display.chartWindow, '1h')
  assert.deepEqual(snap.prefs.metrics, { disk: true, network: false, battery: false })
  assert.equal(snap.prefs.statusBar.fields.disk, false)
  assert.equal(snap.prefs.statusBar.fields.temp, false)
  assert.equal(snap.prefs.statusBar.fields.gpuTemp, false)
  assert.ok(Array.isArray(snap.sshCandidates))

  // Unconfirmed pre-hello fallback does not overwrite persisted locale; confirmed devmon.locale does
  const unconfirmed = (await worker.request(
    'devmon.hello',
    { locale: 'zh-CN', localeConfirmed: false, width: 360 },
    { panel: 'device-monitor' }
  )) as { locale: string }
  assert.equal(unconfirmed.locale, 'en-US', 'unconfirmed fallback does not overwrite persisted locale')
  assert.equal(host.data().storage['devmon.locale.v1'], 'en-US')
  const confirmed = (await worker.request('devmon.locale', { locale: 'zh-CN' }, { panel: 'device-monitor' })) as { locale: string }
  assert.equal(confirmed.locale, 'zh-CN')
  assert.equal(host.data().storage['devmon.locale.v1'], 'zh-CN')

  // Short-lived session lease returns immediately and devmon.bye closes immediately
  const lease = (await worker.request('devmon.session', {}, { panel: 'device-monitor' })) as { leaseMs: number; renewMs: number }
  assert.ok(lease.leaseMs > 0 && lease.leaseMs <= 10_000, `short lease expected, got ${lease.leaseMs}`)
  assert.ok(lease.renewMs > 0 && lease.renewMs < lease.leaseMs)
  const bye = (await worker.request('devmon.bye', {}, { panel: 'device-monitor' })) as { ok: boolean }
  assert.equal(bye.ok, true)
  await worker.request('devmon.session', {}, { panel: 'device-monitor' })

  const prefs = (await worker.request('devmon.prefs.set', { path: 'metrics.network', value: true })) as { metrics: { network: boolean } }
  assert.equal(prefs.metrics.network, true)
  assert.equal((host.data().storage['devmon.prefs.v6'] as { metrics: { network: boolean } }).metrics.network, true)
  const alertsPrefs = (await worker.request('devmon.prefs.set', { path: 'alerts.enabled', value: true })) as { alerts: { enabled: boolean } }
  assert.equal(alertsPrefs.alerts.enabled, true)
  assert.equal((host.data().storage['devmon.prefs.v6'] as { alerts: { enabled: boolean } }).alerts.enabled, true)
  await assert.rejects(worker.request('devmon.prefs.set', { value: 1 }))

  await worker.request('devmon.prefs.set', { path: 'power.profile', value: 'eco' })
  assert.equal(host.data().settings.powerProfile, 'eco', 'the cadence profile is mirrored to Orca settings')

  await worker.request('devmon.ui', { stageId: 'local', view: 'detail', diag: null, railIds: [], width: 360 })
  await worker.emit('workspace.changed', { context: null })
  await worker.request('devmon.refresh', { ids: ['local'] })
  await sleep(1500)

  const histRes = (await worker.request('devmon.hostHistory', { hostId: 'local' }, { panel: 'device-monitor' })) as {
    hostId: string
    history: { t: number[]; cpu: (number | null)[] }
  }
  assert.equal(histRes.hostId, 'local')
  assert.ok(Array.isArray(histRes.history.t) && histRes.history.t.length >= 1, 'devmon.hostHistory returns columnar history')
  await assert.rejects(worker.request('devmon.hostHistory', {}))

  const sb = host.callsOf('statusBar.update') as { id: string; visible: boolean; text?: string }[]
  assert.ok(sb.length >= 1, 'status bar item updated')
  assert.ok(sb.every((i) => i.id === 'devmon-summary' && (i.text ?? '').length <= 64))

  assert.equal(await worker.command('devmon.statusBarClick'), 'toggle')
  assert.ok(host.callsOf('commands.run').length === 1, 'clicking status bar toggles the right sidebar')

  assert.deepEqual(worker.refusals, [], 'Orca would accept every host call')
  await worker.deactivate()
  const { liveChildren } = await import('../src/worker/exec.ts')
  assert.equal(liveChildren(), 0, 'no child process outlives the worker')
})
