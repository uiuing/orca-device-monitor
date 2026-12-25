// Data model shared by the worker and the panel. Everything here crosses the
// worker ↔ panel boundary as JSON, so it holds plain values only.

export type Locale = 'zh-CN' | 'en-US'
export type Sev = 'ok' | 'warn' | 'crit'
export type HostKind = 'local' | 'wsl' | 'paired' | 'ssh'
export type HostStatus = 'probing' | 'full' | 'basic' | 'offline' | 'auth'
export type PowerSource = 'ac' | 'battery' | 'low'
export type Profile = 'smart' | 'eco' | 'realtime'
export type OsName = 'darwin' | 'linux' | 'win32' | 'unknown'
export type DiagKind = 'cores' | 'disk' | 'sensors' | 'procs'
export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'
export type ViewMode = 'overview' | 'detail'
export type ChartWindow = '15m' | '1h' | '6h'

export interface HostCapabilities {
  os: OsName
  arch: 'arm64' | 'x64' | 'arm' | 'unknown'
  hostKind: HostKind
  transport: 'native-local' | 'ssh-persistent' | 'ssh-controlmaster' | 'ssh-direct' | 'wsl-exec' | 'orca-basic'
  shellFlavor: 'posix-gnu' | 'busybox' | 'darwin-bsd' | 'win-native' | 'none'
  cgroupQuota: 'none' | 'v1' | 'v2'
  thermalSource: 'hwmon' | 'thermal-zone' | 'macos-probe' | 'macos-iohid' | 'nvidia' | 'none'
  gpuSource: 'nvidia' | 'amd-drm' | 'intel-drm' | 'apple-silicon' | 'none'
  hasBattery: boolean
  hasHybridDgpu: boolean
}

export interface HostInfo {
  /** Short system label for the identity line, e.g. `Ubuntu 24.04`, `macOS 15.2`, `Windows 11`. */
  osLabel: string
  /** Chip or CPU model, e.g. `Apple M4 Pro`. */
  cpuModel: string
  /** Short chip label used on the identity line for local Apple machines, e.g. `M4 Pro`. */
  chipLabel?: string
  cores: number
  pCores?: number
  eCores?: number
  hostname?: string
}

export type TempSource = 'cpu' | 'gpu' | 'disk' | 'battery' | 'other'

export interface TempReading {
  src: TempSource
  /** Sensor description for the diagnostics list, e.g. `coretemp Package id 0`. */
  label: string
  c: number
  /** Backing block device name for disk sensors (e.g. `nvme0`), when known. */
  dev?: string
}

export interface DiskInfo {
  mount: string
  fs: string
  dev: string
  sizeBytes: number
  usedBytes: number
  availBytes: number
  /** macOS APFS purgeable bytes (reclaimable by the OS for important usage), when known. */
  purgeableBytes?: number | null
  /** Drive temperature attributed to this specific physical disk, when known. */
  tempC?: number | null
}

export interface GpuDeviceInfo {
  name: string
  util: number | null
  vramUsedMiB?: number | null
  vramTotalMiB?: number | null
  powerW?: number | null
  powerMaxW?: number | null
  tempC?: number | null
}

export interface GpuInfo {
  kind: 'nvidia' | 'amd' | 'apple' | 'intel'
  name: string
  util: number | null
  vramUsedMiB?: number | null
  vramTotalMiB?: number | null
  powerW?: number | null
  powerMaxW?: number | null
  freqMhz?: number | null
  tempC?: number | null
  /** True when the GPU has hardware die thermal sensors that are currently power-gated while idle. */
  tempDormant?: boolean
  /** Per-device breakdown when multiple GPUs are present (e.g. multi-GPU NVIDIA servers). */
  gpus?: GpuDeviceInfo[]
  /** Polling is paused to keep a hybrid dGPU asleep. */
  paused?: boolean
  /** Time of a manual one-shot reading taken while paused. */
  oneShotAt?: number | null
}

export interface BatteryInfo {
  pct: number
  state: 'charging' | 'discharging' | 'full' | 'plugged' | 'unknown'
  minutesLeft: number | null
  watts: number | null
  lowPower: boolean
}

export interface MemInfo {
  totalBytes: number
  usedBytes: number
  /** Reclaimable cache bytes. */
  cacheBytes: number
  swapTotalBytes: number
  swapUsedBytes: number
  /** The denominator is a container or WSL2 limit rather than physical RAM. */
  quota: 'cgroup' | 'wsl' | null
  /** macOS memory pressure level when known. */
  pressure?: 'normal' | 'warn' | 'critical' | null
}

export interface Metrics {
  at: number
  cpu: number | null
  cores: number[] | null
  cpuSplit: { user: number; sys: number; iowait: number } | null
  load: [number, number, number] | null
  mem: MemInfo | null
  temps: TempReading[]
  disks: DiskInfo[]
  virtualFiltered: number
  gpu: GpuInfo | null
  battery: BatteryInfo | null
  net: { rxBps: number; txBps: number; iface: string } | null
  io: { readBps: number; writeBps: number } | null
  rttMs: number | null
  /** End-to-end remote sampling duration in ms (excluding artificial first-tick sleep), when available. */
  sampleMs?: number | null
  uptimeSec: number | null
}

export interface AgentView {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: AgentState
  since: number
  workspaceId: string
  workspaceName: string
  branch: string | null
}

export interface WorkspaceView {
  id: string
  name: string
  branch: string | null
  state: string
}

export interface HostView {
  id: string
  kind: HostKind
  name: string
  status: HostStatus
  caps: HostCapabilities
  info: HostInfo | null
  metrics: Metrics | null
  lastSeen: number | null
  error: string | null
  /** Seconds until the next automatic retry while offline. */
  retryInSec: number | null
  agents: AgentView[]
  workspaces: WorkspaceView[]
  /** Current sampling period in seconds, or null while paused. */
  period: number | null
  custom: boolean
  /** The SSH destination in use (override, custom host or auto-matched). */
  sshHost: string | null
}

export interface HistPoint {
  t: number
  cpu: number | null
  mem: number | null
  gpu: number | null
  net: number | null
}

/** Compact columnar wire representation of per-host history (6 object nodes regardless of length). */
export interface HistColumns {
  t: number[]
  cpu: (number | null)[]
  mem: (number | null)[]
  gpu: (number | null)[]
  net: (number | null)[]
}

export interface HostHistoryResponse {
  hostId: string
  history: HistColumns
}

export interface ProcRow {
  pid: number
  name: string
  cpu: number
  rssMiB: number
  cmd: string
}

export interface DiagPayload {
  hostId: string
  kind: DiagKind
  at: number
  procs?: ProcRow[]
  nics?: { iface: string; rxBps: number; txBps: number }[]
  sensors?: { label: string; src: TempSource; c: number; peak: number }[]
  error?: string | null
}

export interface Cadence {
  local: number | null
  tracked: number | null
  others: number | null
  diag: number | null
  dgpu: boolean
  disk: number
  /** The power source the policy reacts to. */
  eff: PowerSource
}

export interface LedgerRow {
  key: 'local' | 'tracked' | 'others' | 'rail' | 'rest' | 'compare' | 'restClosed' | 'diag' | 'dgpu' | 'disk'
  n?: number
  name?: string
  period: number | null
  /** Extra state such as `diagOpen`, `allowed` or `powerOnly`. */
  flag?: 'diagOpen' | 'allowed' | 'powerOnly'
}

export interface PowerState {
  source: PowerSource
  /** Battery percentage of this machine, when it has one. */
  pct: number | null
  profile: Profile
  /** Epoch ms when Live mode reverts automatically. */
  realtimeUntil: number | null
}

export interface Notice {
  id: number
  kind: 'revert' | 'info'
  reason?: 'timeout' | 'battery' | 'panelClosed'
  minutes?: number
}

export interface Snapshot {
  version: string
  repository: string
  seq: number
  locale: Locale
  prefs: import('./prefs.ts').Prefs
  power: PowerState
  cadence: Cadence
  focusId: string
  trackedId: string | null
  hosts: HostView[]
  history: Record<string, HistColumns>
  diag: DiagPayload | null
  ledger: LedgerRow[]
  notice: Notice | null
  statusBarSupported: boolean
  panelOpen: boolean
  /** Detail device requested by a status bar click, or null for All-Devices Overview. */
  stageId: string | null
  /** Read-only non-wildcard host aliases discovered in ~/.ssh/config. */
  sshCandidates: string[]
}

/** Incremental update posted to open panels after samples land. */
export interface SnapshotDelta {
  seq: number
  hosts: HostView[]
  points: Record<string, HistColumns>
  removed: string[]
  diag?: DiagPayload | null
  power: PowerState
  cadence: Cadence
  focusId: string
  trackedId: string | null
  ledger: LedgerRow[]
  prefs?: import('./prefs.ts').Prefs
  notice?: Notice | null
  locale: Locale
  sshCandidates?: string[]
  /** A full reset: the panel should replace its state with `hello` again. */
  reset?: boolean
}
