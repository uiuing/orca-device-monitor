// Persistent `ssh -T ... sh -s` session pool with LRU eviction, idle auto-close, frame
// sentinels, buffer caps, and crash/timeout recovery. Eliminates per-tick `ssh` spawn and
// remote shell fork overhead on macOS/Linux (dropping LAN RTT to ~1–3 ms) and eliminates
// full SSH handshakes on Windows clients where OpenSSH lacks ControlMaster.

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { validSshHost } from '../shared/prefs.ts'
import { track, type ExecResult } from './exec.ts'

export const DEFAULT_MAX_SSH_SESSIONS = 10
export const DEFAULT_SSH_IDLE_MS = 90_000
export const MAX_SSH_BUFFER_BYTES = 4 * 1024 * 1024
const MAX_STDERR_BYTES = 16 * 1024

export interface SshPoolOptions {
  maxSessions?: number
  idleMs?: number
  maxBufferBytes?: number
  /** Custom spawn command/args factory for deterministic tests. */
  spawnArgs?: (dest: string) => { cmd: string; args: string[] }
}

interface PendingCommand {
  marker: string
  startedAt: number
  timeoutMs: number
  timer: ReturnType<typeof setTimeout>
  resolve: (res: ExecResult) => void
}

export class PersistentSshSession {
  readonly dest: string
  private readonly spawnFactory: (dest: string) => { cmd: string; args: string[] }
  private readonly idleMs: number
  private readonly maxBufferBytes: number
  private readonly onEvict: () => void
  private child: ChildProcess | null = null
  private buf = ''
  private stderrBuf = ''
  private queue: PendingCommand[] = []
  private seq = 0
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private _lastUsed = Date.now()
  private _initialized = false
  private _succeededOnce = false

  constructor(
    dest: string,
    opts: {
      spawnFactory: (dest: string) => { cmd: string; args: string[] }
      idleMs: number
      maxBufferBytes: number
      onEvict: () => void
    }
  ) {
    this.dest = dest
    this.spawnFactory = opts.spawnFactory
    this.idleMs = opts.idleMs
    this.maxBufferBytes = opts.maxBufferBytes
    this.onEvict = opts.onEvict
  }

  get lastUsed(): number {
    return this._lastUsed
  }

  get busy(): boolean {
    return this.queue.length > 0
  }

  get alive(): boolean {
    return this.child != null
  }

  /** Whether the currently running remote shell has completed its one-time init script. */
  get initialized(): boolean {
    return this._initialized && this.child != null
  }

  markInitialized(): void {
    if (this.child != null) this._initialized = true
  }

  /** True once at least one framed command has completed cleanly on this destination. */
  get succeededOnce(): boolean {
    return this._succeededOnce
  }

  private clearIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdle(): void {
    this.clearIdle()
    if (!this.child || this.queue.length > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.queue.length === 0) this.closeSync()
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  private ensureChild(): { child: ChildProcess | null; missing: boolean } {
    if (this.child) return { child: this.child, missing: false }
    const { cmd, args } = this.spawnFactory(this.dest)
    let c: ChildProcess
    try {
      c = spawn(cmd, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, LC_ALL: 'C' },
        windowsHide: true
      })
    } catch (e) {
      return { child: null, missing: (e as NodeJS.ErrnoException)?.code === 'ENOENT' }
    }
    track(c)
    this.child = c
    this._initialized = false
    this.buf = ''
    this.stderrBuf = ''
    c.stdout?.setEncoding('utf8')
    c.stderr?.setEncoding('utf8')
    c.stdout?.on('data', (chunk: string) => {
      if (this.child === c) this.onStdout(chunk)
    })
    c.stderr?.on('data', (chunk: string) => {
      if (this.child === c && this.stderrBuf.length < MAX_STDERR_BYTES) {
        this.stderrBuf += chunk.slice(0, MAX_STDERR_BYTES - this.stderrBuf.length)
      }
    })
    c.stdin?.on('error', () => undefined)
    c.on('error', (err: NodeJS.ErrnoException) => {
      if (this.child === c) this.failAll(null, false, err.code === 'ENOENT')
    })
    c.on('close', (code) => {
      if (this.child === c) this.failAll(code === 0 ? null : code, false, false)
    })
    return { child: c, missing: false }
  }

  private onStdout(chunk: string): void {
    if (this.buf.length + chunk.length > this.maxBufferBytes) {
      this.killAndFail('buffer limit exceeded', false)
      return
    }
    this.buf += chunk
    for (;;) {
      const head = this.queue[0]
      if (!head) {
        // Discard stray asynchronous output when no command is pending.
        if (this.buf.length > 4096) this.buf = ''
        return
      }
      const idx = this.buf.indexOf(head.marker)
      if (idx < 0) return
      const lineEnd = this.buf.indexOf('\n', idx + head.marker.length)
      if (lineEnd < 0) return
      const out = this.buf.slice(0, idx).replace(/\r?\n$/, '')
      const meta = this.buf.slice(idx + head.marker.length, lineEnd).trim()
      this.buf = this.buf.slice(lineEnd + 1)
      const codeNum = meta.startsWith(':') ? Number(meta.slice(1)) : 0
      const code = Number.isInteger(codeNum) ? codeNum : 0
      this.queue.shift()
      clearTimeout(head.timer)
      const stderr = this.stderrBuf
      this.stderrBuf = ''
      this._lastUsed = Date.now()
      this._succeededOnce = true
      head.resolve({
        code,
        stdout: out,
        stderr,
        timedOut: false,
        ms: Math.round((performance.now() - head.startedAt) * 10) / 10,
        missing: false
      })
      if (this.queue.length === 0) this.armIdle()
    }
  }

  private failAll(code: number | null, timedOut: boolean, missing: boolean, extraErr?: string): void {
    this.clearIdle()
    this.child = null
    this._initialized = false
    const errText = extraErr ? (this.stderrBuf ? `${this.stderrBuf}\n${extraErr}` : extraErr) : this.stderrBuf
    this.buf = ''
    this.stderrBuf = ''
    for (const p of this.queue.splice(0)) {
      clearTimeout(p.timer)
      p.resolve({
        code,
        stdout: '',
        stderr: errText,
        timedOut,
        ms: Math.round((performance.now() - p.startedAt) * 10) / 10,
        missing
      })
    }
    this.onEvict()
  }

  private terminateChild(c: ChildProcess | null): void {
    if (!c) return
    try {
      c.stdin?.destroy()
      c.stdout?.destroy()
      c.stderr?.destroy()
    } catch {
      // streams already closed
    }
    try {
      c.kill('SIGKILL')
    } catch {
      // already exited
    }
  }

  private killAndFail(reason: string, timedOut: boolean): void {
    const c = this.child
    this.failAll(null, timedOut, false, timedOut ? '' : reason)
    this.terminateChild(c)
  }

  exec(script: string, timeoutMs: number): Promise<ExecResult> {
    this.clearIdle()
    this._lastUsed = Date.now()
    const { child, missing } = this.ensureChild()
    if (!child || !child.stdin) {
      return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, ms: 0, missing })
    }
    if (this.queue.length === 0) this.stderrBuf = ''
    const token = randomBytes(4).toString('hex')
    const marker = `@@DM_${++this.seq}_${token}@@`
    const startedAt = performance.now()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // Timeout poisons stream alignment: kill session cleanly so the next call reconnects fresh.
        this.killAndFail('timeout', true)
      }, timeoutMs)
      const item: PendingCommand = { marker, startedAt, timeoutMs, timer, resolve }
      this.queue.push(item)
      const payload = `${script}\nprintf '\\n${marker}:%d\\n' "$?"\n`
      try {
        child.stdin!.write(payload)
      } catch {
        this.killAndFail('stdin write failed', false)
      }
    })
  }

  closeSync(): void {
    this.clearIdle()
    const c = this.child
    this.failAll(null, false, false)
    if (c) {
      try {
        c.stdin?.end('exit\n')
      } catch {
        // already closed
      }
      this.terminateChild(c)
    }
  }
}

export function defaultPersistentSshArgs(dest: string): { cmd: string; args: string[] } {
  return {
    cmd: 'ssh',
    args: [
      '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=3',
      '-o', 'ServerAliveInterval=3',
      '-o', 'ServerAliveCountMax=2',
      '-o', 'LogLevel=ERROR',
      '--',
      dest,
      // perf(ssh): probe Darwin before reading stdin so exec cannot discard buffered frames.
      `sh -c 'if [ "$(uname -s 2>/dev/null)" = Darwin ] && [ -x /bin/zsh ] && /bin/zsh --emulate sh -f -c "zmodload zsh/datetime" </dev/null 2>/dev/null; then exec /bin/zsh --emulate sh -f -s; fi; exec sh -s'`
    ]
  }
}

/** LRU-bounded pool of persistent `ssh -T ... sh -s` sessions across remote destinations. */
export class SshSessionPool {
  private readonly maxSessions: number
  private readonly idleMs: number
  private readonly maxBufferBytes: number
  private readonly spawnFactory: (dest: string) => { cmd: string; args: string[] }
  private readonly sessions = new Map<string, PersistentSshSession>()

  constructor(opts: SshPoolOptions = {}) {
    this.maxSessions = Math.max(1, opts.maxSessions ?? DEFAULT_MAX_SSH_SESSIONS)
    this.idleMs = Math.max(1000, opts.idleMs ?? DEFAULT_SSH_IDLE_MS)
    this.maxBufferBytes = Math.max(64 * 1024, opts.maxBufferBytes ?? MAX_SSH_BUFFER_BYTES)
    this.spawnFactory = opts.spawnArgs ?? defaultPersistentSshArgs
  }

  get size(): number {
    return this.sessions.size
  }

  get(dest: string): PersistentSshSession {
    if (!validSshHost(dest)) throw new Error('invalid ssh host')
    const existing = this.sessions.get(dest)
    if (existing) return existing
    this.evictIfNeeded()
    const session = new PersistentSshSession(dest, {
      spawnFactory: this.spawnFactory,
      idleMs: this.idleMs,
      maxBufferBytes: this.maxBufferBytes,
      onEvict: () => {
        if (this.sessions.get(dest) === session) this.sessions.delete(dest)
      }
    })
    this.sessions.set(dest, session)
    return session
  }

  private evictIfNeeded(): void {
    while (this.sessions.size >= this.maxSessions) {
      let oldest: PersistentSshSession | null = null
      for (const s of this.sessions.values()) {
        if (s.busy) continue
        if (!oldest || s.lastUsed < oldest.lastUsed) oldest = s
      }
      if (!oldest) break
      this.sessions.delete(oldest.dest)
      oldest.closeSync()
    }
  }

  close(dest: string): void {
    const s = this.sessions.get(dest)
    if (!s) return
    this.sessions.delete(dest)
    s.closeSync()
  }

  closeAll(): void {
    for (const s of [...this.sessions.values()]) {
      s.closeSync()
    }
    this.sessions.clear()
  }
}

let sharedPool: SshSessionPool | null = null

export function getSharedSshPool(): SshSessionPool {
  if (!sharedPool) sharedPool = new SshSessionPool()
  return sharedPool
}

export function closeSharedSshPool(): void {
  sharedPool?.closeAll()
  sharedPool = null
}
