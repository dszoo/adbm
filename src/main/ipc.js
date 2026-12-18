'use strict'

const fs = require('fs')
const path = require('path')
const { ipcMain, dialog, shell, app, BrowserWindow, nativeImage } = require('electron')
const adb = require('./adb')
const store = require('./store')
const appmeta = require('./appmeta')
const transfer = require('./transfer')
const emulator = require('./emulator')
const emuResidue = require('./emuResidue')
const sdk = require('./sdk')
const scrcpy = require('./scrcpy')
const scrcpyWin = require('./scrcpyWin')
const update = require('./update')
const globalHotkey = require('./globalHotkey')

function ok(data) {
  return { ok: true, data }
}
function fail(e) {
  const msg = e && e.message ? e.message : String(e)
  return { ok: false, error: msg }
}
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return ok(await fn(event, ...args))
    } catch (e) {
      return fail(e)
    }
  })
}

function shotDir() {
  const cfg = store.get().settings || {}
  const dir = cfg.shotDir || path.join(app.getPath('pictures'), 'ADB手机管家')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}


// 托盘当前设备同步回调，由 index.js 注入
let onTrayCurrent = () => {}
function setTrayCurrentHandler(fn) {
  if (typeof fn === 'function') onTrayCurrent = fn
}

// 托盘启用/禁用回调，由 index.js 注入（负责创建/销毁托盘与关闭行为）
let onTrayEnabled = () => {}
function setTrayEnabledHandler(fn) {
  if (typeof fn === 'function') onTrayEnabled = fn
}

function register(win) {
  transfer.init((list) => {
    if (win && !win.isDestroyed()) win.webContents.send('xf:update', list)
  })
  // scrcpy 的实时帧率 / 分辨率，推给投屏页的状态标签
  scrcpy.setStatsHandler((s) => {
    if (win && !win.isDestroyed()) win.webContents.send('scrcpy:stats', s)
  })
  // 应用内下载新版的进度
  update.onProgress((p) => {
    if (win && !win.isDestroyed()) win.webContents.send('app:updateProgress', p)
  })
  // SDK 组件下载的进度
  sdk.onProgress((p) => {
    if (win && !win.isDestroyed()) win.webContents.send('sdk:progress', p)
  })

  // ---------------------------------------------------------- 基础
  handle('app:init', async () => {
    const v = await adb.version()
    return {
      adbPath: adb.getAdbPath(),
      adb: adb.getAdbInfo(),
      version: v,
      wireless: store.listWireless(),
      settings: store.get().settings,
      configFile: store.getFile()
    }
  })

  handle('app:version', async () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    repo: update.REPO
  }))
  // 检查 GitHub release：返回当前/最新版本、是否有更新、下载页与更新说明
  handle('app:checkUpdate', async () => update.check())
  // 应用内下载新版（便携版下便携包、安装版下安装包），进度走 app:updateProgress
  handle('app:updateDownload', async (_e, kind) => update.download(kind === 'portable' || kind === 'setup' ? kind : undefined))
  handle('app:updateCancel', async () => update.cancel())
  handle('app:updateInstall', async (_e, file) => update.install(file))
  // 便携版：等本进程退出后用新文件覆盖当前 exe 并重启（不弹控制台）
  handle('app:updateApply', async (_e, file) => update.applyPortable(file))
  handle('app:updateReveal', async (_e, file) => update.reveal(file))
  handle('app:openDownloadDir', async () => update.openDownloadDir())
  handle('shell:openExternal', async (_e, url) => {
    const u = String(url || '')
    if (!/^https?:\/\//i.test(u)) throw new Error('只允许打开 http/https 链接')
    await shell.openExternal(u)
    return true
  })

  handle('adb:restart', async () => {
    await adb.restartServer()
    const v = await adb.version()
    return v
  })

  // ---------------------------------------------------------- 全局快捷键
  handle('hotkey:defs', async () => ({
    enabled: globalHotkey.enabled(),
    bindings: globalHotkey.bindings(),
    defs: globalHotkey.definitions()
  }))
  handle('hotkey:setEnabled', async (_e, enabled) => {
    store.setSetting('hotkeysEnabled', !!enabled)
    return globalHotkey.apply()
  })
  handle('hotkey:setBinding', async (_e, action, accelerator) => {
    const defs = globalHotkey.definitions().map((d) => d.key)
    if (!defs.includes(action)) throw new Error('未知的快捷键动作：' + action)
    const acc = String(accelerator || '').trim()
    if (!acc) throw new Error('快捷键不能为空')
    const all = { ...globalHotkey.bindings(), [action]: acc }
    store.setSetting('hotkeys', all)
    const r = globalHotkey.apply()
    // 把占用冲突回给渲染层（哪个动作没注册成功）
    return { ...r, action }
  })
  handle('hotkey:reset', async () => {
    store.setSetting('hotkeys', {})
    return globalHotkey.apply()
  })

  // ---------------------------------------------------------- 自定义快捷命令（终端页）
  handle('cmd:list', async () => store.get().settings.customCmds || [])
  handle('cmd:save', async (_e, list) => {
    if (!Array.isArray(list)) throw new Error('命令列表格式错误')
    const clean = list
      .filter((x) => x && typeof x === 'object')
      .slice(0, 100)
      .map((x) => ({
        id: String(x.id || Date.now() + Math.random()),
        name: String(x.name || '').slice(0, 60),
        cmd: String(x.cmd || '').slice(0, 2000),
        scope: x.scope === 'adb' ? 'adb' : 'shell' // shell=设备 shell；adb=本机 adb 命令
      }))
      .filter((x) => x.name && x.cmd)
    store.setSetting('customCmds', clean)
    return clean
  })

  handle('adb:version', async () => adb.version())

  handle('adb:pickPath', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择 adb.exe',
      properties: ['openFile'],
      filters: [{ name: 'adb', extensions: ['exe'] }]
    })
    if (res.canceled || !res.filePaths.length) return { canceled: true }
    const p = res.filePaths[0]
    adb.setAdbPath(p)
    store.setAdbPath(p)
    await adb.startServer()
    const v = await adb.version()
    return { canceled: false, path: p, version: v }
  })

  // 回到默认：清掉手动指定的那条，按 ADB_PATH → PATH → SDK → 随包兜底 重新解析
  handle('adb:resetPath', async () => {
    store.setAdbPath('')
    adb.init('')
    await adb.killServer().catch(() => {})
    await adb.startServer()
    return { path: adb.getAdbPath(), adb: adb.getAdbInfo(), version: await adb.version() }
  })

  // ---------------------------------------------------------- 设备
  handle('devices:list', async () => {
    const r = await adb.listDevices()
    return r.devices
  })

  handle('device:info', async (_e, serial) => adb.deviceInfo(serial))

  handle('device:reboot', async (_e, serial, mode) => {
    const r = await adb.reboot(serial, mode)
    return { message: ((r.stdout || '') + (r.stderr || '')).trim() }
  })

  // ---------------------------------------------------------- 无线调试（第一优先级）
  handle('wireless:scan', async () => adb.scanMdns())

  handle('wireless:pair', async (_e, { host, port, code, pairPort }) => {
    const r = await adb.pair(host, port || pairPort, code)
    return r
  })

  handle('wireless:connect', async (_e, { host, port, label }) => {
    const r = await adb.connect(host, port)
    if (r.success) {
      store.upsertWireless({
        host,
        port,
        label: label || '',
        lastConnected: Date.now(),
        autoReconnect: true
      })
    }
    store.addHistory({ host, port, target: r.target, success: r.success, reason: r.reason, label })
    return r
  })

  handle('wireless:disconnect', async (_e, { host, port }) => {
    const r = await adb.disconnect(host, port)
    return r
  })

  handle('wireless:enableTcpip', async (_e, serial, port) => adb.enableTcpip(serial, port))

  handle('wireless:list', async () => store.listWireless())

  handle('wireless:save', async (_e, entry) => store.upsertWireless(entry))

  handle('wireless:remove', async (_e, id) => store.removeWireless(id))

  handle('wireless:touch', async (_e, id, patch) => store.touchWireless(id, patch))

  handle('wireless:label', async (_e, id, patch) => store.labelWireless(id, patch))

  handle('wireless:history', async () => store.listHistory())

  handle('wireless:clearHistory', async () => store.clearHistory())

  // ---------------------------------------------------------- 设置 / 诊断
  handle('settings:get', async () => store.get().settings)

  handle('settings:set', async (_e, key, value) => store.setSetting(key, value))

  handle('device:latency', async (_e, serial) => adb.latency(serial))

  handle('diag:run', async () => adb.diagnose())

  handle('diag:log', async () => adb.getCmdLog())

  handle('diag:logClear', async () => {
    adb.clearCmdLog()
    return []
  })

  handle('diag:replay', async (_e, id) => adb.replayCmd(id))

  // ---------------------------------------------------------- 应用
  handle('apps:list', async (_e, serial) => adb.listAppsFast(serial))

  handle('apps:meta', async (_e, serial) => adb.appsMeta(serial))

  // APK 安装的实时进度推给界面（右下角进度条）；主进程只负责转发，不在这里做 UI
  const apkProgress = (p) => {
    if (win && !win.isDestroyed()) win.webContents.send('app:apkInstallProgress', p)
  }

  handle('apps:pickAndInstall', async (_e, serial) => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择要安装的应用包',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Android 应用包', extensions: ['apk', 'apks', 'xapk'] }]
    })
    if (res.canceled || !res.filePaths.length) return { canceled: true }
    const results = await adb.installApk(serial, res.filePaths, { onProgress: apkProgress })
    return { canceled: false, results }
  })

  handle('apps:install', async (_e, serial, files, opts) =>
    adb.installApk(serial, files, { ...(opts || {}), onProgress: apkProgress })
  )

  handle('apps:detail', async (_e, serial, pkg) => adb.appDetail(serial, pkg))

  // 中文名 / 图标：按需解析 + 本地缓存
  handle('apps:names', async (_e, serial, pkg, vc) =>
    appmeta.resolve(serial, pkg, vc, (p) => {
      if (win && !win.isDestroyed()) win.webContents.send('appmeta:progress', { pkg, ...p })
    })
  )

  handle('apps:namesCache', async () => {
    const idx = appmeta.list()
    const out = {}
    for (const pkg of Object.keys(idx)) {
      const hit = appmeta.cacheGet(pkg)
      out[pkg] = { label: (hit && hit.label) || idx[pkg].label || '', icon: (hit && hit.icon) || '', vc: idx[pkg].vc }
    }
    return out
  })

  handle('apps:namesClear', async () => appmeta.clearCache())

  handle('apps:aaptInfo', async () => ({ aapt: appmeta.getAapt() }))

  handle('apps:action', async (_e, serial, pkg, action) => adb.appAction(serial, pkg, action))

  handle('apps:export', async (_e, serial, pkg) => {
    const dir = path.join(app.getPath('downloads'), 'ADB手机管家-APK')
    const saved = await adb.exportApk(serial, pkg, dir)
    return { saved, dir }
  })

  // ---------------------------------------------------------- 文件管理
  handle('file:list', async (_e, serial, remote) => adb.listDir(serial, remote))

  handle('file:mkdir', async (_e, serial, remote) => adb.fsMkdir(serial, remote))

  handle('file:rename', async (_e, serial, from, to) => adb.fsRename(serial, from, to))

  handle('file:delete', async (_e, serial, paths) => adb.fsDelete(serial, paths))

  handle('file:pull', async (_e, serial, items, localDir) => {
    const dir = localDir || path.join(app.getPath('downloads'), 'ADB手机管家-文件')
    return adb.pullItems(serial, items, dir)
  })

  handle('file:push', async (_e, serial, locals, remoteDir) => adb.pushFiles(serial, locals, remoteDir))

  handle('file:du', async (_e, serial, remote) => adb.dirSize(serial, remote))

  handle('file:stat', async (_e, serial, remote) => adb.fileStat(serial, remote))

  handle('file:pickUploads', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择要上传到手机的本地文件',
      properties: ['openFile', 'multiSelections']
    })
    if (res.canceled) return { canceled: true, files: [] }
    return { canceled: false, files: res.filePaths }
  })

  handle('file:pickDir', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择下载保存目录',
      properties: ['openDirectory', 'createDirectory']
    })
    if (res.canceled || !res.filePaths.length) return { canceled: true }
    return { canceled: false, dir: res.filePaths[0] }
  })

  handle('file:openLocal', async (_e, p) => {
    await shell.openPath(p)
    return { ok: true }
  })

  // ---------------------------------------------------------- 传输队列
  handle('xf:list', async () => transfer.list())

  handle('xf:push', async (_e, serial, locals, remoteDir) => {
    const ids = []
    const dir = String(remoteDir || '/sdcard').replace(/\/+$/, '') || '/sdcard'
    for (const f of locals || []) {
      const name = path.basename(String(f))
      ids.push(
        transfer.add({
          kind: 'push',
          serial,
          local: f,
          // 明确给出「目录/文件名」：只把目录交给 adb push 时，设备端偶尔会把长文件名截断（扩展名一起丢掉）
          remote: dir + '/' + name,
          name,
          size: transfer.localSize(f)
        })
      )
    }
    return { ids }
  })

  handle('xf:pull', async (_e, serial, items, localDir) => {
    const dir = localDir || path.join(app.getPath('downloads'), 'ADB手机管家-文件')
    fs.mkdirSync(dir, { recursive: true })
    const ids = []
    for (const it of items || []) {
      let size = Number(it.size) || 0
      if (!size && !it.dir) {
        try {
          size = await adb.fileSize(serial, it.remote)
        } catch {
          size = 0
        }
      }
      ids.push(
        transfer.add({
          kind: 'pull',
          serial,
          local: dir,
          remote: it.remote,
          name: it.name || path.basename(String(it.remote || '')),
          size
        })
      )
    }
    return { ids, dir }
  })

  handle('xf:cancel', async (_e, id) => transfer.cancel(id))
  handle('xf:retry', async (_e, id) => transfer.retry(id))
  handle('xf:remove', async (_e, id) => transfer.removeOne(id))
  handle('xf:clearDone', async () => transfer.clearDone())
  handle('xf:clearAll', async () => transfer.clearAll())

  // ---------------------------------------------------------- 本机文件（双栏左半边）
  handle('lf:home', async () => ({
    home: app.getPath('home'),
    downloads: app.getPath('downloads'),
    pictures: app.getPath('pictures'),
    desktop: app.getPath('desktop'),
    docs: app.getPath('documents'),
    music: app.getPath('music'),
    videos: app.getPath('videos')
  }))

  handle('lf:list', async (_e, dir) => {
    const p = dir || app.getPath('downloads')
    const items = fs.readdirSync(p, { withFileTypes: true })
    const out = []
    for (const d of items) {
      try {
        const st = fs.statSync(path.join(p, d.name))
        out.push({
          name: d.name,
          dir: st.isDirectory(),
          size: st.isDirectory() ? 0 : st.size,
          mtime: new Date(st.mtimeMs).toLocaleString('zh-CN', { hour12: false })
        })
      } catch {
        /* 读不到就跳过（权限/被占用） */
      }
    }
    out.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, 'zh-CN', { numeric: true })))
    return { path: p, entries: out }
  })

  handle('lf:mkdir', async (_e, dir) => {
    fs.mkdirSync(dir, { recursive: true })
    return true
  })

  handle('lf:reveal', async (_e, p) => {
    shell.showItemInFolder(p)
    return true
  })

  handle('lf:open', async (_e, p) => {
    const err = await shell.openPath(p)
    return { error: err }
  })

  // 悬停缩略图：主进程直接出小图（320px），不走 file:// 也不把原图丢给渲染层
  handle('lf:thumb', async (_e, p) => {
    try {
      const img = await nativeImage.createThumbnailFromPath(p, { width: 320, height: 320 })
      if (!img || img.isEmpty()) return { dataUrl: '', width: 0, height: 0 }
      const size = img.getSize()
      return { dataUrl: img.toDataURL(), width: size.width, height: size.height }
    } catch (e) {
      return { dataUrl: '', width: 0, height: 0, error: (e && e.message) || String(e) }
    }
  })

  // 本机文件删除：走回收站，不直接 rm
  handle('lf:delete', async (_e, paths) => {
    const done = []
    for (const p of paths || []) {
      try {
        const st = fs.statSync(p)
        if (st.isDirectory()) {
          done.push({ path: p, ok: false, message: '目录不支持在这里删除' })
          continue
        }
        await shell.trashItem(p)
        done.push({ path: p, ok: true })
      } catch (e) {
        done.push({ path: p, ok: false, message: (e && e.message) || String(e) })
      }
    }
    return done
  })

  // ---------------------------------------------------------- 性能与稳定性
  handle('perf:sample', async (_e, serial) => adb.perfSample(serial))

  handle('perf:procs', async (_e, serial, limit) => adb.perfProcs(serial, limit))

  handle('perf:crashes', async (_e, serial) => adb.crashList(serial))
  handle('perf:anrs', async (_e, serial) => adb.anrList(serial))
  handle('perf:gfxReset', async (_e, serial, pkg) => adb.gfxReset(serial, pkg))
  handle('perf:gfx', async (_e, serial, pkg) => adb.gfxinfo(serial, pkg))
  handle('perf:appProc', async (_e, serial, pkg) => adb.appProcStat(serial, pkg))
  handle('perf:coldStart', async (_e, serial, pkg) => adb.coldStart(serial, pkg))

  handle('perf:kill', async (_e, serial, pkg) => {
    if (!/^[a-zA-Z][\w.]*$/.test(pkg)) throw new Error('包名不合法')
    const r = await adb.execShell(serial, `am force-stop ${pkg}`)
    return { ok: r.ok, out: r.out }
  })

  handle('perf:report', async (_e, serial) => {
    const rep = await adb.envReport(serial)
    const dir = path.join(app.getPath('downloads'), 'ADB手机管家-报告')
    fs.mkdirSync(dir, { recursive: true })
    const safe = rep.stamp.replace(/[: ]/g, '-')
    const file = path.join(dir, `环境报告-${safe}.md`)
    fs.writeFileSync(file, rep.text, 'utf8')
    return { path: file, dir, text: rep.text }
  })

  // ---------------------------------------------------------- 截图
  handle('screen:capture', async (_e, serial) => {
    const buf = await adb.screenshot(serial)
    const stamp = new Date()
      .toISOString()
      .replace(/[-:T]/g, '')
      .slice(0, 14)
    const file = path.join(shotDir(), `${serial.replace(/[.:]/g, '_')}_${stamp}.png`)
    fs.writeFileSync(file, buf)
    return { path: file, size: buf.length }
  })

  handle('screen:openFolder', async () => {
    const dir = shotDir()
    await shell.openPath(dir)
    return dir
  })

  // 列出截图目录里的图片，按文件创建时间倒序（新的在前）。
  // 用 birthtime（Windows 上是真正的创建时间），取不到时退回 ctime / mtime。
  handle('screen:listShots', async () => {
    const dir = shotDir()
    const out = []
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch (e) {
      throw e // handle() 统一转成 {ok:false}
    }
    for (const name of names) {
      if (!/\.(png|jpe?g|webp|bmp)$/i.test(name)) continue
      const p = path.join(dir, name)
      try {
        const st = fs.statSync(p)
        if (!st.isFile()) continue
        const created = st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs || st.mtimeMs
        out.push({ name, path: p, size: st.size, mtime: st.mtimeMs, created })
      } catch {
        /* 文件可能刚被删，跳过 */
      }
    }
    out.sort((a, b) => b.created - a.created || a.name.localeCompare(b.name))
    return { dir, files: out } // handle() 会包一层 ok()
  })

  // 删除一张截图：只允许删截图目录里的图片文件，挡住 ../ 越界和其它类型文件
  handle('screen:deleteShot', async (_e, file) => {
    const dir = path.resolve(shotDir())
    const p = path.resolve(String(file || ''))
    const ext = path.extname(p).toLowerCase()
    if (path.dirname(p) !== dir || !['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(ext)) {
      throw new Error('只能删除截图目录里的图片文件')
    }
    await fs.promises.unlink(p)
    return p
  })

  // ---------------------------------------------------------- Logcat
  handle('logcat:start', async (_e, serial, opts = {}) => {
    // token 用来让渲染层分清新旧两条流（重启抓取时旧流的 close 事件会晚到）
    const token = opts && opts.token != null ? opts.token : 0
    adb.startLogcat(
      serial,
      (text) => {
        if (!win.isDestroyed()) win.webContents.send('logcat:data', { serial, text, token })
      },
      (code, msg) => {
        if (!win.isDestroyed()) win.webContents.send('logcat:exit', { serial, code, msg, token })
      },
      opts
    )
    return true
  })

  handle('logcat:stop', async (_e, serial) => {
    adb.stopLogcat(serial)
    return true
  })

  handle('logcat:clear', async (_e, serial) => {
    await adb.clearLogcat(serial)
    return true
  })

  handle('logcat:pidOf', async (_e, serial, pkg) => adb.pidOf(serial, pkg))

  // ---------------------------------------------------------- 终端
  handle('term:exec', async (_e, serial, cmd) => adb.execShell(serial, cmd))

  // 自定义快捷命令执行：scope=shell 走设备 shell，scope=adb 走本机 adb。
  // 占位符在渲染层已替换；这里对 adb 命令按空白拆参（不支持 shell 管道，避免注入）。
  handle('cmd:exec', async (_e, serial, scope, cmd) => {
    const text = String(cmd || '').trim()
    if (!text) throw new Error('命令为空')
    if (scope === 'adb') {
      const args = text.split(/\s+/).filter(Boolean)
      if (args[0] === 'adb') args.shift()
      const r = await adb.run(args, { timeout: 60000 })
      return { ok: r.ok, out: (r.stdout || '') + (r.stderr || ''), code: r.code }
    }
    return adb.execShell(serial, text)
  })

  // ---------------------------------------------------------- 端口转发（forward / reverse）
  handle('port:list', async (_e, serial, kind) => adb.portList(serial, kind))
  handle('port:change', async (_e, serial, kind, action, local, remote) =>
    adb.portChange(serial, kind, action, local, remote)
  )

  // ---------------------------------------------------------- 投屏（截图流 + 输入注入）
  handle('mirror:size', async (_e, serial) => adb.screenSize(serial))

  handle('mirror:frame', async (_e, serial) => {
    const dir = path.join(app.getPath('temp'), 'adbtool-mirror')
    fs.mkdirSync(dir, { recursive: true })
    return adb.mirrorFrameFile(serial, dir)
  })

  handle('mirror:tap', async (_e, serial, x, y) => adb.inputTap(serial, x, y))

  handle('mirror:swipe', async (_e, serial, p) => adb.inputSwipe(serial, p.x1, p.y1, p.x2, p.y2, p.ms))

  handle('mirror:key', async (_e, serial, key) => adb.inputKey(serial, key))

  handle('mirror:text', async (_e, serial, text) => adb.inputText(serial, text))

  // scrcpy：定位 / 下载 / 参数 / 启动（细节都在 scrcpy.js）
  scrcpy.onProgress((p) => {
    if (win && !win.isDestroyed()) win.webContents.send('scrcpy:progress', p)
  })

  handle('scrcpy:info', async () => {
    const r = scrcpy.resolve()
    return { ...r, opts: scrcpy.opts(), rootDir: scrcpy.rootDir(), running: scrcpy.running() }
  })

  handle('scrcpy:pick', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择 scrcpy.exe',
      properties: ['openFile'],
      filters: [{ name: 'scrcpy', extensions: ['exe'] }]
    })
    if (res.canceled || !res.filePaths.length) return { canceled: true }
    store.setSetting('scrcpyPath', res.filePaths[0])
    return { canceled: false, info: scrcpy.resolve() }
  })

  handle('scrcpy:resetPath', async () => {
    store.setSetting('scrcpyPath', '')
    return scrcpy.resolve()
  })

  handle('scrcpy:openDir', async () => {
    const r = scrcpy.resolve()
    const dir = r.dir || scrcpy.rootDir()
    fs.mkdirSync(dir, { recursive: true })
    await shell.openPath(dir)
    return dir
  })

  handle('scrcpy:download', async () => scrcpy.download())

  handle('scrcpy:cancel', async () => ({ canceled: scrcpy.cancel() }))

  handle('scrcpy:remove', async () => scrcpy.removeDownloaded())

  handle('scrcpy:saveOpts', async (_e, patch) => scrcpy.saveOpts(patch || {}))

  handle('mirror:scrcpyLaunch', async (_e, serial, opts = {}) => scrcpy.launch(serial, opts))

  handle('scrcpy:stop', async () => ({ stopped: scrcpy.stop() }))

  handle('scrcpy:running', async () => scrcpy.running())

  // 把 scrcpy 窗口嵌进「投屏」页：rect 用 CSS 像素，乘缩放换成物理像素后交给 Win32
  handle('scrcpy:embed', async (_e, payload = {}) => {
    const run = scrcpy.running()
    if (!run || !win) return { embedded: false }
    const rect = payload.rect || null
    let hwndBuf = null
    try {
      hwndBuf = win.getNativeWindowHandle()
    } catch {
      return { embedded: false }
    }
    // Electron 给的是 HWND 的内存字节（小端 8 字节）
    const parent = hwndBuf.length >= 8 ? hwndBuf.readBigUInt64LE(0).toString() : String(hwndBuf.readUInt32LE(0))
    const scale = 1 // 缩放换算交给助手（用 GetDpiForWindow），这里只传 CSS 像素
    const px = rect
      ? { x: rect.x * scale, y: rect.y * scale, w: rect.w * scale, h: rect.h * scale }
      : { x: 0, y: 0, w: 800, h: 600 }
    const ok = await scrcpyWin.attach(run.pid, parent, px)
    return { embedded: ok, parent, pid: run.pid }
  })

  handle('scrcpy:embedRect', async (_e, rect) => {
    if (!rect) return { ok: false }
    return { ok: await scrcpyWin.move(rect) }
  })

  handle('scrcpy:embedShow', async () => ({ ok: await scrcpyWin.show() }))

  handle('scrcpy:embedHide', async () => ({ ok: await scrcpyWin.hide() }))

  // ---------------------------------------------------------- 录屏
  handle('rec:start', async (_e, serial, opts) => adb.recordStart(serial, opts || {}))

  handle('rec:status', async (_e, serial) => adb.recordStatus(serial))

  handle('rec:stop', async (_e, serial) => {
    const r = await adb.recordStop(serial)
    const dir = path.join(app.getPath('downloads'), 'ADB手机管家-录屏')
    fs.mkdirSync(dir, { recursive: true })
    const name = '录屏-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '.mp4'
    const local = path.join(dir, name)
    const pull = await adb.run(['-s', serial, 'pull', r.remote, local], { timeout: 300000 })
    await adb.shell(serial, `rm -f ${r.remote}`)
    if (!pull.ok) throw new Error('拉回录屏失败：' + ((pull.stderr || '').trim() || '设备上没有文件'))
    const size = fs.existsSync(local) ? fs.statSync(local).size : 0
    return { ...r, local, dir, size, name }
  })

  // ---------------------------------------------------------- Monkey 压测
  handle('test:monkey', async (_e, serial, opts) => {
    const r = await adb.monkeyRun(serial, opts || {})
    const dir = path.join(app.getPath('downloads'), 'ADB手机管家-压测')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `monkey-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}.log`)
    fs.writeFileSync(file, r.text || '', 'utf8')
    return { ...r, logPath: file, dir }
  })

  handle('test:monkeyStop', async (_e, serial) => {
    const r = await adb.shell(serial, 'pkill -f "monkey" 2>/dev/null; pkill -f "com.android.commands.monkey" 2>/dev/null; true', {
      timeout: 10000
    })
    return { ok: r.ok }
  })

  // ---------------------------------------------------------- UI 层级
  handle('ui:dump', async (_e, serial) => adb.uiDump(serial))

  // ---------------------------------------------------------- 存储 / 电池 / 开关
  handle('store:top', async (_e, serial, dir, limit) => adb.storageTop(serial, dir, limit))

  handle('batt:detail', async (_e, serial) => adb.batteryDetail(serial))

  handle('toggles:get', async (_e, serial) => adb.togglesGet(serial))

  handle('toggles:set', async (_e, serial, key, on) => adb.toggleSet(serial, key, on))

  handle('screen:offTimeout', async (_e, serial, ms) => adb.screenOffTimeout(serial, ms))

  // ---------------------------------------------------------- 文件预览
  handle('file:preview', async (_e, serial, remote) => {
    if (!/\.apk$/i.test(remote)) return adb.previewFile(serial, remote)
    // APK：拉到临时文件交给 aapt2 读元信息
    const aapt = appmeta.getAapt()
    const tmp = path.join(app.getPath('temp'), 'adbtool-preview-' + Date.now() + '.apk')
    const pull = await adb.run(['-s', serial, 'pull', remote, tmp], { timeout: 180000 })
    if (!pull.ok) throw new Error('APK 拉取失败：' + (pull.stderr || '').trim())
    let badging = ''
    if (aapt && fs.existsSync(aapt)) {
      try {
        const { execFileSync } = require('child_process')
        badging = execFileSync(aapt, ['dump', 'badging', tmp], { encoding: 'utf8', timeout: 60000, windowsHide: true })
      } catch (e) {
        badging = 'aapt2 解析失败：' + (e.message || '')
      }
    } else {
      badging = '没有 aapt2，无法解析 APK 元信息'
    }
    const size = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    return { kind: 'apk', name: path.basename(remote), size, badging: badging.slice(0, 20000) }
  })

  // ---------------------------------------------------------- 报告导出
  handle('report:html', async (_e, serial) => {
    const { html, stamp } = await adb.fullReport(serial)
    const dir = path.join(app.getPath('downloads'), 'ADB手机管家-报告')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `测试报告-${String(stamp).replace(/[:/\s]/g, '-')}.html`)
    fs.writeFileSync(file, html, 'utf8')
    return { path: file, dir }
  })

  handle('report:csv', async (_e, serial) => {
    const { csv, count } = await adb.appCsv(serial)
    const dir = path.join(app.getPath('downloads'), 'ADB手机管家-报告')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `应用清单-${new Date().toISOString().slice(0, 10)}.csv`)
    fs.writeFileSync(file, '\ufeff' + csv, 'utf8')
    return { path: file, dir, count }
  })

  // ---------------------------------------------------------- 模拟器（AVD）
  handle('emu:info', async () => emulator.info())

  handle('emu:pickSdk', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择 Android SDK 根目录',
      properties: ['openDirectory'],
      defaultPath: emulator.sdkPath() || undefined
    })
    if (res.canceled || !res.filePaths.length) return { canceled: true }
    return { canceled: false, ...emulator.setSdkPath(res.filePaths[0]) }
  })

  handle('emu:setSdk', async (_e, p) => emulator.setSdkPath(p))

  handle('emu:list', async () => emulator.list())

  handle('emu:detail', async (_e, name) => emulator.detail(name))

  handle('emu:start', async (_e, name, opts) => emulator.start(name, opts))

  handle('emu:stop', async (_e, name) => emulator.stop(name))

  handle('emu:remove', async (_e, name) => emulator.remove(name))

  handle('emu:saveConfig', async (_e, name, patch) => emulator.saveConfig(name, patch))

  handle('emu:reveal', async (_e, name) => {
    const d = emulator.detail(name)
    if (d.confPath) shell.showItemInFolder(d.confPath)
    else await shell.openPath(d.dir)
    return { dir: d.dir }
  })

  handle('emu:openSdk', async () => {
    const i = emulator.info()
    if (!i.sdkPath) throw new Error('还没选择 Android SDK 根目录')
    await shell.openPath(i.sdkPath)
    return i.sdkPath
  })

  // 顽固模拟器残留：只对「序列号像模拟器 + 状态不健康」的设备生效，正常设备一律拒绝
  handle('emu:residue:probe', async (_e, serial) => emuResidue.probe(serial))
  handle('emu:residue:close', async (_e, serial) => emuResidue.close(serial))
  handle('emu:residue:disconnect', async (_e, serial) => emuResidue.disconnect(serial))
  handle('emu:residue:forceKill', async (_e, serial) => emuResidue.forceKill(serial))
  // 重复 mDNS 连接：只断开带编号的那条，保留同名主连接
  handle('emu:residue:dupProbe', async (_e, serial) => emuResidue.probeDuplicate(serial))
  handle('emu:residue:dupDisconnect', async (_e, serial) => emuResidue.disconnectDuplicate(serial))

  // 新建模拟器：设备定义来自随包 JSON，系统镜像扫本机 SDK
  handle('emu:devices', async () => emulator.devices())
  handle('emu:images', async () => emulator.systemImages())
  handle('emu:create', async (_e, opts) => emulator.createAvd(opts || {}))

  // SDK 组件：自己读仓库 XML 直连下载，不依赖 sdkmanager
  handle('sdk:catalog', async (_e, opts) => sdk.catalog(emulator.sdkPath(), opts || {}))
  handle('sdk:install', async (_e, pkgPath) => sdk.install(pkgPath, emulator.sdkPath()))
  handle('sdk:cancel', async () => sdk.cancel())

  // ---------------------------------------------------------- 杂项
  handle('shell:openPath', async (_e, p) => {
    const r = await shell.openPath(p)
    return r
  })

  handle('shell:showItem', async (_e, p) => {
    shell.showItemInFolder(p)
    return true
  })

  // 托盘：渲染层切换设备后回写当前设备，供托盘菜单打勾
  handle('tray:setCurrent', async (_e, serial) => {
    onTrayCurrent(serial)
    return true
  })

  // 托盘开关：持久化设置 + 主进程即时应用（创建/销毁托盘、切换关闭行为）
  handle('tray:setEnabled', async (_e, enabled) => {
    const v = !!enabled
    store.setSetting('trayEnabled', v)
    onTrayEnabled(v)
    return true
  })

  handle('file:saveText', async (_e, payload = {}) => {
    const res = await dialog.showSaveDialog(win, {
      title: '保存文件',
      defaultPath: path.join(app.getPath('documents'), payload.defaultName || 'output.txt'),
      filters: payload.filters || [
        { name: '文本文件', extensions: ['txt', 'log'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    })
    if (res.canceled || !res.filePath) return { canceled: true }
    fs.writeFileSync(res.filePath, payload.content || '', 'utf8')
    return { canceled: false, path: res.filePath }
  })
}

module.exports = { register, setTrayCurrentHandler, setTrayEnabledHandler }
