'use strict'

// 开发版热重载：仅在「跑源码」时启用，打包后的 exe 完全不挂监听。
// - src/renderer 改动 → webContents.reload()：不重启进程，设备连接/后台轮询都保留
// - src/main、src/preload 改动 → app.relaunch() + app.quit()：主进程代码必须重启才生效
const fs = require('fs')
const path = require('path')
const { app } = require('electron')

const ROOT = path.join(__dirname, '..', '..')
const WATCH_SPECS = [
  { dir: path.join(ROOT, 'src', 'renderer'), kind: 'renderer', exts: ['.js', '.html', '.css'] },
  { dir: path.join(ROOT, 'src', 'main'), kind: 'main', exts: ['.js'] },
  { dir: path.join(ROOT, 'src', 'preload'), kind: 'main', exts: ['.js'] }
]
const SKIP = /(^~|\.tmp$|\.swp$|\.bak$|^\.)/i
const SELFTEST_ENVS = ['ADBTOOL_SMOKE', 'ADBTOOL_SELFTEST', 'ADBTOOL_EMUCHECK', 'ADBTOOL_FSCHECK']

let watchers = []
let timers = { renderer: null, main: null }
let reloading = false
let getWindow = () => null

function enabled() {
  if (app.isPackaged) return false
  if (process.env.ADBTOOL_NORELOAD === '1') return false
  // 自检/冒烟脚本跑完会主动退出，重载会打断它们
  if (SELFTEST_ENVS.some((k) => process.env[k] === '1')) return false
  return true
}

function validFile(file, exts) {
  if (!file) return false
  const name = String(file)
  if (SKIP.test(name)) return false
  const lower = name.toLowerCase()
  return exts.some((e) => lower.endsWith(e))
}

function schedule(kind, file, action) {
  if (reloading) return
  clearTimeout(timers[kind])
  timers[kind] = setTimeout(() => {
    timers[kind] = null
    action(file)
  }, 250)
}

function reloadRenderer(file) {
  const win = getWindow()
  if (!win || win.isDestroyed()) return
  console.log(`[dev-reload] 渲染层改动 (${file}) → 刷新页面，进程不重启`)
  try {
    win.webContents.reload()
  } catch (e) {
    console.warn('[dev-reload] 刷新失败：', e && e.message)
  }
}

function restartMain(file) {
  if (reloading) return
  reloading = true
  console.log(`[dev-reload] 主进程/preload 改动 (${file}) → 重启程序…`)
  try {
    app.relaunch()
  } catch (e) {
    console.warn('[dev-reload] relaunch 失败：', e && e.message)
  }
  // 走既有退出链路（before-quit 清理托盘/adb/scrcpy），避免被「关闭隐藏到托盘」拦截
  app.quit()
  // 兜底：若 quit 被意外拦截，强制结束旧进程，免得留下两个实例
  const guard = setTimeout(() => {
    try {
      app.exit(0)
    } catch {
      /* ignore */
    }
  }, 4000)
  if (guard.unref) guard.unref()
}

function start(opts = {}) {
  getWindow = opts.getWindow || getWindow
  if (!enabled()) {
    console.log('[dev-reload] 未启用（打包版 / 自检模式 / ADBTOOL_NORELOAD=1）')
    return false
  }

  let n = 0
  for (const spec of WATCH_SPECS) {
    if (!fs.existsSync(spec.dir)) continue
    try {
      const watcher = fs.watch(spec.dir, { persistent: false }, (event, filename) => {
        if (!validFile(filename, spec.exts)) return
        if (spec.kind === 'renderer') schedule('renderer', filename, reloadRenderer)
        else schedule('main', filename, restartMain)
      })
      watcher.on('error', (err) => console.warn('[dev-reload] 监听出错：', spec.dir, err.message))
      watchers.push(watcher)
      n++
    } catch (e) {
      console.warn('[dev-reload] 无法监听：', spec.dir, e && e.message)
    }
  }
  console.log(
    `[dev-reload] 已启用（${n} 个目录）：renderer 改动刷新窗口；main/preload 改动重启程序；ADBTOOL_NORELOAD=1 可关闭`
  )
  return true
}

function stop() {
  clearTimeout(timers.renderer)
  clearTimeout(timers.main)
  for (const w of watchers) {
    try {
      w.close()
    } catch {
      /* ignore */
    }
  }
  watchers = []
}

module.exports = { start, stop, enabled }
