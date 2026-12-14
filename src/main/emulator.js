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
  for (const c of sdkCandidates()) {
    if (looksLikeSdk(c)) return path.resolve(c)
  }
  return cfg().sdkPath || ''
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
    throw new Error('这个目录不像 Android SDK 根目录（里面要能看到 emulator 或 platform-tools）')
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

/** 找 sdkmanager：cmdline-tools/latest 优先，其次老 tools 目录 */
function sdkManagerExe() {
  const sdk = sdkPath()
  if (!sdk) return null
  const cands = [
    path.join(sdk, 'cmdline-tools', 'latest', 'bin', 'sdkmanager.bat'),
    path.join(sdk, 'cmdline-tools', 'bin', 'sdkmanager.bat'),
    path.join(sdk, 'tools', 'bin', 'sdkmanager.bat')
  ]
  for (const p of cands) if (isFile(p)) return { p, sdk }
  return null
}

/**
 * 打开 sdkmanager。
 * 现在 cmdline-tools 的 sdkmanager 只有命令行、没有 --gui（实测新版传 --gui 只回一句 Unknown argument），
 * 所以开一个独立控制台窗口：先列一遍已装/可装组件，用户可以直接在里面敲 install / --licenses。
 * 注意：Electron 主进程没有控制台，直接 spawn 控制台程序不会有窗口，必须借 cmd 的 start 开新控制台。
 */
function openSdkManager() {
  const found = sdkManagerExe()
  if (!found) {
    throw new Error('这个 SDK 里没找到 sdkmanager（需要 cmdline-tools/latest/bin），可以用「选择目录」换个 SDK')
  }
  const env = { ...process.env, ANDROID_SDK_ROOT: found.sdk, ANDROID_HOME: found.sdk }
  const bat = path.join(os.tmpdir(), 'adbm-sdkmanager.bat')
  const body =
    '@echo off\r\n' +
    'chcp 65001 >nul\r\n' +
    'title Android SDK Manager\r\n' +
    `set "ANDROID_SDK_ROOT=${found.sdk}"\r\n` +
    `set "ANDROID_HOME=${found.sdk}"\r\n` +
    `echo SDK: ${found.sdk}\r\n` +
    'echo.\r\n' +
    `"${found.p}" --list\r\n` +
    'echo.\r\n' +
    'echo 装组件： sdkmanager --install "platforms;android-35"\r\n' +
    'echo 已装清单： sdkmanager --list_installed\r\n' +
    // 末尾给一个 shell，窗口不会一跑完就关，可以接着敲命令
    'cmd /k\r\n'
  fs.writeFileSync(bat, body, 'utf8')
  const cmdExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
  const c = spawn(cmdExe, ['/c', 'start', '', bat], { cwd: found.sdk, env, detached: true, stdio: 'ignore' })
  c.unref()
  return { mode: 'console', cmd: found.p }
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
  avdHome,
  sdkPath,
  emulatorExe,
  sdkManagerExe,
  openSdkManager
}
