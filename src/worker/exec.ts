// Child processes, all through one place: argument vectors only (never a shell string built
// from user input), a hard timeout, an output cap, and a registry so nothing outlives the
// worker. `liveChildren()` lets tests and the smoke run prove no process leaked.

import { spawn, type ChildProcess } from 'node:child_process'

const live = new Set<ChildProcess>()

export interface ExecResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  ms: number
  /** The binary could not be started (not installed). */
  missing: boolean
}

export interface ExecOptions {
  timeoutMs: number
  input?: string
  maxBytes?: number
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}

export function run(cmd: string, args: string[], o: ExecOptions): Promise<ExecResult> {
  if (o.signal?.aborted) {
    return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, ms: 0, missing: false })
  }
  const t0 = Date.now()
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(cmd, args, {
        stdio: [o.input != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: o.env ?? { ...process.env, LC_ALL: 'C' },
        windowsHide: true
      })
    } catch {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, ms: 0, missing: true })
      return
    }
    live.add(child)
    const max = o.maxBytes ?? 4 * 1024 * 1024
    let out = '', err = '', size = 0, timedOut = false, done = false
    const finish = (code: number | null, missing = false) => {
      if (done) return
      done = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      live.delete(child)
      resolve({ code, stdout: out, stderr: err, timedOut, ms: Date.now() - t0, missing })
    }
    const kill = () => {
      try {
        child.kill('SIGKILL')
      } catch {
        // already gone
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, o.timeoutMs)
    const onAbort = () => kill()
    o.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => {
      size += d.length
      if (size <= max) out += d
      else kill()
    })
    child.stderr?.on('data', (d: string) => {
      if (err.length < 16384) err += d
    })
    child.on('error', (e: NodeJS.ErrnoException) => finish(null, e.code === 'ENOENT'))
    child.on('close', (code) => finish(code))
    if (o.input != null && child.stdin) {
      child.stdin.on('error', () => undefined)
      child.stdin.end(o.input)
    }
  })
}

/** Registers a long-lived child (such as the Windows helper) so shutdown and leak checks see it. */
export function track(child: ChildProcess): void {
  live.add(child)
  child.once('close', () => live.delete(child))
}

/** Children still running; zero once every call has settled. */
export const liveChildren = (): number => live.size

/** Kills every child still running (worker shutdown). */
export function killAll(): void {
  for (const c of live) {
    try {
      c.kill('SIGKILL')
    } catch {
      // already gone
    }
  }
  live.clear()
}

const whichCache = new Map<string, boolean>()

/** Whether a command exists on PATH, resolved once without spawning a shell. */
export async function has(cmd: string): Promise<boolean> {
  const hit = whichCache.get(cmd)
  if (hit != null) return hit
  const { access } = await import('node:fs/promises')
  const { constants } = await import('node:fs')
  const path = await import('node:path')
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const d of dirs) {
    for (const e of exts) {
      try {
        await access(path.join(d, cmd + e), constants.X_OK)
        whichCache.set(cmd, true)
        return true
      } catch {
        // keep looking
      }
    }
  }
  whichCache.set(cmd, false)
  return false
}

export function resetWhichCache(): void {
  whichCache.clear()
}
