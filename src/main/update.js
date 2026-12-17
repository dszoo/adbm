'use strict'

// 检查 GitHub 上的 release 有没有新版本，并在应用内直接下载安装包。
// 和 scrcpy 下载一样：先直连 api.github.com / github.com，不通再走内置加速前缀。

const fs = require('fs')
const path = require('path')
const { app } = require('electron')

const REPO = 'dszoo/adbm'
const API = `https://api.github.com/repos/${REPO}/releases/latest`
const MIRRORS = ['', 'https://ghfast.top/', 'https://gh-proxy.com/']

let progress = null // 下载状态回调，由 ipc 注入
let job = null // { abort }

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
  const pa = String(a || '')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0)
  const pb = String(b || '')
    .replace(/^v/i, '')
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

function proxy(raw, mirror) {
  const m = String(mirror || '').trim()
  if (!m) return raw
  return m.replace(/\/+$/, '') + '/' + raw
}

async function getJson(pathname, timeoutMs = 15000) {
  let lastErr = null
  for (const m of MIRRORS) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const r = await fetch(proxy(pathname, m), {
        signal: ac.signal,
        redirect: 'follow',
        headers: { 'User-Agent': 'ADB-Manager', Accept: 'application/vnd.github+json' }
      })
      clearTimeout(timer)
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return await r.json()
    } catch (e) {
      clearTimeout(timer)
      lastErr = e
    }
  }
  throw new Error('连不上 GitHub（已试过直连和内置加速）：' + (lastErr && lastErr.message ? lastErr.message : '未知错误'))
}

function assetInfo(a) {
  return {
    name: a.name,
    size: a.size,
    downloads: a.download_count,
    url: a.browser_download_url
  }
}

/**
 * 当前跑的是什么形态：便携版 / 安装版 / 开发运行。
 * electron-builder 的 portable 包会注入 PORTABLE_EXECUTABLE_FILE / _DIR，安装版不会。
 */
function runtimeKind() {
  if (process.env.PORTABLE_EXECUTABLE_FILE || process.env.PORTABLE_EXECUTABLE_DIR) return 'portable'
  if (!app.isPackaged) return 'dev'
  return 'setup'
}

async function check() {
  const current = app.getVersion()
  const mode = runtimeKind()
  const j = await getJson(API)
  const latest = String(j.tag_name || '').replace(/^v/i, '')
  const assets = (j.assets || []).map(assetInfo)
  const setup = assets.find((a) => /Setup\.exe$/i.test(a.name)) || null
  const portable = assets.find((a) => /Portable\.exe$/i.test(a.name)) || null
  return {
    repo: REPO,
    current,
    latest,
    mode,
    // 便携版只认便携包，安装版只认安装包，避免下错类型
    primary: mode === 'portable' ? portable : setup,
    hasUpdate: !!latest && cmpVer(latest, current) > 0,
    title: j.name || j.tag_name || '',
    notes: j.body || '',
    url: j.html_url || `https://github.com/${REPO}/releases/latest`,
    publishedAt: j.published_at || '',
    setup,
    portable
  }
}

// ---------------------------------------------------------------- 下载

function fmtMb(n) {
  return (Number(n || 0) / 1048576).toFixed(1) + ' MB'
}

/** 一个镜像下载到底；失败由上层换下一个镜像 */
async function streamOnce(url, dest, expectSize, ver) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 30000)
  let res
  try {
    res = await fetch(url, {
      signal: ac.signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'ADB-Manager' }
    })
  } finally {
    clearTimeout(timer)
  }
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const total = Number(res.headers.get('content-length')) || expectSize || 0
  let got = 0
  let lastAt = 0
  const out = fs.createWriteStream(dest)
  const reader = res.body.getReader()
  try {
    for (;;) {
      if (job && job.abort) throw new Error('已取消下载')
      const { done, value } = await reader.read()
      if (done) break
      got += value.length
      if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', r))
      const now = Date.now()
      if (now - lastAt > 200) {
        lastAt = now
        emit({
          phase: 'download',
          version: ver,
          got,
          total,
          pct: total ? Math.round((got / total) * 100) : 0
        })
      }
    }
  } finally {
    await new Promise((r) => out.end(r))
  }
  if (total && got < total) throw new Error('连接中断（' + fmtMb(got) + ' / ' + fmtMb(total) + '）')
  return got
}

async function downloadAsset(url, dest, expectSize, ver) {
  let lastErr = null
  for (const m of MIRRORS) {
    try {
      return await streamOnce(proxy(url, m), dest, expectSize, ver)
    } catch (e) {
      if (job && job.abort) throw new Error('已取消下载')
      lastErr = e
      try {
        fs.rmSync(dest, { force: true })
      } catch {
        /* ignore */
      }
    }
  }
  throw new Error('下载失败（已试过直连和内置加速）：' + (lastErr && lastErr.message ? lastErr.message : '未知错误'))
}

/**
 * 下载新版，落到「该形态合适的位置」。
 * kind: setup（安装版）| portable（便携版），不传则按当前运行形态自动选
 * 便携版优先放到便携 exe 所在目录（同名新版本文件，不会覆盖正在运行的那个），
 * 目录不可写（U 盘只读、Program Files）时退回系统「下载」目录。
 */

/**
 * 更新包落地目录：便携版优先程序目录（可写时），否则系统下载目录。
 * kind 省略时按当前运行形态推断，和 download() 的默认选择一致。
 */
function downloadDir(kind) {
  const k = kind === 'portable' || kind === 'setup' ? kind : runtimeKind() === 'portable' ? 'portable' : 'setup'
  if (k === 'portable' && process.env.PORTABLE_EXECUTABLE_DIR) {
    const pd = process.env.PORTABLE_EXECUTABLE_DIR
    try {
      fs.accessSync(pd, fs.constants.W_OK)
      return pd
    } catch {
      /* 目录不可写就用下载目录 */
    }
  }
  return app.getPath('downloads')
}

/** 在资源管理器里打开更新包的下载目录 */
async function openDownloadDir() {
  const { shell } = require('electron')
  const err = await shell.openPath(downloadDir())
  if (err) throw new Error(err)
  return true
}

async function download(kind) {
  if (job) throw new Error('已经在下载了')
  const auto = runtimeKind() === 'portable' ? 'portable' : 'setup'
  const k = kind === 'portable' || kind === 'setup' ? kind : auto
  job = { abort: false }
  try {
    emit({ phase: 'meta' })
    const rel = await check()
    if (!rel.hasUpdate) throw new Error('已经是最新版本（v' + rel.current + '）')
    const asset = k === 'portable' ? rel.portable : rel.setup
    if (!asset) throw new Error('这个版本没找到' + (k === 'portable' ? '便携版' : '安装包'))
    let dir = app.getPath('downloads')
    let inAppDir = false
    if (k === 'portable' && process.env.PORTABLE_EXECUTABLE_DIR) {
      const pd = process.env.PORTABLE_EXECUTABLE_DIR
      try {
        fs.accessSync(pd, fs.constants.W_OK)
        dir = pd
        inAppDir = true
      } catch {
        /* 目录不可写就用下载目录 */
      }
    }
    fs.mkdirSync(dir, { recursive: true })
    const dest = path.join(dir, asset.name)
    const part = dest + '.part'
    emit({ phase: 'download', version: rel.latest, got: 0, total: asset.size, pct: 0 })
    try {
      await downloadAsset(asset.url, part, asset.size, rel.latest)
    } catch (e) {
      try {
        fs.rmSync(part, { force: true })
      } catch {
        /* ignore */
      }
      throw e
    }
    try {
      fs.rmSync(dest, { force: true })
    } catch {
      /* ignore */
    }
    fs.renameSync(part, dest)
    const data = { path: dest, name: asset.name, version: rel.latest, size: asset.size, kind: k, inAppDir }
    emit({ phase: 'done', ...data })
    return data
  } catch (e) {
    emit({ phase: job && job.abort ? 'cancel' : 'error', error: e && e.message ? e.message : String(e) })
    throw e
  } finally {
    job = null
  }
}

function cancel() {
  if (!job) return false
  job.abort = true
  return true
}

/** 只允许运行「下载目录里、名字像我们的安装包」的 exe，避免被塞任意路径 */
function install(file) {
  const p = String(file || '')
  if (!p || !/^ADBManager-.+\.exe$/i.test(path.basename(p))) throw new Error('只能安装从本页下载的安装包')
  const dir = path.resolve(app.getPath('downloads'))
  if (path.dirname(path.resolve(p)) !== dir) throw new Error('安装包不在下载目录里')
  if (!fs.existsSync(p)) throw new Error('安装包不存在，请重新下载')
  const { spawn } = require('child_process')
  const child = spawn(p, [], { detached: true, stdio: 'ignore' })
  child.unref()
  // 安装程序会覆盖当前 exe，先让出位置
  setTimeout(() => {
    try {
      app.quit()
    } catch {
      /* ignore */
    }
  }, 1200)
  return true
}

/** 在资源管理器里定位刚下载的文件（便携版落在下载目录时的兜底） */
function reveal(file) {
  const p = String(file || '')
  if (!p || !fs.existsSync(p)) throw new Error('文件不存在，请重新下载')
  const { shell } = require('electron')
  shell.showItemInFolder(p)
  return true
}

/** 当前便携 exe 的路径（安装版 / 开发态返回 null） */
function portableTarget() {
  const f = process.env.PORTABLE_EXECUTABLE_FILE
  if (!f) return null
  try {
    return fs.existsSync(f) ? path.resolve(f) : null
  } catch {
    return null
  }
}

/**
 * 便携版一键原地替换：把一个隐藏的 wscript 帮手留在后台，等本进程退出后把新 exe 覆盖到当前 exe 上，
 * 再重新启动它，然后本程序退出。全程没有控制台窗口。
 * 帮手必须是 GUI 子系统进程（wscript）并且 detached：Electron 退出时会带走普通子进程，
 * 而 powershell 这类控制台程序 detached 起又会因为没控制台静默退出——细节见 selfReplace.js。
 * 前提是新文件就在当前便携程序所在目录（下载时已经保证）；目录不同就退回「打开所在文件夹」。
 */
function applyPortable(file) {
  const p = String(file || '')
  if (!p || !fs.existsSync(p)) throw new Error('安装文件不存在，请重新下载')
  const target = portableTarget()
  if (!target) throw new Error('当前不是便携版，无法原地替换')
  const from = path.resolve(p)
  if (from === target) throw new Error('新旧文件是同一个，无需替换')
  if (path.dirname(from) !== path.dirname(target)) throw new Error('新文件不在程序目录里，只能手动替换')
  const { spawn } = require('child_process')
  const { replaceVbs } = require('./selfReplace')
  const vbs = path.join(app.getPath('temp'), `adbm-update-${Date.now()}.vbs`)
  fs.writeFileSync(vbs, replaceVbs(), 'utf8')
  const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe')
  try {
    const child = spawn(wscript, [vbs, from, target], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    child.on('error', () => {
      /* 帮手起不来：本进程照常退出，旧版本还在，用户可手动替换 */
    })
    child.unref()
  } catch (e) {
    throw new Error('无法启动替换程序：' + (e && e.message ? e.message : e))
  }
  setTimeout(() => {
    try {
      app.quit()
    } catch {
      /* ignore */
    }
  }, 900)
  return true
}

module.exports = { check, download, cancel, install, reveal, downloadDir, openDownloadDir, applyPortable, onProgress, cmpVer, REPO }
