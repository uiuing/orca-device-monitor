// The power policy as a matrix: profile × power source × panel state, the per-host period of a
// large fleet, the sampling-plan ledger, Live mode's automatic return and sleep detection.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  backoffSec,
  cadence,
  dgpuAllowed,
  isTimeJump,
  ledger,
  localPowerCheckSec,
  periodOf,
  realtimeRevert,
  type HostRole,
  type PolicyInput
} from '../src/worker/policy.ts'
import type { PowerSource, Profile } from '../src/shared/types.ts'

const input = (over: Partial<PolicyInput> = {}): PolicyInput => ({
  profile: 'smart',
  source: 'ac',
  panelOpen: true,
  view: 'detail',
  trackMode: 'follow-agent',
  ...over
})

test('power matrix: every profile × source × panel state gives the 15s / 30s / 60s / 120s / 5s plan', () => {
  const profiles: Profile[] = ['smart', 'eco', 'realtime']
  const sources: PowerSource[] = ['ac', 'battery', 'low']
  const rows: string[] = []
  for (const profile of profiles)
    for (const source of sources)
      for (const panelOpen of [true, false]) {
        const c = cadence(input({ profile, source, panelOpen }))
        for (const k of ['local', 'tracked', 'others', 'diag'] as const) {
          assert.ok(c[k] === null || (Number.isInteger(c[k]) && c[k]! >= 5), `${profile}/${source}/${panelOpen} ${k}=${c[k]}`)
        }
        assert.ok(c.local != null, 'this machine is always sampled')
        if (!panelOpen) assert.equal(c.diag, null, 'diagnostics never run with the panel closed')
        rows.push(`${profile}/${source}/${panelOpen ? 'open' : 'closed'}: ${c.local}/${c.tracked}/${c.others}/${c.diag} dgpu=${c.dgpu} disk=${c.disk}`)
      }
  assert.deepEqual(rows, [
    'smart/ac/open: 15/15/30/15 dgpu=true disk=60',
    'smart/ac/closed: 30/30/null/null dgpu=true disk=60',
    'smart/battery/open: 30/30/30/30 dgpu=false disk=180',
    'smart/battery/closed: 60/60/null/null dgpu=false disk=180',
    'smart/low/open: 60/60/null/null dgpu=false disk=180',
    'smart/low/closed: 120/120/null/null dgpu=false disk=180',
    'eco/ac/open: 60/60/null/30 dgpu=false disk=60',
    'eco/ac/closed: 60/60/null/null dgpu=false disk=60',
    'eco/battery/open: 60/60/null/60 dgpu=false disk=180',
    'eco/battery/closed: 60/60/null/null dgpu=false disk=180',
    'eco/low/open: 60/60/null/null dgpu=false disk=180',
    'eco/low/closed: 120/120/null/null dgpu=false disk=180',
    'realtime/ac/open: 5/5/15/5 dgpu=true disk=60',
    'realtime/ac/closed: 5/5/null/null dgpu=true disk=60',
    'realtime/battery/open: 30/30/30/30 dgpu=false disk=180',
    'realtime/battery/closed: 60/60/null/null dgpu=false disk=180',
    'realtime/low/open: 60/60/null/null dgpu=false disk=180',
    'realtime/low/closed: 120/120/null/null dgpu=false disk=180'
  ])
})

test('power matrix: smart on AC keeps background polling only when auto-hottest needs it', () => {
  assert.equal(cadence(input({ panelOpen: false })).others, null)
  assert.equal(cadence(input({ panelOpen: false, trackMode: 'auto-hottest' })).others, 60)
  assert.equal(localPowerCheckSec('ac'), 30)
  assert.equal(localPowerCheckSec('battery'), 60)
  assert.equal(localPowerCheckSec('low'), 60)
})

test('hybrid dGPU: always asleep on battery and in Eco; allowed on AC for Standard and Live', () => {
  assert.equal(dgpuAllowed(input()), true)
  assert.equal(dgpuAllowed(input({ source: 'battery' })), false)
  assert.equal(dgpuAllowed(input({ source: 'low' })), false)
  assert.equal(dgpuAllowed(input({ profile: 'eco' })), false)
  assert.equal(dgpuAllowed(input({ profile: 'realtime', source: 'ac' })), true)
  assert.equal(dgpuAllowed(input({ profile: 'realtime', source: 'battery' })), false)
})

const role = (over: Partial<HostRole> = {}): HostRole => ({ isLocal: false, isTracked: false, isStage: false, onRail: false, down: false, hidden: false, ...over })

test('large fleet: rail hosts at 30s, off-rail hosts at 60s, overview ≥30s', () => {
  const c = cadence(input())
  const big = { panelOpen: true, view: 'detail' as const, bigFleet: true }
  assert.equal(periodOf(c, role({ isLocal: true }), big), 15)
  assert.equal(periodOf(c, role({ isTracked: true }), big), 15)
  assert.equal(periodOf(c, role({ isStage: true }), big), 15)
  assert.equal(periodOf(c, role({ onRail: true }), big), 30)
  assert.equal(periodOf(c, role(), big), 60)
  assert.equal(periodOf(c, role(), { ...big, view: 'overview' }), 30)
  const rt = cadence(input({ profile: 'realtime' }))
  assert.equal(periodOf(rt, role(), { ...big, view: 'overview' }), 30, 'overview never polls large fleet faster than 30s')
  assert.equal(periodOf(rt, role(), big), 60)
  assert.equal(periodOf(c, role({ hidden: true, isTracked: true }), big), null)
  assert.equal(periodOf(c, role({ down: true }), big), null)
})

test('large fleet with the panel closed: ≥60s and only when auto-hottest needs it', () => {
  const closed = { panelOpen: false, view: 'detail' as const, bigFleet: true }
  const quiet = cadence(input({ panelOpen: false }))
  assert.equal(periodOf(quiet, role({ onRail: true }), closed), null)
  assert.equal(periodOf(quiet, role({ isTracked: true }), closed), 30)
  const hot = cadence(input({ panelOpen: false, trackMode: 'auto-hottest' }))
  assert.equal(periodOf(hot, role(), closed), 60)
  assert.equal(periodOf(hot, role(), { ...closed, bigFleet: false }), 60)
})

test('ledger: reflects new 15s / 30s / 60s sampling periods', () => {
  const c = cadence(input())
  const rows = ledger({
    cadence: c,
    panelOpen: true,
    view: 'detail',
    bigFleet: true,
    trackedRemote: { name: 'prod' },
    remotes: Array.from({ length: 29 }, (_, i) => ({ onRail: i < 3 })),
    hasRemote: true,
    diagOpen: true,
    hasHybrid: true
  })
  assert.deepEqual(rows, [
    { key: 'local', period: 15 },
    { key: 'tracked', name: 'prod', period: 15 },
    { key: 'rail', n: 3, period: 30 },
    { key: 'rest', n: 26, period: 60 },
    { key: 'diag', period: 15, flag: 'diagOpen' },
    { key: 'dgpu', period: null, flag: 'allowed' },
    { key: 'disk', period: 60 }
  ])
  const closed = ledger({
    cadence: cadence(input({ panelOpen: false, trackMode: 'auto-hottest' })),
    panelOpen: false,
    view: 'detail',
    bigFleet: true,
    trackedRemote: null,
    remotes: [{ onRail: true }, { onRail: false }],
    hasRemote: true,
    diagOpen: false,
    hasHybrid: false
  })
  assert.deepEqual(closed.find((r) => r.key === 'restClosed'), { key: 'restClosed', n: 2, period: 60 })
  assert.equal(closed.find((r) => r.key === 'diag')?.period, null)
})

test('Live 5s reverts to Standard 15s on timeout, on unplugging, or 2 minutes after the panel closes', () => {
  const p = { profile: 'realtime' as const, source: 'ac' as const }
  assert.equal(realtimeRevert(p, 1000, 5000, null), null)
  assert.equal(realtimeRevert(p, 5000, 5000, null), 'timeout')
  assert.equal(realtimeRevert({ ...p, source: 'battery' }, 1000, 5000, null), 'battery')
  assert.equal(realtimeRevert({ ...p, source: 'low' }, 1000, 5000, null), 'battery')
  assert.equal(realtimeRevert(p, 1000 + 119_999, null, 1000), null)
  assert.equal(realtimeRevert(p, 1000 + 120_000, null, 1000), 'panelClosed')
  assert.equal(realtimeRevert({ ...p, profile: 'smart' }, 9e12, 1, 1), null)
})

test('sleep detection and offline backoff', () => {
  assert.equal(isTimeJump(15, 16_000), false)
  assert.equal(isTimeJump(15, 38_000), true)
  assert.equal(isTimeJump(60, 140_000), false)
  assert.equal(isTimeJump(60, 160_000), true)
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 9].map(backoffSec), [10, 10, 10, 30, 60, 180, 300, 300])
})
