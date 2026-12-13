// Read-only Orca remote focus reader via Node's built-in `node:sqlite`.
//
// Reads `$ORCA_USER_DATA_PATH/profiles/*/profile-state.db` (preferring the active profile
// recorded in `orca-profile-index.json`, falling back to the platform default Orca userData
// directory when unset) to resolve the active execution host:
//   1. `workspaceSession.activeWorkspaceExecutionHostId` (respecting Orca's split-domain
//      storage in `profile_state_document_parts` + `profile_state_document_parts_meta` when
//      authoritative, falling back to `profile_state_documents`).
//   2. `ui.workspaceHostScope` from `profile_state_documents` (ignoring `'all'` and multi-host
//      sidebar selections where `ui.visibleWorkspaceHostIds.length > 1`).
//
// Strictly read-only, zero subprocesses, mtime/size-cached (covering `.db`, `.db-wal`, and
// `.db-shm`) so unchanged profiles cost 0 SQLite queries, and gracefully degrades to `null`
// without poisoning the cache on transient locks or read failures.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const SQLITE_BUSY_TIMEOUT_MS = 1500

export interface SqliteStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined
}

export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement
  close(): void
}

export interface OrcaFocusOptions {
  userDataPath?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  /** Optional DB opener override for tests. */
  openDb?: (dbPath: string, options: { readOnly: boolean; timeout: number }) => SqliteDatabase
}

export interface OrcaFocusSnapshot {
  dbPath: string
  activeHostId: string | null
  hostScope: string | null
  /** Resolved host ID (`activeHostId` takes priority over `hostScope`). */
  hostId: string | null
}

type DatabaseSyncCtor = new (path: string, options?: { readOnly?: boolean; timeout?: number }) => SqliteDatabase

let sqliteLoader: Promise<DatabaseSyncCtor | null> | null = null

async function loadDatabaseSync(): Promise<DatabaseSyncCtor | null> {
  if (!sqliteLoader) {
    sqliteLoader = import('node:sqlite')
      .then((m) => (typeof m.DatabaseSync === 'function' ? (m.DatabaseSync as unknown as DatabaseSyncCtor) : null))
      .catch(() => null)
  }
  return sqliteLoader
}

/** Resolves Orca's userData directory matching Orca's platform defaults. */
export function resolveOrcaUserDataPath(opts: OrcaFocusOptions = {}): string {
  const env = opts.env ?? process.env
  if (opts.userDataPath?.trim()) return opts.userDataPath.trim()
  if (env.ORCA_USER_DATA_PATH?.trim()) return env.ORCA_USER_DATA_PATH.trim()
  const platform = opts.platform ?? process.platform
  const home = opts.home ?? homedir()
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'orca')
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'orca')
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca')
}

interface DbCandidate {
  path: string
  mtimeMs: number
  stamp: string
}

function statDb(dbPath: string): DbCandidate | null {
  try {
    const st = statSync(dbPath)
    if (!st.isFile()) return null
    let walMtime = 0
    let walSize = 0
    try {
      const wst = statSync(`${dbPath}-wal`)
      if (wst.isFile()) {
        walMtime = wst.mtimeMs
        walSize = wst.size
      }
    } catch {
      // no WAL sidecar
    }
    let shmMtime = 0
    let shmSize = 0
    try {
      const sst = statSync(`${dbPath}-shm`)
      if (sst.isFile()) {
        shmMtime = sst.mtimeMs
        shmSize = sst.size
      }
    } catch {
      // no SHM sidecar
    }
    return {
      path: dbPath,
      mtimeMs: Math.max(st.mtimeMs, walMtime, shmMtime),
      stamp: `${st.mtimeMs}:${st.size}:${walMtime}:${walSize}:${shmMtime}:${shmSize}`
    }
  } catch {
    return null
  }
}

const VALID_PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

function readActiveProfileId(userDataPath: string): string | null {
  const indexPath = join(userDataPath, 'orca-profile-index.json')
  for (const candidate of [indexPath, `${indexPath}.bak`]) {
    try {
      if (!existsSync(candidate)) continue
      const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const rec = parsed as Record<string, unknown>
      const id = rec.activeProfileId
      if (typeof id !== 'string' || !VALID_PROFILE_ID.test(id)) continue
      if (Array.isArray(rec.profiles)) {
        const matched = rec.profiles.some(
          (p) => p && typeof p === 'object' && !Array.isArray(p) && (p as Record<string, unknown>).id === id
        )
        if (!matched) continue
      }
      return id
    } catch {
      // try backup or fall back to mtime scan
    }
  }
  return null
}

/**
 * Finds the active `profile-state.db` under `userDataPath/profiles/*`.
 * Prefers `activeProfileId` from `orca-profile-index.json`, falling back to newest `mtimeMs`.
 */
export function findLatestProfileStateDb(userDataPath: string): DbCandidate | null {
  const profilesDir = join(userDataPath, 'profiles')
  const activeProfileId = readActiveProfileId(userDataPath)
  if (activeProfileId) {
    const indexed = statDb(join(profilesDir, activeProfileId, 'profile-state.db'))
    if (indexed) return indexed
  }

  let best: DbCandidate | null = null
  const consider = (p: string) => {
    const c = statDb(p)
    if (c && (!best || c.mtimeMs > best.mtimeMs)) best = c
  }
  try {
    if (existsSync(profilesDir)) {
      for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        consider(join(profilesDir, entry.name, 'profile-state.db'))
      }
    }
  } catch {
    // unreadable profiles directory
  }
  if (!best) consider(join(userDataPath, 'profile-state.db'))
  return best
}

function normalizeExecutionHostId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s || s === 'all') return null
  if (s === 'local') return 'local'
  if (/^(?:runtime|ssh):[^\s]{1,256}$/.test(s)) return s
  return null
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function queryProfileFocus(db: SqliteDatabase, dbPath: string): OrcaFocusSnapshot {
  let activeHostId: string | null = null
  let hostScope: string | null = null

  // 1. Read workspaceSession.activeWorkspaceExecutionHostId (split parts if authoritative, else document row).
  let docRevision: number | null = null
  let docPayload: string | null = null
  try {
    const row = db
      .prepare("SELECT revision, payload FROM profile_state_documents WHERE domain = 'workspaceSession'")
      .get()
    if (row) {
      if (typeof row.revision === 'number' && Number.isSafeInteger(row.revision)) docRevision = row.revision
      if (typeof row.payload === 'string') docPayload = row.payload
    }
  } catch {
    // missing table or column
  }

  let partsAuthoritative = false
  try {
    const meta = db
      .prepare("SELECT legacy_revision FROM profile_state_document_parts_meta WHERE domain = 'workspaceSession'")
      .get()
    if (meta) {
      const legacyRev = typeof meta.legacy_revision === 'number' ? meta.legacy_revision : null
      if (docRevision != null && legacyRev === docRevision) partsAuthoritative = true
    }
  } catch {
    // older schema without split-parts tables
  }

  if (partsAuthoritative) {
    try {
      const part = db
        .prepare(
          `SELECT payload FROM profile_state_document_parts
           WHERE domain = 'workspaceSession' AND part_key = '["activeWorkspaceExecutionHostId"]'`
        )
        .get()
      if (part) activeHostId = normalizeExecutionHostId(parseJson(part.payload))
    } catch {
      // missing parts table
    }
  } else if (docPayload != null) {
    const parsed = parseJson(docPayload)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      activeHostId = normalizeExecutionHostId((parsed as Record<string, unknown>).activeWorkspaceExecutionHostId)
    }
  }

  // 2. Read ui.workspaceHostScope from profile_state_documents (ignored when multiple hosts are selected).
  try {
    const uiRow = db.prepare("SELECT payload FROM profile_state_documents WHERE domain = 'ui'").get()
    if (uiRow && typeof uiRow.payload === 'string') {
      const parsed = parseJson(uiRow.payload)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const ui = parsed as Record<string, unknown>
        const multiHostSelected = Array.isArray(ui.visibleWorkspaceHostIds) && ui.visibleWorkspaceHostIds.length > 1
        if (!multiHostSelected) {
          hostScope = normalizeExecutionHostId(ui.workspaceHostScope)
        }
      }
    }
  } catch {
    // missing table or malformed payload
  }

  return {
    dbPath,
    activeHostId,
    hostScope,
    hostId: activeHostId ?? hostScope ?? null
  }
}

export class OrcaFocusReader {
  private readonly opts: OrcaFocusOptions
  private cache: { path: string; stamp: string; snapshot: OrcaFocusSnapshot } | null = null
  /** Number of SQLite queries actually executed (for verifying mtime cache hits). */
  queryCount = 0

  constructor(opts: OrcaFocusOptions = {}) {
    this.opts = opts
  }

  /** Reads full focus details (0 SQLite queries when DB, WAL, and SHM mtime/size are unchanged). */
  async readSnapshot(): Promise<OrcaFocusSnapshot | null> {
    const userDataPath = resolveOrcaUserDataPath(this.opts)
    const cand = findLatestProfileStateDb(userDataPath)
    if (!cand) {
      this.cache = null
      return null
    }
    if (this.cache && this.cache.path === cand.path && this.cache.stamp === cand.stamp) {
      return this.cache.snapshot
    }
    const openDb = this.opts.openDb
    let DatabaseSync: DatabaseSyncCtor | null = null
    if (!openDb) {
      DatabaseSync = await loadDatabaseSync()
      if (!DatabaseSync) return null
    }
    let db: SqliteDatabase | null = null
    try {
      const openOpts = { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS }
      db = openDb ? openDb(cand.path, openOpts) : new DatabaseSync!(cand.path, openOpts)
      this.queryCount++
      const snap = queryProfileFocus(db, cand.path)
      this.cache = { path: cand.path, stamp: cand.stamp, snapshot: snap }
      return snap
    } catch {
      // Never cache null on transient lock/read failures; allow the next tick to retry cleanly.
      this.cache = null
      return null
    } finally {
      try {
        db?.close()
      } catch {
        // ignore close error
      }
    }
  }

  /** Returns the focused Orca execution host ID (`runtime:...`, `ssh:...`, `local`), or `null`. */
  async read(): Promise<string | null> {
    const snap = await this.readSnapshot()
    return snap?.hostId ?? null
  }
}
