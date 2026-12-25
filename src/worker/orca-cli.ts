// Orca CLI discovery and read-only ~/.ssh/config parsing.
//
// `resolveOrcaCli()` probes known Orca binary locations per platform so worker processes with
// a minimal PATH still locate the CLI reliably. `parseOrcaEnvironments` and `parseOrcaHosts`
// accept both `--json` output and plain-text CLI output. `parseSshConfig` extracts non-wildcard
// SSH host aliases while filtering pure git-hosting domains.

import { accessSync, constants, existsSync } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, parse as parsePath, posix, resolve, win32 as win32Path } from 'node:path'
import { validSshHost } from '../shared/prefs.ts'
import { run } from './exec.ts'

export interface ResolveCliOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  execPath?: string
  isExecutable?: (filePath: string) => boolean
  lookupPath?: (cmd: string) => string | null
}

function defaultIsExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (platform === 'win32') return existsSync(filePath)
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultLookupPath(cmd: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, isExec: (p: string) => boolean): string | null {
  const dirs = (env.PATH ?? '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean)
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  const joiner = platform === 'win32' ? win32Path.join : join
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = joiner(dir, cmd + ext)
      if (isExec(full)) return full
    }
  }
  return null
}

function darwinBundleCliCandidates(execPath: string): string[] {
  if (!execPath) return []
  const out: string[] = []
  const add = (p: string) => {
    if (p && !out.includes(p)) out.push(p)
  }
  const dir = posix.dirname(execPath)
  add(posix.resolve(dir, '../Resources/bin/orca'))
  let cur = dir
  for (;;) {
    if (/\.app$/i.test(cur)) {
      add(posix.join(cur, 'Contents', 'Resources', 'bin', 'orca'))
    }
    const parent = posix.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return out
}

/**
 * Resolves the Orca CLI executable path.
 * Checks `ORCA_CLI_COMMAND` first, then ordered platform-specific installation paths,
 * falling back to `'orca'` on PATH.
 */
export function resolveOrcaCli(opts: ResolveCliOptions = {}): string {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const home = opts.home ?? homedir()
  const execPath = opts.execPath ?? process.execPath
  const isExec = opts.isExecutable ?? ((p: string) => defaultIsExecutable(p, platform))
  const lookup = opts.lookupPath ?? ((cmd: string) => defaultLookupPath(cmd, env, platform, isExec))

  const override = env.ORCA_CLI_COMMAND?.trim()
  if (override) return override

  if (platform === 'darwin') {
    const candidates = [
      ...darwinBundleCliCandidates(execPath),
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      posix.join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
      posix.join(home, '.local', 'bin', 'orca'),
      posix.join(home, '.orca', 'cli', 'bin', 'orca'),
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca'
    ]
    for (const p of candidates) {
      if (isExec(p)) return p
    }
    return 'orca'
  }

  if (platform === 'linux') {
    const candidates = [
      join(home, '.orca', 'cli', 'bin', 'orca'),
      join(home, '.config', 'orca', 'cli', 'bin', 'orca'),
      '/opt/orca-server/orcad/bin/orca',
      '/opt/orca-server/bin/orca-ide',
      '/usr/local/bin/orca'
    ]
    for (const p of candidates) {
      if (isExec(p)) return p
    }
    const ide = lookup('orca-ide')
    if (ide) return ide
    return 'orca'
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || win32Path.join(home, 'AppData', 'Local')
    const userProfile = env.USERPROFILE || home
    const candidates = [
      win32Path.join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
      win32Path.join(userProfile, '.orca', 'cli', 'bin', 'orca.exe')
    ]
    for (const p of candidates) {
      if (isExec(p)) return p
    }
    return 'orca'
  }

  return 'orca'
}

export interface OrcaEnvEntry {
  id: string
  name: string
  endpoint?: string
  sshTargetId?: string
}

export interface ExcludedOrcaEnv {
  id: string
  name: string
  reason: 'ephemeral-vm' | 'wsl'
}

export interface OrcaHostEntry {
  kind: 'local' | 'ssh' | 'environment'
  id: string
  name: string
  machineName?: string
  platform?: string
}

export interface OrcaCliDiscovery {
  localName: string | null
  environments: OrcaEnvEntry[]
  sshHosts: { id: string; name: string }[]
  excludedEnvs?: ExcludedOrcaEnv[]
}

const stripQuotes = (s: string): string => s.replace(/^(['"])(.*)\1$/, '$2').trim()

function skippedEnvReason(o: Record<string, unknown>): 'ephemeral-vm' | 'wsl' | null {
  if (o.source === 'ephemeral-vm') return 'ephemeral-vm'
  const dep = o.orcadDeployment && typeof o.orcadDeployment === 'object' ? (o.orcadDeployment as Record<string, unknown>) : null
  if (dep?.kind === 'wsl') return 'wsl'
  return null
}

function extractEnvJsonList(stdout: string): unknown[] | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as {
      result?: { environments?: unknown[] }
      environments?: unknown[]
    } | unknown[]
    return Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.result?.environments)
        ? parsed.result.environments
        : Array.isArray(parsed?.environments)
          ? parsed.environments
          : null
  } catch {
    return null
  }
}

/** Extracts `ephemeral-vm` and `wsl` environments excluded from paired server discovery. */
export function parseExcludedOrcaEnvironments(stdout: string): ExcludedOrcaEnv[] {
  const list = extractEnvJsonList(stdout)
  if (!list) return []
  const out: ExcludedOrcaEnv[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const reason = skippedEnvReason(o)
    if (!reason) continue
    const id = typeof o.id === 'string' ? o.id.trim() : ''
    const name = typeof o.name === 'string' ? o.name.trim() : ''
    if (id && name) out.push({ id, name, reason })
  }
  return out
}

/** Parses `orca environment list --json` output or its plain-text fallback. */
export function parseOrcaEnvironments(stdout: string): OrcaEnvEntry[] {
  const trimmed = stdout.trim()
  if (!trimmed) return []
  const list = extractEnvJsonList(trimmed)
  if (list) {
    const out: OrcaEnvEntry[] = []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const o = item as Record<string, unknown>
      if (skippedEnvReason(o)) continue
      const id = typeof o.id === 'string' ? o.id.trim() : ''
      const name = typeof o.name === 'string' ? o.name.trim() : ''
      if (!id || !name) continue
      const endpoints = Array.isArray(o.endpoints) ? o.endpoints : []
      const firstEp = endpoints[0] && typeof endpoints[0] === 'object' ? (endpoints[0] as Record<string, unknown>).endpoint : undefined
      const dep = o.orcadDeployment && typeof o.orcadDeployment === 'object' ? (o.orcadDeployment as Record<string, unknown>) : null
      const sshTargetId = typeof dep?.sshTargetId === 'string' && dep.sshTargetId.trim() ? dep.sshTargetId.trim() : undefined
      out.push({
        id,
        name,
        ...(typeof firstEp === 'string' && firstEp ? { endpoint: firstEp } : {}),
        ...(sshTargetId ? { sshTargetId } : {})
      })
    }
    return out
  }

  const out: OrcaEnvEntry[] = []
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^No saved environments\.?$/i.test(line)) continue
    const parts = line.split(/\s{2,}/).map((p) => p.trim()).filter(Boolean)
    if (parts.length >= 2) {
      const [id, name, endpoint] = parts
      if (id && name) out.push({ id, name, ...(endpoint && endpoint !== 'no-endpoint' ? { endpoint } : {}) })
    }
  }
  return out
}

/** Parses `orca host list --json` output or its plain-text fallback. */
export function parseOrcaHosts(stdout: string): OrcaHostEntry[] {
  const trimmed = stdout.trim()
  if (!trimmed) return []
  try {
    const parsed = JSON.parse(trimmed) as {
      result?: { hosts?: unknown[] }
      hosts?: unknown[]
    } | unknown[]
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.result?.hosts)
        ? parsed.result.hosts
        : Array.isArray(parsed?.hosts)
          ? parsed.hosts
          : null
    if (list) {
      const out: OrcaHostEntry[] = []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const o = item as Record<string, unknown>
        if (skippedEnvReason(o)) continue
        const kind = o.kind === 'local' || o.kind === 'ssh' || o.kind === 'environment' ? o.kind : null
        const id = typeof o.id === 'string' ? o.id.trim() : ''
        const name = typeof o.name === 'string' ? o.name.trim() : ''
        if (!kind || !id || !name) continue
        const machineName = typeof o.machineName === 'string' && o.machineName.trim() ? o.machineName.trim() : undefined
        const platform = typeof o.platform === 'string' && o.platform.trim() ? o.platform.trim() : undefined
        out.push({ kind, id, name, ...(machineName ? { machineName } : {}), ...(platform ? { platform } : {}) })
      }
      return out
    }
  } catch {
    // Plain-text fallback below.
  }

  const out: OrcaHostEntry[] = []
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^local\s+/i.test(line)) {
      const rest = line.replace(/^local\s+/i, '')
      const left = rest.split(/\s*->\s*/)[0] ?? rest
      const cols = left.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean)
      const head = cols[0] ?? 'this machine'
      const paren = /\(([^)]+)\)\s*$/.exec(head)
      const machineName = paren ? paren[1].trim() : undefined
      const name = paren ? head.slice(0, paren.index).trim() || 'this machine' : head
      const platform = cols[1] && cols[1] !== 'platform unknown' ? cols[1] : undefined
      out.push({ kind: 'local', id: 'local', name, ...(machineName ? { machineName } : {}), ...(platform ? { platform } : {}) })
      continue
    }
    if (/^ssh target\s+/i.test(line)) {
      const rest = line.replace(/^ssh target\s+/i, '')
      const [left = '', right = ''] = rest.split(/\s*->\s*/)
      const cols = left.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean)
      const selMatch = /--host\s+ssh:(\S+)/.exec(right)
      const id = selMatch ? stripQuotes(selMatch[1]) : cols[0] ?? ''
      const name = cols[0] || id
      if (id && name) out.push({ kind: 'ssh', id, name })
      continue
    }
    if (/^orca server\s+/i.test(line)) {
      const rest = line.replace(/^orca server\s+/i, '')
      const [left = '', right = ''] = rest.split(/\s*->\s*/)
      const cols = left.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean)
      const envMatch = /--environment\s+(.+)$/.exec(right.trim())
      const selectorName = envMatch ? stripQuotes(envMatch[1]) : ''
      const name = cols[0] || selectorName
      const id = selectorName || name
      if (id && name) out.push({ kind: 'environment', id, name })
    }
  }
  return out
}

/** Merges parsed `environment list` and `host list` results into a deduplicated discovery summary. */
export function mergeOrcaDiscovery(envs: OrcaEnvEntry[], hosts: OrcaHostEntry[], excluded: ExcludedOrcaEnv[] = []): OrcaCliDiscovery {
  let localName: string | null = null
  const envList: OrcaEnvEntry[] = []
  const byId = new Map<string, OrcaEnvEntry>()
  const byName = new Map<string, OrcaEnvEntry>()
  const excludedIds = new Set(excluded.map((e) => e.id))
  const excludedNames = new Set(excluded.map((e) => e.name.toLowerCase()))
  const sshHosts: { id: string; name: string }[] = []
  const seenSsh = new Set<string>()

  for (const e of envs) {
    if (byId.has(e.id) || byName.has(e.name.toLowerCase())) continue
    envList.push(e)
    byId.set(e.id, e)
    byName.set(e.name.toLowerCase(), e)
  }

  for (const h of hosts) {
    if (h.kind === 'local') {
      if (h.machineName) localName = h.machineName
      continue
    }
    if (h.kind === 'environment') {
      if (excludedIds.has(h.id) || excludedNames.has(h.name.toLowerCase())) continue
      if (byId.has(h.id) || byName.has(h.name.toLowerCase())) continue
      const entry: OrcaEnvEntry = { id: h.id, name: h.name }
      envList.push(entry)
      byId.set(entry.id, entry)
      byName.set(entry.name.toLowerCase(), entry)
      continue
    }
    if (h.kind === 'ssh' && !seenSsh.has(h.id)) {
      seenSsh.add(h.id)
      sshHosts.push({ id: h.id, name: h.name })
    }
  }

  return {
    localName,
    environments: envList,
    sshHosts,
    ...(excluded.length ? { excludedEnvs: excluded } : {})
  }
}

/** Queries the local Orca CLI for local friendly host name and paired remote environments. */
export async function discoverOrcaCli(cliPath = resolveOrcaCli()): Promise<OrcaCliDiscovery> {
  const [envRes, hostRes] = await Promise.all([
    run(cliPath, ['environment', 'list', '--json'], { timeoutMs: 4000 }),
    run(cliPath, ['host', 'list', '--json'], { timeoutMs: 4000 })
  ])
  const envs = envRes.code === 0 ? parseOrcaEnvironments(envRes.stdout) : []
  const excluded = envRes.code === 0 ? parseExcludedOrcaEnvironments(envRes.stdout) : []
  const hosts = hostRes.code === 0 ? parseOrcaHosts(hostRes.stdout) : []
  return mergeOrcaDiscovery(envs, hosts, excluded)
}

const GIT_HOST_ALIAS_RE = /^(?:(?:ssh|gist)\.)?github\.com$|^gitlab(?:[.-].*)?$|^bitbucket\.org$|^gitee\.com$|^codeberg\.org$|^codeup\.aliyun\.com$|^(?:(?:e|git)\.)?coding\.net$|^gitcode\.(?:com|net)$|^git\.oschina\.net$|^atomgit\.com$|^cnb\.cool$|^(?:git\.)?sr\.ht$|^git\.code\.sf\.net$|^vs-ssh\.visualstudio\.com$|^ssh\.dev\.azure\.com$/i
const GIT_HOSTNAME_RE = /^(?:(?:ssh|gist)\.)?github\.com$|^(?:ssh\.)?gitlab\.com$|^bitbucket\.org$|^gitee\.com$|^codeberg\.org$|^codeup\.aliyun\.com$|^(?:(?:e|git)\.)?coding\.net$|^gitcode\.(?:com|net)$|^git\.oschina\.net$|^atomgit\.com$|^cnb\.cool$|^(?:git\.)?sr\.ht$|^git\.code\.sf\.net$|^vs-ssh\.visualstudio\.com$|^ssh\.dev\.azure\.com$/i
const MAX_INCLUDE_DEPTH = 8

/** Returns true if an SSH alias or HostName represents a pure git-hosting service. */
export function isGitHostingDomain(alias: string, hostName?: string): boolean {
  if (GIT_HOST_ALIAS_RE.test(alias)) return true
  if (hostName && GIT_HOSTNAME_RE.test(hostName)) return true
  return false
}

interface SshHostBlock {
  patterns: string[]
  hostName?: string
}

function splitSshTokens(value: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(value)) !== null) {
    const tok = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (tok) out.push(tok)
  }
  return out
}

function sshPatternMatch(pattern: string, value: string): boolean {
  const re = '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'
  return new RegExp(re).test(value)
}

function blockMatches(patterns: string[], alias: string): boolean {
  let matched = false
  for (const pat of patterns) {
    if (pat.startsWith('!')) {
      const neg = pat.slice(1)
      if (neg && sshPatternMatch(neg, alias)) return false
    } else if (sshPatternMatch(pat, alias)) {
      matched = true
    }
  }
  return matched
}

function extractAliasesFromBlocks(blocks: SshHostBlock[]): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  for (const block of blocks) {
    for (const pat of block.patterns) {
      if (/[*?!/\s]/.test(pat) || !validSshHost(pat)) continue
      if (!blockMatches(block.patterns, pat)) continue
      if (seen.has(pat)) continue
      seen.add(pat)
      candidates.push(pat)
    }
  }

  const out: string[] = []
  for (const alias of candidates) {
    let effectiveHostName: string | undefined
    for (const block of blocks) {
      if (block.hostName && blockMatches(block.patterns, alias)) {
        effectiveHostName = block.hostName
        break
      }
    }
    if (isGitHostingDomain(alias, effectiveHostName)) continue
    out.push(alias)
  }
  return out
}

async function expandGlobPattern(fullPath: string): Promise<string[]> {
  if (!/[*?]/.test(fullPath)) return [fullPath]
  const parsed = parsePath(fullPath)
  const root = parsed.root
  const segments = fullPath.slice(root.length).split(/[\\/]+/).filter(Boolean)
  let current = [root || '.']
  for (const seg of segments) {
    if (!/[*?]/.test(seg)) {
      current = current.map((dir) => join(dir, seg))
      continue
    }
    const next: string[] = []
    for (const dir of current) {
      const entries = await readdir(dir).catch(() => [] as string[])
      entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      for (const name of entries) {
        if (name.startsWith('.') && !seg.startsWith('.')) continue
        if (sshPatternMatch(seg, name)) next.push(join(dir, name))
      }
    }
    current = next
    if (!current.length) break
  }
  return current
}

async function loadSshConfigBlocks(
  filePath: string,
  baseDir: string,
  home: string,
  visited: Set<string>,
  depth: number,
  blocks: SshHostBlock[],
  inheritedBlock: SshHostBlock | null = null,
  inheritedInMatch = false
): Promise<void> {
  const canon = await realpath(filePath).catch(() => resolve(filePath))
  if (visited.has(canon)) return
  const st = await stat(canon).catch(() => null)
  if (!st || !st.isFile()) return
  visited.add(canon)

  const content = await readFile(canon, 'utf8').catch(() => null)
  if (content == null) return

  let current: SshHostBlock | null = inheritedBlock
  let inMatch = inheritedInMatch

  for (const rawLine of content.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, '').trim()
    if (!stripped) continue
    const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(stripped)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim()
    if (key === 'include') {
      if (depth >= MAX_INCLUDE_DEPTH) continue
      for (const tok of splitSshTokens(value)) {
        const resolved = tok.startsWith('~/') ? join(home, tok.slice(2)) : isAbsolute(tok) ? tok : resolve(baseDir, tok)
        const targets = await expandGlobPattern(resolved)
        for (const target of targets) {
          await loadSshConfigBlocks(target, baseDir, home, visited, depth + 1, blocks, current, inMatch)
        }
      }
    } else if (key === 'host') {
      inMatch = false
      current = { patterns: splitSshTokens(value) }
      blocks.push(current)
    } else if (key === 'match') {
      inMatch = true
      current = null
    } else if (key === 'hostname') {
      const hostName = stripQuotes(value)
      if (!hostName) continue
      if (current) {
        if (!current.hostName) current.hostName = hostName
      } else if (!inMatch) {
        blocks.push({ patterns: ['*'], hostName })
      }
    }
  }
}

/**
 * Parses `~/.ssh/config` text (read-only) and returns deduplicated non-wildcard host aliases,
 * respecting block-scoped negations, merging HostName across matching blocks, and excluding
 * pure git-hosting domains.
 */
export function parseSshConfig(text: string): string[] {
  const blocks: SshHostBlock[] = []
  let current: SshHostBlock | null = null
  let inMatch = false

  for (const rawLine of text.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, '').trim()
    if (!stripped) continue
    const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(stripped)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim()
    if (key === 'host') {
      inMatch = false
      current = { patterns: splitSshTokens(value) }
      blocks.push(current)
    } else if (key === 'match') {
      inMatch = true
      current = null
    } else if (key === 'hostname') {
      const hostName = stripQuotes(value)
      if (!hostName) continue
      if (current) {
        if (!current.hostName) current.hostName = hostName
      } else if (!inMatch) {
        blocks.push({ patterns: ['*'], hostName })
      }
    }
  }

  return extractAliasesFromBlocks(blocks)
}

/** Reads `~/.ssh/config` safely (read-only), expanding `Include` directives, and returns candidate SSH host aliases. */
export async function readSshConfigAliases(configPath = join(homedir(), '.ssh', 'config'), home = homedir()): Promise<string[]> {
  try {
    const blocks: SshHostBlock[] = []
    await loadSshConfigBlocks(configPath, dirname(configPath), home, new Set(), 0, blocks)
    return extractAliasesFromBlocks(blocks)
  } catch {
    return []
  }
}
