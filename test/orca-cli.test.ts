// Orca CLI resolution, environment/host list parsing (JSON and text fallback),
// discovery merging, and read-only ~/.ssh/config alias parsing/filtering.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isGitHostingDomain,
  mergeOrcaDiscovery,
  parseExcludedOrcaEnvironments,
  parseOrcaEnvironments,
  parseOrcaHosts,
  parseSshConfig,
  readSshConfigAliases,
  resolveOrcaCli
} from '../src/worker/orca-cli.ts'

test('resolveOrcaCli: ORCA_CLI_COMMAND takes highest priority on every platform', () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    assert.equal(
      resolveOrcaCli({
        platform,
        env: { ORCA_CLI_COMMAND: '/custom/bin/orca' },
        home: '/home/u',
        isExecutable: () => true
      }),
      '/custom/bin/orca'
    )
  }
})

test('resolveOrcaCli: macOS derives sibling CLI from execPath app bundle before ordered install probes', () => {
  const mk = (present: string[], execPath = '/opt/homebrew/bin/node') =>
    resolveOrcaCli({
      platform: 'darwin',
      env: {},
      home: '/Users/alice',
      execPath,
      isExecutable: (p) => present.includes(p)
    })

  // Direct Contents/MacOS sibling bundle resolution beats /Applications
  assert.equal(
    mk(
      ['/Users/alice/Downloads/Orca.app/Contents/Resources/bin/orca', '/Applications/Orca.app/Contents/Resources/bin/orca'],
      '/Users/alice/Downloads/Orca.app/Contents/MacOS/Orca'
    ),
    '/Users/alice/Downloads/Orca.app/Contents/Resources/bin/orca'
  )
  // Helper app inside Contents/Frameworks walks up to outer *.app/Contents/Resources/bin/orca
  assert.equal(
    mk(
      ['/Users/alice/Custom/Orca.app/Contents/Resources/bin/orca', '/Applications/Orca.app/Contents/Resources/bin/orca'],
      '/Users/alice/Custom/Orca.app/Contents/Frameworks/Orca Helper (Plugin).app/Contents/MacOS/Orca Helper (Plugin)'
    ),
    '/Users/alice/Custom/Orca.app/Contents/Resources/bin/orca'
  )

  // Exact ordered probe list when execPath is outside an Orca app bundle
  assert.equal(
    mk(['/Applications/Orca.app/Contents/Resources/bin/orca', '/Users/alice/Applications/Orca.app/Contents/Resources/bin/orca']),
    '/Applications/Orca.app/Contents/Resources/bin/orca'
  )
  assert.equal(
    mk(['/Users/alice/Applications/Orca.app/Contents/Resources/bin/orca', '/Users/alice/.local/bin/orca']),
    '/Users/alice/Applications/Orca.app/Contents/Resources/bin/orca'
  )
  assert.equal(mk(['/Users/alice/.local/bin/orca', '/Users/alice/.orca/cli/bin/orca']), '/Users/alice/.local/bin/orca')
  assert.equal(mk(['/Users/alice/.orca/cli/bin/orca', '/opt/homebrew/bin/orca']), '/Users/alice/.orca/cli/bin/orca')
  assert.equal(mk(['/opt/homebrew/bin/orca', '/usr/local/bin/orca']), '/opt/homebrew/bin/orca')
  assert.equal(mk(['/usr/local/bin/orca']), '/usr/local/bin/orca')
  assert.equal(mk([]), 'orca')
})

test('resolveOrcaCli: Linux probes ~/.orca, ~/.config/orca, /opt/orca-server, /usr/local, PATH orca-ide, fallback', () => {
  const mk = (present: string[], ideOnPath: string | null = null) =>
    resolveOrcaCli({
      platform: 'linux',
      env: {},
      home: '/home/user',
      isExecutable: (p) => present.includes(p),
      lookupPath: (cmd) => (cmd === 'orca-ide' ? ideOnPath : null)
    })

  assert.equal(mk(['/home/user/.orca/cli/bin/orca', '/usr/local/bin/orca']), '/home/user/.orca/cli/bin/orca')
  assert.equal(mk(['/home/user/.config/orca/cli/bin/orca']), '/home/user/.config/orca/cli/bin/orca')
  assert.equal(mk(['/opt/orca-server/orcad/bin/orca']), '/opt/orca-server/orcad/bin/orca')
  assert.equal(mk(['/opt/orca-server/bin/orca-ide']), '/opt/orca-server/bin/orca-ide')
  assert.equal(mk(['/usr/local/bin/orca']), '/usr/local/bin/orca')
  assert.equal(mk([], '/usr/bin/orca-ide'), '/usr/bin/orca-ide')
  assert.equal(mk([], null), 'orca')
})

test('resolveOrcaCli: Windows probes LOCALAPPDATA and USERPROFILE install paths', () => {
  const mk = (present: string[]) =>
    resolveOrcaCli({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\bob\\AppData\\Local', USERPROFILE: 'C:\\Users\\bob' },
      home: 'C:\\Users\\bob',
      isExecutable: (p) => present.includes(p)
    })

  assert.equal(
    mk(['C:\\Users\\bob\\AppData\\Local\\Programs\\Orca\\resources\\bin\\orca.exe']),
    'C:\\Users\\bob\\AppData\\Local\\Programs\\Orca\\resources\\bin\\orca.exe'
  )
  assert.equal(
    mk(['C:\\Users\\bob\\.orca\\cli\\bin\\orca.exe']),
    'C:\\Users\\bob\\.orca\\cli\\bin\\orca.exe'
  )
  assert.equal(mk([]), 'orca')
})

test('parseOrcaEnvironments: parses JSON, filters ephemeral-vm and wsl entries, and handles plain-text fallback', () => {
  const json = JSON.stringify({
    id: 'local',
    ok: true,
    result: {
      environments: [
        {
          id: 'env-uuid-ubuntu',
          name: 'Ubuntu',
          source: 'paired',
          endpoints: [{ id: 'ep1', kind: 'lan', endpoint: 'wss://192.168.1.50:8443' }]
        },
        {
          id: 'env-eph-01',
          name: 'ephemeral-sandbox',
          source: 'ephemeral-vm',
          endpoints: [{ id: 'ep2', kind: 'lan', endpoint: 'wss://127.0.0.1:9443' }]
        },
        {
          id: 'env-wsl-ubuntu',
          name: 'Ubuntu-24.04',
          orcadDeployment: { kind: 'wsl', distro: 'Ubuntu-24.04' },
          endpoints: [{ id: 'ep3', kind: 'local', endpoint: 'ws://127.0.0.1:9444' }]
        }
      ]
    }
  })
  assert.deepEqual(parseOrcaEnvironments(json), [
    { id: 'env-uuid-ubuntu', name: 'Ubuntu', endpoint: 'wss://192.168.1.50:8443' }
  ])
  assert.deepEqual(parseExcludedOrcaEnvironments(json), [
    { id: 'env-eph-01', name: 'ephemeral-sandbox', reason: 'ephemeral-vm' },
    { id: 'env-wsl-ubuntu', name: 'Ubuntu-24.04', reason: 'wsl' }
  ])

  assert.deepEqual(parseOrcaEnvironments('No saved environments.\n'), [])
  assert.deepEqual(
    parseOrcaEnvironments('env-uuid-ubuntu  Ubuntu  wss://192.168.1.50:8443\nenv-uuid-gpu  GPU Box  no-endpoint\n'),
    [
      { id: 'env-uuid-ubuntu', name: 'Ubuntu', endpoint: 'wss://192.168.1.50:8443' },
      { id: 'env-uuid-gpu', name: 'GPU Box' }
    ]
  )
})

test('parseOrcaHosts & mergeOrcaDiscovery: realistic opaque SSH target IDs, friendly local name, and excluded env suppression', () => {
  const hostsJson = JSON.stringify({
    id: 'local',
    ok: true,
    result: {
      hosts: [
        { kind: 'local', name: 'this machine', id: 'local', selector: '--host local', machineName: 'MacPro', platform: 'darwin' },
        {
          kind: 'ssh',
          name: 'prod-box',
          id: 'ssh-1739991234567-k4m9x2',
          selector: '--host ssh:ssh-1739991234567-k4m9x2',
          connected: true,
          platform: 'linux'
        },
        { kind: 'environment', name: 'Ubuntu', id: 'env-uuid-ubuntu', selector: '--environment Ubuntu' },
        { kind: 'environment', name: 'ephemeral-sandbox', id: 'env-eph-01', selector: '--environment ephemeral-sandbox' }
      ]
    }
  })
  const parsedJson = parseOrcaHosts(hostsJson)
  assert.equal(parsedJson.length, 4)
  assert.equal(parsedJson[0].machineName, 'MacPro')

  const merged = mergeOrcaDiscovery(
    [{ id: 'env-uuid-ubuntu', name: 'Ubuntu' }],
    parsedJson,
    [{ id: 'env-eph-01', name: 'ephemeral-sandbox', reason: 'ephemeral-vm' }]
  )
  assert.equal(merged.localName, 'MacPro')
  assert.deepEqual(merged.environments, [{ id: 'env-uuid-ubuntu', name: 'Ubuntu' }])
  assert.deepEqual(merged.sshHosts, [{ id: 'ssh-1739991234567-k4m9x2', name: 'prod-box' }])
  assert.deepEqual(merged.excludedEnvs, [{ id: 'env-eph-01', name: 'ephemeral-sandbox', reason: 'ephemeral-vm' }])

  // Plain-text fallback merges name-only `orca server` line into UUID entry without duplicating
  const text = [
    'local       this machine (MacPro)  darwin    ->  --host local',
    'ssh target  dev-node  linux  connected  ->  --host ssh:ssh-1739991234567-k4m9x2',
    'orca server Ubuntu  platform unknown    ->  --environment Ubuntu',
    'orca server Staging  platform unknown    ->  --environment Staging'
  ].join('\n')
  const parsedText = parseOrcaHosts(text)
  const mergedText = mergeOrcaDiscovery([{ id: 'env-uuid-ubuntu', name: 'Ubuntu' }], parsedText)
  assert.equal(mergedText.localName, 'MacPro')
  assert.deepEqual(mergedText.environments, [
    { id: 'env-uuid-ubuntu', name: 'Ubuntu' },
    { id: 'Staging', name: 'Staging' }
  ])
  assert.deepEqual(mergedText.sshHosts, [{ id: 'ssh-1739991234567-k4m9x2', name: 'dev-node' }])
})

test('parseSshConfig: extracts non-wildcard aliases, respects block negation, and merges HostName across blocks', () => {
  const cfg = `
# Global defaults
Host *
  ServerAliveInterval 60

Host github.com ssh.github.com
  HostName ssh.github.com
  User git

Host my-github
  HostName github.com
  User git

Host gitlab.com gitlab-work bitbucket.org gitee.com codeberg.org
  User git

Host *.internal !bastion-bad prod-?
  User ops

Host ubuntu
  HostName 192.168.1.50
  User dev

Host gpu-train-01 prod-api !prod-api # inline comment
  User deploy

Host split-gh
  User git

Host split-gh
  HostName github.com

Host code.example.com keep-local
  User dev

Host *.example.com !keep-local
  HostName github.com

Host git-work git-local
  User ops

Host git-* !git-local
  HostName gitlab.com

Host ubuntu
  Port 2222

Match host foo
  User bar
`
  assert.deepEqual(parseSshConfig(cfg), ['ubuntu', 'gpu-train-01', 'keep-local', 'git-local'])
  assert.equal(isGitHostingDomain('github.com'), true)
  assert.equal(isGitHostingDomain('gitlab-corp'), true)
  assert.equal(isGitHostingDomain('custom-gh', 'github.com'), true)
  assert.equal(isGitHostingDomain('ubuntu', '192.168.1.50'), false)
})

test('readSshConfigAliases: expands relative/glob Include directives with cycle guard and multi-file HostName merge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'devmon-sshcfg-'))
  try {
    mkdirSync(join(dir, 'config.d', 'nested'), { recursive: true })
    writeFileSync(
      join(dir, 'config'),
      [
        'Include config.d/*.conf',
        'Include missing/*.conf',
        '',
        'Host main-box',
        '  HostName 10.0.0.10',
        '',
        'Host gh-via-include',
        '  User git'
      ].join('\n')
    )
    writeFileSync(
      join(dir, 'config.d', '01-hosts.conf'),
      [
        'Include config.d/nested/*.conf',
        'Include config.d/02-cycle.conf',
        'Host cluster-a cluster-skip !cluster-skip',
        '  HostName 10.0.0.20'
      ].join('\n')
    )
    writeFileSync(
      join(dir, 'config.d', 'nested', '10-extra.conf'),
      [
        'Host nested-gpu',
        '  HostName 10.0.0.30',
        'Host gh-*',
        '  HostName github.com'
      ].join('\n')
    )
    // Mutual cycle back to 01-hosts.conf and main config
    writeFileSync(
      join(dir, 'config.d', '02-cycle.conf'),
      [
        'Include config.d/01-hosts.conf',
        'Include config',
        'Host cycle-box',
        '  HostName 10.0.0.40'
      ].join('\n')
    )

    const aliases = await readSshConfigAliases(join(dir, 'config'), dir)
    assert.deepEqual(aliases, ['nested-gpu', 'cycle-box', 'cluster-a', 'main-box'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
