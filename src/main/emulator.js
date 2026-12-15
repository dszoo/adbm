'use strict'

// 模拟器（AVD）管理：只做「读本地 AVD 配置 + 调 SDK 里的 emulator.exe + 通过 adb 停掉」。
// 不依赖 Android Studio，也不扫描系统镜像，够测试同学点一下就把模拟器拉起来。

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const adb = require('./adb')
const toolchain = require('./toolchain')
const store = require('./store')

function cfg() {
  return store.get().settings || {}
}

function isDir(p) {
  try {
    return !!p && fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isFile(p) {
  try {
    return !!p && fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** 一个 SDK 根目录至少要有 emulator.exe 或 platform-tools\adb.exe 才算数 */
function looksLikeSdk(dir) {
  if (!isDir(dir)) return false
  return isFile(path.join(dir, 'emulator', 'emulator.exe')) || isFile(path.join(dir, 'platform-tools', 'adb.exe'))
}

function sdkCandidates() {
  const out = []
  const saved = cfg().sdkPath
  if (saved) out.push(saved)
  // SDK 发现与「当前用哪个 adb」解耦：随包 adb 在应用目录里，不能拿来回推 SDK
  for (const r of toolchain.sdkRoots()) out.push(r)
  return out
}

/** 当前生效的 SDK 根目录（设置里的优先，其次环境变量与常见位置） */
function sdkPath() {
  // 用户在设置里点过的目录说了算：哪怕里面还是空的（刚建好等着装组件），
  // 也不能悄悄换成机器上另一个 SDK——那会让「装组件」装到别的 SDK 里去
  const saved = cfg().sdkPath
  if (saved && isDir(saved)) return path.resolve(saved)
  for (const c of sdkCandidates()) {
    if (looksLikeSdk(c)) return path.resolve(c)
  }
  return ''
}

function emulatorExe() {
  const sdk = sdkPath()
  if (!sdk) return ''
  const p = path.join(sdk, 'emulator', 'emulator.exe')
  return isFile(p) ? p : ''
}

/** AVD 配置目录：ANDROID_AVD_HOME → ANDROID_USER_HOME/avd → ~/.android/avd */
function avdHome() {
  if (process.env.ANDROID_AVD_HOME) return process.env.ANDROID_AVD_HOME
  if (process.env.ANDROID_USER_HOME) return path.join(process.env.ANDROID_USER_HOME, 'avd')
  if (process.env.ANDROID_SDK_HOME) return path.join(process.env.ANDROID_SDK_HOME, '.android', 'avd')
  return path.join(os.homedir(), '.android', 'avd')
}

function info() {
  const sdk = sdkPath()
  return {
    sdkPath: sdk,
    sdkOk: !!sdk,
    emulatorPath: emulatorExe(),
    emulatorExists: !!emulatorExe(),
    avdHome: avdHome(),
    avdHomeExists: isDir(avdHome())
  }
}

function setSdkPath(p) {
  const dir = p ? path.resolve(p) : ''
  if (dir && !looksLikeSdk(dir)) {
    // 空目录是合法的：用户可以先建个空 SDK 目录，再用「SDK 组件」把 platform-tools 装进去
    let empty = false
    try {
      empty = isDir(dir) && fs.readdirSync(dir).length === 0
    } catch {
      empty = false
    }
    if (!empty) {
      throw new Error('这个目录既是空的、也看不到 emulator 或 platform-tools，不像 Android SDK 根目录')
    }
  }
  store.setSetting('sdkPath', dir)
  return info()
}

function parseIni(text) {
  const out = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = line.trim()
    if (!s || s.startsWith('#') || s.startsWith(';')) continue
    const i = s.indexOf('=')
    if (i <= 0) continue
    out[s.slice(0, i).trim()] = s.slice(i + 1).trim()
  }
  return out
}

/** image.sysdir.1=system-images\android-37\google_apis\x86_64\ → android-37 / google_apis */
function parseImage(img) {
  const parts = String(img || '')
    .replace(/\//g, '\\')
    .split('\\')
    .filter(Boolean)
  const api = (parts.find((p) => /^android-\d+[a-z]?$/i.test(p)) || '').replace(/^android-/i, '')
  const idx = parts.indexOf(parts.find((p) => /^android-/i.test(p)) || '')
  const variant = idx >= 0 ? parts[idx + 1] || '' : ''
  return { api, variant }
}

/** 名字只允许常规字符，避免被拼进路径后跑飞 */
function safeName(name) {
  const n = String(name || '').trim()
  if (!/^[\w.\- ]+$/.test(n)) throw new Error('AVD 名称不合法：' + n)
  return n
}

/**
 * 上次启动时间：模拟器每次起都会重写 hardware-qemu.ini，
 * 老版本/特殊启动方式留 emulator-user.ini、镜像文件、快照文件，取这些里最新的 mtime。
 * 从来没启动过（一个都没有）返回空串。
 */
function lastBootAt(dir) {
  const cands = [
    'hardware-qemu.ini',
    'emulator-user.ini',
    'userdata-qemu.img',
    path.join('snapshots', 'default_boot', 'snapshot.pb'),
    path.join('snapshots', 'default_boot', 'ram.img')
  ]
  let best = 0
  cands.forEach((rel) => {
    try {
      const st = fs.statSync(path.join(dir, rel))
      if (st.isFile() && st.mtimeMs > best) best = st.mtimeMs
    } catch {
      // 没有就算了
    }
  })
  return best ? new Date(best).toISOString() : ''
}

function readAvd(name) {
  const home = avdHome()
  const iniPath = path.join(home, name + '.ini')
  if (!isFile(iniPath)) throw new Error('找不到 AVD 配置：' + iniPath)
  const ini = parseIni(fs.readFileSync(iniPath, 'utf8'))
  const dir = ini.path || path.join(home, name + '.avd')
  let conf = {}
  const confPath = path.join(dir, 'config.ini')
  if (isFile(confPath)) {
    try {
      conf = parseIni(fs.readFileSync(confPath, 'utf8'))
    } catch {
      conf = {}
    }
  }
  const img = parseImage(conf['image.sysdir.1'])
  const target = ini.target || ''
  const api = img.api || (target.match(/(\d+)/) || [])[1] || ''
  return {
    name,
    display: conf['avd.ini.displayname'] || name,
    dir,
    iniPath,
    confPath: isFile(confPath) ? confPath : '',
    target,
    api,
    variant: img.variant,
    abi: conf['abi.type'] || conf['hw.cpu.arch'] || '',
    width: Number(conf['hw.lcd.width']) || 0,
    height: Number(conf['hw.lcd.height']) || 0,
    density: Number(conf['hw.lcd.density']) || 0,
    ram: Number(conf['hw.ramSize']) || 0,
    cpuCores: Number(conf['hw.cpu.ncore']) || 0,
    deviceName: conf['hw.device.name'] || '',
    manufacturer: conf['hw.device.manufacturer'] || '',
    playStore: String(conf['PlayStore.enabled'] || '') === 'true',
    disk: conf['disk.dataPartition.size'] || '',
    gpu: conf['hw.gpu.mode'] || '',
    lastBoot: lastBootAt(dir),
    snapshot: {
      fastBoot: String(conf['fastboot.forceFastBoot'] || '') === 'yes',
      coldBoot: String(conf['fastboot.forceColdBoot'] || '') === 'yes'
    }
  }
}

/** serial → AVD 名，靠 `adb -s <serial> emu avd name` */
async function runningMap() {
  const map = {}
  let devices = []
  try {
    const r = await adb.listDevices()
    devices = (r && r.devices) || []
  } catch {
    devices = []
  }
  for (const d of devices) {
    const serial = d.serial || ''
    if (!/^emulator-\d+$/.test(serial)) continue
    if (d.state !== 'device') continue
    const r = await adb.run(['-s', serial, 'emu', 'avd', 'name'], { noLog: true, timeout: 6000 })
    const name = (r.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !/^OK$/i.test(s) && !/^error/i.test(s))[0]
    if (name) map[name] = serial
  }
  return map
}

async function list() {
  const home = avdHome()
  const out = []
  let files = []
  try {
    files = fs.readdirSync(home).filter((f) => f.toLowerCase().endsWith('.ini'))
  } catch {
    files = []
  }
  for (const f of files) {
    const name = f.replace(/\.ini$/i, '')
    try {
      out.push(readAvd(name))
    } catch {
      /* 单个 AVD 配置坏了不影响其它 */
    }
  }
  const running = await runningMap()
  for (const a of out) {
    a.serial = running[a.name] || ''
    a.running = !!a.serial
  }
  out.sort((a, b) => (a.running !== b.running ? (a.running ? -1 : 1) : a.display.localeCompare(b.display, 'zh-CN')))
  return { ...info(), avds: out }
}

async function detail(name) {
  const a = readAvd(safeName(name))
  let conf = {}
  try {
    conf = parseIni(fs.readFileSync(a.confPath, 'utf8'))
  } catch {
    conf = {}
  }
  // 运行状态要在这一刻现查 adb：AVD 的 config.ini 里没有「现在跑没跑」这件事，
  // 不查就只能显示「未运行」，和列表上的「运行中」自相矛盾。
  const map = await runningMap()
  const serial = map[a.name] || ''
  return { ...a, conf, serial, running: !!serial }
}

/**
 * 隐藏窗口拉起一个控制台程序。
 * 为什么不能直接 spawn：emulator.exe 会再拉起 qemu-system-*.exe，Node 的 windowsHide 只作用于
 * 直接子进程，qemu 会自己申请一个新控制台，Win11 默认终端是 Windows Terminal，于是弹出一个黑框。
 * 这里用 WScript.Shell.Run(cmd, 0, False)：控制台以 SW_HIDE 创建，qemu 继承这个隐藏控制台，全程无窗口。
 * cscript 不可用时退回 PowerShell 的 -WindowStyle Hidden，再不行才直接 spawn。
 */
function hiddenLaunch(exe, args, env, cwd) {
  const quote = (s) => (/[\s"]/.test(s) ? '"' + String(s).replace(/"/g, '\\"') + '"' : String(s))
  const cmdLine = [quote(exe), ...args.map(quote)].join(' ')
  const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  const cscript = path.join(sys32, 'cscript.exe')
  if (isFile(cscript)) {
    // UTF-16LE + BOM，SDK 路径里有中文也不会乱码
    const vbs = path.join(os.tmpdir(), 'adbtool-emu-launch.vbs')
    const body =
      'Set sh = CreateObject("WScript.Shell")\r\n' +
      `sh.CurrentDirectory = "${cwd.replace(/"/g, '""')}"\r\n` +
      `sh.Run "${cmdLine.replace(/"/g, '""')}", 0, False\r\n`
    fs.writeFileSync(vbs, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]))
    const c = spawn(cscript, ['//nologo', '//B', vbs], { windowsHide: true, stdio: 'ignore', env })
    c.unref()
    return { pid: c.pid, launcher: 'wscript' }
  }
  const ps = path.join(sys32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (isFile(ps)) {
    const list = args.map((a) => "'" + String(a).replace(/'/g, "''") + "'").join(',')
    const cmd = `Start-Process -FilePath '${exe.replace(/'/g, "''")}' -ArgumentList ${list} -WorkingDirectory '${cwd.replace(
      /'/g,
      "''"
    )}' -WindowStyle Hidden`
    const c = spawn(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, stdio: 'ignore', env })
    c.unref()
    return { pid: c.pid, launcher: 'powershell' }
  }
  const c = spawn(exe, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true, env })
  c.unref()
  return { pid: c.pid, launcher: 'spawn' }
}

/**
 * 启动模拟器。opts = { headless, cold, wipe }，兼容旧的字符串写法
 *   headless: 不弹模拟器窗口（-no-window），画面用「投屏」页看
 *   cold: 不加载快照（-no-snapshot-load）
 *   wipe: 清数据启动（-wipe-data）
 * 一律隐藏窗口拉起（连命令行黑框也不弹）；用独立进程，关掉本工具不影响模拟器运行。
 */
function start(name, opts) {
  const avd = safeName(name)
  const exe = emulatorExe()
  if (!exe) throw new Error('没找到 emulator.exe，先选择 Android SDK 根目录')
  const o = typeof opts === 'string' ? { headless: opts === 'headless', cold: opts === 'cold', wipe: opts === 'wipe' } : opts || {}
  const args = ['-avd', avd]
  if (o.cold) args.push('-no-snapshot-load')
  if (o.wipe) args.push('-wipe-data')
  if (o.headless) args.push('-no-window')
  const env = { ...process.env, ANDROID_SDK_ROOT: sdkPath() }
  const cwd = path.dirname(exe)
  // 带模拟器窗口启动时，只隐藏命令行；模拟器自己的界面窗口照常显示
  const r = hiddenLaunch(exe, args, env, cwd)
  return { name: avd, pid: r.pid, launcher: r.launcher, args, headless: !!o.headless, cold: !!o.cold, wipe: !!o.wipe }
}

async function stop(name) {
  const avd = safeName(name)
  const map = await runningMap()
  const serial = map[avd]
  if (!serial) throw new Error(`${avd} 当前没在运行`)
  const r = await adb.run(['-s', serial, 'emu', 'kill'], { timeout: 15000 })
  if (!r.ok) throw new Error(((r.stderr || '') + (r.stdout || '')).trim() || '停止失败')
  return { name: avd, serial }
}

// ---------------------------------------------------------------- 硬件调整
// config.ini 里能安全改的项：都只影响下一次启动，改完不碰磁盘镜像。
// 每项给一个校验函数，写坏了 emulator 会直接起不来，所以一律先验再写。
const SIZES = {
  mem: { min: 256, max: 16384, def: 2048 },
  heap: { min: 16, max: 2048, def: 256 },
  cores: { min: 1, max: 16, def: 4 },
  width: { min: 200, max: 4320, def: 1080 },
  height: { min: 200, max: 4320, def: 2400 },
  density: { min: 120, max: 640, def: 420 }
}

const GPU_MODES = ['auto', 'host', 'software', 'swiftshader_indirect', 'angle_indirect', 'off']

function numIn(v, spec, key) {
  const n = Number(v)
  if (!Number.isFinite(n) || n < spec.min || n > spec.max) {
    throw new Error(`${key} 需要在 ${spec.min}–${spec.max} 之间`)
  }
  return String(Math.round(n))
}

/** 校验并归一化用户提交的 patch，返回 { 'hw.ramSize': '2048', ... } */
function normalizePatch(patch) {
  const p = patch || {}
  const out = {}
  const has = (k) => p[k] !== undefined && p[k] !== null && String(p[k]).trim() !== ''

  if (has('hw.ramSize')) out['hw.ramSize'] = numIn(p['hw.ramSize'], SIZES.mem, '内存（MB）')
  if (has('vm.heapSize')) out['vm.heapSize'] = numIn(p['vm.heapSize'], SIZES.heap, '应用堆上限（MB）')
  if (has('hw.cpu.ncore')) out['hw.cpu.ncore'] = numIn(p['hw.cpu.ncore'], SIZES.cores, 'CPU 核数')
  if (has('hw.lcd.width')) out['hw.lcd.width'] = numIn(p['hw.lcd.width'], SIZES.width, '屏幕宽')
  if (has('hw.lcd.height')) out['hw.lcd.height'] = numIn(p['hw.lcd.height'], SIZES.height, '屏幕高')
  if (has('hw.lcd.density')) out['hw.lcd.density'] = numIn(p['hw.lcd.density'], SIZES.density, 'DPI')

  if (has('disk.dataPartition.size')) {
    // emulator 认「4096M」「6G」这种写法，统一收成大写
    const raw = String(p['disk.dataPartition.size']).trim().toUpperCase()
    const m = /^(\d+(?:\.\d+)?)\s*([MG])$/.exec(raw)
    if (!m) throw new Error('数据分区要写成 4096M 或 6G 这种形式')
    const mb = m[2] === 'G' ? Number(m[1]) * 1024 : Number(m[1])
    if (!(mb >= 512 && mb <= 65536)) throw new Error('数据分区要在 512M–64G 之间')
    out['disk.dataPartition.size'] = Math.round(mb) + 'M'
  }

  if (has('hw.gpu.mode')) {
    const v = String(p['hw.gpu.mode']).trim().toLowerCase()
    if (!GPU_MODES.includes(v)) throw new Error('GPU 模式只能是 ' + GPU_MODES.join(' / '))
    out['hw.gpu.mode'] = v
  }

  if (has('hw.keyboard')) out['hw.keyboard'] = p['hw.keyboard'] === false || p['hw.keyboard'] === 'no' ? 'no' : 'yes'

  if (!Object.keys(out).length) throw new Error('没有要修改的项')
  return out
}

/** 按行替换 config.ini 里的键值，没写过的键补在末尾；注释和其它键原样保留 */
function patchIni(text, patch) {
  const src = String(text || '').replace(/\r\n/g, '\n')
  const lines = src.split('\n')
  const done = {}
  const out = lines.map((line) => {
    const s = line.trim()
    if (!s || s.startsWith('#') || s.startsWith(';')) return line
    const i = s.indexOf('=')
    if (i <= 0) return line
    const k = s.slice(0, i).trim()
    if (patch[k] === undefined) return line
    done[k] = true
    return k + '=' + patch[k]
  })
  for (const k of Object.keys(patch)) {
    if (!done[k]) out.push(k + '=' + patch[k])
  }
  let body = out.join('\n')
  if (!body.endsWith('\n')) body += '\n'
  return body
}

/**
 * 改 AVD 的硬件配置（内存 / 数据分区 / 核数 / 屏幕 / DPI / GPU / 键盘）。
 * 只写 config.ini，不动磁盘；必须在未运行时改，改完要重新启动才生效。
 */
async function saveConfig(name, patch) {
  const avd = safeName(name)
  const a = readAvd(avd)
  if (!a.confPath) throw new Error('这个 AVD 没有 config.ini，没法改硬件配置')
  const map = await runningMap()
  if (map[avd]) throw new Error(`${avd} 正在运行，先停止再改硬件配置`)
  const clean = normalizePatch(patch)
  const old = fs.readFileSync(a.confPath, 'utf8')
  // 先留一份原文件，改错了能捞回来
  try {
    fs.writeFileSync(a.confPath + '.adbm.bak', old, 'utf8')
  } catch {
    /* 备份失败不影响主流程 */
  }
  fs.writeFileSync(a.confPath, patchIni(old, clean), 'utf8')
  return { name: avd, changed: clean, confPath: a.confPath, backup: a.confPath + '.adbm.bak' }
}

/** 删除：先确认没在跑，再删 .ini 与 .avd 目录（不可恢复） */async function remove(name) {
  const avd = safeName(name)
  const a = readAvd(avd)
  const map = await runningMap()
  if (map[avd]) throw new Error(`${avd} 正在运行，先停止再删除`)
  const home = path.resolve(avdHome())
  const dir = path.resolve(a.dir)
  // 只删 avdHome 下的目录，避免配置里写错路径时误删
  if (!dir.startsWith(home + path.sep)) throw new Error('AVD 目录不在 .android\\avd 下，为安全起见不删除')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(a.iniPath, { force: true })
  return { name: avd, dir }
}

// ---------------------------------------------------------------- 新建 AVD
// Android Studio 的「Add Device」列表来自它 sdklib 里的设备定义 xml；我们没有 IntelliJ 平台，
// 所以构建期把那份定义导成 resources/device-profiles.json（见 scripts/devices-export.js），随包走。

let profileCache = null

function profilesFile() {
  const cands = []
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'device-profiles.json'))
  cands.push(path.join(__dirname, '..', '..', 'resources', 'device-profiles.json'))
  for (const p of cands) if (isFile(p)) return p
  return ''
}

/** 可选的设备定义（手机 / 平板 / 电视；XR、车机、手表、桌面不做） */
function devices() {
  if (profileCache) return profileCache
  const f = profilesFile()
  if (!f) return []
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'))
    profileCache = (j.rows || []).filter((d) => ['phone', 'tablet', 'tv'].includes(d.form))
  } catch {
    profileCache = []
  }
  return profileCache
}

/** 本机已装的系统镜像（只认 x86 / x86_64，Windows 上跑 arm 镜像慢到没法用） */
function systemImages() {
  const sdk = sdkPath()
  if (!sdk) return []
  const root = path.join(sdk, 'system-images')
  const out = []
  let apis = []
  try {
    apis = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return []
  }
  for (const api of apis) {
    let tags = []
    try {
      tags = fs.readdirSync(path.join(root, api), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    } catch {
      continue
    }
    for (const tag of tags) {
      let abis = []
      try {
        abis = fs.readdirSync(path.join(root, api, tag), { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
      } catch {
        continue
      }
      for (const abi of abis) {
        if (!/^x86(_64)?$/.test(abi)) continue
        const dir = path.join(root, api, tag, abi)
        // 空目录（删了一半的镜像）不算
        if (!isFile(path.join(dir, 'system.img')) && !isFile(path.join(dir, 'package.xml'))) continue
        out.push({
          pkg: `system-images;${api};${tag};${abi}`,
          api,
          tag,
          abi,
          dir,
          display: `${api.replace(/^android-/, 'Android ')} · ${tag} · ${abi}`,
          play: /playstore/i.test(tag)
        })
      }
    }
  }
  // 新的 API 在前，同 API 里 Play 镜像优先
  out.sort((a, b) => {
    const na = parseFloat(String(a.api).replace(/^android-/, '')) || 0
    const nb = parseFloat(String(b.api).replace(/^android-/, '')) || 0
    if (na !== nb) return nb - na
    if (a.play !== b.play) return a.play ? -1 : 1
    return a.tag.localeCompare(b.tag)
  })
  return out
}

function avdExists(name) {
  const home = avdHome()
  return isFile(path.join(home, name + '.ini')) || isDir(path.join(home, name + '.avd'))
}

/** 额外键值：一行一个 key=value，# 和 ; 开头当注释 */
function parseExtra(text) {
  const pairs = []
  const bad = []
  String(text || '')
    .split(/\r?\n/)
    .forEach((raw) => {
      const line = raw.trim()
      if (!line || line.startsWith('#') || line.startsWith(';')) return
      const i = line.indexOf('=')
      if (i <= 0) return bad.push(line)
      const k = line.slice(0, i).trim()
      const v = line.slice(i + 1).trim()
      if (!/^[A-Za-z0-9_.\-]+$/.test(k)) return bad.push(line)
      pairs.push([k, v])
    })
  return { pairs, bad }
}

// 这些键写岔了会直接把 AVD 弄坏，自定义参数不许覆盖它们
const AVD_PROTECTED = [
  'avdid',
  'avd.ini.displayname',
  'abi.type',
  'hw.cpu.arch',
  'hw.lcd.width',
  'hw.lcd.height',
  'hw.lcd.density',
  'image.sysdir.1',
  'target',
  'tag.id',
  'tag.display',
  'tag.ids',
  'tag.displaynames'
]

/**
 * 新建一个 AVD（自己写 .ini + config.ini，不依赖 avdmanager / java）
 * opts: { name, display, deviceId, imagePath, ram(MB), storageGb(G), cores, heap, gpu,
 *         keyboard, deviceFrame, orientation, cameraBack, cameraFront, netSpeed, netDelay,
 *         sdcardMb, audioInput, gps, battery, sensors, extra }
 */
function createAvd(opts = {}) {
  const sdk = sdkPath()
  if (!sdk) throw new Error('先选择 Android SDK 根目录')
  const raw = String(opts.name || '').trim()
  if (!raw) throw new Error('给模拟器起个名字')
  // AVD 名会当目录名用，只放 ASCII 安全字符；想用中文写「显示名」
  if (!/^[A-Za-z][A-Za-z0-9_.\-]{0,63}$/.test(raw)) {
    throw new Error('名称要以字母开头，只能用字母、数字、下划线、点和短横线（最多 64 个字符）')
  }
  if (avdExists(raw)) throw new Error('已经有同名模拟器了：' + raw)

  const dev = devices().find((d) => d.id === opts.deviceId)
  if (!dev) throw new Error('没有这个设备定义：' + opts.deviceId)

  const img = systemImages().find((i) => i.pkg === opts.imagePath)
  if (!img) throw new Error('这个系统镜像在本机不存在：' + opts.imagePath)

  const home = avdHome()
  const dir = path.join(home, raw + '.avd')
  const iniPath = path.join(home, raw + '.ini')
  fs.mkdirSync(dir, { recursive: true })

  const numOr = (v, min, max, def) => {
    const n = Number(v)
    if (!Number.isFinite(n) || n <= 0) return def
    return Math.min(max, Math.max(min, Math.round(n)))
  }
  const bool = (v, def) => {
    if (v === undefined || v === null || String(v).trim() === '') return def
    const s = String(v).trim().toLowerCase()
    return s === 'yes' || s === 'true' || s === '1' || s === 'on' ? 'yes' : 'no'
  }
  const oneOf = (v, list, def) => {
    const s = String(v || '').trim().toLowerCase()
    return list.includes(s) ? s : def
  }

  const ram = numOr(opts.ram, 1024, 8192, 4096)
  const cores = numOr(opts.cores, 1, 16, 4)
  const heap = numOr(opts.heap, 16, 2048, 256)
  // 老调用只给 storage(MB)，新界面给 storageGb
  const hasGb = opts.storageGb !== undefined && String(opts.storageGb).trim() !== ''
  const storageGb = hasGb
    ? numOr(opts.storageGb, 1, 2048, 8)
    : Math.max(1, Math.round(numOr(opts.storage, 512, 2097152, 8192) / 1024))
  const sdcardMb = Number(opts.sdcardMb) > 0 ? numOr(opts.sdcardMb, 64, 131072, 512) : 0
  const gpu = oneOf(opts.gpu, ['auto', 'host', 'swiftshader_indirect', 'angle_indirect', 'off'], 'auto')
  const landscape = dev.form === 'tv' || dev.w > dev.h
  const orient = oneOf(opts.orientation, ['auto', 'portrait', 'landscape'], 'auto')
  const camera = ['emulated', 'none', 'webcam0']
  const apiDir = img.api // android-37.0
  const abi = img.abi
  const tag = img.tag

  const lines = [
    'AvdId=' + raw,
    'avd.ini.displayname=' + (opts.display || dev.name),
    'avd.ini.encoding=UTF-8',
    'abi.type=' + abi,
    'hw.cpu.arch=' + abi,
    'hw.cpu.ncore=' + cores,
    'hw.ramSize=' + ram,
    'vm.heapSize=' + heap,
    // 界面按 GB 填，这里直接写 8G；模拟器认 G 也认 M
    'disk.dataPartition.size=' + storageGb + 'G',
    'hw.lcd.width=' + dev.w,
    'hw.lcd.height=' + dev.h,
    'hw.lcd.density=' + dev.dpi,
    'hw.initialOrientation=' + (orient === 'auto' ? (landscape ? 'landscape' : 'portrait') : orient),
    'skin.dynamic=yes',
    'showDeviceFrame=' + bool(opts.deviceFrame, 'no'),
    'hw.gpu.enabled=yes',
    'hw.gpu.mode=' + gpu,
    'hw.keyboard=' + bool(opts.keyboard, 'yes'),
    'hw.mainKeys=no',
    'hw.dPad=no',
    'hw.trackBall=no',
    'hw.battery=' + bool(opts.battery, 'yes'),
    'hw.gps=' + bool(opts.gps, 'yes'),
    'hw.audioInput=' + bool(opts.audioInput, 'yes'),
    'hw.camera.back=' + oneOf(opts.cameraBack, camera, 'emulated'),
    'hw.camera.front=' + oneOf(opts.cameraFront, camera, 'emulated'),
    'hw.sensors.orientation=' + bool(opts.sensors, 'yes'),
    'hw.sensors.magnetometer=' + bool(opts.sensors, 'yes'),
    'hw.sensors.proximity=' + bool(opts.sensors, 'yes'),
    'hw.sensors.accelerometer=' + bool(opts.sensors, 'yes'),
    'hw.sensors.gyroscope=' + bool(opts.sensors, 'yes'),
    'hw.sdCard=' + (sdcardMb ? 'yes' : 'no'),
    'sdcard.size=' + (sdcardMb ? sdcardMb + 'M' : '0M'),
    'hw.device.name=' + dev.id,
    'hw.device.manufacturer=' + (dev.oem || 'Google'),
    // 注意：这一项是「相对 SDK 根目录」的完整路径，system-images 前缀不能少，否则模拟器找不到镜像
    'image.sysdir.1=' + ['system-images', apiDir, tag, abi, ''].join('\\'),
    'tag.id=' + tag,
    'tag.display=' + tag,
    'tag.ids=' + tag,
    'tag.displaynames=' + tag,
    'PlayStore.enabled=' + (img.play ? 'true' : 'false'),
    'target=' + apiDir,
    'runtime.network.latency=' + oneOf(opts.netDelay, ['none', 'gprs', 'edge', 'umts'], 'none'),
    'runtime.network.speed=' + oneOf(
      opts.netSpeed,
      ['full', 'gsm', 'hscsd', 'gprs', 'edge', 'umts', 'hsdpa', 'lte'],
      'full'
    )
  ]

  // 额外参数：覆盖同名键（受保护的键除外）
  const extra = parseExtra(opts.extra)
  let applied = 0
  const ignored = extra.bad.slice()
  if (extra.pairs.length) {
    const map = new Map()
    lines.forEach((l) => {
      const i = l.indexOf('=')
      map.set(l.slice(0, i), l.slice(i + 1))
    })
    extra.pairs.forEach(([k, v]) => {
      if (AVD_PROTECTED.includes(k.toLowerCase())) {
        ignored.push(k + '（受保护，已忽略）')
        return
      }
      map.set(k, v)
      applied++
    })
    if (applied) {
      lines.length = 0
      map.forEach((v, k) => lines.push(k + '=' + v))
    }
  }

  fs.writeFileSync(path.join(dir, 'config.ini'), lines.join('\n') + '\n', 'utf8')
  fs.writeFileSync(
    iniPath,
    ['avd.ini.encoding=UTF-8', 'path=' + dir, 'path.rel=avd\\' + raw + '.avd', 'target=' + apiDir, ''].join('\n'),
    'utf8'
  )
  return {
    ...readAvd(raw),
    device: dev.id,
    image: img.pkg,
    extraKeys: applied,
    ignoredExtra: ignored
  }
}

module.exports = {
  info,
  setSdkPath,
  list,
  detail,
  start,
  stop,
  remove,
  saveConfig,
  devices,
  systemImages,
  createAvd,
  avdHome,
  sdkPath,
  emulatorExe
}
