'use strict'

const path = require('path')
const fs = require('fs')
const { app, BrowserWindow, Menu, shell } = require('electron')
const adb = require('./adb')
const store = require('./store')
const ipc = require('./ipc')
const appmeta = require('./appmeta')
const scrcpy = require('./scrcpy')
const tray = require('./tray')
const devReload = require('./devReload')
const globalHotkey = require('./globalHotkey')

let win = null
let pollTimer = null
let lastSig = ''
let isQuitting = false // 只有走「退出」/before-quit 才真正关窗口，否则点关闭按钮只隐藏到托盘
let trayDevices = [] // 最近一次轮询的设备快照，供托盘菜单用
let trayCurrent = '' // 当前选中的设备串口，供托盘菜单打勾用

// 单实例：重复启动就聚焦已有窗口
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showWindow()
  })
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.chris.adbmanager')
}

// 程序图标：打包后走 extraResources 里的 icon.png，开发时取仓库 resources 下那张
function appIcon() {
  const cands = []
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'icon.png'))
  cands.push(path.join(__dirname, '..', '..', 'resources', 'icon.png'))
  for (const p of cands) {
    try {
      if (fs.existsSync(p)) return p
    } catch {
      /* ignore */
    }
  }
  return undefined
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1080,
    minHeight: 660,
    backgroundColor: '#0d1017',
    title: 'ADB 手机管家',
    icon: appIcon(),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'))

  win.once('ready-to-show', () => win.show())

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  // 渲染进程日志/异常转发到主进程 stdout，便于排查
  win.webContents.on('console-message', (...args) => {
    if (args.length === 1 && args[0] && typeof args[0] === 'object') {
      const e = args[0]
      console.log(`[renderer:${e.level}] ${e.message} (${e.sourceId || ''}:${e.lineNumber || 0})`)
    } else {
      const [, level, message, line, sourceId] = args
      console.log(`[renderer:${level}] ${message} (${sourceId || ''}:${line || 0})`)
    }
  })

  win.webContents.on('did-fail-load', (_e, code, desc) => {
    console.log('[did-fail-load]', code, desc)
  })

  // 托盘启用时：点关闭或最小化按钮都只隐藏到托盘，真正退出由托盘「退出」/before-quit 触发
  // 托盘禁用时：点关闭按钮正常关闭窗口 → window-all-closed → 退出程序；最小化仍回到任务栏
  win.on('close', (e) => {
    if (isQuitting) return
    if (!trayEnabled()) return
    e.preventDefault()
    win.hide()
  })

  win.on('minimize', (e) => {
    if (isQuitting) return
    if (!trayEnabled()) return
    e.preventDefault()
    win.hide()
  })
  // 这里只是隐藏、并未真正 minimize；双击托盘或再次启动会由 showWindow 恢复

  win.on('closed', () => {
    win = null
  })
}

// ------------------------------------------------------------ 托盘桥接
function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

function showWindow() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
  } else if (!isQuitting) {
    createWindow()
  }
}

function quitApp() {
  if (isQuitting) return
  isQuitting = true
  tray.destroy()
  app.quit()
}

function trayEnabled() {
  return store.get().settings.trayEnabled !== false
}

function setupTray() {
  tray.create({
    devices: () => trayDevices,
    current: () => trayCurrent,
    onShow: showWindow,
    onSettings: () => {
      showWindow()
      sendToRenderer('tray:openSettings')
    },
    onSelectDevice: (serial) => sendToRenderer('tray:selectDevice', { serial }),
    onQuit: quitApp
  })
}

// 设置里切换托盘开关：即时创建/销毁图标。禁用时若窗口正隐藏（托盘里），先显示出来，避免程序"消失"
function applyTrayEnabled(enabled) {
  if (enabled) {
    setupTray()
  } else {
    tray.destroy()
    if (win && !win.isDestroyed() && !win.isVisible()) showWindow()
  }
}

function setTrayCurrent(serial) {
  trayCurrent = serial || ''
  tray.refreshMenu()
}

// ------------------------------------------------------------ 全局快捷键动作
// 显示/隐藏窗口切换：窗口可见且聚焦就藏回托盘，否则唤回（托盘禁用时隐藏即等于退出，不做隐藏）
function toggleWindow() {
  if (!trayEnabled()) {
    showWindow()
    return
  }
  if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) win.hide()
  else showWindow()
}

// 后台截图：用当前选中设备，存到截图目录，结果用通知告知（窗口不用显示）
async function captureInBackground() {
  const serial = trayCurrent
  if (!serial) {
    notify('还没有选中设备，无法截图', 'error')
    return
  }
  try {
    const cfg = store.get().settings || {}
    const dir = cfg.shotDir || path.join(app.getPath('pictures'), 'ADB手机管家')
    fs.mkdirSync(dir, { recursive: true })
    const buf = await adb.screenshot(serial)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const file = path.join(dir, `${serial.replace(/[.:]/g, '_')}_${stamp}.png`)
    fs.writeFileSync(file, buf)
    notify(`截图已保存：${path.basename(file)}`, 'success')
  } catch (e) {
    notify('截图失败：' + (e && e.message ? e.message : String(e)), 'error')
  }
}

function refreshDevicesHotkey() {
  pollDevices(true)
  notify('设备列表已刷新', 'success')
}

// ------------------------------------------------------------ 设备轮询
async function pollDevices(force = false) {
  try {
    const { devices } = await adb.listDevices()
    const sig = devices.map((d) => `${d.serial}|${d.state}|${d.model}`).join(';')
    if (force || sig !== lastSig) {
      lastSig = sig
      trayDevices = devices
      tray.refreshMenu()
      if (win && !win.isDestroyed()) win.webContents.send('devices:changed', devices)
    }
    maintainReconnect(devices)
  } catch {
    /* adb 未就绪时静默失败，下一轮再试 */
  }
}

// ------------------------------------------------------------ 断线自动重连（退避）
// 1s → 2s → 5s → 10s → 20s → 30s（封顶），连上就停

const RETRY_DELAYS = [1000, 2000, 5000, 10000, 20000, 30000]
const retryState = new Map() // addr -> { attempt, timer, busy }

function notify(text, type = 'success') {
  if (win && !win.isDestroyed()) win.webContents.send('notify', { text, type })
}

function sendRetry(addr, attempt) {
  if (win && !win.isDestroyed()) win.webContents.send('retry:state', { addr, attempt })
}

function addrOf(w) {
  return `${w.host}:${w.port}`
}

function onlineOf(devices, addr) {
  return (devices || []).find((d) => (d.addr === addr || d.serial === addr) && d.state === 'device')
}

function maintainReconnect(devices) {
  const wantReconnect = store.get().settings.autoReconnect !== false
  for (const w of store.listWireless()) {
    const addr = addrOf(w)
    // 注意：必须把新建的状态写回 map，否则每轮轮询都会新建一个状态对象，
    // 旧的 timer 又还在跑，退避次数永远归零，会退化成无限快速重连
    const st = retryState.get(addr) || { attempt: 0, timer: null, busy: false }
    retryState.set(addr, st)
    if (onlineOf(devices, addr)) {
      if (st.timer) {
        clearTimeout(st.timer)
        st.timer = null
      }
      if (st.attempt) {
        st.attempt = 0
        sendRetry(addr, 0)
      }
      continue
    }
    if (!wantReconnect || !w.autoReconnect || st.busy || st.timer) continue
    scheduleRetry(w, st)
  }
}

function scheduleRetry(w, st) {
  const addr = addrOf(w)
  const wait = RETRY_DELAYS[Math.min(Math.max(st.attempt, 0), RETRY_DELAYS.length - 1)]
  st.timer = setTimeout(async () => {
    st.timer = null
    st.busy = true
    st.attempt++
    retryState.set(addr, st)
    sendRetry(addr, st.attempt)
    let r
    try {
      r = await adb.connect(w.host, w.port)
    } catch (e) {
      r = { success: false, reason: e.message || '连接异常' }
    }
    st.busy = false
    // 只记第一次失败和成功，避免每轮重试都把连接历史刷满
    if (r.success || st.attempt === 1) {
      store.addHistory({ host: w.host, port: w.port, target: addr, success: r.success, reason: r.reason, label: w.label })
    }
    if (r.success) {
      st.attempt = 0
      sendRetry(addr, 0)
      notify(`已自动重连 ${w.label || addr}`, 'success')
      pollDevices(true)
    } else {
      retryState.set(addr, st)
      scheduleRetry(w, st)
    }
  }, wait)
  retryState.set(addr, st)
}

// 启动时的一次性重连（不等 1s 退避，直接试一遍）
async function autoReconnect() {
  const list = store.listWireless().filter((w) => w.autoReconnect)
  for (const w of list) {
    try {
      const r = await adb.connect(w.host, w.port)
      store.addHistory({ host: w.host, port: w.port, target: addrOf(w), success: r.success, reason: r.reason, label: w.label })
      if (r.success) notify(`已自动重连 ${w.label || addrOf(w)}`, 'success')
    } catch {
      /* 单台失败不影响其他 */
    }
  }
  pollDevices(true)
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null)
  const cfg = store.load()
  adb.init(cfg.adbPath)
  appmeta.init({
    cacheDir: path.join(app.getPath('userData'), 'app-cache'),
    aapt: (cfg.settings && cfg.settings.aaptPath) || ''
  })
  try {
    await adb.startServer()
  } catch {
    /* ignore */
  }

  createWindow()
  ipc.register(win)
  ipc.setTrayCurrentHandler(setTrayCurrent)
  ipc.setTrayEnabledHandler(applyTrayEnabled)
  if (trayEnabled()) setupTray()

  // 全局快捷键：托盘后台也能唤起窗口/截图/刷新，绑定与开关读持久化设置
  globalHotkey.setHandlers({
    show: toggleWindow,
    capture: captureInBackground,
    refresh: refreshDevicesHotkey
  })
  globalHotkey.start()

  // 提前把 scrcpy 嵌入助手编译起来（首次约 4~5 秒），别等到点投屏时才卡
  if (process.platform === 'win32') {
    require('./scrcpyWin').warm()
  }

  // 等界面准备好再推第一批数据
  win.webContents.once('did-finish-load', async () => {
    pollDevices(true)
    setTimeout(() => autoReconnect(), 600)
  })

  pollTimer = setInterval(() => pollDevices(false), 2000)

  // 开发版热重载：renderer 改动刷新页面，main/preload 改动重启进程；打包版与自检模式自动不启用
  devReload.start({ getWindow: () => win })

  if (process.env.ADBTOOL_SMOKE === '1') runSmoke()
  if (process.env.ADBTOOL_SELFTEST === '1') runSelfTest()
  if (process.env.ADBTOOL_EMUCHECK === '1') runEmuCheck()
  if (process.env.ADBTOOL_FSCHECK === '1') runFsCheck()
  app.on('activate', () => {
    if (isQuitting) return
    // 窗口只是隐藏到托盘时，激活应把它显示出来；确实没有窗口了才新建
    if (win && !win.isDestroyed()) showWindow()
    else if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// 窗口被关闭（托盘退出 / 系统关机等）时走这里：清定时器、销毁托盘、结束进程
app.on('window-all-closed', () => {
  if (pollTimer) clearInterval(pollTimer)
  tray.destroy()
  adb.killAll()
  if (!isQuitting) {
    isQuitting = true
    app.quit()
  }
})

// before-quit 是「最终退出」的唯一入口：设置标志让 close 拦截放行，并清理托盘
app.on('before-quit', () => {
  isQuitting = true
  if (pollTimer) clearInterval(pollTimer)
  devReload.stop()
  globalHotkey.stop()
  tray.destroy()
  // 嵌入的 scrcpy 是主窗口的子窗口，不主动结束会留一个没有窗口的进程
  try {
    scrcpy.stop()
  } catch {
    /* ignore */
  }
  adb.killAll()
})

// ------------------------------------------------------------ 定向自检（ADBTOOL_SELFTEST=1）
// 只跑投屏 / 录屏 / 压测 / UI 层级 / 存储 / 电池 / 开关 / 报告这几条新链路，约 1 分钟，不截图
async function runSelfTest() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const logFile = path.join(app.getPath('temp'), 'adbtool-selftest.log')
  try {
    fs.writeFileSync(logFile, '')
  } catch {
    /* ignore */
  }
  const say = (k, v) => {
    const line = k + '=' + (typeof v === 'string' ? v : JSON.stringify(v))
    try {
      fs.appendFileSync(logFile, line + '\n')
    } catch {
      /* ignore */
    }
    try {
      console.log(line)
    } catch {
      /* ignore */
    }
  }
  const exec = (js) => win.webContents.executeJavaScript(js, true)
  const snap = async (name) => {
    const img = await win.webContents.capturePage()
    const f = path.join(app.getPath('temp'), 'adbtool-st-' + name + '.png')
    fs.writeFileSync(f, img.toPNG())
    return f
  }
  try {
    win.webContents.on('render-process-gone', (_e, d) => say('ST_RENDER_GONE', d && d.reason))
    win.webContents.on('console-message', (_e, lvl, msg) => {
      if (lvl >= 2) say('ST_CONSOLE', msg)
    })
    await sleep(2600)
    await win.showInactive()

    const n = await exec('state.devices.length')
    say('ST_DEVICES', n)
    if (!n) {
      say('ST_DONE', '无设备')
      await sleep(300)
      return app.quit()
    }

    // 左侧栏：默认折叠态 + 标题图标 + 设备区右键菜单
    say(
      'ST_WIFI_FOLD',
      await exec(
        "({ total: state.devices.length, listed: document.querySelectorAll('#deviceList .dev-item').length, ghost: document.querySelectorAll('#devGhost:not(.hidden)').length, collapsed: document.querySelector('#wifiCard').classList.contains('collapsed'), chip: document.querySelectorAll('#wifiCard .chip-status').length, ico: document.querySelectorAll('#wifiCard .card-ico, #devCard .card-ico').length, pill: document.querySelector('#devCount').textContent })"
      )
    )
    say(
      'ST_SIDE_BOX',
      await exec(
        "(function(){const c=document.querySelector('#devCard').getBoundingClientRect();const s=document.querySelector('.side-scroll').getBoundingClientRect();const g=document.querySelector('#devGhost');return {cardBottom:Math.round(c.bottom),scrollBottom:Math.round(s.bottom),ghostText:g&&!g.classList.contains('hidden')?g.textContent.trim():''}})()"
      )
    )
    say('ST_SHOT_SIDEBAR', await snap('sidebar'))
    say(
      'ST_DEV_MENU',
      await exec(
        "(function(){window.removeEventListener('blur',hideMenu);const c=document.querySelector('#devCard');c.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:260,clientY:520}));const m=document.querySelector('.ctx-menu');return m?m.querySelectorAll('button').length+'|'+Array.from(m.querySelectorAll('button')).map(b=>b.textContent).join(','):'no-menu'})()"
      )
    )
    say('ST_SHOT_DEVMENU', await snap('devmenu'))
    await exec("hideMenu(); window.addEventListener('blur', hideMenu)")

    // 设备行右键：残留模拟器才有清理三项；正常设备不能出现（防止误伤正常连接）
    const rowMenuRes = await exec(
      `(function(){
        window.removeEventListener('blur', hideMenu)
        const open = (el) => {
          hideMenu()
          const r = el.getBoundingClientRect()
          el.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, clientX:r.left+40, clientY:r.top+10 }))
          const m = document.querySelector('.ctx-menu')
          const items = m ? Array.from(m.querySelectorAll('button')).map(b=>b.textContent) : []
          hideMenu()
          return items
        }
        // 用一份临时数据验菜单归属，不动真实设备
        const backup = state.devices.slice()
        const oldCur = state.current
        state.devices = [
          { serial: 'emulator-5554', state: 'offline', model: 'residue-emulator', addr: '' },
          { serial: '192.0.2.10:5555', state: 'device', model: 'normal-phone', addr: '192.0.2.10:5555', wireless: true }
        ]
        state.current = '192.0.2.10:5555'
        renderDevices()
        const rows = Array.from(document.querySelectorAll('#deviceList .dev-item'))
        const bySerial = (s) => rows.find(x => x.dataset.serial === s)
        const resRow = bySerial('emulator-5554')
        const normalRow = bySerial('192.0.2.10:5555')
        const residue = resRow ? open(resRow) : []
        const normal = normalRow ? open(normalRow) : []
        const badge = document.querySelectorAll('#deviceList .dbadge-residue').length
        state.devices = backup
        state.current = oldCur
        renderDevices()
        window.addEventListener('blur', hideMenu)
        const has = (arr, s) => arr.some(x => x.indexOf(s) >= 0)
        return {
          residue, normal, badge,
          residueOk: ['关闭残留模拟器','断开 adb 连接','强制结束模拟器进程'].every(s => has(residue, s)),
          normalOk: !['关闭残留模拟器','断开 adb 连接','强制结束模拟器进程'].some(s => has(normal, s))
        }
      })()`
    )
    say('ST_RESIDUE_ROW_MENU', rowMenuRes)
    say('ST_RESIDUE_ROW_MENU_OK', !!(rowMenuRes && rowMenuRes.residueOk && rowMenuRes.normalOk && rowMenuRes.badge === 1))
    // 后端守卫：正常设备 / 假串口都必须被拒绝，不能真的执行清理
    const residueGuard = await exec(
      `(async function(){
        // 用绝不存在的串口验证守卫；正常设备与假串口都必须被拒绝，不能真的动进程
        const serials = ['192.0.2.10:5555', 'selftest-no-such-device']
        const out = []
        for (const s of serials) {
          const r = await api.emu.residue.forceKill(s)
          out.push({ serial: s, ok: r.ok, err: r.error || '' })
        }
        return out
      })()`
    )
    say('ST_RESIDUE_GUARD', residueGuard)
    say('ST_RESIDUE_GUARD_OK', !!(residueGuard && residueGuard.length === 2 && residueGuard.every((x) => x.ok === false)))

    // 重复 mDNS：带 (2) 编号的那条才有「断开这条重复连接」，主连接/正常设备不能出现
    const dupRowMenu = await exec(
      `(function(){
        window.removeEventListener('blur', hideMenu)
        const open = (el) => {
          hideMenu()
          const r = el.getBoundingClientRect()
          el.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, clientX:r.left+40, clientY:r.top+10 }))
          const m = document.querySelector('.ctx-menu')
          const items = m ? Array.from(m.querySelectorAll('button')).map(b=>b.textContent) : []
          hideMenu()
          return items
        }
        const backup = state.devices.slice()
        const oldCur = state.current
        const mainS = 'adb-selftest-dupe._adb-tls-connect._tcp'
        const dupS = 'adb-selftest-dupe (2)._adb-tls-connect._tcp'
        state.devices = [
          { serial: mainS, state: 'device', model: 'dup-main', addr: '', wireless: true },
          { serial: dupS, state: 'device', model: 'dup-two', addr: '', wireless: true },
          { serial: '192.0.2.11:5555', state: 'device', model: 'normal-phone', addr: '192.0.2.11:5555', wireless: true }
        ]
        state.current = mainS
        renderDevices()
        const rows = Array.from(document.querySelectorAll('#deviceList .dev-item'))
        const bySerial = (s) => rows.find(x => x.dataset.serial === s)
        const dupRow = bySerial(dupS)
        const mainRow = bySerial(mainS)
        const normalRow = bySerial('192.0.2.11:5555')
        const dup = dupRow ? open(dupRow) : []
        const main = mainRow ? open(mainRow) : []
        const normal = normalRow ? open(normalRow) : []
        const badge = document.querySelectorAll('#deviceList .dbadge-dup').length
        state.devices = backup
        state.current = oldCur
        renderDevices()
        window.addEventListener('blur', hideMenu)
        const has = (arr, s) => arr.some(x => x.indexOf(s) >= 0)
        return {
          dup, main, normal, badge,
          dupOk: has(dup, '断开这条重复连接'),
          mainOk: !has(main, '断开这条重复连接'),
          normalOk: !has(normal, '断开这条重复连接')
        }
      })()`
    )
    say('ST_DUP_ROW_MENU', dupRowMenu)
    say('ST_DUP_ROW_MENU_OK', !!(dupRowMenu && dupRowMenu.dupOk && dupRowMenu.mainOk && dupRowMenu.normalOk && dupRowMenu.badge === 1))
    // 后端守卫：假串口必须被拒绝，不能真的断开任何连接
    const dupGuard = await exec(
      `(async function(){
        const r = await api.emu.residue.dupDisconnect('adb-selftest-no-such (2)._adb-tls-connect._tcp')
        return { ok: r.ok, err: r.error || '' }
      })()`
    )
    say('ST_DUP_GUARD', dupGuard)
    say('ST_DUP_GUARD_OK', !!(dupGuard && dupGuard.ok === false))

    // 投屏：取一帧 + 连续 4 秒 + 一次点击

    await exec("switchTab('mirror')")
    await sleep(400)
    say('ST_MIRROR_SIZE', await exec('JSON.stringify(state.current ? 1 : 0)'))
    const race = (p, ms, tag) => Promise.race([p, sleep(ms).then(() => 'TIMEOUT:' + tag)])
    say('ST_SIZE_ASYNC', await race(exec("(async () => { const r = await api.mirror.size(state.current); return r.ok ? 'ok' : 'ERR:' + r.error })()"), 20000, 'size'))
    const oneFrame = await race(
      exec(
        "(async () => { const r = await api.mirror.frame(state.current); return r.ok ? r.data.bytes + 'B/' + r.data.ms + 'ms/' + (r.data.url || '').slice(0, 8) : 'ERR:' + r.error })()"
      ),
      20000,
      'frame'
    )
    say('ST_FRAME', oneFrame)
    await exec('mirrorStart()')
    await sleep(4200)
    say(
      'ST_MIRROR',
      await exec(
        "({ stat: document.querySelector('#mvStat').textContent, img: (document.querySelector('#mirrorImg').src || '').length, empty: document.querySelector('#mirrorEmpty').classList.contains('hidden') })"
      )
    )
    const s = await exec('JSON.stringify(mirror.size || null)')
    say('ST_MIRROR_WH', s)
    say('ST_SHOT_MIRROR', await snap('mirror'))
    const tap = await exec(
      "(async () => { const sz = mirror.size || {w:100,h:200}; const r = await api.mirror.tap(state.current, Math.round(sz.w/2), Math.round(sz.h/2)); return r.ok ? 'ok' : 'ERR:'+r.error })()"
    )
    say('ST_TAP', tap)
    const key = await exec(
      "(async () => { const r = await api.mirror.key(state.current, 'back'); return r.ok ? 'ok' : 'ERR:'+r.error })()"
    )
    say('ST_KEY', key)
    await exec('mirrorStop("自检")')

    // 录屏：录 3 秒后停
    const recStart = await exec(
      "(async () => { const r = await api.rec.start(state.current, { timeLimit: 10, bitrate: 2000000 }); return r.ok ? r.data : 'ERR:' + r.error })()"
    )
    say('ST_REC_START', recStart)
    await sleep(3200)
    const recStop = await exec(
      "(async () => { const r = await api.rec.stop(state.current); return r.ok ? { secs: r.data.secs, size: r.data.size, local: r.data.local } : 'ERR:' + r.error })()"
    )
    say('ST_REC_STOP', recStop)

    // 压测：30 个事件
    const mk = await exec(
      "(async () => { const r = await api.monkey.run(state.current, { events: 30, throttle: 120 }); return r.ok ? { injected: r.data.injected, finished: r.data.finished, crashes: r.data.crashes.length } : 'ERR:' + r.error })()"
    )
    say('ST_MONKEY', mk)

    // UI 层级
    const ui = await exec(
      "(async () => { const r = await api.ui.dump(state.current); return r.ok ? { total: r.data.total, first: (r.data.nodes[0]||{}).cls || '' } : 'ERR:' + r.error })()"
    )
    say('ST_UI', ui)

    // 存储 / 电池 / 开关
    say(
      'ST_STORE',
      await exec(
        "(async () => { const r = await api.store.top(state.current, '/sdcard', 5); return r.ok ? { rows: r.data.rows.length, top: r.data.rows[0] && r.data.rows[0].name } : 'ERR:' + r.error })()"
      )
    )
    say(
      'ST_BATT',
      await exec(
        '(async () => { const r = await api.batt.detail(state.current); return r.ok ? { level: r.data.level, t: r.data.temperatureC, cycle: r.data.cycleCount } : "ERR:" + r.error })()'
      )
    )
    say(
      'ST_TOGGLES',
      await exec(
        '(async () => { const r = await api.toggles.get(state.current); return r.ok ? Object.keys(r.data).map(k => k + ":" + (r.data[k].on ? 1 : 0)).join(",") : "ERR:" + r.error })()'
      )
    )
    say(
      'ST_REPORT_HTML',
      await exec(
        '(async () => { const r = await api.report.html(state.current); return r.ok ? r.data.path : "ERR:" + r.error })()'
      )
    )
    say(
      'ST_REPORT_CSV',
      await exec(
        '(async () => { const r = await api.report.csv(state.current); return r.ok ? r.data.count + "|" + r.data.path : "ERR:" + r.error })()'
      )
    )

    // 文件预览：拿 /sdcard 下第一张图片试（没有就跳过）
    const pv = await exec(
      `(async () => {
        const r = await api.fs.list(state.current, '/sdcard/DCIM')
        if (!r.ok) return 'no-dcim'
        const files = []
        const walk = async (dir, depth) => {
          if (depth > 2) return
          const l = await api.fs.list(state.current, dir)
          if (!l.ok) return
          for (const e of l.data.entries || []) {
            if (e.dir) await walk(e.path, depth + 1)
            else if (/\\.(png|jpe?g)$/i.test(e.name) && files.length < 1) files.push(e)
          }
        }
        await walk('/sdcard/DCIM', 0)
        if (!files.length) return 'no-image'
        const p = await api.preview.file(state.current, files[0].path)
        return p.ok ? { kind: p.data.kind, name: p.data.name, bytes: (p.data.dataUrl || '').length } : 'ERR:' + p.error
      })()`
    )
    say('ST_PREVIEW', pv)

    // 工具页 DOM 是否都渲染出来
    await exec("switchTab('tools')")
    await sleep(2600)
    say(
      'ST_TOOLS_DOM',
      await exec(
        "({ tg: document.querySelectorAll('#tgGrid .tg').length, batt: document.querySelectorAll('#btOut b').length, panels: document.querySelectorAll('#pane-tools .panel').length })"
      )
    )
    say('ST_BATT_BOX', await exec("(function(){const o=document.querySelector('#btOut');const p=o.closest('.panel');const cs=getComputedStyle(o);const ps=getComputedStyle(p);const last=o.lastElementChild;return {rows:o.children.length,oH:Math.round(o.getBoundingClientRect().height),oTop:Math.round(o.getBoundingClientRect().top),lastBottom:Math.round(last.getBoundingClientRect().bottom),pH:Math.round(p.getBoundingClientRect().height),pBottom:Math.round(p.getBoundingClientRect().bottom),of:ps.overflow,oOf:cs.overflow,disp:ps.display,lh:cs.lineHeight}})()"))
    say('ST_SHOT_TOOLS', await snap('tools'))
    if (process.env.ADBTOOL_CLEAN === '1') say('ST_CLEAN', await exec("(async () => { await cleanGhosts(); return 'listed=' + document.querySelectorAll('#deviceList .dev-item').length + ' total=' + state.devices.length })()"))
    say('ST_DONE', 'ok')
  } catch (e) {
    say('ST_ERR', (e && e.message) || String(e))
  }
  await sleep(400)
  app.quit()
}

// ------------------------------------------------------------ 模拟器页自检（ADBTOOL_EMUCHECK=1）
// 只验「模拟器」标签页：SDK 是否识别、AVD 列表是否渲染、右键菜单项是否齐，约 10 秒
async function runEmuCheck() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const logFile = path.join(app.getPath('temp'), 'adbtool-emucheck.log')
  try {
    fs.writeFileSync(logFile, '')
  } catch {
    /* ignore */
  }
  const say = (k, v) => {
    const line = k + '=' + (typeof v === 'string' ? v : JSON.stringify(v))
    try {
      fs.appendFileSync(logFile, line + '\n')
    } catch {
      /* ignore */
    }
    try {
      console.log(line)
    } catch {
      /* ignore */
    }
  }
  const exec = (js) => win.webContents.executeJavaScript(js, true)
  try {
    await sleep(2600)
    await win.showInactive()
    say('EMU_TABS', await exec("document.querySelectorAll('#tabs .tab').length"))
    await exec("switchTab('emus')")
    await sleep(1800)
    say(
      'EMU_LIST',
      await exec(
        "({ items: document.querySelectorAll('#emuList .emu-item').length, count: document.querySelector('#emuCount').textContent, sdk: document.querySelector('#emuSdk').value, where: document.querySelector('#emuWhere').textContent, running: document.querySelectorAll('#emuList .emu-item.running').length, headless: document.querySelector('#emuHeadless') ? document.querySelector('#emuHeadless').checked : 'no-el', paneHidden: document.querySelector('#devicePane').classList.contains('hidden'), mainHidden: document.querySelector('#mainEmpty').classList.contains('hidden'), devs: state.devices.length })"
      )
    )
    const menu = await exec(
      "(function(){const el=document.querySelector('#emuList .emu-item');if(!el)return 'no-item';el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:320,clientY:260}));const m=document.querySelector('.ctx-menu');return m?Array.from(m.querySelectorAll('button')).map(b=>b.textContent+(b.disabled?'(禁用)':'')).join(','):'no-menu'})()"
    )
    say('EMU_MENU', menu)
    await exec("hideMenu()")
    // 定向验证「后台启动 → 自动切投屏页」：ADBTOOL_EMUBOOT=1 时真点一次启动，最多等 150 秒
    if (process.env.ADBTOOL_EMUBOOT === '1') {
      const clicked = await exec(
        "(function(){const el=document.querySelector('#emuList .emu-item:not(.running)');if(!el)return 'no-idle-item';el.querySelector('button[data-act=toggle]').click();return el.dataset.name})()"
      )
      say('EMU_BOOT_CLICK', clicked)
      await sleep(400)
      // 先切回模拟器页，拍一张「启动中…」的界面
      await exec("switchTab('emus')")
      await sleep(300)
      const pendShot = await exec(
        "(function(){const el=document.querySelector('#emuList .emu-item');const b=el.querySelector('button[data-act=toggle]');return {btn:b.textContent.trim(), disabled:b.disabled, state:el.querySelector('.dstate').textContent.trim(), cls:el.querySelector('.dstate').className}})()"
      )
      const pendPng = await win.webContents.capturePage()
      const pendPath = path.join(app.getPath('temp'), 'adbtool-st-emu-pending.png')
      fs.writeFileSync(pendPath, pendPng.toPNG())
      say('EMU_BOOT_PENDING', pendShot)
      say('EMU_BOOT_PENDING_SHOT', pendPath)
      let seen = null
      for (let i = 0; i < 50; i++) {
        await sleep(3000)
        seen = await exec(
          "({tab: state.tab, devs: state.devices.map(d=>d.serial+':'+d.state), img: document.querySelector('#mirrorImg') ? !document.querySelector('#mirrorImg').classList.contains('hidden') : 'no-img', src: (document.querySelector('#mirrorImg')||{}).src ? String(document.querySelector('#mirrorImg').src).slice(-46) : ''})"
        )
        if (seen.tab === 'mirror' && seen.img === true) break
      }
      say('EMU_BOOT_RESULT', seen)
      await sleep(14000)
      say(
        'EMU_BOOT_AFTER',
        await exec(
          "({tab: state.tab, on: mirror.on, fps: mirror.fps, img: !document.querySelector('#mirrorImg').classList.contains('hidden'), empty: !document.querySelector('#mirrorEmpty').classList.contains('hidden'), stat: document.querySelector('#mvStat') ? document.querySelector('#mvStat').textContent : '', log: Array.from(document.querySelectorAll('#mvLog div')).map(d=>d.textContent).slice(-4)})"
        )
      )
      const shot2 = await win.webContents.capturePage()
      const p2 = path.join(app.getPath('temp'), 'adbtool-st-emu-mirror.png')
      fs.writeFileSync(p2, shot2.toPNG())
      say('EMU_BOOT_SHOT', p2)
      // 停止也要有「停止中…」：点一次停止，读按钮状态，再等列表把 pending 解掉
      await exec("switchTab('emus')")
      await sleep(600)
      say(
        'EMU_STOP_CLICK',
        await exec(
          "(function(){const el=document.querySelector('#emuList .emu-item.running');if(!el)return 'no-running-item';el.querySelector('button[data-act=toggle]').click();return el.dataset.name})()"
        )
      )
      await sleep(400)
      say(
        'EMU_STOP_PENDING',
        await exec(
          "(function(){const el=document.querySelector('#emuList .emu-item');const b=el.querySelector('button[data-act=toggle]');return {btn:b.textContent.trim(), disabled:b.disabled, state:el.querySelector('.dstate').textContent.trim(), cls:el.querySelector('.dstate').className}})()"
        )
      )
      let settled = null
      for (let i = 0; i < 10; i++) {
        await sleep(2000)
        settled = await exec(
          "(function(){const el=document.querySelector('#emuList .emu-item');const b=el.querySelector('button[data-act=toggle]');return {btn:b.textContent.trim(), disabled:b.disabled, state:el.querySelector('.dstate').textContent.trim(), pending: Object.keys(state.emu.pending).length, running: !!document.querySelector('#emuList .emu-item.running')}})()"
        )
        if (!settled.pending) break
      }
      say('EMU_STOP_SETTLED', settled)
    }
    const wire = await exec(
      "(function(){const b=document.querySelector('#btnOpenEmus');const c=document.querySelector('#emuList');c.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:600}));const m=document.querySelector('.ctx-menu');return {btn:!!b,items:m?m.querySelectorAll('button').length:0}})()"
    )
    say('EMU_PANEL_MENU', wire)
    await exec("hideMenu()")
    const img = await win.webContents.capturePage()
    const shot = path.join(app.getPath('temp'), 'adbtool-st-emus.png')
    fs.writeFileSync(shot, img.toPNG())
    say('EMU_SHOT', shot)
    say('EMU_DONE', 'ok')
  } catch (e) {
    say('EMU_ERR', (e && e.message) || String(e))
  }
  await sleep(300)
  app.quit()
}

// ------------------------------------------------------------ 文件页自检（ADBTOOL_FSCHECK=1）
// 只验文件页：上传后自动刷新、上传文件名不丢扩展名、本机栏拖到手机栏上传、重命名弹窗，约 30 秒
async function runFsCheck() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const logFile = path.join(app.getPath('temp'), 'adbtool-fscheck.log')
  try {
    fs.writeFileSync(logFile, '')
  } catch {
    /* ignore */
  }
  const say = (k, v) => {
    const line = k + '=' + (typeof v === 'string' ? v : JSON.stringify(v))
    try {
      fs.appendFileSync(logFile, line + '\n')
    } catch {
      /* ignore */
    }
    try {
      console.log(line)
    } catch {
      /* ignore */
    }
  }
  const exec = (js) => win.webContents.executeJavaScript(js, true)
  // 造一个和线上出问题那批同款的超长文件名（原本扩展名就是在这种名字上丢的）
  const work = path.join(app.getPath('temp'), 'adbtool-fscheck')
  const remoteDir = '/sdcard/adbtool-fscheck'
  const longName = 'adb-10ACCM0H81000Q2-sKaKwS__adb-tls-connect__tcp_19990101000000.png'
  const localFile = path.join(work, longName)
  try {
    fs.mkdirSync(work, { recursive: true })
    fs.writeFileSync(localFile, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(1024, 7)]))
  } catch {
    /* ignore */
  }
  try {
    await sleep(2800)
    await win.showInactive()
    await exec("switchTab('files')")
    await sleep(1200)
    const dev = await exec('state.current')
    say('FS_DEVICE', dev || 'none')
    if (!dev) {
      say('FS_DONE', 'no-device')
      await sleep(200)
      return app.quit()
    }
    // 干净的目标目录
    await exec(`api.fs.mkdir(state.current, ${JSON.stringify(remoteDir)})`)
    await exec(`fsLoad(${JSON.stringify(remoteDir)})`)
    await sleep(900)
    say('FS_BEFORE', await exec("state.fs.entries.map(e=>e.name)"))

    // 1) 上传 → 自动刷新手机栏；2) 落盘名字保留扩展名
    await exec(`xfPushToDevice([${JSON.stringify(localFile)}], ${JSON.stringify(remoteDir)})`)
    let listed = null
    for (let i = 0; i < 25; i++) {
      await sleep(1000)
      listed = await exec("({names: state.fs.entries.map(e=>e.name), q: state.xf.map(t=>t.state).join(',')})")
      if (listed.names.length) break
    }
    say('FS_AFTER_PUSH', listed)
    say('FS_NAME_OK', !!(listed && listed.names.includes(longName)))
    const onDev = await adb.run(['-s', dev, 'shell', 'ls', remoteDir])
    say('FS_DEVICE_LS', ((onDev.stdout || '') + (onDev.stderr || '')).trim())

    // 3) 重命名：弹窗出现 → 输入新名 → 确定 → 列表刷新
    await exec(
      "(function(){const row=document.querySelector('#fsList .fs-row');if(!row)return 'no-row';row.click();return row.dataset.name})()"
    )
    // 不要 await：fsRenameSel 要等弹窗确定才 resolve，await 会把自检卡死
    await exec("(function(){ fsRenameSel(); return 'started' })()")
    await sleep(400)
    say('FS_ASK_OPEN', await exec("!document.querySelector('#askBox').classList.contains('hidden')"))
    const renamed = longName.replace('.png', '-rn.png')
    await exec(`document.querySelector('#askInput').value=${JSON.stringify(renamed)};document.querySelector('#askOk').click()`)
    let after = null
    for (let i = 0; i < 12; i++) {
      await sleep(1000)
      after = await exec('state.fs.entries.map(e=>e.name)')
      if (after.includes(renamed)) break
    }
    say('FS_RENAME_RESULT', after)
    say('FS_RENAME_OK', Array.isArray(after) && after.includes(renamed))

    // 4) 本机栏行拖到手机栏 = 上传（合成 dragstart / drop 事件，走真实监听器）
    //    4a 落在空白处 → 当前目录；4b 落在某个目录行上 → 那个子目录
    await exec(`api.fs.mkdir(state.current, ${JSON.stringify(remoteDir + '/sub')})`)
    await exec(`fsLoad(${JSON.stringify(remoteDir)})`)
    await sleep(900)
    const dragOut = await exec(
      `(function(){
        const box = document.querySelector('#lfList')
        box.innerHTML = '<div class="fs-row lf-row" draggable="true" data-name="drag-测试.png">' +
          '<span class="fs-ico">F</span><span class="fs-name">drag-测试.png</span><span class="fs-size">1 KB</span><span class="fs-time"></span></div>'
        state.lf.path = ${JSON.stringify(work)}
        state.lf.entries = [{ name: 'drag-测试.png', dir: false, size: 1000, mtime: '' }]
        const row = box.querySelector('.fs-row')
        const drag = (target) => {
          const dt = new DataTransfer()
          row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
          const payload = dt.getData('${'application/x-adbtool-local'}')
          target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
          target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
          target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
          return payload
        }
        const list = document.querySelector('#fsList')
        const payload1 = drag(list)
        const subRow = Array.from(list.querySelectorAll('.fs-row')).find((el) => el.dataset.name === 'sub')
        const payload2 = subRow ? drag(subRow) : 'no-sub-row'
        return { payload1: payload1, payload2: payload2, subFound: !!subRow }
      })()`
    )
    say('FS_DRAG', dragOut)
    await sleep(800)
    const pendingXf = await exec('api.xf.list()')
    const xfList = pendingXf && Array.isArray(pendingXf.data) ? pendingXf.data : []
    say(
      'FS_DRAG_QUEUE',
      xfList.slice(-2).map((t) => ({ kind: t.kind, name: t.name, remote: t.remote, state: t.state }))
    )
    // 5) 本机栏双击目录进入：连续两次点击同一条（真实监听器里有 400ms 手动双击判定）
    const subDir = path.join(work, 'sub011')
    try {
      fs.mkdirSync(subDir, { recursive: true })
    } catch {
      /* ignore */
    }
    await exec(`document.querySelector('#lfPath').value=${JSON.stringify(work)};lfLoad(${JSON.stringify(work)})`)
    await sleep(800)
    const dblOut = await exec(
      `(function(){
        const pick = () => Array.from(document.querySelectorAll('#lfList .fs-row')).find((r) => r.dataset.name === 'sub011')
        const first = pick()
        if (!first) return { err: 'no-sub-row', names: state.lf.entries.map(e=>e.name) }
        const before = state.lf.path
        first.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        const second = pick()
        if (second) second.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        return { before, clicked: !!second }
      })()`
    )
    await sleep(900)
    const dblPath = await exec('state.lf.path')
    say('LF_DBLCLICK', { out: dblOut, after: dblPath })
    say('LF_DBLCLICK_OK', String(dblPath || '').replace(/\\/g, '/').endsWith('/adbtool-fscheck/sub011'))

    // 6) 悬停缩略图：主进程出小图
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
    const thumbFile = path.join(work, 'thumb-检查.png')
    try {
      fs.writeFileSync(thumbFile, tinyPng)
    } catch {
      /* ignore */
    }
    const thumbRes = await exec(`api.lf.thumb(${JSON.stringify(thumbFile)})`)
    const thumbData = thumbRes && thumbRes.ok ? thumbRes.data : null
    say('LF_THUMB', {
      ok: !!(thumbData && thumbData.dataUrl),
      head: thumbData && thumbData.dataUrl ? thumbData.dataUrl.slice(0, 22) : '',
      error: thumbData ? thumbData.error || '' : ''
    })
    say('LF_THUMB_OK', !!(thumbData && String(thumbData.dataUrl || '').startsWith('data:image/')))

    // 7) 本机删除：文件进回收站，目录拒绝
    const delFile = path.join(work, 'del-检查.txt')
    try {
      fs.writeFileSync(delFile, 'x')
    } catch {
      /* ignore */
    }
    const delRes = await exec(`api.lf.remove([${JSON.stringify(delFile)}, ${JSON.stringify(subDir)}])`)
    const delRows = delRes && delRes.ok ? delRes.data : []
    say('LF_DELETE', delRows)
    say(
      'LF_DELETE_OK',
      delRows.some((x) => x.path === delFile && x.ok) &&
        !fs.existsSync(delFile) &&
        delRows.some((x) => x.path === subDir && !x.ok)
    )

    // 8) 本机常用位置标签：点「下载」应跳到下载目录，并高亮对应标签
    const quick = await exec(
      `(async function(){
        const labels = Array.from(document.querySelectorAll('#lfQuick .chip[data-lf]')).map((b) => b.dataset.lf)
        const btn = document.querySelector('#lfQuick .chip[data-lf="downloads"]')
        if (btn) btn.click()
        await new Promise((r) => setTimeout(r, 900))
        const on = Array.from(document.querySelectorAll('#lfQuick .chip.active')).map((b) => b.dataset.lf)
        return { labels, path: state.lf.path, on, places: state.lfPlaces }
      })()`
    )
    say('LF_QUICK', quick)
    say(
      'LF_QUICK_OK',
      !!(quick && quick.labels.length >= 5 && /downloads$/i.test(String(quick.path || '').replace(/\\/g, '/')) && (quick.on || []).includes('downloads'))
    )

    // 9) 应用列表「⋯」里跟踪性能：跳性能页 + 填包名 + 真的在跟踪
    const appsReady = await exec("(async function(){switchTab('apps');loadApps(false);return 1})()")
    await sleep(2500)
    const track = await exec(
      `(async function(){
        const row = document.querySelector('#appList .app-row')
        if (!row) return { err: 'no-app-row' }
        const pkg = row.dataset.pkg
        const more = row.querySelector('.app-acts button[data-a="more"]')
        more.click()
        const menu = document.querySelector('.ctx-menu')
        const items = menu ? Array.from(menu.querySelectorAll('button')).map((b) => b.textContent) : []
        hideMenu()
        if (!items.includes('跟踪性能（跳到性能页）')) return { err: 'no-track-item', items, pkg }
        await appTrackFrom(pkg)
        const res = {
          pkg,
          tab: state.tab,
          tracking: state.perf.app.running,
          tracked: state.perf.app.pkg,
          input: document.querySelector('#perfPkg').value,
          // 跟踪中：「开始跟踪」必须禁用且文字是「跟踪中…」，「停止」可点
          startDisabled: document.querySelector('#perfAppStart').disabled,
          startText: document.querySelector('#perfAppStart').textContent.trim(),
          stopDisabled: document.querySelector('#perfAppStop').disabled,
          items
        }
        appTrackStop()
        res.afterStartDisabled = document.querySelector('#perfAppStart').disabled
        res.afterStartText = document.querySelector('#perfAppStart').textContent.trim()
        res.afterStopDisabled = document.querySelector('#perfAppStop').disabled
        return res
      })()`
    )
    say('APP_TRACK', track)
    say(
      'APP_TRACK_OK',
      !!(
        track &&
        track.tab === 'perf' &&
        track.tracked === track.pkg &&
        track.input === track.pkg &&
        track.tracking &&
        track.startDisabled &&
        track.startText === '跟踪中…' &&
        track.stopDisabled === false &&
        track.afterStartDisabled === false &&
        track.afterStartText === '开始跟踪' &&
        track.afterStopDisabled === true
      )
    )

    // 9b) 应用列表「⋯」里跟踪日志：跳 Logcat + 填包名 + 只抓该进程
    const logPkg = (track && track.pkg) || ''
    if (logPkg) {
      await exec(`api.apps.action(state.current, ${JSON.stringify(logPkg)}, 'launch')`)
      await sleep(2500)
    }
    const logTrack = await exec(
      `(async function(){
        const pkg = ${JSON.stringify(logPkg)}
        if (!pkg) return { err: 'no-pkg' }
        switchTab('apps')
        const row = document.querySelector('#appList .app-row[data-pkg="' + pkg + '"]')
        if (!row) return { err: 'no-row' }
        const more = row.querySelector('.app-acts button[data-a="more"]')
        more.click()
        const items = Array.from(document.querySelectorAll('.ctx-menu button')).map((b) => b.textContent)
        hideMenu()
        if (!items.includes('跟踪日志（跳到 Logcat）')) return { err: 'no-log-item', items }
        await appLogFrom(pkg)
        await new Promise((r) => setTimeout(r, 2500))
        const res = {
          tab: state.tab,
          pkg,
          input: document.querySelector('#logPkg').value,
          running: state.log.running,
          pid: state.log.pid,
          lines: state.log.raw.length,
          startDisabled: document.querySelector('#btnLogStart').disabled,
          items
        }
        await stopLogcat(true)
        res.afterStartDisabled = document.querySelector('#btnLogStart').disabled
        return res
      })()`
    )
    say('APP_LOG', logTrack)
    say(
      'APP_LOG_OK',
      !!(
        logTrack &&
        logTrack.tab === 'logcat' &&
        logTrack.input === logTrack.pkg &&
        logTrack.running === true &&
        logTrack.pid &&
        logTrack.startDisabled === true &&
        logTrack.afterStartDisabled === false
      )
    )

    // 9c) 应用行右键：与「⋯」同一份管理菜单（右键事件也能开出菜单）
    const rowMenu = await exec(
      `(function(){
        const row = document.querySelector('#appList .app-row')
        if (!row) return { err: 'no-row' }
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 260 }))
        const menu = document.querySelector('.ctx-menu')
        const items = menu ? Array.from(menu.querySelectorAll('button')).map((b) => b.textContent) : []
        hideMenu()
        const more = row.querySelector('.app-acts button[data-a="more"]')
        let itemsMore = []
        if (more) {
          more.click()
          const m2 = document.querySelector('.ctx-menu')
          itemsMore = m2 ? Array.from(m2.querySelectorAll('button')).map((b) => b.textContent) : []
          hideMenu()
        }
        return { items, itemsMore, same: items.join('|') === itemsMore.join('|') }
      })()`
    )
    say('APP_ROW_MENU', rowMenu)
    say(
      'APP_ROW_MENU_OK',
      !!(
        rowMenu &&
        rowMenu.items &&
        rowMenu.items.includes('跟踪性能（跳到性能页）') &&
        rowMenu.items.includes('跟踪日志（跳到 Logcat）') &&
        rowMenu.items.includes('导出 APK') &&
        rowMenu.items.includes('复制包名') &&
        rowMenu.items.includes('卸载') &&
        rowMenu.items.includes('清除数据') &&
        rowMenu.same
      )
    )

    // 9d) 指定包名但应用没在运行：不许退化成抓全部日志，先等；应用起来后自动挂上
    if (logPkg) {
      await adb.run(['-s', dev, 'shell', 'am', 'force-stop', logPkg])
      await sleep(1200)
      const waitLog = await exec(
      `(async function(){
        const pkg = ${JSON.stringify(logPkg)}
        switchTab('logcat')
        document.querySelector('#logPkg').value = pkg
        await startLogcat()
        await new Promise((r) => setTimeout(r, 2500))
        const waiting = {
          running: state.log.running,
          pid: state.log.pid,
          lines: state.log.raw.length,
          stat: document.querySelector('#logStat').textContent
        }
        // 把应用拉起来，看它是不是自动挂上
        await api.apps.action(state.current, pkg, 'launch')
        let after = null
        for (let i = 0; i < 12; i++) {
          await new Promise((r) => setTimeout(r, 1000))
          after = { pid: state.log.pid, lines: state.log.raw.length, stat: document.querySelector('#logStat').textContent }
          if (after.pid && after.lines > 0) break
        }
        await stopLogcat(true)
        return { pkg, waiting, after, stopped: state.log.running }
      })()`
    )
    say('LOG_WAIT', waitLog)
    say(
      'LOG_WAIT_OK',
      !!(
        waitLog &&
        waitLog.waiting.running === true &&
        !waitLog.waiting.pid &&
        waitLog.waiting.lines === 0 &&
        /等待应用启动/.test(waitLog.waiting.stat) &&
        waitLog.after &&
        waitLog.after.pid &&
        waitLog.after.lines > 0 &&
        waitLog.stopped === false
      )
    )
    }

    // 9e) scrcpy：工具栏只剩一个图标按钮，点开右侧抽屉能改参数并落盘（这一步不联网）
    const scCheck = await exec(
      `(async function(){
        const wait = (ms) => new Promise((r) => setTimeout(r, ms))
        switchTab('mirror')
        await wait(500)
        const btn = document.querySelector('#mvScrcpyBtn')
        const oldBtns = !!(document.querySelector('#mvScrcpy') || document.querySelector('#mvScrcpyPick'))
        const hasIcon = !!(btn && btn.querySelector('svg'))
        await openScrcpy()
        await wait(1000)
        const opened = utilOpen()
        const badge = (document.querySelector('.sc-badge') || {}).textContent || ''
        const rows = document.querySelectorAll('#utilBody .set-row').length
        const info = await api.scrcpy.info()
        const sel = document.querySelector('#scMaxFps')
        if (sel) { sel.value = '90'; sel.dispatchEvent(new Event('change', { bubbles: true })) }
        await wait(500)
        const after = await api.scrcpy.info()
        await api.scrcpy.saveOpts({ maxFps: 60 })
        closeUtil()
        await wait(300)
        return {
          hasIcon,
          oldBtns,
          opened,
          badge,
          rows,
          pathOk: info.ok ? info.data.exists === !!info.data.path : false,
          source: info.ok ? info.data.source : '',
          serverOk: info.ok ? info.data.serverOk : false,
          fpsSaved: after.ok ? after.data.opts.maxFps : null,
          closed: !utilOpen()
        }
      })()`
    )
    say('SCRCPY_DRAWER', scCheck)
    say(
      'SCRCPY_DRAWER_OK',
      !!(
        scCheck &&
        scCheck.hasIcon &&
        !scCheck.oldBtns &&
        scCheck.opened &&
        scCheck.rows >= 9 &&
        scCheck.pathOk &&
        scCheck.fpsSaved === 90 &&
        scCheck.closed
      )
    )

    // 10) 手机文件预览：副标题不能是 HTML，正文里得有 img
    await exec(
      `previewRemote({ name: ${JSON.stringify(renamed)}, path: ${JSON.stringify(remoteDir + '/' + renamed)} })`
    )
    await sleep(700)
    const pv = await exec(
      "({ sub: document.querySelector('#utilSub').textContent, body: document.querySelector('#utilBody').innerHTML.slice(0,48), open: !document.querySelector('#utilDrawer').classList.contains('hidden') })"
    )
    say('LV_PREVIEW', pv)
    say('LV_PREVIEW_OK', !!pv && !String(pv.sub).includes('<') && String(pv.body).includes('<img'))
    await exec('closeUtil()')
    // 截图回到文件页，方便看本机常用位置标签
    await exec("switchTab('files')")

    await sleep(1200)
    const shotPng = await win.webContents.capturePage()
    const shotPath = path.join(app.getPath('temp'), 'adbtool-st-fs.png')
    fs.writeFileSync(shotPath, shotPng.toPNG())
    say('FS_SHOT', shotPath)
    say('FS_DONE', 'ok')
  } catch (e) {
    say('FS_ERR', (e && e.message) || String(e))
  }
  await sleep(300)
  app.quit()
}

// ------------------------------------------------------------ 无头自检（ADBTOOL_SMOKE=1）
// 真机环境下跑一遍各页并截图，验证渲染与数据链路
async function runSmoke() {
  // 主进程 stdout 在重定向时是块缓冲，自检过程另写一份到文件，便于定位卡点
  const smokeLog = path.join(app.getPath('temp'), 'adbtool-smoke.log')
  try {
    fs.writeFileSync(smokeLog, '')
  } catch {
    /* ignore */
  }
  // 管道被父进程关掉时写 stdout 会抛 EPIPE（异步 error 事件），会变成未捕获异常并弹框卡住自检
  const swallow = () => {}
  try {
    process.stdout.on('error', swallow)
    process.stderr.on('error', swallow)
  } catch {
    /* ignore */
  }
  const rawLog = console.log.bind(console)
  console.log = (...a) => {
    try {
      fs.appendFileSync(smokeLog, a.map(String).join(' ') + '\n')
    } catch {
      /* ignore */
    }
    try {
      rawLog(...a)
    } catch {
      /* ignore */
    }
  }
  const step = (n) => console.log('SMOKE_STEP=' + n + ' t=' + Date.now())
  step('start')
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const shot = async (name) => {
    try {
      // 窗口被别的程序完全盖住时 Chromium 会跳过合成，capturePage 只能拿到旧帧；
      // 临时置顶 + 强制重绘，抓完再取消置顶
      if (!win.isVisible()) win.showInactive()
      win.show()
      win.setAlwaysOnTop(true, 'screen-saver')
      win.moveTop()
      win.focus()
      win.webContents.invalidate()
      await sleep(360)
      await win.webContents.capturePage()
      await sleep(200)
      win.webContents.invalidate()
      const img = await win.webContents.capturePage()
      const out = path.join(app.getPath('temp'), `adbtool-smoke-${name}.png`)
      fs.writeFileSync(out, img.toPNG())
      win.setAlwaysOnTop(false)
      console.log('SMOKE_PNG=' + out)
    } catch (e) {
      try {
        win.setAlwaysOnTop(false)
      } catch {
        /* ignore */
      }
      console.log('SMOKE_ERR=' + name + ':' + e.message)
    }
  }
  const exec = async (code) => {
    try {
      return await win.webContents.executeJavaScript(code)
    } catch (e) {
      console.log('SMOKE_EVAL_ERR=' + e.message)
      return null
    }
  }

  await sleep(4000)
  await shot('1-overview')

  const n = await exec('typeof state !== "undefined" ? state.devices.length : -1')
  console.log('SMOKE_DEVICES=' + n)
  if (!n || n < 0) {
    console.log('SMOKE_DONE (无设备，只验证空状态)')
    await sleep(300)
    app.quit()
    return
  }

  await exec("switchTab('apps')")
  await sleep(7000)
  await shot('2-apps')

  // 无线调试卡片折叠 + 折叠态也能看到连的哪台
  const wifiFold = await exec(
    `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      setWifiCollapsed(true, true)
      await wait(150)
      const card = document.querySelector('#wifiCard')
      const body = document.querySelector('#wifiCard .wbody')
      const out = {
        collapsed: card.classList.contains('collapsed'),
        bodyHidden: getComputedStyle(body).display === 'none',
        saved: localStorage.getItem('ui.wifiCollapsed.v3')
      }
      document.querySelector('#wifiToggle').click()
      await wait(150)
      out.reopened = !card.classList.contains('collapsed')
      out.savedAfterOpen = localStorage.getItem('ui.wifiCollapsed.v3')
      // 自检不留痕：清掉折叠偏好，下次启动还是「默认折叠」
      localStorage.removeItem('ui.wifiCollapsed.v3')
      return out
    })()`
  )
  console.log('SMOKE_WIFIFOLD=' + JSON.stringify(wifiFold))
  await exec("setWifiCollapsed(true, true)")
  await sleep(250)
  await shot('1b-wifi-folded')
  await exec("setWifiCollapsed(false, false)")
  // 中文名 / 图标（系统应用里挑个小包，只读关键段）
  await exec(
    "state.appFilter='system'; $$('#appFilter button').forEach(b=>b.classList.toggle('active', b.dataset.f==='system')); renderApps()"
  )
  await sleep(600)
  const nm = await exec(
    "(async()=>{const r=await api.apps.names(state.current,'com.android.bluetooth',0); if(!r.ok) return 'ERR:'+r.error; applyName('com.android.bluetooth', r.data); return (r.data.label||'(空)')+'|'+(r.data.icon?'icon':'noicon')+'|'+(r.data.cached?'cached':'fresh')})()"
  )
  console.log('SMOKE_NAME=' + nm)
  await sleep(700)
  await exec(
    "const r=document.querySelector('#appList .app-row[data-pkg=\"com.android.bluetooth\"]'); if(r) r.scrollIntoView({block:'center'}); r? 'ok':'missing'"
  )
  await sleep(500)
  await shot('2b-names')
  await exec(
    "state.appFilter='third'; $$('#appFilter button').forEach(b=>b.classList.toggle('active', b.dataset.f==='third')); renderApps()"
  )
  await sleep(400)

  await exec("switchTab('term'); runTerm('getprop ro.product.model; getprop ro.build.version.release; wm size')")
  await sleep(3000)
  await shot('3-term')

  step('logcat')
  await exec("switchTab('logcat'); startLogcat()")
  step('logcat-started')
  await sleep(5000)
  await shot('4-logcat')
  await exec('stopLogcat(true)')

  step('screen')
  await exec("switchTab('screen'); doScreenshot()")
  await sleep(13000)
  await shot('5-screen')

  // 缩放验证：放大到 240% 再适应窗口，两次都截图确认
  const zoomInfo = await exec('shotZoomCenter(2.4); shotZoom().scale')
  console.log('SMOKE_ZOOM=' + zoomInfo)
  await sleep(900)
  await shot('6-zoom')
  await exec('shotFit()')
  await sleep(600)
  const fitInfo = await exec('shotZoom().scale')
  console.log('SMOKE_FIT=' + fitInfo)

  // 应用详情抽屉
  await exec("switchTab('apps'); openAppDetail('com.tencent.mm')")
  await sleep(6000)
  const detail = await exec(
    "(() => { const b = document.querySelector('#drawerBody'); const o = document.querySelector('#appDrawer'); return { hidden: o.classList.contains('hidden'), rows: b.querySelectorAll('.drow').length, perms: b.querySelectorAll('.perm').length, len: b.innerText.length } })()"
  )
  console.log('SMOKE_DETAIL=' + JSON.stringify(detail))
  await shot('7-detail')
  await exec('closeDrawer()')

  // 批量多选
  await exec("switchTab('apps'); toggleBatch(true); batchPickAll(false)")
  await sleep(800)
  const batchInfo = await exec(
    "(() => ({ on: state.batch.on, sel: state.batch.sel.size, barHidden: document.querySelector('#batchBar').classList.contains('hidden'), chk: document.querySelectorAll('#appList .chk').length, picked: document.querySelectorAll('#appList .app-row.picked').length, info: document.querySelector('#batchInfo').textContent }))()"
  )
  console.log('SMOKE_BATCH=' + JSON.stringify(batchInfo))
  await shot('8-batch')
  await exec('toggleBatch(false)')

  // 文件管理
  await exec("switchTab('files')")
  await sleep(6000)
  const fsInfo = await exec(
    "(() => ({ path: state.fs.path, rows: document.querySelectorAll('#fsList .fs-row').length, dirs: document.querySelectorAll('#fsList .fs-row.is-dir').length, head: document.querySelector('#fsCount').textContent, err: state.fs.error, active: (document.querySelector('.pane.active') || {}).id, tab: (document.querySelector('#tabs .tab.active') || {}).textContent }))()"
  )
  console.log('SMOKE_FS=' + JSON.stringify(fsInfo))
  await exec(
    "(() => { const r = document.querySelectorAll('#fsList .fs-row'); if (r[2]) r[2].click(); if (r[3]) r[3].click(); return state.fs.sel.size })()"
  )
  await sleep(400)
  const fsSel = await exec("document.querySelector('#fsSel').textContent")
  console.log('SMOKE_FS_SEL=' + fsSel)

  // 常用目录标签：点了要真的跳过去（这里曾经整排都点不动）
  const chipInfo = await exec(
    `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      const chip = Array.from(document.querySelectorAll('.fs-quick .chip[data-fs]')).find(
        (b) => b.dataset.fs === '/sdcard/Download'
      )
      if (!chip) return { found: false }
      const before = state.fs.path
      const bound = document.querySelectorAll('.fs-quick .chip[data-fs]').length
      chip.click()
      for (let i = 0; i < 60 && (state.fs.loading || state.fs.path !== '/sdcard/Download'); i++) await wait(200)
      await wait(400)
      const activeEl = document.querySelector('.fs-quick .chip.active')
      return {
        found: true,
        bound,
        before,
        after: state.fs.path,
        active: activeEl ? activeEl.textContent : '',
        rows: document.querySelectorAll('#fsList .fs-row').length,
        head: document.querySelector('#fsCount').textContent
      }
    })()`
  )
  console.log('SMOKE_FSCHIP=' + JSON.stringify(chipInfo))
  await shot('9a-fschip')
  await exec(
    "(async () => { const wait = (ms) => new Promise((r) => setTimeout(r, ms)); fsLoad('/sdcard'); for (let i = 0; i < 60 && (state.fs.loading || state.fs.path !== '/sdcard'); i++) await wait(200); return state.fs.path })()"
  )
  await sleep(400)

  const lfInfo = await exec(
    "(() => ({ path: state.lf.path, rows: document.querySelectorAll('#lfList .fs-row').length, count: document.querySelector('#lfCount').textContent }))()"
  )
  console.log('SMOKE_LF=' + JSON.stringify(lfInfo))
  await shot('9-files')

  // 传输队列：把一个临时小文件推到 /data/local/tmp
  const tmpUp = path.join(app.getPath('temp'), 'adbtool-xfer-test.txt')
  fs.writeFileSync(tmpUp, 'adb manager transfer probe\n'.repeat(200))
  const xfIds = await exec(
    `(async () => { const r = await api.xf.push(state.current, ${JSON.stringify([tmpUp])}, '/data/local/tmp'); return r.ok ? r.data.ids.join(',') : 'ERR:' + r.error })()`
  )
  console.log('SMOKE_XF_PUSH=' + xfIds)
  let xfState = null
  for (let i = 0; i < 40; i++) {
    await sleep(1000)
    xfState = await exec(
      "(() => { const t = state.xf.find(x => x.name === 'adbtool-xfer-test.txt'); return t ? { state: t.state, percent: t.percent, rows: document.querySelectorAll('#xfList .xf-row').length, sum: document.querySelector('#xfSummary').textContent } : { none: true, rows: document.querySelectorAll('#xfList .xf-row').length } })()"
    )
    if (xfState && (xfState.state === 'done' || xfState.state === 'error')) break
  }
  console.log('SMOKE_XF=' + JSON.stringify(xfState))
  await sleep(400)
  await shot('9b-xfer')
  try {
    fs.unlinkSync(tmpUp)
  } catch {
    /* ignore */
  }

  // 性能页
  await exec("switchTab('perf')")
  await sleep(9000)
  const perfInfo = await exec(
    "(() => ({ running: state.perf.running, pts: state.perf.series.cpu.length, cpu: document.querySelector('#perfCpuVal').textContent, mem: document.querySelector('#perfMemVal').textContent, batt: document.querySelector('#perfBattVal').textContent, net: document.querySelector('#perfNetVal').textContent, procs: document.querySelectorAll('#perfProcList .proc-row').length, stat: document.querySelector('#perfStat').textContent }))()"
  )
  console.log('SMOKE_PERF=' + JSON.stringify(perfInfo))
  await exec('loadCrashes()')
  await sleep(3000)
  const crashInfo = await exec("document.querySelectorAll('#perfCrashList .crash-row').length")
  console.log('SMOKE_CRASH=' + crashInfo)
  console.log(
    'SMOKE_ANR=' +
      (await exec("document.querySelectorAll('#perfCrashList .crash-row.clickable').length"))
  )
  await shot('10-perf')

  // 单应用跟踪：先把设置页拉起来，再跟踪它
  await exec("(async () => { await api.apps.action(state.current, 'com.android.settings', 'launch'); return 1 })()")
  await sleep(3500)
  await exec("$('#perfPkg').value = 'com.android.settings'; appTrackStart()")
  await sleep(16000)
  const appTrack = await exec(
    "(() => ({ running: state.perf.app.running, fps: document.querySelector('#perfFpsVal').textContent, cpu: document.querySelector('#perfAppCpuVal').textContent, mem: document.querySelector('#perfAppMemVal').textContent, pts: Math.max(state.perf.app.series.fps.length, state.perf.app.series.cpu.length, state.perf.app.series.mem.length), stat: document.querySelector('#perfAppStat').textContent }))()"
  )
  console.log('SMOKE_APPTRACK=' + JSON.stringify(appTrack))
  await shot('10b-apptrack')
  const cold = await exec(
    "(async () => { const r = await api.perf.coldStart(state.current, 'com.android.settings'); return r.ok ? r.data.totalTime + '|' + r.data.component : 'ERR:' + r.error })()"
  )
  console.log('SMOKE_COLD=' + cold)
  // 再用界面按钮走一遍，让面板里留下可见结果（截图用）
  const coldUi = await exec(
    "(async () => { $('#perfPkg').value = 'com.android.settings'; await coldStartTest(); await new Promise(r => setTimeout(r, 600)); return ($('#perfAppOut').innerText || '').replace(/\\s+/g, ' ').slice(0, 160) })()"
  )
  console.log('SMOKE_COLD_UI=' + coldUi)
  await exec("(() => { const p = document.querySelector('#pane-perf'); p.scrollTop = 10000; return p.scrollTop })()")
  await sleep(1200)
  await shot('10c-cold')
  await exec('appTrackStop()')

  // 体验收尾：设置 / 诊断 / 命令日志 / 右键菜单
  await exec('openSettings()')
  await sleep(600)
  const setInfo = await exec(
    "(() => ({ open: !document.querySelector('#utilDrawer').classList.contains('hidden'), rows: document.querySelectorAll('#utilBody .set-row').length, title: document.querySelector('#utilTitle').textContent }))()"
  )
  console.log('SMOKE_SETTINGS=' + JSON.stringify(setInfo))
  await shot('11-settings')
  await exec('closeUtil()')
  await sleep(300)

  await exec('openDiag()')
  await sleep(9000)
  const diagInfo = await exec(
    "(() => ({ rows: document.querySelectorAll('#utilBody .diag-row').length, sub: document.querySelector('#utilSub').textContent, bad: document.querySelectorAll('#utilBody .diag-row.bad').length }))()"
  )
  console.log('SMOKE_DIAG=' + JSON.stringify(diagInfo))
  await shot('12-diag')
  await exec('closeUtil()')
  await sleep(300)

  await exec('openCmdLog()')
  await sleep(1500)
  const logInfo = await exec("document.querySelectorAll('#cmdLogList .cmdlog-row').length")
  console.log('SMOKE_CMDLOG=' + logInfo)
  await shot('13-cmdlog')
  await exec('closeUtil()')
  await sleep(300)

  // 文件列表右键菜单
  await exec("switchTab('files')")
  await sleep(4000)
  const ctxInfo = await exec(
    "(() => { const rows = document.querySelectorAll('#fsList .fs-row'); const r = rows[1] || rows[0]; if (!r) return { rows: 0 }; const rect = r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: rect.left + 120, clientY: rect.top + 10 })); const m = document.querySelector('.ctx-menu'); return { rows: rows.length, menu: !!m, items: m ? m.querySelectorAll('button').length : 0, picked: document.querySelectorAll('#fsList .fs-row.picked').length } })()"
  )
  console.log('SMOKE_CTX=' + JSON.stringify(ctxInfo))

  // 点菜单项：按下时菜单不能消失（否则 click 落在被移除的节点上，选择等于无效），点完必须关闭
  const ctxClick = await exec(
    `(async () => {
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms))
      hideMenu()
      const rows = document.querySelectorAll('#fsList .fs-row')
      const row = rows[1] || rows[0]
      if (!row) return { rows: 0 }
      const rr = row.getBoundingClientRect()
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: rr.left + 120, clientY: rr.top + 10 }))
      await sleep2(50)
      const menu = document.querySelector('.ctx-menu')
      if (!menu) return { opened: false }
      const btns = Array.from(menu.querySelectorAll('button'))
      const hit = btns.find((b) => b.textContent === '复制路径') || btns[btns.length - 1]
      const br = hit.getBoundingClientRect()
      const opt = { bubbles: true, clientX: br.left + 8, clientY: br.top + 8 }
      hit.dispatchEvent(new MouseEvent('mousedown', opt))
      await sleep2(40)
      const openAfterDown = !!document.querySelector('.ctx-menu')
      hit.dispatchEvent(new MouseEvent('mouseup', opt))
      hit.dispatchEvent(new MouseEvent('click', opt))
      await sleep2(120)
      return {
        opened: true,
        items: btns.length,
        label: hit.textContent,
        openAfterDown,
        openAfterClick: !!document.querySelector('.ctx-menu')
      }
    })()`
  )
  console.log('SMOKE_CTX_CLICK=' + JSON.stringify(ctxClick))

  await exec(
    "(() => { hideMenu(); const rows = document.querySelectorAll('#fsList .fs-row'); const r = rows[1] || rows[0]; if (!r) return 0; const rect = r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: rect.left + 120, clientY: rect.top + 10 })); return 1 })()"
  )
  await sleep(200)
  await shot('14-ctxmenu')
  await exec('hideMenu()')

  // 已保存设备右键菜单（没有记录就临时塞一条，测完删掉）
  const savedInfo = await exec(
    `(async () => {
      let seeded = false
      const pick = () => document.querySelector('#savedList .saved-item')
      if (!pick()) {
        await api.wireless.save({ host: '192.168.5.99', port: 5555, label: 'smoke-test', autoReconnect: false })
        state.saved = (await api.wireless.list()).data || []
        renderSaved()
        seeded = true
      }
      // 2 秒轮询会重渲染一次，等它稳定下来再抓
      for (let i = 0; i < 20 && !pick(); i++) await new Promise((r) => setTimeout(r, 200))
      const el = pick()
      if (!el) return { skipped: true, seeded }
      const rect = el.getBoundingClientRect()
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: rect.left + 60, clientY: rect.top + 10 }))
      const m = document.querySelector('.ctx-menu')
      return { seeded, menu: !!m, items: m ? m.querySelectorAll('button').length : 0 }
    })()`
  )
  console.log('SMOKE_SAVED_CTX=' + JSON.stringify(savedInfo))
  await shot('15-savedctx')
  await exec('hideMenu()')
  if (savedInfo && savedInfo.seeded) {
    await exec(
      `(async () => { const list = (await api.wireless.list()).data || []; for (const w of list) { if (w.label === 'smoke-test') await api.wireless.remove(w.id) } state.saved = (await api.wireless.list()).data || []; renderSaved(); return true })()`
    )
  }

  console.log('SMOKE_DONE')
  await sleep(300)
  app.quit()
}
