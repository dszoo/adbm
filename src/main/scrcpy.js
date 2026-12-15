'use strict'

// scrcpy 管理：定位 / 版本识别 / 联网下载 / 参数拼装 / 启动
// 查找顺序：设置里手动指定 → 随包 resources/scrcpy → 已下载（userData/scrcpy/v*） → PATH
// 随包那份是发版时定好的，下载版只在随包缺失时兜底。
// 下载来源只有官方仓库 Genymobile/scrcpy，下载后按 SHA256SUMS.txt 校验再解压。

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { app } = require('electron')
const { spawn, spawnSync } = require('child_process')
const { psExe } = require('./ps')
const adb = require('./adb')
const store = require('./store')

const REPO = 'Genymobile/scrcpy'
const LATEST_API = `https://api.github.com/repos/${REPO}/releases/latest`

// 内置加速前缀（直连不行时按顺序降级）；空串代表直连 GitHub
const BUILTIN_MIRRORS = ['', 'https://ghfast.top/', 'https://gh-proxy.com/']

// 参数项（都会存进 settings）
const OPT_DEFAULTS = {
  maxSize: 1024,
  maxFps: 60,
  bitRate: 8000000,
  noAudio: true,
  fullscreen: false,
  alwaysOnTop: false,
  record: false,
  turnScreenOff: false,
  useOwnAdb: true,
  mirror: ''
}

let progress = null // 下载中的回调（由 ipc 注入）
let job = null // { abort, phase }

function settings() {
  return store.get().settings || {}
}

function rootDir() {
  return path.join(app.getPath('userData'), 'scrcpy')
}

function tmpDir() {
  return path.join(app.getPath('temp'), 'adbtool-scrcpy')
}

function exists(p) {
  try {
    return !!p && fs.existsSync(p)
  } catch {
    return false
  }
}

function onProgress(fn) {
  progress = fn
}

function emit(patch) {
  if (typeof progress === 'function') {
    try {
      progress(patch)
    } catch {
      /* ignore */
    }
  }
}

function cmpVer(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0)
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d
  }
  return 0
}

/** userData/scrcpy 下已安装的版本目录，按版本号从新到旧 */
function installedDirs() {
  const root = rootDir()
  let names = []
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return []
  }
  return names
    .map((n) => ({ dir: path.join(root, n), ver: n.replace(/^v/i, '') }))
    .filter((it) => exists(path.join(it.dir, 'scrcpy.exe')))
    .sort((a, b) => cmpVer(b.ver, a.ver))
}

/** 在 PATH 里找 scrcpy.exe（之前的实现只写注释没真找） */
function fromPath() {
  const dirs = String(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':')
  for (const d of dirs) {
    const p = d && path.join(d, 'scrcpy.exe')
    if (exists(p)) return p
  }
  return ''
}

/** 随包 resources/scrcpy（打包后）或开发目录 ../../resources/scrcpy */
function fromBundle() {
  const cands = []
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'scrcpy', 'scrcpy.exe'))
  cands.push(path.join(__dirname, '..', '..', 'resources', 'scrcpy', 'scrcpy.exe'))
  for (const p of cands) if (exists(p)) return p
  return ''
}

const verCache = new Map()

/** 跑一次 --version 取版本号（结果按路径+修改时间缓存） */
function versionOf(exe) {
  if (!exists(exe)) return ''
  let stamp = ''
  try {
    const st = fs.statSync(exe)
    stamp = st.size + ':' + st.mtimeMs
  } catch {
    /* ignore */
  }
  const hit = verCache.get(exe)
  if (hit && hit.stamp === stamp) return hit.ver
  let ver = ''
  try {
    const r = spawnSync(exe, ['--version'], { timeout: 6000, windowsHide: true, encoding: 'utf8' })
    const out = String(r.stdout || '') + String(r.stderr || '')
    const m = out.match(/scrcpy\s+(?:v)?([0-9][\w.\-]*)/i)
    if (m) ver = m[1]
  } catch {
    /* 老版本 / 被拦截都可能失败，版本留空 */
  }
  verCache.set(exe, { stamp, ver })
  return ver
}

/** 当前生效的 scrcpy：path 为空表示没装
 *  顺序固定为 手动 → 随包 → 已下载 → PATH：
 *  随包那份是发版时定好的（已经剔除自带 adb，统一用 resources/platform-tools 的 adb），
 *  下载的版本只在随包缺失时兜底，绝不会覆盖或顶掉随包版本。
 */
function resolve() {
  const cfg = settings()
  const manual = cfg.scrcpyPath || ''
  let exe = ''
  let source = ''
  if (exists(manual)) {
    exe = manual
    source = 'manual'
  }
  if (!exe) {
    const b = fromBundle()
    if (b) {
      exe = b
      source = 'bundled'
    }
  }
  if (!exe) {
    const inst = installedDirs()[0]
    if (inst) {
      exe = path.join(inst.dir, 'scrcpy.exe')
      source = 'downloaded'
    }
  }
  if (!exe) {
    const p = fromPath()
    if (p) {
      exe = p
      source = 'path'
    }
  }
  const dir = exe ? path.dirname(exe) : ''
  const server = dir ? path.join(dir, 'scrcpy-server') : ''
  return {
    path: exe,
    exists: !!exe,
    source,
    version: exe ? versionOf(exe) : '',
    // 只找到 exe、同目录没有 scrcpy-server 的话跑不起来，UI 要提示「不完整」
    serverOk: exe ? exists(server) : false,
    dir,
    // scrcpy 目录里有没有自带 adb：有才需要「用本工具的 adb 连接」这个开关
    dirAdb: dir ? exists(path.join(dir, 'adb.exe')) : false,
    installed: installedDirs().map((it) => it.ver)
  }
}

function opts() {
  const cfg = settings()
  const out = {}
  for (const k of Object.keys(OPT_DEFAULTS)) {
    out[k] = cfg['scrcpy_' + k] === undefined ? OPT_DEFAULTS[k] : cfg['scrcpy_' + k]
  }
  return out
}

function saveOpts(patch = {}) {
  const cur = opts()
  for (const k of Object.keys(OPT_DEFAULTS)) {
    if (patch[k] !== undefined) {
      const v = patch[k]
      if (typeof OPT_DEFAULTS[k] === 'boolean') cur[k] = !!v
      else if (typeof OPT_DEFAULTS[k] === 'number') cur[k] = Number(v) || 0
      else cur[k] = String(v)
      store.setSetting('scrcpy_' + k, cur[k])
    }
  }
  return cur
}

function recordDir() {
  const dir = path.join(app.getPath('videos'), 'ADB手机管家-scrcpy')
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    /* ignore */
  }
  return dir
}

function buildArgs(serial, cfg) {
  const args = ['-s', serial]
  args.push(`--max-size=${Math.max(480, Math.min(4096, Number(cfg.maxSize) || 1024))}`)
  const fps = Number(cfg.maxFps) || 0
  if (fps > 0) args.push(`--max-fps=${Math.min(240, fps)}`)
  const br = Number(cfg.bitRate) || 0
  if (br > 0) args.push(`--video-bit-rate=${br}`)
  if (cfg.noAudio !== false) args.push('--no-audio')
  if (cfg.fullscreen) args.push('--fullscreen')
  if (cfg.alwaysOnTop) args.push('--always-on-top')
  if (cfg.turnScreenOff) args.push('--turn-screen-off')
  if (cfg.record) {
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    args.push(`--record=${path.join(recordDir(), `scrcpy-${ts}.mp4`)}`)
  }
  // 标题固定，便于嵌入时按窗口标题兜底定位（正常走 pid）
  args.push('--window-title=ADB手机管家 · scrcpy')
  // 每秒往 stdout 打一行 FPS: xx.x，界面拿它显示实时帧率
  args.push('--print-fps')
  return args
}

let current = { pid: 0, serial: '', path: '', args: [] }

// scrcpy 自己不打界面数据，靠读它的输出：`--print-fps` 每秒一行 FPS，纹理尺寸给出分辨率
let stats = { pid: 0, fps: 0, w: 0, h: 0 }
let statsCb = null

function setStatsHandler(fn) {
  statsCb = fn
}

function emitStats(patch) {
  stats = { ...stats, ...patch }
  if (typeof statsCb === 'function') {
    try {
      statsCb({ ...stats })
    } catch {
      /* ignore */
    }
  }
}

/** 最近一次拉起的 scrcpy（嵌入/结束用）：进程已经退出就返回 null */
function running() {
  if (!current.pid) return null
  try {
    process.kill(current.pid, 0) // 只探活，不真发信号
  } catch {
    current = { pid: 0, serial: '', path: '', args: [] }
    return null
  }
  return { ...current }
}

/** 结束最近一次拉起的 scrcpy，顺带把嵌入的窗口摘出去 */
function stop() {
  if (!current.pid) return false
  try {
    const win = require('./scrcpyWin')
    if (win) win.detach()
  } catch {
    /* ignore */
  }
  try {
    process.kill(current.pid)
  } catch {
    /* 已经退出了 */
  }
  current = { pid: 0, serial: '', path: '', args: [] }
  emitStats({ pid: 0, fps: 0, w: 0, h: 0 })
  return true
}

/** 拉起 scrcpy：后台运行，不弹命令行窗口（windowsHide），窗口随后被嵌进「投屏」页 */
function launch(serial, patch = {}) {
  const r = resolve()
  if (!r.exists) throw new Error('没有可用的 scrcpy，先在 scrcpy 设置里下载或指定')
  if (!r.serverOk) throw new Error('scrcpy 不完整：同目录缺 scrcpy-server，重新下载一份')
  if (current.pid) stop()
  const cfg = Object.keys(patch).length ? saveOpts(patch) : opts()
  const args = buildArgs(serial, cfg)
  // 只把系统必需的变量传给 scrcpy：Electron 自己的 ELECTRON_* / CHROME_* 传过去会让它行为异常
  const env = {}
  for (const k of [
    'PATH',
    'Path',
    'SystemRoot',
    'SYSTEMROOT',
    'SYSTEMDRIVE',
    'windir',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
    'PROGRAMDATA',
    'PROCESSOR_ARCHITECTURE',
    'NUMBER_OF_PROCESSORS',
    'OS'
  ]) {
    if (process.env[k] !== undefined) env[k] = process.env[k]
  }
  // 统一用本工具的 adb（随包 platform-tools），除非用户在面板里显式取消
  if (cfg.useOwnAdb !== false) {
    const own = adb.getAdbPath ? adb.getAdbPath() : ''
    if (own && exists(own)) env.ADB = own
  }
  // scrcpy 的 stdout/stderr 收进临时日志（每次启动重写），出问题时好查
  let out = 'ignore'
  try {
    const logPath = path.join(app.getPath('temp'), 'adbtool-scrcpy.log')
    out = fs.openSync(logPath, 'w')
  } catch {
    out = 'ignore'
  }
  const child = spawn(r.path, args, {
    cwd: r.dir,
    // 不 detached：脱开后 scrcpy 拿不到控制台，嵌入时容易出幺蛾子；
    // 退出由 before-quit 里的 stop() 负责，不会留孤儿进程。
    detached: false,
    windowsHide: true, // 关键：scrcpy.exe 是控制台程序，不隐藏就会先闪一个命令行窗口
    stdio: ['ignore', 'pipe', 'pipe'],
    env
  })
  child.unref()

  // 输出：一份写进日志，一份就地解析（帧率 / 分辨率）
  let tail = ''
  const onData = (chunk) => {
    try {
      if (typeof out === 'number') fs.writeSync(out, chunk)
    } catch {
      /* ignore */
    }
    tail += chunk.toString('utf8')
    const lines = tail.split(/\r?\n/)
    tail = lines.pop() || ''
    if (tail.length > 4096) tail = tail.slice(-4096)
    let fps = -1
    let w = 0
    let h = 0
    for (const line of lines) {
      // scrcpy 每秒打一行「INFO: 60 fps」/「INFO: 12 fps (+1 frames skipped)」
      const mf = /([\d.]+)\s+fps/i.exec(line)
      if (mf) fps = Number(mf[1]) || 0
      const mt = /Texture[^:]*:\s*(\d+)x(\d+)/.exec(line)
      if (mt) {
        w = Number(mt[1]) || 0
        h = Number(mt[2]) || 0
      }
    }
    if (fps >= 0 || (w && h)) {
      emitStats({ pid: child.pid, fps: fps >= 0 ? fps : stats.fps, w: w || stats.w, h: h || stats.h })
    }
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)

  const cleanup = () => {
    if (typeof out === 'number') {
      try {
        fs.closeSync(out)
      } catch {
        /* ignore */
      }
    }
    if (stats.pid === child.pid) emitStats({ pid: 0, fps: 0, w: 0, h: 0 })
  }
  child.on('exit', cleanup)
  child.on('error', cleanup)

  current = { pid: child.pid, serial, path: r.path, args }
  emitStats({ pid: child.pid, fps: 0, w: 0, h: 0 })
  return { pid: child.pid, args, path: r.path, version: r.version, dirAdb: r.dirAdb }
}

// ---------------------------------------------------------------- 下载

function proxy(raw, mirror) {
  const m = String(mirror || '').trim()
  if (!m) return raw
  return m.replace(/\/+$/, '') + '/' + raw
}

function mirrorChain() {
  const want = String(opts().mirror || '').trim()
  const list = []
  if (want) list.push(want)
  for (const m of BUILTIN_MIRRORS) if (!list.includes(m)) list.push(m)
  return list
}

async function fetchWithMirror(rawUrl, init = {}, timeoutMs = 20000) {
  let lastErr = null
  for (const m of mirrorChain()) {
    const url = proxy(rawUrl, m)
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const r = await fetch(url, { ...init, signal: ac.signal, redirect: 'follow' })
      clearTimeout(timer)
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return { res: r, mirror: m, url }
    } catch (e) {
      clearTimeout(timer)
      lastErr = e
    }
  }
  throw new Error('连不上 GitHub（已试过直连和内置加速）：' + (lastErr && lastErr.message ? lastErr.message : '未知错误'))
}

async function latestRelease() {
  emit({ phase: 'meta' })
  const { res, mirror } = await fetchWithMirror(LATEST_API, {
    headers: { 'User-Agent': 'ADB-Manager', Accept: 'application/vnd.github+json' }
  })
  const j = await res.json()
  const ver = String(j.tag_name || '').replace(/^v/i, '')
  if (!ver) throw new Error('没解析到版本号')
  const arch = process.arch === 'arm64' ? 'winarm64' : process.arch === 'ia32' ? 'win32' : 'win64'
  const asset = (j.assets || []).find((a) => a.name.startsWith(`scrcpy-${arch}-v`) && a.name.endsWith('.zip'))
  if (!asset) throw new Error(`这个版本没有 ${arch} 的 Windows 包`)
  const sums = (j.assets || []).find((a) => a.name === 'SHA256SUMS.txt')
  return {
    version: ver,
    mirror,
    asset: { name: asset.name, url: asset.browser_download_url, size: asset.size },
    sumsUrl: sums ? sums.browser_download_url : ''
  }
}

async function sha256Of(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    const s = fs.createReadStream(file)
    s.on('data', (c) => h.update(c))
    s.on('error', reject)
    s.on('end', () => resolve(h.digest('hex')))
  })
}

async function expectedSum(sumsUrl, assetName) {
  if (!sumsUrl) return ''
  try {
    const { res } = await fetchWithMirror(sumsUrl)
    const text = await res.text()
    const line = text.split(/\r?\n/).find((l) => l.trim().endsWith(assetName))
    if (!line) return ''
    const m = line.trim().match(/^([a-f0-9]{64})\s/)
    return m ? m[1].toLowerCase() : ''
  } catch {
    return ''
  }
}

async function downloadFile(url, dest, expectSize, jobRef) {
  const { res } = await fetchWithMirror(url, {}, 30000)
  const total = Number(res.headers.get('content-length')) || expectSize || 0
  let got = 0
  let lastAt = 0
  const out = fs.createWriteStream(dest)
  const reader = res.body.getReader()
  try {
    for (;;) {
      if (jobRef.abort) throw new Error('已取消')
      const { done, value } = await reader.read()
      if (done) break
      got += value.length
      if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', r))
      const now = Date.now()
      if (now - lastAt > 200) {
        lastAt = now
        emit({ phase: 'download', got, total, pct: total ? Math.round((got / total) * 100) : 0 })
      }
    }
  } finally {
    await new Promise((r) => out.end(r))
  }
  return got
}

function untar(zip, dest) {
  // Win10 1803+ 自带 bsdtar，直接能解 zip；失败再退回 PowerShell
  const r = spawnSync('tar', ['-xf', zip, '-C', dest], { windowsHide: true, encoding: 'utf8', timeout: 180000 })
  if (r.status === 0) return true
  const ps = spawnSync(
    psExe(),
    ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`],
    { windowsHide: true, encoding: 'utf8', timeout: 180000 }
  )
  if (ps.status === 0) return true
  throw new Error('解压失败：' + ((ps.error ? ps.error.message + ' ' : '') + (r.stderr || '') + (ps.stderr || '')).trim())
}

function rmrf(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

async function download() {
  if (job) throw new Error('已经在下载了')
  job = { abort: false, phase: 'meta' }
  const tmp = tmpDir()
  try {
    rmrf(tmp)
    fs.mkdirSync(tmp, { recursive: true })
    const rel = await latestRelease()
    job.phase = 'download'
    emit({ phase: 'download', got: 0, total: rel.asset.size, pct: 0, version: rel.version })
    const zip = path.join(tmp, rel.asset.name)
    await downloadFile(rel.asset.url, zip, rel.asset.size, job)
    if (job.abort) throw new Error('已取消')

    job.phase = 'verify'
    emit({ phase: 'verify', version: rel.version })
    const want = await expectedSum(rel.sumsUrl, rel.asset.name)
    let sumOk = 'skip'
    if (want) {
      const got = await sha256Of(zip)
      if (got !== want) throw new Error('校验失败：下载的文件和官方 SHA256 不一致')
      sumOk = 'ok'
    }

    job.phase = 'extract'
    emit({ phase: 'extract', version: rel.version })
    const out = path.join(tmp, 'out')
    fs.mkdirSync(out, { recursive: true })
    untar(zip, out)
    // 解压出来是 scrcpy-win64-v5.1 这种一层目录，找到带 scrcpy.exe 的那层
    let inner = ''
    for (const d of fs.readdirSync(out)) {
      const cand = path.join(out, d)
      if (exists(path.join(cand, 'scrcpy.exe'))) {
        inner = cand
        break
      }
    }
    if (!inner) throw new Error('解压后没找到 scrcpy.exe')
    if (!exists(path.join(inner, 'scrcpy-server'))) throw new Error('解压后缺 scrcpy-server')

    const dest = path.join(rootDir(), 'v' + rel.version)
    rmrf(dest)
    fs.mkdirSync(rootDir(), { recursive: true })
    fs.renameSync(inner, dest)
    // 只留最新一份，省磁盘
    for (const it of installedDirs()) if (it.dir !== dest) rmrf(it.dir)
    store.setSetting('scrcpyVersion', rel.version)
    if (settings().scrcpyPath && !exists(settings().scrcpyPath)) store.setSetting('scrcpyPath', '')

    job.phase = 'done'
    emit({ phase: 'done', version: rel.version, sumOk })
    return { version: rel.version, dir: dest, sumOk, size: rel.asset.size }
  } catch (e) {
    const msg = e && e.message ? e.message : String(e)
    emit({ phase: 'error', error: msg })
    throw e
  } finally {
    job = null
    rmrf(tmp)
  }
}

function cancel() {
  if (job) {
    job.abort = true
    emit({ phase: 'cancel' })
    return true
  }
  return false
}

/** 清掉下载安装的版本（不动随包和手动指定的） */
function removeDownloaded() {
  for (const it of installedDirs()) rmrf(it.dir)
  store.setSetting('scrcpyVersion', '')
  return resolve()
}

module.exports = {
  resolve,
  versionOf,
  opts,
  saveOpts,
  buildArgs,
  launch,
  stop,
  running,
  download,
  cancel,
  removeDownloaded,
  onProgress,
  setStatsHandler,
  stats: () => ({ ...stats }),
  rootDir,
  OPT_DEFAULTS
}
