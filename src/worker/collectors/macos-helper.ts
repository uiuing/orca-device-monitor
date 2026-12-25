// On-demand persistent Python 3 helper for local macOS thermal & APFS purgeable queries.
// Follows the PowerShellHelper pattern: starts only when needed, caches AppleSMC `#KEY`
// enumeration once (dynamically covering all M1–M5 CPU/GPU/NAND/battery keys), answers
// steady-state SMC reads in ~3–5 ms with zero subprocess spawns, and auto-exits after 60 s idle.

import { spawn, type ChildProcess } from 'node:child_process'
import { track } from '../exec.ts'
import { parseMacIohid } from '../parsers/darwin.ts'
import type { TempReading } from '../../shared/types.ts'

export const MAC_HELPER_IDLE_MS = 60_000
export const MAX_MAC_HELPER_BUFFER_BYTES = 2 * 1024 * 1024

/**
 * Long-lived stdin/stdout line-protocol Python 3 script for macOS:
 * - Commands:
 *   - `smc` -> JSON `[[label, tempC], ...]` from cached AppleSMC keys (fast path, ~3–5 ms)
 *   - `full` -> JSON `[[label, tempC], ...]` from cached AppleSMC keys + IOHID services (Sensors view)
 *   - `purgeable:<path>` -> integer bytes from `kCFURLVolumeAvailableCapacityForImportantUsageKey` (or `-1`)
 *   - `quit` -> clean exit
 */
export const MAC_THERMAL_HELPER_PY = [
  'import ctypes, json, math, struct, sys',
  'cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")',
  'io = ctypes.CDLL("/System/Library/Frameworks/IOKit.framework/IOKit")',
  'libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")',
  'vp = ctypes.c_void_p',
  'cf.CFStringCreateWithCString.argtypes = [vp, ctypes.c_char_p, ctypes.c_uint32]',
  'cf.CFStringCreateWithCString.restype = vp',
  'cf.CFNumberCreate.argtypes = [vp, ctypes.c_long, vp]',
  'cf.CFNumberCreate.restype = vp',
  'cf.CFNumberGetValue.argtypes = [vp, ctypes.c_long, vp]',
  'cf.CFNumberGetValue.restype = ctypes.c_bool',
  'cf.CFDictionaryCreate.argtypes = [vp, ctypes.POINTER(vp), ctypes.POINTER(vp), ctypes.c_long, vp, vp]',
  'cf.CFDictionaryCreate.restype = vp',
  'cf.CFArrayGetCount.argtypes = [vp]',
  'cf.CFArrayGetCount.restype = ctypes.c_long',
  'cf.CFArrayGetValueAtIndex.argtypes = [vp, ctypes.c_long]',
  'cf.CFArrayGetValueAtIndex.restype = vp',
  'cf.CFGetTypeID.argtypes = [vp]',
  'cf.CFGetTypeID.restype = ctypes.c_ulong',
  'cf.CFStringGetTypeID.argtypes = []',
  'cf.CFStringGetTypeID.restype = ctypes.c_ulong',
  'cf.CFStringGetCString.argtypes = [vp, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]',
  'cf.CFStringGetCString.restype = ctypes.c_bool',
  'cf.CFURLCreateFromFileSystemRepresentation.argtypes = [vp, ctypes.c_char_p, ctypes.c_long, ctypes.c_bool]',
  'cf.CFURLCreateFromFileSystemRepresentation.restype = vp',
  'cf.CFURLCopyResourcePropertyForKey.argtypes = [vp, vp, ctypes.POINTER(vp), ctypes.POINTER(vp)]',
  'cf.CFURLCopyResourcePropertyForKey.restype = ctypes.c_bool',
  'cf.CFRelease.argtypes = [vp]',
  'cf.CFRelease.restype = None',
  'io.IOHIDEventSystemClientCreate.argtypes = [vp]',
  'io.IOHIDEventSystemClientCreate.restype = vp',
  'io.IOHIDEventSystemClientSetMatching.argtypes = [vp, vp]',
  'io.IOHIDEventSystemClientSetMatching.restype = None',
  'io.IOHIDEventSystemClientCopyServices.argtypes = [vp]',
  'io.IOHIDEventSystemClientCopyServices.restype = vp',
  'io.IOHIDServiceClientCopyProperty.argtypes = [vp, vp]',
  'io.IOHIDServiceClientCopyProperty.restype = vp',
  'io.IOHIDServiceClientCopyEvent.argtypes = [vp, ctypes.c_int64, ctypes.c_int32, ctypes.c_int64]',
  'io.IOHIDServiceClientCopyEvent.restype = vp',
  'io.IOHIDEventGetFloatValue.argtypes = [vp, ctypes.c_uint32]',
  'io.IOHIDEventGetFloatValue.restype = ctypes.c_double',
  'io.IOServiceMatching.argtypes = [ctypes.c_char_p]',
  'io.IOServiceMatching.restype = vp',
  'io.IOServiceGetMatchingService.argtypes = [ctypes.c_uint32, vp]',
  'io.IOServiceGetMatchingService.restype = ctypes.c_uint32',
  'io.IOServiceOpen.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32)]',
  'io.IOServiceOpen.restype = ctypes.c_int32',
  'io.IOConnectCallStructMethod.argtypes = [ctypes.c_uint32, ctypes.c_uint32, vp, ctypes.c_size_t, vp, ctypes.POINTER(ctypes.c_size_t)]',
  'io.IOConnectCallStructMethod.restype = ctypes.c_int32',
  'io.IOServiceClose.argtypes = [ctypes.c_uint32]',
  'io.IOServiceClose.restype = ctypes.c_int32',
  'io.IOObjectRelease.argtypes = [ctypes.c_uint32]',
  'io.IOObjectRelease.restype = ctypes.c_int32',
  'class SMCVers(ctypes.Structure):',
  '  _fields_ = [("major", ctypes.c_char), ("minor", ctypes.c_char), ("build", ctypes.c_char), ("reserved", ctypes.c_char), ("release", ctypes.c_uint16)]',
  'class SMCPLimit(ctypes.Structure):',
  '  _fields_ = [("version", ctypes.c_uint16), ("length", ctypes.c_uint16), ("cpuPLimit", ctypes.c_uint32), ("gpuPLimit", ctypes.c_uint32), ("memPLimit", ctypes.c_uint32)]',
  'class SMCKeyInfo(ctypes.Structure):',
  '  _fields_ = [("dataSize", ctypes.c_uint32), ("dataType", ctypes.c_uint32), ("dataAttributes", ctypes.c_uint8)]',
  'class SMCKeyData(ctypes.Structure):',
  '  _fields_ = [("key", ctypes.c_uint32), ("vers", SMCVers), ("pLimitData", SMCPLimit), ("keyInfo", SMCKeyInfo), ("result", ctypes.c_uint8), ("status", ctypes.c_uint8), ("data8", ctypes.c_uint8), ("data32", ctypes.c_uint32), ("bytes", ctypes.c_uint8 * 32)]',
  'def decode_smc(dt, ds, raw):',
  '  if dt == 0x666C7420 and ds == 4: val = struct.unpack("<f", raw[:4])[0]',
  '  elif dt == 0x73703738 and ds == 2: val = struct.unpack(">h", raw[:2])[0] / 256.0',
  '  else: return None',
  '  return round(val, 2) if math.isfinite(val) and 0 < val <= 130 else None',
  'def spread(lst, cap):',
  '  if len(lst) <= cap: return lst',
  '  step = (len(lst) - 1) / float(cap - 1)',
  '  return [lst[round(i * step)] for i in range(cap)]',
  'smc_service = 0; smc_conn = ctypes.c_uint32(0); smc_opened = False; smc_meta = []',
  'sz = ctypes.sizeof(SMCKeyData)',
  'def smc_call(inp):',
  '  outp = SMCKeyData(); osz = ctypes.c_size_t(sz)',
  '  if io.IOConnectCallStructMethod(smc_conn.value, 2, ctypes.byref(inp), sz, ctypes.byref(outp), ctypes.byref(osz)) != 0 or outp.result != 0: return None',
  '  return outp',
  'try:',
  '  try: tp = ctypes.c_uint32.in_dll(libc, "mach_task_self_").value',
  '  except Exception:',
  '    libc.task_self_trap.argtypes = []; libc.task_self_trap.restype = ctypes.c_uint32',
  '    tp = libc.task_self_trap()',
  '  smatch = io.IOServiceMatching(b"AppleSMC") if tp else None',
  '  if smatch: smc_service = io.IOServiceGetMatchingService(0, smatch)',
  '  if smc_service and io.IOServiceOpen(smc_service, tp, 0, ctypes.byref(smc_conn)) == 0: smc_opened = True',
  '  if smc_opened and smc_conn.value:',
  '    inp = SMCKeyData(); inp.key = int.from_bytes(b"#KEY", "big"); inp.data8 = 9',
  '    ki = smc_call(inp)',
  '    total = 0',
  '    if ki and ki.keyInfo.dataSize >= 4:',
  '      inp2 = SMCKeyData(); inp2.key = inp.key; inp2.keyInfo.dataSize = ki.keyInfo.dataSize; inp2.data8 = 5',
  '      kv = smc_call(inp2)',
  '      if kv: total = struct.unpack(">I", bytes(kv.bytes[:4]))[0]',
  '    cands = {"cpu": [], "gpu": [], "disk": [], "bat": []}',
  '    for i in range(min(total, 8192)):',
  '      inp = SMCKeyData(); inp.data8 = 8; inp.data32 = i',
  '      o = smc_call(inp)',
  '      if not o: continue',
  '      k = o.key.to_bytes(4, "big").decode("ascii", "ignore")',
  '      if len(k) != 4: continue',
  '      if k.startswith(("Te", "Tp", "TC0")): cands["cpu"].append(("CPU SMC " + k, o.key))',
  '      elif k.startswith(("Tg", "TG")): cands["gpu"].append(("GPU SMC " + k, o.key))',
  '      elif k.startswith("TH0"): cands["disk"].append(("SSD SMC " + k, o.key))',
  '      elif k.startswith("TB") and k.endswith("T"): cands["bat"].append(("Battery SMC " + k, o.key))',
  '    chosen = spread(cands["cpu"], 10) + spread(cands["gpu"], 14) + cands["disk"][:4] + cands["bat"][:4]',
  '    for lbl, kid in chosen:',
  '      inp = SMCKeyData(); inp.key = kid; inp.data8 = 9',
  '      o = smc_call(inp)',
  '      if o and o.keyInfo.dataType in (0x666C7420, 0x73703738) and 0 < o.keyInfo.dataSize <= 32:',
  '        smc_meta.append((lbl, kid, o.keyInfo.dataType, o.keyInfo.dataSize))',
  'except Exception:',
  '  pass',
  'def read_smc():',
  '  out = []',
  '  if not smc_opened or not smc_conn.value: return out',
  '  for lbl, kid, dt, ds in smc_meta:',
  '    inp = SMCKeyData(); inp.key = kid; inp.keyInfo.dataSize = ds; inp.data8 = 5',
  '    o = smc_call(inp)',
  '    if not o: continue',
  '    val = decode_smc(dt, ds, bytes(o.bytes[:ds]))',
  '    if val is not None: out.append([lbl, val])',
  '  return out',
  'has_gpu_smc = any(lbl.startswith("GPU ") for lbl, _, _, _ in smc_meta)',
  'def read_iohid():',
  '  out = []',
  '  kcb = ctypes.c_void_p.in_dll(cf, "kCFTypeDictionaryKeyCallBacks")',
  '  vcb = ctypes.c_void_p.in_dll(cf, "kCFTypeDictionaryValueCallBacks")',
  '  k1 = cf.CFStringCreateWithCString(None, b"PrimaryUsagePage", 0x08000100)',
  '  k2 = cf.CFStringCreateWithCString(None, b"PrimaryUsage", 0x08000100)',
  '  kp = cf.CFStringCreateWithCString(None, b"Product", 0x08000100)',
  '  v1i, v2i = ctypes.c_int(0xff00), ctypes.c_int(5)',
  '  v1 = cf.CFNumberCreate(None, 9, ctypes.byref(v1i))',
  '  v2 = cf.CFNumberCreate(None, 9, ctypes.byref(v2i))',
  '  md = None; cl = None',
  '  try:',
  '    if k1 and k2 and v1 and v2:',
  '      ks = (vp * 2)(k1, k2); vs = (vp * 2)(v1, v2)',
  '      md = cf.CFDictionaryCreate(None, ks, vs, 2, ctypes.byref(kcb), ctypes.byref(vcb))',
  '    cl = io.IOHIDEventSystemClientCreate(None) if md else None',
  '    if cl and md and kp:',
  '      io.IOHIDEventSystemClientSetMatching(cl, md)',
  '      svcs = io.IOHIDEventSystemClientCopyServices(cl)',
  '      if svcs:',
  '        try:',
  '          buf = ctypes.create_string_buffer(256)',
  '          str_tid = cf.CFStringGetTypeID()',
  '          for i in range(cf.CFArrayGetCount(svcs)):',
  '            s = cf.CFArrayGetValueAtIndex(svcs, i)',
  '            if not s: continue',
  '            nm = io.IOHIDServiceClientCopyProperty(s, kp)',
  '            if not nm: continue',
  '            ok = cf.CFGetTypeID(nm) == str_tid and cf.CFStringGetCString(nm, buf, 256, 0x08000100)',
  '            cf.CFRelease(nm)',
  '            if not ok: continue',
  '            ev = io.IOHIDServiceClientCopyEvent(s, 15, 0, 0)',
  '            if not ev: continue',
  '            val = io.IOHIDEventGetFloatValue(ev, 15 << 16)',
  '            cf.CFRelease(ev)',
  '            if math.isfinite(val) and 0 < val <= 130: out.append([buf.value.decode("utf-8", "ignore"), round(val, 2)])',
  '        finally: cf.CFRelease(svcs)',
  '  except Exception: pass',
  '  finally:',
  '    if cl: cf.CFRelease(cl)',
  '    for o in (md, v1, v2, k1, k2, kp):',
  '      if o: cf.CFRelease(o)',
  '  return out',
  'imp_key = None',
  'try: imp_key = vp.in_dll(cf, "kCFURLVolumeAvailableCapacityForImportantUsageKey")',
  'except Exception: pass',
  'def read_important_avail(path_str):',
  '  if not imp_key: return -1',
  '  pb = path_str.encode("utf-8")',
  '  url = cf.CFURLCreateFromFileSystemRepresentation(None, pb, len(pb), True)',
  '  if not url: return -1',
  '  val = vp(); err = vp(); num = ctypes.c_int64(-1)',
  '  try:',
  '    if cf.CFURLCopyResourcePropertyForKey(url, imp_key, ctypes.byref(val), ctypes.byref(err)) and val.value:',
  '      cf.CFNumberGetValue(val, 4, ctypes.byref(num))',
  '  finally:',
  '    if val.value: cf.CFRelease(val)',
  '    if err.value: cf.CFRelease(err)',
  '    cf.CFRelease(url)',
  '  return num.value',
  'try:',
  '  for raw in sys.stdin:',
  '    line = raw.strip()',
  '    if not line or line == "quit": break',
  '    parts = line.split("|", 1)',
  '    seq = parts[0]',
  '    cmd = parts[1] if len(parts) > 1 else ""',
  '    if cmd == "smc":',
  '      res = read_smc()',
  '      if not any(lbl.startswith("CPU ") for lbl, _ in res): res = read_iohid() + res',
  '      gd = bool(has_gpu_smc and not any(lbl.startswith("GPU ") for lbl, _ in res))',
  '      payload = json.dumps({"t": res, "gd": gd})',
  '    elif cmd == "full":',
  '      res = read_iohid() + read_smc()',
  '      gd = bool(has_gpu_smc and not any(lbl.startswith("GPU ") for lbl, _ in res))',
  '      payload = json.dumps({"t": res, "gd": gd})',
  '    elif cmd.startswith("purgeable:"):',
  '      payload = str(read_important_avail(cmd[10:]))',
  '    else:',
  '      payload = "[]"',
  '    sys.stdout.write(f"@@MH:{seq}@@{payload}\\n")',
  '    sys.stdout.flush()',
  'finally:',
  '  if smc_opened and smc_conn.value: io.IOServiceClose(smc_conn.value)',
  '  if smc_service: io.IOObjectRelease(smc_service)'
].join('\n')

export interface MacHelperTempResult {
  temps: TempReading[]
  /** True when AppleSMC GPU die sensors exist in hardware but currently return <=0 (power-gated idle). */
  gpuTempDormant: boolean
}

export function parseMacHelperTemps(raw: string): MacHelperTempResult {
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { t?: unknown; gd?: unknown }
      const list = Array.isArray(parsed.t) ? parseMacIohid(JSON.stringify(parsed.t)) : []
      return { temps: list, gpuTempDormant: parsed.gd === true && !list.some((x) => x.src === 'gpu') }
    } catch {
      return { temps: [], gpuTempDormant: false }
    }
  }
  return { temps: parseMacIohid(trimmed), gpuTempDormant: false }
}

interface PendingReq {
  prefix: string
  resolve: (out: string | null) => void
  timer: ReturnType<typeof setTimeout>
}

export class MacThermalHelper {
  private child: ChildProcess | null = null
  private buf = ''
  private queue: PendingReq[] = []
  private seq = 0
  private idle: ReturnType<typeof setTimeout> | null = null
  private readonly idleMs: number

  constructor(idleMs = MAC_HELPER_IDLE_MS) {
    this.idleMs = idleMs
  }

  get running(): boolean {
    return this.child != null
  }

  private ensureChild(pythonPath: string): ChildProcess | null {
    if (this.child) return this.child
    let c: ChildProcess
    try {
      c = spawn(pythonPath, ['-u', '-c', MAC_THERMAL_HELPER_PY], {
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
    if (this.buf.length + d.length > MAX_MAC_HELPER_BUFFER_BYTES) {
      this.stop()
      return
    }
    this.buf += d
    for (;;) {
      const nl = this.buf.indexOf('\n')
      if (nl < 0) return
      const line = this.buf.slice(0, nl).replace(/\r$/, '')
      this.buf = this.buf.slice(nl + 1)
      const head = this.queue[0]
      if (!head) continue
      if (!line.startsWith(head.prefix)) continue
      this.queue.shift()
      clearTimeout(head.timer)
      if (this.queue.length === 0) this.armIdle()
      head.resolve(line.slice(head.prefix.length))
    }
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

  private send(pythonPath: string, cmd: string, timeoutMs = 3000): Promise<string | null> {
    const c = this.ensureChild(pythonPath)
    if (!c?.stdin) return Promise.resolve(null)
    this.clearIdle()
    const id = String(++this.seq)
    const prefix = `@@MH:${id}@@`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.stop()
      }, timeoutMs)
      const item: PendingReq = { prefix, resolve, timer }
      this.queue.push(item)
      try {
        c.stdin!.write(`${id}|${cmd}\n`)
      } catch {
        const idx = this.queue.indexOf(item)
        if (idx >= 0) this.queue.splice(idx, 1)
        clearTimeout(timer)
        this.stop()
        resolve(null)
      }
    })
  }

  async readTemps(pythonPath: string, full = false): Promise<MacHelperTempResult | null> {
    const raw = await this.send(pythonPath, full ? 'full' : 'smc', full ? 3500 : 2500)
    if (raw == null) return null
    return parseMacHelperTemps(raw)
  }

  /** Returns `kCFURLVolumeAvailableCapacityForImportantUsageKey` bytes, or null if unavailable. */
  async importantAvailableBytes(pythonPath: string, volumePath: string): Promise<number | null> {
    const raw = await this.send(pythonPath, `purgeable:${volumePath}`, 2000)
    if (raw == null) return null
    const n = Number(raw.trim())
    return Number.isFinite(n) && n > 0 ? n : null
  }

  stop(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = null
    const c = this.child
    this.reset()
    try {
      c?.stdin?.end('quit\n')
    } catch {
      // already closed
    }
    try {
      c?.kill('SIGKILL')
    } catch {
      // already gone
    }
  }

  async stopAndWait(timeoutMs = 300): Promise<void> {
    const c = this.child
    if (!c) {
      this.stop()
      return
    }
    const closed = new Promise<void>((resolve) => {
      if (c.exitCode != null || c.signalCode != null) return resolve()
      const t = setTimeout(resolve, timeoutMs)
      t.unref?.()
      c.once('close', () => {
        clearTimeout(t)
        resolve()
      })
    })
    this.stop()
    await closed
  }
}
