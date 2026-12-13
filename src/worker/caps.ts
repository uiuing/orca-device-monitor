import type { HostCapabilities, HostKind } from '../shared/types.ts'

export function defaultCaps(kind: HostKind): HostCapabilities {
  return {
    os: 'unknown',
    arch: 'unknown',
    hostKind: kind,
    transport: kind === 'local' ? 'native-local' : kind === 'wsl' ? 'wsl-exec' : kind === 'paired' ? 'orca-basic' : 'ssh-controlmaster',
    shellFlavor: 'none',
    cgroupQuota: 'none',
    thermalSource: 'none',
    gpuSource: 'none',
    hasBattery: false,
    hasHybridDgpu: false
  }
}

export function nodeArch(a: string): HostCapabilities['arch'] {
  return a === 'arm64' ? 'arm64' : a === 'x64' ? 'x64' : a === 'arm' ? 'arm' : 'unknown'
}
