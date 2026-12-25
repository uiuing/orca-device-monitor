// Parsers for macOS command output: vm_stat, sysctl, pmset, ioreg, netstat, native
// IOKit/IOHID thermal sensors, and optional rootless CLI probes (smctemp, macmon, osx-cpu-temp).

import type { BatteryInfo, MemInfo, TempReading, TempSource } from '../../shared/types.ts'

export function parseVmStat(text: string): Record<string, number> & { pageSize: number } {
  const ps = /page size of (\d+) bytes/.exec(text)
  const out: Record<string, number> = {}
  for (const line of text.split('\n')) {
    const m = /^"?([^":]+)"?:\s+(\d+)\.?$/.exec(line.trim())
    if (m) out[m[1].trim()] = Number(m[2])
  }
  return Object.assign(out, { pageSize: ps ? Number(ps[1]) : 4096 })
}

/** `vm.swapusage: total = 2048.00M  used = 1024.00M  free = …` → bytes. */
export function parseSwapUsage(text: string): { total: number; used: number } {
  const unit = (n: string, u: string) => Number(n) * (u === 'G' ? 1024 ** 3 : u === 'K' ? 1024 : 1024 ** 2)
  const t = /total = ([\d.]+)([KMG])/.exec(text)
  const u = /used = ([\d.]+)([KMG])/.exec(text)
  return { total: t ? unit(t[1], t[2]) : 0, used: u ? unit(u[1], u[2]) : 0 }
}

/** `kern.memorystatus_vm_pressure_level` (1=normal, 2=warn, 4=critical) → MemInfo.pressure. */
export function parseMacMemPressure(raw: string | undefined): MemInfo['pressure'] {
  const n = Number(String(raw ?? '').trim())
  if (n === 1) return 'normal'
  if (n === 2) return 'warn'
  if (n === 4) return 'critical'
  return null
}

/**
 * Memory the way Activity Monitor counts it: app memory (anonymous − purgeable) + wired +
 * compressed; file-backed and purgeable pages are reclaimable cache.
 */
export function memFromVmStat(
  vm: ReturnType<typeof parseVmStat>,
  totalBytes: number,
  swap: { total: number; used: number },
  pressure: MemInfo['pressure'] = undefined
): MemInfo {
  const p = vm.pageSize
  const g = (k: string) => vm[k] ?? 0
  const anon = vm['Anonymous pages']
  const app = anon != null ? anon - g('Pages purgeable') : g('Pages active')
  const used = (app + g('Pages wired down') + g('Pages occupied by compressor')) * p
  const cache = (g('File-backed pages') + g('Pages purgeable')) * p
  const usedB = Math.max(0, Math.min(used, totalBytes))
  return {
    totalBytes,
    usedBytes: usedB,
    cacheBytes: Math.max(0, Math.min(cache, totalBytes - usedB)),
    swapTotalBytes: swap.total,
    swapUsedBytes: swap.used,
    quota: null,
    ...(pressure !== undefined ? { pressure } : {})
  }
}

/** `key: value` lines from `sysctl a b c`. */
export function parseSysctl(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const m = /^([\w.]+):\s*(.*)$/.exec(line.trim())
    if (m) out[m[1]] = m[2].trim()
  }
  return out
}

/** `vm.loadavg: { 2.10 1.96 1.88 }`. */
export function parseMacLoad(s: string | undefined): [number, number, number] | null {
  const f = String(s ?? '').replace(/[{}]/g, ' ').trim().split(/\s+/).map(Number)
  return f.length >= 3 && f.slice(0, 3).every(Number.isFinite) ? [f[0], f[1], f[2]] : null
}

/** `kern.boottime: { sec = 1712345678, usec = 0 } …` → uptime seconds. */
export function uptimeFromBoottime(s: string | undefined, nowMs: number): number | null {
  const m = /sec = (\d+)/.exec(String(s ?? ''))
  return m ? Math.max(0, Math.round(nowMs / 1000 - Number(m[1]))) : null
}

/** `pmset -g batt` (and optionally `pmset -g` for low power mode). */
export function parsePmsetBatt(text: string, settings = ''): { battery: BatteryInfo | null; ac: boolean } {
  const ac = /drawing from 'AC Power'/.test(text)
  const m = /InternalBattery[^\n]*?\s(\d+)%;\s*([^;]+);\s*([^\n]*)/.exec(text)
  const lowPower = /lowpowermode\s+1/.test(settings)
  if (!m) return { battery: null, ac: ac || !/Battery Power/.test(text) }
  const pctVal = Number(m[1])
  const st = m[2].trim().toLowerCase()
  const state: BatteryInfo['state'] =
    st === 'charging' || st === 'finishing charge'
      ? 'charging'
      : st === 'discharging'
        ? 'discharging'
        : st === 'charged'
          ? 'full'
          : st === 'ac attached' || st === 'not charging'
            ? pctVal >= 100
              ? 'full'
              : 'plugged'
            : 'unknown'
  const t = /(\d+):(\d{2}) remaining/.exec(m[3])
  return {
    battery: { pct: pctVal, state, minutesLeft: t ? Number(t[1]) * 60 + Number(t[2]) : null, watts: null, lowPower },
    ac
  }
}

/** `"Device Utilization %"=24` from `ioreg -r -d 1 -w 0 -c IOAccelerator`. */
export function parseIoregGpu(text: string): number | null {
  const m = /"Device Utilization %"\s*=\s*(\d+)/.exec(text)
  return m ? Number(m[1]) : null
}

/** Total bytes per interface from `netstat -ibn` (link rows only). */
export function parseNetstatIb(text: string): { iface: string; rx: number; tx: number }[] {
  const lines = text.split('\n')
  const head = lines[0]?.trim().split(/\s+/) ?? []
  const ib = head.indexOf('Ibytes'), ob = head.indexOf('Obytes')
  if (ib < 0 || ob < 0) return []
  const out = new Map<string, { iface: string; rx: number; tx: number }>()
  for (const line of lines.slice(1)) {
    if (!line.includes('<Link#')) continue
    const f = line.trim().split(/\s+/)
    const shift = f.length < head.length ? -1 : 0
    const rx = Number(f[ib + shift]), tx = Number(f[ob + shift])
    if (!f[0] || !Number.isFinite(rx) || !Number.isFinite(tx)) continue
    if (!out.has(f[0])) out.set(f[0], { iface: f[0], rx, tx })
  }
  return [...out.values()]
}

export const isPhysicalMacNic = (iface: string): boolean => /^(en\d+)$/.test(iface)

export interface ProbeTemps {
  cpu: number | null
  gpu: number | null
}

const t = (s: string | undefined): number | null => {
  const n = Number(String(s ?? '').replace(/[^\d.\-]/g, ''))
  return s != null && Number.isFinite(n) && n > 0 && n <= 130 ? Math.round(n * 10) / 10 : null
}

/** `smctemp -c` and `smctemp -g` each print one number. */
export function parseSmctemp(cpuOut: string, gpuOut: string): ProbeTemps {
  return { cpu: t(cpuOut.trim().split('\n')[0]), gpu: t(gpuOut.trim().split('\n')[0]) }
}

/** `osx-cpu-temp` prints `52.3°C`. */
export function parseOsxCpuTemp(out: string): ProbeTemps {
  return { cpu: t(out.trim().split('\n')[0]), gpu: null }
}

/** One JSON line from `macmon pipe -s 1`, which has `temp.cpu_temp_avg` and `temp.gpu_temp_avg`. */
export function parseMacmon(out: string): ProbeTemps {
  for (const line of out.split('\n')) {
    try {
      const j = JSON.parse(line) as { temp?: { cpu_temp_avg?: number; gpu_temp_avg?: number } }
      if (j.temp) return { cpu: t(String(j.temp.cpu_temp_avg)), gpu: t(String(j.temp.gpu_temp_avg)) }
    } catch {
      // not a JSON line
    }
  }
  return { cpu: null, gpu: null }
}

/** Apple Silicon (M1–M4) and Intel AppleSMC GPU temperature keys. */
export const MACOS_SMC_GPU_KEYS = [
  'Tg04', 'Tg05', 'Tg0D', 'Tg0L', 'Tg0T', 'Tg0f', 'Tg0j', 'Tg0u', 'Tg0v',
  'Tg1Y', 'Tg1d', 'Tg1k', 'Tg0G', 'Tg0H', 'Tg1U', 'Tg1V', 'Tg1W', 'Tg1X',
  'TG0D', 'TG0P'
] as const

export const SMC_TYPE_FLT = 0x666c7420
export const SMC_TYPE_SP78 = 0x73703738

/**
 * Decodes an AppleSMC temperature payload (`flt ` little-endian IEEE-754 float on Apple Silicon,
 * or `sp78` big-endian signed 8.8 fixed-point on Intel/legacy SMC). Rejects NaN, Inf, <= 0, > 130.
 */
export function decodeSmcTemp(dataType: string | number, rawBytes: Uint8Array | readonly number[]): number | null {
  const typeCode =
    typeof dataType === 'number'
      ? dataType >>> 0
      : dataType.length === 4
        ? (((dataType.charCodeAt(0) & 0xff) << 24) |
            ((dataType.charCodeAt(1) & 0xff) << 16) |
            ((dataType.charCodeAt(2) & 0xff) << 8) |
            (dataType.charCodeAt(3) & 0xff)) >>> 0
        : 0
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : Uint8Array.from(rawBytes)
  let val = Number.NaN
  if (typeCode === SMC_TYPE_FLT) {
    if (bytes.byteLength < 4) return null
    val = new DataView(bytes.buffer, bytes.byteOffset, 4).getFloat32(0, true)
  } else if (typeCode === SMC_TYPE_SP78) {
    if (bytes.byteLength < 2) return null
    val = new DataView(bytes.buffer, bytes.byteOffset, 2).getInt16(0, false) / 256
  } else {
    return null
  }
  if (!Number.isFinite(val) || val <= 0 || val > 130) return null
  return Math.round(val * 100) / 100
}

/**
 * Native zero-install macOS IOKit/IOHID + AppleSMC temperature reader using Python 3 + ctypes.
 * Runs in one subprocess: reads IOHID temperature events (`0xff00` / `5`) for CPU/NAND/battery
 * and AppleSMC GPU keys (`flt ` little-endian float & `sp78` big-endian signed 8.8) via
 * `IOConnectCallStructMethod(..., 2, ...)` with strict 80-byte `SMCKeyData_t` layout.
 */
export const MACOS_IOHID_PY = [
  'import ctypes, json, math, struct',
  'cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")',
  'io = ctypes.CDLL("/System/Library/Frameworks/IOKit.framework/IOKit")',
  'vp = ctypes.c_void_p',
  'cf.CFStringCreateWithCString.argtypes = [vp, ctypes.c_char_p, ctypes.c_uint32]',
  'cf.CFStringCreateWithCString.restype = vp',
  'cf.CFNumberCreate.argtypes = [vp, ctypes.c_long, vp]',
  'cf.CFNumberCreate.restype = vp',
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
  'out = []',
  'kcb = ctypes.c_void_p.in_dll(cf, "kCFTypeDictionaryKeyCallBacks")',
  'vcb = ctypes.c_void_p.in_dll(cf, "kCFTypeDictionaryValueCallBacks")',
  'k1 = cf.CFStringCreateWithCString(None, b"PrimaryUsagePage", 0x08000100)',
  'k2 = cf.CFStringCreateWithCString(None, b"PrimaryUsage", 0x08000100)',
  'kp = cf.CFStringCreateWithCString(None, b"Product", 0x08000100)',
  'v1i, v2i = ctypes.c_int(0xff00), ctypes.c_int(5)',
  'v1 = cf.CFNumberCreate(None, 9, ctypes.byref(v1i))',
  'v2 = cf.CFNumberCreate(None, 9, ctypes.byref(v2i))',
  'md = None',
  'cl = None',
  'try:',
  '  if k1 and k2 and v1 and v2:',
  '    ks = (vp * 2)(k1, k2); vs = (vp * 2)(v1, v2)',
  '    md = cf.CFDictionaryCreate(None, ks, vs, 2, ctypes.byref(kcb), ctypes.byref(vcb))',
  '  cl = io.IOHIDEventSystemClientCreate(None) if md else None',
  '  if cl and md and kp:',
  '    io.IOHIDEventSystemClientSetMatching(cl, md)',
  '    svcs = io.IOHIDEventSystemClientCopyServices(cl)',
  '    if svcs:',
  '      try:',
  '        buf = ctypes.create_string_buffer(256)',
  '        str_tid = cf.CFStringGetTypeID()',
  '        for i in range(cf.CFArrayGetCount(svcs)):',
  '          s = cf.CFArrayGetValueAtIndex(svcs, i)',
  '          if not s: continue',
  '          nm = io.IOHIDServiceClientCopyProperty(s, kp)',
  '          if not nm: continue',
  '          ok = cf.CFGetTypeID(nm) == str_tid and cf.CFStringGetCString(nm, buf, 256, 0x08000100)',
  '          cf.CFRelease(nm)',
  '          if not ok: continue',
  '          ev = io.IOHIDServiceClientCopyEvent(s, 15, 0, 0)',
  '          if not ev: continue',
  '          val = io.IOHIDEventGetFloatValue(ev, 15 << 16)',
  '          cf.CFRelease(ev)',
  '          if math.isfinite(val) and 0 < val <= 130: out.append([buf.value.decode("utf-8", "ignore"), round(val, 2)])',
  '      finally:',
  '        cf.CFRelease(svcs)',
  'except Exception:',
  '  pass',
  'finally:',
  '  if cl: cf.CFRelease(cl)',
  '  for o in (md, v1, v2, k1, k2, kp):',
  '    if o: cf.CFRelease(o)',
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
  `SMC_GPU_KEYS = (${MACOS_SMC_GPU_KEYS.map((k) => JSON.stringify(k)).join(', ')})`,
  'service = 0',
  'conn = ctypes.c_uint32(0)',
  'opened = False',
  'try:',
  '  libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")',
  '  io.IOServiceMatching.argtypes = [ctypes.c_char_p]',
  '  io.IOServiceMatching.restype = vp',
  '  io.IOServiceGetMatchingService.argtypes = [ctypes.c_uint32, vp]',
  '  io.IOServiceGetMatchingService.restype = ctypes.c_uint32',
  '  io.IOServiceOpen.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32)]',
  '  io.IOServiceOpen.restype = ctypes.c_int32',
  '  io.IOConnectCallStructMethod.argtypes = [ctypes.c_uint32, ctypes.c_uint32, vp, ctypes.c_size_t, vp, ctypes.POINTER(ctypes.c_size_t)]',
  '  io.IOConnectCallStructMethod.restype = ctypes.c_int32',
  '  io.IOServiceClose.argtypes = [ctypes.c_uint32]',
  '  io.IOServiceClose.restype = ctypes.c_int32',
  '  io.IOObjectRelease.argtypes = [ctypes.c_uint32]',
  '  io.IOObjectRelease.restype = ctypes.c_int32',
  '  task_port = 0',
  '  try:',
  '    task_port = ctypes.c_uint32.in_dll(libc, "mach_task_self_").value',
  '  except (ValueError, AttributeError, OSError):',
  '    libc.task_self_trap.argtypes = []',
  '    libc.task_self_trap.restype = ctypes.c_uint32',
  '    task_port = libc.task_self_trap()',
  '  if task_port:',
  '    smatch = io.IOServiceMatching(b"AppleSMC")',
  '    if smatch: service = io.IOServiceGetMatchingService(0, smatch)',
  '    if service and io.IOServiceOpen(service, task_port, 0, ctypes.byref(conn)) == 0:',
  '      opened = True',
  '    if opened and conn.value:',
  '      sz = ctypes.sizeof(SMCKeyData)',
  '      gpu_keys = []',
  '      try:',
  '        ki_in = SMCKeyData(); ki_out = SMCKeyData(); ki_in.key = int.from_bytes(b"#KEY", "big"); ki_in.data8 = 9; ki_sz = ctypes.c_size_t(sz)',
  '        if io.IOConnectCallStructMethod(conn.value, 2, ctypes.byref(ki_in), sz, ctypes.byref(ki_out), ctypes.byref(ki_sz)) == 0 and ki_out.result == 0 and ki_out.keyInfo.dataSize >= 4:',
  '          kv_in = SMCKeyData(); kv_out = SMCKeyData(); kv_in.key = ki_in.key; kv_in.keyInfo.dataSize = ki_out.keyInfo.dataSize; kv_in.data8 = 5; kv_sz = ctypes.c_size_t(sz)',
  '          if io.IOConnectCallStructMethod(conn.value, 2, ctypes.byref(kv_in), sz, ctypes.byref(kv_out), ctypes.byref(kv_sz)) == 0 and kv_out.result == 0:',
  '            total_k = struct.unpack(">I", bytes(kv_out.bytes[:4]))[0]',
  '            for idx in range(min(total_k, 8192)):',
  '              en_in = SMCKeyData(); en_out = SMCKeyData(); en_in.data8 = 8; en_in.data32 = idx; en_sz = ctypes.c_size_t(sz)',
  '              if io.IOConnectCallStructMethod(conn.value, 2, ctypes.byref(en_in), sz, ctypes.byref(en_out), ctypes.byref(en_sz)) != 0 or en_out.result != 0: continue',
  '              ks = en_out.key.to_bytes(4, "big").decode("ascii", "ignore")',
  '              if len(ks) == 4 and ks.startswith(("Tg", "TG")): gpu_keys.append(ks)',
  '      except Exception:',
  '        pass',
  '      if len(gpu_keys) > 14:',
  '        step = (len(gpu_keys) - 1) / 13.0',
  '        gpu_keys = [gpu_keys[round(i * step)] for i in range(14)]',
  '      for k in (gpu_keys or SMC_GPU_KEYS):',
  '        kid = int.from_bytes(k.encode("ascii"), "big")',
  '        inp = SMCKeyData(); outp = SMCKeyData()',
  '        inp.key = kid; inp.data8 = 9',
  '        out_sz = ctypes.c_size_t(sz)',
  '        if io.IOConnectCallStructMethod(conn.value, 2, ctypes.byref(inp), sz, ctypes.byref(outp), ctypes.byref(out_sz)) != 0: continue',
  '        dt, ds = outp.keyInfo.dataType, outp.keyInfo.dataSize',
  '        if outp.result != 0 or ds == 0 or ds > 32 or dt not in (0x666C7420, 0x73703738): continue',
  '        inp2 = SMCKeyData(); outp2 = SMCKeyData()',
  '        inp2.key = kid; inp2.keyInfo.dataSize = ds; inp2.data8 = 5',
  '        out_sz2 = ctypes.c_size_t(sz)',
  '        if io.IOConnectCallStructMethod(conn.value, 2, ctypes.byref(inp2), sz, ctypes.byref(outp2), ctypes.byref(out_sz2)) != 0: continue',
  '        if outp2.result != 0: continue',
  '        val = decode_smc(dt, ds, bytes(outp2.bytes[:ds]))',
  '        if val is not None: out.append(["GPU SMC " + k, val])',
  'except Exception:',
  '  pass',
  'finally:',
  '  if opened and conn.value: io.IOServiceClose(conn.value)',
  '  if service: io.IOObjectRelease(service)',
  'print(json.dumps(out))'
].join('\n')

/**
 * Fallback JXA script (`/usr/bin/osascript -l JavaScript`) binding private IOKit IOHID SPIs,
 * CoreFoundation helpers, and AppleSMC IOConnect symbols via `ObjC.bindFunction` when Python 3
 * is unavailable (runs in the same single subprocess).
 */
export const MACOS_IOHID_JXA = [
  'ObjC.import("Foundation");',
  'ObjC.import("CoreFoundation");',
  'ObjC.import("IOKit");',
  'const isNull = (p) => !p || ObjC.castRefToObject(p).isNil();',
  'const out = [];',
  'try {',
  'ObjC.bindFunction("IOHIDEventSystemClientCreate", ["void*", ["void*"]]);',
  'ObjC.bindFunction("IOHIDEventSystemClientSetMatching", ["void", ["void*", "void*"]]);',
  'ObjC.bindFunction("IOHIDEventSystemClientCopyServices", ["void*", ["void*"]]);',
  'ObjC.bindFunction("IOHIDServiceClientCopyProperty", ["void*", ["void*", "void*"]]);',
  'ObjC.bindFunction("IOHIDServiceClientCopyEvent", ["void*", ["void*", "long long", "int", "long long"]]);',
  'ObjC.bindFunction("IOHIDEventGetFloatValue", ["double", ["void*", "unsigned int"]]);',
  'ObjC.bindFunction("CFRelease", ["void", ["void*"]]);',
  'ObjC.bindFunction("CFArrayGetCount", ["long", ["void*"]]);',
  'ObjC.bindFunction("CFArrayGetValueAtIndex", ["void*", ["void*", "long"]]);',
  'ObjC.bindFunction("CFGetTypeID", ["unsigned long", ["void*"]]);',
  'ObjC.bindFunction("CFStringGetTypeID", ["unsigned long", []]);',
  'const cl = $.IOHIDEventSystemClientCreate(null);',
  'if (!isNull(cl)) {',
  '  try {',
  '    const match = $({ PrimaryUsagePage: 0xff00, PrimaryUsage: 5 });',
  '    $.IOHIDEventSystemClientSetMatching(cl, ObjC.castObjectToRef(match));',
  '    const svcs = $.IOHIDEventSystemClientCopyServices(cl);',
  '    if (!isNull(svcs)) {',
  '      try {',
  '        const n = $.CFArrayGetCount(svcs);',
  '        const strTid = $.CFStringGetTypeID();',
  '        const prodKey = ObjC.castObjectToRef($("Product"));',
  '        for (let i = 0; i < n; i++) {',
  '          const s = $.CFArrayGetValueAtIndex(svcs, i);',
  '          if (isNull(s)) continue;',
  '          const nmRef = $.IOHIDServiceClientCopyProperty(s, prodKey);',
  '          if (isNull(nmRef)) continue;',
  '          let nm = null;',
  '          try {',
  '            if ($.CFGetTypeID(nmRef) === strTid) nm = ObjC.unwrap(ObjC.castRefToObject(nmRef));',
  '          } finally {',
  '            $.CFRelease(nmRef);',
  '          }',
  '          if (!nm) continue;',
  '          const ev = $.IOHIDServiceClientCopyEvent(s, 15, 0, 0);',
  '          if (isNull(ev)) continue;',
  '          try {',
  '            const val = $.IOHIDEventGetFloatValue(ev, 15 << 16);',
  '            if (Number.isFinite(val) && val > 0 && val <= 130) out.push([String(nm), Math.round(val * 100) / 100]);',
  '          } finally {',
  '            $.CFRelease(ev);',
  '          }',
  '        }',
  '      } finally {',
  '        $.CFRelease(svcs);',
  '      }',
  '    }',
  '  } finally {',
  '    $.CFRelease(cl);',
  '  }',
  '}',
  '} catch (_) {}',
  'const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";',
  'const b64Enc = (u) => {',
  '  let r = "";',
  '  for (let i = 0; i < u.length; i += 3) {',
  '    const a = u[i], b = i + 1 < u.length ? u[i + 1] : 0, c = i + 2 < u.length ? u[i + 2] : 0;',
  '    r += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)] + (i + 1 < u.length ? B64[((b & 15) << 2) | (c >> 6)] : "=") + (i + 2 < u.length ? B64[c & 63] : "=");',
  '  }',
  '  return r;',
  '};',
  'const b64Dec = (s) => {',
  '  const clean = s.replace(/[^A-Za-z0-9+/]/g, "");',
  '  const bytes = [];',
  '  for (let i = 0; i < clean.length; i += 4) {',
  '    const a = B64.indexOf(clean[i]), b = B64.indexOf(clean[i + 1]);',
  '    const c = i + 2 < clean.length ? B64.indexOf(clean[i + 2]) : -1;',
  '    const d = i + 3 < clean.length ? B64.indexOf(clean[i + 3]) : -1;',
  '    bytes.push((a << 2) | (b >> 4));',
  '    if (c >= 0) bytes.push(((b & 15) << 4) | (c >> 2));',
  '    if (d >= 0) bytes.push(((c & 3) << 6) | d);',
  '  }',
  '  return Uint8Array.from(bytes);',
  '};',
  'const nsBytes = (u) => $.NSMutableData.alloc.initWithBase64EncodedStringOptions($(b64Enc(u)), 0);',
  'const readNs = (d) => b64Dec(ObjC.unwrap(d.base64EncodedStringWithOptions(0)));',
  'const smcCall = (conn, keyId, data8, dataSize) => {',
  '  const inBuf = new Uint8Array(80);',
  '  const inView = new DataView(inBuf.buffer);',
  '  inView.setUint32(0, keyId, true);',
  '  inView.setUint32(28, dataSize, true);',
  '  inBuf[42] = data8;',
  '  const szBuf = new Uint8Array(8);',
  '  new DataView(szBuf.buffer).setUint32(0, 80, true);',
  '  const inD = nsBytes(inBuf), outD = $.NSMutableData.dataWithLength(80), szD = nsBytes(szBuf);',
  '  if ($.IOConnectCallStructMethod(conn, 2, inD.bytes, 80, outD.mutableBytes, szD.mutableBytes) !== 0) return null;',
  '  return readNs(outD);',
  '};',
  `const smcKeys = [${MACOS_SMC_GPU_KEYS.map((k) => JSON.stringify(k)).join(', ')}];`,
  'let service = 0, conn = 0, opened = false;',
  'try {',
  '  ObjC.bindFunction("IOServiceMatching", ["void*", ["char*"]]);',
  '  ObjC.bindFunction("IOServiceGetMatchingService", ["unsigned int", ["unsigned int", "void*"]]);',
  '  ObjC.bindFunction("IOServiceOpen", ["int", ["unsigned int", "unsigned int", "unsigned int", "void*"]]);',
  '  ObjC.bindFunction("IOConnectCallStructMethod", ["int", ["unsigned int", "unsigned int", "void*", "unsigned long", "void*", "void*"]]);',
  '  ObjC.bindFunction("IOServiceClose", ["int", ["unsigned int"]]);',
  '  ObjC.bindFunction("IOObjectRelease", ["int", ["unsigned int"]]);',
  '  ObjC.bindFunction("task_self_trap", ["unsigned int", []]);',
  '  const smatch = $.IOServiceMatching("AppleSMC");',
  '  if (!isNull(smatch)) service = $.IOServiceGetMatchingService(0, smatch);',
  '  if (service) {',
  '    const connD = $.NSMutableData.dataWithLength(4);',
  '    if ($.IOServiceOpen(service, $.task_self_trap(), 0, connD.mutableBytes) === 0) {',
  '      opened = true;',
  '      conn = new DataView(readNs(connD).buffer).getUint32(0, true);',
  '    }',
  '  }',
  '  if (opened && conn) {',
  '    for (const k of smcKeys) {',
  '      const kid = ((k.charCodeAt(0) << 24) | (k.charCodeAt(1) << 16) | (k.charCodeAt(2) << 8) | k.charCodeAt(3)) >>> 0;',
  '      const info = smcCall(conn, kid, 9, 0);',
  '      if (!info || info.length < 80 || info[40] !== 0) continue;',
  '      const iv = new DataView(info.buffer, info.byteOffset, 80);',
  '      const ds = iv.getUint32(28, true), dt = iv.getUint32(32, true);',
  '      if (ds === 0 || ds > 32 || (dt !== 0x666c7420 && dt !== 0x73703738)) continue;',
  '      const rd = smcCall(conn, kid, 5, ds);',
  '      if (!rd || rd.length < 80 || rd[40] !== 0) continue;',
  '      const rv = new DataView(rd.buffer, rd.byteOffset + 48, 32);',
  '      const val = dt === 0x666c7420 && ds === 4 ? rv.getFloat32(0, true) : dt === 0x73703738 && ds === 2 ? rv.getInt16(0, false) / 256 : Number.NaN;',
  '      if (Number.isFinite(val) && val > 0 && val <= 130) out.push(["GPU SMC " + k, Math.round(val * 100) / 100]);',
  '    }',
  '  }',
  '} catch (_) {',
  '  // AppleSMC unavailable; return IOHID readings only',
  '} finally {',
  '  if (opened && conn) $.IOServiceClose(conn);',
  '  if (service) $.IOObjectRelease(service);',
  '}',
  'JSON.stringify(out);'
].join('\n')

/**
 * Classifies a macOS IOHID or AppleSMC temperature sensor name into a hardware component.
 * Returns `null` for calibration (`tcal`) sensors that should be ignored.
 */
export function classifyMacSensor(name: string): TempSource | null {
  const s = name.trim()
  if (!s || /tcal/i.test(s)) return null
  if (/^(?:PMU tdie|SOC MTR Temp|PMGR SOC Die|eACC|pACC|CPU|T[ep][0-9A-Za-z]{2}\b|TC0[A-Za-z]\b)|pmgr\s+soc\s+die|cpu\s*die|cpu\s*temp/i.test(s)) return 'cpu'
  if (/^(?:GPU|PMU tgpu|T[gG][0-9A-Za-z]{2}\b)|gpu\s*temp/i.test(s)) return 'gpu'
  if (/^(?:NAND|SSD|TH0[A-Za-z0-9]\b)|nand\s|ssd\s/i.test(s)) return 'disk'
  if (/gas gauge battery|^battery|^TB[0-9]T\b/i.test(s)) return 'battery'
  return 'other'
}

export interface MacCoreTicks {
  user: number
  sys: number
  idle: number
  nice: number
}

/** Parses per-core `[user, sys, idle, nice]` tick lines from `host_processor_info` (`user sys idle nice` per line). */
export function parseMacCpuTicks(text: string): MacCoreTicks[] | null {
  const out: MacCoreTicks[] = []
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/).map(Number)
    if (f.length < 4 || !f.slice(0, 4).every(Number.isFinite)) continue
    out.push({ user: f[0], sys: f[1], idle: f[2], nice: f[3] })
  }
  return out.length ? out : null
}

/** Computes total CPU%, per-core CPU%, and user/sys breakdown from two `host_processor_info` snapshots. */
export function macCpuDelta(
  prev: MacCoreTicks[],
  cur: MacCoreTicks[]
): { pct: number; cores: number[]; user: number; sys: number } | null {
  if (!prev.length || prev.length !== cur.length) return null
  let all = 0
  let idle = 0
  let user = 0
  let sys = 0
  const cores: number[] = []
  for (let i = 0; i < cur.length; i++) {
    const du = cur[i].user - prev[i].user
    const ds = cur[i].sys - prev[i].sys
    const di = cur[i].idle - prev[i].idle
    const dn = cur[i].nice - prev[i].nice
    const a = du + ds + di + dn
    if (a <= 0 || du < 0 || ds < 0 || di < 0 || dn < 0) {
      cores.push(0)
      continue
    }
    all += a
    idle += di
    user += du + dn
    sys += ds
    cores.push(Math.max(0, Math.min(100, (1 - di / a) * 100)))
  }
  if (all <= 0) return null
  return {
    pct: Math.max(0, Math.min(100, (1 - idle / all) * 100)),
    cores,
    user: (user / all) * 100,
    sys: (sys / all) * 100
  }
}

/**
 * Parses macOS IOHID temperature output (JSON array `[[name, temp], ...]` or `[{"name","c"}]`,
 * or `name\ttemp` / `name|temp` lines). Drops `tcal` calibration sensors and values `<= 0` or `> 130`.
 */
export function parseMacIohid(stdout: string): TempReading[] {
  const raw: [string, number][] = []
  const trimmed = stdout.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (Array.isArray(item) && item.length >= 2) {
            raw.push([String(item[0] ?? ''), Number(item[1])])
          } else if (item && typeof item === 'object') {
            const o = item as Record<string, unknown>
            raw.push([String(o.name ?? o.label ?? ''), Number(o.c ?? o.temp ?? o.value)])
          }
        }
      }
    } catch {
      return []
    }
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      const l = line.trim()
      if (!l) continue
      const parts = l.includes('\t') ? l.split('\t') : l.split('|')
      if (parts.length < 2) continue
      raw.push([parts[0].trim(), Number(parts[1].trim())])
    }
  }
  const out: TempReading[] = []
  const seen = new Map<string, number>()
  for (const [label, c] of raw) {
    if (!Number.isFinite(c) || c <= 0 || c > 130) continue
    const src = classifyMacSensor(label)
    if (!src) continue
    const clean = label.trim()
    const n = (seen.get(clean) ?? 0) + 1
    seen.set(clean, n)
    out.push({ src, label: n > 1 ? `${clean} #${n}` : clean, c: Math.round(c * 10) / 10 })
  }
  return out
}

/** `Apple M4 Pro` → `M4 Pro`; Intel names pass through shortened. */
export function chipLabel(brand: string): string {
  const m = /Apple (M\d+(?: (?:Pro|Max|Ultra))?)/.exec(brand)
  if (m) return m[1]
  return brand.replace(/\(R\)|\(TM\)/g, '').replace(/ CPU @ .*$/, '').replace(/^Intel Core /, 'Core ').trim()
}

/** APFS system, VM, preboot and snapshot volumes are not user disks. */
export function isMacSystemVolume(mount: string): boolean {
  return /^\/System\/Volumes\/(VM|Preboot|Update|xarts|iSCPreboot|Hardware|Recovery)|^\/private\/var\/vm|^\/Volumes\/com\.apple|^\/dev$|^\/(?:Volumes\/)?\.timemachine|^\/Library\/Developer\/CoreSimulator/.test(mount)
}

export interface MacMount {
  dev: string
  mount: string
  fs: string
  readOnly: boolean
}

/** Optical images, network shares and synthetic filesystems: never local user capacity. */
const MAC_IGNORED_FS = new Set(['cd9660', 'udf', 'cddafs', 'webdav', 'smbfs', 'afpfs', 'nfs', 'ftp', 'autofs', 'devfs'])

/** `mount`, `df` and `readdir` can disagree on Unicode composition and trailing blanks. */
const macMountKey = (mount: string): string => mount.trim().normalize('NFC')

/**
 * macOS `mount` output, keyed by mount point: `<device> on <mount point> (<fstype>, <option>, ...)`.
 * Volume names may contain spaces and parentheses, so the attributes start at the last ` (` and the
 * device ends at the first ` on `. Lines of any other shape are skipped.
 */
export function parseMacMounts(text: string): Map<string, MacMount> {
  const out = new Map<string, MacMount>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const on = line.indexOf(' on ')
    const open = line.lastIndexOf(' (')
    if (on <= 0 || open <= on + 4 || !line.endsWith(')')) continue
    const mount = line.slice(on + 4, open)
    const [fs, ...opts] = line.slice(open + 2, -1).split(',').map((o) => o.trim().toLowerCase())
    if (!mount.startsWith('/') || !fs) continue
    out.set(macMountKey(mount), { dev: line.slice(0, on), mount, fs, readOnly: opts.includes('read-only') || opts.includes('ro') })
  }
  return out
}

/**
 * Whether a macOS mount point is a disk worth reporting. The boot volume always is: `/` is a sealed
 * read-only snapshot on current macOS and the only system volume on releases without a Data volume.
 * Any other read-only mount is an installer image, a snapshot or a system cryptex. A mount point
 * missing from `mounts` is judged by its path alone, so a failed `mount` never hides a real disk.
 */
export function isMacUserVolume(mount: string, mounts: ReadonlyMap<string, MacMount>): boolean {
  if (mount === '/' || mount === '/System/Volumes/Data') return true
  if (isMacSystemVolume(mount)) return false
  const info = mounts.get(macMountKey(mount))
  return !info || !(info.readOnly || MAC_IGNORED_FS.has(info.fs))
}
