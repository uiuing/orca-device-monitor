// What ships: the manifest's contract, the single-file panel (built from source, self-contained,
// no animation loops), the wording rules, and no native code anywhere in the package.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')
const manifest = JSON.parse(read('orca-plugin.json'))
const panel = read('dist/panel.html')

const THEME_TOKENS = new Set(
  'accent accent-foreground background border card card-foreground destructive destructive-foreground font-mono font-sans foreground input muted muted-foreground popover popover-foreground primary primary-foreground radius ring secondary secondary-foreground'
    .split(' ')
    .map((t) => `--orca-${t}`)
)

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(root, dir))) {
    if (name === 'node_modules' || name === '.git' || name === '.orca') continue
    const p = join(dir, name)
    if (statSync(join(root, p)).isDirectory()) files(p, out)
    else out.push(p)
  }
  return out
}

test('manifest: Device Monitor branding, panel, two settings, one right-aligned status bar item, minimal capabilities', () => {
  assert.equal(manifest.id, 'device-monitor')
  assert.equal(manifest.name, 'Device Monitor')
  assert.equal(manifest.version, '0.1.5')
  const fields = [manifest.name.toLowerCase(), manifest.description.toLowerCase()]
  for (const query of ['device monitor', 'system monitor', 'monitor', 'cpu', 'gpu', 'temperature', 'ssh', 'wsl']) {
    assert.ok(fields.some((field) => field.includes(query)), `missing search phrase: ${query}`)
  }
  assert.equal(JSON.parse(read('package.json')).version, manifest.version)
  const lock = JSON.parse(read('package-lock.json'))
  assert.equal(lock.version, manifest.version)
  assert.equal(lock.packages[''].version, manifest.version)
  const [p] = manifest.contributes.panels
  assert.equal(p.id, 'device-monitor')
  assert.deepEqual([p.title, p.ui, p.whenHidden, p.entry], ['Device Monitor', 'html', 'close', 'dist/panel.html'])
  assert.deepEqual(manifest.contributes.commands, [
    { id: 'devmon.statusBarClick', title: 'Device Monitor: Status bar action' },
    { id: 'devmon.refresh', title: 'Device Monitor: Refresh all devices' }
  ])
  assert.deepEqual(manifest.contributes.settings.map((s: { key: string }) => s.key), ['powerProfile', 'statusBarEnabled'])
  const items = manifest.contributes.statusBarItems
  assert.equal(items.length, 1)
  assert.equal(items[0].id, 'devmon-summary')
  assert.equal(items[0].text, 'Device Monitor')
  assert.equal(items[0].tooltip, 'Device Monitor')
  assert.equal(items[0].alignment, 'right')
  assert.equal(items[0].command, 'devmon.statusBarClick')
  const caps = manifest.capabilities.map((c: { kind: string }) => c.kind).sort()
  assert.deepEqual(caps, ['agent:read', 'notifications:show', 'settings:own', 'storage:own', 'workspace:read', 'workspace:write'])
})

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_IMAGE_SIDE = 4096
const MAX_ALT_LEN = 160
const MAX_CAPTION_LEN = 120
const MAX_SCREENSHOTS = 6
const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024

interface ManifestCover {
  path: string
  alt: string
}

interface ManifestScreenshot {
  path: string
  alt: string
  caption?: string
  theme?: 'light' | 'dark'
}

interface ParsedPng {
  width: number
  height: number
  bytes: number
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function assertSafeRelativePath(p: unknown, label: string): { rel: string; abs: string } {
  if (typeof p !== 'string') assert.fail(`${label}: path must be a string`)
  const rel = p
  assert.ok(rel.length > 0, `${label}: path must be non-empty`)
  assert.ok(!rel.includes('\0'), `${label}: path must not contain null bytes`)
  assert.ok(!rel.includes('\\'), `${label}: path must use forward slashes`)
  assert.ok(!isAbsolute(rel) && !rel.startsWith('/'), `${label}: path must be relative`)
  const segments = rel.split('/')
  assert.ok(segments.every((s) => s.length > 0 && s !== '.' && s !== '..'), `${label}: path must not traverse directories`)
  const abs = resolve(root, rel)
  const back = relative(root, abs)
  assert.ok(back.length > 0 && !back.startsWith('..') && !isAbsolute(back), `${label}: resolved path must stay within plugin root`)
  assert.ok(existsSync(abs) && statSync(abs).isFile(), `${label}: file must exist at ${rel}`)
  return { rel, abs }
}

function assertStaticPng(absPath: string, label: string): ParsedPng {
  const buf = readFileSync(absPath)
  assert.ok(buf.length >= 33, `${label}: file too short to be a valid PNG`)
  assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), `${label}: invalid PNG signature`)
  assert.equal(buf.toString('ascii', 12, 16), 'IHDR', `${label}: first PNG chunk must be IHDR`)
  const ihdrLen = buf.readUInt32BE(8)
  assert.equal(ihdrLen, 13, `${label}: IHDR chunk length must be 13 bytes`)
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  assert.ok(width >= 1 && width <= MAX_IMAGE_SIDE, `${label}: width ${width} out of range 1..${MAX_IMAGE_SIDE}`)
  assert.ok(height >= 1 && height <= MAX_IMAGE_SIDE, `${label}: height ${height} out of range 1..${MAX_IMAGE_SIDE}`)

  let sawIend = false
  for (let offset = 8; offset + 12 <= buf.length; ) {
    const chunkLen = buf.readUInt32BE(offset)
    const chunkType = buf.toString('ascii', offset + 4, offset + 8)
    const nextOffset = offset + 12 + chunkLen
    assert.ok(nextOffset <= buf.length, `${label}: truncated PNG chunk ${chunkType}`)
    assert.notEqual(chunkType, 'acTL', `${label}: animated PNG (acTL chunk) is not allowed`)
    if (chunkType === 'IEND') {
      sawIend = true
      break
    }
    offset = nextOffset
  }
  assert.ok(sawIend, `${label}: PNG missing IEND chunk`)
  return { width, height, bytes: buf.length }
}

function assertBoundedText(value: unknown, maxLen: number, label: string): string {
  if (typeof value !== 'string') assert.fail(`${label}: must be a string`)
  const text = value
  assert.ok(text.trim().length > 0, `${label}: must be non-empty`)
  assert.ok(text.length <= maxLen, `${label}: length ${text.length} exceeds ${maxLen}`)
  return text
}

test('manifest media: static PNG icon, cover, and screenshots satisfy Orca v2 contract', () => {
  const raw: unknown = JSON.parse(read('orca-plugin.json'))
  assert.ok(isRecord(raw), 'manifest must be an object')

  // Icon: square static PNG, >= 128x128, <= 256 KB
  const iconFile = assertSafeRelativePath(raw.icon, 'manifest.icon')
  const iconPng = assertStaticPng(iconFile.abs, 'manifest.icon')
  assert.equal(iconPng.width, iconPng.height, `manifest.icon must be square (${iconPng.width}x${iconPng.height})`)
  assert.ok(iconPng.width >= 128 && iconPng.height >= 128, `manifest.icon must be at least 128x128`)
  assert.ok(iconPng.bytes <= 256 * 1024, `manifest.icon must be <= 256 KB (got ${iconPng.bytes} B)`)

  // Cover: static PNG, >= 800x500, <= 1024 KB, valid alt
  assert.ok(isRecord(raw.cover), 'manifest.cover must be an object')
  const coverFile = assertSafeRelativePath(raw.cover.path, 'manifest.cover.path')
  const cover: ManifestCover = {
    path: coverFile.rel,
    alt: assertBoundedText(raw.cover.alt, MAX_ALT_LEN, 'manifest.cover.alt')
  }
  const coverPng = assertStaticPng(coverFile.abs, 'manifest.cover')
  assert.ok(coverPng.width >= 800 && coverPng.height >= 500, `manifest.cover must be at least 800x500`)
  assert.ok(coverPng.bytes <= 1024 * 1024, `manifest.cover must be <= 1024 KB (got ${coverPng.bytes} B)`)
  assert.ok(cover.path.length > 0 && cover.alt.length > 0)

  // Screenshots: 1..6 static PNGs, each >= 1280x800, <= 1536 KB, valid alt & caption
  if (!Array.isArray(raw.screenshots)) assert.fail('manifest.screenshots must be an array')
  const shots = raw.screenshots
  assert.ok(shots.length >= 1 && shots.length <= MAX_SCREENSHOTS, `manifest.screenshots must contain 1..${MAX_SCREENSHOTS} items`)

  let totalBytes = iconPng.bytes + coverPng.bytes
  const seenPaths = new Set<string>([iconFile.rel, cover.path])

  for (let i = 0; i < shots.length; i++) {
    const entry: unknown = shots[i]
    const label = `manifest.screenshots[${i}]`
    assert.ok(isRecord(entry), `${label} must be an object`)
    const shotFile = assertSafeRelativePath(entry.path, `${label}.path`)
    assert.ok(!seenPaths.has(shotFile.rel), `${label}.path duplicates ${shotFile.rel}`)
    seenPaths.add(shotFile.rel)

    const shot: ManifestScreenshot = {
      path: shotFile.rel,
      alt: assertBoundedText(entry.alt, MAX_ALT_LEN, `${label}.alt`),
      caption: assertBoundedText(entry.caption, MAX_CAPTION_LEN, `${label}.caption`)
    }
    if (entry.theme !== undefined) {
      assert.ok(entry.theme === 'light' || entry.theme === 'dark', `${label}.theme must be light or dark`)
      shot.theme = entry.theme
    }
    assert.ok(shot.path.length > 0)

    const png = assertStaticPng(shotFile.abs, label)
    assert.ok(png.width >= 1280 && png.height >= 800, `${label} must be at least 1280x800 (got ${png.width}x${png.height})`)
    assert.ok(png.bytes <= 1536 * 1024, `${label} must be <= 1536 KB (got ${png.bytes} B)`)
    totalBytes += png.bytes
  }

  assert.ok(totalBytes <= MAX_TOTAL_IMAGE_BYTES, `total image size ${totalBytes} B exceeds 8 MB`)
})

test('panel: built from the current sources', () => {
  const r = spawnSync(process.execPath, [join(root, 'scripts/build-panel.mjs'), '--check'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr || r.stdout)
})

test('panel: one self-contained file — no external script, style, font, image or request', () => {
  assert.doesNotMatch(panel, /<script[^>]+src=/i)
  assert.doesNotMatch(panel, /<link\b/i)
  assert.doesNotMatch(panel, /@import|@font-face|url\(\s*['"]?(https?:)?\/\//i)
  assert.doesNotMatch(panel, /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|new Image\(/)
  const urls = [...panel.matchAll(/https?:\/\/[^\s'"`<>)]+/g)].map((m) => m[0])
  assert.ok(urls.every((u) => u.startsWith('https://github.com/uiuing/orca-device-monitor') || u === 'http://www.w3.org/2000/svg'), urls.join(' '))
  assert.ok(Buffer.byteLength(panel) < 1024 * 1024)
})

test('panel: no keyframes, infinite animations or prefers-color-scheme; only Orca theme tokens', () => {
  assert.doesNotMatch(panel, /@keyframes/)
  assert.doesNotMatch(panel, /\binfinite\b/)
  assert.doesNotMatch(panel, /prefers-color-scheme/)
  assert.match(panel, /\[hidden\]\s*\{\s*display:\s*none\s*!important/)
  const used = new Set([...read('src/panel/styles.css').matchAll(/var\((--orca-[a-z-]+)/g)].map((m) => m[1]))
  assert.ok(used.size >= 12)
  for (const v of used) assert.ok(THEME_TOKENS.has(v), `${v} is not an Orca theme token`)
})

test('wording: CPU / 内存 / 温度 / 磁盘 / GPU / 电池 / 网络, never 计算, 热压, 存储 or 热', () => {
  for (const f of files('src').filter((p) => /\.(ts|html|css)$/.test(p))) {
    const text = read(f)
    const zh = [...text.matchAll(/L\(\s*(['`])((?:(?!\1).)*)\1/g)].map((m) => m[2]).join('\n')
    for (const w of ['计算', '热压', '存储']) assert.ok(!zh.includes(w), `${f}: ${w}`)
    assert.ok(!zh.includes('热'), `${f}: forbidden 热 wording`)
    if (f.startsWith('src/panel/')) {
      for (const jargon of ['sudo', 'pmset', 'ControlMaster', 'Node 24', '原生采集', '不伪造摄氏度']) {
        assert.ok(!text.includes(jargon), `${f}: unexpected engineering jargon "${jargon}"`)
      }
    }
  }
})

test('package: no native modules, binaries, CI pipelines or obfuscated code', () => {
  const all = files('.')
  assert.ok(!all.some((f) => f.startsWith('.github')), 'no CI configuration')
  for (const f of all) {
    assert.ok(!/\.(node|so|dylib|dll|exe|wasm)$/.test(f), `binary ${f}`)
    const head = readFileSync(join(root, f)).subarray(0, 4)
    assert.ok(!(head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46), `ELF ${f}`)
    assert.ok(!(head[0] === 0x4d && head[1] === 0x5a), `PE ${f}`)
  }
  const deps = JSON.parse(read('package.json')).dependencies ?? {}
  assert.deepEqual(Object.keys(deps), [], 'no runtime dependencies')
  for (const f of all.filter((p) => p.startsWith('src') && p.endsWith('.ts'))) {
    const t = read(f)
    assert.doesNotMatch(t, /\beval\(|new Function\(|atob\(/, relative(root, f))
    assert.doesNotMatch(t, /containerRuntime|parseContainers|remoteContainersScript|localContainers/, `${f}: container module removed`)
    assert.ok(t.split('\n').every((l) => l.length < 1000), `${f}: no minified lines`)
  }
  assert.ok(!all.includes('src/worker/diag.ts'), 'src/worker/diag.ts removed')
})
