// One warm PowerShell process for the few Windows readings Node cannot make itself (battery,
// per-process CPU, adapter counters). Starting powershell.exe costs hundreds of milliseconds
// and a visible CPU spike, so it is started once, fed one-line commands on stdin, and stopped
// after a quiet minute.

import { spawn, type ChildProcess } from 'node:child_process'
import { track } from '../exec.ts'

export const PS_IDLE_MS = 45_000
export const MAX_PS_BUFFER_BYTES = 4 * 1024 * 1024

interface Pending {
  marker: string
  resolve: (out: string | null) => void
  timer: ReturnType<typeof setTimeout>
}

export class PowerShellHelper {
  private child: ChildProcess | null = null
  private buf = ''
  private queue: Pending[] = []
  private seq = 0
  private idle: ReturnType<typeof setTimeout> | null = null

  private readonly exe: string
  private readonly spawnArgs: string[]
  private readonly idleMs: number

  constructor(
    exe = 'powershell.exe',
    spawnArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
    idleMs = PS_IDLE_MS
  ) {
    this.exe = exe
    this.spawnArgs = spawnArgs
    this.idleMs = idleMs
  }

  private start(): ChildProcess | null {
    if (this.child) return this.child
    let c: ChildProcess
    try {
      c = spawn(this.exe, this.spawnArgs, {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true
      })
    } catch {
      return null
    }
    track(c)
    c.stdout?.setEncoding('utf8')
    c.stdout?.on('data', (d: string) => {
      if (this.child === c) this.onData(d)
    })
    c.stdin?.on('error', () => undefined)
    c.on('error', () => {
      if (this.child === c) this.reset()
    })
    c.on('close', () => {
      if (this.child === c) this.reset()
    })
    this.child = c
    return c
  }

  private onData(d: string): void {
    if (this.buf.length + d.length > MAX_PS_BUFFER_BYTES) {
      this.stop()
      return
    }
    this.buf += d
    for (;;) {
      const head = this.queue[0]
      if (!head) {
        this.buf = ''
        return
      }
      const i = this.buf.indexOf(head.marker)
      if (i < 0) return
      const out = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + head.marker.length).replace(/^\r?\n/, '')
      this.queue.shift()
      clearTimeout(head.timer)
      if (this.queue.length === 0) this.armIdle()
      head.resolve(out.trim())
    }
  }

  private clearIdle(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = null
  }

  private armIdle(): void {
    this.clearIdle()
    if (!this.child || this.queue.length > 0) return
    this.idle = setTimeout(() => this.stop(), this.idleMs)
    this.idle.unref?.()
  }

  private reset(): void {
    this.clearIdle()
    this.child = null
    this.buf = ''
    for (const p of this.queue.splice(0)) {
      clearTimeout(p.timer)
      p.resolve(null)
    }
  }

  /** Runs a single-line PowerShell command and returns its output, or null on failure. */
  query(command: string, timeoutMs = 5000): Promise<string | null> {
    const c = this.start()
    if (!c?.stdin) return Promise.resolve(null)
    this.clearIdle()
    const marker = `@@devmon-${++this.seq}@@`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // A stuck command poisons the stream: restart on the next query.
        this.stop()
      }, timeoutMs)
      const item: Pending = { marker, resolve, timer }
      this.queue.push(item)
      try {
        c.stdin!.write(`try { ${command} } catch { }; Write-Output '${marker}'\n`)
      } catch {
        const idx = this.queue.indexOf(item)
        if (idx >= 0) this.queue.splice(idx, 1)
        clearTimeout(timer)
        this.stop()
        resolve(null)
      }
    })
  }

  stop(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = null
    const c = this.child
    this.reset()
    try {
      c?.stdin?.end('exit\n')
    } catch {
      // stdin already closed
    }
    try {
      c?.kill('SIGKILL')
    } catch {
      // already gone
    }
  }
}
