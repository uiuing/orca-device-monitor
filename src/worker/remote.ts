// Remote hosts. A full host runs one combined POSIX script per tick over SSH (or `wsl.exe` for a
// WSL distribution on a Windows machine), fed on stdin to `sh -s` so nothing is quoted on the
// remote side. On macOS and Linux an SSH control master keeps one connection open, so a tick
// costs a channel, not a handshake. A paired Orca server without an SSH alias is read in basic
// mode through `orca diagnostics memory`, which reports memory, cores and load only.

import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { has, run, type ExecResult } from './exec.ts'
import { resolveOrcaCli } from './orca-cli.ts'
import {
  metricsFromSections,
  parseSections,
  remoteProcsScript,
  remoteSampleScript,
  type RemoteCounters,
  type RemoteResult
} from './collectors/remote-script.ts'
import { parseBusyboxTop, parsePs } from './parsers/tools.ts'
import type { Metrics, ProcRow } from '../shared/types.ts'
import { validSshHost } from '../shared/prefs.ts'

export type RemoteError = 'auth' | 'offline'

export type SampleOutcome =
  | { ok: true; result: RemoteResult; ms: number }
  | { ok: false; error: RemoteError; message: string }

const AUTH_RE = /Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Too many authentication failures|no matching host key/i

/** Errors worth showing: the last meaningful stderr line, without control characters. */
export function shortError(r: ExecResult): string {
  if (r.missing) return 'ssh not found'
  if (r.timedOut) return 'timeout'
  const line = r.stderr.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? `exit ${r.code}`
  return line.replace(/[\u0000-\u001f]/g, ' ').slice(0, 160)
}

export function classifyFailure(r: ExecResult): RemoteError {
  return !r.timedOut && AUTH_RE.test(r.stderr) ? 'auth' : 'offline'
}

export interface Transport {
  /** Runs `script` on the target with `sh -s`. */
  exec(script: string, timeoutMs: number): Promise<ExecResult>
  /** Whether command duration should be recorded as network RTT (false for local WSL). */
  readonly measureRtt?: boolean
  close(): Promise<void>
}

export const CONTROL_PATH_MAX_BYTES = 80
export const SSH_CLOSE_TIMEOUT_MS = 800

let sessionControlDir: string | null = null

/** Short, collision-resistant socket filename (`s` + 8 hex chars = 9 bytes). */
export function controlSocketName(dest: string): string {
  return 's' + createHash('sha256').update(dest).digest('hex').slice(0, 8)
}

/**
 * Creates a private `0700` directory for SSH ControlMaster sockets with a path short enough
 * that `<dir>/<socket>` stays strictly under 80 bytes (leaving room for OpenSSH's 17-byte
 * temporary suffix below the 104-byte Unix domain socket `sun_path` limit).
 */
export function createControlDir(runtimeDir = process.env.XDG_RUNTIME_DIR): string {
  if (runtimeDir) {
    const samplePath = join(runtimeDir, 'dm-XXXXXX', 's00000000')
    if (Buffer.byteLength(samplePath) < CONTROL_PATH_MAX_BYTES) {
      try {
        const dir = mkdtempSync(join(runtimeDir, 'dm-'))
        chmodSync(dir, 0o700)
        return dir
      } catch {
        // Fall through to /tmp when XDG_RUNTIME_DIR is missing or unwritable.
      }
    }
  }
  const dir = mkdtempSync('/tmp/dm-')
  chmodSync(dir, 0o700)
  return dir
}

export function getSessionControlDir(): string {
  if (!sessionControlDir) sessionControlDir = createControlDir()
  return sessionControlDir
}

export function cleanupControlDir(): void {
  const dir = sessionControlDir
  sessionControlDir = null
  if (!dir) return
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // already removed
  }
}

export class SshTransport implements Transport {
  readonly dest: string
  readonly measureRtt = true
  private readonly mux: boolean
  readonly controlPath: string

  constructor(dest: string, mux = process.platform !== 'win32', controlDir?: string) {
    if (!validSshHost(dest)) throw new Error('invalid ssh host')
    this.dest = dest
    // Windows OpenSSH has no working ControlMaster: each tick opens its own connection.
    this.mux = mux
    this.controlPath = mux ? join(controlDir ?? getSessionControlDir(), controlSocketName(dest)) : ''
  }

  private args(extra: string[]): string[] {
    const base = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', '-o', 'LogLevel=ERROR']
    const mux = this.mux ? ['-o', 'ControlMaster=auto', '-o', `ControlPath=${this.controlPath}`, '-o', 'ControlPersist=120'] : []
    return [...base, ...mux, ...extra]
  }

  exec(script: string, timeoutMs: number): Promise<ExecResult> {
    return run('ssh', this.args(['--', this.dest, 'sh', '-s']), { timeoutMs, input: script })
  }

  /** Drops the shared connection (after a sleep it is usually dead). */
  async close(): Promise<void> {
    if (!this.mux) return
    await run('ssh', ['-o', `ControlPath=${this.controlPath}`, '-O', 'exit', '--', this.dest], { timeoutMs: SSH_CLOSE_TIMEOUT_MS })
  }
}

/** A WSL distribution of this Windows machine. */
export class WslTransport implements Transport {
  readonly distro: string
  readonly measureRtt = false
  constructor(distro: string) {
    this.distro = distro
  }
  exec(script: string, timeoutMs: number): Promise<ExecResult> {
    return run('wsl.exe', ['-d', this.distro, '--', 'sh', '-s'], { timeoutMs, input: script })
  }
  async close(): Promise<void> {}
}

/** Distribution names from `wsl.exe -l -q` (UTF-16 output on most builds). */
export function parseWslList(text: string): string[] {
  return text
    .replace(/\u0000/g, '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !/^docker-desktop/i.test(s))
}

export async function listWslDistros(): Promise<string[]> {
  if (process.platform !== 'win32' || !(await has('wsl.exe'))) return []
  const r = await run('wsl.exe', ['-l', '-q'], { timeoutMs: 4000, env: { ...process.env, WSL_UTF8: '1' } })
  return r.code === 0 ? parseWslList(r.stdout) : []
}

export class RemoteCollector {
  readonly transport: Transport
  private counters: RemoteCounters | null = null
  private nvidia: boolean | null = null
  private os: 'linux' | 'darwin' | null = null

  constructor(transport: Transport) {
    this.transport = transport
  }

  resetDeltas(): void {
    this.counters = null
    this.nvidia = null
    this.os = null
  }

  async sample(now = Date.now()): Promise<SampleOutcome> {
    const first = this.counters == null
    const staticInfo = this.counters?.staticInfo == null
    const script = remoteSampleScript({ first, nvidia: this.nvidia !== false, staticInfo, ...(this.os ? { os: this.os } : {}) })
    const r = await this.transport.exec(script, first ? 12_000 : 8_000)
    const sec = parseSections(r.stdout)
    if (r.code !== 0 || !sec.has('end')) return { ok: false, error: classifyFailure(r), message: shortError(r) }
    const result = metricsFromSections(sec, this.counters, now)
    if (!result) return { ok: false, error: 'offline', message: 'unreadable sample' }
    this.counters = result.counters
    this.os = result.darwin ? 'darwin' : 'linux'
    if (!result.darwin) this.nvidia = result.counters.staticInfo == null ? null : result.caps.gpuSource === 'nvidia'
    return { ok: true, result, ms: r.ms }
  }

  async procs(): Promise<ProcRow[]> {
    const r = await this.transport.exec(remoteProcsScript(), 8000)
    const [head, ...rest] = r.stdout.split('\n')
    return head?.trim() === 'FMT=top' ? parseBusyboxTop(rest.join('\n')) : parsePs(rest.join('\n'))
  }
}

/** Basic mode for a paired Orca server: memory, cores and load from Orca itself. */
export interface BasicReading {
  metrics: Metrics
  cores: number
}

export function parseOrcaDiagnostics(json: string, now: number): BasicReading | null {
  try {
    const host = JSON.parse(json)?.result?.host as
      | { totalMemory?: number; availableMemory?: number; usedMemory?: number; cpuCoreCount?: number; loadAverage1m?: number }
      | undefined
    if (!host) return null
    const total = Number(host.totalMemory)
    if (!Number.isFinite(total) || total <= 0) return null
    const rawUsed = host.usedMemory != null ? Number(host.usedMemory) : total - Number(host.availableMemory ?? 0)
    if (!Number.isFinite(rawUsed)) return null
    const used = Math.max(0, Math.min(total, rawUsed))
    const rawCores = Number(host.cpuCoreCount)
    const cores = Number.isFinite(rawCores) && rawCores > 0 ? Math.round(rawCores) : 1
    const rawLoad = host.loadAverage1m != null ? Number(host.loadAverage1m) : Number.NaN
    const l1 = Number.isFinite(rawLoad) && rawLoad >= 0 ? rawLoad : null
    return {
      cores,
      metrics: {
        at: now,
        // Basic mode has no CPU usage, only the load average.
        cpu: null,
        cores: null,
        cpuSplit: null,
        load: l1 != null ? [l1, l1, l1] : null,
        mem: { totalBytes: total, usedBytes: used, cacheBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0, quota: null },
        temps: [],
        disks: [],
        virtualFiltered: 0,
        gpu: null,
        battery: null,
        net: null,
        io: null,
        rttMs: null,
        uptimeSec: null
      }
    }
  } catch {
    return null
  }
}

/** The environment id of an Orca `runtime:<id>` host. */
export const runtimeEnvironment = (hostId: string): string | null => {
  const m = /^runtime:([A-Za-z0-9._:][A-Za-z0-9._:-]{0,127})$/.exec(hostId)
  return m ? m[1] : null
}

export { resolveOrcaCli }

export async function orcaBasic(environment: string, now = Date.now(), cliPath = resolveOrcaCli()): Promise<{ ok: true; reading: BasicReading; ms?: number } | { ok: false; message: string }> {
  const r = await run(cliPath, ['diagnostics', 'memory', '--json', '--environment', environment], { timeoutMs: 15_000 })
  if (r.missing) return { ok: false, message: 'orca CLI not found' }
  const reading = r.code === 0 ? parseOrcaDiagnostics(r.stdout, now) : null
  return reading ? { ok: true, reading, ms: r.ms } : { ok: false, message: shortError(r) }
}
