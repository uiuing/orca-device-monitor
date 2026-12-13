import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { Script } from 'node:vm'
import {
  chipLabel,
  classifyMacSensor,
  decodeSmcTemp,
  isMacSystemVolume,
  isMacUserVolume,
  MACOS_IOHID_JXA,
  MACOS_IOHID_PY,
  MACOS_SMC_GPU_KEYS,
  memFromVmStat,
  parseIoregGpu,
  parseMacIohid,
  parseMacLoad,
  parseMacmon,
  parseMacMounts,
  parseNetstatIb,
  parseOsxCpuTemp,
  parsePmsetBatt,
  parseSmctemp,
  parseSwapUsage,
  parseSysctl,
  parseVmStat,
  SMC_TYPE_FLT,
  SMC_TYPE_SP78,
  uptimeFromBoottime
} from '../src/worker/parsers/darwin.ts'
import { selectComponentTemp, tightestDisk } from '../src/shared/health.ts'
import { host, metrics } from './helpers.ts'
import { OsCpu } from '../src/worker/collectors/os-cpu.ts'
import { parseWinBattery, parseWinProcs, windowsLabel, winProcRows } from '../src/worker/parsers/win32.ts'
import { parseBusyboxTop, parseNvidiaSmi, parsePs } from '../src/worker/parsers/tools.ts'
import { parseWinNics } from '../src/worker/collectors/local-win32.ts'
import { withGpuTemp } from '../src/worker/collectors/nvidia.ts'
import { PowerShellHelper } from '../src/worker/collectors/ps-helper.ts'
import { liveChildren } from '../src/worker/exec.ts'
import { classifyFailure, parseOrcaDiagnostics, parseWslList, runtimeEnvironment, shortError } from '../src/worker/remote.ts'
import { diskUsageStr } from '../src/shared/format.ts'
import { IOHID_BACKOFF_MS, IOHID_FAILURE_THRESHOLD, IohidCollector, readMacDisks, resolveMacPython } from '../src/worker/collectors/local-darwin.ts'

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               12000.
Pages active:                            300000.
Pages inactive:                          290000.
Pages speculative:                         5000.
Pages wired down:                        150000.
Pages purgeable:                          10000.
"Translation faults":                 123456789.
File-backed pages:                       200000.
Anonymous pages:                         400000.
Pages occupied by compressor:             50000.`

test('macOS vm_stat: Activity Monitor style used memory and cache', () => {
  const vm = parseVmStat(VM_STAT)
  assert.equal(vm.pageSize, 16384)
  assert.equal(vm['Translation faults'], 123456789)
  const total = 32 * 1024 ** 3
  const m = memFromVmStat(vm, total, parseSwapUsage('vm.swapusage: total = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)'))
  // app (400000 − 10000) + wired 150000 + compressed 50000 pages
  assert.equal(m.usedBytes, (390000 + 150000 + 50000) * 16384)
  assert.equal(m.cacheBytes, (200000 + 10000) * 16384)
  assert.equal(m.swapTotalBytes, 2048 * 1024 ** 2)
  assert.equal(m.swapUsedBytes, 512 * 1024 ** 2)
})

test('macOS sysctl, load, boottime', () => {
  const s = parseSysctl('hw.memsize: 34359738368\nmachdep.cpu.brand_string: Apple M4 Pro\nvm.loadavg: { 2.10 1.96 1.88 }\nkern.boottime: { sec = 1700000000, usec = 0 } Tue Nov 14')
  assert.equal(s['hw.memsize'], '34359738368')
  assert.deepEqual(parseMacLoad(s['vm.loadavg']), [2.1, 1.96, 1.88])
  assert.equal(uptimeFromBoottime(s['kern.boottime'], 1_700_003_600_000), 3600)
  assert.equal(chipLabel('Apple M4 Pro'), 'M4 Pro')
  assert.equal(chipLabel('Apple M2'), 'M2')
  assert.equal(chipLabel('Intel(R) Core(TM) i9-9980HK CPU @ 2.40GHz'), 'Core i9-9980HK')
})

test('macOS IOHID parser & classifier: Apple Silicon die/GPU/NAND/battery sensors, tcal & range filtering', () => {
  const sampleJson = JSON.stringify([
    ['PMU tdie1', 45.2],
    ['PMU tdie2', 46.8],
    ['SOC MTR Temp Sensor0', 44.5],
    ['eACC MTR Temp Sensor0', 43.1],
    ['pACC MTR Temp Sensor8', 48.0],
    ['PMU tcal', 39.0],
    ['SOC tcal0', 22.0],
    ['GPU MTR Temp Sensor1', 51.4],
    ['PMU tgpu1', 52.1],
    ['NAND CH0 temp', 33.6],
    ['gas gauge battery', 29.4],
    ['Ambient Sensor', 26.0],
    ['Broken Cold', 0],
    ['Broken Neg', -5.5],
    ['Broken Hot', 145.0]
  ])
  const temps = parseMacIohid(sampleJson)
  assert.equal(temps.some((x) => /tcal/i.test(x.label)), false, 'tcal calibration sensors are filtered out')
  assert.equal(temps.some((x) => x.c <= 0 || x.c > 130), false, 'implausible values are filtered out')
  assert.equal(classifyMacSensor('PMU tdie1'), 'cpu')
  assert.equal(classifyMacSensor('SOC MTR Temp Sensor0'), 'cpu')
  assert.equal(classifyMacSensor('PMGR SOC Die Temp Sensor0'), 'cpu')
  assert.equal(classifyMacSensor('pmgr soc die temp sensor1'), 'cpu')
  assert.equal(classifyMacSensor('eACC MTR Temp Sensor0'), 'cpu')
  assert.equal(classifyMacSensor('pACC MTR Temp Sensor8'), 'cpu')
  assert.equal(classifyMacSensor('GPU MTR Temp Sensor1'), 'gpu')
  assert.equal(classifyMacSensor('PMU tgpu1'), 'gpu')
  assert.equal(classifyMacSensor('NAND CH0 temp'), 'disk')
  assert.equal(classifyMacSensor('gas gauge battery'), 'battery')
  assert.equal(classifyMacSensor('PMU tcal'), null)
  // 5 CPU sensors [43.1, 44.5, 45.2, 46.8, 48.0] -> deterministic p90 = index Math.floor(4*0.9) = 3 -> 46.8
  assert.equal(selectComponentTemp(temps, 'cpu'), 46.8)
  assert.equal(selectComponentTemp(temps, 'gpu'), 52.1)
  assert.equal(selectComponentTemp(temps, 'disk'), 33.6)
  assert.equal(selectComponentTemp(temps, 'battery'), 29.4)

  // Line-delimited fallback format
  const lineTemps = parseMacIohid('CPU Die\t50.4\nSSD Temp\t38.2\nPMU tcal\t40.0\n')
  assert.deepEqual(lineTemps.map((x) => [x.src, x.c]), [['cpu', 50.4], ['disk', 38.2]])
  assert.deepEqual(parseMacIohid('not-valid-json['), [])
})

test('macOS AppleSMC GPU temperature decoding (flt & sp78), outlier filtering, and M3 Max classification', () => {
  // IEEE-754 little-endian 'flt ' (Apple Silicon M1/M2/M3/M4)
  const flt42_5 = new Uint8Array(4)
  new DataView(flt42_5.buffer).setFloat32(0, 42.5, true)
  assert.equal(decodeSmcTemp('flt ', flt42_5), 42.5)
  assert.equal(decodeSmcTemp(SMC_TYPE_FLT, flt42_5), 42.5)

  const fltNaN = new Uint8Array(4)
  new DataView(fltNaN.buffer).setFloat32(0, Number.NaN, true)
  assert.equal(decodeSmcTemp('flt ', fltNaN), null)

  const fltInf = new Uint8Array(4)
  new DataView(fltInf.buffer).setFloat32(0, Number.POSITIVE_INFINITY, true)
  assert.equal(decodeSmcTemp('flt ', fltInf), null)

  const fltZero = new Uint8Array(4)
  new DataView(fltZero.buffer).setFloat32(0, 0, true)
  assert.equal(decodeSmcTemp('flt ', fltZero), null)

  const fltOver = new Uint8Array(4)
  new DataView(fltOver.buffer).setFloat32(0, 131.2, true)
  assert.equal(decodeSmcTemp('flt ', fltOver), null)

  // Big-endian signed 8.8 fixed-point 'sp78' (Intel / legacy SMC)
  // 61.5°C = 61 * 256 + 128 = 0x3d80
  assert.equal(decodeSmcTemp('sp78', [0x3d, 0x80]), 61.5)
  assert.equal(decodeSmcTemp(SMC_TYPE_SP78, [0x30, 0x40]), 48.25)
  // Negative sp78 (-12.5°C = 0xf380) and >130°C (135.0°C = 0x8700 -> actually negative signed int16; 131°C invalid)
  assert.equal(decodeSmcTemp('sp78', [0xf3, 0x80]), null)
  assert.equal(decodeSmcTemp('sp78', [0x00, 0x00]), null)
  assert.equal(decodeSmcTemp('ui32', [0x00, 0x00, 0x00, 0x2a]), null)
  assert.equal(decodeSmcTemp('flt ', [0x01, 0x02]), null)

  // Verify required Apple Silicon M1–M4 and Intel GPU keys are covered
  for (const k of ['Tg04', 'Tg05', 'Tg0D', 'Tg0L', 'Tg0T', 'Tg0f', 'Tg0j', 'Tg0u', 'Tg0v', 'Tg1Y', 'Tg1d', 'Tg1k', 'Tg0G', 'Tg0H', 'Tg1U', 'Tg1V', 'Tg1W', 'Tg1X', 'TG0D', 'TG0P']) {
    assert.ok((MACOS_SMC_GPU_KEYS as readonly string[]).includes(k), `covers AppleSMC GPU key ${k}`)
  }

  // M3 Max combined IOHID + AppleSMC payload: GPU SMC keys classify as src:'gpu'
  const m3MaxJson = JSON.stringify([
    ['PMU tdie1', 45.2],
    ['PMU tdie2', 46.0],
    ['PMU tcal', 39.0],
    ['GPU SMC Tg05', 41.8],
    ['GPU SMC Tg0L', 42.4],
    ['GPU SMC Tg1d', 43.1],
    ['GPU SMC Tg1k', 44.0],
    ['NAND CH0 temp', 34.0],
    ['gas gauge battery', 30.2]
  ])
  const parsed = parseMacIohid(m3MaxJson)
  assert.deepEqual(
    parsed.filter((x) => x.src === 'gpu').map((x) => [x.label, x.c]),
    [
      ['GPU SMC Tg05', 41.8],
      ['GPU SMC Tg0L', 42.4],
      ['GPU SMC Tg1d', 43.1],
      ['GPU SMC Tg1k', 44]
    ]
  )
  // 4 GPU sensors -> deterministic p90 index floor(3*0.9) = 2 -> 43.1
  assert.equal(selectComponentTemp(parsed, 'gpu'), 43.1)
  assert.equal(selectComponentTemp(parsed, 'cpu'), 46)
  assert.equal(classifyMacSensor('GPU SMC Tg05'), 'gpu')
  assert.equal(classifyMacSensor('GPU SMC TG0D'), 'gpu')
  assert.equal(classifyMacSensor('Tg05'), 'gpu')
  assert.equal(classifyMacSensor('TG0P'), 'gpu')
})

test('macOS IOHID + AppleSMC scripts: 80-byte SMCKeyData ABI, CF callbacks, cleanup & JXA ObjC.bindFunction', () => {
  // Python ctypes ABI & CoreFoundation safety checks
  assert.match(MACOS_IOHID_PY, /ctypes\.c_void_p\.in_dll\(cf,\s*["']kCFTypeDictionaryKeyCallBacks["']\)/)
  assert.match(MACOS_IOHID_PY, /ctypes\.c_void_p\.in_dll\(cf,\s*["']kCFTypeDictionaryValueCallBacks["']\)/)
  assert.match(MACOS_IOHID_PY, /CFDictionaryCreate\([^)]*ctypes\.byref\(kcb\),\s*ctypes\.byref\(vcb\)\)/)
  assert.doesNotMatch(MACOS_IOHID_PY, /CFDictionaryCreate\([^)]*None,\s*None\)/)
  assert.match(MACOS_IOHID_PY, /CFNumberCreate\.argtypes\s*=\s*\[vp,\s*ctypes\.c_long,\s*vp\]/)
  assert.match(MACOS_IOHID_PY, /CFRelease\.restype\s*=\s*None/)
  assert.match(MACOS_IOHID_PY, /CFGetTypeID\.argtypes\s*=\s*\[vp\]/)
  assert.match(MACOS_IOHID_PY, /CFStringGetTypeID\.argtypes\s*=\s*\[\]/)
  assert.match(MACOS_IOHID_PY, /CFGetTypeID\(nm\)\s*==\s*str_tid/)
  assert.match(MACOS_IOHID_PY, /IOServiceMatching\(b"AppleSMC"\)/)
  assert.match(MACOS_IOHID_PY, /IOConnectCallStructMethod\(conn\.value,\s*2,/)
  assert.match(MACOS_IOHID_PY, /ctypes\.c_uint32\.in_dll\(libc,\s*["']mach_task_self_["']\)\.value/)
  assert.match(MACOS_IOHID_PY, /libc\.task_self_trap\.argtypes\s*=\s*\[\]/)
  assert.match(MACOS_IOHID_PY, /libc\.task_self_trap\.restype\s*=\s*ctypes\.c_uint32/)
  assert.match(MACOS_IOHID_PY, /task_port\s*=\s*libc\.task_self_trap\(\)/)
  assert.match(MACOS_IOHID_PY, /opened\s*=\s*False/)
  assert.match(MACOS_IOHID_PY, /io\.IOServiceOpen\(service,\s*task_port,\s*0,\s*ctypes\.byref\(conn\)\)\s*==\s*0:\s*\n\s*opened\s*=\s*True/)
  assert.match(MACOS_IOHID_PY, /if opened and conn\.value:\s*io\.IOServiceClose\(conn\.value\)/)
  assert.match(MACOS_IOHID_PY, /if service:\s*io\.IOObjectRelease\(service\)/)
  assert.doesNotMatch(MACOS_IOHID_PY, /mach_task_self(?!_)/)

  // Verify Python AppleSMC symbol bindings are isolated inside the SMC try block after IOHID collection
  const pyIohidDoneIdx = MACOS_IOHID_PY.indexOf('for o in (md, v1, v2, k1, k2, kp):')
  const pySmcTryIdx = MACOS_IOHID_PY.indexOf('opened = False\ntry:')
  const pySmcExceptIdx = MACOS_IOHID_PY.indexOf('except Exception:', pySmcTryIdx)
  assert.ok(pyIohidDoneIdx > 0 && pySmcTryIdx > pyIohidDoneIdx && pySmcExceptIdx > pySmcTryIdx, 'Python SMC try block follows IOHID collection')
  for (const snippet of [
    'libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")',
    'io.IOServiceMatching.argtypes',
    'io.IOServiceGetMatchingService.argtypes',
    'io.IOServiceOpen.argtypes',
    'io.IOConnectCallStructMethod.argtypes',
    'io.IOServiceClose.argtypes',
    'io.IOObjectRelease.argtypes',
    'mach_task_self_',
    'task_self_trap'
  ]) {
    const idx = MACOS_IOHID_PY.indexOf(snippet)
    assert.ok(idx > pySmcTryIdx && idx < pySmcExceptIdx, `Python AppleSMC binding "${snippet}" is isolated inside SMC try block`)
  }

  // Verify valid Python syntax, exact 80-byte SMCKeyData layout, and decode_smc behavior when python3 is installed
  const pyCheck = spawnSync(
    'python3',
    [
      '-c',
      [
        'import ast, ctypes, math, struct, sys',
        'src = sys.stdin.read()',
        'ast.parse(src)',
        'lines = [l for l in src.splitlines() if l.startswith(("class SMC", "  _fields_", "def decode_smc", "  if dt ==", "  elif dt ==", "  else: return", "  return round"))]',
        'ns = {"ctypes": ctypes, "math": math, "struct": struct}',
        'exec("\\n".join(lines), ns)',
        'assert ctypes.sizeof(ns["SMCKeyData"]) == 80, ctypes.sizeof(ns["SMCKeyData"])',
        'assert ns["SMCKeyData"].keyInfo.offset == 28',
        'assert ns["SMCKeyData"].result.offset == 40',
        'assert ns["SMCKeyData"].data8.offset == 42',
        'assert ns["SMCKeyData"].bytes.offset == 48',
        'assert ns["decode_smc"](0x666C7420, 4, struct.pack("<f", 42.5)) == 42.5',
        'assert ns["decode_smc"](0x73703738, 2, bytes([0x3d, 0x80])) == 61.5',
        'assert ns["decode_smc"](0x666C7420, 4, struct.pack("<f", float("nan"))) is None',
        'assert ns["decode_smc"](0x666C7420, 4, struct.pack("<f", float("inf"))) is None',
        'assert ns["decode_smc"](0x666C7420, 4, struct.pack("<f", 0.0)) is None',
        'assert ns["decode_smc"](0x666C7420, 4, struct.pack("<f", 145.0)) is None',
        'assert ns["decode_smc"](0x73703738, 2, bytes([0xf3, 0x80])) is None'
      ].join('\n')
    ],
    {
      input: MACOS_IOHID_PY,
      encoding: 'utf8'
    }
  )
  if (!pyCheck.error) assert.equal(pyCheck.status, 0, pyCheck.stderr)

  // JXA ObjC.bindFunction checks for IOHID, CoreFoundation, and AppleSMC symbols
  const jxaIohidSyms = [
    'IOHIDEventSystemClientCreate',
    'IOHIDEventSystemClientSetMatching',
    'IOHIDEventSystemClientCopyServices',
    'IOHIDServiceClientCopyProperty',
    'IOHIDServiceClientCopyEvent',
    'IOHIDEventGetFloatValue',
    'CFRelease',
    'CFArrayGetCount',
    'CFArrayGetValueAtIndex',
    'CFGetTypeID',
    'CFStringGetTypeID'
  ]
  const jxaSmcSyms = [
    'IOServiceMatching',
    'IOServiceGetMatchingService',
    'IOServiceOpen',
    'IOConnectCallStructMethod',
    'IOServiceClose',
    'IOObjectRelease',
    'task_self_trap'
  ]
  for (const sym of [...jxaIohidSyms, ...jxaSmcSyms]) {
    assert.ok(
      new RegExp(`ObjC\\.bindFunction\\(["']${sym}["']`).test(MACOS_IOHID_JXA),
      `MACOS_IOHID_JXA binds ${sym}`
    )
  }
  assert.doesNotMatch(MACOS_IOHID_JXA, /mach_task_self(?!_)/)
  assert.match(MACOS_IOHID_JXA, /ObjC\.bindFunction\("task_self_trap",\s*\["unsigned int",\s*\[\]\]\)/)
  assert.match(MACOS_IOHID_JXA, /\$\.IOServiceOpen\(service,\s*\$\.task_self_trap\(\),\s*0,\s*connD\.mutableBytes\)\s*===\s*0\)\s*\{\s*\n\s*opened\s*=\s*true;/)
  assert.match(MACOS_IOHID_JXA, /if\s*\(opened && conn\)\s*\$\.IOServiceClose\(conn\);/)
  assert.match(MACOS_IOHID_JXA, /if\s*\(service\)\s*\$\.IOObjectRelease\(service\);/)

  // Verify JXA AppleSMC symbol bindings are isolated inside the SMC try block after IOHID collection
  const jxaIohidDoneIdx = MACOS_IOHID_JXA.indexOf('$.CFRelease(cl);')
  const jxaSmcTryIdx = MACOS_IOHID_JXA.indexOf('let service = 0, conn = 0, opened = false;\ntry {')
  const jxaSmcCatchIdx = MACOS_IOHID_JXA.indexOf('} catch (_) {', jxaSmcTryIdx)
  assert.ok(jxaIohidDoneIdx > 0 && jxaSmcTryIdx > jxaIohidDoneIdx && jxaSmcCatchIdx > jxaSmcTryIdx, 'JXA SMC try block follows IOHID collection')
  for (const sym of jxaSmcSyms) {
    const idx = MACOS_IOHID_JXA.indexOf(`ObjC.bindFunction("${sym}"`)
    assert.ok(idx > jxaSmcTryIdx && idx < jxaSmcCatchIdx, `JXA AppleSMC binding "${sym}" is isolated inside SMC try block`)
  }
  assert.doesNotThrow(() => new Script(MACOS_IOHID_JXA), 'MACOS_IOHID_JXA parses cleanly as JavaScript')
})

test('macOS IOHID CLT stub guard and consecutive-failure backoff', async () => {
  // Bare /usr/bin/python3 without CLT or Xcode must NOT be selected (prevents xcrun GUI popup)
  const stubOnly = await resolveMacPython({
    exists: (p) => p === '/usr/bin/python3',
    runCmd: async () => ({ code: 2, stdout: '', stderr: 'no developer tools', timedOut: false, ms: 1, missing: false })
  })
  assert.equal(stubOnly, null, 'skips bare /usr/bin/python3 stub when CLT/Xcode are absent')

  // Prefers Homebrew Python over /usr/bin/python3
  const brewPy = await resolveMacPython({
    exists: (p) => p === '/opt/homebrew/bin/python3' || p === '/usr/bin/python3',
    runCmd: async () => {
      throw new Error('should not call xcode-select when Homebrew python exists')
    }
  })
  assert.equal(brewPy, '/opt/homebrew/bin/python3')

  // Uses /usr/bin/python3 when CLT python is confirmed installed
  const cltPy = await resolveMacPython({
    exists: (p) => p === '/usr/bin/python3' || p === '/Library/Developer/CommandLineTools/usr/bin/python3',
    runCmd: async () => {
      throw new Error('should not call xcode-select when CLT python path exists')
    }
  })
  assert.equal(cltPy, '/usr/bin/python3')

  // Consecutive-failure backoff: failing Python falls back to JXA and backs off for >= 10 minutes
  assert.ok(IOHID_BACKOFF_MS >= 10 * 60_000)
  const calls: string[] = []
  let pyFail = true
  let jxaFail = false
  const collector = new IohidCollector({
    exists: (p) => p === '/opt/homebrew/bin/python3',
    runCmd: async (cmd) => {
      calls.push(cmd)
      if (cmd === '/opt/homebrew/bin/python3') {
        return pyFail
          ? { code: 1, stdout: '', stderr: 'iohid error', timedOut: false, ms: 5, missing: false }
          : { code: 0, stdout: '[["PMU tdie1", 49.5]]', stderr: '', timedOut: false, ms: 5, missing: false }
      }
      return jxaFail
        ? { code: 1, stdout: '', stderr: 'jxa error', timedOut: false, ms: 5, missing: false }
        : { code: 0, stdout: '[["PMU tdie1", 48.0]]', stderr: '', timedOut: false, ms: 5, missing: false }
    }
  })

  // First IOHID_FAILURE_THRESHOLD attempts try Python then succeed via JXA
  let t = 1_700_000_000_000
  for (let i = 0; i < IOHID_FAILURE_THRESHOLD; i++) {
    const res = await collector.read(t)
    assert.equal(res[0]?.c, 48)
    t += 15_000
  }
  const pyCountAfterThreshold = calls.filter((c) => c === '/opt/homebrew/bin/python3').length
  assert.equal(pyCountAfterThreshold, IOHID_FAILURE_THRESHOLD)

  // Subsequent call within 10 minutes skips Python completely and calls JXA directly
  const resBackedOff = await collector.read(t)
  assert.equal(resBackedOff[0]?.c, 48)
  assert.equal(calls.filter((c) => c === '/opt/homebrew/bin/python3').length, pyCountAfterThreshold)

  // If JXA also fails consecutively, both branches back off and spawn 0 subprocesses within 10 minutes
  jxaFail = true
  for (let i = 0; i < IOHID_FAILURE_THRESHOLD; i++) {
    assert.deepEqual(await collector.read(t), [])
    t += 15_000
  }
  const totalBeforeSkip = calls.length
  assert.deepEqual(await collector.read(t + 60_000), [])
  assert.equal(calls.length, totalBeforeSkip, 'backed-off collector spawns 0 subprocesses')

  // After >= 10 minutes backoff window expires, probes retry and recover cleanly
  pyFail = false
  const recovered = await collector.read(t + IOHID_BACKOFF_MS + 1000)
  assert.equal(recovered[0]?.c, 49.5, 'recovers cleanly after backoff expires')
})

test('OsCpu: sampleWithFastFirst returns real CPU reading on initial tick', async () => {
  const cpu = new OsCpu()
  const first = await cpu.sampleWithFastFirst(60)
  assert.ok(first != null && first.pct >= 0 && first.pct <= 100, 'fast first-frame CPU delta returns valid %')
  assert.ok(first.cores.length >= 1)
})

test('macOS pmset batt: AC, discharging with time left, low power mode, desktop', () => {
  const ac = parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234)\t100%; charged; 0:00 remaining present: true")
  assert.equal(ac.ac, true)
  assert.equal(ac.battery?.state, 'full')
  const dis = parsePmsetBatt("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234)\t47%; discharging; 3:12 remaining present: true", ' lowpowermode         1\n')
  assert.equal(dis.ac, false)
  assert.deepEqual(dis.battery, { pct: 47, state: 'discharging', minutesLeft: 192, watts: null, lowPower: true })
  const mini = parsePmsetBatt("Now drawing from 'AC Power'")
  assert.deepEqual(mini, { battery: null, ac: true })
})

test('macOS probes: smctemp, osx-cpu-temp, macmon; GPU utilisation; netstat', () => {
  assert.deepEqual(parseSmctemp('52.3\n', '47.9\n'), { cpu: 52.3, gpu: 47.9 })
  assert.deepEqual(parseSmctemp('', ''), { cpu: null, gpu: null })
  assert.deepEqual(parseOsxCpuTemp('61.2°C\n'), { cpu: 61.2, gpu: null })
  assert.deepEqual(parseOsxCpuTemp('0.0°C'), { cpu: null, gpu: null })
  assert.deepEqual(parseMacmon('{"temp":{"cpu_temp_avg":55.04,"gpu_temp_avg":49.2},"cpu_power":3.1}\n'), { cpu: 55, gpu: 49.2 })
  assert.deepEqual(parseMacmon('not json'), { cpu: null, gpu: null })
  assert.equal(parseIoregGpu('| "PerformanceStatistics" = {"Device Utilization %"=24,"Renderer Utilization %"=20}'), 24)
  const n = parseNetstatIb(`Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                        1000     0     200000     1000     0     200000     0
en0        1500  <Link#11>     a4:83:e7:00:00:01  5000     0    9000000     4000     0    1000000     0
en0        1500  192.168.1       192.168.1.20      5000     -    9000000     4000     -    1000000     -
utun0      1380  <Link#20>                          10     0       1000       10     0       2000     0`)
  assert.deepEqual(n.map((x) => [x.iface, x.rx, x.tx]), [['lo0', 200000, 200000], ['en0', 9000000, 1000000], ['utun0', 1000, 2000]])
  assert.equal(isMacSystemVolume('/System/Volumes/VM'), true)
  assert.equal(isMacSystemVolume('/Volumes/com.apple.TimeMachine.localsnapshots'), true)
  assert.equal(isMacSystemVolume('/Volumes/Backup'), false)
})

test('Windows: version label, battery, processes and NIC counters', () => {
  assert.equal(windowsLabel('10.0.22631'), 'Windows 11')
  assert.equal(windowsLabel('10.0.19045'), 'Windows 10')
  assert.deepEqual(parseWinBattery(''), { battery: null, ac: true })
  assert.deepEqual(parseWinBattery('{"EstimatedChargeRemaining":63,"BatteryStatus":1,"EstimatedRunTime":140}'), {
    battery: { pct: 63, state: 'discharging', minutesLeft: 140, watts: null, lowPower: false },
    ac: false
  })
  assert.deepEqual(parseWinBattery('{"EstimatedChargeRemaining":12,"BatteryStatus":4,"EstimatedRunTime":25}'), {
    battery: { pct: 12, state: 'discharging', minutesLeft: 25, watts: null, lowPower: true },
    ac: false
  })
  assert.deepEqual(parseWinBattery('{"EstimatedChargeRemaining":4,"BatteryStatus":5,"EstimatedRunTime":6}'), {
    battery: { pct: 4, state: 'discharging', minutesLeft: 6, watts: null, lowPower: true },
    ac: false
  })
  assert.equal(parseWinBattery('[{"EstimatedChargeRemaining":80,"BatteryStatus":2,"EstimatedRunTime":71582788}]').battery?.minutesLeft, null)
  const a = parseWinProcs('[{"Id":4,"ProcessName":"System","CPU":100,"WorkingSet64":1048576},{"Id":900,"ProcessName":"node","CPU":10,"WorkingSet64":209715200,"Path":"C:\\\\node.exe"}]')
  const b = parseWinProcs('[{"Id":4,"ProcessName":"System","CPU":100.5,"WorkingSet64":1048576},{"Id":900,"ProcessName":"node","CPU":14,"WorkingSet64":209715200,"Path":"C:\\\\node.exe"}]')
  const rows = winProcRows(a, b, 2, 4)
  assert.deepEqual(rows[0], { pid: 900, name: 'node', cpu: 50, rssMiB: 200, cmd: 'C:\\node.exe' })
  assert.deepEqual(parseWinProcs('oops'), [])
  assert.deepEqual(parseWinNics('{"Name":"Ethernet","ReceivedBytes":1000,"SentBytes":500}'), [{ iface: 'Ethernet', rx: 1000, tx: 500 }])
  assert.deepEqual(parseWinNics(''), [])
})

test('nvidia-smi: values, N/A fields, temperature joins the sensor list once', () => {
  const g = parseNvidiaSmi('NVIDIA GeForce RTX 4090, 96, 22630, 24564, 86, 418.50, 450.00\n')!
  assert.deepEqual(g, { kind: 'nvidia', name: 'RTX 4090', util: 96, vramUsedMiB: 22630, vramTotalMiB: 24564, tempC: 86, powerW: 418.5, powerMaxW: 450 })
  const na = parseNvidiaSmi('NVIDIA A100-SXM4-40GB, 0, 0, 40960, 31, [N/A], [N/A]')!
  assert.equal(na.powerW, null)
  assert.equal(parseNvidiaSmi(''), null)
  const temps = withGpuTemp([{ src: 'cpu', label: 'cpu', c: 50 }, { src: 'gpu', label: 'amdgpu edge', c: 40 }], g)
  assert.deepEqual(temps.filter((t) => t.src === 'gpu').map((t) => t.c), [86])
})

test('processes: ps (GNU/macOS) and BusyBox top', () => {
  const ps = parsePs(`    1  0.0  11520 /sbin/init splash
  812 37.5 412000 /usr/bin/node /srv/app/server.js --port 3000
    2  0.0      0 [kthreadd]`)
  assert.deepEqual(ps[0], { pid: 812, cpu: 37.5, rssMiB: 402, name: 'node', cmd: '/usr/bin/node /srv/app/server.js --port 3000' })
  assert.equal(ps.find((p) => p.pid === 2)?.name, '[kthreadd]')
  const top = parseBusyboxTop(`Mem: 1882232K used, 2000000K free
CPU:  12% usr   3% sys   0% nic  84% idle
Load average: 0.32 0.28 0.27 2/180 4532
  PID  PPID USER     STAT   VSZ %VSZ CPU %CPU COMMAND
 4012     1 root     S     123m   3%   1   9% /usr/bin/dockerd -H fd://
    1     0 root     S     1600   0%   0   0% /sbin/init`)
  assert.equal(top.length, 2)
  assert.equal(top[0].pid, 4012)
  assert.equal(top[0].cpu, 9)
  assert.equal(top[0].name, 'dockerd')
  assert.ok(Number.isNaN(top[0].rssMiB))
})

test('SSH failures: authentication is told apart from being offline', () => {
  const r = (stderr: string, o: Partial<{ code: number; timedOut: boolean; missing: boolean }> = {}) => ({ code: 255, stdout: '', stderr, ms: 10, timedOut: false, missing: false, ...o })
  assert.equal(classifyFailure(r('user@host: Permission denied (publickey).')), 'auth')
  assert.equal(classifyFailure(r('Host key verification failed.')), 'auth')
  assert.equal(classifyFailure(r('ssh: connect to host 10.0.0.9 port 22: Connection refused')), 'offline')
  assert.equal(classifyFailure(r('Permission denied', { timedOut: true })), 'offline')
  assert.equal(shortError(r('warning: x\nssh: Could not resolve hostname nope: Name or service not known\n')), 'ssh: Could not resolve hostname nope: Name or service not known')
  assert.equal(shortError(r('', { timedOut: true })), 'timeout')
  assert.equal(shortError(r('', { missing: true })), 'ssh not found')
})

test('WSL list output (UTF-16 with NULs) and Orca basic mode', () => {
  assert.deepEqual(parseWslList('U\u0000b\u0000u\u0000n\u0000t\u0000u\u0000\r\n\u0000docker-desktop\r\nAlpine\r\n'), ['Ubuntu', 'Alpine'])
  assert.equal(runtimeEnvironment('runtime:gpu-box'), 'gpu-box')
  assert.equal(runtimeEnvironment('runtime:-flag'), null, 'leading hyphen rejected')
  assert.equal(runtimeEnvironment('runtime:--help'), null, 'leading double hyphen rejected')
  assert.equal(runtimeEnvironment('ssh:gpu-box'), null)
  const json = JSON.stringify({ ok: true, result: { host: { totalMemory: 64 * 1024 ** 3, availableMemory: 16 * 1024 ** 3, usedMemory: 48 * 1024 ** 3, cpuCoreCount: 32, loadAverage1m: 7.5 } } })
  const b = parseOrcaDiagnostics(json, 1000)!
  assert.equal(b.metrics.cpu, null)
  assert.equal(b.metrics.mem?.totalBytes, 64 * 1024 ** 3)
  assert.equal(b.metrics.mem?.usedBytes, 48 * 1024 ** 3)
  assert.equal(b.metrics.load?.[0], 7.5)
  assert.equal(b.cores, 32)
  assert.equal(parseOrcaDiagnostics('{}', 1000), null)
  assert.equal(parseOrcaDiagnostics(JSON.stringify({ result: { host: { totalMemory: -1, usedMemory: 10 } } }), 1000), null)
  assert.equal(parseOrcaDiagnostics(JSON.stringify({ result: { host: { totalMemory: 'bad', usedMemory: 10 } } }), 1000), null)
  const sanitized = parseOrcaDiagnostics(JSON.stringify({ result: { host: { totalMemory: 1000, usedMemory: 500, cpuCoreCount: 0, loadAverage1m: 'NaN' } } }), 1000)!
  assert.equal(sanitized.cores, 1)
  assert.equal(sanitized.metrics.load, null)
})

test('macOS readMacDisks prefers /System/Volumes/Data over / and deduplicates boot aliases', async () => {
  const bsize = 4096
  const gibBlocks = (g: number) => Math.round((g * 1024 ** 3) / bsize)
  const fakeStats: Record<string, { blocks: number; bsize: number; bavail: number }> = {
    '/': { blocks: gibBlocks(971), bsize, bavail: gibBlocks(960) },
    '/System/Volumes/Data': { blocks: gibBlocks(971), bsize, bavail: gibBlocks(99) },
    '/Volumes/Macintosh HD': { blocks: gibBlocks(971), bsize, bavail: gibBlocks(99) },
    '/Volumes/ExternalSSD': { blocks: gibBlocks(2000), bsize, bavail: gibBlocks(800) }
  }
  const res = await readMacDisks(
    async (p) => {
      if (!fakeStats[p]) throw new Error('ENOENT')
      return fakeStats[p]
    },
    async () => ['Macintosh HD', 'ExternalSSD', 'com.apple.TimeMachine.localsnapshots'],
    async (p) => (p === '/Volumes/Macintosh HD' ? '/' : Promise.reject(new Error('EINVAL'))),
    async () => ''
  )
  assert.equal(res.list.length, 2)
  assert.equal(res.list[0].mount, '/')
  assert.equal(Math.round(res.list[0].availBytes / 1024 ** 3), 99, 'uses /System/Volumes/Data real free space')
  assert.equal(Math.round(res.list[0].usedBytes / 1024 ** 3), 872, 'uses /System/Volumes/Data real used space')
  assert.equal(res.list[1].mount, '/Volumes/ExternalSSD')

  // Falls back to / when /System/Volumes/Data is unavailable
  const fallback = await readMacDisks(
    async (p) => {
      if (p === '/') return { blocks: gibBlocks(500), bsize, bavail: gibBlocks(200) }
      throw new Error('ENOENT')
    },
    async () => [],
    async () => Promise.reject(new Error('EINVAL')),
    async () => ''
  )
  assert.equal(fallback.list.length, 1)
  assert.equal(fallback.list[0].mount, '/')
  assert.equal(Math.round(fallback.list[0].availBytes / 1024 ** 3), 200)

  // Two external SSDs with identical capacity (1 TB) and different available space both appear,
  // while same-container APFS sibling mounts sharing (sizeBytes, clampedAvail) dedupe cleanly.
  const sameCapStats: Record<string, { blocks: number; bsize: number; bavail: number }> = {
    '/System/Volumes/Data': { blocks: gibBlocks(1000), bsize, bavail: gibBlocks(320) },
    '/Volumes/DataSibling': { blocks: gibBlocks(1000), bsize, bavail: gibBlocks(320) },
    '/Volumes/ExtSSD-A': { blocks: gibBlocks(1000), bsize, bavail: gibBlocks(640) },
    '/Volumes/ExtSSD-B': { blocks: gibBlocks(1000), bsize, bavail: gibBlocks(180) }
  }
  const sameCap = await readMacDisks(
    async (p) => {
      if (!sameCapStats[p]) throw new Error('ENOENT')
      return sameCapStats[p]
    },
    async () => ['DataSibling', 'ExtSSD-A', 'ExtSSD-B'],
    async () => Promise.reject(new Error('EINVAL')),
    async () => ''
  )
  assert.deepEqual(
    sameCap.list.map((d) => d.mount),
    ['/', '/Volumes/ExtSSD-A', '/Volumes/ExtSSD-B'],
    'same-capacity external SSDs with distinct free space both appear while same-container sibling dedupes'
  )
  assert.equal(sameCap.filtered, 1)

  // diskUsageStr matches memory row clarity
  const GIB = 1024 ** 3
  assert.equal(diskUsageStr(842 * GIB, 971 * GIB), '842 / 971G')
  assert.equal(diskUsageStr(1.2 * 1024 * GIB, 1.8 * 1024 * GIB), '1.2 / 1.8T')
  assert.equal(diskUsageStr(400 * GIB, 1.8 * 1024 * GIB), '400G / 1.8T')
})

const MAC_MOUNT_TABLE = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s6 on /System/Volumes/VM (apfs, local, noexec, journaled, noatime, nobrowse)
/dev/disk3s2 on /System/Volumes/Preboot (apfs, local, journaled, nobrowse)
/dev/disk3s4 on /System/Volumes/Update (apfs, local, journaled, nobrowse)
/dev/disk3s3 on /System/Volumes/Recovery (apfs, local, journaled, nobrowse)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)
map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)
/dev/disk5s1 on /Volumes/ExternalSSD (apfs, local, nodev, nosuid, journaled, noowners)
/dev/disk4s1 on /Volumes/T3 Code (Beta) 0.1.16 Installer (hfs, local, nodev, nosuid, read-only, noowners, quarantine, mounted by dev)
/dev/disk6 on /Volumes/UBUNTU 24_04 (cd9660, local, nodev, nosuid, noowners)
/dev/disk7 on /Volumes/UDF Disc (udf, local, nodev, nosuid, noowners)
/dev/disk8 on /Volumes/Audio CD (cddafs, local, nodev, nosuid, noowners)
//dev@nas/share on /Volumes/share (smbfs, nodev, nosuid, mounted by dev)
http://dav.example/ on /Volumes/dav (webdav, nodev, nosuid, mounted by dev)
afp_0abc on /Volumes/Legacy (afpfs, nodev, nosuid, mounted by dev)`

test('macOS mount table: volume names with spaces, parentheses and " on " parse, malformed lines are skipped', () => {
  const mounts = parseMacMounts(MAC_MOUNT_TABLE)
  assert.equal(mounts.size, 16)
  assert.deepEqual(mounts.get('/Volumes/T3 Code (Beta) 0.1.16 Installer'), {
    dev: '/dev/disk4s1',
    mount: '/Volumes/T3 Code (Beta) 0.1.16 Installer',
    fs: 'hfs',
    readOnly: true
  })
  assert.equal(mounts.get('/System/Volumes/Data')?.readOnly, false)

  const odd = parseMacMounts(
    [
      '/dev/disk9s1 on /Volumes/Work on Disk (A) (exfat, local)',
      '/dev/disk9s2 on /Volumes/read-only (apfs, local)',
      '/dev/disk9s3 on /Volumes/Short (hfs, ro)',
      '',
      'garbage',
      ' on  (',
      '/dev/disk9s4 on /Volumes/Truncated (apfs, read-on',
      '/dev/disk9s5 on /Volumes/NoAttributes',
      '/dev/disk9s6 on relative (apfs, local)',
      '/dev/disk9s7 on /Volumes/Empty ()'
    ].join('\n')
  )
  assert.deepEqual(
    [...odd.values()].map((m) => [m.mount, m.fs, m.readOnly]),
    [
      ['/Volumes/Work on Disk (A)', 'exfat', false],
      ['/Volumes/read-only', 'apfs', false],
      ['/Volumes/Short', 'hfs', true]
    ]
  )
  assert.equal(parseMacMounts('').size, 0)
})

test('macOS user volumes: images, optical, network and helper volumes are rejected, writable disks and the boot volume are kept', () => {
  const mounts = parseMacMounts(MAC_MOUNT_TABLE)
  assert.deepEqual(
    [...mounts.keys()].filter((m) => m.startsWith('/Volumes/') && isMacUserVolume(m, mounts)),
    ['/Volumes/ExternalSSD']
  )
  for (const m of ['VM', 'Preboot', 'Update', 'Update/mnt1', 'Recovery']) assert.equal(isMacUserVolume(`/System/Volumes/${m}`, mounts), false, m)
  assert.equal(isMacUserVolume('/', mounts), true, 'the sealed read-only root stays eligible')
  assert.equal(isMacUserVolume('/System/Volumes/Data', mounts), true)
  assert.equal(isMacUserVolume('/Volumes/MySSD', new Map()), true, 'a missing mount table never hides a disk')

  const composed = parseMacMounts('/dev/disk4s1 on /Volumes/Cafe\u0301  (hfs, read-only)')
  assert.equal(isMacUserVolume('/Volumes/Caf\u00e9', composed), false, 'Unicode composition and trailing blanks do not defeat the lookup')
})

test('macOS readMacDisks ignores a full read-only DMG and keeps the Data volume and a writable external SSD', async () => {
  const gib = (size: number, usedPct: number) => ({ blocks: size * 1000, bsize: 1024 ** 3 / 1000, bavail: Math.round(size * 10 * (100 - usedPct)) })
  const dmg = '/Volumes/T3 Code (Beta) 0.1.16 Installer'
  const stats: Record<string, { blocks: number; bsize: number; bavail: number }> = {
    '/': gib(926, 2),
    '/System/Volumes/Data': gib(926, 26),
    '/Volumes/ExternalSSD': gib(2000, 40),
    [dmg]: gib(1, 100)
  }
  const probed: string[] = []
  const statfsFn = async (p: string) => {
    probed.push(p)
    if (!stats[p]) throw new Error('ENOENT')
    return stats[p]
  }
  const readdirFn = async () => ['ExternalSSD', dmg.slice('/Volumes/'.length), 'share', 'UBUNTU 24_04']
  const readlinkFn = () => Promise.reject(new Error('EINVAL'))
  const pctOf = (d: { usedBytes: number; sizeBytes: number }) => Math.round((d.usedBytes / d.sizeBytes) * 100)

  const res = await readMacDisks(statfsFn, readdirFn, readlinkFn, async () => MAC_MOUNT_TABLE)
  assert.deepEqual(res.list.map((d) => [d.mount, pctOf(d)]), [['/', 26], ['/Volumes/ExternalSSD', 40]])
  assert.equal(res.filtered, 3)
  assert.ok(!probed.includes(dmg) && !probed.includes('/Volumes/share'), 'ignored volumes are never probed')
  assert.equal(tightestDisk(host('local', { metrics: metrics({ disks: res.list }) }))?.mount, '/Volumes/ExternalSSD')

  delete stats['/System/Volumes/Data']
  delete stats['/Volumes/ExternalSSD']
  const rootOnly = await readMacDisks(statfsFn, readdirFn, readlinkFn, async () => MAC_MOUNT_TABLE)
  assert.deepEqual(rootOnly.list.map((d) => [d.mount, pctOf(d)]), [['/', 2]], 'read-only root survives without a Data volume')

  stats['/Volumes/ExternalSSD'] = gib(2000, 40)
  const noTable = await readMacDisks(statfsFn, async () => ['ExternalSSD'], readlinkFn, () => Promise.reject(new Error('spawn failed')))
  assert.deepEqual(noTable.list.map((d) => d.mount), ['/', '/Volumes/ExternalSSD'])
})

test('PowerShellHelper: enforces 4 MiB buffer cap, ignores stale child close and cleans up cleanly', async () => {
  // Script simulates PowerShell marker protocol on stdin/stdout using Node.
  const script = `
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      for (const line of buf.split('\\n')) {
        const m = /Write-Output '(@@devmon-\\d+@@)'/.exec(line);
        if (!m) continue;
        if (line.includes('FLOOD')) {
          process.stdout.write('x'.repeat(5 * 1024 * 1024));
        } else {
          process.stdout.write('OK\\n' + m[1] + '\\n');
        }
      }
      buf = '';
    });
  `
  const helper = new PowerShellHelper(process.execPath, ['-e', script])
  const ok1 = await helper.query('PING', 3000)
  assert.equal(ok1, 'OK')
  const flooded = await helper.query('FLOOD', 3000)
  assert.equal(flooded, null, 'oversized output aborts and resets instead of growing unbounded')
  const ok2 = await helper.query('PING', 3000)
  assert.equal(ok2, 'OK', 'helper restarts cleanly after reset')
  helper.stop()
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(liveChildren(), 0)
})
