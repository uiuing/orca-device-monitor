// Remote hosts. By default SSH hosts use a persistent `ssh -T ... sh -s` session pool
// (eliminating per-tick process spawns and Windows handshakes, bringing LAN RTT down to 1–3 ms)
// with automatic fallback to one-shot ControlMaster/direct SSH for restricted environments, plus
// automatic PowerShell `-EncodedCommand` fallback for remote Windows OpenSSH targets. A paired
// Orca server without an SSH alias is read in basic mode through `orca diagnostics memory`.

import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { has, run, type ExecResult } from './exec.ts'
import { resolveOrcaCli } from './orca-cli.ts'
import {
  encodePowerShellCommand,
  metricsFromSections,
  metricsFromWinJson,
  parseSections,
  persistentDarwinTickCommand,
  persistentLinuxTickCommand,
  persistentSessionInitScript,
  remoteProcsScript,
  remoteSampleScript,
  remoteWinSampleScript,
  type RemoteCounters,
  type RemoteResult,
  type ScriptOptions
} from './collectors/remote-script.ts'
import { PS_UTF8 } from './collectors/ps-helper.ts'
import { parseBusyboxTop, parsePs } from './parsers/tools.ts'
import { parseWinProcs, winProcRows, type WinProcSample } from './parsers/win32.ts'
import { closeSharedSshPool, getSharedSshPool, type SshSessionPool } from './ssh-pool.ts'
import type { HostCapabilities, Metrics, ProcRow } from '../shared/types.ts'
import { validSshHost } from '../shared/prefs.ts'

export type RemoteError = 'auth' | 'offline'

export type SampleOutcome =
  | { ok: true; result: RemoteResult; ms: number }
  | { ok: false; error: RemoteError; message: string }

export interface RemoteSampleOptions {
  diskMaxAgeSec?: number
  wantAllSensors?: boolean
  wantNetwork?: boolean
  wantTemps?: boolean
  dgpuAllowed?: boolean
}

const AUTH_RE = /Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Too many authentication failures|no matching host key/i
const WIN_SHELL_RE =
  /'sh' is not recognized|The term 'sh' is not recognized|sh.*is not recognized as an internal or external command|Program 'sh' failed to run|不是内部或外部命令|不是內部或外部命令|无法将.{0,12}sh.{0,12}识别为|無法辨識.{0,12}sh|CommandNotFoundException|ObjectNotFound|内部コマンドまたは外部コマンド/i

/** True when stderr indicates a remote Windows OpenSSH target without POSIX `sh`. */
export function isWindowsShellError(stderr: string): boolean {
  return WIN_SHELL_RE.test(stderr)
}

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
  /** Runs a PowerShell script on a Windows SSH target via `-EncodedCommand`, when supported. */
  execPowerShell?(script: string, timeoutMs: number): Promise<ExecResult>
  /** Whether command duration should be recorded as network RTT (false for local WSL). */
  readonly measureRtt?: boolean
  /** True when the transport uses a persistent remote shell session that retains functions/vars. */
  readonly persistent?: boolean
  /** True if the persistent session has completed one-time shell initialization. */
  isSessionInitialized?(): boolean
  /** Marks the persistent session initialized after init script succeeds. */
  markSessionInitialized?(): void
  /** Active transport label for capabilities reporting. */
  readonly transportKind?: HostCapabilities['transport']
  close(): Promise<void>
}

export const CONTROL_PATH_MAX_BYTES = 80
export const SSH_CLOSE_TIMEOUT_MS = 800

let sessionControlDir: string | null = null

/** Short, collision-resistant socket filename (`s` + 8 hex chars = 9 bytes). */
export function controlSocketName(dest: string): string {
  return 's' + createHash('sha256').update(dest).digest('hex').slice(0, 8)
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code !== 'ESRCH'
  }
}

/** Removes stale `/tmp/dm-<pid>-*` (or `XDG_RUNTIME_DIR/dm-<pid>-*`) directories left by dead workers. */
export function cleanupStaleControlDirs(baseDir: string): number {
  let removed = 0
  let entries: string[]
  try {
    entries = readdirSync(baseDir)
  } catch {
    return 0
  }
  for (const name of entries) {
    const m = /^dm-(\d+)-/.exec(name)
    if (!m) continue
    const pid = Number(m[1])
    if (pid === process.pid || isPidAlive(pid)) continue
    try {
      rmSync(join(baseDir, name), { recursive: true, force: true })
      removed++
    } catch {
      // ignore races or permission errors on other users' dirs
    }
  }
  return removed
}

/**
 * Creates a private `0700` directory for SSH ControlMaster sockets with a PID tag (`dm-<pid>-XXXXXX`)
 * and path strictly under 80 bytes (below the 104-byte Unix domain socket `sun_path` limit).
 */
export function createControlDir(runtimeDir = process.env.XDG_RUNTIME_DIR): string {
  const prefix = `dm-${process.pid}-`
  if (runtimeDir) {
    cleanupStaleControlDirs(runtimeDir)
    const samplePath = join(runtimeDir, `${prefix}XXXXXX`, 's00000000')
    if (Buffer.byteLength(samplePath) < CONTROL_PATH_MAX_BYTES) {
      try {
        const dir = mkdtempSync(join(runtimeDir, prefix))
        chmodSync(dir, 0o700)
        return dir
      } catch {
        // Fall through to /tmp when XDG_RUNTIME_DIR is missing or unwritable.
      }
    }
  }
  cleanupStaleControlDirs('/tmp')
  const dir = mkdtempSync(`/tmp/${prefix}`)
  chmodSync(dir, 0o700)
  return dir
}

export function getSessionControlDir(): string {
  if (!sessionControlDir) sessionControlDir = createControlDir()
  return sessionControlDir
}

export function cleanupControlDir(): void {
  closeSharedSshPool()
  const dir = sessionControlDir
  sessionControlDir = null
  if (!dir) return
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // already removed
  }
}

export interface SshTransportOptions {
  /** Use persistent `ssh -T` session pool (default true). Automatically falls back to one-shot if rejected. */
  persistent?: boolean
  pool?: SshSessionPool
}

export class SshTransport implements Transport {
  readonly dest: string
  readonly measureRtt = true
  private readonly mux: boolean
  readonly controlPath: string
  private usePersistent: boolean
  private persistentVerified = false
  private readonly pool: SshSessionPool | null
  private consecutiveTimeouts = 0
  private winShell = 'powershell'

  constructor(dest: string, mux = process.platform !== 'win32', controlDir?: string, opts: SshTransportOptions = {}) {
    if (!validSshHost(dest)) throw new Error('invalid ssh host')
    this.dest = dest
    // Windows OpenSSH has no working ControlMaster for one-shot fallback.
    this.mux = mux
    this.controlPath = mux ? join(controlDir ?? getSessionControlDir(), controlSocketName(dest)) : ''
    this.usePersistent = opts.persistent !== false
    this.pool = this.usePersistent ? (opts.pool ?? getSharedSshPool()) : null
  }

  get persistent(): boolean {
    return this.usePersistent && this.pool != null
  }

  get transportKind(): HostCapabilities['transport'] {
    if (this.persistent) return 'ssh-persistent'
    return this.mux ? 'ssh-controlmaster' : 'ssh-direct'
  }

  isSessionInitialized(): boolean {
    if (!this.persistent || !this.pool) return false
    const s = this.pool.get(this.dest)
    return s.initialized
  }

  markSessionInitialized(): void {
    if (!this.persistent || !this.pool) return
    this.pool.get(this.dest).markInitialized()
  }

  private oneShotArgs(extra: string[]): string[] {
    // ServerAliveInterval=3 * CountMax=2 = 6s, strictly less than the 8s exec timeout so half-open sockets die cleanly.
    const base = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-o', 'ServerAliveInterval=3', '-o', 'ServerAliveCountMax=2', '-o', 'LogLevel=ERROR']
    const mux = this.mux ? ['-o', 'ControlMaster=auto', '-o', `ControlPath=${this.controlPath}`, '-o', 'ControlPersist=120'] : []
    return [...base, ...mux, ...extra]
  }

  private async execOneShot(script: string, timeoutMs: number): Promise<ExecResult> {
    const r = await run('ssh', this.oneShotArgs(['--', this.dest, 'sh', '-s']), { timeoutMs, input: script })
    if (r.timedOut) {
      this.consecutiveTimeouts++
      if (this.mux && this.consecutiveTimeouts >= 2) {
        this.consecutiveTimeouts = 0
        void this.closeOneShot().catch(() => undefined)
      }
    } else {
      this.consecutiveTimeouts = 0
    }
    return r
  }

  async exec(script: string, timeoutMs: number): Promise<ExecResult> {
    if (this.usePersistent && this.pool) {
      const session = this.pool.get(this.dest)
      const r = await session.exec(script, timeoutMs)
      if (r.code === 0) {
        this.persistentVerified = true
        return r
      }
      // Never downgrade on transport-level OpenSSH errors (code 255), timeouts, missing ssh, auth, or Windows shell errors.
      if (r.missing || r.timedOut || r.code === 255 || AUTH_RE.test(r.stderr) || isWindowsShellError(r.stderr)) {
        return r
      }
      // Only fall back to one-shot when persistent has NEVER succeeded on this transport, and only lock the
      // downgrade if one-shot actually succeeds (so transient errors or non-English Windows shells never poison it).
      if (!this.persistentVerified && !session.succeededOnce) {
        this.pool.close(this.dest)
        const fallback = await this.execOneShot(script, timeoutMs)
        if (fallback.code === 0) {
          this.usePersistent = false
        }
        return fallback
      }
      return r
    }
    return this.execOneShot(script, timeoutMs)
  }

  async execPowerShell(script: string, timeoutMs: number): Promise<ExecResult> {
    const encoded = encodePowerShellCommand(`${PS_UTF8}\n${script}`)
    const runShell = (shell: string, timeoutMs: number) => run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-o', 'ServerAliveInterval=3', '-o', 'ServerAliveCountMax=2', '-o', 'LogLevel=ERROR', '--', this.dest, shell, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { timeoutMs })
    const result = await runShell(this.winShell, timeoutMs)
    if (this.winShell === 'powershell' && (result.code === 1 || result.code === 127 || result.code === 9009)
      && !result.stdout.trim() && !result.timedOut && !AUTH_RE.test(result.stderr) && timeoutMs - result.ms >= 1000) {
      const fallback = await runShell('pwsh', timeoutMs - result.ms)
      if (fallback.code === 0) {
        this.winShell = 'pwsh'
        return { ...fallback, ms: result.ms + fallback.ms }
      }
    }
    return result
  }

  private async closeOneShot(): Promise<void> {
    if (!this.mux) return
    await run('ssh', ['-o', `ControlPath=${this.controlPath}`, '-O', 'exit', '--', this.dest], { timeoutMs: SSH_CLOSE_TIMEOUT_MS })
  }

  /** Drops both the persistent session and any ControlMaster socket (after sleep or stop). */
  async close(): Promise<void> {
    this.pool?.close(this.dest)
    await this.closeOneShot()
  }
}

/** A WSL distribution of this Windows machine. */
export class WslTransport implements Transport {
  readonly distro: string
  readonly measureRtt = false
  readonly transportKind = 'wsl-exec' as const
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

const WIN_PROCS_CMD = 'Get-Process | Select-Object Id,ProcessName,CPU,WorkingSet64,Path | ConvertTo-Json -Compress'

export class RemoteCollector {
  readonly transport: Transport
  private counters: RemoteCounters | null = null
  private nvidia: boolean | null = null
  private hasHybridDgpu = false
  private os: 'linux' | 'darwin' | 'win32' | null = null
  private prevWinProcs: { at: number; list: WinProcSample[]; cores: number } | null = null

  constructor(transport: Transport) {
    this.transport = transport
  }

  resetDeltas(): void {
    this.counters = null
    this.nvidia = null
    this.hasHybridDgpu = false
    this.os = null
    this.prevWinProcs = null
  }

  private async sampleWindows(now: number, wantDisk: boolean, wantNetwork: boolean, wantNvidia: boolean): Promise<SampleOutcome> {
    if (!this.transport.execPowerShell) {
      return { ok: false, error: 'offline', message: 'Windows SSH target unsupported' }
    }
    const script = remoteWinSampleScript({ wantDisk, wantNetwork, nvidia: wantNvidia })
    const r = await this.transport.execPowerShell(script, this.counters == null ? 12_000 : 8_000)
    if (r.code !== 0) {
      const cls = classifyFailure(r)
      return { ok: false, error: cls, message: cls === 'auth' ? shortError(r) : `Windows SSH unavailable (${shortError(r)})` }
    }
    const result = metricsFromWinJson(r.stdout, this.counters, now, { nvidiaPaused: !wantNvidia && this.hasHybridDgpu })
    if (!result) return { ok: false, error: 'offline', message: 'Windows SSH unreadable sample' }
    this.counters = result.counters
    this.os = 'win32'
    if (wantNvidia) {
      this.nvidia = result.caps.gpuSource === 'nvidia'
      this.hasHybridDgpu = !!result.caps.hasHybridDgpu
    }
    return { ok: true, result, ms: r.ms }
  }

  async sample(now = Date.now(), opts: RemoteSampleOptions = {}): Promise<SampleOutcome> {
    const first = this.counters == null
    const staticInfo = this.counters?.staticInfo == null
    const diskMaxAgeMs = (opts.diskMaxAgeSec ?? 60) * 1000
    const wantDisk = first || !this.counters?.cachedDisks || now - this.counters.cachedDisks.at >= diskMaxAgeMs
    const wantAllSensors = opts.wantAllSensors === true
    const wantNetwork = opts.wantNetwork !== false
    const wantTemps = opts.wantTemps !== false
    const wantNvidia = this.nvidia !== false && (!this.hasHybridDgpu || opts.dgpuAllowed !== false)

    if (this.os === 'win32') {
      return this.sampleWindows(now, wantDisk, wantNetwork, wantNvidia)
    }

    const scriptOpts: ScriptOptions = {
      first,
      nvidia: wantNvidia,
      staticInfo,
      wantDisk,
      wantAllSensors,
      wantNetwork,
      wantTemps,
      ...(this.os ? { os: this.os } : {})
    }

    const timeoutMs = first ? 12_000 : 8_000
    let r: ExecResult
    if (this.transport.persistent && this.os === 'linux') {
      if (!this.transport.isSessionInitialized?.()) {
        const initRes = await this.transport.exec(persistentSessionInitScript(), 8_000)
        if (initRes.code === 0) this.transport.markSessionInitialized?.()
      }
      if (this.transport.isSessionInitialized?.()) {
        r = await this.transport.exec(persistentLinuxTickCommand(scriptOpts), timeoutMs)
      } else {
        r = await this.transport.exec(remoteSampleScript(scriptOpts), timeoutMs)
      }
    } else if (this.os === 'darwin' && this.transport.persistent && this.transport.isSessionInitialized?.()) {
      r = await this.transport.exec(persistentDarwinTickCommand(scriptOpts), timeoutMs)
    } else {
      r = await this.transport.exec(remoteSampleScript(scriptOpts), timeoutMs)
    }

    if (r.code !== 0 && isWindowsShellError(r.stderr)) {
      this.os = 'win32'
      return this.sampleWindows(now, wantDisk, wantNetwork, wantNvidia)
    }
    // Language-agnostic Windows OpenSSH detection: if initial `sh -s` failed with a non-network,
    // non-auth, non-timeout shell error and emitted no `@@uname`, probe PowerShell once.
    if (
      this.os == null &&
      r.code !== 0 &&
      r.code !== 255 &&
      !r.missing &&
      !r.timedOut &&
      !AUTH_RE.test(r.stderr) &&
      !r.stdout.includes('@@uname') &&
      this.transport.execPowerShell
    ) {
      const winAttempt = await this.sampleWindows(now, wantDisk, wantNetwork, wantNvidia)
      if (winAttempt.ok) return winAttempt
    }

    const sec = parseSections(r.stdout)
    if (r.code !== 0 || !sec.has('end')) return { ok: false, error: classifyFailure(r), message: shortError(r) }
    const result = metricsFromSections(sec, this.counters, now)
    if (!result) return { ok: false, error: 'offline', message: 'unreadable sample' }
    this.counters = result.counters
    if (result.darwin && this.transport.persistent) this.transport.markSessionInitialized?.()
    this.os = result.darwin ? 'darwin' : 'linux'
    if (!result.darwin) {
      this.nvidia = result.counters.staticInfo == null ? null : result.caps.gpuSource === 'nvidia'
      this.hasHybridDgpu = !!result.caps.hasHybridDgpu
    }
    return { ok: true, result, ms: r.ms }
  }

  async procs(): Promise<ProcRow[]> {
    if (this.os === 'win32' && this.transport.execPowerShell) {
      const r = await this.transport.execPowerShell(WIN_PROCS_CMD, 8000)
      if (r.code !== 0) return []
      const now = Date.now()
      const list = parseWinProcs(r.stdout)
      const prev = this.prevWinProcs
      const cores = this.counters?.staticInfo?.nproc ?? prev?.cores ?? 1
      this.prevWinProcs = { at: now, list, cores }
      return winProcRows(prev?.list ?? [], list, prev ? (now - prev.at) / 1000 : 0, cores)
    }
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
