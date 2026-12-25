// test(smoke): verify native collection and shutdown, plus Linux sysfs and engine diagnostics.
//
//   node test/smoke/local-smoke.ts

import assert from 'node:assert/strict'
import { createLocalCollector } from '../../src/worker/collectors/local.ts'
import { subscribe } from 'node:diagnostics_channel'
import { cpus, totalmem } from 'node:os'
import { LinuxLocal } from '../../src/worker/collectors/local-linux.ts'
import { liveChildren } from '../../src/worker/exec.ts'
import { Engine } from '../../src/worker/engine.ts'
import { selectComponentTemp } from '../../src/shared/health.ts'
import { fakeDeps } from '../e2e/fleet.ts'

if (process.platform !== 'linux') {
  const native = await createLocalCollector()
  const opts = { dgpuAllowed: false, dgpuOnce: false, diskMaxAgeSec: 60, panelOpen: true, wantNetwork: true }
  try {
    for (let i = 0; i < 2; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, 1000))
      const { metrics: m, info } = await native.sample(opts)
      assert.ok(m.cpu != null && m.cpu >= 0 && m.cpu <= 100)
      assert.equal(m.cores?.length, cpus().length)
      assert.equal(m.mem?.totalBytes, totalmem())
      assert.ok(m.disks.some((d) => d.sizeBytes > 0))
      assert.ok(m.temps.every((t) => t.c > 0 && t.c < 150))
      console.log(JSON.stringify({ os: info.osLabel, cpu: m.cpu, cores: m.cores.length, disks: m.disks.length, temps: m.temps.length }))
    }
    assert.ok((await native.procs()).length)
  } finally {
    await native.close()
  }
  assert.equal(liveChildren(), 0)
  console.log(JSON.stringify({ leakedChildren: liveChildren() }))
  process.exit(0)
}

const spawned: string[] = []
subscribe('child_process', (msg) => {
  const p = (msg as { process?: { spawnfile?: string } }).process
  spawned.push(p?.spawnfile ?? '?')
})

const failures: string[] = []
const check = (ok: unknown, what: string) => {
  if (!ok) failures.push(what)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const VIRTUAL = /^(tmpfs|devtmpfs|overlay|squashfs|proc|sysfs|cgroup2?|devpts|efivarfs|fuse\..*|nsfs|autofs)$/

const c = new LinuxLocal()
const disco = await c.discover()
const opts = { dgpuAllowed: false, dgpuOnce: false, diskMaxAgeSec: 60, panelOpen: true, wantNetwork: true }
const t0 = Date.now()
const spawnsBefore = spawned.length
const s1 = await c.sample(opts)
await sleep(1500)
const s2 = await c.sample(opts)
await sleep(1500)
const s3 = await c.sample(opts)
const sampleMs = Date.now() - t0 - 3000
const fastTierSpawns = spawned.slice(spawnsBefore)
const m = s3.metrics

check(s1.metrics.cpu != null && s1.metrics.cpu >= 0 && s1.metrics.cpu <= 100, `first sample fast CPU delta: ${s1.metrics.cpu}`)
check(m.cpu != null && m.cpu >= 0 && m.cpu <= 100, `cpu ${m.cpu}`)
check(m.cores?.length === cpus().length, `per-core ${m.cores?.length} of ${cpus().length}`)
check(m.cores?.every((v) => v >= 0 && v <= 100), 'per-core in range')
check(m.mem && Math.abs(m.mem.totalBytes - totalmem()) / totalmem() < 0.02, 'memory total matches the OS')
check(m.mem && m.mem.usedBytes > 0 && m.mem.usedBytes < m.mem.totalBytes, 'memory used')
check(m.mem && m.mem.swapUsedBytes <= m.mem.swapTotalBytes, 'swap')
check(m.disks.length >= 1, 'at least one real disk')
check(m.disks.every((d) => !VIRTUAL.test(d.fs) && !d.mount.startsWith('/snap/') && !d.mount.startsWith('/proc') && !d.mount.startsWith('/sys')), 'virtual mounts filtered')
check(m.virtualFiltered > 0, 'virtual mount count')
check(m.disks.some((d) => d.mount === '/'), 'root filesystem listed')
check(disco.hwmon.length === 0 || m.temps.length > 0, 'hwmon temperatures')
check(m.temps.every((t) => t.c > 0 && t.c < 150), 'plausible temperatures')
const hasCoretemp = disco.hwmon.some((h) => h.name === 'coretemp')
const cpuT = selectComponentTemp(m.temps, 'cpu')
const diskT = selectComponentTemp(m.temps, 'disk')
if (hasCoretemp) {
  check(m.temps.filter((t) => t.src === 'cpu').every((t) => !/^acpitz\b/i.test(t.label)), 'acpitz excluded from cpu when coretemp exists')
  const pkg = m.temps.find((t) => /coretemp\s+package id 0/i.test(t.label))
  if (pkg) check(cpuT === pkg.c, `cpuTemp (${cpuT}) comes from coretemp Package id 0 (${pkg.c})`)
}
if (disco.hwmon.some((h) => h.name === 'nvme')) {
  const nvmeComp = m.temps.find((t) => /nvme\s+composite/i.test(t.label))
  if (nvmeComp) check(diskT === nvmeComp.c, `diskTemp (${diskT}) comes from nvme Composite (${nvmeComp.c})`)
}
check(s2.nics.length >= 0 && (s3.nics.length > 0 || m.net === null), 'NIC rates')
check(m.io != null, 'disk IO rate')
check(m.load != null && m.uptimeSec != null && m.uptimeSec > 0, 'load and uptime')
check(fastTierSpawns.length === 0, `fast tier spawned ${fastTierSpawns.join(',')}`)
if (!disco.nvidiaSmi && !disco.drmBusy.length && disco.intelDrm.rc6.length > 0) {
  check(s3.caps.gpuSource === 'intel-drm', `intel gpuSource: ${s3.caps.gpuSource}`)
  check(s1.metrics.gpu?.kind === 'intel' && s1.metrics.gpu.util != null && s1.metrics.gpu.util >= 0 && s1.metrics.gpu.util <= 100, `first sample Intel GPU util: ${s1.metrics.gpu?.util}`)
  check(m.gpu?.kind === 'intel' && m.gpu.util != null && m.gpu.util >= 0 && m.gpu.util <= 100, `Intel GPU util: ${m.gpu?.util}`)
}

const procs = await c.procs()
check(procs.length > 0 && procs.every((p) => Number.isFinite(p.pid) && p.cpu >= 0), 'top processes')
check(procs.some((p) => p.pid === process.pid), 'this process is listed')

// The engine on the same real collector, the way the worker runs it.
const logs: string[] = []
const e = new Engine(fakeDeps({ log: (l) => logs.push(l) }))
await e.start()
e.panelEnter('smoke')
await sleep(1200)
e.sampleNow(['local'])
await sleep(1200)
e.setUi({ view: 'detail', stageId: 'local', diag: { hostId: 'local', kind: 'procs' } })
await sleep(1500)
const snap = e.snapshot()
const local = snap.hosts.find((h) => h.id === 'local')!
check(local.status === 'full', `engine local status ${local.status}`)
check((snap.history.local?.t.length ?? 0) >= 2, 'engine history points')
check((snap.diag?.procs?.length ?? 0) > 0, 'engine diagnostics: processes')
await e.stop()
await sleep(200)
const errors = logs.filter((l) => /fail|error/i.test(l))
check(errors.length === 0, `engine errors: ${errors.join(' | ')}`)
check(liveChildren() === 0, `leaked children ${liveChildren()}`)

const report = {
  host: { os: s3.info.osLabel, cpu: s3.info.cpuModel, cores: s3.info.cores, kernelHost: s3.info.hostname },
  discovery: {
    hwmon: disco.hwmon.map((h) => `${h.dir.split('/').pop()}:${h.name}(${h.inputs.length})`),
    thermalZones: disco.thermalZones.map((z) => z.type),
    powerSupplies: disco.powerSupplies.map((p) => p.name),
    amdBusyFiles: disco.drmBusy.length,
    intelDrmRc6: disco.intelDrm.rc6.map((r) => r.key),
    intelDrmFreq: disco.intelDrm.freq.length,
    nvidiaSmi: disco.nvidiaSmi,
    cgroup: Object.keys(disco.cgroup)
  },
  sample: {
    cpu: Math.round(m.cpu! * 10) / 10,
    cores: m.cores!.map((v) => Math.round(v)),
    memGiB: [(m.mem!.usedBytes / 1024 ** 3).toFixed(1), (m.mem!.totalBytes / 1024 ** 3).toFixed(1)],
    swapGiB: [(m.mem!.swapUsedBytes / 1024 ** 3).toFixed(1), (m.mem!.swapTotalBytes / 1024 ** 3).toFixed(1)],
    disks: m.disks.map((d) => `${d.mount} ${d.fs} ${Math.round((d.usedBytes / d.sizeBytes) * 100)}%`),
    virtualFiltered: m.virtualFiltered,
    temps: m.temps.map((t) => `${t.src}:${t.label}=${t.c}`),
    selectedTemps: { cpu: cpuT, disk: diskT },
    firstSampleCpu: s1.metrics.cpu != null ? Math.round(s1.metrics.cpu * 10) / 10 : null,
    firstSampleGpu: s1.metrics.gpu,
    gpu: m.gpu,
    nics: s3.nics.map((n) => `${n.iface} rx ${Math.round(n.rxBps)} B/s tx ${Math.round(n.txBps)} B/s`),
    io: m.io && { readBps: Math.round(m.io.readBps), writeBps: Math.round(m.io.writeBps) },
    battery: m.battery,
    power: s3.power,
    caps: s3.caps
  },
  topProcesses: procs.slice(0, 5).map((p) => `${p.pid} ${p.name} ${p.cpu}% ${p.rssMiB}MiB`),
  sampleMsAvg: Math.round(sampleMs / 3),
  fastTierChildProcesses: fastTierSpawns.length,
  childProcessesTotal: spawned.length,
  engine: { status: local.status, historyPoints: snap.history.local.t.length, diagProcs: snap.diag?.procs?.length ?? 0, errors: errors.length },
  leakedChildren: liveChildren(),
  failures
}
console.log(JSON.stringify(report, null, 1))
process.exit(failures.length ? 1 : 0)
