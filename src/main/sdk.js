'use strict'

// Android SDK 组件的自建下载器（不走 sdkmanager）。
//
// 为什么自己写：cmdline-tools 里的 sdkmanager 只有命令行、没有 GUI（传 --gui 只回一句 Unknown argument），
// Android Studio 那套图形界面是它自己用 IntelliJ 平台画的，跟 SDK 命令行走的不是一条路。
// 所以这里直接读 Google 的仓库清单 XML，选中 Windows x64 的 zip，下下来校验 sha1 再解开。
//
// 清单：https://dl.google.com/android/repository/repository2-3.xml
// 只处理 repository2 里这几类常用组件：platform-tools / build-tools / platforms / emulator / cmdline-tools。
// 系统镜像（sys-img2-3.xml，动辄 1 GB）不在这里，AVD 需要时再用 Android Studio 建。

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const { app } = require('electron')

const XML_NAME = 'repository2-3.xml'
// 直连不通时可以换的镜像（同目录同文件名）
const MIRRORS = ['https://dl.google.com/android/repository/', 'https://mirrors.cloud.tencent.com/AndroidSDK/']
const CACHE_TTL = 6 * 60 * 60 * 1000

// family → 展示名 / 是否按版本分目录
const FAMILIES = {
  'platform-tools': { label: '平台工具', hint: 'adb、fastboot' },
  'build-tools': { label: '构建工具', hint: 'aapt2、apksigner、zipalign' },
  platforms: { label: '平台', hint: 'android.jar，按 API 版本' },
  emulator: { label: '模拟器', hint: 'emulator.exe' },
  'cmdline-tools': { label: '命令行工具', hint: 'sdkmanager 等' }
}

let progress = null
let job = null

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

function cacheFile() {
  return path.join(app.getPath('userData'), 'cache', 'sdk-repository.xml')
}

// ---------------------------------------------------------------- 仓库清单

async function fetchText(url, timeoutMs = 20000) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const r = await fetch(url, { signal: ac.signal, redirect: 'follow', headers: { 'User-Agent': 'ADB-Manager' } })
    clearTimeout(timer)
    if (!r.ok) throw new Error('HTTP ' + r.status)
    return await r.text()
  } catch (e) {
    clearTimeout(timer)
    throw e
  }
}

/** 读清单：本地缓存 6 小时内直接用，过期再联网；联网全失败时退回旧缓存 */
async function repoXml(force) {
  const file = cacheFile()
  let stat = null
  try {
    stat = fs.statSync(file)
  } catch {
    /* 没有缓存 */
  }
  const fresh = stat && Date.now() - stat.mtimeMs < CACHE_TTL
  if (fresh && !force) {
    try {
      return { xml: fs.readFileSync(file, 'utf8'), cached: true }
    } catch {
      /* 读不到就联网 */
    }
  }
  let lastErr = null
  for (const base of MIRRORS) {
    try {
      const xml = await fetchText(base + XML_NAME)
      if (!xml || xml.indexOf('<remotePackage') < 0) throw new Error('返回内容不是仓库清单')
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, xml, 'utf8')
      } catch {
        /* 缓存写不进去不影响使用 */
      }
      return { xml, cached: false }
    } catch (e) {
      lastErr = e
    }
  }
  if (stat) {
    try {
      return { xml: fs.readFileSync(file, 'utf8'), cached: true, stale: true }
    } catch {
      /* ignore */
    }
  }
  throw new Error('取不到 SDK 仓库清单（已试直连与镜像）：' + (lastErr && lastErr.message ? lastErr.message : '未知错误'))
}

function tagText(block, tag) {
  const m = block.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'))
  return m ? m[1].trim() : ''
}

function num(block, tag) {
  return parseInt(tagText(block, tag), 10) || 0
}

function parseRevision(body) {
  const m = body.match(/<revision>([\s\S]*?)<\/revision>/)
  const r = m ? m[1] : ''
  const major = num(r, 'major')
  const minor = num(r, 'minor')
  const micro = num(r, 'micro')
  const preview = /<preview>/.test(r)
  // 37.0.4 这种要把中间的 0 留住，不然会显示成 37.4
  const text = `${major}.${minor}` + (micro ? '.' + micro : '')
  return { major, minor, micro, preview, text }
}

/** 挑 Windows x64 能用的那个 zip：没写 host-os 的是通用包 */
function pickArchive(body) {
  const blocks = body.split('<archive>').slice(1).map((s) => s.split('</archive>')[0])
  for (const b of blocks) {
    const os = tagText(b, 'host-os').toLowerCase()
    const arch = tagText(b, 'host-arch').toLowerCase()
    if (os && os !== 'windows') continue
    if (arch && arch !== 'x64') continue
    const url = tagText(b, 'url')
    if (!url) continue
    const cm = b.match(/<checksum[^>]*>([^<]+)<\/checksum>/)
    return {
      url,
      size: num(b, 'size'),
      sha1: cm ? cm[1].trim() : ''
    }
  }
  return null
}

/** 展示用版本：build-tools;35.0.1 这种路径里就写着版本号，比 revision 精确 */
function versionOf(pkgPath, rev) {
  const seg = String(pkgPath).split(';')[1] || ''
  // platforms 的 revision 是 2.0 这种包内小版本，对用户没意义，直接用 API 等级
  if (isRealPlatform(pkgPath)) {
    const api = apiLevelOf(pkgPath)
    if (api) return String(api)
  }
  if (/^\d+(\.\d+)*(-[0-9A-Za-z.]+)?$/.test(seg)) return seg
  return rev.text
}

/** platforms 只认 android-<数字>（含 -ext15 这类后缀），canary 分支不算正式平台 */
function isRealPlatform(pkgPath) {
  const seg = String(pkgPath).split(';')[1] || ''
  return /^android-\d+/i.test(seg)
}

function apiLevelOf(pkgPath) {
  const m = String(pkgPath).match(/android-(\d+)/i)
  return m ? parseInt(m[1], 10) : 0
}

function parseRepo(xml) {
  const out = []
  for (const chunk of xml.split('<remotePackage ').slice(1)) {
    const end = chunk.indexOf('</remotePackage>')
    if (end < 0) continue
    const head = chunk.slice(0, chunk.indexOf('>'))
    const pathMatch = head.match(/path="([^"]+)"/)
    if (!pathMatch) continue
    const pkgPath = pathMatch[1]
    const body = chunk.slice(0, end)
    const family = pkgPath.split(';')[0]
    if (!FAMILIES[family]) continue
    if (family === 'platforms' && !isRealPlatform(pkgPath)) continue
    const rev = parseRevision(body)
    if (!rev.major) continue
    const arch = pickArchive(body)
    if (!arch) continue
    const chMatch = body.match(/<channelRef ref="channel-(\d+)"/)
    const channel = chMatch ? parseInt(chMatch[1], 10) : 0
    // 有的预览包 channelRef 仍写着 channel-0，只能从路径里的 beta/rc 认出来
    const preview = channel > 0 || rev.preview || /(beta|alpha|rc\d*|canary|preview)/i.test(pkgPath)
    out.push({
      path: pkgPath,
      family,
      name: tagText(body, 'display-name') || pkgPath,
      version: versionOf(pkgPath, rev),
      preview,
      channel,
      api: apiLevelOf(pkgPath),
      size: arch.size,
      sha1: arch.sha1,
      url: arch.url
    })
  }
  return out
}

// ---------------------------------------------------------------- 本地安装状态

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

/** 包路径 → SDK 里的相对目录（和 sdkmanager 的落盘习惯一致） */
function destRel(pkgPath) {
  const parts = String(pkgPath).split(';')
  const family = parts[0]
  if (family === 'platform-tools' || family === 'emulator') return family
  return parts.join('/')
}

function readPkgRevision(dir) {
  const p = path.join(dir, 'source.properties')
  if (!isFile(p)) return ''
  try {
    const txt = fs.readFileSync(p, 'utf8')
    const m = txt.match(/Pkg\.Revision\s*=\s*([^\r\n]+)/)
    return m ? m[1].trim() : ''
  } catch {
    return ''
  }
}

/** 已装版本：build-tools / platforms 这类直接看目录名，其余读 source.properties */
function installedOf(sdk, pkgPath) {
  if (!sdk) return null
  const dir = path.join(sdk, destRel(pkgPath))
  if (!isDir(dir)) return null
  const family = pkgPath.split(';')[0]
  let version = readPkgRevision(dir)
  if (!version) {
    const segs = pkgPath.split(';')
    version = segs.length > 1 ? segs[segs.length - 1] : ''
  }
  if (family === 'platforms') {
    // android-37.2 的 Pkg.Revision 是 2.0，对不上 API 号，干脆用目录里的 API 等级
    const api = apiLevelOf(pkgPath)
    version = api ? String(api) : version || pkgPath.split(';')[1] || ''
  }
  return { dir, version }
}

function cmpVer(a, b) {
  const pa = String(a || '')
    .replace(/[^\d.]/g, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0)
  const pb = String(b || '')
    .replace(/[^\d.]/g, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0
    const y = pb[i] || 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

/**
 * 组件清单 + 本地状态
 * @param {string} sdk SDK 根目录，可为空（为空时不知道装了什么）
 * @param {object} opts { force 强制刷新清单, preview 是否包含预览版 }
 */
async function catalog(sdk, opts = {}) {
  const { xml, cached, stale } = await repoXml(!!opts.force)
  const all = parseRepo(xml)
  // 同一个 path 可能挂着多个 revision（platform-tools 就是稳定版 + 预览版各一条），只留最高的那条
  const best = new Map()
  for (const p of all) {
    if (p.preview && !opts.preview) continue
    const prev = best.get(p.path)
    if (!prev || cmpVer(p.version, prev.version) > 0) best.set(p.path, p)
  }
  const rows = []
  for (const p of best.values()) {
    const ins = installedOf(sdk, p.path)
    let state = 'install'
    if (ins) {
      if (p.family === 'platforms') {
        // 平台目录名本身就带 API 与 rev（platforms/android-37.2），存在即已装
        state = 'installed'
      } else {
        // 本地 source.properties 里的 Pkg.Revision 才是准的；读不到就认为已装
        const rev = readPkgRevision(ins.dir)
        state = rev && cmpVer(p.version, rev) > 0 ? 'update' : 'installed'
      }
    }
    rows.push({ ...p, installed: ins ? ins.version : '', installedDir: ins ? ins.dir : '', state })
  }
  const order = Object.keys(FAMILIES)
  rows.sort((a, b) => {
    const fa = order.indexOf(a.family)
    const fb = order.indexOf(b.family)
    if (fa !== fb) return fa - fb
    // 平台按 API 等级排，同 API 时普通版排在 -ext25 这类扩展之前
    if (a.family === 'platforms' && b.family === 'platforms') {
      if (a.api !== b.api) return b.api - a.api
      const ea = /-ext/i.test(a.path) ? 1 : 0
      const eb = /-ext/i.test(b.path) ? 1 : 0
      if (ea !== eb) return ea - eb
    }
    return cmpVer(b.version, a.version)
  })
  return {
    sdk: sdk || '',
    families: Object.entries(FAMILIES).map(([id, v]) => ({ id, label: v.label, hint: v.hint })),
    rows,
    cached: !!cached,
    stale: !!stale
  }
}

// ---------------------------------------------------------------- 下载 / 解压 / 落盘

function escapeSingle(p) {
  return String(p).replace(/'/g, "''")
}

/** 解压 zip：优先系统自带 bsdtar（tar.exe 能直接吃 zip），不行再用 PowerShell */
function unzip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true })
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  if (isFile(tar)) {
    const r = spawnSync(tar, ['-xf', zip, '-C', dest], { windowsHide: true })
    if (r.status === 0) return
  }
  const { psExe } = require('./ps')
  const cmd = `Expand-Archive -LiteralPath '${escapeSingle(zip)}' -DestinationPath '${escapeSingle(dest)}' -Force`
  const r2 = spawnSync(psExe(), ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true })
  if (r2.status !== 0) {
    const msg = (r2.stderr || r2.stdout || '').toString().trim()
    throw new Error('解压失败' + (msg ? '：' + msg.split(/\r?\n/)[0] : ''))
  }
}

/**
 * 把解压出来的东西搬到 SDK 里的目标目录。
 * zip 里可能是一个顶层目录（android-35/、platform-tools/、cmdline-tools/），也可能是散文件。
 */
function placeInto(tmp, dest) {
  const entries = fs.readdirSync(tmp)
  fs.rmSync(dest, { recursive: true, force: true })
  const only = entries.length === 1 ? path.join(tmp, entries[0]) : ''
  if (only && isDir(only)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.renameSync(only, dest)
    return
  }
  fs.mkdirSync(dest, { recursive: true })
  for (const e of entries) {
    fs.renameSync(path.join(tmp, e), path.join(dest, e))
  }
}

async function downloadTo(url, file, expect, onChunk) {
  const ac = new AbortController()
  // 把 controller 挂到 job 上，取消时直接 abort，别等下一轮 read
  if (job) job.ac = ac
  let timer = setTimeout(() => ac.abort(), 60000)
  const bump = () => {
    clearTimeout(timer)
    timer = setTimeout(() => ac.abort(), 60000)
  }
  let res
  try {
    res = await fetch(url, { signal: ac.signal, redirect: 'follow', headers: { 'User-Agent': 'ADB-Manager' } })
  } finally {
    clearTimeout(timer)
  }
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const total = Number(res.headers.get('content-length')) || expect || 0
  const hash = crypto.createHash('sha1')
  const out = fs.createWriteStream(file)
  let got = 0
  let slowCut = false
  const t0 = Date.now()
  // 半分钟还拉不到 600 KB 说明这个源基本不通，直接 abort 换下一个
  const slow = setInterval(() => {
    if (job && job.abort) return
    if (Date.now() - t0 > 30000 && got < 600 * 1024) {
      slowCut = true
      ac.abort()
    }
  }, 1000)
  const reader = res.body.getReader()
  try {
    for (;;) {
      if (job && job.abort) throw new Error('已取消')
      bump() // 60 秒收不到数据就当网络卡死
      const { done, value } = await reader.read()
      if (done) break
      got += value.length
      hash.update(value)
      if (!out.write(Buffer.from(value))) {
        await new Promise((r) => out.once('drain', r))
      }
      onChunk(got, total)
    }
  } catch (e) {
    if (slowCut) throw new Error('这个源太慢，换一个')
    throw e
  } finally {
    clearInterval(slow)
    clearTimeout(timer)
    if (job && job.ac === ac) job.ac = null
    await new Promise((r) => out.end(r))
  }
  return { sha1: hash.digest('hex'), size: got, total }
}

/**
 * 装一个组件
 * @param {string} pkgPath 包路径，如 build-tools;35.0.0
 * @param {string} sdk SDK 根目录
 */
async function install(pkgPath, sdk) {
  if (job) throw new Error('已经有组件在装了')
  if (!sdk) throw new Error('还没选择 Android SDK 根目录')
  job = { abort: false }
  const tmpRoot = path.join(app.getPath('temp'), 'adbm-sdk-' + Date.now())
  try {
    emit({ phase: 'meta', path: pkgPath })
    const { xml } = await repoXml(false)
    // 和清单里显示的那条保持一致：优先稳定版，其次才轮到预览版
    const cands = parseRepo(xml).filter((p) => p.path === pkgPath)
    const stable = cands.filter((c) => !c.preview)
    const pkg = (stable.length ? stable : cands).sort((a, b) => cmpVer(b.version, a.version))[0]
    if (!pkg) throw new Error('仓库里没有这个组件：' + pkgPath)
    if (!pkg.url) throw new Error('这个组件没有 Windows 版')
    const dest = path.join(sdk, destRel(pkg.path))
    fs.mkdirSync(tmpRoot, { recursive: true })
    const zip = path.join(tmpRoot, 'pkg.zip')
    emit({ phase: 'download', path: pkgPath, version: pkg.version, got: 0, total: pkg.size, pct: 0 })
    let lastErr = null
    let result = null
    // 下载走「镜像优先」：国内直连 dl.google.com 往往只有几十 KB/s，镜像明显更快，
    // 镜像若缺文件会 404，再退回直连；sha1 照清单校验，来源不影响正确性
    for (const base of [MIRRORS[1], MIRRORS[0]]) {
      try {
        result = await downloadTo(base + pkg.url, zip, pkg.size, (got, total) => {
          emit({
            phase: 'download',
            path: pkgPath,
            version: pkg.version,
            got,
            total,
            pct: total ? Math.min(100, Math.round((got / total) * 100)) : 0
          })
        })
        break
      } catch (e) {
        lastErr = e
        if (job && job.abort) throw e
        try {
          fs.rmSync(zip, { force: true })
        } catch {
          /* ignore */
        }
      }
    }
    if (!result) throw lastErr || new Error('下载失败')
    if (pkg.sha1 && result.sha1.toLowerCase() !== pkg.sha1.toLowerCase()) {
      throw new Error('校验失败（sha1 对不上，文件可能没下全，重试一次）')
    }
    emit({ phase: 'unpack', path: pkgPath, version: pkg.version })
    const extracted = path.join(tmpRoot, 'out')
    unzip(zip, extracted)
    emit({ phase: 'place', path: pkgPath, version: pkg.version })
    try {
      placeInto(extracted, dest)
    } catch (e) {
      throw new Error('写入 ' + dest + ' 失败（目录可能正被占用）：' + (e && e.message ? e.message : e))
    }
    const data = { path: pkgPath, version: pkg.version, dir: dest, size: result.size }
    emit({ phase: 'done', ...data })
    return data
  } catch (e) {
    emit({ phase: job && job.abort ? 'cancel' : 'error', path: pkgPath, error: e && e.message ? e.message : String(e) })
    throw e
  } finally {
    job = null
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
      /* 临时目录删不掉就算了 */
    }
  }
}

function cancel() {
  if (!job) return false
  job.abort = true
  // 卡在 read 上时只有 abort 才能真正停下来
  try {
    if (job.ac) job.ac.abort()
  } catch {
    /* ignore */
  }
  return true
}

module.exports = { catalog, install, cancel, onProgress, destRel, parseRepo, FAMILIES }
