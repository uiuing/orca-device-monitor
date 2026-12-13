// Official Orca remote focus tracking via read-only `node:sqlite` on
// `$ORCA_USER_DATA_PATH/profiles/*/profile-state.db`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { OrcaFocusReader, resolveOrcaUserDataPath, SQLITE_BUSY_TIMEOUT_MS } from '../src/worker/orca-focus.ts'

function createProfileDb(
  dbPath: string,
  opts: {
    activeHostId?: string | null
    hostScope?: string | null
    visibleWorkspaceHostIds?: string[] | null
    splitParts?: boolean
    legacyActiveHostId?: string | null
    docRevision?: number | null
    metaLegacyRevision?: number | null
    omitWorkspaceSessionDoc?: boolean
  } = {}
): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS profile_state_documents (
        domain TEXT PRIMARY KEY NOT NULL,
        payload TEXT NOT NULL,
        domain_version INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        content_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS profile_state_document_parts_meta (
        domain TEXT PRIMARY KEY NOT NULL,
        domain_version INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        legacy_revision INTEGER
      );
      CREATE TABLE IF NOT EXISTS profile_state_document_parts (
        domain TEXT NOT NULL,
        part_key TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        payload TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        PRIMARY KEY (domain, part_key)
      );
    `)
    const rev = opts.docRevision ?? 10
    db.exec("DELETE FROM profile_state_documents WHERE domain = 'workspaceSession';")
    if (!opts.omitWorkspaceSessionDoc) {
      const wsLegacy = JSON.stringify({
        activeRepoId: null,
        activeWorktreeId: null,
        ...(opts.legacyActiveHostId !== undefined
          ? { activeWorkspaceExecutionHostId: opts.legacyActiveHostId }
          : !opts.splitParts && opts.activeHostId !== undefined
            ? { activeWorkspaceExecutionHostId: opts.activeHostId }
            : {})
      })
      db.prepare(
        `INSERT OR REPLACE INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash)
         VALUES (?, ?, 1, ?, 1700000000000, '0')`
      ).run('workspaceSession', wsLegacy, rev)
    }

    db.exec('DELETE FROM profile_state_document_parts_meta; DELETE FROM profile_state_document_parts;')
    if (opts.splitParts) {
      db.prepare(
        `INSERT OR REPLACE INTO profile_state_document_parts_meta
         (domain, domain_version, revision, updated_at, content_hash, legacy_revision)
         VALUES ('workspaceSession', 1, 12, 1700000000000, '0', ?)`
      ).run(opts.metaLegacyRevision === undefined ? rev : opts.metaLegacyRevision)
      if (opts.activeHostId !== undefined) {
        db.prepare(
          `INSERT OR REPLACE INTO profile_state_document_parts
           (domain, part_key, ordinal, payload, content_hash)
           VALUES ('workspaceSession', '["activeWorkspaceExecutionHostId"]', 1, ?, '0')`
        ).run(JSON.stringify(opts.activeHostId))
      }
    }

    if (opts.hostScope !== undefined || opts.visibleWorkspaceHostIds !== undefined) {
      const uiPayload: Record<string, unknown> = {}
      if (opts.hostScope !== undefined) uiPayload.workspaceHostScope = opts.hostScope
      if (opts.visibleWorkspaceHostIds !== undefined) uiPayload.visibleWorkspaceHostIds = opts.visibleWorkspaceHostIds
      db.prepare(
        `INSERT OR REPLACE INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash)
         VALUES (?, ?, 1, ?, 1700000000000, '0')`
      ).run('ui', JSON.stringify(uiPayload), rev)
    }
  } finally {
    db.close()
  }
}

test('orca-focus: reads runtime:<uuid>, local, ssh:... from both legacy documents and split parts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devmon-focus-'))
  try {
    const prof = join(root, 'profiles', 'local-default')
    mkdirSync(prof, { recursive: true })
    const dbPath = join(prof, 'profile-state.db')

    // 1. Runtime UUID via split parts (overrides stale legacy row)
    createProfileDb(dbPath, {
      splitParts: true,
      activeHostId: 'runtime:env-uuid-ubuntu',
      legacyActiveHostId: 'local',
      hostScope: 'all'
    })
    const reader = new OrcaFocusReader({ userDataPath: root })
    assert.equal(await reader.read(), 'runtime:env-uuid-ubuntu')
    assert.equal(reader.queryCount, 1)

    // Cache hit when mtimeMs unchanged -> 0 additional SQLite queries
    assert.equal(await reader.read(), 'runtime:env-uuid-ubuntu')
    assert.equal(reader.queryCount, 1, 'unchanged mtime costs 0 SQLite queries')

    // 2. Update to ssh:prod and bump mtime -> refreshes cleanly
    createProfileDb(dbPath, { splitParts: true, activeHostId: 'ssh:prod', hostScope: 'local' })
    const future = new Date(Date.now() + 5000)
    utimesSync(dbPath, future, future)
    assert.equal(await reader.read(), 'ssh:prod')
    assert.equal(reader.queryCount, 2, 'updated mtime refreshes focus')

    // 3. Priority: activeWorkspaceExecutionHostId wins over workspaceHostScope; falls back to workspaceHostScope when active is null
    createProfileDb(dbPath, { splitParts: false, activeHostId: null, hostScope: 'runtime:env-gpu' })
    const future2 = new Date(Date.now() + 10_000)
    utimesSync(dbPath, future2, future2)
    const snap = await reader.readSnapshot()
    assert.equal(snap?.activeHostId, null)
    assert.equal(snap?.hostScope, 'runtime:env-gpu')
    assert.equal(snap?.hostId, 'runtime:env-gpu')

    // 4. local host value and ignoring 'all' scope
    createProfileDb(dbPath, { splitParts: false, activeHostId: 'local', hostScope: 'all' })
    const future3 = new Date(Date.now() + 15_000)
    utimesSync(dbPath, future3, future3)
    assert.equal(await reader.read(), 'local')

    createProfileDb(dbPath, { splitParts: false, activeHostId: null, hostScope: 'all' })
    const future4 = new Date(Date.now() + 20_000)
    utimesSync(dbPath, future4, future4)
    assert.equal(await reader.read(), null, 'scope "all" does not assert a single focused host')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('orca-focus: multi-profile picks newest mtimeMs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devmon-focus-multi-'))
  try {
    const p1 = join(root, 'profiles', 'profile-old')
    const p2 = join(root, 'profiles', 'profile-new')
    mkdirSync(p1, { recursive: true })
    mkdirSync(p2, { recursive: true })
    const db1 = join(p1, 'profile-state.db')
    const db2 = join(p2, 'profile-state.db')
    createProfileDb(db1, { splitParts: true, activeHostId: 'ssh:old-box' })
    createProfileDb(db2, { splitParts: true, activeHostId: 'runtime:env-new-box' })
    const oldTime = new Date(Date.now() - 60_000)
    const newTime = new Date(Date.now() + 5000)
    utimesSync(db1, oldTime, oldTime)
    utimesSync(db2, newTime, newTime)

    const reader = new OrcaFocusReader({ userDataPath: root })
    assert.equal(await reader.read(), 'runtime:env-new-box')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('orca-focus: graceful null fallback on missing dir, missing table, or corrupt DB file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devmon-focus-err-'))
  try {
    // Missing directory
    const missingReader = new OrcaFocusReader({ userDataPath: join(root, 'does-not-exist') })
    assert.equal(await missingReader.read(), null)

    // Empty DB with missing tables
    const prof = join(root, 'profiles', 'local-default')
    mkdirSync(prof, { recursive: true })
    const dbPath = join(prof, 'profile-state.db')
    const emptyDb = new DatabaseSync(dbPath)
    emptyDb.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY);')
    emptyDb.close()
    const emptyReader = new OrcaFocusReader({ userDataPath: root })
    assert.equal(await emptyReader.read(), null)

    // Corrupt non-SQLite bytes
    writeFileSync(dbPath, 'this is not a valid sqlite database file at all')
    const future = new Date(Date.now() + 5000)
    utimesSync(dbPath, future, future)
    assert.equal(await emptyReader.read(), null)

    // Default platform path resolution
    assert.equal(
      resolveOrcaUserDataPath({ platform: 'darwin', env: {}, home: '/Users/alice' }),
      '/Users/alice/Library/Application Support/orca'
    )
    assert.equal(
      resolveOrcaUserDataPath({ platform: 'linux', env: { XDG_CONFIG_HOME: '/xdg' }, home: '/home/alice' }),
      '/xdg/orca'
    )
    assert.equal(
      resolveOrcaUserDataPath({ platform: 'linux', env: { ORCA_USER_DATA_PATH: '/custom/orca' }, home: '/home/alice' }),
      '/custom/orca'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('orca-focus: real SQLite WAL uncheckpointed update is detected via -wal/-shm stamp', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devmon-focus-wal-'))
  let writer: DatabaseSync | null = null
  try {
    const prof = join(root, 'profiles', 'local-default')
    mkdirSync(prof, { recursive: true })
    const dbPath = join(prof, 'profile-state.db')
    createProfileDb(dbPath, { splitParts: true, activeHostId: 'local' })

    writer = new DatabaseSync(dbPath)
    writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;')

    const reader = new OrcaFocusReader({ userDataPath: root })
    assert.equal(await reader.read(), 'local')
    assert.equal(reader.queryCount, 1)

    const dbBefore = statSync(dbPath)
    // Write a new active host ONLY into the WAL file without checkpointing into .db
    writer
      .prepare(
        `UPDATE profile_state_document_parts
         SET payload = ?
         WHERE domain = 'workspaceSession' AND part_key = '["activeWorkspaceExecutionHostId"]'`
      )
      .run(JSON.stringify('runtime:env-wal-host'))

    const dbAfter = statSync(dbPath)
    assert.equal(dbAfter.size, dbBefore.size, 'main .db file stays uncheckpointed')
    assert.ok(statSync(`${dbPath}-wal`).size > 0, 'update lives in .db-wal')

    assert.equal(await reader.read(), 'runtime:env-wal-host', 'WAL sidecar stamp change refreshes focus')
    assert.equal(reader.queryCount, 2)

    // Bumping -shm sidecar mtime also invalidates cache stamp
    const shmPath = `${dbPath}-shm`
    const future = new Date(Date.now() + 8000)
    utimesSync(shmPath, future, future)
    assert.equal(await reader.read(), 'runtime:env-wal-host')
    assert.equal(reader.queryCount, 3, '-shm sidecar change triggers fresh read')
  } finally {
    try {
      writer?.close()
    } catch {
      // ignore close error
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('orca-focus: transient SQLITE_BUSY never poisons cache and passes busy timeout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devmon-focus-busy-'))
  try {
    const prof = join(root, 'profiles', 'local-default')
    mkdirSync(prof, { recursive: true })
    const dbPath = join(prof, 'profile-state.db')
    createProfileDb(dbPath, { splitParts: true, activeHostId: 'ssh:busy-recover' })

    let attempts = 0
    const seenTimeouts: number[] = []
    const reader = new OrcaFocusReader({
      userDataPath: root,
      openDb: (p, opts) => {
        attempts++
        seenTimeouts.push(opts.timeout)
        assert.equal(opts.readOnly, true)
        if (attempts === 1) {
          throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
        }
        return new DatabaseSync(p, opts)
      }
    })

    // First attempt hits transient SQLITE_BUSY -> returns null, MUST NOT poison cache for this stamp
    assert.equal(await reader.read(), null)
    assert.equal(attempts, 1)

    // Immediate retry on the exact same DB stamp succeeds cleanly without waiting for mtime change
    assert.equal(await reader.read(), 'ssh:busy-recover')
    assert.equal(attempts, 2)
    assert.equal(reader.queryCount, 1)
    assert.deepEqual(seenTimeouts, [SQLITE_BUSY_TIMEOUT_MS, SQLITE_BUSY_TIMEOUT_MS])

    // Subsequent read hits cache (0 extra opens)
    assert.equal(await reader.read(), 'ssh:busy-recover')
    assert.equal(attempts, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('orca-focus: prefers orca-profile-index.json activeProfileId over newer mtime, ignores multi-host scope, checks parts revision', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devmon-focus-acc-'))
  try {
    const pActive = join(root, 'profiles', 'profile-active')
    const pNewer = join(root, 'profiles', 'profile-newer')
    mkdirSync(pActive, { recursive: true })
    mkdirSync(pNewer, { recursive: true })
    const dbActive = join(pActive, 'profile-state.db')
    const dbNewer = join(pNewer, 'profile-state.db')

    createProfileDb(dbActive, { splitParts: true, activeHostId: 'runtime:env-indexed-active' })
    createProfileDb(dbNewer, { splitParts: true, activeHostId: 'ssh:newer-unselected' })
    const oldTime = new Date(Date.now() - 60_000)
    const newTime = new Date(Date.now() + 10_000)
    utimesSync(dbActive, oldTime, oldTime)
    utimesSync(dbNewer, newTime, newTime)

    writeFileSync(
      join(root, 'orca-profile-index.json'),
      JSON.stringify({
        activeProfileId: 'profile-active',
        profiles: [{ id: 'profile-active' }, { id: 'profile-newer' }]
      })
    )

    const reader = new OrcaFocusReader({ userDataPath: root })
    assert.equal(await reader.read(), 'runtime:env-indexed-active', 'activeProfileId from orca-profile-index.json wins over newer mtime')

    // Unmatched activeProfileId in index falls back to newest mtimeMs
    writeFileSync(
      join(root, 'orca-profile-index.json'),
      JSON.stringify({
        activeProfileId: 'profile-missing',
        profiles: [{ id: 'profile-missing' }]
      })
    )
    assert.equal(await reader.read(), 'ssh:newer-unselected', 'unmatched index falls back to newest mtime')

    // Multi-host sidebar selection (visibleWorkspaceHostIds.length > 1) ignores stale workspaceHostScope
    writeFileSync(
      join(root, 'orca-profile-index.json'),
      JSON.stringify({
        activeProfileId: 'profile-active',
        profiles: [{ id: 'profile-active' }]
      })
    )
    createProfileDb(dbActive, {
      splitParts: false,
      activeHostId: null,
      hostScope: 'ssh:stale-scope',
      visibleWorkspaceHostIds: ['local', 'ssh:stale-scope']
    })
    const bump1 = new Date(Date.now() + 15_000)
    utimesSync(dbActive, bump1, bump1)
    assert.equal(await reader.read(), null, 'multi-host visibleWorkspaceHostIds ignores stale workspaceHostScope')

    // Single-host visibleWorkspaceHostIds still allows workspaceHostScope
    createProfileDb(dbActive, {
      splitParts: false,
      activeHostId: null,
      hostScope: 'ssh:single-scope',
      visibleWorkspaceHostIds: ['ssh:single-scope']
    })
    const bump2 = new Date(Date.now() + 20_000)
    utimesSync(dbActive, bump2, bump2)
    assert.equal(await reader.read(), 'ssh:single-scope')

    // partsAuthoritative requires docRevision != null && legacyRev === docRevision:
    // 1) Missing workspaceSession document row -> parts are NOT authoritative
    createProfileDb(dbActive, {
      omitWorkspaceSessionDoc: true,
      splitParts: true,
      activeHostId: 'runtime:orphan-part',
      metaLegacyRevision: 10,
      hostScope: 'all'
    })
    const bump3 = new Date(Date.now() + 25_000)
    utimesSync(dbActive, bump3, bump3)
    assert.equal(await reader.read(), null, 'split parts ignored when workspaceSession document row is absent')

    // 2) Revision mismatch (docRevision !== legacy_revision) -> falls back to document row payload
    createProfileDb(dbActive, {
      splitParts: true,
      docRevision: 15,
      metaLegacyRevision: 10,
      activeHostId: 'runtime:stale-part',
      legacyActiveHostId: 'ssh:fresh-doc'
    })
    const bump4 = new Date(Date.now() + 30_000)
    utimesSync(dbActive, bump4, bump4)
    assert.equal(await reader.read(), 'ssh:fresh-doc', 'revision mismatch reads authoritative document row')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
