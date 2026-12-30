'use strict'

const $ = (s) => document.querySelector(s)
const $$ = (s) => Array.from(document.querySelectorAll(s))
// 注意：preload 通过 contextBridge 暴露的 window.api 是不可配置属性，
// 这里不能再声明同名 const，直接使用 window.api 的全局绑定即可。

// GitHub release 发布页（检查更新没跑过时，发布页图标也能用这个默认地址打开）
const RELEASE_URL = 'https://github.com/dszoo/adbm/releases/latest'

const STATE_TEXT = {
  device: '在线',
  offline: '离线',
  unauthorized: '未授权',
  authorizing: '等待授权',
  recovery: 'Recovery',
  bootloader: 'Bootloader',
  sideload: 'Sideload',
  connecting: '连接中',
  unknown: '未知'
}

const state = {
  adbVersion: null,
  devices: [],
  current: null,
  info: null,
  apps: [],
  appsMeta: { serial: '', loading: false, done: false },
  appNames: {},
  nameFill: { on: false, stop: false, total: 0, done: 0, cur: '' },
  appFilter: 'third',
  appQuery: '',
  // 排序：key=字段，dir=1 升序 / -1 降序；三个列表各自独立
  appSort: { key: 'name', dir: 1 },
  fsSort: { key: 'name', dir: 1 },
  lfSort: { key: 'name', dir: 1 },
  batch: { on: false, sel: new Set() },
  fs: {
    path: '/sdcard',
    entries: [],
    sel: new Set(),
    anchor: '', // Shift 连续多选的锚点（普通/Ctrl 点击时更新）
    deleting: new Set(), // 删除进行中的条目名：UI 禁用、不可再选/拖/重复删
    loading: false,
    error: '',
    serial: '',
    localDir: '',
    showHidden: false
  },
  saved: [],
  lf: { path: '', entries: [], sel: new Set(), anchor: '', deleting: new Set(), loading: false, error: '' },
  lfPlaces: null, // 本机常用位置（下载/桌面/文档/图片/音乐/视频/主目录），首次用到时取一次
  xf: [],
  latency: {},
  retry: {},
  customCmds: [], // 终端页自定义快捷命令
  settings: {},
  shots: [],
  // 检查更新 / 应用内下载：跨多次打开设置面板保留状态
  update: { phase: 'idle', latest: '', current: '', path: '', name: '', got: 0, total: 0, pct: 0, error: '', hasUpdate: false, url: RELEASE_URL, mode: 'setup', inAppDir: false, notes: '' },
  // SDK 组件抽屉：清单、筛选、正在装的包、最后一次进度
  sdk: { rows: [], families: [], sdk: '', filter: 'all', preview: false, accept: false, busy: '', prog: null },
  perf: {
    running: false,
    timer: null,
    interval: 2000,
    last: null,
    errors: 0,
    series: { cpu: [], mem: [], batt: [], net: [] },
    peak: { cpu: 0, mem: 0, battTemp: 0, net: 0 },
    app: { pkg: '', running: false, timer: null, series: { fps: [], cpu: [], mem: [] }, last: null }
  },
  log: {
    serial: '',
    running: false,
    raw: [],
    paused: false,
    keyword: '',
    level: 'V',
    tag: '',
    pid: '',
    pkg: '', // 只在抓某个应用时填，非空就表示「只抓这个进程」
    token: 0, // 日志流代号，用来丢掉旧流的迟到事件
    watchTimer: null,
    exitCount: 0
  },
  tab: 'overview',
  emu: {
    avds: [],
    sdk: '',
    sdkOk: false,
    emulatorPath: '',
    avdHome: '',
    loading: false,
    error: '',
    headless: true,
    autoMirror: '',
    // 已点了启动/停止、但画面状态还没跟上来的 AVD：name → { act, at }
    pending: {},
    timer: null
  }
}

// ------------------------------------------------------------ 小工具

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function toast(text, type = '') {
  const el = document.createElement('div')
  el.className = 'toast ' + type
  el.textContent = text
  $('#toasts').appendChild(el)
  setTimeout(() => {
    el.style.transition = 'opacity .25s, transform .25s'
    el.style.opacity = '0'
    el.style.transform = 'translateY(6px)'
    setTimeout(() => el.remove(), 260)
  }, type === 'error' ? 5200 : 3200)
}

// 右下角 APK 安装进度：跟 toast 共用容器，但安装期间常驻、原地更新
let apkProgTimer = null
function showApkProgress(p) {
  if (!p) return
  const box = $('#toasts')
  if (!box) return
  let el = $('#apkProgress')
  if (!el) {
    el = document.createElement('div')
    el.id = 'apkProgress'
    el.className = 'toast apk-progress'
    el.innerHTML =
      '<div class="apk-prog-top"><span class="apk-prog-title"></span><span class="apk-prog-pct"></span></div>' +
      '<div class="apk-prog-file"></div>' +
      '<div class="apk-prog-bar"><i></i></div>' +
      '<div class="apk-prog-meta"></div>'
    box.appendChild(el)
  }
  clearTimeout(apkProgTimer)
  el.style.opacity = ''
  el.style.transform = ''
  el.className = 'toast apk-progress' + (p.final ? (p.ok === false ? ' error' : ' success') : '')
  const idx = Number(p.index || 1)
  const total = Number(p.total || 1)
  const pct = p.indeterminate ? 0 : Math.max(0, Math.min(100, Math.round(p.percent || 0)))
  el.querySelector('.apk-prog-title').textContent = `安装 APK${total > 1 ? ` (${idx}/${total})` : ''}`
  el.querySelector('.apk-prog-pct').textContent = p.indeterminate ? '…' : pct + '%'
  el.querySelector('.apk-prog-file').textContent = p.file || ''
  el.querySelector('.apk-prog-bar > i').style.width = (p.indeterminate ? 12 : pct) + '%'
  if (p.indeterminate) el.querySelector('.apk-prog-bar').classList.add('busy')
  else el.querySelector('.apk-prog-bar').classList.remove('busy')
  const failed = !!p.final && p.ok === false
  const phase = failed ? '失败' : { prepare: '准备中', push: '推送 APK', install: '安装中', error: '失败', done: '完成' }[p.phase] || p.phase || ''
  let meta = phase
  if (p.phase === 'push') {
    meta += ` · ${fmtSize(p.transferred || 0)} / ${fmtSize(p.totalBytes || 0)}`
    if (p.speed) meta += ` · ${fmtRate(p.speed)}`
  }
  if (p.message) meta += (meta ? ' · ' : '') + String(p.message).replace(/\s+/g, ' ').slice(0, 90)
  el.querySelector('.apk-prog-meta').textContent = meta
  if (p.final) {
    apkProgTimer = setTimeout(() => {
      el.style.transition = 'opacity .25s, transform .25s'
      el.style.opacity = '0'
      el.style.transform = 'translateY(6px)'
      setTimeout(() => el.remove(), 260)
    }, 2800)
  }
}

function toFileUrl(p) {
  // Tauri 的 webview 里 file:// 读不到本地图，走 asset 协议
  try {
    if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.convertFileSrc) {
      return window.__TAURI__.core.convertFileSrc(String(p))
    }
  } catch {
    /* 退回 file:// */
  }
  const n = String(p).replace(/\\/g, '/')
  const enc = n
    .split('/')
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/')
  return 'file:///' + enc
}

function timeAgo(ts) {
  if (!ts) return ''
  const d = Date.now() - ts
  if (d < 60000) return '刚刚'
  if (d < 3600000) return Math.floor(d / 60000) + ' 分钟前'
  if (d < 86400000) return Math.floor(d / 3600000) + ' 小时前'
  return Math.floor(d / 86400000) + ' 天前'
}

function deviceBySerial(serial) {
  return state.devices.find((d) => d.serial === serial)
}

function currentDevice() {
  return deviceBySerial(state.current)
}

function curSerial() {
  return state.current
}

function requireOnline() {
  const d = currentDevice()
  if (!d) {
    toast('先选一台设备', 'error')
    return null
  }
  if (d.state !== 'device') {
    toast('设备当前状态：' + (STATE_TEXT[d.state] || d.state) + '，无法执行操作', 'error')
    return null
  }
  return d
}

const PALETTE = ['#e8564b', '#e8a33d', '#3fa86a', '#3d8ee8', '#7a5cf0', '#d0509a', '#2fa3a3', '#8a6bd0']
function colorFor(s) {
  let h = 0
  for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return PALETTE[h % PALETTE.length]
}

function letterOf(s) {
  const seg = String(s).split('.').filter(Boolean).pop() || '?'
  return seg.slice(0, 1).toUpperCase()
}

// ------------------------------------------------------------ 右键/更多菜单
let menuEl = null
function hideMenu() {
  if (menuEl) {
    menuEl.remove()
    menuEl = null
  }
}
// 外部点击关闭：必须放过菜单内部的 mousedown，否则按钮会在 click 之前被移除，点菜单项变成「什么都不发生」
function onDocDown(e) {
  if (!menuEl) return
  if (menuEl.contains(e.target)) return
  hideMenu()
}
document.addEventListener('mousedown', onDocDown, true)
document.addEventListener('wheel', () => hideMenu(), { capture: true, passive: true })
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideMenu()
})
window.addEventListener('blur', hideMenu)
window.addEventListener('resize', hideMenu)
window.addEventListener('resize', () => {
  if (typeof scEmbedNudge === 'function') scEmbedNudge()
})

function showMenu(evt, items) {
  hideMenu()
  const m = document.createElement('div')
  m.className = 'ctx-menu'
  for (const it of items) {
    if (it.sep) {
      const s = document.createElement('div')
      s.className = 'ctx-sep'
      m.appendChild(s)
      continue
    }
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = it.label
    if (it.danger) b.className = 'danger'
    if (it.disabled) b.disabled = true
    b.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      hideMenu()
      it.onClick()
    })
    m.appendChild(b)
  }
  document.body.appendChild(m)
  const w = 186
  const rowH = 32
  const h = items.length * rowH + 12
  m.style.left = Math.max(6, Math.min(evt.clientX, window.innerWidth - w - 10)) + 'px'
  m.style.top = Math.max(6, Math.min(evt.clientY, window.innerHeight - h - 10)) + 'px'
  menuEl = m
}

// ------------------------------------------------------------ ADB 状态

function renderAdb(v) {
  state.adbVersion = v
  const el = $('#adbState')
  if (!v || !v.path) {
    el.className = 'adb-state err'
    el.textContent = '未找到 adb —— 到「设置」里指定 adb.exe'
    el.title = ''
    return
  }
  el.className = 'adb-state ok'
  const src = v.sourceText || ''
  el.textContent = `adb ${v.clientVersion || ''}${src ? ' · ' + src : ''}`
  el.title = v.path
}

// ------------------------------------------------------------ 设备列表

function setWifiCollapsed(v, save) {
  const card = $('#wifiCard')
  if (!card) return
  card.classList.toggle('collapsed', !!v)
  if (save) {
    wifiUserChosen = true
    try {
      localStorage.setItem(WIFI_FOLD_KEY, v ? '1' : '0')
    } catch {
      /* ignore */
    }
  }
}

// 默认折叠；「一台可用设备都没有」才展开（这时候面板是唯一入口）。
// 这一步只在拿到第一份设备快照后判一次：否则启动时还没读到设备就先展开，之后又不会自动收回去。
let wifiUserChosen = false
let wifiAutoDecided = false
let lastUsableCount = -1
const WIFI_FOLD_KEY = 'ui.wifiCollapsed.v3'

function initWifiCard() {
  let stored = null
  try {
    stored = localStorage.getItem(WIFI_FOLD_KEY)
    // 旧键里可能残留自检脚本写进去的「展开」，直接丢掉，按默认折叠走
    localStorage.removeItem('ui.wifiCollapsed.v2')
  } catch {
    /* ignore */
  }
  if (stored === '1' || stored === '0') {
    wifiUserChosen = true
    setWifiCollapsed(stored === '1', false)
  } else {
    setWifiCollapsed(true, false)
  }
  const head = $('#wifiToggle')
  if (!head) return
  const toggle = () => setWifiCollapsed(!$('#wifiCard').classList.contains('collapsed'), true)
  head.addEventListener('click', toggle)
  head.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      toggle()
    }
  })
}

// ------------------------------------------------------------ 设备列表区域右键菜单
// 清掉 adb 里残留的离线条目（无线幽灵设备），否则它们会挡住后续 connect
async function cleanGhosts() {
  const ghosts = ghostDevices()
  if (!ghosts.length) return toast('没有需要清理的离线设备')
  let n = 0
  for (const d of ghosts) {
    const target = d.addr || d.serial
    const [host, port] = target.split(':')
    const r = await api.wireless.disconnect({ host, port: Number(port) || 5555 })
    if (r.ok) n++
  }
  await refreshDevices(false)
  toast(n ? `已清理 ${n} 台离线设备` : '没有可清理的条目', n ? 'success' : 'error')
}

async function refreshDevices(manual) {
  const list = await api.devices.list()
  if (!list.ok) return toast('刷新失败：' + list.error, 'error')
  onDevices(list.data)
  if (manual) {
    const online = (list.data || []).filter((d) => d.state === 'device').length
    const hidden = (list.data || []).filter((d) => d.state === 'offline').length
    toast(
      online ? `已刷新：${online} 台可用` + (hidden ? `，${hidden} 台离线已隐藏` : '') : '已刷新：没有可用设备',
      online ? 'success' : 'error'
    )
  }
}

function bindDeviceCardMenu() {
  const card = $('#devCard')
  if (!card) return
  card.addEventListener('contextmenu', (e) => {
    // 设备行自己的右键（重命名 / 断开等）优先，不抢它的菜单
    if (e.target.closest('.dev-item')) return
    e.preventDefault()
    e.stopPropagation()
    const cur = currentDevice()
    const ghosts = ghostDevices()
    const listed = listedDevices()
    const items = [
      { label: '刷新设备列表', onClick: () => refreshDevices(true) },
      {
        label: ghosts.length ? `清理离线设备（${ghosts.length}）` : '清理离线设备（无）',
        disabled: !ghosts.length,
        onClick: () => cleanGhosts()
      },
      {
        label: '重启 adb 服务',
        onClick: async () => {
          toast('正在重启 adb 服务…')
          const r = await api.adb.restart()
          if (!r.ok) return toast('重启失败：' + r.error, 'error')
          renderAdb(r.data)
          await refreshDevices(false)
          toast('adb 服务已重启', 'success')
        }
      },
      { label: '一键诊断', onClick: () => openDiag() },
      { label: '命令日志', onClick: () => openCmdLog() },
      { sep: true },
      {
        label: '复制全部序列号',
        disabled: !listed.length,
        onClick: () => {
          const text = listed.map((d) => d.serial).join('\n')
          copyText(text, `已复制 ${listed.length} 个序列号`)
        }
      },
      {
        label: '复制当前序列号',
        disabled: !cur,
        onClick: () => copyText(cur.serial, '已复制：' + cur.serial)
      },
      { sep: true },
      {
        label: $('#wifiCard') && $('#wifiCard').classList.contains('collapsed') ? '展开无线调试面板' : '折叠无线调试面板',
        onClick: () => setWifiCollapsed(!$('#wifiCard').classList.contains('collapsed'), true)
      },
      { label: '连接历史', onClick: () => openHistory() }
    ]
    showMenu(e, items)
  })
}

// 列表里只放能用的：offline 是 adb 残留的幽灵条目（端口已失效），显示出来只会误导
// 未授权 / 等待授权 要留着，用户得去手机上点允许
function listedDevices() {
  return state.devices.filter((d) => d.state !== 'offline')
}

function ghostDevices() {
  return state.devices.filter((d) => d.state === 'offline')
}

// ------------------------------------------------------------ 残留模拟器清理（设备行右键）
// 与后端 emuResidue.classify 完全一致：序列号像模拟器/存根 + 状态不是正常连接。
// 只有二者同时成立才算「顽固残留」，正常连接的设备不会进入这条菜单。
function residualInfo(d) {
  if (!d) return { residual: false, kind: '' }
  const s = String(d.serial || '')
  const st = String(d.state || '')
  let kind = ''
  if (/^emulator-\d+$/.test(s)) kind = 'avd'
  else if (/adb[-_]?tls[-_]?connect/i.test(s)) kind = 'mdns'
  else if (/^(?:127\.0\.0\.1|localhost|0\.0\.0\.0):\d+$/i.test(s)) kind = 'local'
  return { residual: !!kind && st !== 'device', kind, state: st, serial: s }
}

// 重复 mDNS 连接：adb 给同名 mDNS 服务撞名时加 " (2)." 编号，带编号的那条就是重复条目。
// 只有在「还有一条同名主连接在线」时才允许断开，避免把设备彻底断掉；与后端判定一致。
function duplicateMdnsInfo(d, devices) {
  if (!d) return { duplicate: false }
  const s = String(d.serial || '')
  if (!/adb[-_]?tls[-_]?connect/i.test(s)) return { duplicate: false }
  if (!/\s\(\d+\)(?=\.)/.test(s)) return { duplicate: false }
  const base = s.replace(/\s\(\d+\)(?=\.)/, '')
  const list = devices || state.devices || []
  const sibling = list.find(
    (x) =>
      x &&
      x.serial !== s &&
      /adb[-_]?tls[-_]?connect/i.test(String(x.serial || '')) &&
      String(x.serial).replace(/\s\(\d+\)(?=\.)/, '') === base &&
      x.state === 'device'
  )
  return sibling ? { duplicate: true, serial: s, base, sibling: sibling.serial } : { duplicate: false }
}

/** 只断开带编号的重复连接，保留同名主连接；高影响操作，先确认再执行 */
async function disconnectDuplicate(serial) {
  const d = deviceBySerial(serial)
  if (!duplicateMdnsInfo(d).duplicate) return toast('这不是重复连接，已取消', 'error')

  const p = await api.emu.residue.dupProbe(serial)
  if (!p.ok) return toast('读取重复连接信息失败：' + p.error, 'error')
  const info = p.data
  if (!info || !info.duplicate) return toast('这条已不是重复连接，已取消', 'error')

  const msg =
    `断开这条重复的无线连接？\n\n` +
    `序列号：${info.serial}\n\n` +
    `同名主连接会保留：${info.sibling}\n\n` +
    `只移除 adb 里这条重复的连接记录，不结束任何进程，也不动另一条连接。取消则不做任何改动。`
  if (!confirm(msg)) return

  toast('正在断开重复连接…')
  const r = await api.emu.residue.dupDisconnect(serial)
  if (!r.ok) return toast('断开失败：' + r.error, 'error')
  await refreshDevices(false)
  toast('已断开重复连接，设备列表已刷新' + (r.data.out ? `\n${r.data.out}` : ''), 'success')
}

// mode: close（优雅关闭） / disconnect（断开 adb） / forceKill（强制结束进程）
// 三个动作都是高影响操作，一律先弹确认框；取消则什么都不做。
async function cleanupResidue(mode, serial) {
  const res = residualInfo(deviceBySerial(serial))
  if (!res.residual) return toast('这台不是残留模拟器，已取消', 'error')

  // 先读一次详情，确认弹窗里能说清楚要动的是谁、会杀哪些进程
  const p = await api.emu.residue.probe(serial)
  if (!p.ok) return toast('读取残留信息失败：' + p.error, 'error')
  const info = p.data
  // 后端会重新判定，这里也挡一道：设备若已恢复正常就不往下走
  if (!info || !info.kind) return toast('设备已恢复或不在列表中，已取消', 'error')

  const label = info.model || info.serial
  let msg
  if (mode === 'close') {
    msg =
      info.kind === 'avd'
        ? `关闭残留模拟器「${label}」？\n\n序列号：${info.serial}\n状态：${info.state}\n\n会向模拟器发送正常关闭指令；如果它没响应，可以再用「强制结束」。`
        : `断开残留连接「${label}」？\n\n序列号：${info.serial}\n状态：${info.state}\n\n这类存根没有可关闭的模拟器窗口，会直接移除 adb 连接。`
  } else if (mode === 'disconnect') {
    msg = `断开「${label}」的 adb 连接？\n\n目标：${info.target}\n\n只移除这条连接记录，不会结束本机模拟器进程。`
  } else {
    const procs = info.processes || []
    msg = `强制结束残留模拟器进程？\n\n序列号：${info.serial}\n状态：${info.state}\n匹配进程：${
      procs.length ? `${procs.length} 个（${procs.map((x) => `PID ${x.pid} ${x.name}`).join('；')}）` : '未找到可安全结束的本机进程'
    }\n\n会直接结束这些进程，模拟器内未保存的数据可能丢失。`
  }
  if (!confirm(msg)) return

  toast('正在清理…')
  const fn =
    mode === 'close' ? api.emu.residue.close : mode === 'disconnect' ? api.emu.residue.disconnect : api.emu.residue.forceKill
  const r = await fn(serial)
  if (!r.ok) return toast('清理失败：' + r.error, 'error')
  // 执行后立刻刷新设备状态（不弹「已刷新」的第二条提示，避免盖掉结果）
  await refreshDevices(false)
  toast(
    mode === 'forceKill'
      ? `已强制结束 ${(r.data.killed || []).length} 个进程，设备状态已刷新`
      : mode === 'close'
        ? '已关闭残留模拟器，设备状态已刷新'
        : '已断开连接，设备状态已刷新',
    'success'
  )
}

/** 设备列表行右键：复制等常用项 + （仅残留模拟器）三档清理 */
function deviceRowMenu(e, serial) {
  const d = deviceBySerial(serial)
  if (!d) return
  const res = residualInfo(d)
  const items = [
    { label: '查看详情', onClick: () => selectDevice(serial) },
    { label: '复制序列号', onClick: () => copyText(serial, '已复制序列号') }
  ]
  if (d.addr) items.push({ label: '复制地址', onClick: () => copyText(d.addr, '已复制地址') })
  if (duplicateMdnsInfo(d).duplicate) {
    items.push({ sep: true })
    items.push({ label: '断开这条重复连接', danger: true, onClick: () => disconnectDuplicate(serial) })
  }
  if (res.residual) {
    items.push({ sep: true })
    items.push({ label: '关闭残留模拟器', onClick: () => cleanupResidue('close', serial) })
    items.push({ label: '断开 adb 连接', onClick: () => cleanupResidue('disconnect', serial) })
    items.push({ label: '强制结束模拟器进程', danger: true, onClick: () => cleanupResidue('forceKill', serial) })
  }
  showMenu(e, items)
}

function renderDevices() {
  const box = $('#deviceList')
  const listed = listedDevices()
  const ghosts = ghostDevices()
  const onlineN = state.devices.filter((d) => d.state === 'device').length
  $('#devCount').textContent = String(listed.length)
  $('#devCount').title = `共 ${state.devices.length} 台：${onlineN} 台可用${
    ghosts.length ? `，${ghosts.length} 台离线已隐藏` : ''
  }`

  // 隐藏的离线条目：底下留一行说明，可一键清理
  const ghostBox = $('#devGhost')
  if (ghostBox) {
    if (ghosts.length) {
      ghostBox.classList.remove('hidden')
      ghostBox.innerHTML = `<span>已隐藏 ${ghosts.length} 台离线设备</span><button class="link-btn" id="btnGhostClean">清理</button>`
      const b = $('#btnGhostClean')
      if (b) b.addEventListener('click', () => cleanGhosts())
    } else {
      ghostBox.classList.add('hidden')
      ghostBox.innerHTML = ''
    }
  }

  if (!listed.length) {
    box.innerHTML = ghosts.length
      ? '<div class="empty-mini">没有可用设备<br>下面还挂着几台离线条目，点「清理」清掉后再连</div>'
      : '<div class="empty-mini">暂无设备<br>用上方无线连接，或插 USB 数据线</div>'
    return
  }
  box.innerHTML = listed
    .map((d) => {
      const st = STATE_TEXT[d.state] || d.state
      const name = d.model || d.serial
      const lat = state.latency[d.serial]
      const latHtml =
        d.state === 'device' && lat && lat.ok ? `<span class="lat ${latClass(lat.ms)}">${lat.ms}ms</span>` : ''
      const residue = residualInfo(d).residual
      const dup = duplicateMdnsInfo(d).duplicate
      const badge =
        (residue ? '<span class="dbadge-residue" title="顽固残留：右键可关闭/断开/强制结束">残留</span>' : '') +
        (dup ? '<span class="dbadge-dup" title="重复连接：右键可单独断开，保留主连接">重复</span>' : '')
      return `<div class="dev-item ${d.serial === state.current ? 'active' : ''}" data-serial="${esc(d.serial)}">
        <div class="davatar" style="background:${colorFor(d.serial)}22;color:${colorFor(d.serial)}">${esc(letterOf(name))}</div>
        <div style="min-width:0;flex:1">
          <div class="dname">${esc(name)}${latHtml}</div>
          <div class="dserial">${esc(d.addr || d.serial)}</div>
        </div>
        ${badge}
        <span class="dkind">${d.wireless ? '无线' : 'USB'}</span>
        <span class="dstate st-${esc(d.state)}">${esc(st)}</span>
      </div>`
    })
    .join('')

  $$('#deviceList .dev-item').forEach((el) => {
    const serial = el.dataset.serial
    el.addEventListener('click', () => selectDevice(serial))

    // 设备行右键：复制等常用项 + （仅残留模拟器）关闭/断开/强制结束
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      deviceRowMenu(e, serial)
    })

    // 拖文件到这个设备上：APK 安装，其它上传到它的 Download 目录
    el.addEventListener('dragover', (e) => {
      if (!dropHasFiles(e)) return
      e.preventDefault()
      e.stopPropagation()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      el.classList.add('drop-target')
      const d = deviceBySerial(serial)
      const ready = d && d.state === 'device'
      const [title, sub] = dropHintFor(dragApkVerdict(e), (d && d.model) || serial)
      $('#dropHintTitle').textContent = ready ? title : '这台设备当前不可用'
      $('#dropHintSub').textContent = d
        ? (d.addr || serial) + (ready ? (sub ? ' · ' + sub : '') : ' · ' + (STATE_TEXT[d.state] || d.state))
        : ''
      $('#dropHint').classList.remove('hidden')
    })
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'))
    el.addEventListener('drop', async (e) => {
      if (!dropHasFiles(e)) return
      e.preventDefault()
      e.stopPropagation()
      el.classList.remove('drop-target')
      document.body.classList.remove('file-drop-active')
      $('#dropHint').classList.add('hidden')
      await dropFilesToDevice(serial, pathsFromFileList(e.dataTransfer.files))
    })
  })
}

// 没有可用设备时回到空态；只有停在「模拟器」页时留着主区域，方便直接启动模拟器
function showMainEmpty() {
  const keepPane = state.tab === 'emus'
  $('#devicePane').classList.toggle('hidden', !keepPane)
  $('#mainEmpty').classList.toggle('hidden', keepPane)
  // 停在模拟器页又没设备时，别让标题栏空着显示「—」
  if (keepPane && !state.current) {
    $('#dModel').textContent = '未连接设备'
    $('#dSerial').textContent = '模拟器管理不需要先连手机'
    $('#dAvatar').textContent = '·'
  }
}

function onDevices(devices) {
  state.devices = devices || []
  const usableNow = state.devices.filter((d) => d.state === 'device')
  // 没手动折过的话，按第一份真实设备快照定一次：有可用设备 → 折叠；一台都没有 → 展开
  if (!wifiUserChosen && !wifiAutoDecided) {
    wifiAutoDecided = true
    setWifiCollapsed(usableNow.length > 0, false)
  }
  // 设备从「有」变成「一台都没有」（拔线、断无线、删掉最后一个）时，展开无线调试面板当入口
  if (usableNow.length === 0 && lastUsableCount > 0) setWifiCollapsed(false, false)
  lastUsableCount = usableNow.length
  renderDevices()
  renderSaved()

  const cur = currentDevice()
  if (cur && cur.state === 'device') {
    // 状态变化后刷新信息
    if (state.current && (!state.info || state.info.serial !== state.current)) loadInfo()
  }
  if (!state.devices.length) {
    state.current = null
    if (api.tray && api.tray.setCurrent) api.tray.setCurrent('')
    state.info = null
    showMainEmpty()
    return
  }
  // 只在「能用的」里面挑，别把离线幽灵自动选中
  const usable = listedDevices()
  if (!state.current || !usable.some((d) => d.serial === state.current)) {
    const first = usable.find((d) => d.state === 'device') || usable[0]
    selectDevice(first ? first.serial : null)
  }
}

async function selectDevice(serial) {
  if (!serial) {
    state.current = null
    if (api.tray && api.tray.setCurrent) api.tray.setCurrent('')
    showMainEmpty()
    renderDevices()
    return
  }
  if (state.log.serial && state.log.serial !== serial) {
    await stopLogcat(true)
  }
  const changed = state.current !== serial
  state.current = serial
  // 同步给主进程，供系统托盘菜单给当前设备打勾
  if (api.tray && api.tray.setCurrent) api.tray.setCurrent(serial).catch(() => {})
  renderDevices()

  $('#mainEmpty').classList.add('hidden')
  $('#devicePane').classList.remove('hidden')

  const d = deviceBySerial(serial) || { serial, model: serial, state: 'unknown' }
  // 「转无线调试」只对 USB 连接有意义：已是无线连接时隐藏，避免无意义的入口
  $('#actTcpip')?.classList.toggle('hidden', !!d.wireless)
  $('#dModel').textContent = d.model || serial
  $('#dSerial').textContent =
    (d.addr || serial) + (d.wireless ? ' · 无线' : ' · USB') + ' · ' + (STATE_TEXT[d.state] || d.state)
  const av = $('#dAvatar')
  av.textContent = letterOf(d.model || serial)
  av.style.color = colorFor(serial)

  if (changed) {
    state.info = null
    state.apps = []
    state.appsMeta = { serial: '', loading: false, done: false }
    state.batch.sel.clear()
    if (state.batch.on) toggleBatch(false)
    $('#appList').innerHTML = '<div class="empty-mini">切到「应用」页自动加载</div>'
    state.fs = {
      path: '/sdcard',
      entries: [],
      sel: new Set(),
      anchor: '', // Shift 连续多选的锚点（与初始 state.fs 保持一致）
      deleting: new Set(), // 删除进行中的条目名（与初始 state.fs 保持一致）
      loading: false,
      error: '',
      serial: '',
      localDir: state.fs.localDir,
      showHidden: state.fs.showHidden
    }
    $('#fsList').innerHTML = '<div class="empty-mini">切到「文件」页自动加载</div>'
    perfReset()
    state.perf.procsLoaded = false
    $('#perfProcList').innerHTML = '<div class="empty-mini">点「刷新进程」查看</div>'
    $('#perfCrashList').innerHTML = '<div class="empty-mini">点「刷新崩溃」查看</div>'
    switchTab('overview')
  }
  if (d.state === 'device') loadInfo()
  else {
    $('#infoKv').innerHTML = `<div class="v" style="color:#ffb43a">设备未就绪（${esc(STATE_TEXT[d.state] || d.state)}）${
      d.state === 'unauthorized' ? '，请在手机上点「允许 USB 调试」' : ''
    }</div>`
  }
}

// ------------------------------------------------------------ 通用抽屉：设置 / 诊断 / 命令日志 / 历史 / 快捷键

function openUtil(title, sub, bodyHtml, footHtml) {
  $('#utilTitle').textContent = title
  $('#utilSub').textContent = sub || ''
  $('#utilBody').innerHTML = bodyHtml || ''
  $('#utilFoot').innerHTML = footHtml || ''
  $('#utilDrawer').classList.remove('hidden')
  $('#utilMask').classList.remove('hidden')
  $('#utilDrawer').setAttribute('aria-hidden', 'false')
  // 抽屉会盖在嵌入的 scrcpy 画面之上（子窗口总在最前面），先把它藏起来
  if (typeof scEmbedNudge === 'function') scEmbedNudge()
}

function closeUtil() {
  $('#utilDrawer').classList.add('hidden')
  $('#utilDrawer').classList.remove('drawer-wide')
  if ($('#appDrawer').classList.contains('hidden')) $('#utilMask').classList.add('hidden')
  $('#utilDrawer').setAttribute('aria-hidden', 'true')
  if (typeof scEmbedNudge === 'function') scEmbedNudge()
}

function utilOpen() {
  return !$('#utilDrawer').classList.contains('hidden')
}

async function setSetting(key, value) {
  state.settings[key] = value
  const r = await api.settings.set(key, value)
  if (!r.ok) toast('保存设置失败：' + r.error, 'error')
}

function openSettings() {
  const s = state.settings || {}
  const body = `
    <div class="drawer-sec">
      <div class="drawer-sec-title">连接</div>
      <label class="set-row">
        <div>
          <div class="set-name">启动时自动重连上次的无线设备</div>
          <div class="set-desc">断线后按 1s → 2s → 5s → 10s → 20s 退避重试</div>
        </div>
        <input type="checkbox" id="setAutoReconnect" ${s.autoReconnect !== false ? 'checked' : ''} />
      </label>
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">文件与截图</div>
      <div class="set-row set-row-col">
        <div>
          <div class="set-name">拖文件时的默认上传目录</div>
          <div class="set-desc">拖到设备列表 / 投屏画面的非 APK 文件都传到这个手机目录；拖到「文件」页里的某个目录行则传到那一层</div>
        </div>
        <div class="set-acts" style="width:100%">
          <input class="input mono" id="setUploadDir" spellcheck="false" style="flex:1 1 auto; min-width:0"
            placeholder="${DEFAULT_UPLOAD_DIR}" value="${esc(s.uploadDir || '')}" />
          <button class="btn ghost tiny" id="setUploadDirSave">保存</button>
          <button class="btn ghost tiny" id="setUploadDirReset">默认</button>
        </div>
      </div>
      <div class="set-row">
        <div>
          <div class="set-name">截图保存目录</div>
          <div class="set-desc" id="setShotDirText">${esc(s.shotDir || '默认：图片 / ADB手机管家')}</div>
        </div>
        <div class="set-acts">
          <button class="btn ghost tiny" id="setShotDirPick">选择…</button>
          <button class="btn ghost tiny" id="setShotDirReset">默认</button>
        </div>
      </div>
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">界面</div>
      <div class="set-row">
        <div>
          <div class="set-name">应用页默认筛选</div>
          <div class="set-desc">打开「应用」页时默认显示哪些应用</div>
        </div>
        <select class="input select" id="setAppFilter">
          <option value="third" ${s.defaultAppFilter === 'third' ? 'selected' : ''}>第三方</option>
          <option value="system" ${s.defaultAppFilter === 'system' ? 'selected' : ''}>系统</option>
          <option value="all" ${s.defaultAppFilter === 'all' ? 'selected' : ''}>全部</option>
        </select>
      </div>
      <div class="set-row">
        <div>
          <div class="set-name">性能采样间隔</div>
          <div class="set-desc">默认 2 秒；间隔越短越费电、也越占无线带宽</div>
        </div>
        <select class="input select" id="setPerfInterval">
          <option value="1000" ${Number(s.perfInterval) === 1000 ? 'selected' : ''}>1 秒</option>
          <option value="2000" ${Number(s.perfInterval) !== 1000 && Number(s.perfInterval) !== 5000 ? 'selected' : ''}>2 秒</option>
          <option value="5000" ${Number(s.perfInterval) === 5000 ? 'selected' : ''}>5 秒</option>
        </select>
      </div>
      <label class="set-row">
        <div>
          <div class="set-name">启用系统托盘</div>
          <div class="set-desc">开启时点关闭或最小化按钮都会缩到托盘（右键可切换设备 / 显示窗口 / 设置 / 退出）；关闭时点关闭按钮直接退出程序、最小化回到任务栏。默认开启，立即生效。</div>
        </div>
        <input type="checkbox" id="setTrayEnabled" ${s.trayEnabled !== false ? 'checked' : ''} />
      </label>
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">全局快捷键</div>
      <label class="set-row">
        <div>
          <div class="set-name">启用全局快捷键</div>
          <div class="set-desc">窗口缩到托盘、没有焦点时也能触发。点输入框后直接按下组合键即可录制（至少带一个 Ctrl/Alt/Shift）</div>
        </div>
        <input type="checkbox" id="setHotkeysEnabled" ${s.hotkeysEnabled !== false ? 'checked' : ''} />
      </label>
      <div id="hotkeyRows" class="hk-rows"></div>
      <div class="set-acts" style="padding:2px 0 4px">
        <button class="btn ghost tiny" id="setHotkeyReset">恢复默认按键</button>
        <span class="dim" id="hotkeyHint" style="font-size:11px"></span>
      </div>
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">adb</div>
      <div class="set-row">
        <div>
          <div class="set-name">当前使用的 adb</div>
          <div class="set-desc" id="setAdbPath">—</div>
        </div>
        <div class="set-acts">
          <button class="btn ghost tiny" id="setAdbPick">选择…</button>
          <button class="btn ghost tiny" id="setAdbRestart">重启服务</button>
        </div>
      </div>
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">配置文件</div>
      <div class="set-row">
        <div>
          <div class="set-name">设置存放位置</div>
          <div class="set-desc" id="setCfgPath">—</div>
        </div>
        <div class="set-acts">
          <button class="btn ghost tiny" id="setCfgOpen">打开目录</button>
          <button class="btn ghost tiny" id="setCfgReset">恢复默认</button>
        </div>
      </div>
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">关于</div>
      <div class="set-row">
        <div>
          <div class="set-name">当前版本 <span class="mono" id="setVer">—</span></div>
          <div class="set-desc" id="setUpdateMsg">从 GitHub 的 release 检查有没有新版，可直接在这里下载</div>
        </div>
        <div class="set-acts">
          <button class="btn ghost tiny" id="setCheckUpdate">检查更新</button>
          <button class="btn primary tiny hidden" id="setUpdateDownload">下载更新</button>
          <button class="btn ghost tiny hidden" id="setUpdateInstall">立即安装</button>
          <button class="btn icon sm hidden" id="setOpenDownloadDir" title="打开下载文件位置" aria-label="打开下载文件位置">📁</button>
          <button class="btn icon sm hidden" id="setOpenRelease" title="打开发布页" aria-label="打开发布页">↗</button>
        </div>
      </div>
      <div id="setUpdateNotes" class="set-update-notes hidden"></div>
      <div id="setUpdateProg" class="sc-progress hidden"><div class="sc-bar"><i></i></div><div class="sc-ptext"></div></div>
    </div>`
  openUtil('设置', '只影响本机，随时可改', body, '<button class="btn ghost" id="utilFootClose">关闭</button>')
  $('#setCfgPath').textContent = state.configFile || '—'

  // adb：显示来源与路径；默认优先系统 adb、没有才用内置，手动「选择…」仍可显式覆盖
  const adbText = () => {
    const v = state.adbVersion || {}
    if (!v.path) return '未找到 adb（系统 PATH / SDK / 内置都没有），点「选择…」指定一个 adb.exe'
    return `${v.clientVersion || ''}${v.sourceText ? ' · ' + v.sourceText : ''} · ${v.path}`
  }
  $('#setAdbPath').textContent = adbText()
  $('#setAdbPick').addEventListener('click', async () => {
    const r = await api.adb.pickPath()
    if (!r.ok) return toast('设置失败：' + r.error, 'error')
    if (r.data.canceled) return
    renderAdb(r.data.version)
    $('#setAdbPath').textContent = adbText()
    toast('adb 已切换：' + r.data.path, 'success')
  })
  $('#setAdbRestart').addEventListener('click', async () => {
    const btn = $('#setAdbRestart')
    btn.disabled = true
    toast('正在重启 adb 服务…')
    const r = await api.adb.restart()
    btn.disabled = false
    if (!r.ok) return toast('重启失败：' + r.error, 'error')
    renderAdb(r.data)
    $('#setAdbPath').textContent = adbText()
    toast('adb 服务已重启', 'success')
    const list = await api.devices.list()
    if (list.ok) onDevices(list.data)
  })

  // 关于 / 检查更新：读当前版本，点按钮才联网查 GitHub release；发现新版可在应用内直接下载
  // 便携版下便携包（存到便携 exe 所在目录），安装版下安装包（存到系统下载目录）
  api.app.version().then((r) => {
    if (r.ok) $('#setVer').textContent = 'v' + r.data.version
  })
  updRender()
  $('#setCheckUpdate').addEventListener('click', async () => {
    const btn = $('#setCheckUpdate')
    btn.disabled = true
    $('#setUpdateMsg').textContent = '正在检查…'
    const r = await api.app.checkUpdate()
    btn.disabled = false
    if (!r.ok) {
      $('#setUpdateMsg').textContent = '检查失败：' + r.error
      return
    }
    const d = r.data
    const portable = d.mode === 'portable'
    state.update.hasUpdate = !!d.hasUpdate
    state.update.latest = d.latest || ''
    state.update.current = d.current || ''
    state.update.url = d.url || RELEASE_URL
    state.update.mode = portable ? 'portable' : 'setup'
    state.update.notes = d.notes || ''
    if (d.hasUpdate) {
      if (state.update.phase !== 'done') state.update.phase = 'ready'
      const date = d.publishedAt ? new Date(d.publishedAt).toLocaleDateString('zh-CN') : ''
      const asset = portable ? d.portable : d.setup
      const size = asset && asset.size ? ` · ${portable ? '便携版' : '安装包'} ${scFmtBytes(asset.size)}` : ''
      $('#setUpdateMsg').innerHTML = `发现新版 <b>v${esc(d.latest)}</b>（当前 v${esc(d.current)}）${
        date ? ' · ' + date : ''
      }${size}`
    } else {
      state.update.phase = 'idle'
      $('#setUpdateMsg').textContent = `已是最新版本（v${d.current}）`
    }
    updRender()
  })
  $('#setUpdateDownload').addEventListener('click', async () => {
    const u = state.update
    if (u.phase === 'downloading' || u.phase === 'meta') {
      await api.app.updateCancel()
      return
    }
    u.phase = 'meta'
    u.error = ''
    u.got = 0
    u.pct = 0
    updRender()
    const r = await api.app.updateDownload(u.mode)
    if (!r.ok) {
      u.phase = 'error'
      u.error = r.error
      updRender()
      return
    }
    u.phase = 'done'
    u.path = r.data.path
    u.name = r.data.name
    u.latest = r.data.version
    u.total = r.data.size
    u.inAppDir = !!r.data.inAppDir
    updRender()
  })
  // 下载完成后点这里：先关闭本程序 → 替换/复制新文件 → 完成后自动重新打开。
  // 便携版走 VBS 帮手原地替换并重启（同目录），安装版启动安装包由它接管替换与重启；
  // 包不在程序目录时只能打开所在文件夹让用户手动替换（非破坏性，不确认）。
  $('#setUpdateInstall').addEventListener('click', async () => {
    const u = state.update
    if (!u.path) return
    if (u.mode === 'portable' && !u.inAppDir) {
      const r = await api.app.updateReveal(u.path)
      if (!r.ok) return toast('打开失败：' + r.error, 'error')
      return
    }
    // 覆盖当前程序属于重要操作，先二次确认，并把「关闭→替换/复制→自动打开」讲清楚
    const flow =
      u.mode === 'portable'
        ? `将先关闭本程序，再用刚下载的 v${u.latest || ''} 覆盖当前程序，替换完成后自动重新打开。`
        : `将先关闭本程序并启动安装包，完成升级后自动重新打开。`
    if (!confirm(`确认更新到 v${u.latest || ''}？\n\n${flow}\n\n过程中请勿手动关闭程序或移动程序文件。继续？`)) return
    const btn = $('#setUpdateInstall')
    btn.disabled = true
    if (u.mode === 'portable') {
      const r = await api.app.updateApply(u.path)
      if (!r.ok) {
        btn.disabled = false
        return toast('替换失败：' + r.error, 'error')
      }
      toast('正在关闭并替换程序，完成后会自动重新打开', 'success')
      return
    }
    const r = await api.app.updateInstall(u.path)
    if (!r.ok) {
      btn.disabled = false
      return toast('启动安装包失败：' + r.error, 'error')
    }
    toast('安装程序已启动，本程序将自动关闭', 'success')
  })
  $('#setOpenRelease').addEventListener('click', () => {
    api.misc.openExternal(state.update.url || RELEASE_URL)
  })
  // 文件按钮：在资源管理器里定位到刚下载的更新包文件本身（非破坏性，不需确认）。
  // 该按钮只在 phase=done 时显示，u.path 一定有值；万一没有则退回打开下载目录。
  $('#setOpenDownloadDir').addEventListener('click', async () => {
    const u = state.update
    if (!u.path) {
      const r = await api.app.openDownloadDir()
      if (!r.ok) return toast('打开下载目录失败：' + r.error, 'error')
      return
    }
    const r = await api.app.updateReveal(u.path)
    if (!r.ok) return toast('定位更新文件失败：' + r.error, 'error')
  })

  $('#setAutoReconnect').addEventListener('change', (e) => {
    setSetting('autoReconnect', e.target.checked)
    $('#autoReconnect').checked = e.target.checked
  })
  // 托盘开关：持久化 + 让主进程即时创建/销毁托盘图标、切换关闭按钮行为
  $('#setTrayEnabled').addEventListener('change', async (e) => {
    const v = !!e.target.checked
    state.settings.trayEnabled = v
    const r = await api.tray.setEnabled(v)
    if (!r.ok) {
      e.target.checked = !v
      state.settings.trayEnabled = !v
      return toast('设置托盘失败：' + r.error, 'error')
    }
    toast(v ? '已启用系统托盘：关闭或最小化窗口都会缩到托盘' : '已关闭系统托盘：关闭窗口将直接退出，最小化回到任务栏', 'success')
  })

  // 全局快捷键：异步拉定义与当前绑定，渲染成可录制的输入框
  renderHotkeySettings()

  const saveUploadDir = async () => {
    const input = $('#setUploadDir')
    const raw = String(input.value || '').trim()
    const norm = raw ? '/' + raw.replace(/^\/+/, '').replace(/\/+$/, '') : DEFAULT_UPLOAD_DIR
    if (raw && norm === '/') return toast('目录至少要有一层，例如 /sdcard/Download', 'error')
    await setSetting('uploadDir', norm === DEFAULT_UPLOAD_DIR ? '' : norm)
    input.value = norm === DEFAULT_UPLOAD_DIR ? '' : norm
    toast('拖文件默认上传到 ' + uploadDir(), 'success')
  }
  $('#setUploadDirSave').addEventListener('click', saveUploadDir)
  $('#setUploadDir').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveUploadDir()
    if (e.key === 'Escape') e.target.value = state.settings.uploadDir || ''
  })
  $('#setUploadDirReset').addEventListener('click', async () => {
    await setSetting('uploadDir', '')
    $('#setUploadDir').value = ''
    toast('已改回 ' + DEFAULT_UPLOAD_DIR, 'success')
  })
  $('#setShotDirPick').addEventListener('click', async () => {
    const r = await api.fs.pickDir()
    if (!r.ok) return toast('选择失败：' + r.error, 'error')
    if (r.data.canceled) return
    await setSetting('shotDir', r.data.dir)
    $('#setShotDirText').textContent = r.data.dir
    toast('截图将保存到 ' + r.data.dir)
  })
  $('#setShotDirReset').addEventListener('click', async () => {
    await setSetting('shotDir', '')
    $('#setShotDirText').textContent = '默认：图片 / ADB手机管家'
  })
  $('#setAppFilter').addEventListener('change', (e) => {
    setSetting('defaultAppFilter', e.target.value)
    state.appFilter = e.target.value
    $$('#appFilter button').forEach((b) => b.classList.toggle('active', b.dataset.f === e.target.value))
    renderApps()
  })
  $('#setPerfInterval').addEventListener('change', (e) => {
    const v = Number(e.target.value)
    setSetting('perfInterval', v)
    state.perf.interval = v
    $('#perfInterval').value = String(v)
  })
  $('#setCfgOpen').addEventListener('click', () => {
    if (state.configFile) api.misc.showItem(state.configFile)
  })
  $('#setCfgReset').addEventListener('click', () => {
    if (!confirm('恢复默认设置？不会删除已保存的设备和连接历史。')) return
    ;['autoReconnect', 'defaultAppFilter', 'perfInterval', 'shotDir', 'uploadDir', 'customCmds'].forEach((k) => {
      const def = {
        autoReconnect: true,
        defaultAppFilter: 'third',
        perfInterval: 2000,
        shotDir: '',
        uploadDir: '',
        customCmds: []
      }[k]
      setSetting(k, def)
    })
    state.appFilter = 'third'
    state.perf.interval = 2000
    $('#autoReconnect').checked = true
    // 托盘默认开启，且要真正重建图标/切换关闭、最小化行为
    state.settings.trayEnabled = true
    if ($('#setTrayEnabled')) $('#setTrayEnabled').checked = true
    if (api.tray && api.tray.setEnabled) api.tray.setEnabled(true)
    // 全局快捷键也恢复默认并重新注册
    state.settings.hotkeysEnabled = true
    if ($('#setHotkeysEnabled')) $('#setHotkeysEnabled').checked = true
    if (api.hotkey) {
      api.hotkey.setEnabled(true)
      api.hotkey.reset()
    }
    toast('已恢复默认设置，重新打开设置可确认')
  })
}

// ------------------------------------------------------------ 全局快捷键设置
// Electron accelerator 显示成人类可读文本
function hkPretty(acc) {
  return String(acc || '')
    .replace(/CommandOrControl/g, navigator.platform && /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl')
    .replace(/\+/g, ' + ')
}

// 从一个 keydown 事件生成 Electron accelerator 字符串；返回 '' 表示只是按了修饰键
function hkFromEvent(e) {
  const parts = []
  if (e.ctrlKey || e.metaKey) parts.push('CommandOrControl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  let key = e.key
  // 只按了修饰键时不提交
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(key)) return ''
  const map = { ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Escape: 'Esc' }
  key = map[key] || key
  if (key.length === 1) key = key.toUpperCase()
  parts.push(key)
  return parts.join('+')
}

async function renderHotkeySettings() {
  const box = $('#hotkeyRows')
  if (!box || !api.hotkey) return
  let info
  try {
    info = await api.hotkey.defs()
  } catch {
    return
  }
  if (!box.isConnected) return // 抽屉可能已被关掉
  const enabled = $('#setHotkeysEnabled') ? $('#setHotkeysEnabled').checked : info.enabled
  const defs = info.defs || []
  const binds = info.bindings || {}
  box.innerHTML = defs
    .map(
      (d) => `<div class="hk-row">
        <span class="hk-label">${esc(d.label)}</span>
        <button type="button" class="btn ghost tiny hk-input" data-action="${esc(d.key)}" title="点击后按下组合键录制">${esc(hkPretty(binds[d.key] || d.def))}</button>
      </div>`
    )
    .join('')
  box.classList.toggle('disabled', !enabled)
  const hint = $('#hotkeyHint')
  if (hint) hint.textContent = info.conflicts ? '' : ''
  Array.from(box.querySelectorAll('.hk-input')).forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action
      const old = btn.textContent
      btn.classList.add('recording')
      btn.textContent = '请按下组合键…'
      const onKey = async (e) => {
        if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
          cleanup()
          btn.textContent = old
          return
        }
        const acc = hkFromEvent(e)
        if (!acc) return // 只是修饰键，继续等
        e.preventDefault()
        cleanup()
        try {
          const r = await api.hotkey.setBinding(action, acc)
          btn.textContent = hkPretty(acc)
          if (r && r.conflicts && r.conflicts.length) toast('这个组合键可能被其它程序占用，未能生效', 'error')
          else toast('快捷键已更新：' + hkPretty(acc), 'success')
        } catch (err) {
          btn.textContent = old
          toast('设置快捷键失败：' + (err.message || err), 'error')
        }
      }
      const cleanup = () => {
        document.removeEventListener('keydown', onKey, true)
        btn.classList.remove('recording')
      }
      // 捕获阶段监听，先于应用内快捷键处理
      document.addEventListener('keydown', onKey, true)
    })
  })
  const reset = $('#setHotkeyReset')
  if (reset && !reset._hkBound) {
    reset._hkBound = true
    reset.addEventListener('click', async () => {
      try {
        await api.hotkey.reset()
        await renderHotkeySettings()
        toast('快捷键已恢复默认', 'success')
      } catch (e) {
        toast('恢复失败：' + (e.message || e), 'error')
      }
    })
  }
  const enable = $('#setHotkeysEnabled')
  if (enable && !enable._hkBound) {
    enable._hkBound = true
    enable.addEventListener('change', async (e) => {
      const v = !!e.target.checked
      state.settings.hotkeysEnabled = v
      try {
        await api.hotkey.setEnabled(v)
        box.classList.toggle('disabled', !v)
        toast(v ? '全局快捷键已启用' : '全局快捷键已关闭', 'success')
      } catch (err) {
        e.target.checked = !v
        state.settings.hotkeysEnabled = !v
        toast('设置失败：' + (err.message || err), 'error')
      }
    })
  }
}

// 把 GitHub release body（markdown 子集）安全地渲染成 HTML：先转义再识别少量标记
function renderReleaseNotes(md) {
  const inline = (s) =>
    s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^*])\*([^*]+)\*/g, '$1<i>$2</i>')
  const out = []
  let list = false
  const closeList = () => {
    if (list) {
      out.push('</ul>')
      list = false
    }
  }
  for (const raw of String(md || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) {
      closeList()
      continue
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line)
    if (h) {
      closeList()
      out.push(`<div class="rn-h">${inline(esc(h[2]))}</div>`)
      continue
    }
    const li = /^[-*+]\s+(.*)$/.exec(line)
    if (li) {
      if (!list) {
        out.push('<ul class="rn-ul">')
        list = true
      }
      out.push(`<li>${inline(esc(li[1]))}</li>`)
      continue
    }
    closeList()
    out.push(`<div class="rn-p">${inline(esc(line))}</div>`)
  }
  closeList()
  return out.join('')
}

// 设置「关于」里的更新状态渲染：设置抽屉没打开时直接返回，状态留在 state.update
function updRender() {
  const msg = $('#setUpdateMsg')
  const prog = $('#setUpdateProg')
  const dl = $('#setUpdateDownload')
  const inst = $('#setUpdateInstall')
  const rel = $('#setOpenRelease')
  const dlDir = $('#setOpenDownloadDir')
  if (!msg || !prog || !dl || !inst || !rel || !dlDir) return
  // 「打开下载文件位置」只在检查过更新、且确实下载完成后才显示：
  // 此时下载目录里才有我们刚下的安装包，按钮才有意义；其它阶段一律隐藏。
  const u = state.update
  dlDir.classList.toggle('hidden', u.phase !== 'done')
  const portable = u.mode === 'portable'
  const busy = u.phase === 'meta' || u.phase === 'downloading'
  prog.classList.toggle('hidden', !(busy || u.phase === 'done' || u.phase === 'error' || u.phase === 'cancel'))
  prog.classList.toggle('err', u.phase === 'error')
  const bar = prog.querySelector('.sc-bar > i')
  const txt = prog.querySelector('.sc-ptext')
  if (bar) bar.style.width = (u.phase === 'done' ? 100 : u.pct || 0) + '%'
  if (txt) {
    if (u.phase === 'meta') txt.textContent = '正在获取下载信息…'
    else if (u.phase === 'downloading')
      txt.textContent = `${u.latest ? 'v' + u.latest + ' · ' : ''}${scFmtBytes(u.got)} / ${scFmtBytes(
        u.total
      )} · ${u.pct || 0}%`
    else if (u.phase === 'done') txt.textContent = `已保存 ${u.name}（${scFmtBytes(u.total)}）· ${u.path}`
    else if (u.phase === 'error') txt.textContent = '下载失败：' + (u.error || '未知错误')
    else if (u.phase === 'cancel') txt.textContent = '已取消下载'
  }
  dl.classList.toggle('hidden', !u.hasUpdate || u.phase === 'done')
  dl.textContent = busy
    ? '取消下载'
    : u.phase === 'error' || u.phase === 'cancel'
      ? '重试下载'
      : portable
        ? '下载便携版'
        : '下载更新'
  inst.classList.toggle('hidden', u.phase !== 'done')
  inst.disabled = false
  inst.textContent = portable ? (u.inAppDir ? '立即更新' : '打开所在文件夹') : '立即安装'
  // 发布页是常驻入口：不管有没有新版都能点开看 releases，不随 hasUpdate 隐藏
  rel.classList.remove('hidden')
  if (u.phase === 'done') {
    msg.innerHTML = portable
      ? u.inAppDir
        ? `已下载 <b>v${esc(u.latest)}</b> 便携版，点「立即更新」自动替换并重启（会先退出本程序）`
        : `已下载 <b>v${esc(u.latest)}</b> 便携版。退出本程序后运行它即可，旧文件可以直接删`
      : `已下载 <b>v${esc(u.latest)}</b>（当前 v${esc(u.current || '')}），点「立即安装」升级`
  } else if (busy) {
    msg.innerHTML = portable
      ? `正在下载新版 <b>v${esc(u.latest || '')}</b> 便携版，完成后替换当前程序即可`
      : `正在下载新版 <b>v${esc(u.latest || '')}</b>，完成后可直接安装`
  }
  // 有新版本时把 release 更新说明渲染出来（下载过程中也保留，方便边下边看）
  const notesBox = $('#setUpdateNotes')
  if (notesBox) {
    const show = !!u.hasUpdate && !!u.notes
    notesBox.classList.toggle('hidden', !show)
    if (show) {
      notesBox.innerHTML =
        `<div class="rn-title">v${esc(u.latest || '')} 更新说明</div>` + renderReleaseNotes(u.notes)
    }
  }
}

async function openDiag() {
  openUtil('诊断', '检查 adb / 端口 / 授权 / 无线链路', '<div class="drawer-loading">正在检查…</div>', '')
  renderDiagFoot()
  const r = await api.diag.run()
  if (!r.ok) {
    $('#utilBody').innerHTML = `<div class="fs-err">诊断失败：${esc(r.error)}</div>`
    return
  }
  const checks = r.data.checks || []
  const bad = checks.filter((c) => c.state === 'bad').length
  const warn = checks.filter((c) => c.state === 'warn').length
  $('#utilSub').textContent = bad
    ? `${bad} 项有问题，${warn} 项注意`
    : warn
      ? `基本正常，${warn} 项注意`
      : '全部正常'
  $('#utilBody').innerHTML = checks
    .map(
      (c) =>
        `<div class="diag-row ${c.state}">` +
        `<span class="dot"></span>` +
        `<div class="diag-main"><div class="diag-name">${esc(c.name)}</div>` +
        `<div class="diag-detail">${esc(c.detail || '')}</div>` +
        (c.hint ? `<div class="diag-hint">${esc(c.hint)}</div>` : '') +
        '</div></div>'
    )
    .join('')
}

function renderDiagFoot() {
  const manual = (state.adbVersion && state.adbVersion.source) === 'manual'
  $('#utilFoot').innerHTML =
    '<button class="btn ghost" id="diagRerun">重新诊断</button>' +
    '<button class="btn ghost" id="diagRestart">重启 adb 服务</button>' +
    (manual ? '<button class="btn ghost" id="diagAdbAuto">恢复自动选 adb</button>' : '') +
    '<button class="btn ghost" id="diagCopy">复制结果</button>' +
    '<button class="btn ghost" id="utilFootClose">关闭</button>'
  $('#diagRerun').addEventListener('click', openDiag)
  if (manual) {
    $('#diagAdbAuto').addEventListener('click', async () => {
      toast('正在按「环境变量 → 系统 PATH → SDK → 内置兜底」重新选择 adb…')
      const r = await api.adb.resetPath()
      if (r && r.ok) {
        renderAdb(r.data.version)
        toast('已改用「' + (r.data.version.sourceText || '自动') + '」的 adb', 'success')
        openDiag()
      } else toast('恢复失败：' + (r && r.error), 'error')
    })
  }
  $('#diagRestart').addEventListener('click', async () => {
    toast('正在重启 adb 服务…')
    const r = await api.adb.restart()
    if (r.ok) {
      toast('已重启', 'success')
      openDiag()
    } else toast('重启失败：' + r.error, 'error')
  })
  $('#diagCopy').addEventListener('click', () => {
    const lines = $$('#utilBody .diag-row').map((el) => {
      const name = el.querySelector('.diag-name').textContent
      const detail = el.querySelector('.diag-detail').textContent
      const hint = el.querySelector('.diag-hint')
      return `${name}：${detail}${hint ? '（' + hint.textContent + '）' : ''}`
    })
    copyText(lines.join('\n'))
  })
  $('#utilFootClose').addEventListener('click', closeUtil)
}

let cmdLogFilter = ''

async function openCmdLog() {
  const body = `
    <div class="toolbar wrap" style="padding:0 0 10px">
      <input class="input flex1" id="cmdLogFilter" placeholder="过滤命令（包名 / install / shell …）" value="${esc(
        cmdLogFilter
      )}" />
      <button class="btn ghost" id="cmdLogReload">刷新</button>
    </div>
    <div id="cmdLogList" class="cmdlog-list"><div class="drawer-loading">读取中…</div></div>`
  openUtil('命令日志', '所有 adb 调用都可回看 / 复制 / 重放', body, '')
  renderCmdLogFoot()
  $('#cmdLogFilter').addEventListener('input', (e) => {
    cmdLogFilter = e.target.value
    renderCmdLogList()
  })
  $('#cmdLogReload').addEventListener('click', renderCmdLogList)
  renderCmdLogList()
}

function renderCmdLogFoot() {
  $('#utilFoot').innerHTML =
    '<button class="btn ghost" id="cmdLogCopy">复制全部</button>' +
    '<button class="btn ghost" id="cmdLogClear">清空</button>' +
    '<button class="btn ghost" id="utilFootClose">关闭</button>'
  $('#cmdLogCopy').addEventListener('click', () => {
    const rows = $$('#cmdLogList .cmdlog-row').map((el) => el.dataset.cmd || '')
    if (!rows.length) return toast('没有可复制的命令', 'error')
    copyText(rows.join('\n'))
  })
  $('#cmdLogClear').addEventListener('click', async () => {
    await api.diag.logClear()
    renderCmdLogList()
  })
  $('#utilFootClose').addEventListener('click', closeUtil)
}

async function renderCmdLogList() {
  const box = $('#cmdLogList')
  if (!box) return
  const r = await api.diag.log()
  if (!r.ok) {
    box.innerHTML = `<div class="fs-err">读取失败：${esc(r.error)}</div>`
    return
  }
  const all = (r.data || []).slice().reverse()
  const key = cmdLogFilter.trim().toLowerCase()
  const list = key ? all.filter((e) => e.cmd.toLowerCase().includes(key)) : all
  if (!list.length) {
    box.innerHTML = '<div class="empty-mini">还没有命令记录（或者被过滤光了）</div>'
    return
  }
  box.innerHTML = list
    .map((e) => {
      const t = new Date(e.ts)
      const hh = String(t.getHours()).padStart(2, '0')
      const mm = String(t.getMinutes()).padStart(2, '0')
      const ss = String(t.getSeconds()).padStart(2, '0')
      return `<div class="cmdlog-row ${e.ok ? '' : 'bad'}" data-cmd="${esc(e.cmd)}" data-id="${e.id}">
        <div class="cmdlog-top">
          <span class="cmdlog-time">${hh}:${mm}:${ss}</span>
          <span class="cmdlog-cmd">${esc(e.cmd)}</span>
          <span class="cmdlog-ms">${e.ms}ms</span>
        </div>
        ${e.out ? `<div class="cmdlog-out">${esc(e.out.split(/\r?\n/).slice(0, 4).join('\n'))}</div>` : ''}
      </div>`
    })
    .join('')
  $$('#cmdLogList .cmdlog-row').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.id
      showMenu(
        { clientX: window.innerWidth - 220, clientY: 120 },
        [
          { label: '重放这条命令', onClick: () => replayCmd(id) },
          { label: '复制命令', onClick: () => copyText(el.dataset.cmd) }
        ]
      )
    })
  })
}

async function replayCmd(id) {
  toast('正在重放…')
  const r = await api.diag.replay(id)
  if (!r.ok) return toast('重放失败：' + r.error, 'error')
  toast(`重放完成（exit ${r.data.code}）：\n${(r.data.out || '无输出').slice(0, 200)}`, r.data.ok ? 'success' : 'error')
  renderCmdLogList()
}

async function openHistory() {
  openUtil('连接历史', '最近 80 条连接/失败记录', '<div class="drawer-loading">读取中…</div>', '')
  const r = await api.wireless.history()
  const rows = r.ok ? r.data || [] : []
  const body = rows.length
    ? rows
        .map((h) => {
          const t = new Date(h.ts)
          const stamp = `${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')} ${String(
            t.getHours()
          ).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
          return `<div class="hist-row ${h.success ? 'ok' : 'bad'}">
            <span class="dot"></span>
            <div class="hist-main">
              <div class="hist-target">${esc(h.label ? h.label + ' · ' : '')}${esc(h.target || h.host + ':' + h.port)}</div>
              <div class="hist-detail">${h.success ? '连接成功' : esc(h.reason || '失败')}</div>
            </div>
            <span class="hist-time">${stamp}</span>
          </div>`
        })
        .join('')
    : '<div class="empty-mini">还没有连接记录</div>'
  $('#utilBody').innerHTML = body
  $('#utilFoot').innerHTML =
    '<button class="btn ghost" id="histClear">清空历史</button><button class="btn ghost" id="utilFootClose">关闭</button>'
  $('#histClear').addEventListener('click', async () => {
    if (!confirm('清空连接历史？')) return
    await api.wireless.clearHistory()
    openHistory()
  })
  $('#utilFootClose').addEventListener('click', closeUtil)
}

function openHelp() {
  const rows = [
    ['Ctrl + 1…7', '切换标签页（概览/应用/文件/性能/截图/Logcat/终端）'],
    ['F5', '刷新当前页数据'],
    ['Ctrl + Shift + S', '立即截屏'],
    ['Ctrl + K', '命令日志'],
    ['Ctrl + D', '一键诊断'],
    ['Ctrl + ,', '设置'],
    ['Esc', '关闭抽屉 / 右键菜单'],
    ['右键设备行', '查看详情、复制地址；残留模拟器可关闭/断开/强制结束'],
    ['右键残留模拟器', '关闭残留 · 断开 adb · 强制结束进程（均需确认）'],
    ['右键重复的连接', '断开带 (2) 编号的重复 mDNS 连接（保留主连接，需确认）'],
    ['右键文件行', '打开、下载、重命名、复制路径、删除'],
    ['拖 APK 到设备', '直接安装（可多选）'],
    ['拖本机文件到文件页', '上传到当前手机目录']
  ]
  openUtil(
    '快捷键与技巧',
    '常用操作一览',
    `<div class="drawer-sec">${rows
      .map(
        ([k, v]) =>
          `<div class="drow"><div class="dk mono" style="min-width:132px">${esc(k)}</div><div class="dv">${esc(v)}</div></div>`
      )
      .join('')}</div>`,
    '<button class="btn ghost" id="utilFootClose">知道了</button>'
  )
  $('#utilFootClose').addEventListener('click', closeUtil)
}

// ------------------------------------------------------------ 设备信息

async function loadInfo() {
  const serial = curSerial()
  if (!serial) return
  const box = $('#infoKv')
  box.innerHTML = '<div class="k">状态</div><div class="v"><span class="spinner"></span>读取中…</div>'
  const r = await api.devices.info(serial)
  if (state.current !== serial) return
  if (!r.ok) {
    box.innerHTML = `<div class="k">错误</div><div class="v" style="color:#ff8f8f">${esc(r.error)}</div>`
    return
  }
  const i = r.data
  state.info = i
  const batteryBar =
    i.battery.level == null
      ? ''
      : `<div class="bar ${i.battery.level < 20 ? 'warn' : ''}"><i style="width:${i.battery.level}%"></i></div>`
  const storageBar = i.storage
    ? `<div class="bar ${i.storage.pct > 88 ? 'warn' : ''}"><i style="width:${i.storage.pct}%"></i></div>`
    : ''

  box.innerHTML = `
    <div class="k">型号</div><div class="v">${esc(i.marketName || i.model || '—')}</div>
    <div class="k">品牌</div><div class="v">${esc(i.brand || '—')}</div>
    <div class="k">系统版本</div><div class="v">Android ${esc(i.android || '—')} <span class="dim">(SDK ${esc(i.sdk || '—')})</span></div>
    <div class="k">芯片</div><div class="v mono">${esc(i.soc || '—')}</div>
    <div class="k">分辨率</div><div class="v mono">${esc(i.resolution || '—')}${
      i.resolutionOverride ? ` <span class="dim">→ ${esc(i.resolutionOverride)}</span>` : ''
    }</div>
    <div class="k">屏幕密度</div><div class="v mono">${esc(i.density || '—')} dpi${
      i.densityOverride ? ` <span class="dim">→ ${esc(i.densityOverride)}</span>` : ''
    }</div>
    <div class="k">ABI</div><div class="v mono">${esc(i.abi || '—')}</div>
    <div class="k">电量</div><div class="v">${i.battery.level == null ? '—' : i.battery.level + '%'}
      ${i.battery.charging ? '<span style="color:#33cc7a"> · 充电中</span>' : ''}
      ${i.battery.temperature ? `<span class="dim"> · ${esc(i.battery.temperature)}°C</span>` : ''}
      ${batteryBar}</div>
    <div class="k">存储</div><div class="v">${esc(i.storageText || '—')}${storageBar}</div>
    <div class="k">无线 IP</div><div class="v mono">${esc(i.lanIp || '未连接 Wi-Fi')}</div>
  `

  const dev = deviceBySerial(serial) || {}
  const shownSerial = dev.addr || i.serial
  $('#infoExtra').innerHTML = `
    <div class="k">序列号</div><div class="v mono">${esc(shownSerial)}</div>
    <div class="k">设备代号</div><div class="v mono">${esc(i.device || '—')}</div>
    <div class="k">编译日期</div><div class="v mono">${esc(i.uptime || '—')}</div>
    <div class="k">指纹</div><div class="v mono" style="font-size:11px">${esc(i.fingerprint || '—')}</div>
  `
}

// ------------------------------------------------------------ 无线连接

function latClass(ms) {
  if (ms == null) return ''
  if (ms < 120) return 'good'
  if (ms < 450) return 'warn'
  return 'bad'
}

function savedOnline(w) {
  const addr = `${w.host}:${w.port}`
  const dev = state.devices.find((d) => d.serial === addr || d.addr === addr)
  return dev && dev.state === 'device' ? dev : null
}

function renderSaved() {
  const box = $('#savedList')
  const list = state.saved || []
  if (!list.length) {
    box.innerHTML = '<div class="empty-mini">连接成功后会自动记在这里</div>'
    return
  }
  box.innerHTML = list
    .map((w) => {
      const addr = `${w.host}:${w.port}`
      const dev = savedOnline(w)
      const online = !!dev
      const retry = state.retry[addr]
      const lat = dev ? state.latency[dev.serial] : null
      let status
      if (online) {
        status =
          lat && lat.ok
            ? `<span class="lat ${latClass(lat.ms)}">${lat.ms}ms</span>`
            : '<span style="color:var(--green)">已连接</span>'
      } else if (retry) {
        status = `<span style="color:var(--amber)">重连中 · 第 ${retry.attempt} 次</span>`
      } else if (w.lastError) {
        status = `<span style="color:var(--red)" title="${esc(w.lastError)}">${esc(w.lastError)}</span>`
      } else {
        status = w.lastConnected ? timeAgo(w.lastConnected) : '未连接'
      }
      return `<div class="saved-item ${online ? 'online' : ''}" data-id="${esc(w.id)}" title="${esc(addr)}">
        <span class="sdot"></span>
        <div style="min-width:0">
          <div class="saddr">${esc(w.label || addr)}${
            w.group ? `<span class="sgroup">${esc(w.group)}</span>` : ''
          }</div>
          <div class="slast">${status}${w.label ? `<span class="dim"> · ${esc(addr)}</span>` : ''}</div>
        </div>
        <button class="del" title="删除">×</button>
      </div>`
    })
    .join('')

  $$('#savedList .saved-item').forEach((el) => {
    const w = list.find((x) => x.id === el.dataset.id)
    el.addEventListener('click', (e) => {
      if (e.target.classList.contains('del')) return
      $('#wHost').value = w.host
      $('#wPort').value = w.port
      doConnect()
    })
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      showMenu(e, [
        {
          label: '重命名（别名）',
          onClick: () => renameSaved(w)
        },
        { label: '设置分组', onClick: () => setGroup(w) },
        { label: '复制地址', onClick: () => copyText(`${w.host}:${w.port}`) },
        { label: '连接历史', onClick: () => openHistory() },
        {
          label: '删除这条记录',
          danger: true,
          onClick: async () => {
            const r = await api.wireless.remove(w.id)
            if (r.ok) {
              state.saved = r.data
              renderSaved()
              toast('已删除记录')
            }
          }
        }
      ])
    })
    el.querySelector('.del').addEventListener('click', async (e) => {
      e.stopPropagation()
      const r = await api.wireless.remove(w.id)
      if (r.ok) {
        state.saved = r.data
        renderSaved()
        toast('已删除记录')
      }
    })
  })
}

async function renameSaved(w) {
  const name = await askText('给这台设备起个名字', '留空则显示 IP:端口', w.label || '')
  if (name == null) return
  const r = await api.wireless.label(w.id, { label: name.trim() })
  if (!r.ok) return toast('改名失败：' + r.error, 'error')
  state.saved = r.data
  renderSaved()
  toast('已更新')
}

async function setGroup(w) {
  const g = await askText('分组名', '例如：测试机组 / 我的手机，留空清除', w.group || '')
  if (g == null) return
  const r = await api.wireless.label(w.id, { group: g.trim() })
  if (!r.ok) return toast('设置分组失败：' + r.error, 'error')
  state.saved = r.data
  renderSaved()
  toast('已更新')
}

// 每 5 秒测一次当前设备的指令往返延迟，用来显示连接质量
function startLatencyPoll() {
  const tick = async () => {
    if (!state.current) return
    const d = deviceBySerial(state.current)
    if (!d || d.state !== 'device') return
    const r = await api.devices.latency(state.current)
    if (!r.ok) return
    state.latency[state.current] = { ...r.data, at: Date.now() }
    renderDevices()
    renderSaved()
    if (state.info && state.current) {
      const el = $('#infoKv .lat-line')
      if (el) el.textContent = r.data.ok ? `指令往返 ${r.data.ms} ms` : '指令无响应'
    }
  }
  setInterval(tick, 5000)
  setTimeout(tick, 1500)
}

function setBusy(btn, busy, text) {
  if (!btn) return
  if (busy) {
    btn.dataset.old = btn.textContent
    btn.disabled = true
    btn.innerHTML = '<span class="spinner"></span>' + (text || '处理中')
  } else {
    btn.disabled = false
    btn.textContent = btn.dataset.old || text || '完成'
  }
}

async function doConnect() {
  const host = $('#wHost').value.trim()
  const port = $('#wPort').value.trim() || '5555'
  if (!host) {
    toast('先填手机 IP', 'error')
    $('#wHost').focus()
    return
  }
  const btn = $('#btnConnect')
  setBusy(btn, true, '连接中')
  const r = await api.wireless.connect({ host, port })
  setBusy(btn, false, '连接')
  if (!r.ok) {
    toast('连接失败：' + r.error, 'error')
    return
  }
  if (r.data.success) {
    toast('已连接 ' + r.data.target, 'success')
    const lr = await api.wireless.list()
    if (lr.ok) {
      state.saved = lr.data
      renderSaved()
    }
    const list = await api.devices.list()
    if (list.ok) onDevices(list.data)
  } else {
    toast('连接失败：' + (r.data.raw || '未知原因') + '\n提示：端口是否填错？Android 11+ 请先「配对」', 'error')
  }
}

async function doScan() {
  const btn = $('#btnScan')
  setBusy(btn, true, '扫描中')
  const r = await api.wireless.scan()
  setBusy(btn, false, '扫描局域网')
  const box = $('#scanList')
  box.classList.remove('hidden')
  if (!r.ok) {
    box.innerHTML = `<div class="empty-mini">扫描失败：${esc(r.error)}</div>`
    return
  }
  const list = r.data.services || []
  if (!list.length) {
    box.innerHTML =
      '<div class="empty-mini">没扫到设备<br>确认手机和电脑在同一 Wi-Fi、手机已开「无线调试」</div>'
    return
  }
  box.innerHTML = list
    .map(
      (s, idx) => `<div class="scan-item" data-idx="${idx}">
        <span class="si-type ${s.pairing ? 'pair' : 'conn'}">${s.pairing ? '配对' : '连接'}</span>
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.name)}</span>
        <span class="si-addr">${esc(s.host)}:${esc(s.port)}</span>
      </div>`
    )
    .join('')
  $$('#scanList .scan-item').forEach((el) => {
    el.addEventListener('click', () => {
      const s = list[Number(el.dataset.idx)]
      $('#wHost').value = s.host
      if (s.pairing) {
        $('#pairBox').classList.remove('hidden')
        $('#pPort').value = s.port
        $('#pCode').focus()
        toast('已填入配对端口，请补上手机上的 6 位配对码')
      } else {
        $('#wPort').value = s.port
        doConnect()
      }
    })
  })
}

async function doPair() {
  const host = $('#wHost').value.trim()
  const port = $('#pPort').value.trim()
  const code = $('#pCode').value.trim()
  if (!host) return toast('先填手机 IP', 'error')
  if (!port) return toast('配对端口没填（手机配对弹窗里那个端口）', 'error')
  if (!/^\d{6}$/.test(code)) return toast('配对码是 6 位数字', 'error')

  const btn = $('#btnPair')
  setBusy(btn, true, '配对中')
  const r = await api.wireless.pair({ host, port, code })
  setBusy(btn, false, '开始配对')
  if (!r.ok) return toast('配对失败：' + r.error, 'error')
  if (!r.data.success) {
    return toast('配对失败：' + (r.data.raw || '未知原因') + '\n检查配对码是否过期（关掉弹窗重开一次）', 'error')
  }
  toast('配对成功，正在自动查找连接端口…', 'success')
  $('#pCode').value = ''

  // 配对成功后端口与配对端口不同，靠 mDNS 查真实连接端口
  await new Promise((res) => setTimeout(res, 900))
  const scan = await api.wireless.scan()
  let target = null
  if (scan.ok) {
    const svc = (scan.data.services || []).find((s) => s.connect && s.host === host)
    if (svc) target = svc.port
  }
  if (!target) target = '5555'
  $('#wPort').value = target
  const c = await api.wireless.connect({ host, port: target })
  if (c.ok && c.data.success) {
    toast('已连接 ' + c.data.target, 'success')
    const lr = await api.wireless.list()
    if (lr.ok) {
      state.saved = lr.data
      renderSaved()
    }
    const list = await api.devices.list()
    if (list.ok) onDevices(list.data)
    $('#pairBox').classList.add('hidden')
  } else {
    toast('配对成功但自动连接失败，请手动点「连接」\n端口可看手机「无线调试」页显示的 IP:端口', 'error')
  }
}

// ------------------------------------------------------------ 应用

function appMetaLine(a) {
  const parts = []
  if (a.installedAt) parts.push('安装 ' + a.installedAt.slice(0, 10))
  if (a.targetSdk) parts.push('target ' + a.targetSdk)
  return esc(parts.join(' · '))
}

/** 已解析到的中文名（没有就空串） */
function labelOf(pkg) {
  const m = state.appNames[pkg]
  return (m && m.label) || ''
}

/** 列表/详情统一用这个名字 */
function nameOf(pkg) {
  return labelOf(pkg) || pkg
}

function appIconHtml(a, size) {
  const m = state.appNames[a.pkg]
  const cls = 'app-icon' + (size === 'lg' ? ' lg' : '')
  if (m && m.icon) {
    return `<div class="${cls} has-img" data-letter="${esc(letterOf(a.pkg))}" data-color="${colorFor(
      a.pkg
    )}"><img src="${toFileUrl(m.icon)}" alt="" /></div>`
  }
  return `<div class="${cls}" style="background:${colorFor(a.pkg)}">${esc(letterOf(a.pkg))}</div>`
}

/** 图标读不出来（文件被删/格式怪）时退回彩色字母，CSP 不允许内联 onerror */
function bindIconErr(root) {
  ;(root || document).querySelectorAll('.app-icon.has-img img').forEach((img) => {
    if (img.dataset.bound) return
    img.dataset.bound = '1'
    img.addEventListener('error', () => {
      const p = img.parentNode
      if (!p) return
      p.classList.remove('has-img')
      p.style.background = p.dataset.color || '#4a5568'
      p.textContent = p.dataset.letter || '?'
    })
  })
}

// ------------------------------------------------------------ 列表排序（应用 / 本机 / 手机共用）
// state.*Sort = { key, dir }，dir=1 升序 / -1 降序；三处独立。
function dateVal(s) {
  const str = String(s || '')
  const t = Date.parse(str)
  return Number.isFinite(t) ? t : str
}
function cmpSortVal(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return String(a ?? '').localeCompare(String(b ?? ''), 'zh-CN', { numeric: true, sensitivity: 'base' })
}
/** dirFirst=true 时目录恒置顶（文件列表），其余按 valOf 取值排序，值相同再按名字稳定排序 */
function sortRows(rows, sort, valOf, dirFirst) {
  const dir = sort.dir === -1 ? -1 : 1
  const tie = (x) => String(x.pkg || x.name || '')
  return rows.slice().sort((a, b) => {
    if (dirFirst && !!a.dir !== !!b.dir) return a.dir ? -1 : 1
    const c = cmpSortVal(valOf(a), valOf(b))
    return c !== 0 ? c * dir : tie(a).localeCompare(tie(b), 'zh-CN', { numeric: true })
  })
}
/**
 * Shift 范围多选：按「当前显示顺序」选中 anchor..current 之间的所有行（含两端）。
 * orderedNames 来自当前 DOM 行的 data-name 顺序，天然与排序/隐藏过滤后的显示一致。
 * sel 会被清空后重填；若 anchor 已不在可见行里则退化为只选当前项。
 */
function applyShiftRange(sel, orderedNames, anchorName, currentName) {
  const a = anchorName ? orderedNames.indexOf(anchorName) : -1
  const b = orderedNames.indexOf(currentName)
  sel.clear()
  if (a < 0 || b < 0) {
    sel.add(currentName)
    return false
  }
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  for (let i = lo; i <= hi; i++) sel.add(orderedNames[i])
  return true
}

function appSortVal(a, key) {
  if (key === 'date') return dateVal(a.installedAt)
  if (key === 'pkg') return a.pkg
  return nameOf(a.pkg) // 名称：已解析中文名优先，否则包名
}
function fileSortVal(e, key) {
  if (key === 'date') return dateVal(e.mtime)
  if (key === 'size') return e.dir ? 0 : Number(e.size) || 0
  if (key === 'type') return fsKind(e.name, e.dir)
  return e.name
}
/** 绑定一个排序控件：boxId 对应 HTML 里的 .sort-ctl，sortKey 是 state 上的排序状态，change 时回调重渲染 */
function bindSortCtl(boxId, sortKey, onChange) {
  const box = $('#' + boxId)
  if (!box) return
  const sel = box.querySelector('[data-role="key"]')
  const dirBtn = box.querySelector('[data-role="dir"]')
  const s = state[sortKey]
  const paint = () => {
    if (sel) sel.value = s.key
    if (dirBtn) {
      dirBtn.textContent = s.dir === -1 ? '↓' : '↑'
      dirBtn.title = s.dir === -1 ? '当前降序，点击改为升序' : '当前升序，点击改为降序'
    }
  }
  paint()
  if (sel) sel.addEventListener('change', () => { s.key = sel.value; onChange() })
  if (dirBtn) dirBtn.addEventListener('click', () => { s.dir = s.dir === -1 ? 1 : -1; paint(); onChange() })
}

function filteredApps() {
  const q = state.appQuery.trim().toLowerCase()
  const list = state.apps.filter((a) => {
    if (state.appFilter === 'third' && a.system) return false
    if (state.appFilter === 'system' && !a.system) return false
    if (q && !a.pkg.toLowerCase().includes(q) && !labelOf(a.pkg).toLowerCase().includes(q)) return false
    return true
  })
  return sortRows(list, state.appSort, (a) => appSortVal(a, state.appSort.key), false)
}

function renderApps() {
  const box = $('#appList')
  const list = filteredApps()
  $('#appCount').textContent = `共 ${list.length} 个${state.appFilter === 'third' ? '第三方' : state.appFilter === 'system' ? '系统' : ''}应用`
  setAppTick()

  if (!list.length) {
    box.innerHTML = '<div class="empty-mini">没有匹配的应用</div>'
    return
  }
  const MAX = 600
  box.classList.toggle('batch-mode', state.batch.on)
  const rows = list.slice(0, MAX).map((a) => {
    const on = state.batch.sel.has(a.pkg)
    const tags = []
    if (a.running) tags.push('<span class="tag run">运行中</span>')
    if (a.system) tags.push('<span class="tag sys">系统</span>')
    if (a.disabled) tags.push('<span class="tag dis">已禁用</span>')
    return `<div class="app-row ${on ? 'picked' : ''}" data-pkg="${esc(a.pkg)}">
      ${state.batch.on ? `<span class="chk ${on ? 'on' : ''}">${on ? '✓' : ''}</span>` : ''}
      ${appIconHtml(a)}
      <div class="app-main">
        <div class="app-name">${esc(nameOf(a.pkg))}</div>
        <div class="app-pkg">${labelOf(a.pkg) ? esc(a.pkg) : appMetaLine(a)}</div>
      </div>
      <div class="app-tags">${tags.join('')}</div>
      <div class="app-ver">${a.versionName ? esc(a.versionName) : a.versionCode ? '#' + esc(a.versionCode) : '—'}</div>
      <div class="app-acts">
        <button data-a="launch">启动</button>
        <button data-a="forceStop">强停</button>
        <button data-a="${a.disabled ? 'enable' : 'disable'}">${a.disabled ? '启用' : '禁用'}</button>
        <button data-a="more">⋯</button>
      </div>
    </div>`
  })
  if (list.length > MAX) {
    rows.push(`<div class="empty-mini">仅显示前 ${MAX} 个，请用搜索缩小范围</div>`)
  }
  box.innerHTML = rows.join('')
  bindIconErr(box)

  $$('#appList .app-row').forEach((row) => {
    const pkg = row.dataset.pkg
    row.title = state.batch.on ? '点击选中/取消' : '点击查看详情 · 右键管理'
    row.addEventListener('click', (e) => {
      if (e.target.closest('.app-acts')) return
      if (state.batch.on) return batchPick(pkg, row)
      openAppDetail(pkg)
    })
    // 右键 = 同一个管理菜单（「⋯」和右键共用一份，省得两边漏改）
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      appRowMenu(e, pkg)
    })
    row.querySelectorAll('.app-acts button').forEach((b) => {
      b.addEventListener('click', (e) => {
        const a = b.dataset.a
        if (a === 'more') {
          appRowMenu(e, pkg)
          return
        }
        const names = { launch: '启动', forceStop: '强停', disable: '禁用', enable: '启用' }
        appAct(pkg, a, names[a])
      })
    })
  })
}

/** 单行应用的管理菜单：行尾「⋯」按钮与行右键都走这里 */
function appRowMenu(evt, pkg) {
  if (!pkg) return
  showMenu(evt, [
    { label: '查看详情', onClick: () => openAppDetail(pkg) },
    { label: '启动', onClick: () => appAct(pkg, 'launch', '启动') },
    { label: '强停', onClick: () => appAct(pkg, 'forceStop', '强停') },
    { label: '跟踪性能（跳到性能页）', onClick: () => appTrackFrom(pkg) },
    { label: '跟踪日志（跳到 Logcat）', onClick: () => appLogFrom(pkg) },
    { label: '导出 APK', onClick: () => exportApk(pkg) },
    { label: '复制包名', onClick: () => copyText(pkg) },
    { label: '卸载', danger: true, onClick: () => appAct(pkg, 'uninstall', '卸载') },
    { label: '清除数据', danger: true, onClick: () => appAct(pkg, 'clear', '清除数据') }
  ])
}

// ------------------------------------------------------------ 批量选择

function updateBatchInfo() {
  const n = state.batch.sel.size
  const el = $('#batchInfo')
  el.textContent = n ? `已选 ${n} 个` : '已选 0 个'
  el.classList.toggle('has', n > 0)
}

function toggleBatch(on) {
  state.batch.on = typeof on === 'boolean' ? on : !state.batch.on
  if (!state.batch.on) state.batch.sel.clear()
  $('#batchBar').classList.toggle('hidden', !state.batch.on)
  $('#btnBatch').classList.toggle('primary', state.batch.on)
  $('#btnBatch').classList.toggle('ghost', !state.batch.on)
  updateBatchInfo()
  if (state.apps.length) renderApps()
}

function batchPick(pkg, row) {
  const sel = state.batch.sel
  if (sel.has(pkg)) sel.delete(pkg)
  else sel.add(pkg)
  const on = sel.has(pkg)
  if (row) {
    row.classList.toggle('picked', on)
    const chk = row.querySelector('.chk')
    if (chk) {
      chk.classList.toggle('on', on)
      chk.textContent = on ? '✓' : ''
    }
  }
  updateBatchInfo()
}

function batchPickAll(invert) {
  const list = filteredApps().slice(0, 600)
  const sel = state.batch.sel
  if (invert) {
    for (const a of list) {
      if (sel.has(a.pkg)) sel.delete(a.pkg)
      else sel.add(a.pkg)
    }
  } else {
    const allOn = list.length > 0 && list.every((a) => sel.has(a.pkg))
    for (const a of list) {
      if (allOn) sel.delete(a.pkg)
      else sel.add(a.pkg)
    }
  }
  updateBatchInfo()
  renderApps()
}

async function batchRun(action) {
  const d = requireOnline()
  if (!d) return
  const pkgs = Array.from(state.batch.sel)
  if (!pkgs.length) return toast('先点选要处理的应用', 'error')
  const NAME = { uninstall: '卸载', disable: '禁用', enable: '启用', export: '导出' }
  const label = NAME[action] || action

  if (action === 'uninstall') {
    const head = pkgs.slice(0, 8).join('\n') + (pkgs.length > 8 ? `\n…共 ${pkgs.length} 个` : '')
    if (!confirm(`确定卸载这 ${pkgs.length} 个应用？\n\n${head}`)) return
  } else if (action === 'disable') {
    if (!confirm(`确定禁用这 ${pkgs.length} 个应用？`)) return
  } else if (action === 'export') {
    if (!confirm(`导出 ${pkgs.length} 个 APK？\n每个都要从手机完整拉一遍，无线下会比较慢。`)) return
  }

  let ok = 0
  let dir = ''
  const fails = []
  // 批量是逐条串行跑，先把整排按钮锁住，避免中途重复点
  const barBtns = $$('#batchBar .btn')
  const opener = $('#batch' + (action === 'enable' ? 'Enable' : action === 'disable' ? 'Disable' : action === 'export' ? 'Export' : 'Uninstall'))
  barBtns.forEach((b) => (b.disabled = true))
  if (opener) setBusy(opener, true, label + '中')
  try {
  for (let i = 0; i < pkgs.length; i++) {
    const pkg = pkgs[i]
    toast(`(${i + 1}/${pkgs.length}) ${label} ${pkg} …`)
    if (action === 'export') {
      const r = await api.apps.exportApk(d.serial, pkg)
      if (r.ok && r.data.saved.length) {
        ok++
        dir = r.data.dir
      } else {
        fails.push(`${pkg}：${r.ok ? '未取到 APK' : r.error}`)
      }
    } else {
      const r = await api.apps.action(d.serial, pkg, action)
      if (r.ok && r.data.ok) ok++
      else fails.push(`${pkg}：${r.ok ? r.data.message || '失败' : r.error}`)
    }
  }

  const more = fails.length > 5 ? `\n…另外 ${fails.length - 5} 个也失败` : ''
  toast(
    `${label}完成：成功 ${ok} / ${pkgs.length}` + (fails.length ? '\n' + fails.slice(0, 5).join('\n') + more : ''),
    fails.length ? 'error' : 'success'
  )
  if (action === 'export' && dir) api.misc.openPath(dir)

  state.batch.sel.clear()
  updateBatchInfo()
  await loadApps(true)
  } finally {
    if (opener) setBusy(opener, false, opener.dataset.old || label)
    barBtns.forEach((b) => (b.disabled = false))
  }
}

function copyText(t, tip) {
  navigator.clipboard.writeText(t).then(
    () => toast(tip || '已复制：' + t),
    () => toast('复制失败', 'error')
  )
}

async function appAct(pkg, action, label) {
  const d = requireOnline()
  if (!d) return
  if (['uninstall', 'clear', 'disable'].includes(action)) {
    const confirmText =
      action === 'uninstall'
        ? `确定卸载 ${pkg} ？`
        : action === 'clear'
          ? `确定清除 ${pkg} 的全部数据？（不可恢复）`
          : `确定禁用 ${pkg} ？`
    if (!confirm(confirmText)) return
  }
  toast(`${label}中：${pkg}`)
  const r = await api.apps.action(d.serial, pkg, action)
  if (!r.ok) return toast(`${label}失败：${r.error}`, 'error')
  if (!r.data.ok) return toast(`${label}失败：${r.data.message || '未知原因'}`, 'error')
  toast(`${label}成功`, 'success')
  if (['uninstall', 'disable', 'enable', 'clear'].includes(action)) loadApps(true)
  else loadApps(true)
}

async function exportApk(pkg) {
  const d = requireOnline()
  if (!d) return
  toast('正在导出 ' + pkg + ' …')
  const r = await api.apps.exportApk(d.serial, pkg)
  if (!r.ok) return toast('导出失败：' + r.error, 'error')
  if (!r.data.saved.length) return toast('导出失败：未取到 APK', 'error')
  toast('已导出到 ' + r.data.dir, 'success')
  api.misc.openPath(r.data.dir)
}

async function loadApps(force) {
  const d = requireOnline()
  if (!d) return
  if (state.apps.length && !force) {
    renderApps()
    return
  }
  const serial = d.serial
  $('#appList').innerHTML =
    '<div class="empty-mini"><span class="spinner"></span>正在读取应用列表…</div>'
  const r = await api.apps.list(serial)
  if (state.current !== serial) return
  if (!r.ok) {
    $('#appList').innerHTML = `<div class="empty-mini" style="color:#ff8f8f">读取失败：${esc(r.error)}</div>`
    return
  }
  state.apps = r.data.apps
  renderApps()

  // 第二段：后台补全版本名/安装时间（要走 dumpsys，慢，10 秒级）
  const already = state.appsMeta.serial === serial && (state.appsMeta.loading || state.appsMeta.done)
  if (already && !force) return
  if (state.appsMeta.serial === serial && state.appsMeta.loading) return
  state.appsMeta = { serial, loading: true, done: false }
  setAppTick()

  const m = await api.apps.meta(serial)
  if (state.appsMeta.serial !== serial) return
  state.appsMeta.loading = false
  if (m.ok) {
    state.appsMeta.done = true
    for (const a of state.apps) {
      const x = m.data[a.pkg]
      if (!x) continue
      if (x.versionName) a.versionName = x.versionName
      if (x.versionCode) a.versionCode = x.versionCode
      if (x.targetSdk) a.targetSdk = x.targetSdk
      if (x.installedAt) a.installedAt = x.installedAt
    }
  }
  if (state.current === serial) renderApps()
}

// ------------------------------------------------ 中文名 / 图标（按需补全）

/** 只刷新一行，避免整表重绘丢滚动位置 */
function refreshAppRow(pkg) {
  const row = document.querySelector(`#appList .app-row[data-pkg="${pkg.replace(/"/g, '\\"')}"]`)
  if (!row) return
  const a = state.apps.find((x) => x.pkg === pkg)
  if (!a) return
  const icon = row.querySelector('.app-icon')
  if (icon) {
    icon.outerHTML = appIconHtml(a)
    bindIconErr(row)
  }
  const nm = row.querySelector('.app-name')
  if (nm) nm.textContent = nameOf(pkg)
  const pk = row.querySelector('.app-pkg')
  if (pk) pk.innerHTML = labelOf(pkg) ? esc(pkg) : appMetaLine(a)
}

function applyName(pkg, data) {
  if (!data) return
  state.appNames[pkg] = { label: data.label || '', icon: data.icon || '', vc: data.vc || 0 }
  refreshAppRow(pkg)
  if (drawerPkg === pkg) paintDrawerHead(pkg)
}

function paintDrawerHead(pkg) {
  const a = state.apps.find((x) => x.pkg === pkg) || { pkg }
  const title = $('#drawerPkg')
  if (title) {
    title.innerHTML = `${appIconHtml(a, 'lg')}<span class="drawer-name">${esc(nameOf(pkg))}</span>`
    bindIconErr(title)
  }
  const sub = $('#drawerSub')
  if (sub) {
    const dev = state.devices.find((x) => x.serial === state.current) || {}
    const bits = [pkg]
    if (a.versionName) bits.push('v' + a.versionName)
    bits.push(a.system ? '系统应用' : '第三方应用')
    if (dev.model) bits.push(dev.model)
    sub.textContent = bits.join(' · ')
  }
}

async function fillNames() {
  if (state.nameFill.on) return
  const d = requireOnline()
  if (!d) return
  const list = filteredApps().filter((a) => !labelOf(a.pkg))
  if (!list.length) {
    toast('当前列表的名称都补全了', 'success')
    return
  }
  if (list.length > 3) {
    const big = list.filter((a) => a.system).length
    if (!confirm(`将解析 ${list.length} 个应用的名称与图标（其中系统应用 ${big} 个）。\n\n只读 APK 关键段，大包仍需数十秒到数分钟。可以随时点「停止」。继续？`))
      return
  }
  state.nameFill = { on: true, stop: false, total: list.length, done: 0, cur: '', detail: '' }
  setAppTick()
  const namesBtn = $('#btnNames')
  setBusy(namesBtn, true, '补全中')
  let okN = 0
  let badN = 0
  for (const a of list) {
    if (state.nameFill.stop) break
    if (state.current !== d.serial) break
    state.nameFill.cur = nameOrPkgCur(a.pkg)
    state.nameFill.detail = ''
    setAppTick()
    const r = await api.apps.names(d.serial, a.pkg, a.versionCode)
    if (r.ok) {
      okN++
      applyName(a.pkg, r.data)
    } else {
      badN++
    }
    state.nameFill.done++
    setAppTick()
  }
  const stopped = state.nameFill.stop
  const done = state.nameFill.done
  state.nameFill = { on: false, stop: false, total: 0, done: 0, cur: '', detail: '' }
  setBusy(namesBtn, false, '补全名称')
  renderApps()
  toast(
    `补全名称：成功 ${okN}，失败 ${badN}${stopped ? `，已停止（${done}/${list.length}）` : ''}`,
    badN ? 'error' : 'success'
  )
}

function nameOrPkgCur(pkg) {
  return labelOf(pkg) || pkg
}

async function loadNameCache() {
  const r = await api.apps.namesCache()
  if (r.ok && r.data) state.appNames = r.data
}

function setAppTick() {
  const el = $('#appTick')
  const f = state.nameFill
  if (f.on) {
    const p = f.total ? Math.round((f.done / f.total) * 100) : 0
    el.innerHTML = `<span class="spinner"></span>补全名称 ${f.done}/${f.total}（${p}%）${
      f.cur ? ' · ' + esc(f.cur) : ''
    }${f.detail ? ' · <span class="dim">' + esc(f.detail) + '</span>' : ''}　<a href="#" id="nameStop" style="color:#ffcf6e">停止</a>`
    const s = document.getElementById('nameStop')
    if (s) s.onclick = (e) => {
      e.preventDefault()
      f.stop = true
    }
    return
  }
  if (state.appsMeta.loading) {
    el.innerHTML = '<span class="spinner"></span>补全版本信息…'
  } else {
    el.textContent = state.apps.length ? `总 ${state.apps.length} · ${new Date().toLocaleTimeString()}` : ''
  }
}

// ------------------------------------------------------------ 拖拽安装 APK

const APK_RE = /\.(apk|apks|xapk)$/i
const isApkPath = (p) => APK_RE.test(p)
const baseName = (p) => p.split(/[\\/]/).pop()

function pathsFromFileList(files) {
  const out = []
  for (const f of Array.from(files || [])) {
    const p = api.files.pathOf(f)
    if (p) out.push(p)
  }
  // Tauri 的原生拖拽拿不到 File 对象的本地路径，由 api.js 在 drop 时塞进这里
  if (!out.length) {
    const pending = window.__adbm && window.__adbm.pendingDropPaths
    if (pending && pending.length) out.push(...pending)
  }
  return out
}

function dropHasFiles(e) {
  const dt = e.dataTransfer
  if (!dt) return false
  const types = Array.from(dt.types || [])
  return types.includes('Files')
}

/**
 * 拖拽悬停阶段浏览器处于「保护模式」：拿不到文件名，只有 items[i].type（MIME）可用。
 * true = 确定是 APK 一类；false = 确定不是（图片/视频/文档/可执行文件…）；null = 判断不了
 * （从资源管理器直接拖进来的文件多数是 null，那就等松手时再看扩展名）
 */
const APK_LIKE_MIME = /android\.package|java-archive|zip|octet-stream/
function dragApkVerdict(e) {
  const dt = e.dataTransfer
  if (!dt) return null
  const items = Array.from(dt.items || []).filter((it) => it.kind === 'file')
  if (!items.length) return null
  const types = items.map((it) => String(it.type || '').toLowerCase())
  if (types.some((t) => APK_LIKE_MIME.test(t))) return true
  if (types.every((t) => t)) return false
  return null
}

const DEFAULT_UPLOAD_DIR = '/sdcard/Download'

/** 拖文件时的默认上传目录，可在 设置 → 文件与截图 里改 */
function uploadDir() {
  const raw = String((state.settings && state.settings.uploadDir) || '').trim()
  const dir = raw || DEFAULT_UPLOAD_DIR
  const norm = '/' + dir.replace(/^\/+/, '').replace(/\/+$/, '')
  return norm === '/' ? DEFAULT_UPLOAD_DIR : norm
}

/** 目录名的短标签，用来拼提示文案（/sdcard/Download → Download） */
function uploadDirLabel() {
  const d = uploadDir()
  const last = d.split('/').filter(Boolean).pop()
  return last && last !== 'sdcard' ? last : d
}

/**
 * 拖到设备上（设备行 / 投屏画面）的统一处置：
 * - APK（.apk / .apks / .xapk）→ 安装
 * - 其它文件 → 上传到这台设备的默认上传目录（设置里可改，默认 /sdcard/Download）
 */
async function dropFilesToDevice(serial, paths) {
  const list = (paths || []).filter(Boolean)
  if (!list.length) return
  const d = deviceBySerial(serial)
  if (!d) return toast('设备已断开', 'error')
  if (d.state !== 'device') return toast(`设备未就绪（${STATE_TEXT[d.state] || d.state}），无法继续`, 'error')
  const name = d.model || serial
  const dir = uploadDir()
  const apks = list.filter(isApkPath)
  const others = list.filter((p) => !isApkPath(p))
  if (others.length) {
    try {
      await api.fs.mkdir(serial, dir)
    } catch {
      /* 目录一般已存在，建不出来就让 push 自己报错 */
    }
    const r = await api.xf.push(serial, others, dir)
    if (!r.ok) toast('上传失败：' + r.error, 'error')
    else toast(`已加入上传队列：${others.length} 个 → ${name} 的 ${dir}`, 'success')
  }
  if (apks.length) await installTo(serial, apks)
}

/** 拖拽悬停时的提示文案（悬停阶段拿不到文件名，只能按 MIME 猜个大概） */
function dropHintFor(verdict, name) {
  if (verdict === true) return [`松手安装到 ${name}`, '']
  if (verdict === false) return [`松手上传到 ${name} 的 ${uploadDirLabel()}`, '']
  return [`松手到 ${name}`, `APK 会安装，其它文件传到 ${uploadDir()}`]
}

/** 把一批本地 apk 安装到指定设备，逐个执行并回报进度 */
async function installTo(serial, paths) {
  const d = deviceBySerial(serial)
  if (!d) return toast('设备已断开', 'error')
  if (d.state !== 'device') return toast(`设备未就绪（${STATE_TEXT[d.state] || d.state}），无法安装`, 'error')

  const apks = paths.filter(isApkPath)
  if (!apks.length) return toast('只支持 .apk / .apks / .xapk 文件', 'error')

  const results = []
  for (let i = 0; i < apks.length; i++) {
    const p = apks[i]
    // 进度走右下角常驻卡片；把整体序号传下去，卡片才能显示 (i/n)
    const r = await api.apps.install(serial, [p], { index: i + 1, total: apks.length })
    if (!r.ok) results.push({ file: p, ok: false, message: r.error })
    else results.push(...r.data.map((x) => ({ ...x, file: p })))
  }

  const bad = results.filter((x) => !x.ok)
  const okCount = results.length - bad.length
  const detail = bad
    .map((x) => `✘ ${baseName(x.file)}：${(x.message || '未知原因').replace(/\s+/g, ' ').slice(0, 110)}`)
    .join('\n')
  toast(`安装完成：成功 ${okCount} / ${results.length}${detail ? '\n' + detail : ''}`, bad.length ? 'error' : 'success')

  if (state.current === serial) loadApps(true)
  return results
}

// ------------------------------------------------------------ 输入框弹窗（替代 window.prompt）

// Electron 里 window.prompt 不可用（调用直接抛异常），重命名/新建目录/别名一律走这个弹窗
let askResolve = null

function askText(title, sub, defVal) {
  const mask = $('#askMask')
  const box = $('#askBox')
  const input = $('#askInput')
  $('#askTitle').textContent = title || '输入'
  const subEl = $('#askSub')
  subEl.textContent = sub || ''
  subEl.classList.toggle('hidden', !sub)
  input.value = defVal == null ? '' : String(defVal)
  mask.classList.remove('hidden')
  box.classList.remove('hidden')
  setTimeout(() => {
    input.focus()
    input.select()
  }, 0)
  return new Promise((resolve) => {
    askResolve = resolve
  })
}

function closeAsk(val) {
  const done = askResolve
  askResolve = null
  $('#askMask').classList.add('hidden')
  $('#askBox').classList.add('hidden')
  if (done) done(val)
}

function bindAsk() {
  $('#askOk').addEventListener('click', () => closeAsk($('#askInput').value))
  $('#askCancel').addEventListener('click', () => closeAsk(null))
  $('#askMask').addEventListener('click', () => closeAsk(null))
  $('#askInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      e.stopPropagation()
      closeAsk($('#askInput').value)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeAsk(null)
    }
  })
}

// ------------------------------------------------------------ 记录栏拖到手机栏

// 自定义 MIME：本机列表里拖起来的行（不是系统文件，dataTransfer.files 是空的）
const LF_MIME = 'application/x-adbtool-local'
// 手机列表里拖起来的行 → 拖到本机栏下载
const FS_MIME = 'application/x-adbtool-remote'

function hasLocalDrag(e) {
  const dt = e && e.dataTransfer
  if (!dt) return false
  return Array.from(dt.types || []).includes(LF_MIME)
}
function hasRemoteDrag(e) {
  const dt = e && e.dataTransfer
  if (!dt) return false
  return Array.from(dt.types || []).includes(FS_MIME)
}
function droppedRemoteItems(e) {
  try {
    const raw = e.dataTransfer.getData(FS_MIME)
    if (!raw) return []
    const arr = JSON.parse(raw)
    // xfPullFromDevice 期望原始 entry（含 path / name / dir / size）
    return Array.isArray(arr) ? arr.filter((x) => x && x.path) : []
  } catch {
    return []
  }
}

function droppedLocalPaths(e) {
  try {
    const raw = e.dataTransfer.getData(LF_MIME)
    if (!raw) return []
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.filter(Boolean) : []
  } catch {
    return []
  }
}

function bindFileDrop() {
  const hint = $('#dropHint')
  let depth = 0

  const showHint = (title, sub) => {
    $('#dropHintTitle').textContent = title
    $('#dropHintSub').textContent = sub
    hint.classList.remove('hidden')
  }
  const hideHint = () => hint.classList.add('hidden')
  const reset = () => {
    depth = 0
    hideHint()
    document.body.classList.remove('file-drop-active')
    $$('#deviceList .dev-item').forEach((el) => el.classList.remove('drop-target'))
  }

  window.addEventListener('dragenter', (e) => {
    if (!dropHasFiles(e)) return
    depth++
    document.body.classList.add('file-drop-active')
    showHint('松开鼠标即可开始', `拖到左侧「已连接设备」= APK 安装，其它文件传到 ${uploadDirLabel()}；拖进「文件」页 = 传到指定目录`)
  })
  window.addEventListener('dragleave', (e) => {
    if (!dropHasFiles(e)) return
    depth = Math.max(0, depth - 1)
    if (!depth) reset()
  })
  window.addEventListener('dragover', (e) => {
    if (!dropHasFiles(e)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  })
  window.addEventListener('drop', (e) => {
    if (!dropHasFiles(e)) return
    e.preventDefault()
    const onDevice = e.target && e.target.closest && e.target.closest('.dev-item')
    const onFs = e.target && e.target.closest && e.target.closest('#fsList')
    const onStage = e.target && e.target.closest && e.target.closest('#mirrorStage')
    reset()
    if (onDevice || onFs || onStage) return // 设备行 / 文件列表 / 投屏画面自己处理
    const paths = pathsFromFileList(e.dataTransfer.files)
    if (!paths.length) return
    if (paths.some(isApkPath)) {
      toast('把 APK 拖到左侧「已连接设备」里的目标手机上才会安装', 'error')
    } else {
      toast(`拖到左侧设备会上传到它的 ${uploadDir()}，拖进「文件」页可上传到指定文件夹`, 'error')
    }
  })
  // 防止文件被拖进窗口时跳转页面
  window.addEventListener('dragover', (e) => e.preventDefault())
  window.addEventListener('drop', (e) => e.preventDefault())
}

// ------------------------------------------------------------ 文件管理

function fmtSize(n) {
  const v = Number(n) || 0
  if (v < 1024) return v + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let x = v / 1024
  let i = 0
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024
    i++
  }
  return (x >= 100 || i === 0 ? x.toFixed(0) : x.toFixed(1)) + ' ' + units[i]
}

function fsKind(name, dir) {
  if (dir) return 'dir'
  const n = String(name).toLowerCase()
  if (/\.(apk|apks|xapk)$/.test(n)) return 'apk'
  if (/\.(png|jpe?g|webp|gif|bmp|heic)$/.test(n)) return 'img'
  if (/\.(zip|rar|7z|gz|tar)$/.test(n)) return 'zip'
  return ''
}

function fsParent(p) {
  const clean = String(p || '/').replace(/\/+$/, '')
  if (!clean || clean === '/') return '/'
  const i = clean.lastIndexOf('/')
  return i <= 0 ? '/' : clean.slice(0, i)
}

function fsJoin(dir, name) {
  const d = String(dir || '/').replace(/\/+$/, '')
  return d + '/' + String(name).replace(/^\/+/, '')
}

function visibleFsEntries() {
  if (state.fs.showHidden) return state.fs.entries
  return state.fs.entries.filter((e) => !e.name.startsWith('.'))
}

function fsSelItems() {
  return state.fs.entries.filter((e) => state.fs.sel.has(e.name))
}

function updateFsInfo() {
  const el = $('#fsSel')
  const n = state.fs.sel.size
  if (!n) {
    el.textContent = '' // 未选中时不显示，避免常驻「未选择」占位
    el.style.color = ''
    return
  }
  const items = fsSelItems()
  const total = items.reduce((s, e) => s + (e.dir ? 0 : e.size), 0)
  el.textContent = `已选 ${n} 个${total ? ' · ' + fmtSize(total) : ''}`
  el.style.color = 'var(--accent2)'
}

function renderFs() {
  const list = $('#fsList')
  const { path: p, loading } = state.fs
  // 目录恒置顶，其余按所选字段/方向排
  const shown = sortRows(visibleFsEntries(), state.fsSort, (e) => fileSortVal(e, state.fsSort.key), true)
  $('#fsPath').value = p
  if (loading) {
    list.innerHTML = `<div class="fs-empty">正在读取 ${esc(p)} …</div>`
    $('#fsCount').textContent = '加载中'
    return
  }
  if (state.fs.error) {
    list.innerHTML = `<div class="fs-err">${esc(state.fs.error)}</div>`
  } else if (!shown.length) {
    list.innerHTML = '<div class="fs-empty">空目录</div>'
  } else {
    list.innerHTML = shown
      .map((e) => {
        const kind = fsKind(e.name, e.dir)
        const glyph = { dir: 'D', apk: 'A', img: 'P', zip: 'Z' }[kind] || 'F'
        const del = state.fs.deleting.has(e.name)
        const cls = `fs-row compact${e.dir ? ' is-dir' : ''}${state.fs.sel.has(e.name) ? ' picked' : ''}${del ? ' deleting' : ''}`
        const tip = [e.name + (e.link ? ' → ' + e.link : ''), e.mode, e.owner && '属主 ' + e.owner]
          .filter(Boolean)
          .join('\n')
        return (
          `<div class="${cls}" data-name="${esc(e.name)}" title="${esc(tip)}\n（可拖到左侧本机栏下载）">` +
          `<span class="fs-ico ${kind}">${glyph}</span>` +
          `<span class="fs-name">${esc(e.name)}${e.dir ? '/' : ''}</span>` +
          `<span class="fs-size">${e.dir ? '—' : fmtSize(e.size)}</span>` +
          `<span class="fs-own">${esc(e.owner || '')}</span>` +
          `<span class="fs-time">${esc(e.mtime || '')}</span>` +
          '</div>'
        )
      })
      .join('')
  }
  $('#fsCount').textContent = `${shown.length} 项 · ${p}`
  // 常用目录标签跟随当前位置高亮（含子目录）
  $$('.fs-quick .chip[data-fs]').forEach((b) => {
    const t = b.dataset.fs
    const on = p === t || (t !== '/sdcard' && p.startsWith(t + '/')) || (t === '/sdcard' && p === '/sdcard')
    b.classList.toggle('active', on)
  })
  updateFsInfo()
}

async function fsLoad(p, opts = {}) {
  // 兜底：state.fs 若在别处被整体重建过，可能缺这两个新字段，补齐以免 .clear() 抛错中断加载
  if (!state.fs.deleting) state.fs.deleting = new Set()
  if (!state.fs.anchor) state.fs.anchor = ''
  const target = p || state.fs.path || '/sdcard'
  const keepSel = opts.keepSel ? new Set(state.fs.sel) : null
  state.fs.path = target
  state.fs.sel.clear()
  state.fs.anchor = ''
  state.fs.deleting.clear()
  state.fs.error = ''
  if (!state.current) {
    state.fs.entries = []
    state.fs.loading = false
    $('#fsPath').value = target
    $('#fsList').innerHTML = '<div class="empty-mini">先选一台设备</div>'
    $('#fsCount').textContent = '—'
    return
  }
  state.fs.loading = true
  state.fs.serial = state.current
  renderFs()
  const r = await api.fs.list(state.current, target)
  state.fs.loading = false
  if (!r.ok) {
    state.fs.entries = []
    state.fs.error = r.error
  } else {
    state.fs.path = r.data.path
    state.fs.entries = r.data.entries || []
    // 自动刷新（上传完成后）保留原来的勾选，只有确实还在的项才恢复
    if (keepSel && keepSel.size) {
      const names = new Set(state.fs.entries.map((e) => e.name))
      for (const n of keepSel) if (names.has(n)) state.fs.sel.add(n)
    }
  }
  renderFs()
}

async function fsDownload(items, opts = {}) {
  const list = items && items.length ? items : fsSelItems()
  if (!list.length) return toast('先在列表里点选要下载的文件', 'error')
  let dir = state.fs.localDir || ''
  if (opts.ask) {
    const picked = await api.fs.pickDir()
    if (!picked.ok) return toast('选择目录失败：' + picked.error, 'error')
    if (picked.data.canceled) return
    dir = picked.data.dir
  }
  return xfPullFromDevice(list, dir || state.lf.path || '')
}

async function fsUpload(paths) {
  const locals = (paths || []).filter(Boolean)
  if (!locals.length) {
    const picked = await api.fs.pickUploads()
    if (!picked.ok) return toast('选择文件失败：' + picked.error, 'error')
    if (picked.data.canceled) return
    return fsUpload(picked.data.files)
  }
  if (!state.current) return toast('先选一台设备', 'error')
  return xfPushToDevice(locals)
}

// ------------------------------------------------ 本机文件（双栏左半边）

function lfSep(d) {
  return String(d || '').includes('\\') ? '\\' : '/'
}

function lfJoin(dir, name) {
  const d = String(dir || '').replace(/[\\/]+$/, '')
  return d + lfSep(d) + String(name).replace(/^[\\/]+/, '')
}

function lfParent(p) {
  const d = String(p || '').replace(/[\\/]+$/, '')
  const i = Math.max(d.lastIndexOf('\\'), d.lastIndexOf('/'))
  if (i <= 0) return d
  const parent = d.slice(0, i)
  return /^[A-Za-z]:$/.test(parent) ? parent + '\\' : parent || '/'
}

function lfSelPaths() {
  return state.lf.entries.filter((e) => state.lf.sel.has(e.name) && !e.dir).map((e) => lfJoin(state.lf.path, e.name))
}

function renderLf() {
  const box = $('#lfList')
  const { path: p, loading } = state.lf
  $('#lfPath').value = p || ''
  if (loading) {
    box.innerHTML = '<div class="fs-empty">读取中…</div>'
    $('#lfCount').textContent = '加载中'
    return
  }
  const entries = state.lf.entries
  const rows = sortRows(entries, state.lfSort, (e) => fileSortVal(e, state.lfSort.key), true)
  if (state.lf.error) {
    box.innerHTML = `<div class="fs-err">${esc(state.lf.error)}</div>`
  } else if (!rows.length) {
    box.innerHTML = '<div class="fs-empty">空目录</div>'
  } else {
    box.innerHTML = rows
      .map((e) => {
        const kind = e.dir ? 'dir' : fsKind(e.name, false)
        const glyph = { dir: 'D', apk: 'A', img: 'P', zip: 'Z' }[kind] || 'F'
        const del = state.lf.deleting.has(e.name)
        const cls = `fs-row lf-row${e.dir ? ' is-dir' : ''}${state.lf.sel.has(e.name) ? ' picked' : ''}${del ? ' deleting' : ''}`
        return (
          `<div class="${cls}" data-name="${esc(e.name)}" title="${esc(e.name)}\n${esc(
            e.mtime || ''
          )}\n（可拖到右侧手机栏上传）">` +
          `<span class="fs-ico ${kind}">${glyph}</span>` +
          `<span class="fs-name">${esc(e.name)}${e.dir ? '\\' : ''}</span>` +
          `<span class="fs-size">${e.dir ? '—' : fmtSize(e.size)}</span>` +
          `<span class="fs-time">${esc(e.mtime || '')}</span>` +
          '</div>'
        )
      })
      .join('')
  }
  const n = entries.length
  $('#lfCount').textContent = `${n} 项`
  const selN = [...state.lf.sel].length
  const selEl = $('#lfSel')
  selEl.textContent = selN ? `已选 ${selN} 个` : '' // 未选中时不显示
  selEl.style.color = selN ? 'var(--accent2)' : ''
  lfQuickSync()
}

/** 本机常用位置：首次用到时向主进程要一次 */
async function lfPlacesGet() {
  if (state.lfPlaces) return state.lfPlaces
  const r = await api.lf.home()
  state.lfPlaces = r.ok ? r.data || {} : {}
  return state.lfPlaces
}

/** 常用位置标签跟随当前位置高亮（取最长匹配，子目录也算命中） */
function lfQuickSync() {
  const norm = (s) => String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const cur = norm(state.lf.path)
  const places = state.lfPlaces || {}
  let best = ''
  let bestLen = -1
  for (const k of Object.keys(places)) {
    const t = norm(places[k])
    if (!t || t === '/') continue
    if (cur === t || cur.startsWith(t + '/')) {
      if (t.length > bestLen) {
        bestLen = t.length
        best = k
      }
    }
  }
  $$('#lfQuick .chip[data-lf]').forEach((b) => b.classList.toggle('active', b.dataset.lf === best))
}

async function lfLoad(dir) {
  // 兜底：state.lf 若在别处被整体重建过，可能缺这两个新字段，补齐以免中断加载
  if (!state.lf.deleting) state.lf.deleting = new Set()
  if (!state.lf.anchor) state.lf.anchor = ''
  state.lf.loading = true
  state.lf.error = ''
  if (dir != null) {
    state.lf.sel.clear()
    state.lf.anchor = ''
    state.lf.deleting.clear()
  }
  if (dir) state.lf.path = dir
  renderLf()
  const r = await api.lf.list(state.lf.path || undefined)
  state.lf.loading = false
  if (!r.ok) {
    state.lf.entries = []
    state.lf.error = r.error
  } else {
    state.lf.path = r.data.path
    state.lf.entries = r.data.entries || []
  }
  renderLf()
}

// ------------------------------------------------ 传输队列

function renderXf() {
  const bar = $('#xfBar')
  const tasks = state.xf
  if (!tasks.length) {
    // 队列空了连内容一起清掉，避免下次展开时看到上一次的旧行
    $('#xfList').innerHTML = ''
    $('#xfSummary').textContent = ''
    bar.classList.add('hidden')
    return
  }
  bar.classList.remove('hidden')
  const run = tasks.filter((t) => t.state === 'running' || t.state === 'queued')
  const ok = tasks.filter((t) => t.state === 'done').length
  const bad = tasks.filter((t) => t.state === 'error').length
  const avg = run.length ? Math.round(run.reduce((s, t) => s + (t.percent || 0), 0) / run.length) : 0
  $('#xfSummary').innerHTML = run.length
    ? `传输中 ${run.length} 个 · 平均 ${avg}% · 完成 ${ok}${bad ? ' · 失败 ' + bad : ''}`
    : `已完成 ${ok}${bad ? ' · <span style="color:#ff8f8f">失败 ' + bad + '</span>' : ''}`

  const html = tasks
    .slice()
    .reverse()
    .map((t) => {
      const pct = t.state === 'done' ? 100 : Math.max(0, Math.min(100, t.percent || 0))
      const cls = `xf-row ${t.state === 'error' ? 'err' : t.state === 'done' ? 'done' : ''}`
      const st =
        t.state === 'running'
          ? '<span class="xf-state run">传输中</span>'
          : t.state === 'queued'
            ? '<span class="xf-state">排队</span>'
            : t.state === 'done'
              ? '<span class="xf-state done">完成</span>'
              : t.state === 'canceled'
                ? '<span class="xf-state">已取消</span>'
                : '<span class="xf-state err">失败</span>'
      const meta =
        t.state === 'running'
          ? `${pct}%${t.speed ? ' · ' + fmtRate(t.speed) : ''}`
          : t.total
            ? fmtSize(t.total)
            : ''
      const acts =
        t.state === 'running' || t.state === 'queued'
          ? `<button data-xf="cancel" data-id="${t.id}" title="取消">✕</button>`
          : `<button data-xf="retry" data-id="${t.id}" title="重试">↻</button><button data-xf="remove" data-id="${
              t.id
            }" title="移除记录">✕</button>`
      return (
        `<div class="${cls}" title="${esc(t.error || t.remote || t.local)}">` +
        `<span class="xf-kind ${t.kind}">${t.kind === 'push' ? '↑' : '↓'}</span>` +
        `<span class="xf-name">${esc(t.name)}</span>` +
        `<span class="xf-bar-wrap"><span class="xf-bar-fill" style="width:${pct}%"></span></span>` +
        `<span class="xf-meta">${meta}</span>` +
        st +
        `<span class="xf-acts">${acts}</span>` +
        '</div>'
      )
    })
    .join('')
  $('#xfList').innerHTML = html
  $('#xfList')
    .querySelectorAll('button[data-xf]')
    .forEach((b) => {
      b.onclick = async () => {
        const id = Number(b.dataset.id)
        const act = b.dataset.xf
        if (act === 'retry') await api.xf.retry(id)
        else if (act === 'remove') {
          const r = await api.xf.remove(id)
          if (!r || !r.ok) toast('移除失败：' + ((r && r.error) || '未知原因'), 'error')
        } else await api.xf.cancel(id)
      }
    })
}

async function xfPushToDevice(paths, targetDir) {
  const d = requireOnline()
  if (!d) return
  const list = (paths || lfSelPaths()).filter(Boolean)
  if (!list.length) return toast('先在本机栏里点选要上传的文件', 'error')
  const dir = targetDir || state.fs.path || uploadDir()
  if (!dir) return toast('手机栏还没有定位到目录', 'error')
  const r = await api.xf.push(d.serial, list, dir)
  if (!r.ok) return toast('上传失败：' + r.error, 'error')
  toast(`已加入上传队列：${list.length} 个 → ${dir}`, 'success')
}

async function xfPullFromDevice(items, localDir) {
  const d = requireOnline()
  if (!d) return
  const list = items && items.length ? items : fsSelItems()
  if (!list.length) return toast('先在手机栏里点选要下载的项目', 'error')
  const dir = localDir || state.lf.path || state.fs.localDir || ''
  const r = await api.xf.pull(
    d.serial,
    list.map((e) => ({ remote: e.path, name: e.name, dir: e.dir, size: e.size })),
    dir || undefined
  )
  if (!r.ok) return toast('下载失败：' + r.error, 'error')
  state.fs.localDir = r.data.dir
  if (r.data.dir && r.data.dir !== state.lf.path) {
    state.lf.path = r.data.dir
    lfLoad(r.data.dir)
  }
  toast(`已加入下载队列：${list.length} 个 → ${r.data.dir}`, 'success')
}

/** 本机栏：删掉选中的文件（目录不在此处删），走系统回收站 */
async function lfDeleteSel() {
  if (state.lf.deleting.size) return // 删除进行中，忽略重复触发
  const items = state.lf.entries.filter((e) => state.lf.sel.has(e.name) && !e.dir)
  if (!items.length) return toast('这里只删文件；目录请到资源管理器处理', 'error')
  const names = items.slice(0, 5).map((e) => e.name).join('、') + (items.length > 5 ? ' 等' : '')
  if (!confirm(`把这 ${items.length} 个文件移到回收站？\n${names}`)) return
  // 确认后立刻把这些行标记为「删除中」：灰化、不可选/不可拖，防止重复操作
  items.forEach((e) => state.lf.deleting.add(e.name))
  renderLf()
  try {
    const r = await api.lf.remove(items.map((e) => lfJoin(state.lf.path, e.name)))
    if (!r.ok) return toast('删除失败：' + r.error, 'error')
    const bad = (r.data || []).filter((x) => !x.ok)
    toast(
      `已移入回收站：${(r.data || []).length - bad.length} / ${(r.data || []).length}` +
        (bad.length ? '\n✘ ' + bad.map((x) => baseName(x.path) + '：' + (x.message || '')).join('；') : ''),
      bad.length ? 'error' : 'success'
    )
  } finally {
    // 无论成功失败都解除禁用；成功路径由 lfLoad 重新渲染，失败路径重绘恢复可选
    state.lf.deleting.clear()
    renderLf()
  }
  lfLoad(state.lf.path)
}

// ------------------------------------------------ 传完之后自动刷新列表

// 上传结束刷新手机栏，下载结束刷新本机栏；短时间多个任务收尾只刷一次
let fsReloadTimer = null
let lfReloadTimer = null
const xfSeenState = new Map()
let xfSeeded = false // 首次拉队列只是登记历史任务，别把旧任务当「刚完成」

function scheduleFsReload(ms = 600) {
  if (fsReloadTimer) clearTimeout(fsReloadTimer)
  fsReloadTimer = setTimeout(() => {
    fsReloadTimer = null
    if (state.current) fsLoad(state.fs.path, { keepSel: true })
  }, ms)
}

function scheduleLfReload(ms = 600) {
  if (lfReloadTimer) clearTimeout(lfReloadTimer)
  lfReloadTimer = setTimeout(() => {
    lfReloadTimer = null
    if (state.lf.path) lfLoad(state.lf.path)
  }, ms)
}

/** 从队列更新里挑出「刚刚结束」的任务，决定刷新哪一栏 */
function xfWatchSettle(tasks) {
  let pushed = false
  let pulled = false
  for (const t of tasks || []) {
    const prev = xfSeenState.get(t.id)
    xfSeenState.set(t.id, t.state)
    if (prev === t.state) continue
    if (t.state !== 'done' && t.state !== 'error') continue
    // 小文件可能在第一次收到队列更新时就已经是 done，所以「没见过的新任务」也算刚完成
    if (prev === undefined && !xfSeeded) continue
    if (t.kind === 'push') pushed = true
    else if (t.kind === 'pull') pulled = true
  }
  if (pushed) scheduleFsReload()
  if (pulled) scheduleLfReload()
}

// ------------------------------------------------ 文件信息 / du / 本机辅助

async function fsShowStat(ent) {
  const d = requireOnline()
  if (!d) return
  const r = await api.fs.stat(d.serial, ent.path)
  if (!r.ok) return toast('读取失败：' + r.error, 'error')
  const s = r.data
  openUtil(
    '文件信息',
    ent.name,
    `<div class="drawer-sec">
      ${drawerRow('权限位', s.mode || '—', true)}
      ${drawerRow('属主', s.owner || '—')}
      ${drawerRow('大小', ent.dir ? '目录（点「统计大小」看总占用）' : fmtSize(s.size || ent.size))}
      ${drawerRow('修改时间', s.mtime || ent.mtime || '—')}
      ${drawerRow('路径', ent.path, true)}
      ${s.raw ? `<div class="dv mono" style="margin-top:8px;word-break:break-all">${esc(s.raw)}</div>` : ''}
    </div>`,
    '<button class="btn ghost" data-u="copyPath">复制路径</button>'
  )
  $('#utilFoot').querySelector('[data-u="copyPath"]').onclick = () => copyText(ent.path)
}

async function fsDu(ent) {
  const d = requireOnline()
  if (!d) return
  toast('正在统计 ' + ent.name + ' …', '')
  const r = await api.fs.du(d.serial, ent.path)
  if (!r.ok) return toast('统计失败：' + r.error, 'error')
  const s = r.data
  toast(`${ent.name} 占用 ${s.size}`, 'success')
  openUtil(
    '目录占用',
    ent.name,
    `<div class="drawer-sec">
      ${drawerRow('du 结果', s.size, true)}
      ${drawerRow('路径', s.path, true)}
      <div class="dim" style="font-size:11.5px;margin-top:8px">du 会遍历整个目录，大目录（如 Android/data）在无线链路上可能要好几十秒。</div>
    </div>`,
    ''
  )
}

async function lfNewDir() {
  const name = ((await askText('新建文件夹', state.lf.path || '', '新建文件夹')) || '').trim()
  if (!name) return
  const r = await api.lf.mkdir(lfJoin(state.lf.path, name))
  if (!r.ok) return toast('新建失败：' + r.error, 'error')
  toast('已创建 ' + name, 'success')
  lfLoad(state.lf.path)
}

/** 本机某个目录下的全部文件，一次加入上传队列 */
async function lfUploadDir(dir) {
  const d = requireOnline()
  if (!d) return
  const target = dir || state.lf.path
  const r = await api.lf.list(target)
  if (!r.ok) return toast('读取本机目录失败：' + r.error, 'error')
  const files = (r.data.entries || []).filter((e) => !e.dir).map((e) => lfJoin(target, e.name))
  if (!files.length) return toast('这个目录里没有文件', 'error')
  if (files.length > 12 && !confirm(`将把 ${files.length} 个文件上传到 ${state.fs.path}，继续？`)) return
  return xfPushToDevice(files)
}

async function fsNewDir() {
  const name = ((await askText('新建文件夹', state.fs.path || '', '新建文件夹')) || '').trim()
  if (!name) return
  const r = await api.fs.mkdir(state.current, fsJoin(state.fs.path, name))
  if (!r.ok) return toast('新建失败：' + r.error, 'error')
  toast('已创建 ' + name, 'success')
  fsLoad(state.fs.path)
}

async function fsRenameSel() {
  const items = fsSelItems()
  if (items.length !== 1) return toast('请只点选一个项目再重命名', 'error')
  const it = items[0]
  const name = ((await askText('重命名', it.path, it.name)) || '').trim()
  if (!name || name === it.name) return
  const r = await api.fs.rename(state.current, it.path, fsJoin(state.fs.path, name))
  if (!r.ok) return toast('重命名失败：' + r.error, 'error')
  toast('已重命名为 ' + name, 'success')
  fsLoad(state.fs.path)
}

async function fsDeleteSel() {
  if (state.fs.deleting.size) return // 删除进行中，忽略重复触发
  const items = fsSelItems()
  if (!items.length) return toast('先点选要删除的项目', 'error')
  const names = items.slice(0, 5).map((e) => e.name).join('、') + (items.length > 5 ? ' 等' : '')
  if (!confirm(`确定删除这 ${items.length} 个项目？\n${names}\n\n删除后无法恢复。`)) return
  // 确认后立刻把这些行标记为「删除中」：灰化、不可选/不可拖，防止重复操作
  items.forEach((e) => state.fs.deleting.add(e.name))
  renderFs()
  const btn = $('#fsDelete')
  setBusy(btn, true, '删除中')
  try {
    const r = await api.fs.remove(state.current, items.map((e) => e.path))
    if (!r.ok) return toast('删除失败：' + r.error, 'error')
    const bad = r.data.filter((x) => !x.ok)
    toast(
      `删除完成：成功 ${r.data.length - bad.length} / ${r.data.length}` +
        (bad.length ? '\n✘ ' + bad.map((x) => baseName(x.path) + '：' + (x.message || '')).join('；') : ''),
      bad.length ? 'error' : 'success'
    )
  } finally {
    // 无论成功失败都解除禁用与按钮忙碌；成功路径随后由 fsLoad 重新渲染
    state.fs.deleting.clear()
    setBusy(btn, false, '删除')
    renderFs()
  }
  fsLoad(state.fs.path)
}

function bindFs() {
  $('#fsReload').addEventListener('click', () => fsLoad(state.fs.path))
  $('#fsUp').addEventListener('click', () => fsLoad(fsParent(state.fs.path)))
  $('#fsGo').addEventListener('click', () => {
    const v = $('#fsPath').value.trim()
    if (v) fsLoad(v)
  })
  $('#fsPath').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    const v = e.target.value.trim()
    if (v) fsLoad(v)
  })
  // 常用目录快捷标签（注意：容器是 .fs-quick，没有 id，之前写成 #fsQuick 导致整排点了没反应）
  $$('.fs-quick .chip[data-fs]').forEach((b) =>
    b.addEventListener('click', () => {
      const p = b.dataset.fs
      if (!p || !requireOnline()) return
      fsLoad(p)
    })
  )
  $('#fsHidden').addEventListener('change', (e) => {
    state.fs.showHidden = e.target.checked
    if (!state.fs.showHidden) {
      for (const name of Array.from(state.fs.sel)) {
        if (name.startsWith('.')) state.fs.sel.delete(name)
      }
    }
    renderFs()
  })
  $('#fsOpenLocal').addEventListener('click', () => {
    if (!state.fs.localDir) return toast('还没有下载过文件', 'error')
    api.fs.openLocal(state.fs.localDir)
  })
  $('#fsNewDir').addEventListener('click', () => requireOnline() && fsNewDir())
  $('#fsRename').addEventListener('click', () => requireOnline() && fsRenameSel())
  $('#fsDelete').addEventListener('click', () => requireOnline() && fsDeleteSel())
  $('#fsDownload').addEventListener('click', () => requireOnline() && fsDownload())
  $('#fsUpload').addEventListener('click', () => requireOnline() && fsUpload())

  const list = $('#fsList')
  // 手机栏行现在也能拖到本机栏，加了 draggable，Chromium 会吞掉行上的 dblclick；
  // 所以和本机栏一样在 click 里自己判定双击，原生 dblclick 保留兜底（两处都先清标记）。
  let lastFsClick = { name: '', at: 0 }
  const fsActivate = (ent) => {
    if (!ent) return
    if (ent.dir) fsLoad(ent.path)
    else if (/\.(png|jpe?g|gif|webp|bmp|txt|log|json|xml|md|csv)$/i.test(ent.name)) previewRemote(ent)
    else fsDownload([ent], { btn: false })
  }
  list.addEventListener('click', (e) => {
    const row = e.target.closest('.fs-row')
    if (!row || row.classList.contains('deleting')) return // 删除中的行不可选
    const name = row.dataset.name
    // 当前显示顺序（已按排序/隐藏过滤），作为 Shift 范围选择的依据
    const names = Array.from(list.querySelectorAll('.fs-row')).map((r) => r.dataset.name)
    // 普通点击 = 单选；Ctrl/⌘ = 加入/移出多选；Shift = 从锚点到本项连续多选
    if (e.shiftKey) {
      applyShiftRange(state.fs.sel, names, state.fs.anchor, name)
    } else if (e.ctrlKey || e.metaKey) {
      if (state.fs.sel.has(name)) state.fs.sel.delete(name)
      else state.fs.sel.add(name)
      state.fs.anchor = name
    } else {
      state.fs.sel.clear()
      state.fs.sel.add(name)
      state.fs.anchor = name
    }
    // 同步所有行的选中态（Ctrl 取消某一项时可能还有其他选中项）
    list.querySelectorAll('.fs-row').forEach((r) =>
      r.classList.toggle('picked', state.fs.sel.has(r.dataset.name))
    )
    updateFsInfo()
    // Shift 是纯选择操作，不参与双击激活
    if (e.shiftKey) {
      lastFsClick = { name: '', at: 0 }
      return
    }
    const now = Date.now()
    const isDouble = lastFsClick.name === name && now - lastFsClick.at < 400
    lastFsClick = isDouble ? { name: '', at: 0 } : { name, at: now }
    if (!isDouble) return
    fsActivate(state.fs.entries.find((x) => x.name === name))
  })
  list.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.fs-row')
    if (!row || row.classList.contains('deleting')) return // 删除中的行不激活
    lastFsClick = { name: '', at: 0 }
    fsActivate(state.fs.entries.find((x) => x.name === row.dataset.name))
  })

  // 右键菜单：文件/目录的常用操作
  list.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    const row = e.target.closest('.fs-row')
    if (row && row.classList.contains('deleting')) return // 删除中的行不弹菜单
    if (!row) {
      return showMenu(e, [
        { label: '新建文件夹', onClick: () => fsNewDir() },
        { label: '上传文件到此处', onClick: () => fsUpload() },
        { label: '刷新', onClick: () => fsLoad(state.fs.path) },
        { label: '复制当前路径', onClick: () => copyText(state.fs.path) }
      ])
    }
    const ent = state.fs.entries.find((x) => x.name === row.dataset.name)
    if (!ent) return
    if (!state.fs.sel.has(ent.name)) {
      state.fs.sel.clear()
      state.fs.sel.add(ent.name)
      renderFs()
    }
    const items = [
      {
        label: ent.dir ? '进入目录' : '下载到本机',
        onClick: () => (ent.dir ? fsLoad(ent.path) : fsDownload([ent], { btn: false }))
      }
    ]
    if (!ent.dir) items.push({ label: '下载到…（选目录）', onClick: () => fsDownload([ent], { ask: true, btn: false }) })
    if (!ent.dir) items.push({ label: '预览（图片 / 文本 / APK）', onClick: () => previewRemote(ent) })
    if (ent.dir) items.push({ label: '下载这个目录', onClick: () => fsDownload([ent], { btn: false }) })
    items.push(
      { label: '文件信息（权限/属主）', onClick: () => fsShowStat(ent) },
      { label: '复制路径', onClick: () => copyText(ent.path) },
      { label: '复制名称', onClick: () => copyText(ent.name) },
      { label: '重命名', onClick: () => fsRenameSel() },
      { label: '上传文件到此处', onClick: () => fsUpload() },
      { label: '刷新', onClick: () => fsLoad(state.fs.path) },
      { label: '删除', danger: true, onClick: () => fsDeleteSel() }
    )
    if (ent.dir) items.splice(items.length - 1, 0, { label: '统计目录大小（du）', onClick: () => fsDu(ent) })
    showMenu(e, items)
  })

  // 本机栏
  $('#lfHome').addEventListener('click', async () => {
    const pl = await lfPlacesGet()
    if (pl.downloads || pl.home) lfLoad(pl.downloads || pl.home)
  })
  // 本机常用位置标签：下载 / 桌面 / 文档 / 图片 / 音乐 / 视频 / 主目录
  $$('#lfQuick .chip[data-lf]').forEach((b) =>
    b.addEventListener('click', async () => {
      const pl = await lfPlacesGet()
      const p = pl[b.dataset.lf]
      if (!p) return toast('取不到这个位置（系统没提供）', 'error')
      lfLoad(p)
    })
  )
  $('#lfUp').addEventListener('click', () => lfLoad(lfParent(state.lf.path)))
  $('#lfRefresh').addEventListener('click', () => lfLoad(state.lf.path))
  $('#lfPickDir').addEventListener('click', async () => {
    const picked = await api.fs.pickDir()
    if (!picked.ok) return toast('选择目录失败：' + picked.error, 'error')
    if (picked.data.canceled) return
    lfLoad(picked.data.dir)
  })
  $('#lfOpenDir').addEventListener('click', () => state.lf.path && api.lf.open(state.lf.path))
  $('#lfUpload').addEventListener('click', () => xfPushToDevice())
  $('#lfPullHere').addEventListener('click', () => requireOnline() && xfPullFromDevice(null, state.lf.path))
  $('#lfPath').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') lfLoad($('#lfPath').value.trim())
  })

  const lfBox = $('#lfList')
  // 行是 draggable 的，Chromium 有时会把双击吞掉，所以双击自己算（两次点击同一条 400ms 内即可）
  let lastLfClick = { name: '', at: 0 }
  const lfActivate = async (ent) => {
    if (!ent) return
    if (ent.dir) return lfLoad(lfJoin(state.lf.path, ent.name))
    const r = await api.lf.open(lfJoin(state.lf.path, ent.name))
    if (r.ok && r.data.error) toast('打不开这个文件：' + r.data.error, 'error')
  }
  lfBox.addEventListener('click', (e) => {
    const row = e.target.closest('.fs-row')
    if (!row || row.classList.contains('deleting')) return // 删除中的行不可选
    const name = row.dataset.name
    // 当前显示顺序（已按排序过滤），作为 Shift 范围选择的依据
    const names = Array.from(lfBox.querySelectorAll('.fs-row')).map((r) => r.dataset.name)
    if (e.shiftKey) {
      applyShiftRange(state.lf.sel, names, state.lf.anchor, name)
    } else if (e.ctrlKey || e.metaKey) {
      if (state.lf.sel.has(name)) state.lf.sel.delete(name)
      else state.lf.sel.add(name)
      state.lf.anchor = name
    } else {
      state.lf.sel.clear()
      state.lf.sel.add(name)
      state.lf.anchor = name
    }
    renderLf()
    // Shift 是纯选择操作，不参与双击激活
    if (e.shiftKey) {
      lastLfClick = { name: '', at: 0 }
      return
    }
    const now = Date.now()
    const isDouble = lastLfClick.name === name && now - lastLfClick.at < 400
    lastLfClick = isDouble ? { name: '', at: 0 } : { name, at: now }
    if (!isDouble) return
    const ent = state.lf.entries.find((x) => x.name === name)
    lfActivate(ent)
  })
  lfBox.addEventListener('dblclick', (e) => {
    // 原生双击到了也照常处理（拖拽生效时可能永远不来，所以上面还留了手动判定）
    const row = e.target.closest('.fs-row')
    if (!row || row.classList.contains('deleting')) return // 删除中的行不激活
    const ent = state.lf.entries.find((x) => x.name === row.dataset.name)
    lastLfClick = { name: '', at: 0 }
    lfActivate(ent)
  })
  lfBox.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    const row = e.target.closest('.fs-row')
    if (row && row.classList.contains('deleting')) return // 删除中的行不弹菜单
    const ent = row ? state.lf.entries.find((x) => x.name === row.dataset.name) : null
    if (!ent) {
      return showMenu(e, [
        { label: '上传本目录全部文件', onClick: () => lfUploadDir() },
        { label: '在资源管理器打开', onClick: () => api.lf.open(state.lf.path) },
        { label: '新建文件夹', onClick: () => lfNewDir() },
        { label: '刷新', onClick: () => lfLoad(state.lf.path) },
        { label: '复制当前路径', onClick: () => copyText(state.lf.path) }
      ])
    }
    const full = lfJoin(state.lf.path, ent.name)
    if (!state.lf.sel.has(ent.name)) {
      state.lf.sel.clear()
      state.lf.sel.add(ent.name)
      renderLf()
    }
    const menuItems = [
      {
        label: ent.dir ? '进入目录' : '上传到手机当前目录',
        onClick: () => (ent.dir ? lfLoad(full) : xfPushToDevice([full]))
      },
      ent.dir
        ? { label: '上传本目录全部文件', onClick: () => lfUploadDir(full) }
        : { label: '用系统程序打开', onClick: () => api.lf.open(full) },
      { label: '在资源管理器里显示', onClick: () => api.lf.reveal(full) },
      { label: '复制完整路径', onClick: () => copyText(full) },
      { label: '刷新', onClick: () => lfLoad(state.lf.path) }
    ]
    // 目录不提供删除（这里只删文件），避免误删整棵目录树
    if (!ent.dir) menuItems.push({ label: '删除（移入回收站）', danger: true, onClick: () => lfDeleteSel() })
    showMenu(e, menuItems)
  })

  // 从本机栏把行拖出去（拖到右侧手机栏 = 上传到那个目录）
  lfBox.addEventListener('dragstart', (e) => {
    const row = e.target.closest('.fs-row')
    if (!row || !e.dataTransfer || row.classList.contains('deleting')) return // 删除中的行不可拖
    const ent = state.lf.entries.find((x) => x.name === row.dataset.name)
    if (!ent) return
    // 拖动的是多选里的某一项 → 整批一起走
    const picked = state.lf.sel.has(ent.name) ? state.lf.entries.filter((x) => state.lf.sel.has(x.name)) : [ent]
    const paths = picked.map((x) => lfJoin(state.lf.path, x.name))
    e.dataTransfer.effectAllowed = 'copy'
    e.dataTransfer.setData(LF_MIME, JSON.stringify(paths))
    e.dataTransfer.setData('text/plain', paths.join('\n'))
    row.classList.add('dragging')
  })
  lfBox.addEventListener('dragend', () => {
    $$('#lfList .fs-row').forEach((el) => el.classList.remove('dragging'))
    $('#fsList').classList.remove('drag-over')
    $$('#fsList .fs-row').forEach((el) => el.classList.remove('drop-on'))
  })

  // 图片悬停预览：在图片行上停 320ms 出缩略图（主进程出 320px 小图，不拉原图）
  const pop = $('#thumbPop')
  const popImg = $('#thumbImg')
  const popCap = $('#thumbCap')
  const thumbCache = new Map()
  let hoverTimer = null
  let hoverName = ''
  const hideThumb = () => {
    if (hoverTimer) {
      clearTimeout(hoverTimer)
      hoverTimer = null
    }
    hoverName = ''
    pop.classList.add('hidden')
  }
  const showThumb = (dataUrl, cap, x0, y0) => {
    popImg.src = dataUrl
    popCap.textContent = cap
    pop.classList.remove('hidden')
    const r = pop.getBoundingClientRect()
    let x = x0 + 18
    let y = y0 + 14
    if (x + r.width > window.innerWidth - 8) x = Math.max(8, x0 - r.width - 18)
    if (y + r.height > window.innerHeight - 8) y = Math.max(8, window.innerHeight - r.height - 8)
    pop.style.left = x + 'px'
    pop.style.top = y + 'px'
  }
  lfBox.addEventListener('mouseover', (e) => {
    const row = e.target.closest('.fs-row')
    if (!row) return hideThumb()
    const name = row.dataset.name
    const ent = state.lf.entries.find((x) => x.name === name)
    if (!ent || ent.dir || fsKind(name, false) !== 'img') return hideThumb()
    if (hoverName === name) return
    hideThumb()
    hoverName = name
    const x0 = e.clientX
    const y0 = e.clientY
    hoverTimer = setTimeout(async () => {
      hoverTimer = null
      if (hoverName !== name) return
      const full = lfJoin(state.lf.path, name)
      let dataUrl = thumbCache.get(full)
      if (dataUrl === undefined) {
        const r = await api.lf.thumb(full)
        dataUrl = r.ok && r.data ? r.data.dataUrl || '' : ''
        if (dataUrl) {
          if (thumbCache.size > 40) thumbCache.clear()
          thumbCache.set(full, dataUrl)
        }
      }
      if (hoverName !== name || !dataUrl) return
      showThumb(dataUrl, `${name} · ${fmtSize(ent.size)}`, x0, y0)
    }, 320)
  })
  lfBox.addEventListener('mouseleave', hideThumb)
  lfBox.addEventListener('mousedown', hideThumb)
  lfBox.addEventListener('scroll', hideThumb)
  window.addEventListener('blur', hideThumb)

  // 传输队列
  $('#xfToggle').addEventListener('click', () => {
    const bar = $('#xfBar')
    bar.classList.toggle('collapsed')
    $('#xfToggle').textContent = bar.classList.contains('collapsed') ? '▸' : '▾'
  })
  $('#xfClear').addEventListener('click', async () => {
    await api.xf.clearDone()
  })
  if (api.xf && api.xf.onUpdate) {
    api.xf.onUpdate((list) => {
      state.xf = list || []
      renderXf()
      xfWatchSettle(state.xf)
    })
    api.xf.list().then((r) => {
      if (r.ok) {
        state.xf = r.data || []
        renderXf()
        // 只登记初始状态，不触发刷新
        for (const t of state.xf) xfSeenState.set(t.id, t.state)
        xfSeeded = true
      }
    })
  }

  // 拖进来上传：支持「本机栏的行」和「系统文件」两种来源；
  // 落在某个目录行上 = 传到那个子目录，落在空白处 = 传到当前目录
  let depth = 0
  const dropDirOf = (target) => {
    const row = target && target.closest ? target.closest('#fsList .fs-row') : null
    if (row) {
      const ent = state.fs.entries.find((x) => x.name === row.dataset.name)
      if (ent && ent.dir) return ent.path
    }
    return state.fs.path
  }
  const markRow = (target) => {
    const row = target && target.closest ? target.closest('#fsList .fs-row') : null
    const ent = row ? state.fs.entries.find((x) => x.name === row.dataset.name) : null
    $$('#fsList .fs-row').forEach((el) => el.classList.remove('drop-on'))
    if (row && ent && ent.dir) row.classList.add('drop-on')
  }
  const acceptsDrag = (e) => dropHasFiles(e) || hasLocalDrag(e)

  list.addEventListener('dragenter', (e) => {
    if (!acceptsDrag(e)) return
    e.preventDefault()
    e.stopPropagation()
    depth++
    list.classList.add('drag-over')
  })
  list.addEventListener('dragover', (e) => {
    if (!acceptsDrag(e)) return
    e.preventDefault()
    e.stopPropagation()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    list.classList.add('drag-over')
    markRow(e.target)
  })
  list.addEventListener('dragleave', (e) => {
    if (!acceptsDrag(e)) return
    depth = Math.max(0, depth - 1)
    if (!depth) {
      list.classList.remove('drag-over')
      $$('#fsList .fs-row').forEach((el) => el.classList.remove('drop-on'))
    }
  })
  list.addEventListener('drop', (e) => {
    if (!acceptsDrag(e)) return
    e.preventDefault()
    e.stopPropagation()
    depth = 0
    list.classList.remove('drag-over')
    $$('#fsList .fs-row').forEach((el) => el.classList.remove('drop-on'))
    const targetDir = dropDirOf(e.target)
    const fromLocal = droppedLocalPaths(e)
    if (fromLocal.length) return xfPushToDevice(fromLocal, targetDir)
    const paths = pathsFromFileList(e.dataTransfer.files)
    if (!paths.length) return
    xfPushToDevice(paths, targetDir)
  })

  // 从手机栏把行拖出去（拖到左侧本机栏 = 下载到那个目录）
  list.addEventListener('dragstart', (e) => {
    const row = e.target.closest('.fs-row')
    if (!row || !e.dataTransfer || row.classList.contains('deleting')) return // 删除中的行不可拖
    const ent = state.fs.entries.find((x) => x.name === row.dataset.name)
    if (!ent) return
    // 拖的是多选里的某一项 → 整批一起下载
    const picked = state.fs.sel.has(ent.name) ? state.fs.entries.filter((x) => state.fs.sel.has(x.name)) : [ent]
    e.dataTransfer.effectAllowed = 'copy'
    e.dataTransfer.setData(FS_MIME, JSON.stringify(picked))
    e.dataTransfer.setData('text/plain', picked.map((x) => x.name).join('\n'))
    row.classList.add('dragging')
  })
  list.addEventListener('dragend', () => {
    $$('#fsList .fs-row').forEach((el) => el.classList.remove('dragging'))
    lfBox.classList.remove('drag-over')
    $$('#lfList .fs-row').forEach((el) => el.classList.remove('drop-on'))
  })

  // 反向：手机栏的行拖进本机栏 → 下载。落在某目录行 = 下载到那个子目录，空白处 = 当前本机目录
  let lfDepth = 0
  const lfDropDirOf = (target) => {
    const row = target && target.closest ? target.closest('#lfList .fs-row') : null
    if (row) {
      const ent = state.lf.entries.find((x) => x.name === row.dataset.name)
      if (ent && ent.dir) return lfJoin(state.lf.path, ent.name)
    }
    return state.lf.path
  }
  const lfMarkRow = (target) => {
    const row = target && target.closest ? target.closest('#lfList .fs-row') : null
    const ent = row ? state.lf.entries.find((x) => x.name === row.dataset.name) : null
    $$('#lfList .fs-row').forEach((el) => el.classList.remove('drop-on'))
    if (row && ent && ent.dir) row.classList.add('drop-on')
  }
  lfBox.addEventListener('dragenter', (e) => {
    if (!hasRemoteDrag(e)) return
    e.preventDefault()
    e.stopPropagation()
    lfDepth++
    lfBox.classList.add('drag-over')
  })
  lfBox.addEventListener('dragover', (e) => {
    if (!hasRemoteDrag(e)) return
    e.preventDefault()
    e.stopPropagation()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    lfBox.classList.add('drag-over')
    lfMarkRow(e.target)
  })
  lfBox.addEventListener('dragleave', (e) => {
    if (!hasRemoteDrag(e)) return
    lfDepth = Math.max(0, lfDepth - 1)
    if (!lfDepth) {
      lfBox.classList.remove('drag-over')
      $$('#lfList .fs-row').forEach((el) => el.classList.remove('drop-on'))
    }
  })
  lfBox.addEventListener('drop', (e) => {
    if (!hasRemoteDrag(e)) return
    e.preventDefault()
    e.stopPropagation()
    lfDepth = 0
    lfBox.classList.remove('drag-over')
    $$('#lfList .fs-row').forEach((el) => el.classList.remove('drop-on'))
    const items = droppedRemoteItems(e)
    if (!items.length) return
    xfPullFromDevice(items, lfDropDirOf(e.target))
  })

  // ------------------------------------------------------------ 指针拖拽
  // Tauri（WebView2）开了原生拖拽后，HTML5 的 dragstart/dragover/drop 根本不会送到页面，
  // 所以两个列表之间的互拖改由鼠标事件自己实现：按住行拖出 6px 就算开始，
  // 落点用 elementFromPoint 判断，悬停有高亮，松手按落点目录上传 / 下载。
  let ptr = null
  let suppressClickUntil = 0

  const ptrClearMarks = () => {
    $('#fsList').classList.remove('drag-over')
    lfBox.classList.remove('drag-over')
    $$('#fsList .fs-row').forEach((el) => el.classList.remove('drop-on'))
    $$('#lfList .fs-row').forEach((el) => el.classList.remove('drop-on'))
  }

  const ptrStart = (e, side) => {
    if (ptr || e.button !== 0) return
    const row = e.target.closest && e.target.closest('.fs-row')
    if (!row || row.classList.contains('deleting')) return
    ptr = { side, x0: e.clientX, y0: e.clientY, row, started: false, payload: null, ghost: null }
  }

  const ptrMove = (e) => {
    if (!ptr) return
    if (!ptr.started) {
      if (Math.abs(e.clientX - ptr.x0) + Math.abs(e.clientY - ptr.y0) < 6) return
      const pick = (entries, sel, dir, name) => {
        const ent = entries.find((x) => x.name === name)
        if (!ent) return null
        return sel.has(ent.name) ? entries.filter((x) => sel.has(x.name)) : [ent]
      }
      if (ptr.side === 'local') {
        const picked = pick(state.lf.entries, state.lf.sel, state.lf.path, ptr.row.dataset.name)
        if (!picked || !picked.length) return (ptr = null)
        ptr.payload = { paths: picked.map((x) => lfJoin(state.lf.path, x.name)), n: picked.length }
      } else {
        const picked = pick(state.fs.entries, state.fs.sel, state.fs.path, ptr.row.dataset.name)
        if (!picked || !picked.length) return (ptr = null)
        ptr.payload = { items: picked, n: picked.length }
      }
      if (!(state.devices || []).some((d) => d.state === 'device')) {
        toast('先连接一台手机再拖', 'error')
        ptr = null
        return
      }
      ptr.started = true
      const g = document.createElement('div')
      g.className = 'adbm-drag-ghost'
      g.textContent = (ptr.side === 'local' ? '上传 ' : '下载 ') + ptr.payload.n + ' 项'
      document.body.appendChild(g)
      ptr.ghost = g
      ptr.row.classList.add('dragging')
      document.body.classList.add('adbm-dragging')
    }
    e.preventDefault()
    if (ptr.ghost) {
      ptr.ghost.style.setProperty('--x', e.clientX + 'px')
      ptr.ghost.style.setProperty('--y', e.clientY + 'px')
    }
    const over = document.elementFromPoint(e.clientX, e.clientY)
    const onFs = !!(over && over.closest && over.closest('#fsList'))
    const onLf = !!(over && over.closest && over.closest('#lfList'))
    const wantFs = ptr.side === 'local'
    $('#fsList').classList.toggle('drag-over', onFs && wantFs)
    lfBox.classList.toggle('drag-over', onLf && !wantFs)
    if (wantFs) markRow(over)
    else lfMarkRow(over)
  }

  const ptrEnd = (e) => {
    if (!ptr) return
    const p = ptr
    ptr = null
    const over = document.elementFromPoint(e.clientX, e.clientY)
    if (p.ghost) p.ghost.remove()
    p.row.classList.remove('dragging')
    document.body.classList.remove('adbm-dragging')
    ptrClearMarks()
    if (!p.started) return
    suppressClickUntil = Date.now() + 400
    if (p.side === 'local') {
      const onFs = !!(over && over.closest && over.closest('#fsList'))
      if (!onFs) return toast('松手要落在右侧手机栏里（落在目录行上就传进那个目录）', 'error')
      xfPushToDevice(p.payload.paths, dropDirOf(over))
    } else {
      const onLf = !!(over && over.closest && over.closest('#lfList'))
      if (!onLf) return toast('松手要落在左侧本机栏里（落在目录行上就下到那个目录）', 'error')
      xfPullFromDevice(p.payload.items, lfDropDirOf(over))
    }
  }

  const ptrAbort = () => {
    if (!ptr) return
    if (ptr.ghost) ptr.ghost.remove()
    ptr.row.classList.remove('dragging')
    ptr = null
    ptrClearMarks()
    document.body.classList.remove('adbm-dragging')
  }

  lfBox.addEventListener('pointerdown', (e) => ptrStart(e, 'local'))
  list.addEventListener('pointerdown', (e) => ptrStart(e, 'remote'))
  window.addEventListener('pointermove', ptrMove, { passive: false })
  window.addEventListener('pointerup', ptrEnd)
  window.addEventListener('pointercancel', ptrAbort)
  window.addEventListener('blur', ptrAbort)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') ptrAbort()
  })
  // 拖完紧跟的 click 不要当成「点行」（否则会进目录 / 改选中）
  document.addEventListener(
    'click',
    (e) => {
      if (Date.now() < suppressClickUntil) {
        e.stopPropagation()
        e.preventDefault()
      }
    },
    true
  )
}

// ------------------------------------------------------------ 性能与稳定性

function fmtRate(bps) {
  if (bps == null) return '—'
  if (bps < 1024) return Math.round(bps) + ' B/s'
  if (bps < 1024 * 1024) return (bps / 1024).toFixed(1) + ' KB/s'
  return (bps / 1024 / 1024).toFixed(2) + ' MB/s'
}

function drawSpark(cv, values, opts = {}) {
  const dpr = window.devicePixelRatio || 1
  const w = cv.clientWidth || 120
  const h = cv.clientHeight || 56
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr)
    cv.height = Math.round(h * dpr)
  }
  const ctx = cv.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)

  // 背景网格
  ctx.strokeStyle = 'rgba(255,255,255,0.05)'
  ctx.lineWidth = 1
  for (let i = 1; i < 3; i++) {
    const y = (h / 3) * i
    ctx.beginPath()
    ctx.moveTo(0, y + 0.5)
    ctx.lineTo(w, y + 0.5)
    ctx.stroke()
  }

  const vals = (values || []).filter((v) => v != null && !Number.isNaN(v))
  if (vals.length < 2) return
  let max = opts.max
  if (!max) {
    max = Math.max(...vals)
    max = max > 0 ? max * 1.2 : 1
  }
  const n = vals.length
  const stepX = w / Math.max(1, n - 1)
  const yOf = (v) => h - Math.max(0, Math.min(1, v / max)) * (h - 3) - 1.5

  const color = opts.color || '#4c8dff'
  ctx.beginPath()
  ctx.moveTo(0, yOf(vals[0]))
  for (let i = 1; i < n; i++) ctx.lineTo(i * stepX, yOf(vals[i]))
  ctx.strokeStyle = color
  ctx.lineWidth = 1.6
  ctx.lineJoin = 'round'
  ctx.stroke()

  ctx.lineTo((n - 1) * stepX, h)
  ctx.lineTo(0, h)
  ctx.closePath()
  const grad = ctx.createLinearGradient(0, 0, 0, h)
  grad.addColorStop(0, color + '55')
  grad.addColorStop(1, color + '00')
  ctx.fillStyle = grad
  ctx.fill()
}

function renderPerf() {
  const p = state.perf
  const last = p.last
  const s = p.series
  appTrackBtnSync()

  drawSpark($('#perfCpuChart'), s.cpu, { max: last ? last.cpuMax : 800, color: '#4c8dff' })
  drawSpark($('#perfMemChart'), s.mem, { max: 100, color: '#33cc7a' })
  drawSpark($('#perfBattChart'), s.batt, { max: 100, color: '#ffb43a' })
  drawSpark($('#perfNetChart'), s.net, { color: '#a879ff' })

  if (!last) return
  const cpu = last.cpuPct == null ? null : Math.round(last.cpuPct)
  $('#perfCpuVal').textContent = cpu == null ? '—' : cpu + '%'
  $('#perfCpuSub').textContent = `${last.cores} 核 · 合计上限 ${last.cpuMax}%`
  $('#perfCpuPeak').textContent = p.peak.cpu ? '峰 ' + Math.round(p.peak.cpu) + '%' : '—'

  $('#perfMemVal').textContent = last.memPct + '%'
  $('#perfMemSub').textContent = `已用 ${fmtSize(last.memUsed)} / ${fmtSize(last.memTotal)}`
  $('#perfMemPeak').textContent = p.peak.mem ? '峰 ' + Math.round(p.peak.mem) + '%' : '—'

  $('#perfBattVal').textContent = (last.level == null ? '—' : last.level + '%')
  const temps = []
  if (last.battTemp != null) temps.push(`${last.battTemp.toFixed(1)}℃ 电池`)
  if (last.socTemp != null) temps.push(`${last.socTemp.toFixed(1)}℃ SoC`)
  $('#perfBattSub').textContent = temps.join(' · ') || '温度不可读'
  $('#perfBattPeak').textContent = p.peak.battTemp ? '峰 ' + p.peak.battTemp.toFixed(1) + '℃' : '—'

  $('#perfNetVal').textContent = '↓ ' + fmtRate(last.rxBps)
  $('#perfNetSub').textContent = '↑ ' + fmtRate(last.txBps) + ` · 累计 ↓ ${fmtSize(last.rxTotal)} / ↑ ${fmtSize(last.txTotal)}`
  $('#perfNetPeak').textContent = p.peak.net ? '峰 ' + fmtRate(p.peak.net) : '—'

  $('#perfStat').textContent = `${s.cpu.length} 个采样点 · 每 ${p.interval / 1000} 秒 · ${last.rxBps == null ? '等待下一次采样算速率' : '采集中'}`
}

async function perfTick() {
  const p = state.perf
  if (!p.running || !state.current) return
  const serial = state.current
  const r = await api.perf.sample(serial)
  if (!p.running || state.current !== serial) return
  if (r.ok) {
    const d = r.data
    p.last = d
    const push = (arr, v) => {
      arr.push(v)
      if (arr.length > 120) arr.shift()
    }
    push(p.series.cpu, d.cpuPct == null ? 0 : d.cpuPct)
    push(p.series.mem, d.memPct)
    push(p.series.batt, d.level == null ? 0 : d.level)
    push(p.series.net, d.rxBps == null ? 0 : d.rxBps)
    p.peak.cpu = Math.max(p.peak.cpu, d.cpuPct || 0)
    p.peak.mem = Math.max(p.peak.mem, d.memPct || 0)
    p.peak.battTemp = Math.max(p.peak.battTemp, d.battTemp || 0)
    p.peak.net = Math.max(p.peak.net, d.rxBps || 0)
    p.errors = 0
    renderPerf()
  } else {
    p.errors++
    $('#perfStat').textContent = `采样失败 ${p.errors} 次：${r.error}`
  }
  if (p.running) p.timer = setTimeout(perfTick, p.interval)
}

function perfStart() {
  if (!state.current) return toast('先选一台设备', 'error')
  const p = state.perf
  if (p.running) return
  p.running = true
  p.errors = 0
  $('#perfToggle').textContent = '暂停采样'
  $('#perfStat').textContent = '采集中…'
  perfTick()
}

function perfStop() {
  const p = state.perf
  p.running = false
  if (p.timer) clearTimeout(p.timer)
  p.timer = null
  $('#perfToggle').textContent = '开始采样'
}

function perfReset() {
  perfStop()
  appTrackStop()
  state.perf = {
    running: false,
    timer: null,
    interval: state.perf.interval,
    last: null,
    errors: 0,
    series: { cpu: [], mem: [], batt: [], net: [] },
    peak: { cpu: 0, mem: 0, battTemp: 0, net: 0 },
    app: { pkg: '', running: false, timer: null, series: { fps: [], cpu: [], mem: [] }, last: null }
  }
  renderPerf()
  renderAppTrack()
}

async function loadProcs() {
  const d = requireOnline()
  if (!d) return
  const list = $('#perfProcList')
  list.innerHTML = '<div class="empty-mini">读取中…</div>'
  const r = await api.perf.procs(d.serial, 18)
  if (!r.ok) {
    list.innerHTML = `<div class="fs-err">${esc(r.error)}</div>`
    return
  }
  const rows = r.data.rows || []
  if (!rows.length) {
    list.innerHTML = '<div class="empty-mini">没取到进程（部分 ROM 限制了 top 输出）</div>'
    return
  }
  list.innerHTML = rows
    .map((p) => {
      const hot = p.cpu >= 25 ? ' hot' : ''
      const title = `${p.name}${p.pkg ? ' · ' + p.pkg : ''} · PID ${p.pid} · ${p.user} · 内存占比 ${p.memPct}%`
      return (
        `<div class="proc-row" title="${esc(title)}">` +
        `<span class="proc-name">${esc(p.name)}</span>` +
        `<span class="proc-cpu${hot}">${p.cpu.toFixed(1)}%</span>` +
        `<span class="proc-mem">${esc(p.res)}</span>` +
        `<button class="proc-kill" data-pkg="${esc(p.pkg || '')}" data-name="${esc(p.name)}" ${
          p.pkg ? '' : 'disabled style="opacity:0"'
        }>强停</button>` +
        '</div>'
      )
    })
    .join('')
  $$('#perfProcList .proc-kill').forEach((b) =>
    b.addEventListener('click', async () => {
      const pkg = b.dataset.pkg
      if (!pkg) return
      if (!confirm(`强制停止 ${pkg}？`)) return
      const rr = await api.perf.kill(state.current, pkg)
      if (!rr.ok) return toast('失败：' + rr.error, 'error')
      toast('已强停 ' + pkg, 'success')
      loadProcs()
    })
  )
}

async function loadCrashes() {
  const d = requireOnline()
  if (!d) return
  const list = $('#perfCrashList')
  list.innerHTML = '<div class="empty-mini">读取中…</div>'
  const [cr, anrs] = await Promise.all([api.perf.crashes(d.serial), api.perf.anrs(d.serial)])
  if (!cr.ok) {
    list.innerHTML = `<div class="fs-err">${esc(cr.error)}</div>`
    return
  }
  const rows = cr.data || []
  const anrRows = anrs.ok ? anrs.data || [] : []
  if (!rows.length && !anrRows.length) {
    list.innerHTML = '<div class="empty-mini">最近没有崩溃 / ANR 记录</div>'
    return
  }
  const crashHtml = rows
    .map(
      (c) =>
        `<div class="crash-row">` +
        `<div class="crash-top"><span class="crash-kind ${c.kind}">${c.kind === 'anr' ? 'ANR' : '崩溃'}</span>` +
        `<span class="crash-pkg">${esc(c.pkg || '未知应用')}</span>` +
        `<span class="crash-time">${esc(c.time || '')}</span></div>` +
        `<div class="crash-msg" title="${esc(c.message || '')}">${esc(c.message || '（无异常摘要，详情看 Logcat）')}</div>` +
        '</div>'
    )
    .join('')
  const anrHtml = anrRows
    .map(
      (a, i) =>
        `<div class="crash-row clickable" data-anr="${i}">` +
        `<div class="crash-top"><span class="crash-kind anr">ANR</span>` +
        `<span class="crash-pkg">${esc(a.pkg || '未知应用')}</span>` +
        `<span class="crash-time">${esc(a.time || '')}</span></div>` +
        `<div class="crash-msg">${esc(a.reason || '（点开看栈）')}</div>` +
        '</div>'
    )
    .join('')
  list.innerHTML = anrHtml + crashHtml
  list.querySelectorAll('.crash-row.clickable').forEach((row) => {
    row.onclick = () => showAnrDetail(anrRows[Number(row.dataset.anr)])
  })
}

// ------------------------------------------------------------ 单应用跟踪

function renderAppTrack() {
  const a = state.perf.app
  drawSpark($('#perfFpsChart'), a.series.fps, { max: 120, color: '#33cc7a' })
  drawSpark($('#perfAppCpuChart'), a.series.cpu, { max: 100, color: '#4c8dff' })
  drawSpark($('#perfAppMemChart'), a.series.mem, { max: 0, color: '#a879ff' })
  const last = a.last
  if (!last) {
    if (!a.running) {
      $('#perfFpsVal').textContent = '—'
      $('#perfAppCpuVal').textContent = '—'
      $('#perfAppMemVal').textContent = '—'
    }
    return
  }
  $('#perfFpsVal').textContent = last.fps == null ? '—' : Math.round(last.fps) + ' FPS'
  $('#perfFpsSub').textContent =
    last.fps == null && last.p90 != null
      ? `画面静止（无新增帧）· 90 线 ${last.p90}ms`
      : last.p90 != null
        ? `90 线 ${last.p90}ms · 掉帧 ${last.jankyPct != null ? last.jankyPct + '%' : '—'}`
        : 'gfxinfo 统计窗口'
  const fpsPeak = Math.max(0, ...a.series.fps)
  $('#perfFpsPeak').textContent = fpsPeak ? '峰 ' + Math.round(fpsPeak) : '—'

  $('#perfAppCpuVal').textContent = last.cpu == null ? '—' : Math.round(last.cpu) + '%'
  $('#perfAppCpuSub').textContent = last.threads ? `${last.threads} 线程 · PID ${last.pid}` : '/proc 时间片差值'
  const cpuPeak = Math.max(0, ...a.series.cpu)
  $('#perfAppCpuPeak').textContent = cpuPeak ? '峰 ' + Math.round(cpuPeak) + '%' : '—'

  $('#perfAppMemVal').textContent = last.rssKB ? fmtSize(last.rssKB * 1024) : '—'
  $('#perfAppMemSub').textContent = 'VmRSS（进程常驻内存）'
  const memPeak = Math.max(0, ...a.series.mem)
  $('#perfAppMemPeak').textContent = memPeak ? '峰 ' + fmtSize(memPeak * 1024) : '—'
}

async function appTrackTick() {
  const a = state.perf.app
  if (!a.running || !state.current) return
  const serial = state.current
  const pkg = a.pkg
  const t0 = Date.now()
  // gfxinfo 在部分 ROM/无线上要好几秒，隔几拍取一次，避免把 CPU/内存曲线拖稀
  a.tickN = (a.tickN || 0) + 1
  const wantGfx = a.tickN === 1 || a.tickN % 3 === 0
  const [g, p] = await Promise.all([
    wantGfx ? api.perf.gfx(serial, pkg).catch(() => null) : Promise.resolve(a.lastGfx || null),
    api.perf.appProc(serial, pkg)
  ])
  if (wantGfx) a.lastGfx = g
  if (!a.running || a.pkg !== pkg) return
  const dt = Math.max(0.5, (Date.now() - t0) / 1000)
  const prev = a.last || {}
  const push = (arr, v) => {
    arr.push(v)
    if (arr.length > 120) arr.shift()
  }
  const gfx = g && g.ok ? g.data : null
  let fps = null
  if (wantGfx && gfx && gfx.frames != null && prev.frames != null && gfx.frames >= prev.frames) {
    const win = (Date.now() - (a.lastAt || Date.now())) / 1000
    if (win > 0.5) fps = (gfx.frames - prev.frames) / win
  }
  let cpu = null
  if (p && p.ok && p.data.pid) {
    const cur = p.data
    if (prev.ticks != null && cur.ticks >= prev.ticks) {
      cpu = ((cur.ticks - prev.ticks) / (dt * 100)) * 100 / Math.max(1, (p.data.cores || 1))
    }
  }
  a.lastAt = Date.now()
  a.last = {
    fps,
    frames: gfx ? gfx.frames : prev.frames,
    p90: gfx ? gfx.p90 : null,
    jankyPct: gfx ? gfx.jankyPct : null,
    cpu,
    ticks: p && p.ok ? p.data.ticks : prev.ticks,
    rssKB: p && p.ok ? p.data.rssKB : 0,
    pid: p && p.ok ? p.data.pid : 0,
    threads: p && p.ok ? p.data.threads : 0
  }
  if (fps != null) push(a.series.fps, Math.max(0, Math.min(144, fps)))
  if (cpu != null) push(a.series.cpu, Math.max(0, Math.min(400, cpu)))
  if (a.last.rssKB) push(a.series.mem, a.last.rssKB)
  const pts = Math.max(a.series.fps.length, a.series.cpu.length, a.series.mem.length)
  $('#perfAppStat').textContent = a.last.pid
    ? `跟踪中 · ${a.pkg} · ${pts} 个点`
    : `跟踪中 · ${a.pkg} · 进程未运行，先启动应用`
  renderAppTrack()
  if (a.running) a.timer = setTimeout(appTrackTick, 2000)
}

/** 应用列表里点「跟踪」：跳到性能页，把这个包名填好并开始跟踪 */
async function appTrackFrom(pkg) {
  if (!state.current) return toast('先连接一台设备', 'error')
  if (!pkg) return
  const label = nameOf(pkg) || pkg
  switchTab('perf')
  const inp = $('#perfPkg')
  if (inp) inp.value = pkg
  if (state.perf.app.running) {
    if (state.perf.app.pkg === pkg) return toast('已经在跟踪 ' + label, '')
    appTrackStop()
  }
  toast(`跳到性能页跟踪 ${label}…`, '')
  await appTrackStart()
}

/** 跟踪按钮联动：跟踪期间「开始跟踪」保持禁用（文字变「跟踪中…」），停止后恢复；「停止」反过来 */
function appTrackBtnSync() {
  const running = !!(state.perf.app && state.perf.app.running)
  const start = $('#perfAppStart')
  const stop = $('#perfAppStop')
  // 启动过程中按钮上是 spinner，那会儿别去改文字/禁用态
  if (start && !start.querySelector('.spinner')) {
    start.disabled = running
    start.textContent = running ? '跟踪中…' : '开始跟踪'
  }
  if (stop) stop.disabled = !running
}

/** 应用列表里点「跟踪日志」：跳到 Logcat 页，只抓这个包的日志 */
async function appLogFrom(pkg) {
  const d = requireOnline()
  if (!d) return
  if (!pkg) return
  const label = nameOf(pkg) || pkg
  switchTab('logcat')
  const inp = $('#logPkg')
  if (inp) inp.value = pkg
  // 已经在抓别的（或全部）就先把上一轮停掉，免得两条日志流混在一起
  if (state.log.running) await stopLogcat(true)
  const pr = await api.logcat.pidOf(d.serial, pkg)
  if (!pr.ok || !pr.data) {
    return toast(`${label} 没在运行，先启动应用再跟踪日志`, 'error')
  }
  toast(`跳到日志页，只抓 ${label}（pid ${pr.data}）`, '')
  await startLogcat()
}

async function appTrackStart() {
  const d = requireOnline()
  if (!d) return
  const pkg = ($('#perfPkg').value || '').trim()
  if (!pkg) return toast('先填要跟踪的包名（应用页右键可复制）', 'error')
  if (state.perf.app.running) return toast('已经在跟踪了，先停止', 'error')
  const btn = $('#perfAppStart')
  if (btn.disabled) return
  setBusy(btn, true, '启动中')
  const pr = await api.perf.appProc(d.serial, pkg)
  if (pr.ok && !pr.data.pid) {
    toast('应用没在运行，已帮你启动', '')
    await api.apps.action(d.serial, pkg, 'launch')
    await new Promise((r) => setTimeout(r, 3000))
  }
  const r = await api.perf.gfxReset(d.serial, pkg)
  setBusy(btn, false, '开始跟踪')
  if (!r.ok) return toast('初始化帧统计失败：' + r.error, 'error')
  state.perf.app = { pkg, running: true, timer: null, series: { fps: [], cpu: [], mem: [] }, last: null, lastAt: Date.now() }
  $('#perfAppStat').textContent = '跟踪中 · ' + pkg
  $('#perfAppOut').innerHTML = ''
  appTrackBtnSync()
  appTrackTick()
}

function appTrackStop() {
  const a = state.perf.app
  a.running = false
  if (a.timer) clearTimeout(a.timer)
  a.timer = null
  $('#perfAppStat').textContent = a.pkg ? `已停止 · ${a.pkg}` : '未跟踪'
  appTrackBtnSync()
}

async function fpsOnce() {
  const d = requireOnline()
  if (!d) return
  const pkg = ($('#perfPkg').value || '').trim()
  if (!pkg) return toast('先填包名', 'error')
  const btn = $('#perfFpsOnce')
  setBusy(btn, true, '采样中')
  await api.perf.gfxReset(d.serial, pkg)
  await new Promise((r) => setTimeout(r, 5000))
  const r = await api.perf.gfx(d.serial, pkg)
  setBusy(btn, false, '测 5 秒帧率')
  if (!r.ok) return toast('读取失败：' + r.error, 'error')
  const g = r.data
  const fps = g.frames == null ? null : g.frames / 5
  $('#perfAppOut').innerHTML = `<div class="perf-out-box">
    <div class="perf-out-title">帧率采样（5 秒窗口）</div>
    <div class="perf-out-grid">
      <div><b>${fps == null ? '—' : Math.round(fps)}</b><span>FPS</span></div>
      <div><b>${g.frames == null ? '—' : g.frames}</b><span>渲染帧数</span></div>
      <div><b>${g.jankyPct == null ? '—' : g.jankyPct + '%'}</b><span>掉帧率</span></div>
      <div><b>${g.p50 == null ? '—' : g.p50 + 'ms'}</b><span>P50</span></div>
      <div><b>${g.p90 == null ? '—' : g.p90 + 'ms'}</b><span>P90</span></div>
      <div><b>${g.p99 == null ? '—' : g.p99 + 'ms'}</b><span>P99</span></div>
    </div>
    <div class="dim" style="font-size:11px;margin-top:6px">掉帧 ${g.janky || 0} 帧 · 卡 UI 线程 ${g.slowUi || 0} · 卡绘制 ${g.slowDraw || 0} · 丢 Vsync ${g.missedVsync || 0}</div>
  </div>`
}

async function coldStartTest() {
  const d = requireOnline()
  if (!d) return
  const pkg = ($('#perfPkg').value || '').trim()
  if (!pkg) return toast('先填包名', 'error')
  const btn = $('#perfCold')
  setBusy(btn, true, '测试中')
  const r = await api.perf.coldStart(d.serial, pkg)
  setBusy(btn, false, '测冷启动')
  if (!r.ok) return toast('冷启动测试失败：' + r.error, 'error')
  const c = r.data
  const judge = (v, good, ok) => (v == null ? '' : v <= good ? 'green' : v <= ok ? 'amber' : 'red')
  $('#perfAppOut').innerHTML = `<div class="perf-out-box">
    <div class="perf-out-title">冷启动（强停后启动）</div>
    <div class="perf-out-grid">
      <div><b class="${judge(c.thisTime, 500, 1200)}">${c.thisTime == null ? '—' : c.thisTime + 'ms'}</b><span>ThisTime 最后一个 Activity</span></div>
      <div><b class="${judge(c.totalTime, 800, 2000)}">${c.totalTime == null ? '—' : c.totalTime + 'ms'}</b><span>TotalTime 整体</span></div>
      <div><b>${c.waitTime == null ? '—' : c.waitTime + 'ms'}</b><span>WaitTime 含系统等待</span></div>
    </div>
    <div class="dim mono" style="font-size:11px;margin-top:6px">${esc(c.component)}${c.status ? ' · ' + esc(c.status) : ''}</div>
    <div class="dim" style="font-size:11px;margin-top:4px">参考：ThisTime &lt;500ms 良好，&gt;1200ms 偏慢（低端机 / 冷启动含 dex 校验会更久）</div>
  </div>`
  const pane = $('#pane-perf')
  if (pane) pane.scrollTop = 10000
}

async function loadAnrs() {
  const d = requireOnline()
  if (!d) return null
  const r = await api.perf.anrs(d.serial)
  return r.ok ? r.data : []
}

function showAnrDetail(a) {
  openUtil(
    'ANR 详情',
    `${a.pkg || '未知应用'}${a.time ? ' · ' + a.time : ''}`,
    `<div class="drawer-sec">
      ${drawerRow('原因', a.reason || '—', true)}
      ${a.stack ? `<div class="dv mono" style="white-space:pre-wrap;margin-top:8px">${esc(a.stack)}</div>` : ''}
      <div class="dim" style="font-size:11px;margin-top:8px">下面是 dumpsys 原始输出的开头部分（完整栈在 /data/anr，需要 root）</div>
      <pre class="anr-pre">${esc((a.text || '').slice(0, 6000))}</pre>
    </div>`,
    '<button class="btn ghost" data-u="copy">复制全文</button>'
  )
  const b = $('#utilFoot').querySelector('[data-u="copy"]')
  if (b) b.onclick = () => copyText(a.text || '')
}

async function makeReport() {  const d = requireOnline()
  if (!d) return
  const btn = $('#perfReport')
  setBusy(btn, true, '生成中')
  const r = await api.perf.report(d.serial)
  setBusy(btn, false, '生成环境报告')
  if (!r.ok) return toast('生成失败：' + r.error, 'error')
  toast('已生成环境报告：' + r.data.path, 'success')
  api.misc.showItem(r.data.path)
}

function bindPerf() {
  $('#perfToggle').addEventListener('click', () => {
    if (state.perf.running) perfStop()
    else perfStart()
  })
  $('#perfInterval').addEventListener('change', (e) => {
    state.perf.interval = Number(e.target.value) || 2000
    if (state.perf.running) {
      perfStop()
      perfStart()
    }
  })
  $('#perfProcs').addEventListener('click', loadProcs)
  $('#perfCrashes').addEventListener('click', loadCrashes)
  $('#perfReport').addEventListener('click', makeReport)
  $('#perfAppStart').addEventListener('click', appTrackStart)
  $('#perfAppStop').addEventListener('click', appTrackStop)
  $('#perfFpsOnce').addEventListener('click', fpsOnce)
  $('#perfCold').addEventListener('click', coldStartTest)
  window.addEventListener('resize', () => {
    if ($('#pane-perf').classList.contains('active')) renderPerf()
  })
}

// ------------------------------------------------------------ 应用详情抽屉

let drawerPkg = ''

function closeDrawer() {
  $('#appDrawer').classList.add('hidden')
  $('#drawerMask').classList.add('hidden')
  $('#appDrawer').setAttribute('aria-hidden', 'true')
  drawerPkg = ''
}

function drawerRow(k, v, mono) {
  if (v === undefined || v === null || v === '') return ''
  return `<div class="drow"><div class="dk">${esc(k)}</div><div class="dv${mono ? ' mono' : ''}">${esc(v)}</div></div>`
}

async function openAppDetail(pkg) {
  const d = requireOnline()
  if (!d) return
  drawerPkg = pkg
  const a = state.apps.find((x) => x.pkg === pkg) || {}
  $('#drawerPkg').textContent = pkg
  $('#drawerSub').textContent = [a.versionName ? 'v' + a.versionName : '', a.system ? '系统应用' : '第三方应用', d.model || '']
    .filter(Boolean)
    .join(' · ')
  paintDrawerHead(pkg)
  $('#drawerBody').innerHTML = '<div class="drawer-loading"><span class="spinner"></span>读取应用详情…</div>'
  $('#drawerFoot').innerHTML = ''
  $('#appDrawer').classList.remove('hidden')
  $('#appDrawer').setAttribute('aria-hidden', 'false')
  $('#drawerMask').classList.remove('hidden')

  const r = await api.apps.detail(d.serial, pkg)
  if (drawerPkg !== pkg) return
  if (!r.ok) {
    $('#drawerBody').innerHTML = `<div class="drawer-loading" style="color:#ff8f8f">读取失败：${esc(r.error)}</div>`
    renderDrawerFoot(pkg)
    return
  }
  renderDetail(pkg, r.data)
  renderDrawerFoot(pkg)

  // 详情页顺手补名称（命中缓存几乎无感）
  if (!labelOf(pkg)) {
    api.apps.names(d.serial, pkg, a.versionCode).then((nr) => {
      if (nr.ok && drawerPkg === pkg) applyName(pkg, nr.data)
    })
  }
}

function renderDetail(pkg, i) {
  const grantedSet = new Set(i.granted || [])
  const perms = (i.requested || []).slice().sort()
  const permHtml = perms.length
    ? `<div class="perm-list">${perms
        .map(
          (p) =>
            `<span class="perm ${grantedSet.has(p) ? 'on' : ''}">${esc(p.replace(/^android\.permission\./, ''))}</span>`
        )
        .join('')}</div>`
    : '<div class="dv" style="color:var(--dim)">无</div>'

  $('#drawerBody').innerHTML = `
    <div class="drawer-sec">
      <div class="drawer-sec-title">基本信息</div>
      ${drawerRow('包名', i.pkg, true)}
      ${drawerRow('版本', i.versionName ? `${i.versionName}（${i.versionCode}）` : i.versionCode)}
      ${drawerRow('SDK', `min ${i.minSdk || '?'} · target ${i.targetSdk || '?'}`)}
      ${drawerRow('ABI', i.abi)}
      ${drawerRow('UID', i.appId)}
      ${drawerRow('安装时间', i.installedAt)}
      ${drawerRow('更新时间', i.updatedAt)}
      ${drawerRow('安装来源', i.installer)}
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">组件数量</div>
      ${drawerRow('Activity', String(i.counts.activity))}
      ${drawerRow('Service', String(i.counts.service))}
      ${drawerRow('Receiver', String(i.counts.receiver))}
      ${drawerRow('Provider', String(i.counts.provider))}
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">路径与签名</div>
      ${drawerRow('APK 路径', i.codePath, true)}
      ${drawerRow('数据目录', i.dataDir, true)}
      ${drawerRow('签名', i.signature, true)}
      ${drawerRow('标记', i.flags)}
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">权限（已授予 ${(i.granted || []).length} / 申请 ${perms.length}）</div>
      ${permHtml}
    </div>`
}

function renderDrawerFoot(pkg) {
  const fd = $('#drawerFoot')
  fd.innerHTML = `
    <button class="btn primary" data-d="launch">启动</button>
    <button class="btn ghost" data-d="forceStop">强停</button>
    <button class="btn ghost" data-d="clear">清除数据</button>
    <button class="btn ghost" data-d="export">导出 APK</button>
    <button class="btn ghost" data-d="copy">复制包名</button>
    <button class="btn danger" data-d="uninstall">卸载</button>`
  $$('#drawerFoot button').forEach((b) => {
    b.addEventListener('click', async () => {
      const act = b.dataset.d
      if (act === 'copy') return copyText(pkg)
      const names = { launch: '启动', forceStop: '强停', clear: '清除数据', uninstall: '卸载', export: '导出' }
      // 导出 APK / 卸载 / 清数据都要等手机回执，先把整个底部工具条锁住，防止重复点
      const foot = $$('#drawerFoot button')
      if (foot.some((x) => x.disabled)) return
      foot.forEach((x) => (x.disabled = true))
      setBusy(b, true, names[act] || act)
      try {
        if (act === 'export') await exportApk(pkg)
        else {
          await appAct(pkg, act, names[act] || act)
          if (act === 'uninstall') closeDrawer()
        }
      } finally {
        setBusy(b, false, names[act] || act)
        foot.forEach((x) => (x.disabled = false))
      }
    })
  })
}

// ------------------------------------------------------------ 截图

// 预览器状态：scale 为缩放倍数，x/y 为相对居中的平移像素（屏幕坐标），fitMode 表示当前是「适应窗口」
const viewer = { w: 0, h: 0, scale: 1, x: 0, y: 0, fitMode: true, drag: null, hasImg: false, path: '' }
const ZOOM_MIN = 0.05
const ZOOM_MAX = 12

async function doScreenshot() {
  const d = requireOnline()
  if (!d) return
  const btn = $('#btnShot')
  setBusy(btn, true, '截图中')
  const r = await api.screen.capture(d.serial)
  setBusy(btn, false, '截取当前屏幕')
  if (!r.ok) return toast('截图失败：' + r.error, 'error')
  viewer.path = r.data.path
  shotSetSrc(toFileUrl(r.data.path))
  // 从磁盘重读目录，保证缩略图与文件创建时间一致
  loadShots()
  toast('已保存：' + r.data.path.split('\\').pop(), 'success')
}

/** 从截图目录读取全部图片，按创建时间倒序，刷新底栏 */
async function loadShots() {
  const r = await api.screen.listShots()
  if (!r.ok) return
  state.shots = r.data.files || []
  renderShots()
}

function shotSetSrc(url) {
  const img = $('#shotImg')
  viewer.hasImg = true
  viewer.fitMode = true
  viewer.x = 0
  viewer.y = 0
  $('#shotEmpty').hidden = true
  img.hidden = false
  img.onload = () => {
    viewer.w = img.naturalWidth || 1
    viewer.h = img.naturalHeight || 1
    shotFit()
  }
  img.src = url
  if (img.complete && img.naturalWidth) {
    viewer.w = img.naturalWidth
    viewer.h = img.naturalHeight
    shotFit()
  }
}

function shotStageSize() {
  const st = $('#shotStage')
  return { vw: st.clientWidth - 16, vh: st.clientHeight - 16 }
}

function shotApply() {
  const img = $('#shotImg')
  if (!viewer.hasImg) return
  img.style.transform = `translate(-50%, -50%) translate(${viewer.x}px, ${viewer.y}px) scale(${viewer.scale})`
  $('#shotZoom').textContent = Math.round(viewer.scale * 100) + '%'
  $('#shotZoom').title = viewer.fitMode ? '当前：适应窗口' : '当前：自由缩放'
}

function shotFit() {
  if (!viewer.hasImg) return
  const { vw, vh } = shotStageSize()
  if (vw <= 0 || vh <= 0) return
  viewer.scale = Math.min(vw / viewer.w, vh / viewer.h, 1)
  viewer.x = 0
  viewer.y = 0
  viewer.fitMode = true
  shotApply()
}

// 给自检/调试用的只读快照
function shotZoom() {
  return { scale: viewer.scale, x: viewer.x, y: viewer.y, fit: viewer.fitMode, hasImg: viewer.hasImg }
}

function shotActualSize() {
  if (!viewer.hasImg) return
  viewer.scale = 1
  viewer.x = 0
  viewer.y = 0
  viewer.fitMode = false
  shotApply()
}

function clampPan() {
  const st = $('#shotStage')
  const halfW = (viewer.w * viewer.scale) / 2
  const halfH = (viewer.h * viewer.scale) / 2
  const maxX = Math.max(0, halfW - st.clientWidth / 2 + 24)
  const maxY = Math.max(0, halfH - st.clientHeight / 2 + 24)
  viewer.x = Math.max(-maxX, Math.min(maxX, viewer.x))
  viewer.y = Math.max(-maxY, Math.min(maxY, viewer.y))
}

/**
 * 以画面上某点为锚点缩放：锚点（px,py 为相对 stage 左上角的坐标）在缩放后位置不变
 */
function shotZoomAt(factor, px, py) {
  if (!viewer.hasImg) return
  const st = $('#shotStage')
  const cur = { x: px - st.clientWidth / 2, y: py - st.clientHeight / 2 }
  const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, viewer.scale * factor))
  if (Math.abs(next - viewer.scale) < 1e-6) return
  // 当前锚点对应的图像坐标（相对图像中心，scale=1 下的像素）
  const u = (cur.x - viewer.x) / viewer.scale
  const v = (cur.y - viewer.y) / viewer.scale
  viewer.x = cur.x - u * next
  viewer.y = cur.y - v * next
  viewer.scale = next
  viewer.fitMode = false
  clampPan()
  shotApply()
}

function shotZoomCenter(factor) {
  const st = $('#shotStage')
  shotZoomAt(factor, st.clientWidth / 2, st.clientHeight / 2)
}

function bindShotViewer() {
  const st = $('#shotStage')
  const img = $('#shotImg')

  $('#btnShot').addEventListener('click', doScreenshot)
  $('#btnOpenShots').addEventListener('click', () => api.screen.openFolder())
  // 扫描按钮：从磁盘重读截图目录，刷新底栏缩略图（非破坏性，不需要确认）
  $('#btnShotScan').addEventListener('click', async () => {
    const btn = $('#btnShotScan')
    btn.classList.remove('scanning')
    void btn.offsetWidth
    btn.classList.add('scanning')
    setTimeout(() => btn.classList.remove('scanning'), 600)
    const r = await api.screen.listShots()
    if (!r.ok) return toast('扫描失败：' + r.error, 'error')
    state.shots = r.data.files || []
    renderShots()
    toast(`已扫描截图目录，共 ${state.shots.length} 张`, 'success')
  })
  // 齿轮按钮：打开设置抽屉，并滚动定位到「截图保存目录」那一行
  $('#btnShotDirSet').addEventListener('click', () => {
    openSettings()
    requestAnimationFrame(() => {
      const row = $('#setShotDirText')
      if (row) {
        row.scrollIntoView({ block: 'center' })
        row.classList.add('setting-focus')
        setTimeout(() => row.classList.remove('setting-focus'), 1600)
      }
    })
  })
  $('#shotIn').addEventListener('click', () => shotZoomCenter(1.25))
  $('#shotOut').addEventListener('click', () => shotZoomCenter(1 / 1.25))
  $('#shotFit').addEventListener('click', shotFit)
  $('#shot1x').addEventListener('click', shotActualSize)

  st.addEventListener(
    'wheel',
    (e) => {
      if (!viewer.hasImg) return
      e.preventDefault()
      const rect = st.getBoundingClientRect()
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
      shotZoomAt(factor, e.clientX - rect.left, e.clientY - rect.top)
    },
    { passive: false }
  )

  st.addEventListener('dblclick', () => {
    if (!viewer.hasImg) return
    if (viewer.fitMode) shotActualSize()
    else shotFit()
  })

  st.addEventListener('pointerdown', (e) => {
    if (!viewer.hasImg || e.button !== 0) return
    viewer.drag = { sx: e.clientX, sy: e.clientY, ox: viewer.x, oy: viewer.y }
    st.classList.add('dragging')
    st.setPointerCapture?.(e.pointerId)
  })
  st.addEventListener('pointermove', (e) => {
    if (!viewer.drag) return
    viewer.x = viewer.drag.ox + (e.clientX - viewer.drag.sx)
    viewer.y = viewer.drag.oy + (e.clientY - viewer.drag.sy)
    viewer.fitMode = false
    shotApply()
  })
  const endDrag = () => {
    if (!viewer.drag) return
    viewer.drag = null
    st.classList.remove('dragging')
    clampPan()
    shotApply()
  }
  st.addEventListener('pointerup', endDrag)
  st.addEventListener('pointercancel', endDrag)
  st.addEventListener('pointerleave', endDrag)

  // 窗口尺寸变化后，适应模式要跟着重算
  let rt = null
  window.addEventListener('resize', () => {
    if (!viewer.hasImg || !viewer.fitMode) return
    clearTimeout(rt)
    rt = setTimeout(shotFit, 120)
  })
  img.addEventListener('error', () => toast('截图文件读取失败', 'error'))

  // ---- 底栏缩略图条：左右按钮 + 滚轮横向 + 按住拖动滑动 ----
  const strip = $('#shotHistory')
  const step = () => Math.max(160, strip.clientWidth * 0.8)
  $('#shotPrev').addEventListener('click', () => strip.scrollBy({ left: -step(), behavior: 'smooth' }))
  $('#shotNext').addEventListener('click', () => strip.scrollBy({ left: step(), behavior: 'smooth' }))
  // 竖向滚轮映射成横向滚动（横向滚轮/触控板保留原生行为）
  strip.addEventListener(
    'wheel',
    (e) => {
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY
      if (!d) return
      if (strip.scrollWidth <= strip.clientWidth) return
      e.preventDefault()
      strip.scrollLeft += d
    },
    { passive: false }
  )
  let swipe = null
  strip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    swipe = { x: e.clientX, sl: strip.scrollLeft, moved: false }
  })
  strip.addEventListener('pointermove', (e) => {
    if (!swipe) return
    const dx = e.clientX - swipe.x
    if (Math.abs(dx) > 4) swipe.moved = true
    if (swipe.moved) strip.scrollLeft = swipe.sl - dx
  })
  const endSwipe = () => {
    if (swipe && swipe.moved) {
      suppressThumbClick = true
      setTimeout(() => (suppressThumbClick = false), 60)
    }
    swipe = null
  }
  strip.addEventListener('pointerup', endSwipe)
  strip.addEventListener('pointercancel', endSwipe)
  strip.addEventListener('pointerleave', endSwipe)
}

// 拖动滑动后抑制一次缩略图点击，避免误触发预览
let suppressThumbClick = false

function renderShots() {
  const strip = $('#shotHistory')
  const shots = state.shots || []
  if (!shots.length) {
    strip.innerHTML = '<div class="shot-nohistory">还没有截图，点「截取当前屏幕」开始</div>'
    return
  }
  strip.innerHTML = shots
    .map((s, i) => {
      const active = s.path === viewer.path ? ' active' : ''
      const when = s.created ? new Date(s.created).toLocaleString('zh-CN', { hour12: false }) : ''
      return (
        `<div class="shot-thumb${active}" data-i="${i}" title="${esc(s.name || s.path)}${when ? ' · ' + when : ''}">` +
        `<img src="${toFileUrl(s.path)}" loading="lazy" alt="${esc(s.name || '')}" />` +
        `<button class="shot-del" title="删除这张截图" aria-label="删除截图">×</button>` +
        `</div>`
      )
    })
    .join('')
  $$('#shotHistory .shot-thumb').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (suppressThumbClick) return
      // 点删除按钮时不当成预览
      if (e.target.closest('.shot-del')) return
      const s = state.shots[Number(el.dataset.i)]
      if (!s) return
      viewer.path = s.path
      shotSetSrc(toFileUrl(s.path))
      $$('#shotHistory .shot-thumb').forEach((n) => n.classList.toggle('active', n === el))
    })
    const del = el.querySelector('.shot-del')
    del.addEventListener('click', async () => {
      const s = state.shots[Number(el.dataset.i)]
      if (!s) return
      if (!confirm(`确定删除这张截图吗？\n\n${s.name}\n\n删除后不可恢复。`)) return
      const r = await api.screen.deleteShot(s.path)
      if (!r.ok) return toast('删除失败：' + r.error, 'error')
      // 若删掉的正是当前预览，清空画面
      if (viewer.path === s.path) {
        viewer.path = ''
        viewer.hasImg = false
        const img = $('#shotImg')
        img.hidden = true
        img.removeAttribute('src')
        $('#shotEmpty').hidden = false
        $('#shotEmpty').textContent = '点「截取当前屏幕」开始'
      }
      toast('已删除：' + s.name)
      loadShots()
    })
  })
}

// ------------------------------------------------------------ Logcat

const LOG_RE = /^(\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}\.\d+)\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.*?)\s*:\s(.*)$/
const LEVEL_ORDER = { V: 0, D: 1, I: 2, W: 3, E: 4, F: 5, A: 6 }

function parseLogLine(line) {
  const m = line.match(LOG_RE)
  if (!m) return { level: '', tag: '', msg: line, raw: line, time: '' }
  return { time: m[2], pid: m[3], level: m[5], tag: m[6], msg: m[7], raw: line }
}

function passFilter(l) {
  const st = state.log
  if (st.level !== 'V' && (LEVEL_ORDER[l.level] ?? 0) < LEVEL_ORDER[st.level]) return false
  if (st.tag && !(l.tag || '').toLowerCase().includes(st.tag.toLowerCase())) return false
  if (st.keyword) {
    let hit = false
    try {
      hit = new RegExp(st.keyword, 'i').test(l.raw)
    } catch {
      hit = l.raw.toLowerCase().includes(st.keyword.toLowerCase())
    }
    if (!hit) return false
  }
  return true
}

function renderLog(reset) {
  const view = $('#logView')
  const st = state.log
  const items = st.raw.filter(passFilter).slice(-1500)
  view.innerHTML = items
    .map((l) => {
      if (!l.level) return `<div class="log-line">${esc(l.raw)}</div>`
      return `<div class="log-line"><span class="dim">${esc(l.time)}</span> <span class="lv lv-${l.level}">${l.level}</span> <span style="color:#9fb0c8">${esc(l.tag)}</span>: ${esc(l.msg)}</div>`
    })
    .join('')
  view.scrollTop = view.scrollHeight
  $('#logStat').textContent = `${st.raw.length} 行 · 显示 ${items.length} 行${st.paused ? ' · 已暂停' : ''}`
}

function appendLog(text) {
  const st = state.log
  const lines = text.split(/\r?\n/).filter((x) => x.length)
  let added = 0
  for (const line of lines) {
    st.raw.push(parseLogLine(line))
    added++
  }
  if (st.raw.length > 8000) st.raw.splice(0, st.raw.length - 8000)
  if (st.paused) {
    $('#logStat').textContent = `${st.raw.length} 行 · 已暂停（暂停期间仍在接收）`
    return
  }
  if (!added) return
  const view = $('#logView')
  const nearBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 80
  const fresh = st.raw.slice(-added).filter(passFilter)
  if (fresh.length) {
    const html = fresh
      .map((l) => {
        if (!l.level) return `<div class="log-line">${esc(l.raw)}</div>`
        return `<div class="log-line"><span class="dim">${esc(l.time)}</span> <span class="lv lv-${l.level}">${l.level}</span> <span style="color:#9fb0c8">${esc(l.tag)}</span>: ${esc(l.msg)}</div>`
      })
      .join('')
    view.insertAdjacentHTML('beforeend', html)
    while (view.childElementCount > 2000) view.removeChild(view.firstElementChild)
  }
  if (nearBottom) view.scrollTop = view.scrollHeight
  const tail = st.running
    ? st.pkg
      ? `只抓 ${st.pkg}${st.pid ? ` (pid ${st.pid})` : '（等进程）'}`
      : '抓取中'
    : '已停止'
  $('#logStat').textContent = `${st.raw.length} 行 · ${tail}`
}

async function startLogcat() {
  const d = requireOnline()
  if (!d) return
  if (state.log.running) return
  const pkg = $('#logPkg').value.trim()
  state.log.serial = d.serial
  state.log.pkg = pkg
  state.log.pid = ''
  state.log.raw = []
  state.log.running = true
  state.log.token = (state.log.token || 0) + 1
  $('#logView').innerHTML = ''
  if (pkg) {
    // 指定包名就只抓这个进程：没在运行就先等着，绝不退化成抓全部日志
    const pr = await api.logcat.pidOf(d.serial, pkg)
    const pid = pr.ok && pr.data ? pr.data : ''
    if (pid) {
      state.log.pid = pid
      const r = await api.logcat.start(d.serial, { pid, token: state.log.token })
      if (!r.ok) {
        state.log.running = false
        return toast('启动失败：' + r.error, 'error')
      }
      $('#logStat').textContent = `抓取中 · ${pkg} (pid ${pid})`
      toast(`只抓 ${pkg}（pid ${pid}）`)
    } else {
      // 等它启动：每 2 秒查一次 pid，出现了再挂上去
      $('#logStat').textContent = `等待应用启动 · ${pkg}（只抓这个应用，没输出就是没有）`
      toast(`${pkg} 没在运行：等它启动后自动开抓`, '')
    }
    logPidWatch()
  } else {
    const r = await api.logcat.start(d.serial, { token: state.log.token })
    if (!r.ok) {
      state.log.running = false
      return toast('启动失败：' + r.error, 'error')
    }
    $('#logStat').textContent = '抓取中…'
  }
  $('#btnLogStart').disabled = true
  $('#btnLogStop').disabled = false
}

/** 跟踪某个包时盯着它的 pid：进程重启（pid 变了）或先从无到有，都重新挂上日志流 */
function logPidWatch() {
  const st = state.log
  if (st.watchTimer) clearTimeout(st.watchTimer)
  st.watchTimer = null
  if (!st.running || !st.pkg) return
  st.watchTimer = setTimeout(async () => {
    st.watchTimer = null
    if (!st.running || !st.pkg) return
    const serial = st.serial || state.current
    if (serial) {
      const pr = await api.logcat.pidOf(serial, st.pkg)
      if (!st.running || !st.pkg) return
      const pid = pr.ok && pr.data ? pr.data : ''
      if (pid && pid !== st.pid) {
        st.pid = pid
        st.token = (st.token || 0) + 1
        await api.logcat.start(serial, { pid, token: st.token })
        $('#logStat').textContent = `抓取中 · ${st.pkg} (pid ${pid})`
        toast(`已挂上 ${st.pkg}（pid ${pid}）`, '')
      } else if (!pid && st.pid) {
        st.pid = ''
        $('#logStat').textContent = `等待应用启动 · ${st.pkg}（进程已退出）`
      }
    }
    logPidWatch()
  }, 2000)
}

async function stopLogcat(silent) {
  const st = state.log
  st.running = false
  if (st.watchTimer) clearTimeout(st.watchTimer)
  st.watchTimer = null
  st.token = (st.token || 0) + 1 // 让在途的旧流事件失效
  const serial = st.serial || state.current
  if (serial) await api.logcat.stop(serial)
  $('#btnLogStart').disabled = false
  $('#btnLogStop').disabled = true
  if (!silent) {
    $('#logStat').textContent = `${st.raw.length} 行 · 已停止${st.pkg ? ' · ' + st.pkg : ''}`
  }
}

function exportLog() {
  const st = state.log
  if (!st.raw.length) return toast('还没有日志', 'error')
  const content = st.raw.map((l) => l.raw).join('\r\n')
  api.misc.saveText({ defaultName: `logcat_${Date.now()}.log`, content }).then((r) => {
    if (r.ok && r.data && r.data.path) toast('已导出：' + r.data.path, 'success')
    else if (r.ok && r.data && r.data.canceled) {
      /* 用户取消 */
    } else if (!r.ok) toast('导出失败：' + r.error, 'error')
  })
}

// ------------------------------------------------------------ 终端

const termHistory = []
let termIdx = -1

async function runTerm(cmd) {
  const d = requireOnline()
  if (!d) return
  const out = $('#termOut')
  out.insertAdjacentHTML('beforeend', `<div class="cmd">$ ${esc(cmd)}</div>`)
  out.scrollTop = out.scrollHeight
  const termBtn = $('#btnTermRun')
  if (termBtn) setBusy(termBtn, true, '执行中')
  const r = await api.term.exec(d.serial, cmd)
  if (termBtn) setBusy(termBtn, false, '执行')
  if (!r.ok) {
    out.insertAdjacentHTML('beforeend', `<div class="err">${esc(r.error)}</div>`)
  } else {
    const text = r.data.out || '(无输出)'
    out.insertAdjacentHTML('beforeend', `<div class="${r.data.ok ? 'ok' : 'err'}">${esc(text)}</div>`)
  }
  out.scrollTop = out.scrollHeight
  if (cmd.trim()) {
    termHistory.push(cmd)
    termIdx = termHistory.length
  }
}

// ------------------------------------------------------------ 自定义快捷命令（终端页）
// 占位符：{serial}=当前设备序列号；其余原样。scope=shell 走设备 shell，adb 走本机 adb。

function cmExpand(cmd) {
  return String(cmd || '').replace(/\{serial\}/g, state.current || '')
}

function renderCustomCmds() {
  const box = $('#cmList')
  if (!box) return
  const list = state.customCmds || []
  if (!list.length) {
    box.innerHTML = '<span class="dim" style="font-size:11px">还没添加，点「＋ 管理」新建</span>'
    return
  }
  box.innerHTML = list
    .map(
      (c, i) =>
        `<button class="btn chip cm-chip" data-i="${i}" title="${esc(c.cmd)}">${esc(
          c.name
        )}${c.scope === 'adb' ? ' <span class="cm-scope">adb</span>' : ''}</button>`
    )
    .join('')
  Array.from(box.querySelectorAll('.cm-chip')).forEach((b) =>
    b.addEventListener('click', () => runCustomCmd(Number(b.dataset.i)))
  )
}

async function runCustomCmd(i) {
  const c = (state.customCmds || [])[i]
  if (!c) return
  const d = requireOnline()
  if (!d) return
  const cmd = cmExpand(c.cmd)
  const out = $('#termOut')
  out.insertAdjacentHTML('beforeend', `<div class="cmd">$ ${esc(cmd)}${c.scope === 'adb' ? '  (本机 adb)' : ''}</div>`)
  out.scrollTop = out.scrollHeight
  const r = await api.cmd.exec(d.serial, c.scope === 'adb' ? 'adb' : 'shell', cmd)
  if (!r.ok) {
    out.insertAdjacentHTML('beforeend', `<div class="err">${esc(r.error || r.out || '执行失败')}</div>`)
  } else {
    out.insertAdjacentHTML(
      'beforeend',
      `<div class="${r.ok && r.code === 0 ? 'ok' : 'err'}">${esc(r.out || '(无输出)')}</div>`
    )
  }
  out.scrollTop = out.scrollHeight
}

// 用右侧工具抽屉编辑自定义命令（增删、改名、改命令、选 scope）
function openCmdManager() {
  const list = (state.customCmds || []).map((c) => ({ ...c })) // 编辑副本，保存才落盘
  const draft = () => {
    const rows = $$('#cmEditList .cm-edit-row')
    return rows.map((row, i) => ({
      id: row.dataset.id || list[i]?.id || String(Date.now() + i),
      name: row.querySelector('.cm-edit-name').value.trim(),
      cmd: row.querySelector('.cm-edit-cmd').value.trim(),
      scope: row.querySelector('.cm-edit-scope').value
    }))
  }
  const paint = () => {
    const box = $('#cmEditList')
    if (!box) return
    if (!list.length) {
      box.innerHTML = '<div class="empty-mini">还没有自定义命令，点「添加一条」新建</div>'
      return
    }
    box.innerHTML = list
      .map(
        (c, i) => `<div class="cm-edit-row" data-id="${esc(c.id || i)}">
          <div class="tool-row">
            <input class="input sm-input flex1 cm-edit-name" placeholder="显示名称" value="${esc(c.name)}" />
            <select class="input sm-input cm-edit-scope">
              <option value="shell" ${c.scope !== 'adb' ? 'selected' : ''}>设备 shell</option>
              <option value="adb" ${c.scope === 'adb' ? 'selected' : ''}>本机 adb</option>
            </select>
            <button class="btn ghost sm cm-edit-del" title="删除这一条">✕</button>
          </div>
          <div class="tool-row">
            <input class="input sm-input mono flex1 cm-edit-cmd" placeholder="命令，如 getprop ro.product.model；{serial} 可占位" value="${esc(c.cmd)}" />
          </div>
        </div>`
      )
      .join('')
    Array.from(box.querySelectorAll('.cm-edit-del')).forEach((btn, i) =>
      btn.addEventListener('click', () => {
        const cur = draft()
        cur.splice(i, 1)
        list.length = 0
        list.push(...cur)
        paint()
      })
    )
  }
  const body = `
    <div class="tool-tip" style="margin-bottom:8px">命令在终端页一键执行。scope 选「设备 shell」走 <span class="mono">adb shell</span>，「本机 adb」走 adb 命令本身。<span class="mono">{serial}</span> 会自动替换成当前设备序列号。</div>
    <div id="cmEditList"></div>
    <div class="set-acts" style="padding-top:8px">
      <button class="btn ghost sm" id="cmEditAdd">＋ 添加一条</button>
    </div>`
  openUtil('自定义命令', '终端页的「我的命令」栏', body, '<button class="btn ghost" id="cmEditCancel">取消</button><button class="btn primary" id="cmEditSave">保存</button>')
  paint()
  $('#cmEditAdd').addEventListener('click', () => {
    list.push(...draft())
    list.push({ id: '', name: '', cmd: '', scope: 'shell' })
    paint()
  })
  $('#cmEditCancel').addEventListener('click', closeUtil)
  $('#cmEditSave').addEventListener('click', async () => {
    const final = draft().filter((c) => c.name && c.cmd)
    try {
      const r = await api.cmd.save(final)
      if (!r.ok) throw new Error(r.error)
      state.customCmds = (r.data || []).slice()
      state.settings.customCmds = state.customCmds
      renderCustomCmds()
      closeUtil()
      toast('已保存 ' + state.customCmds.length + ' 条自定义命令', 'success')
    } catch (e) {
      toast('保存失败：' + (e.message || e), 'error')
    }
  })
}

// ------------------------------------------------------------ Tab

// ============================================================ 投屏（截图流）
// 说明：不自带 scrcpy，走「连续截图 + 输入注入」，零额外依赖；高帧率可选拉外部 scrcpy。
const mirror = {
  on: false,
  timer: null,
  busy: false,
  fail: 0,
  frames: 0,
  fps: 0,
  fpsAt: 0,
  size: null,
  serial: '',
  last: '未开始'
}

function setMirrorStat(t) {
  mirror.last = t
  const el = $('#mvStat')
  if (el) el.textContent = t
}

const mirrorView = { zoom: 100 }
let mirrorLaunching = false

// scrcpy 投屏时的状态：帧率 / 分辨率由主进程从 scrcpy 的输出里解析后推过来
const scStats = { pid: 0, fps: 0, w: 0, h: 0 }

function scStatText() {
  const bits = ['投屏']
  // scrcpy 只在画面变化时才出帧，静止时它报 0 fps，这里显示「静止」别当故障
  if (scStats.fps > 0) bits.push(scStats.fps.toFixed(1) + ' 帧/秒')
  else if (scStats.pid) bits.push('静止')
  if (scStats.w && scStats.h) bits.push(scStats.w + '×' + scStats.h)
  return bits.join(' · ')
}

/** 状态标签：scrcpy 在跑就显示帧率，截图流在跑由 mirrorTick 自己写，都没跑就回到上次的文案 */
function refreshMirrorStat() {
  if (mirror.on) return
  if (scEmbed.pid) {
    setMirrorStat(scStatText())
    return
  }
  setMirrorStat(mirror.last || '未开始')
}

/** 「开始投屏」「停止」跟着实际状态走：截图流或 scrcpy 任一在跑，开始就禁用、停止就可用 */
function mirrorUiSync() {
  const a = $('#mvStart')
  const b = $('#mvStop')
  const live = !!scEmbed.pid
  const busy = mirror.on || live || mirrorLaunching
  if (a) a.disabled = busy
  if (b) b.disabled = !(mirror.on || live)
  // 原生/嵌入投屏时：隐藏截图流控件，显示画面大小缩放
  const pane = $('#pane-mirror')
  if (pane) pane.classList.toggle('scrcpy-mode', live)
  // 原生子窗口会盖住投屏区，toast 得挪到右侧侧栏那一列去，否则提示会被它遮住
  document.body.classList.toggle('scrcpy-live', live)
  scrcpyIcon()
}

/** 工具栏 scrcpy 图标：只有「正在用 scrcpy 投屏」才亮绿灯；装好但空闲是灰点，缺 server 是黄点，没装是暗的 */
function scrcpyIcon() {
  const b = $('#mvScrcpyBtn')
  if (!b) return
  const info = scState.info || {}
  const ok = !!(info.exists && info.serverOk)
  const run = !!scEmbed.pid
  b.classList.toggle('run', run)
  b.classList.toggle('ready', !run && ok)
  b.classList.toggle('warn', !run && !!info.exists && !info.serverOk)
  b.classList.toggle('off', !info.exists)
  if (run) b.title = 'scrcpy 正在投屏（点开可看参数 / 结束）'
  else if (ok) b.title = `scrcpy ${info.version || ''} · ${SC_SOURCE[info.source] || info.source}（点开设置）`.replace(/\s+/g, ' ')
  else if (info.exists) b.title = 'scrcpy 不完整（缺 scrcpy-server），点开修复'
  else b.title = '未安装 scrcpy，点开下载'
}

function mirrorLog(t) {
  const el = $('#mvLog')
  if (!el) return
  const line = document.createElement('div')
  line.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '  ' + t
  el.appendChild(line)
  while (el.childElementCount > 60) el.removeChild(el.firstChild)
  el.scrollTop = el.scrollHeight
}

function applyMirrorScale() {
  const img = $('#mirrorImg')
  const stage = $('#mirrorStage')
  const sel = $('#mvScale')
  if (!img || !stage || !sel) return
  const mode = sel.value || 'fit'
  if (mode === 'fit') {
    img.style.width = '100%'
    img.style.maxHeight = '100%'
    img.style.objectFit = 'contain'
    stage.style.alignItems = 'center'
    stage.style.justifyContent = 'center'
  } else {
    img.style.maxHeight = 'none'
    img.style.objectFit = 'fill'
    img.style.width = mode + '%'
    stage.style.alignItems = 'flex-start'
    stage.style.justifyContent = 'flex-start'
  }
}

async function mirrorStart() {
  const d = requireOnline()
  if (!d) return
  if (mirror.on) return
  mirror.on = true
  mirror.fail = 0
  mirror.frames = 0
  mirror.fpsAt = performance.now()
  mirror.serial = d.serial
  mirrorUiSync()
  applyMirrorScale()
  try {
    const s = await api.mirror.size(d.serial)
    mirror.size = s.ok ? s.data : null
  } catch {
    mirror.size = null
  }
  mirrorLog(`开始投屏 ${d.model || d.serial}${mirror.size ? ` · ${mirror.size.w}×${mirror.size.h}` : ''}`)
  setMirrorStat('连接中…')
  mirrorTick()
}

function mirrorStop(reason) {
  if (!mirror.on) return
  mirror.on = false
  if (mirror.timer) clearTimeout(mirror.timer)
  mirror.timer = null
  mirrorUiSync()
  setMirrorStat('已停止' + (reason ? ' · ' + reason : ''))
  if (reason) mirrorLog('停止：' + reason)
  // scrcpy 可能还在投，别把它抢掉
  if (scEmbed.pid) refreshMirrorStat()
}

async function mirrorTick() {
  if (!mirror.on) return
  const serial = state.current
  if (!serial || serial !== mirror.serial) return mirrorStop('设备已切换')
  const t0 = performance.now()
  if (!mirror.busy) {
    mirror.busy = true
    try {
      const r = await api.mirror.frame(serial)
      // 取帧是异步的：这中间用户可能已经点了停止，晚到的结果不许再改状态标签
      if (!mirror.on) {
        mirror.busy = false
        return
      }
      if (!r.ok) {
        mirror.fail++
        setMirrorStat('取帧失败：' + r.error)
        if (mirror.fail >= 4) {
          mirror.busy = false
          return mirrorStop('连续取帧失败')
        }
      } else {
        mirror.fail = 0
        const img = $('#mirrorImg')
        img.src = r.data.url
        img.classList.remove('hidden')
        $('#mirrorEmpty').classList.add('hidden')
        mirror.frames++
        const now = performance.now()
        if (now - mirror.fpsAt >= 1000) {
          mirror.fps = Math.round((mirror.frames * 1000) / (now - mirror.fpsAt))
          mirror.frames = 0
          mirror.fpsAt = now
        }
        setMirrorStat(
          `${mirror.fps > 0 ? mirror.fps + ' 帧/秒 · ' : '取帧较慢 · '}单帧 ${r.data.ms}ms · ${Math.round(
            r.data.bytes / 1024
          )} KB`
        )
      }
    } catch (e) {
      mirror.fail++
      setMirrorStat('取帧异常：' + (e.message || e))
    }
    mirror.busy = false
  }
  if (mirror.on) {
    const iv = $('#mvInterval')
    const gap = Number(iv && iv.value) || 300
    // 取帧本身就要几百毫秒，把这段时间从间隔里扣掉，链路慢时尽量贴近“连续取帧”
    const used = performance.now() - t0
    mirror.timer = setTimeout(mirrorTick, Math.max(0, gap - used))
  }
}

/** 画面坐标 → 设备坐标 */
function mirrorPoint(ev) {
  const img = $('#mirrorImg')
  const size = mirror.size || { w: 1080, h: 2400 }
  const rect = img.getBoundingClientRect()
  if (!rect.width || !rect.height) return null
  const x = Math.max(0, Math.min(size.w, Math.round(((ev.clientX - rect.left) / rect.width) * size.w)))
  const y = Math.max(0, Math.min(size.h, Math.round(((ev.clientY - rect.top) / rect.height) * size.h)))
  return { x, y }
}

/** 「投屏」入口统一走 scrcpy：默认原生，右侧 scrcpy 设置里可改成兼容模式 */
async function mirrorStartDirect() {
  if (mirrorLaunching || mirror.on || scEmbed.pid) return false
  const d = requireOnline()
  if (!d) return false
  mirrorLaunching = true
  mirrorUiSync()
  try {
    return await scrcpyStartMirror()
  } finally {
    mirrorLaunching = false
    mirrorUiSync()
  }
}

/** 投屏到本页：原生或 scrcpy 兼容由主进程按设置里的「投屏方式」决定 */
async function scrcpyStartMirror() {
  const d = requireOnline()
  if (!d) return false
  scSlowReset(d.serial)
  const r = await api.mirror.scrcpyLaunch(d.serial)
  if (!r.ok) {
    toast('投屏启动失败：' + r.error, 'error')
    return false
  }
  if (mirror.on) mirrorStop('改用 scrcpy 投屏')
  mirrorLog('投屏启动：' + r.data.args.join(' '))
  if (state.tab !== 'mirror') switchTab('mirror')
  closeUtil()
  const ok = await scEmbedStart(r.data.pid)
  toast(ok ? '已开始投屏' : '投屏已启动（未能嵌入，窗口独立显示）', ok ? 'success' : 'warn')
  return true
}

// ---- scrcpy 投屏帧率过低的提示：一次投屏只提示一次，别刷屏
const scSlow = { serial: '', warned: false, low: 0 }

function hideMirrorWarn() {
  const el = $('#mvWarn')
  if (el) el.classList.add('hidden')
}

function scSlowReset(serial) {
  scSlow.serial = serial || ''
  scSlow.warned = false
  scSlow.low = 0
  hideMirrorWarn()
}

function scSlowHintText(fps) {
  // 模拟器和真机瓶颈完全不同，给的建议也分开
  if (/^emulator-/i.test(scSlow.serial)) {
    return `画面只有 ${fps} 帧/秒，多半是本机跑模拟器吃力：到「模拟器」页右键这台 AVD → 硬件调整，把内存加到 4096MB 以上、CPU 核数加到 4–6，或把分辨率降到 720×1600 再冷启动；同时别在后台跑编译、视频渲染这类重负载。`
  }
  return `画面只有 ${fps} 帧/秒，卡点在手机上：先清掉后台大应用、关掉省电 / 游戏加速限制，数据线换 USB3 口或换短线；还慢就在 scrcpy 设置里把「分辨率上限」降到 720p、「帧率上限」设 60。`
}

/** 连续 3 次采样都低于 10 帧才提示（画面静止时 scrcpy 报 0，不算慢） */
function scSlowCheck() {
  if (!scStats.pid) return
  const fps = scStats.fps
  if (fps > 0 && fps < 10) scSlow.low++
  else if (fps >= 10) scSlow.low = 0
  if (scSlow.warned || scSlow.low < 3) return
  scSlow.warned = true
  const txt = Math.round(fps * 10) / 10
  const box = $('#mvWarnText')
  if (box) box.textContent = scSlowHintText(txt)
  const el = $('#mvWarn')
  if (el) el.classList.remove('hidden')
  mirrorLog(`帧率偏低（${txt} 帧/秒），已给出优化建议（本次投屏不再重复提示）`)
}

function bindMirror() {
  $('#mvStart').addEventListener('click', () => mirrorStartDirect())
  const warnClose = $('#mvWarnClose')
  if (warnClose) warnClose.addEventListener('click', () => hideMirrorWarn())
  $('#mvStop').addEventListener('click', async () => {
    if (mirrorLaunching) return
    // 同一个「停止」管两种投屏：scrcpy 在跑就先停 scrcpy
    if (scEmbed.pid) {
      await api.scrcpy.stop()
      scEmbedStop()
      mirrorLog('停止投屏')
      return
    }
    mirrorStop('手动停止')
  })
  api.scrcpy.onStats((s) => {
    scStats.pid = s && s.pid ? s.pid : 0
    scStats.fps = (s && Number(s.fps)) || 0
    scStats.w = (s && Number(s.w)) || 0
    scStats.h = (s && Number(s.h)) || 0
    // scrcpy 自己退了（手机上点退出、拔线等）：把嵌入态一起收掉
    if (!scStats.pid && scEmbed.pid) scEmbedStop()
    else {
      scSlowCheck()
      refreshMirrorStat()
    }
  })
  const ivEl = $('#mvInterval')
  if (ivEl) ivEl.addEventListener('change', () => {
    if (mirror.on) mirrorLog('帧间隔改为 ' + ivEl.value + 'ms')
  })
  const scEl = $('#mvScale')
  if (scEl) scEl.addEventListener('change', applyMirrorScale)

  // 画面大小：在投屏窗口范围内连续缩放（25%–100%，100% = 恰好适应窗口）
  const zoomEl = $('#mvZoom')
  if (zoomEl) {
    try {
      const saved = Number(localStorage.getItem('adbm.mirrorZoom'))
      if (Number.isFinite(saved) && saved >= 25 && saved <= 100) mirrorView.zoom = Math.round(saved)
    } catch {}
    zoomEl.value = String(mirrorView.zoom)
    const showZoom = () => {
      const val = $('#mvZoomVal')
      if (val) val.textContent = mirrorView.zoom + '%'
    }
    showZoom()
    zoomEl.addEventListener('input', () => {
      const v = Number(zoomEl.value)
      mirrorView.zoom = Number.isFinite(v) ? Math.max(25, Math.min(100, Math.round(v))) : 100
      showZoom()
      try { localStorage.setItem('adbm.mirrorZoom', String(mirrorView.zoom)) } catch {}
      // 原生内核：只缩放窗口内部的画面，投屏区域/窗口尺寸保持不变
      if (scEmbed.pid && scEmbed.native) {
        api.scrcpy.setZoom(mirrorView.zoom)
      } else {
        // 外部 scrcpy.exe 兼容窗口无法内部缩放，只能沿用缩小外层窗口的方式
        scEmbedNudge()
      }
    })
  }

  $('#mvShot').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const btn = $('#mvShot')
    if (btn.disabled) return
    setBusy(btn, true, '截图中')
    const r = await api.screen.capture(d.serial)
    setBusy(btn, false, '截一帧')
    if (!r.ok) return toast('截图失败：' + r.error, 'error')
    toast('已保存：' + r.data.path)
    mirrorLog('截图保存 ' + r.data.path)
  })

  // 点击 / 拖动 / 滚轮 → 手机
  const stage = $('#mirrorStage')
  let downAt = null
  stage.addEventListener('mousedown', (e) => {
    if (!mirror.on || e.button !== 0) return
    const p = mirrorPoint(e)
    if (p) downAt = { ...p, t: Date.now(), moved: false }
  })
  stage.addEventListener('mousemove', (e) => {
    if (downAt && Math.hypot(e.movementX, e.movementY) > 0) downAt.moved = true
  })
  stage.addEventListener('mouseup', async (e) => {
    if (!mirror.on) return
    const start = downAt
    downAt = null
    if (!start) return
    const end = mirrorPoint(e)
    if (!end) return
    const dist = Math.hypot(end.x - start.x, end.y - start.y)
    const dur = Date.now() - start.t
    if (dist > 14 || dur > 600) {
      await api.mirror.swipe(mirror.serial, { x1: start.x, y1: start.y, x2: end.x, y2: end.y, ms: Math.max(120, Math.min(1200, dur)) })
    } else {
      await api.mirror.tap(mirror.serial, end.x, end.y)
    }
  })
  stage.addEventListener('wheel', async (e) => {
    if (!mirror.on) return
    e.preventDefault()
    const size = mirror.size || { w: 1080, h: 2400 }
    const cx = Math.round(size.w / 2)
    const half = Math.round(size.h * 0.22)
    const down = e.deltaY > 0
    await api.mirror.swipe(mirror.serial, {
      x1: cx,
      y1: down ? Math.round(size.h * 0.68) : Math.round(size.h * 0.32),
      x2: cx,
      y2: down ? Math.round(size.h * 0.32) : Math.round(size.h * 0.68),
      ms: 260
    })
  })

  // 把文件拖到画面上：APK 直接装，其它上传到这台设备的 Download
  stage.addEventListener('dragover', (e) => {
    if (!dropHasFiles(e)) return
    e.preventDefault()
    e.stopPropagation()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    stage.classList.add('drop-target')
    const target = deviceBySerial(mirror.serial) || deviceBySerial(state.current) || {}
    const [title, sub] = dropHintFor(dragApkVerdict(e), target.model || target.serial || '这台设备')
    $('#dropHintTitle').textContent = title
    $('#dropHintSub').textContent = sub
    $('#dropHint').classList.remove('hidden')
  })
  stage.addEventListener('dragleave', () => stage.classList.remove('drop-target'))
  stage.addEventListener('drop', async (e) => {
    if (!dropHasFiles(e)) return
    e.preventDefault()
    e.stopPropagation()
    stage.classList.remove('drop-target')
    document.body.classList.remove('file-drop-active')
    $('#dropHint').classList.add('hidden')
    if (!mirror.on) return toast('先开始投屏再拖文件', 'error')
    await dropFilesToDevice(mirror.serial, pathsFromFileList(e.dataTransfer.files))
  })

  // 虚拟按键
  $$('.ms-keys .btn[data-key]').forEach((b) =>
    b.addEventListener('click', async () => {
      const d = requireOnline()
      if (!d) return
      const r = await api.mirror.key(d.serial, b.dataset.key)
      if (!r.ok) toast('按键失败：' + r.error, 'error')
      else mirrorLog('按键 ' + b.textContent)
    })
  )

  // 文本输入
  const send = async () => {
    const d = requireOnline()
    if (!d) return
    const v = $('#mvText').value
    if (!v) return
    const r = await api.mirror.text(d.serial, v)
    if (!r.ok) return toast('发送失败：' + r.error, 'error')
    if (r.data.hadCjk) toast('中文没法用 shell input 打，已剔除非 ASCII 字符', 'error')
    $('#mvText').value = ''
    mirrorLog('输入 ' + v)
  }
  $('#mvSend').addEventListener('click', send)
  $('#mvText').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') send()
  })
  $('#mvCopyPath').addEventListener('click', () => $('#mvShot').click())

  // 电脑剪贴板 → 手机（只支持 ASCII，中文会被剔掉）
  $('#mvPaste').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    let text = ''
    try {
      text = await navigator.clipboard.readText()
    } catch {
      return toast('读不到剪贴板（先在窗口里点一下再试）', 'error')
    }
    if (!text) return toast('剪贴板是空的', 'error')
    const r = await api.mirror.text(d.serial, text)
    if (!r.ok) return toast('粘贴失败：' + r.error, 'error')
    if (r.data.hadCjk) toast('已发送 ASCII 部分（中文需要手机输入法）')
    else toast('已粘贴到手机')
    mirrorLog('粘贴 ' + text.slice(0, 40))
  })

  // scrcpy：一个图标按钮，点开右侧抽屉做全部设置（下载 / 指定 / 参数）
  $('#mvScrcpyBtn').addEventListener('click', openScrcpy)
  scrcpySync()
}

// ------------------------------------------------------------ scrcpy 抽屉
const scState = { info: null, busy: false }

const SC_SOURCE = {
  manual: '手动指定',
  downloaded: '已下载',
  bundled: '随包内置',
  path: '系统 PATH'
}

function scFmtBytes(n) {
  const v = Number(n) || 0
  if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB'
  if (v >= 1024) return Math.round(v / 1024) + ' KB'
  return v + ' B'
}

/** 刷新工具栏图标状态（三种安装状态 + 是否正在投屏，颜色由 scrcpyIcon 统一算） */
async function scrcpySync() {
  const r = await api.scrcpy.info()
  const b = $('#mvScrcpyBtn')
  if (!b) return
  if (!r.ok) {
    b.classList.remove('run', 'ready', 'warn', 'off')
    b.classList.add('off')
    b.title = 'scrcpy 设置（读取失败：' + r.error + '）'
    return
  }
  scState.info = r.data
  scrcpyIcon()
  return r.data
}

function scShowProgress(p) {
  const box = $('#scProgress')
  if (!box) return
  box.classList.remove('hidden')
  const bar = box.querySelector('.sc-bar > i')
  const txt = box.querySelector('.sc-ptext')
  const map = { meta: '读取版本信息…', download: '下载中', verify: '校验 SHA256…', extract: '解压中…', done: '完成', error: '失败', cancel: '已取消' }
  if (p.phase === 'download') {
    const pct = p.total ? Math.min(100, Math.round((p.got / p.total) * 100)) : 0
    if (bar) bar.style.width = pct + '%'
    if (txt) txt.textContent = `${p.version ? 'v' + p.version + ' · ' : ''}${scFmtBytes(p.got)} / ${scFmtBytes(p.total)} · ${pct}%`
  } else {
    if (bar) bar.style.width = p.phase === 'done' ? '100%' : p.phase === 'error' ? '100%' : '35%'
    if (txt) txt.textContent = (map[p.phase] || p.phase) + (p.error ? '：' + p.error : '')
    if (p.phase === 'done' || p.phase === 'error') {
      box.classList.toggle('err', p.phase === 'error')
      const btn = $('#scDownload')
      if (btn) btn.disabled = false
      scState.busy = false
    }
  }
}

function scRow(label, desc, control) {
  return `<label class="set-row"><div><div class="set-name">${label}</div>${
    desc ? `<div class="set-desc">${desc}</div>` : ''
  }</div>${control}</label>`
}

function scOptsHtml(o, info) {
  const sel = (id, opts, cur) =>
    `<select id="${id}" class="input select">${opts
      .map(([v, t]) => `<option value="${v}" ${String(cur) === String(v) ? 'selected' : ''}>${t}</option>`)
      .join('')}</select>`
  const rows = [
    scRow('投屏方式', '顶部「投屏」按钮按这里的默认选择执行：原生 Rust 内核；或 scrcpy.exe 兼容模式（录制/全屏/带音频仍自动走兼容）', sel('scClient', [['native', '原生（默认）'], ['legacy', 'scrcpy 兼容']], o.client || 'native')),
    scRow('分辨率上限', '越大越清晰，也越吃带宽', sel('scMaxSize', [[720, '720p'], [1024, '1024p'], [1440, '1440p'], [1920, '1080p'], [0, '原始']], o.maxSize)),
    scRow('帧率上限', '默认 60；USB 才跟得上', sel('scMaxFps', [[30, '30'], [60, '60'], [90, '90'], [120, '120'], [0, '不限']], o.maxFps)),
    scRow('码率', '无线投屏建议 4 Mbps 以下', sel('scBitRate', [[4000000, '4 Mbps'], [8000000, '8 Mbps'], [16000000, '16 Mbps'], [32000000, '32 Mbps']], o.bitRate)),
    scRow('不传声音', '音频转发需要 Android 11+', `<input type="checkbox" id="scNoAudio" ${o.noAudio ? 'checked' : ''} />`),
    scRow('全屏启动', '', `<input type="checkbox" id="scFullscreen" ${o.fullscreen ? 'checked' : ''} />`),
    scRow('窗口置顶', '', `<input type="checkbox" id="scAlwaysOnTop" ${o.alwaysOnTop ? 'checked' : ''} />`),
    scRow('投屏时关掉手机屏幕', '省电，画面仍在电脑上', `<input type="checkbox" id="scTurnOff" ${o.turnScreenOff ? 'checked' : ''} />`),
    scRow('同时录制成 mp4', '存到「视频 / ADB手机管家-scrcpy」', `<input type="checkbox" id="scRecord" ${o.record ? 'checked' : ''} />`)
  ]
  // 只有 scrcpy 目录里真的躺着一个 adb.exe 时，这个开关才有意义；否则一律用本工具的 adb，不显示
  if (info && info.dirAdb) {
    rows.push(
      scRow(
        '用本工具的 adb 连接',
        '取消勾选则用 scrcpy 自带的 adb（两个 adb 版本不同时容易抢 5037）',
        `<input type="checkbox" id="scOwnAdb" ${o.useOwnAdb !== false ? 'checked' : ''} />`
      )
    )
  }
  return rows.join('')
}

async function openScrcpy() {
  openUtil('scrcpy', '下载、指定路径与投屏参数', '<div class="dim">读取中…</div>', '')
  const info = (await scrcpySync()) || { exists: false }
  const o = info.opts || {}
  const state = !info.exists ? 'off' : info.serverOk ? 'ok' : 'warn'
  const badge = { off: '未安装', ok: '可用', warn: '不完整' }[state]
  const bundledActive = info.source === 'bundled'
  const body = `
    <div class="drawer-sec">
      <div class="drawer-sec-title">当前使用</div>
      <div class="sc-state">
        <span class="sc-badge ${state}">${badge}</span>
        <span class="sc-meta">${info.version ? 'v' + info.version : '版本未知'}${
    info.source ? ' · ' + (SC_SOURCE[info.source] || info.source) : ''
  }</span>
      </div>
      <div class="sc-path" title="${esc(info.path || '')}">${info.path ? esc(info.path) : '没有找到 scrcpy.exe'}</div>
      ${
        info.exists && !info.serverOk
          ? '<div class="sc-warn">只找到 scrcpy.exe，同目录缺 <b>scrcpy-server</b>，这样启动会失败。重新下载一份即可。</div>'
          : ''
      }
      ${
        bundledActive
          ? '<div class="set-desc">随包版本优先：下载的版本只在随包缺失时兜底，不会顶掉它。要换版本就手动「浏览指定」，或更新打包内的 scrcpy。</div>'
          : ''
      }
      <div class="set-acts sc-acts">
        <button class="btn primary sm" id="scDownload">${info.exists ? '下载最新版' : '下载并安装'}</button>
        <button class="btn ghost sm" id="scPick">浏览指定…</button>
        <button class="btn ghost sm" id="scOpenDir">打开目录</button>
        <button class="btn ghost sm" id="scReset" ${info.source === 'manual' ? '' : 'disabled'}>恢复自动</button>
        <button class="btn ghost sm" id="scRemove" ${
          info.installed && info.installed.length ? '' : 'disabled'
        }>删除已下载</button>
        <button class="btn ghost sm hidden" id="scCancel">取消下载</button>
      </div>
      <div id="scProgress" class="sc-progress hidden"><div class="sc-bar"><i></i></div><div class="sc-ptext"></div></div>
      <div class="set-desc">${
        info.installed && info.installed.length ? '已下载版本：v' + info.installed.join(' / v') + '（只保留最新）' : '未下载过'
      }</div>
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">投屏参数</div>
      ${scOptsHtml(o, info)}
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">下载源</div>
      <input id="scMirror" class="input" spellcheck="false" placeholder="留空 = 直连 GitHub，失败自动走内置加速" value="${esc(o.mirror || '')}" />
      <div class="set-desc">可以填前缀式加速地址，例如 https://ghfast.top/ ，下载时会拼在官方地址前面。</div>
    </div>`
  const live = !!(info.running && info.running.pid)
  const foot = live
    ? `<button class="btn ghost" id="scStop">结束 scrcpy 投屏</button>
    <span class="dim flex1"></span><span class="dim">画面已经嵌在「投屏」页里</span>`
    : `<button class="btn primary" id="scStart" ${state === 'ok' ? '' : 'disabled'}>用 scrcpy 投屏</button>
    <span class="dim flex1"></span><span class="dim">参数改完即时保存</span>`
  openUtil('scrcpy', info.exists ? `v${info.version || '?'} · ${SC_SOURCE[info.source] || ''}` : '未安装', body, foot)
  scBind()
}

function scBind() {
  const save = async (patch) => {
    const r = await api.scrcpy.saveOpts(patch)
    if (!r.ok) return toast('保存失败：' + r.error, 'error')
    if (scState.info) scState.info.opts = r.data
  }
  const bind = (sel, key, kind) => {
    const el = $(sel)
    if (!el) return
    el.addEventListener('change', () => {
      const v = kind === 'bool' ? el.checked : kind === 'num' ? Number(el.value) || 0 : el.value
      save({ [key]: v })
    })
  }
  bind('#scMaxSize', 'maxSize', 'num')
  bind('#scClient', 'client', 'str')
  bind('#scMaxFps', 'maxFps', 'num')
  bind('#scBitRate', 'bitRate', 'num')
  bind('#scNoAudio', 'noAudio', 'bool')
  bind('#scFullscreen', 'fullscreen', 'bool')
  bind('#scAlwaysOnTop', 'alwaysOnTop', 'bool')
  bind('#scTurnOff', 'turnScreenOff', 'bool')
  bind('#scRecord', 'record', 'bool')
  bind('#scOwnAdb', 'useOwnAdb', 'bool')
  const mir = $('#scMirror')
  if (mir) {
    mir.addEventListener('change', () => save({ mirror: mir.value.trim() }))
  }

  const dl = $('#scDownload')
  if (dl) {
    dl.addEventListener('click', async () => {
      if (scState.busy) return
      scState.busy = true
      dl.disabled = true
      const cancel = $('#scCancel')
      if (cancel) cancel.classList.remove('hidden')
      scShowProgress({ phase: 'meta' })
      const r = await api.scrcpy.download()
      scState.busy = false
      if (cancel) cancel.classList.add('hidden')
      if (!r.ok) {
        scShowProgress({ phase: 'error', error: r.error })
        return toast('下载失败：' + r.error, 'error')
      }
      toast(`scrcpy v${r.data.version} 已就绪（${scFmtBytes(r.data.size)}）`)
      await openScrcpy()
      scrcpySync()
    })
  }
  const cancelBtn = $('#scCancel')
  if (cancelBtn) cancelBtn.addEventListener('click', () => api.scrcpy.cancel())

  const pick = $('#scPick')
  if (pick) {
    pick.addEventListener('click', async () => {
      const r = await api.scrcpy.pick()
      if (!r.ok) return toast('选择失败：' + r.error, 'error')
      if (r.data.canceled) return
      toast('已指定：' + r.data.info.path)
      await openScrcpy()
      scrcpySync()
    })
  }
  const openDir = $('#scOpenDir')
  if (openDir) {
    openDir.addEventListener('click', async () => {
      const r = await api.scrcpy.openDir()
      if (!r.ok) toast('打不开目录：' + r.error, 'error')
    })
  }
  const reset = $('#scReset')
  if (reset) {
    reset.addEventListener('click', async () => {
      const r = await api.scrcpy.resetPath()
      if (!r.ok) return toast('恢复失败：' + r.error, 'error')
      toast('已改回自动查找')
      await openScrcpy()
      scrcpySync()
    })
  }
  const rm = $('#scRemove')
  if (rm) {
    rm.addEventListener('click', async () => {
      const r = await api.scrcpy.remove()
      if (!r.ok) return toast('删除失败：' + r.error, 'error')
      toast('已删除下载的 scrcpy')
      await openScrcpy()
      scrcpySync()
    })
  }
  const start = $('#scStart')
  if (start) start.addEventListener('click', () => mirrorStartDirect())
  const stop = $('#scStop')
  if (stop) {
    stop.addEventListener('click', async () => {
      await api.scrcpy.stop()
      scEmbedStop()
      toast('已结束 scrcpy')
      openScrcpy()
    })
  }
}

function mirrorOnShow() {
  applyMirrorScale()
  mirrorUiSync()
  refreshMirrorStat()
  // 切回来时刷新一下图标状态（可能在抽屉里刚下载/指定过）
  scrcpySync()
  scEmbedNudge()
}

// ------------------------------------------------ scrcpy 画面嵌进「投屏」页
// scrcpy 只能用自绘窗口，这里让主进程把它的 HWND 变成主窗口的子窗口，再贴到 #mirrorStage 上。
// 嵌入态下如果切页/开抽屉，就先把子窗口藏起来（子窗口永远盖在网页内容之上）。
const scEmbed = { pid: 0, timer: null, shown: false, ticks: 0, native: false }

function mirrorStageRect() {
  const stage = $('#mirrorStage')
  if (!stage) return null
  const r = stage.getBoundingClientRect()
  if (r.width < 60 || r.height < 60) return null
  return { x: r.left, y: r.top, w: r.width, h: r.height }
}

function scEmbedStage() {
  const rect = mirrorStageRect()
  if (!rect) return null
  // 原生 Rust 内核：窗口/区域始终铺满整个舞台，画面大小缩放由内核在窗口内部完成。
  if (scEmbed.native) return rect
  // 兼容外部 scrcpy.exe：SDLRenderer 自绘无法内部缩放，只能沿用缩小外层窗口的旧方式。
  const z = Math.max(25, Math.min(100, mirrorView.zoom || 100)) / 100
  const w = Math.max(60, rect.w * z)
  const h = Math.max(60, rect.h * z)
  return {
    x: rect.x + (rect.w - w) / 2,
    y: rect.y + (rect.h - h) / 2,
    w,
    h
  }
}

function scEmbedVisible() {
  return state.tab === 'mirror' && !utilOpen() && !document.hidden
}

function scEmbedNudge() {
  if (!scEmbed.pid) return
  setTimeout(() => scEmbedSync(), 30)
}

async function scEmbedSync() {
  if (!scEmbed.pid) return
  const rect = scEmbedStage()
  if (!scEmbedVisible() || !rect) {
    if (scEmbed.shown) {
      scEmbed.shown = false
      api.scrcpy.embedHide()
    }
    return
  }
  await api.scrcpy.embedRect(rect)
  if (!scEmbed.shown) {
    scEmbed.shown = true
    api.scrcpy.embedShow()
  }
}

async function scEmbedStart(pid) {
  scEmbed.pid = pid || 0
  scEmbed.shown = false
  scEmbed.native = false
  scEmbed.ticks = 0
  if (scEmbed.timer) clearInterval(scEmbed.timer)
  mirrorUiSync()
  refreshMirrorStat()
  const rect = mirrorStageRect()
  if (!rect) return false
  const r = await api.scrcpy.embed({ rect })
  const ok = !!(r.ok && r.data && r.data.embedded)
  if (!ok) {
    // 没能嵌进来就别切 scrcpy 模式，否则界面里啥也看不到
    scEmbed.pid = 0
    mirrorUiSync()
    refreshMirrorStat()
    return false
  }
  scEmbed.native = !!r.data.native
  if (scEmbed.native) {
    // 原生内核：窗口铺满整个舞台，画面缩放由内核在窗口内部完成
    await api.scrcpy.setZoom(mirrorView.zoom)
  } else if (mirrorView.zoom !== 100) {
    // 兼容模式沿用缩小外层窗口的方式，首次嵌入后按当前缩放同步一次位置
    await api.scrcpy.embedRect(scEmbedStage())
  }
  scEmbed.shown = true
  // 布局会动（拖窗口、抽屉），800ms 跟一次位置；顺便看进程还在不在
  scEmbed.timer = setInterval(async () => {
    scEmbed.ticks++
    if (scEmbed.ticks % 4 === 0) {
      const run = await api.scrcpy.running()
      if (!run.ok || !run.data) {
        scEmbedStop()
        return
      }
    }
    scEmbedSync()
  }, 800)
  return ok
}

function scEmbedStop() {
  if (scEmbed.timer) clearInterval(scEmbed.timer)
  scEmbed.timer = null
  scEmbed.pid = 0
  scEmbed.shown = false
  scEmbed.native = false
  scStats.pid = 0
  scStats.fps = 0
  scStats.w = 0
  scStats.h = 0
  api.scrcpy.embedHide()
  hideMirrorWarn()
  mirrorUiSync()
  if (!mirror.on) setMirrorStat('未开始')
}

// ============================================================ P2 工具（录屏 / 压测 / UI / 存储 / 电池 / 开关 / 报告）
const tools = {
  recTimer: null,
  monkeyBusy: false,
  uiXml: '',
  uiNodes: []
}

function tt(id, text, cls) {
  const el = $(id)
  if (!el) return
  el.className = 'dim' + (cls ? ' ' + cls : '')
  el.textContent = text
}

function bindTools() {
  // ---------------- 录屏
  $('#recStart').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const starter = $('#recStart')
    if (starter.disabled) return
    setBusy(starter, true, '启动中')
    const opts = {
      timeLimit: Number($('#recTime').value),
      bitrate: Number($('#recBitrate').value),
      size: $('#recSize').value || ''
    }
    const r = await api.rec.start(d.serial, opts)
    setBusy(starter, false, '开始录屏')
    if (!r.ok) return toast('开始录屏失败：' + r.error, 'error')
    $('#recStart').disabled = true
    $('#recStop').disabled = false
    $('#recOut').innerHTML = `<div class="dim">录制中：${esc(r.data.remote)} · 上限 ${r.data.timeLimit}s</div>`
    tt('#recStat', '录制中 0s')
    if (tools.recTimer) clearInterval(tools.recTimer)
    tools.recTimer = setInterval(async () => {
      const s = await api.rec.status(d.serial)
      if (s.ok && s.data.running) tt('#recStat', `录制中 ${s.data.secs}s / ${s.data.timeLimit}s`)
    }, 1000)
  })

  $('#recStop').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    $('#recStop').disabled = true
    tt('#recStat', '收尾中…')
    if (tools.recTimer) clearInterval(tools.recTimer)
    const btn = $('#recStop')
    setBusy(btn, true, '保存中')
    const r = await api.rec.stop(d.serial)
    setBusy(btn, false, '停止并保存')
    $('#recStart').disabled = false
    if (!r.ok) {
      tt('#recStat', '失败')
      return toast('保存录屏失败：' + r.error, 'error')
    }
    tt('#recStat', '已保存')
    $('#recOut').innerHTML = `<div class="perf-out-box"><div class="perf-out-title">录屏完成 · ${r.data.secs}s · ${fmtSize(
      r.data.size
    )}</div><div class="mono dim" style="font-size:11px;word-break:break-all">${esc(r.data.local)}</div>
      <div class="tool-row" style="margin-top:8px"><button class="btn ghost sm" id="recOpen">打开目录</button>
      <button class="btn ghost sm" id="recPlay">播放</button></div></div>`
    $('#recOpen').addEventListener('click', () => api.misc.openPath(r.data.dir))
    $('#recPlay').addEventListener('click', () => api.misc.openPath(r.data.local))
  })

  // ---------------- Monkey
  $('#mkRun').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    if (tools.monkeyBusy) return toast('已经在压测了', 'error')
    tools.monkeyBusy = true
    $('#mkRun').disabled = true
    tt('#mkStat', '压测中…')
    $('#mkOut').innerHTML = '<div class="dim">事件在跑，等它结束（或点停止）…</div>'
    const opts = {
      pkg: $('#mkPkg').value.trim(),
      events: Number($('#mkEvents').value) || 500,
      throttle: Number($('#mkThrottle').value) || 200,
      seed: Number($('#mkSeed').value) || 0
    }
    const r = await api.monkey.run(d.serial, opts)
    tools.monkeyBusy = false
    $('#mkRun').disabled = false
    if (!r.ok) {
      tt('#mkStat', '失败')
      return toast('压测失败：' + r.error, 'error')
    }
    const m = r.data
    tt('#mkStat', m.finished ? '正常结束' : '异常结束')
    const crashHtml = m.crashes.length
      ? m.crashes
          .map((c) => `<div class="mono" style="font-size:11px;color:#ff9a9a">${esc(c.type)} · ${esc(c.target)}</div>`)
          .join('')
      : '<div class="dim" style="font-size:11px">无崩溃 / ANR 记录</div>'
    $('#mkOut').innerHTML = `<div class="perf-out-box">
      <div class="perf-out-grid">
        <div><b>${esc(m.injected || '—')}</b><span>注入事件</span></div>
        <div><b class="${m.crashes.length ? 'red' : 'green'}">${m.crashes.length}</b><span>崩溃 / ANR</span></div>
        <div><b>${esc(m.dropped || '0')}</b><span>丢弃事件</span></div>
      </div>
      <div class="dim" style="font-size:11px;margin:6px 0">seed ${m.seed} · ${m.events} 事件 · 间隔 ${m.throttle}ms${
        m.anr ? ' · 出现 ANR' : ''
      }</div>
      ${crashHtml}
      <div class="mono dim" style="font-size:11px;margin-top:6px;word-break:break-all">日志：${esc(m.logPath || '')}</div>
      <div class="tool-row" style="margin-top:8px"><button class="btn ghost sm" id="mkOpen">打开日志目录</button>
      <button class="btn ghost sm" id="mkReuseSeed">用这个 seed 再跑</button></div></div>`
    $('#mkOpen').addEventListener('click', () => api.misc.openPath(m.dir))
    $('#mkReuseSeed').addEventListener('click', () => {
      $('#mkSeed').value = String(m.seed)
      toast('已填入 seed ' + m.seed)
    })
  })

  $('#mkStop').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const r = await api.monkey.stop(d.serial)
    if (!r.ok) return toast('停止失败：' + r.error, 'error')
    toast('已向设备发停止信号')
  })

  // ---------------- UI 层级
  $('#uiDump').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const btn = $('#uiDump')
    setBusy(btn, true, '抓取中')
    const r = await api.ui.dump(d.serial)
    setBusy(btn, false, '抓取当前界面')
    if (!r.ok) {
      tt('#uiStat', '失败')
      return toast('抓取失败：' + r.error, 'error')
    }
    tools.uiXml = r.data.xml
    tools.uiNodes = r.data.nodes
    tt('#uiStat', `${r.data.total} 个节点`)
    renderUiList()
  })

  $('#uiCopy').addEventListener('click', () => {
    if (!tools.uiXml) return toast('先抓一次', 'error')
    copyText(tools.uiXml)
  })

  // ---------------- 存储 Top
  $('#stScan').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const btn = $('#stScan')
    setBusy(btn, true, '扫描中')
    const r = await api.store.top(d.serial, $('#stDir').value.trim() || '/sdcard', 15)
    setBusy(btn, false, '扫描')
    if (!r.ok) return toast('扫描失败：' + r.error, 'error')
    const rows = r.data.rows || []
    const max = Math.max(1, ...rows.map((x) => x.mb))
    const t = r.data.total
    $('#stOut').innerHTML = `${
      t
        ? `<div class="dim" style="font-size:11px;margin-bottom:6px">${esc(r.data.dir)} · 已用 ${t.usedMb} MB / ${t.sizeMb} MB（${t.pct}%），剩余 ${t.freeMb} MB</div>`
        : ''
    }${rows
      .map(
        (x) => `<div class="bar-row"><span class="bar-name" title="${esc(x.path)}">${esc(x.name)}</span>
        <span class="bar-track"><i style="width:${Math.max(2, Math.round((x.mb / max) * 100))}%"></i></span>
        <span class="bar-val">${x.mb >= 1024 ? (x.mb / 1024).toFixed(1) + ' GB' : x.mb + ' MB'}</span></div>`
      )
      .join('') || '<div class="dim">这个目录下没有可统计的子项</div>'}`
  })

  // ---------------- 电池
  const loadBatt = async () => {
    const d = requireOnline()
    if (!d) return
    const r = await api.batt.detail(d.serial)
    if (!r.ok) return toast('读取电池失败：' + r.error, 'error')
    const b = r.data
    const chargeMa = b.currentNowMa
    $('#btOut').innerHTML = [
      ['电量', b.level + '%'],
      ['状态', { 2: '充电中', 3: '放电中', 4: '未充电', 5: '已充满' }[b.status] || b.status],
      ['健康度', b.health || '—'],
      ['温度', b.temperatureC ? b.temperatureC.toFixed(1) + ' °C' : '—'],
      ['电压', b.voltageMv ? (b.voltageMv / 1000).toFixed(2) + ' V' : '—'],
      ['电流', chargeMa ? chargeMa + ' mA（' + (chargeMa < 0 ? '放电' : '充电') + '）' : '—'],
      ['电量计', b.chargeCounterUah ? Math.round(b.chargeCounterUah / 1000) + ' mAh' : '—'],
      ['循环次数', b.cycleCount || '未上报'],
      ['电池技术', b.technology || '—']
    ]
      .map(([k, v]) => `<b>${k}</b><span>${esc(v)}</span>`)
      .join('')
    tt('#btStat', new Date().toLocaleTimeString('zh-CN', { hour12: false }))
  }
  $('#btReload').addEventListener('click', loadBatt)
  tools.loadBatt = loadBatt

  // ---------------- 快捷开关
  const loadToggles = async () => {
    const d = requireOnline()
    if (!d) return
    const r = await api.toggles.get(d.serial)
    if (!r.ok) return toast('读取开关失败：' + r.error, 'error')
    const grid = $('#tgGrid')
    grid.innerHTML = Object.keys(r.data)
      .map((k) => {
        const it = r.data[k]
        return `<button class="tg ${it.on ? 'on' : ''}" data-k="${esc(k)}"><i></i>${esc(it.label)}</button>`
      })
      .join('')
    $$('#tgGrid .tg').forEach((b) =>
      b.addEventListener('click', async () => {
        const on = !b.classList.contains('on')
        const rr = await api.toggles.set(d.serial, b.dataset.k, on)
        if (!rr.ok) return toast('切换失败：' + rr.error, 'error')
        b.classList.toggle('on', on)
        toast((on ? '已打开 ' : '已关闭 ') + b.textContent.trim())
      })
    )
  }
  tools.loadToggles = loadToggles
  $('#tgTimeoutSet').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const r = await api.screen.offTimeout(d.serial, Number($('#tgTimeout').value))
    if (!r.ok) return toast('设置失败：' + r.error, 'error')
    toast('屏幕超时改为 ' + Math.round(r.data.ms / 1000) + ' 秒')
  })

  // ---------------- 报告导出
  $('#rpHtml').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const btn = $('#rpHtml')
    setBusy(btn, true, '生成中')
    const r = await api.report.html(d.serial)
    setBusy(btn, false, '生成 HTML 报告')
    if (!r.ok) return toast('生成失败：' + r.error, 'error')
    $('#rpOut').innerHTML = `<div class="dim" style="font-size:11px;word-break:break-all">${esc(
      r.data.path
    )}</div><div class="tool-row" style="margin-top:8px"><button class="btn ghost sm" id="rpOpen">打开报告</button>
      <button class="btn ghost sm" id="rpDir">打开目录</button></div>`
    $('#rpOpen').addEventListener('click', () => api.misc.openPath(r.data.path))
    $('#rpDir').addEventListener('click', () => api.misc.openPath(r.data.dir))
    toast('报告已生成')
  })

  $('#rpCsv').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const btn = $('#rpCsv')
    setBusy(btn, true, '导出中')
    const r = await api.report.csv(d.serial)
    setBusy(btn, false, '导出应用清单 CSV')
    if (!r.ok) return toast('导出失败：' + r.error, 'error')
    $('#rpOut').innerHTML = `<div class="dim" style="font-size:11px;word-break:break-all">${esc(
      r.data.path
    )}（${r.data.count} 行）</div><div class="tool-row" style="margin-top:8px"><button class="btn ghost sm" id="rpCsvOpen">打开 CSV</button></div>`
    $('#rpCsvOpen').addEventListener('click', () => api.misc.openPath(r.data.path))
  })

  // ---------------- 端口转发
  $('#pfReload').addEventListener('click', loadPortRules)
  $('#pfKind').addEventListener('change', loadPortRules)
  $('#pfAdd').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const kind = $('#pfKind').value
    const local = $('#pfLocal').value.trim()
    const remote = $('#pfRemote').value.trim()
    if (!local || !remote) return toast('本地地址与远端地址都要填，例如 tcp:8080', 'error')
    const btn = $('#pfAdd')
    setBusy(btn, true, '添加中')
    const r = await api.port.change(d.serial, kind, 'add', local, remote)
    setBusy(btn, false, '添加')
    if (!r.ok) return toast('添加失败：' + (r.error || r.out), 'error')
    if (r.code !== 0) return toast('添加失败：' + (r.out || '命令未成功'), 'error')
    $('#pfLocal').value = ''
    $('#pfRemote').value = ''
    toast('转发已添加', 'success')
    loadPortRules()
  })
  $('#pfRemoveAll').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const kind = $('#pfKind').value
    if (!confirm('确定清空当前设备所有 ' + (kind === 'reverse' ? 'reverse' : 'forward') + ' 转发规则？')) return
    const r = await api.port.change(d.serial, kind, 'removeAll')
    if (!r.ok) return toast('清空失败：' + (r.error || r.out), 'error')
    toast('已清空该方向的转发规则', 'success')
    loadPortRules()
  })
}

// 端口转发：列出当前设备规则，每条带删除（二次确认）
async function loadPortRules() {
  const box = $('#pfList')
  if (!box) return
  const d = requireOnline()
  if (!d) {
    box.innerHTML = '<div class="empty-mini">请先选择在线设备</div>'
    return
  }
  box.innerHTML = '<div class="empty-mini">读取中…</div>'
  const kind = $('#pfKind').value
  const r = await api.port.list(d.serial, kind)
  if (!r.ok) {
    box.innerHTML = `<div class="fs-err">${esc(r.error || '读取失败')}</div>`
    return
  }
  const rules = r.data && r.data.rules ? r.data.rules : []
  if (!rules.length) {
    box.innerHTML = '<div class="empty-mini">当前没有转发规则</div>'
    return
  }
  box.innerHTML = rules
    .map(
      (x, i) => `<div class="pf-row" data-i="${i}">
        <span class="mono pf-lr" title="${esc(x.local)} → ${esc(x.remote)}">${esc(x.local)} <span class="dim">→</span> ${esc(x.remote)}</span>
        <button class="btn ghost sm pf-del" title="删除这条转发">✕</button>
      </div>`
    )
    .join('')
  Array.from(box.querySelectorAll('.pf-del')).forEach((btn) =>
    btn.addEventListener('click', async () => {
      const rule = rules[Number(btn.closest('.pf-row').dataset.i)]
      if (!rule) return
      if (!confirm(`删除转发规则？\n${rule.local} → ${rule.remote}`)) return
      setBusy(btn, true, '删除中')
      const rr = await api.port.change(d.serial, kind, 'remove', rule.local)
      if (!rr.ok) {
        setBusy(btn, false, '✕')
        return toast('删除失败：' + (rr.error || rr.out), 'error')
      }
      toast('转发规则已删除', 'success')
      loadPortRules()
    })
  )
}

function renderUiList() {
  const box = $('#uiList')
  const nodes = tools.uiNodes || []
  if (!nodes.length) {
    box.innerHTML = '<div class="empty-mini">没有节点</div>'
    return
  }
  box.innerHTML = nodes
    .map((n, i) => {
      const label = n.text || n.desc || n.id || n.cls || '(无文本)'
      const tag = n.class === '' ? '' : n.cls
      return `<div class="ui-node${n.clickable ? ' clickable' : ''}" data-i="${i}" style="padding-left:${
        6 + n.depth * 12
      }px" title="${esc(n.bounds + ' · ' + n.pkg)}">
        <span class="ui-cls">${esc(tag)}</span>
        <span class="ui-text">${esc(label)}</span>
        <span class="ui-xy">${n.x},${n.y}</span></div>`
    })
    .join('')
  $$('#uiList .ui-node').forEach((el) =>
    el.addEventListener('click', () => {
      const n = nodes[Number(el.dataset.i)]
      if (!n || !n.x) return
      $('#uiCmd').textContent = `input tap ${n.x} ${n.y}`
      $$('#uiList .ui-node').forEach((x) => x.classList.remove('active'))
      el.classList.add('active')
      api.mirror.tap(state.current, n.x, n.y).then((r) => {
        if (!r.ok) toast('点击失败：' + r.error, 'error')
        else toast(`已点击 ${n.x},${n.y}`)
      })
    })
  )
}

function toolsOnShow() {
  if (state.current) {
    const d = currentDevice()
    if (d && d.state === 'device') {
      tools.loadBatt()
      tools.loadToggles()
      loadPortRules()
    }
  }
}

/** 文件预览：图片 / 文本 / APK 元信息 */
async function previewRemote(ent) {
  const d = requireOnline()
  if (!d) return
  if (!ent) return
  // 注意：openUtil(标题, 副标题, 正文)；副标题是 textContent，正文才是 innerHTML。
  // 之前把正文塞在第二位，结果整段 HTML 被当成文字显示在副标题里。
  openUtil('预览', ent.name, '<div class="dim">读取中…</div>')
  const r = await api.preview.file(d.serial, ent.path)
  if (!r.ok) {
    return openUtil('预览', ent.name, `<div class="fs-err">${esc(r.error)}</div>`)
  }
  const p = r.data
  if (p.kind === 'image') {
    openUtil(
      '预览',
      `${p.name} · ${fmtSize(p.size)} · ${p.mime}`,
      `<div class="pv-imgwrap"><img class="pv-img" src="${p.dataUrl}" alt="" /></div>`
    )
  } else if (p.kind === 'text') {
    openUtil(
      '预览',
      `${p.name} · ${fmtSize(p.size)}${p.truncated ? ' · 只显示前 60KB' : ''}`,
      `<pre class="pv-text">${esc(p.text)}</pre>`
    )
  } else if (p.kind === 'apk') {
    openUtil(
      '预览',
      `${p.name} · ${fmtSize(p.size)}`,
      `<pre class="pv-text">${esc(p.badging || '没有可显示的元信息')}</pre>`
    )
  } else if (p.kind === 'toolarge') {
    openUtil('预览', p.name, `<div class="dim">图片太大（${fmtSize(p.size)}），先下载再看</div>`)
  } else {
    openUtil(
      '预览',
      p.name,
      `<div class="dim">二进制文件（${fmtSize(p.size)}），不支持预览，下载后用本机程序打开</div>`
    )
  }
}

// ------------------------------------------------------------ 模拟器（AVD）
// 选一个 SDK 根目录 → 自动读 %USERPROFILE%\.android\avd 下的 AVD → 双击/右键启动、停止、删掉。

function emuById(name) {
  return state.emu.avds.find((a) => a.name === name) || null
}

function emuRes(v, unit) {
  if (!v) return ''
  return `${v.width || '?'}×${v.height || '?'}${v.density ? ' @' + v.density + 'dpi' : ''}${unit || ''}`
}

async function emuLoad(opts = {}) {
  const silent = !!opts.silent
  if (state.emu.loading) return
  state.emu.loading = true
  if (!silent && !state.emu.avds.length) $('#emuCount').textContent = '读取中…'
  const r = await api.emu.list()
  state.emu.loading = false
  if (!r.ok) {
    state.emu.error = r.error || '读取失败'
    state.emu.avds = []
    renderEmus()
    if (!silent) toast('读取模拟器列表失败：' + state.emu.error, 'error')
    return
  }
  const d = r.data || {}
  state.emu.avds = d.avds || []
  state.emu.sdk = d.sdkPath || ''
  state.emu.sdkOk = !!d.sdkOk
  state.emu.emulatorPath = d.emulatorPath || ''
  state.emu.avdHome = d.avdHome || ''
  state.emu.error = ''
  emuSettlePending(state.emu.avds)
  renderEmus()
  // 后台启动的那台一旦被 adb 认出，就直接切到投屏页看画面
  if (state.emu.autoMirror) {
    const hit = state.emu.avds.find((a) => a.name === state.emu.autoMirror && a.running)
    if (hit && hit.serial) {
      state.emu.autoMirror = ''
      await selectDevice(hit.serial)
      switchTab('mirror')
      toast(`${hit.display || hit.name} 已就绪，画面在投屏页`, 'success')
      autoStartMirror(5)
    }
  }
  if (!silent) {
    const ok = state.emu.avds.length
    toast(ok ? `已发现 ${ok} 个模拟器` : '没找到 AVD：先在上面选择 Android SDK 根目录', ok ? 'success' : 'error')
  }
}

// 模拟器刚起来时系统还在开机，screencap 可能连续失败；失败就隔一会儿再自动开一次
async function autoStartMirror(tries) {
  if (!tries) return
  setTimeout(async () => {
    if (mirror.on || scEmbed.pid || mirrorLaunching) return // 已经在投屏
    if (state.tab !== 'mirror' || !state.current) return
    const ok = await mirrorStartDirect()
    if (!ok) setTimeout(() => autoStartMirror(tries - 1), 4000)
  }, 1200)
}

// 启动/停止之后模拟器要几十秒才起来，短时间内多刷几次
// 注意：等待「后台启动 → 切投屏」时列表轮询不能因为已经跳走标签页就停掉
function emuKickPoll(rounds = 12) {
  for (let i = 1; i <= rounds; i++) {
    setTimeout(() => {
      if (state.emu.loading) return
      if (state.tab === 'emus' || state.emu.autoMirror) emuLoad({ silent: true })
    }, i * 3000)
  }
}

// 启动/停止是慢操作：点了先挂 pending，等列表状态真的变了再解除，避免连点
const EMU_PENDING_TTL = { start: 180000, stop: 30000 }

function emuPending(name) {
  return state.emu.pending[name]
}

function emuSetPending(name, act) {
  state.emu.pending[name] = { act, at: Date.now() }
  renderEmus()
  setTimeout(() => {
    const p = state.emu.pending[name]
    if (p && p.act === act) {
      delete state.emu.pending[name]
      renderEmus()
    }
  }, EMU_PENDING_TTL[act] || 60000)
}

function emuDropPending(name) {
  if (!state.emu.pending[name]) return
  delete state.emu.pending[name]
  renderEmus()
}

/** 列表里读到新状态后解除 pending：启动要看到 running，停止要看到 !running */
function emuSettlePending(list) {
  const left = {}
  for (const [name, p] of Object.entries(state.emu.pending)) {
    const a = list.find((x) => x.name === name)
    if (!a) continue
    const done = p.act === 'start' ? a.running : !a.running
    if (!done) left[name] = p
  }
  state.emu.pending = left
}

/** 上次启动时间：今天 / 昨天 / M月D日 / 跨年带年份 */
function emuLastBootText(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const hm = pad(d.getHours()) + ':' + pad(d.getMinutes())
  if (now - d < 60 * 1000) return '刚刚'
  if (now - d < 60 * 60 * 1000) return Math.max(1, Math.round((now - d) / 60000)) + ' 分钟前'
  if (d.toDateString() === now.toDateString()) return '今天 ' + hm
  const y = new Date(now)
  y.setDate(now.getDate() - 1)
  if (d.toDateString() === y.toDateString()) return '昨天 ' + hm
  if (d.getFullYear() === now.getFullYear()) return d.getMonth() + 1 + '月' + d.getDate() + '日 ' + hm
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日'
}

function renderEmus() {
  const box = $('#emuList')
  if (!box) return
  const list = state.emu.avds
  const running = list.filter((a) => a.running).length
  $('#emuCount').textContent = state.emu.error ? '读取失败：' + state.emu.error : `${list.length} 个模拟器 · ${running} 个运行中`
  $('#emuWhere').textContent = state.emu.avdHome || ''
  $('#emuWhere').title = state.emu.avdHome || ''
  const sdkInput = $('#emuSdk')
  if (sdkInput) {
    sdkInput.value = state.emu.sdk || ''
    sdkInput.title = state.emu.sdk || ''
  }
  const stopAll = $('#emuStopAll')
  if (stopAll) stopAll.disabled = !running
  // SDK 路径右侧的三个图标：没路径时没法打开、复制，也没法管理组件
  const sdkOpen = $('#emuSdkOpen')
  if (sdkOpen) sdkOpen.disabled = !state.emu.sdk
  const sdkCopy = $('#emuSdkCopy')
  if (sdkCopy) sdkCopy.disabled = !state.emu.sdk
  const sdkMgr = $('#emuSdkManager')
  if (sdkMgr) sdkMgr.disabled = !state.emu.sdk

  if (!list.length) {
    box.innerHTML = state.emu.error
      ? `<div class="empty-mini">${esc(state.emu.error)}</div>`
      : `<div class="empty-mini">还没有 AVD<br>先在上方选择 Android SDK 根目录；AVD 本身可用 Android Studio 或 sdkmanager 建</div>`
    return
  }

  box.innerHTML = list
    .map((a) => {
      const meta = [a.abi, a.width && a.height ? `${a.width}×${a.height}` : '', a.ram ? a.ram + ' MB' : '']
        .filter(Boolean)
        .join(' · ')
      const api = a.api ? `API ${esc(a.api)}` : esc(a.target || '')
      const tagLine = [api, a.variant ? esc(a.variant) : '', a.playStore ? 'Play 商店' : ''].filter(Boolean).join(' · ')
      const pend = emuPending(a.name)
      const pendAct = pend ? pend.act : ''
      const lastTxt = emuLastBootText(a.lastBoot)
      const lastLine = lastTxt
        ? `<div class="emu-last" title="${esc(a.lastBoot ? new Date(a.lastBoot).toLocaleString() : '')}">上次启动 ${esc(lastTxt)}</div>`
        : ''
      const stateText = pendAct === 'start' ? '启动中' : pendAct === 'stop' ? '停止中' : a.running ? '运行中' : '未启动'
      const stateCls = pendAct ? 'st-pending' : a.running ? 'st-device' : 'st-idle'
      const btnText = pendAct === 'start' ? '启动中…' : pendAct === 'stop' ? '停止中…' : a.running ? '停止' : '启动'
      const btnCls = a.running || pendAct ? 'ghost' : 'primary'
      return `<div class="emu-item ${a.running ? 'running' : ''} ${pendAct ? 'pending' : ''}" data-name="${esc(a.name)}">
        <div class="davatar" style="background:${colorFor(a.name)}22;color:${colorFor(a.name)}">${esc(letterOf(a.display || a.name))}</div>
        <div class="emu-main">
          <div class="dname">${esc(a.display || a.name)}${tagLine ? `<span class="emu-tag">${tagLine}</span>` : ''}</div>
          <div class="dserial">${esc(a.name)}${meta ? ' · ' + esc(meta) : ''}</div>
          ${lastLine}
        </div>
        <span class="dstate ${stateCls}">${pendAct ? '<span class="spinner"></span>' : ''}${stateText}</span>
        <span class="emu-serial">${a.serial ? esc(a.serial) : ''}</span>
        <button class="btn ${btnCls} sm" data-act="toggle"${pendAct ? ' disabled' : ''}>${btnText}</button>
      </div>`
    })
    .join('')

  $$('#emuList .emu-item').forEach((el) => {
    const name = el.dataset.name
    const toggle = el.querySelector('[data-act="toggle"]')
    el.addEventListener('dblclick', () => {
      if (emuPending(name)) return toast('正在启动/停止，等这次结果出来再点', '')
      const a = emuById(name)
      if (a) emuToggle(a)
    })
    toggle.addEventListener('click', (e) => {
      e.stopPropagation()
      if (emuPending(name)) return
      const a = emuById(name)
      if (a) emuToggle(a)
    })
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      hideMenu()
      emuRowMenu(e, name)
    })
  })
}

async function emuPickSdk() {
  const btn = $('#emuPickSdk')
  setBusy(btn, true, '读取中')
  const r = await api.emu.pickSdk()
  setBusy(btn, false, '选择目录')
  if (!r.ok) return toast('选择目录失败：' + r.error, 'error')
  if (r.data.canceled) return
  state.emu.sdk = r.data.sdkPath || ''
  state.emu.emulatorPath = r.data.emulatorPath || ''
  await emuLoad()
  toast(state.emu.emulatorPath ? 'SDK 已设定，emulator.exe 就位' : 'SDK 里没找到 emulator.exe，检查一下目录选对没', state.emu.emulatorPath ? 'success' : 'error')
}

async function emuStart(name, extras) {
  const a = emuById(name)
  const opts = { headless: state.emu.headless, ...(extras || {}) }
  emuSetPending(name, 'start')
  const r = await api.emu.start(name, opts)
  if (!r.ok) {
    emuDropPending(name)
    return toast('启动失败：' + r.error, 'error')
  }
  const label = (a && (a.display || a.name)) || name
  if (opts.headless) {
    state.emu.autoMirror = name
    toast(`${label} 后台启动中，起来后自动切到投屏页（不弹模拟器窗口）`, 'success')
    emuKickPoll(45)
    return
  }
  toast(`${label} 正在启动，模拟器窗口会自己弹出来`, 'success')
  emuKickPoll()
}

async function emuStop(name) {
  const a = emuById(name)
  emuSetPending(name, 'stop')
  const r = await api.emu.stop(name)
  if (!r.ok) {
    emuDropPending(name)
    return toast('停止失败：' + r.error, 'error')
  }
  toast(`${(a && a.display) || name} 已停止`, 'success')
  emuKickPoll()
}

async function emuRestart(name) {
  const a = emuById(name)
  if (!a || emuPending(name)) return
  toast('正在重启，先停后起…')
  emuSetPending(name, 'stop')
  const s = await api.emu.stop(name)
  if (!s.ok) {
    emuDropPending(name)
    return toast('停止失败：' + s.error, 'error')
  }
  setTimeout(() => emuStart(name, { cold: true }), 1800)
  emuKickPoll()
}

function emuToggle(a) {
  if (emuPending(a.name)) return
  if (a.running) emuStop(a.name)
  else emuStart(a.name)
}

async function emuRemove(name) {
  const a = emuById(name)
  const label = (a && (a.display || a.name)) || name
  if (!confirm(`删除模拟器「${label}」？\n\n会连同它的磁盘镜像一起删掉，无法恢复。`)) return
  const r = await api.emu.remove(name)
  if (!r.ok) return toast('删除失败：' + r.error, 'error')
  toast(`已删除 ${label}`, 'success')
  await emuLoad({ silent: true })
}

async function emuStopAll() {
  const list = state.emu.avds.filter((a) => a.running)
  if (!list.length) return toast('没有正在运行的模拟器')
  if (!confirm(`停止 ${list.length} 个正在运行的模拟器？`)) return
  const btn = $('#emuStopAll')
  setBusy(btn, true, '停止中')
  for (const a of list) emuSetPending(a.name, 'stop')
  let ok = 0
  for (const a of list) {
    const r = await api.emu.stop(a.name)
    if (r.ok) ok++
    else emuDropPending(a.name)
  }
  setBusy(btn, false, '全部停止')
  toast(ok ? `已停止 ${ok} 个` : '停止失败，可在命令日志里看原因', ok ? 'success' : 'error')
  emuKickPoll()
}

async function emuDetail(name) {
  const r = await api.emu.detail(name)
  if (!r.ok) return toast('读取详情失败：' + r.error, 'error')
  const d = r.data || {}
  const rows = [
    ['显示名', d.display || d.name],
    ['AVD 名称', d.name],
    ['系统镜像', d.target || ''],
    ['API / 变体', [d.api && 'API ' + d.api, d.variant].filter(Boolean).join(' · ')],
    ['ABI', d.abi],
    ['屏幕', emuRes(d)],
    ['内存', d.ram ? d.ram + ' MB' : ''],
    ['CPU 核数', d.cpuCores || ''],
    ['设备型号', d.deviceName],
    ['厂商', d.manufacturer],
    ['数据分区', d.disk],
    ['GPU', d.gpu],
    ['启动方式', d.snapshot && d.snapshot.coldBoot ? '冷启动' : d.snapshot && d.snapshot.fastBoot ? '快速启动' : ''],
    ['运行实例', d.running ? `${d.serial || '运行中'}（运行中）` : '未运行'],
    ['AVD 目录', d.dir]
  ].filter(([, v]) => v !== '' && v != null)
  openUtil(
    d.display || d.name,
    'AVD 详情',
    `<div class="kv">${rows
      .map(([k, v]) => `<div class="kv-row"><span class="kv-k">${esc(k)}</span><span class="kv-v mono">${esc(v)}</span></div>`)
      .join('')}</div>`,
    `<button class="btn ghost" id="emuDetailReveal">打开 AVD 目录</button>
     <button class="btn ghost" id="emuDetailConf">复制 config.ini 路径</button>`
  )
  $('#emuDetailReveal').addEventListener('click', () => api.emu.reveal(d.name))
  $('#emuDetailConf').addEventListener('click', () => copyText(d.confPath || d.iniPath, '配置路径已复制'))
}

// ------------------------------------------------------------ 硬件调整
// 只改 AVD 的 config.ini（内存 / 数据分区 / 核数 / 屏幕 / DPI / GPU / 键盘），不碰磁盘镜像，
// 所以要求模拟器先停：跑着的进程不会重新读配置，改完也不必回滚，下次启动生效。
const EMU_HW_SCREEN = {
  '1080x2400-420': ['1080', '2400', '420'],
  '1080x1920-420': ['1080', '1920', '420'],
  '720x1600-320': ['720', '1600', '320'],
  '1440x3120-560': ['1440', '3120', '560'],
  '1600x2560-240': ['1600', '2560', '240']
}

async function emuHardware(name) {
  const a = emuById(name)
  if (!a) return
  if (a.running || emuPending(name)) return toast('先停止模拟器，再改硬件配置', 'error')
  const r = await api.emu.detail(name)
  if (!r.ok) return toast('读取配置失败：' + r.error, 'error')
  const d = r.data || {}
  const conf = d.conf || {}
  if (!d.confPath) return toast('这个 AVD 没有 config.ini，无法修改', 'error')

  const cur = {
    ram: conf['hw.ramSize'] || '',
    heap: conf['vm.heapSize'] || '',
    disk: conf['disk.dataPartition.size'] || '',
    cores: conf['hw.cpu.ncore'] || '',
    w: conf['hw.lcd.width'] || '',
    h: conf['hw.lcd.height'] || '',
    dpi: conf['hw.lcd.density'] || '',
    gpu: (conf['hw.gpu.mode'] || 'auto').toLowerCase(),
    keyboard: String(conf['hw.keyboard'] || 'yes').toLowerCase() === 'no' ? 'no' : 'yes'
  }
  const row = (id, name_, desc, ctrl) =>
    `<div class="set-row"><div><div class="set-name">${esc(name_)}</div><div class="set-desc">${esc(desc)}</div></div>
     <div class="set-acts">${ctrl.replace('{id}', id)}</div></div>`
  const inp = (id, val, ph) => `<input class="input w120" id="{id}" value="${esc(String(val))}" placeholder="${esc(ph || '')}" />`
  const gpuOpts = ['auto', 'host', 'software', 'swiftshader_indirect', 'angle_indirect', 'off']
    .map((m) => `<option value="${m}"${cur.gpu === m ? ' selected' : ''}>${m}</option>`)
    .join('')

  const body = `
    <div class="drawer-sec">
      <div class="drawer-sec-title">内存与磁盘</div>
      ${row(
        'hwRam',
        '内存',
        'hw.ramSize · 单位 MB，256–16384。越大越不容易被系统杀后台，也越吃本机内存',
        inp('{id}', cur.ram, '2048')
      )}
      ${row('hwHeap', '应用堆上限', 'vm.heapSize · 单位 MB，16–2048', inp('{id}', cur.heap, '256'))}
      ${row(
        'hwDisk',
        '数据分区',
        'disk.dataPartition.size · 写 4096M 或 6G；改小不会自动缩容，建议配合「清除数据启动」',
        inp('{id}', cur.disk, '6G')
      )}
      ${row('hwCores', 'CPU 核数', 'hw.cpu.ncore · 1–16，别超过本机物理核数', inp('{id}', cur.cores, '4'))}
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">屏幕</div>
      <div class="set-row">
        <div><div class="set-name">常用分辨率</div><div class="set-desc">选一个直接填下面的宽 / 高 / DPI</div></div>
        <div class="set-acts">
          <select class="input select" id="emuHwPreset">
            <option value="">自定义</option>
            ${Object.keys(EMU_HW_SCREEN)
              .map((k) => `<option value="${k}">${k.split('-')[0].replace('x', '×')} · ${k.split('-')[1]} dpi</option>`)
              .join('')}
          </select>
        </div>
      </div>
      ${row('hwW', '屏幕宽', 'hw.lcd.width · 200–4320', inp('{id}', cur.w, '1080'))}
      ${row('hwH', '屏幕高', 'hw.lcd.height · 200–4320', inp('{id}', cur.h, '2400'))}
      ${row('hwDpi', 'DPI', 'hw.lcd.density · 120–640', inp('{id}', cur.dpi, '420'))}
    </div>
    <div class="drawer-sec">
      <div class="drawer-sec-title">图形与输入</div>
      <div class="set-row">
        <div><div class="set-name">GPU 模式</div><div class="set-desc">hw.gpu.mode · auto 一般够用；花屏试 software，性能差一截</div></div>
        <div class="set-acts"><select class="input select" id="hwGpu">${gpuOpts}</select></div>
      </div>
      <div class="set-row">
        <div><div class="set-name">硬件键盘</div><div class="set-desc">hw.keyboard · 打开后直接用电脑键盘打字</div></div>
        <div class="set-acts"><select class="input select" id="hwKeyboard">
          <option value="yes"${cur.keyboard === 'yes' ? ' selected' : ''}>yes</option>
          <option value="no"${cur.keyboard === 'no' ? ' selected' : ''}>no</option>
        </select></div>
      </div>
    </div>
    <div class="dim" style="font-size:11px;margin-top:10px">配置写在 <span class="mono">${esc(d.confPath)}</span>，改之前会留一份 <span class="mono">config.ini.adbm.bak</span>。</div>`

  openUtil(
    (d.display || d.name) + ' · 硬件',
    '改 AVD 的 config.ini，重新启动后生效',
    body,
    `<button class="btn primary" id="emuHwSaveBoot">保存并冷启动</button>
     <button class="btn ghost" id="emuHwSave">只保存</button>`
  )

  $('#emuHwPreset').addEventListener('change', (e) => {
    const v = EMU_HW_SCREEN[e.target.value]
    if (!v) return
    $('#hwW').value = v[0]
    $('#hwH').value = v[1]
    $('#hwDpi').value = v[2]
  })

  const collect = () => {
    const patch = {}
    const put = (key, id, before) => {
      const now = ($('#' + id).value || '').trim()
      if (now !== '' && now !== String(before || '')) patch[key] = now
    }
    put('hw.ramSize', 'hwRam', cur.ram)
    put('vm.heapSize', 'hwHeap', cur.heap)
    put('disk.dataPartition.size', 'hwDisk', cur.disk)
    put('hw.cpu.ncore', 'hwCores', cur.cores)
    put('hw.lcd.width', 'hwW', cur.w)
    put('hw.lcd.height', 'hwH', cur.h)
    put('hw.lcd.density', 'hwDpi', cur.dpi)
    if ($('#hwGpu').value !== cur.gpu) patch['hw.gpu.mode'] = $('#hwGpu').value
    if ($('#hwKeyboard').value !== cur.keyboard) patch['hw.keyboard'] = $('#hwKeyboard').value
    return patch
  }

  const save = async (boot) => {
    const patch = collect()
    if (!Object.keys(patch).length) return toast('没有任何改动')
    const btn = boot ? $('#emuHwSaveBoot') : $('#emuHwSave')
    setBusy(btn, true, '保存中')
    const w = await api.emu.saveConfig(name, patch)
    setBusy(btn, false, boot ? '保存并冷启动' : '只保存')
    if (!w.ok) return toast('保存失败：' + w.error, 'error')
    toast('已保存 ' + Object.keys(w.data.changed).length + ' 项' + (boot ? '，正在冷启动…' : '，重新启动后生效'), 'success')
    await emuLoad({ silent: true })
    closeUtil()
    if (boot) emuStart(name, { headless: state.emu.headless !== false, cold: true })
  }

  $('#emuHwSave').addEventListener('click', () => save(false))
  $('#emuHwSaveBoot').addEventListener('click', () => save(true))
}

function emuLaunchCmd(a) {  const exe = state.emu.emulatorPath || 'emulator.exe'
  return `"${exe}" -avd ${a.name}${state.emu.headless ? ' -no-window' : ''}`
}

function emuRowMenu(evt, name) {
  const a = emuById(name)
  if (!a) return
  const canStart = state.emu.sdkOk
  const pend = !!emuPending(name)
  const items = [
    { label: '启动（后台，用投屏看）', disabled: !canStart || a.running || pend, onClick: () => emuStart(name, { headless: true }) },
    { label: '启动（弹模拟器窗口）', disabled: !canStart || a.running || pend, onClick: () => emuStart(name, { headless: false }) },
    { label: '冷启动（不加载快照）', disabled: !canStart || a.running || pend, onClick: () => emuStart(name, { headless: state.emu.headless, cold: true }) },
    { sep: true },
    { label: '清除数据启动', danger: true, disabled: !canStart || a.running || pend, onClick: () => {
        if (confirm(`「${a.display || name}」的清数据启动会抹掉模拟器里所有数据，继续？`)) emuStart(name, { wipe: true })
      } },
    { label: '停止', disabled: !a.running || pend, onClick: () => emuStop(name) },
    { label: '重启', disabled: !a.running || pend, onClick: () => emuRestart(name) },
    { sep: true },
    { label: '在投屏页打开', disabled: !a.running || !a.serial, onClick: () => {
        selectDevice(a.serial)
        switchTab('mirror')
      } },
    { label: '硬件调整（内存 / 存储 / 屏幕）…', disabled: a.running || pend, onClick: () => emuHardware(name) },
    { label: '设备详情', onClick: () => emuDetail(name) },
    { label: '打开 AVD 目录', onClick: () => api.emu.reveal(name) },
    { label: '复制 AVD 名称', onClick: () => copyText(name, 'AVD 名称已复制') },
    { label: '复制启动命令', disabled: !canStart, onClick: () => copyText(emuLaunchCmd(a), '启动命令已复制') },
    { sep: true },
    { label: '删除这个模拟器…', danger: true, disabled: a.running || pend, onClick: () => emuRemove(name) }
  ]
  showMenu(evt, items)
}

function emuPanelMenu(evt) {
  const running = state.emu.avds.filter((a) => a.running).length
  showMenu(evt, [
    { label: '添加模拟器…', onClick: () => openAddAvdDrawer() },
    { sep: true },
    { label: '重新扫描列表', onClick: () => emuLoad() },
    { label: '选择 SDK 根目录…', onClick: () => emuPickSdk() },
    { label: '打开 SDK 目录', disabled: !state.emu.sdkOk, onClick: () => api.emu.openSdk() },
    { label: '打开 AVD 目录', onClick: () => api.misc.openPath(state.emu.avdHome) },
    { sep: true },
    { label: `全部停止（${running}）`, disabled: !running, onClick: () => emuStopAll() },
    { label: '复制 AVD 目录', onClick: () => copyText(state.emu.avdHome, 'AVD 目录已复制') },
    { sep: true },
    { label: '刷新设备列表', onClick: () => refreshDevices(true) }
  ])
}

function bindEmu() {
  const openEmus = $('#btnOpenEmus')
  if (openEmus) {
    openEmus.addEventListener('click', () => {
      $('#mainEmpty').classList.add('hidden')
      $('#devicePane').classList.remove('hidden')
      switchTab('emus')
    })
  }
  $('#emuPickSdk').addEventListener('click', emuPickSdk)
  const headless = $('#emuHeadless')
  if (headless) {
    headless.checked = state.emu.headless !== false
    headless.addEventListener('change', (e) => {
      state.emu.headless = e.target.checked
      api.settings.set('emuHeadless', e.target.checked)
      toast(e.target.checked ? '启动模拟器时不弹窗口，画面看「投屏」页' : '启动模拟器时会弹出模拟器窗口')
    })
  }
  $('#emuRefresh').addEventListener('click', async () => {
    const btn = $('#emuRefresh')
    if (btn.disabled) return
    setBusy(btn, true, '扫描中')
    await emuLoad()
    setBusy(btn, false, '重新扫描')
  })
  $('#emuStopAll').addEventListener('click', emuStopAll)
  $('#emuSdk').addEventListener('click', () => {
    if (!state.emu.sdk) emuPickSdk()
  })
  $('#emuSdkOpen').addEventListener('click', () => {
    if ($('#emuSdkOpen').disabled) return
    api.emu.openSdk()
  })
  $('#emuSdkCopy').addEventListener('click', () => {
    const p = ($('#emuSdk').value || '').trim()
    if (!p) return toast('还没有检测到 SDK 路径', 'error')
    copyText(p, 'SDK 路径已复制')
  })
  $('#emuSdkManager').addEventListener('click', () => {
    if (!$('#emuSdkManager').disabled) openSdkDrawer()
  })
  $('#emuList').addEventListener('contextmenu', (e) => {
    if (e.target.closest('.emu-item')) return
    e.preventDefault()
    e.stopPropagation()
    hideMenu()
    emuPanelMenu(e)
  })
}

function emusOnShow() {
  if (!state.emu.avds.length) emuLoad({ silent: true })
  else renderEmus()
  clearInterval(state.emu.timer)
  // 模拟器启停不像手机那样有广播，靠轮询（3 秒）跟着 adb 的模拟器状态
  state.emu.timer = setInterval(() => {
    if (state.tab === 'emus' && !state.emu.loading) emuLoad({ silent: true })
  }, 5000)
}

function emusOffShow() {
  clearInterval(state.emu.timer)
  state.emu.timer = null
}

// ------------------------------------------------------------ SDK 组件（自建，直连仓库下载）

const SDK_DRAWER_TITLE = 'SDK 组件'

function openSdkDrawer() {
  const body = `
    <div class="sdk-top">
      <div class="chips" id="sdkChips"></div>
      <label class="mini-toggle" title="预览版（beta / dev）通常不稳定，只在需要时打开">
        <input type="checkbox" id="sdkPreview"${state.sdk.preview ? ' checked' : ''} /><span>预览版</span>
      </label>
    </div>
    <div id="sdkProg" class="sc-progress hidden"><div class="sc-bar"><i></i></div><div class="sc-ptext"></div></div>
    <div id="sdkList" class="sdk-list"><div class="drawer-loading">读取仓库清单…</div></div>
    <div class="sdk-foot-note">
      <label class="mini-toggle">
        <input type="checkbox" id="sdkAccept"${state.sdk.accept ? ' checked' : ''} />
        <span>安装即表示同意 <a href="#" id="sdkLicense" class="link">Android SDK 许可协议</a></span>
      </label>
    </div>`
  openUtil(
    SDK_DRAWER_TITLE,
    '直连 Google 仓库清单下载，不再调 sdkmanager',
    body,
    '<button class="btn ghost" id="sdkRefresh">刷新清单</button><button class="btn ghost" id="utilFootClose">关闭</button>'
  )
  $('#utilFootClose').addEventListener('click', closeUtil)
  $('#sdkRefresh').addEventListener('click', () => sdkLoad({ force: true }))
  $('#sdkPreview').addEventListener('change', (e) => {
    state.sdk.preview = e.target.checked
    sdkLoad({ force: false })
  })
  $('#sdkAccept').addEventListener('change', (e) => {
    state.sdk.accept = e.target.checked
  })
  $('#sdkLicense').addEventListener('click', (e) => {
    e.preventDefault()
    api.misc.openExternal('https://developer.android.com/studio/terms')
  })
  $('#sdkChips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-fam]')
    if (!b) return
    state.sdk.filter = b.dataset.fam
    sdkRender()
  })
  $('#sdkList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-pkg]')
    if (!btn) return
    const pkg = btn.dataset.pkg
    if (btn.dataset.act === 'cancel') {
      await api.sdk.cancel()
      return
    }
    sdkInstall(pkg)
  })
  sdkLoad({ force: false })
}

async function sdkLoad(opts = {}) {
  const list = $('#sdkList')
  if (!list) return
  state.sdk.loading = true
  if (!state.sdk.rows.length) list.innerHTML = '<div class="drawer-loading">读取仓库清单…</div>'
  const r = await api.sdk.catalog({ force: !!opts.force, preview: state.sdk.preview })
  state.sdk.loading = false
  if (!r.ok) {
    list.innerHTML = `<div class="fs-err">读取清单失败：${esc(r.error)}</div>`
    return
  }
  state.sdk.rows = r.data.rows || []
  state.sdk.families = r.data.families || []
  state.sdk.sdk = r.data.sdk || ''
  state.sdk.cached = !!r.data.cached
  sdkRender()
}

/** 每个分组默认只露出「已装的 + 两个最新的」；点进某个分组则列出该组全部版本 */
function sdkVisibleRows() {
  const rows = state.sdk.rows
  const fam = state.sdk.filter
  const byFam = {}
  for (const r of rows) {
    if (fam !== 'all' && r.family !== fam) continue
    ;(byFam[r.family] = byFam[r.family] || []).push(r)
  }
  const out = []
  for (const f of Object.keys(byFam)) {
    const list = byFam[f]
    if (fam !== 'all') {
      out.push(...list)
      continue
    }
    const shown = new Set()
    for (const r of list) {
      if (r.state !== 'install') {
        out.push(r)
        shown.add(r.path)
      }
    }
    let extra = 0
    for (const r of list) {
      if (shown.has(r.path)) continue
      if (extra >= 2) break
      out.push(r)
      extra++
    }
  }
  return out
}

function sdkRender() {
  const chips = $('#sdkChips')
  const list = $('#sdkList')
  if (!chips || !list) return
  const sdk = state.sdk.sdk
  const count = (fam) => state.sdk.rows.filter((r) => fam === 'all' || r.family === fam).length
  const fams = [{ id: 'all', label: '全部' }, ...state.sdk.families]
  chips.innerHTML = fams
    .map(
      (f) =>
        `<button class="btn chip ${state.sdk.filter === f.id ? 'active' : ''}" data-fam="${esc(f.id)}"${
          f.id === 'all' ? '' : ` title="${esc(f.hint || '')}"`
        }>${esc(f.label)}<span class="chip-num">${count(f.id)}</span></button>`
    )
    .join('')

  const head = sdk
    ? ''
    : `<div class="sdk-sdkline warn">还没有选择 Android SDK 根目录，先回「模拟器」页点「选择目录」，这里只能看清单</div>`

  const rows = sdkVisibleRows()
  if (!rows.length) {
    list.innerHTML = head + '<div class="empty-mini">没有可显示的组件</div>'
    return
  }
  const body = rows
    .map((r) => {
      const busy = state.sdk.busy === r.path
      let btn
      if (busy) btn = `<button class="btn ghost sm" data-pkg="${esc(r.path)}" data-act="cancel">取消</button>`
      else if (r.state === 'installed')
        btn = `<button class="btn ghost sm" disabled>已安装</button>`
      else if (r.state === 'update')
        btn = `<button class="btn ghost sm" data-pkg="${esc(r.path)}"${sdk ? '' : ' disabled'}>更新</button>`
      else btn = `<button class="btn primary sm" data-pkg="${esc(r.path)}"${sdk ? '' : ' disabled'}>安装</button>`
      // 平台装的是 API 等级，写「v37」容易被当成版本号
      const fmt = (v) => (r.family === 'platforms' ? `API ${esc(v)}` : `v${esc(v)}`)
      const ver =
        r.state === 'update'
          ? `<b>${fmt(r.version)}</b> <span class="dim">（已装 ${fmt(r.installed)}）</span>`
          : r.state === 'installed'
            ? `<span class="dim">${fmt(r.installed || r.version)}</span>`
            : `<b>${fmt(r.version)}</b>`
      const size = r.size ? ` · ${scFmtBytes(r.size)}` : ''
      return `<div class="sdk-row ${busy ? 'busy' : ''}">
        <div class="sdk-main">
          <div class="sdk-name">${esc(r.name)}${r.preview ? '<span class="sdk-badge pv">预览</span>' : ''}</div>
          <div class="sdk-sub"><span class="mono">${esc(r.path)}</span> · ${ver}${size}</div>
        </div>
        ${btn}
      </div>`
    })
    .join('')
  list.innerHTML = head + body
}

async function sdkInstall(pkg) {
  if (!state.sdk.accept) return toast('先勾选同意 Android SDK 许可协议', 'error')
  if (state.sdk.busy) return toast('已经有一个组件在下')
  state.sdk.busy = pkg
  sdkProgShow('正在准备…', 1)
  sdkRender()
  const r = await api.sdk.install(pkg)
  state.sdk.busy = ''
  if (!r.ok) {
    if (/取消/.test(r.error || '')) {
      toast('已取消下载')
      sdkRender()
      return
    }
    toast('安装失败：' + r.error, 'error')
    sdkRender()
    return
  }
  toast(`${pkg} 已装好`, 'success')
  await sdkLoad({ force: false })
}

function sdkProgShow(text, pct) {
  const box = $('#sdkProg')
  if (!box) return
  box.classList.remove('hidden', 'err')
  const bar = box.querySelector('.sc-bar > i')
  const txt = box.querySelector('.sc-ptext')
  if (bar) bar.style.width = (pct || 0) + '%'
  if (txt && text) txt.textContent = text
}

/** 主进程推过来的下载进度：抽屉关着也照收，重开时按 state.sdk.prog 还原 */
let sdkProgTimer = 0
function sdkOnProgress(p) {
  if (!p || !p.phase) return
  state.sdk.prog = p
  if (p.phase === 'meta') state.sdk.busy = p.path || state.sdk.busy
  const box = $('#sdkProg')
  if (box) {
    if (p.phase === 'meta') sdkProgShow('读取仓库信息…', 2)
    else if (p.phase === 'download')
      sdkProgShow(
        `${p.path}${p.version ? ' v' + p.version : ''} · ${scFmtBytes(p.got)} / ${scFmtBytes(p.total)} · ${p.pct || 0}%`,
        p.pct || 0
      )
    else if (p.phase === 'unpack') sdkProgShow(`${p.path} 解压中…`, 96)
    else if (p.phase === 'place') sdkProgShow(`${p.path} 写入 SDK 目录…`, 98)
    else if (p.phase === 'done') sdkProgShow(`${p.path} v${p.version} 已装好`, 100)
    else if (p.phase === 'error') {
      box.classList.add('err')
      const txt = box.querySelector('.sc-ptext')
      if (txt) txt.textContent = '失败：' + (p.error || '未知错误')
    } else if (p.phase === 'cancel') {
      const txt = box.querySelector('.sc-ptext')
      if (txt) txt.textContent = '已取消'
    }
  }
  if (p.phase === 'done' || p.phase === 'error' || p.phase === 'cancel') {
    state.sdk.busy = ''
    if ($('#sdkList')) sdkRender()
    // 成功那一行过几秒自己收起来，别一直占着一条满格蓝条
    if (p.phase === 'done') {
      clearTimeout(sdkProgTimer)
      sdkProgTimer = setTimeout(() => {
        if (!state.sdk.busy) $('#sdkProg')?.classList.add('hidden')
      }, 3500)
    }
  }
}

// ------------------------------------------------------------ 添加模拟器（自己写 AVD，不依赖 Android Studio）
// 设备定义来自随包 resources/device-profiles.json，系统镜像扫本机 SDK 的 system-images。

const AVD_FORMS = [
  { id: 'phone', label: '手机' },
  { id: 'tablet', label: '平板' },
  { id: 'tv', label: '电视' }
]

// 高级参数：键、标签统一放一处，创建时按 id 取
const AVD_ADV = [
  { id: 'aavdCores', k: 'hw.cpu.ncore', label: 'CPU 核数', kind: 'num', def: '4', ph: '1–16' },
  { id: 'aavdHeap', k: 'vm.heapSize', label: '应用堆 MB', kind: 'num', def: '256', ph: '16–2048' },
  {
    id: 'aavdGpu',
    k: 'hw.gpu.mode',
    label: 'GPU 模式',
    kind: 'sel',
    def: 'auto',
    opts: ['auto', 'host', 'swiftshader_indirect', 'angle_indirect', 'off']
  },
  {
    id: 'aavdOrient',
    k: 'hw.initialOrientation',
    label: '初始方向',
    kind: 'sel',
    def: 'auto',
    opts: ['auto', 'portrait', 'landscape']
  },
  { id: 'aavdCamBack', k: 'hw.camera.back', label: '后摄像头', kind: 'sel', def: 'emulated', opts: ['emulated', 'none', 'webcam0'] },
  { id: 'aavdCamFront', k: 'hw.camera.front', label: '前摄像头', kind: 'sel', def: 'emulated', opts: ['emulated', 'none', 'webcam0'] },
  {
    id: 'aavdNetSpeed',
    k: 'runtime.network.speed',
    label: '网络速度',
    kind: 'sel',
    def: 'full',
    opts: ['full', 'gsm', 'gprs', 'edge', 'umts', 'hsdpa', 'lte']
  },
  { id: 'aavdNetDelay', k: 'runtime.network.latency', label: '网络延迟', kind: 'sel', def: 'none', opts: ['none', 'gprs', 'edge', 'umts'] },
  { id: 'aavdSd', k: 'sdcard.size', label: 'SD 卡 MB', kind: 'num', def: '512', ph: '0 = 不要' },
  { id: 'aavdKeyboard', k: 'hw.keyboard', label: '硬件键盘', kind: 'sel', def: 'yes', opts: ['yes', 'no'] },
  { id: 'aavdFrame', k: 'showDeviceFrame', label: '设备外框', kind: 'sel', def: 'no', opts: ['no', 'yes'] },
  { id: 'aavdAudio', k: 'hw.audioInput', label: '麦克风', kind: 'sel', def: 'yes', opts: ['yes', 'no'] },
  { id: 'aavdGps', k: 'hw.gps', label: 'GPS', kind: 'sel', def: 'yes', opts: ['yes', 'no'] },
  { id: 'aavdBattery', k: 'hw.battery', label: '电池模拟', kind: 'sel', def: 'yes', opts: ['yes', 'no'] },
  { id: 'aavdSensors', k: 'hw.sensors.*', label: '传感器', kind: 'sel', def: 'yes', opts: ['yes', 'no'] }
]

function avdState() {
  if (!state.addAvd) {
    state.addAvd = { form: 'phone', q: '', sel: '', rows: [], images: [], adv: {}, advOpen: false, extra: '' }
  }
  const a = state.addAvd
  if (!a.adv) a.adv = {}
  return a
}

async function openAddAvdDrawer() {
  const a = avdState()
  const advRow = (f) => {
    const cur = a.adv[f.id] !== undefined ? a.adv[f.id] : f.def
    const ctrl =
      f.kind === 'sel'
        ? `<select id="${f.id}" class="input sm-input">${f.opts
            .map((o) => `<option value="${o}"${o === cur ? ' selected' : ''}>${o}</option>`)
            .join('')}</select>`
        : `<input id="${f.id}" class="input sm-input" value="${esc(cur)}" placeholder="${esc(f.ph || '')}" />`
    return `<label class="aavd-grid-i" title="${esc(f.k)}"><span>${esc(f.label)}</span>${ctrl}</label>`
  }
  const body = `
    <div class="aavd">
      <div class="aavd-side">
        <div class="aavd-side-t">设备类型</div>
        <div id="aavdForms" class="aavd-forms"></div>
      </div>
      <div class="aavd-main">
        <input id="aavdSearch" class="input sm-input" placeholder="按名称搜索设备" value="${esc(a.q)}" />
        <div id="aavdList" class="aavd-list"><div class="drawer-loading">读取设备定义…</div></div>
      </div>
    </div>
    <div class="aavd-opts">
      <label class="aavd-opt wide"><span>名称</span><input id="aavdName" class="input sm-input mono" placeholder="先选一台设备" /></label>
      <label class="aavd-opt wide"><span>系统镜像</span><select id="aavdImage" class="input sm-input"></select></label>
      <div class="aavd-hint wide">镜像由所选 SDK 提供：只列这个 SDK 的 <span class="mono">system-images</span> 里已装好的 x86 / x86_64 版本（ARM 镜像在 x86 主机上跑不起来）。要装新镜像，去「SDK 组件」或用 Android Studio</div>
      <label class="aavd-opt narrow"><span>内存 MB</span><input id="aavdRam" class="input sm-input" value="${esc(a.ram || '4096')}" placeholder="4096" /></label>
      <label class="aavd-opt narrow"><span>存储 GB</span><input id="aavdStorage" class="input sm-input" value="${esc(a.storageGb || '8')}" placeholder="8" /></label>
    </div>
    <details class="aavd-adv" id="aavdAdv"${a.advOpen ? ' open' : ''}>
      <summary><span>高级参数</span><span class="aavd-adv-sub">GPU · CPU · 摄像头 · 网络 · SD 卡 · 传感器 …</span></summary>
      <div class="aavd-grid">${AVD_ADV.map(advRow).join('')}</div>
      <label class="aavd-extra">
        <span>额外键值：一行一个 <span class="mono">key=value</span>，直接写进 config.ini；同名覆盖上面的设置，<span class="mono">image.sysdir.1</span>、<span class="mono">abi.type</span> 等关键键不允许改</span>
        <textarea id="aavdExtra" class="input" rows="3" placeholder="hw.camera.back=emulated&#10;hw.audioInput=yes">${esc(a.extra || '')}</textarea>
      </label>
    </details>`
  openUtil(
    '添加模拟器',
    '选一台设备 + 本机已装的系统镜像，直接生成 AVD（自己的实现，不调 Android Studio / avdmanager）',
    body,
    '<button class="btn primary" id="aavdCreate">创建</button><button class="btn ghost" id="utilFootClose">关闭</button>'
  )
  $('#utilDrawer').classList.add('drawer-wide')
  $('#utilFootClose').addEventListener('click', closeUtil)
  $('#aavdSearch').addEventListener('input', (e) => {
    a.q = e.target.value
    aavdRenderList()
  })
  $('#aavdForms').addEventListener('click', (e) => {
    const b = e.target.closest('[data-form]')
    if (!b) return
    a.form = b.dataset.form
    a.sel = ''
    aavdRenderForms()
    aavdRenderList()
  })
  $('#aavdList').addEventListener('click', (e) => {
    const row = e.target.closest('.aavd-row')
    if (!row) return
    a.sel = row.dataset.id
    aavdRenderList()
    aavdFillDefaults()
  })
  $('#aavdCreate').addEventListener('click', aavdCreate)
  // 关掉再打开要留着上次填的值，别每次重置
  const keep = () => {
    a.ram = $('#aavdRam').value
    a.storageGb = $('#aavdStorage').value
    a.extra = $('#aavdExtra') ? $('#aavdExtra').value : ''
    AVD_ADV.forEach((f) => {
      const el = document.getElementById(f.id)
      if (el) a.adv[f.id] = el.value
    })
  }
  $('#aavdAdv').addEventListener('toggle', () => {
    a.advOpen = $('#aavdAdv').open
  })
  $('#utilDrawer').addEventListener('input', keep)
  $('#utilDrawer').addEventListener('change', keep)
  await aavdLoad()
  // 上次选过设备就补回默认名，别让名称框空着
  if (a.sel && $('#aavdName') && !$('#aavdName').value) aavdFillDefaults()
}

async function aavdLoad() {
  const a = avdState()
  const [devs, imgs] = await Promise.all([api.emu.devices(), api.emu.images()])
  a.rows = devs.ok ? devs.data || [] : []
  a.images = imgs.ok ? imgs.data || [] : []
  aavdRenderForms()
  aavdRenderImages()
  aavdRenderList()
  if (!a.rows.length && $('#aavdList')) {
    $('#aavdList').innerHTML = '<div class="empty-mini">读不到设备定义（随包的 device-profiles.json 缺失）</div>'
  }
}

function aavdRenderForms() {
  const a = avdState()
  const box = $('#aavdForms')
  if (!box) return
  box.innerHTML = AVD_FORMS.map((f) => {
    const n = a.rows.filter((d) => d.form === f.id).length
    return `<button class="aavd-form ${a.form === f.id ? 'active' : ''}" data-form="${f.id}">
      <span class="radio"></span>${esc(f.label)}<span class="aavd-form-n">${n}</span></button>`
  }).join('')
}

function aavdRenderImages() {
  const a = avdState()
  const sel = $('#aavdImage')
  if (!sel) return
  if (!a.images.length) {
    sel.innerHTML = '<option value="">（本机没有系统镜像）</option>'
    sel.disabled = true
    const btn = $('#aavdCreate')
    if (btn) btn.disabled = true
    return
  }
  sel.disabled = false
  sel.innerHTML = a.images
    .map((i) => `<option value="${esc(i.pkg)}">${esc(i.display)}</option>`)
    .join('')
}

function aavdVisible() {
  const a = avdState()
  const q = a.q.trim().toLowerCase()
  let rows = a.rows.filter((d) => d.form === a.form)
  if (q) rows = rows.filter((d) => (d.name + ' ' + d.id).toLowerCase().includes(q))
  // 新机型排前面：按 API 降序，其次名字
  rows.sort((x, y) => {
    const nx = parseFloat(x.api) || 0
    const ny = parseFloat(y.api) || 0
    if (nx !== ny) return ny - nx
    return x.name.localeCompare(y.name, 'zh-CN')
  })
  return rows
}

function aavdRenderList() {
  const a = avdState()
  const box = $('#aavdList')
  if (!box) return
  const rows = aavdVisible()
  if (!rows.length) {
    box.innerHTML = '<div class="empty-mini">这个类型下没有设备</div>'
    return
  }
  const head = `<div class="aavd-head">
      <span class="aavd-name">名称</span><span class="aavd-c">Play</span><span class="aavd-c">API</span>
      <span class="aavd-c">宽</span><span class="aavd-c">高</span><span class="aavd-c">DPI</span></div>`
  const body = rows
    .map(
      (d) => `<div class="aavd-row ${a.sel === d.id ? 'sel' : ''}" data-id="${esc(d.id)}" title="${esc(
        d.oem + ' · ' + (d.cpu || '') + (d.abi ? ' · ' + d.abi : '')
      )}">
        <span class="aavd-name">${esc(d.name)}</span>
        <span class="aavd-c">${d.play ? '<span class="aavd-play" title="推荐配 Google Play 镜像">▶</span>' : ''}</span>
        <span class="aavd-c">${esc(d.api || '')}${d.api ? '+' : ''}</span>
        <span class="aavd-c">${d.w || ''}</span>
        <span class="aavd-c">${d.h || ''}</span>
        <span class="aavd-c">${d.dpi ? d.dpi + ' dpi' : ''}</span>
      </div>`
    )
    .join('')
  box.innerHTML = head + body
}

/** 选完设备给个能直接用的默认名：Pixel_10_API_36 */
function aavdFillDefaults() {
  const a = avdState()
  const dev = a.rows.find((d) => d.id === a.sel)
  const nameEl = $('#aavdName')
  if (!dev || !nameEl) return
  const img = a.images.find((i) => i.pkg === ($('#aavdImage') ? $('#aavdImage').value : '')) || a.images[0]
  const apiNum = String((img && img.api) || dev.api || '').replace(/[^\d.]/g, '').split('.')[0]
  const base = dev.name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  nameEl.value = (base || 'AVD') + (apiNum ? '_API_' + apiNum : '')
  const ramEl = $('#aavdRam')
  if (ramEl && !ramEl.value) ramEl.value = '4096'
}

async function aavdCreate() {
  const a = avdState()
  if (!a.sel) return toast('先选一台设备', 'error')
  if (!a.images.length) return toast('本机没有 x86/x86_64 系统镜像，先用 Android Studio 的 SDK Manager 装一个', 'error')
  const dev = a.rows.find((d) => d.id === a.sel)
  const name = ($('#aavdName').value || '').trim()
  if (!name) return toast('给模拟器起个名字', 'error')
  const btn = $('#aavdCreate')
  setBusy(btn, true, '创建中')
  const adv = {}
  AVD_ADV.forEach((f) => {
    const el = document.getElementById(f.id)
    if (el) adv[f.id] = el.value
  })
  const r = await api.emu.create({
    name,
    display: dev ? dev.name : name,
    deviceId: a.sel,
    imagePath: $('#aavdImage').value,
    ram: $('#aavdRam').value,
    storageGb: $('#aavdStorage').value,
    cores: adv.aavdCores,
    heap: adv.aavdHeap,
    gpu: adv.aavdGpu,
    orientation: adv.aavdOrient,
    cameraBack: adv.aavdCamBack,
    cameraFront: adv.aavdCamFront,
    netSpeed: adv.aavdNetSpeed,
    netDelay: adv.aavdNetDelay,
    sdcardMb: adv.aavdSd,
    keyboard: adv.aavdKeyboard,
    deviceFrame: adv.aavdFrame,
    audioInput: adv.aavdAudio,
    gps: adv.aavdGps,
    battery: adv.aavdBattery,
    sensors: adv.aavdSensors,
    extra: ($('#aavdExtra') && $('#aavdExtra').value) || ''
  })
  setBusy(btn, false, '创建')
  if (!r.ok) return toast('创建失败：' + r.error, 'error')
  closeUtil()
  // 建完把额外参数和高级项清回默认，免得下一个 AVD 带着上一个的怪配置
  a.adv = {}
  a.advOpen = false
  a.extra = ''
  a.ram = ''
  a.storageGb = ''
  const ign = (r.data.ignoredExtra || []).length
  toast(
    ign ? '已创建 ' + r.data.name + '，' + ign + ' 行额外参数没写进去：' + r.data.ignoredExtra.join('、') : '已创建模拟器 ' + r.data.name,
    ign ? 'error' : 'success'
  )
  await emuLoad()
}

// ---- 标签条自适应：位置不够就把文字换成图标，永远保持单行
let tabFitTimer = 0
const TAB_DEVICE_MIN = 180 // 设备名至少留这么宽，再挤就换图标
function fitTabs() {
  const tabs = document.getElementById('tabs')
  if (!tabs) return
  const head = tabs.closest('.dev-head')
  if (!head) return
  const headCS = getComputedStyle(head)
  const padL = parseFloat(headCS.paddingLeft) || 0
  const padR = parseFloat(headCS.paddingRight) || 0
  const gap = parseFloat(headCS.columnGap || headCS.gap) || 18
  // 别用 dev-id 当前宽度反推：切到图标模式后它会撑开，会把自己锁死在图标模式
  const inner = head.clientWidth - padL - padR
  const avail = inner - gap - TAB_DEVICE_MIN
  if (avail <= 0) return
  // 先按文字模式量一次自然宽度（标签不换行 + 可横向滚动，scrollWidth 就是真实所需）
  const wasIcon = tabs.classList.contains('icon-only')
  if (wasIcon) tabs.classList.remove('icon-only')
  const need = tabs.scrollWidth + 2
  tabs.classList.toggle('icon-only', need > avail)
}

function switchTab(name) {
  state.tab = name
  $$('#tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name))
  $$('.pane').forEach((p) => p.classList.toggle('active', p.id === 'pane-' + name))
  fitTabs()
  if (!state.devices.length) showMainEmpty()
  api.settings.set('lastTab', name)
  if (name === 'apps') loadApps(false)
  if (name === 'files') {
    if (!state.fs.serial || state.fs.serial !== state.current) fsLoad('/sdcard')
    else renderFs()
    if (!state.lf.path) {
      lfPlacesGet().then((pl) => {
        if (pl.downloads || pl.home) lfLoad(pl.downloads || pl.home)
      })
    } else if (!state.lf.entries.length) {
      lfLoad(state.lf.path)
    } else {
      renderLf()
    }
  }
  if (name === 'perf') {
    renderPerf()
    if (state.current && !state.perf.running) perfStart()
    if (state.current && !state.perf.procsLoaded) {
      state.perf.procsLoaded = true
      loadProcs()
    }
  } else if (state.perf.running) {
    perfStop()
  }
  if (name === 'logcat') {
    const view = $('#logView')
    if (!view.childElementCount && state.log.raw.length) renderLog(true)
  }
  if (name === 'screen') loadShots()
  if (name === 'mirror') mirrorOnShow()
  else if (mirror.on) mirrorStop('切到别的页面了')
  if (name === 'tools') toolsOnShow()
  if (name === 'emus') emusOnShow()
  else emusOffShow()
  scEmbedNudge()
}

// ------------------------------------------------------------ 事件绑定

function bindUI() {
  $('#btnConnect').addEventListener('click', doConnect)
  $('#wHost').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doConnect()
  })
  $('#wPort').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doConnect()
  })
  $('#btnScan').addEventListener('click', doScan)
  $('#btnPairOpen').addEventListener('click', () => {
    $('#pairBox').classList.toggle('hidden')
    if (!$('#pPort').value) $('#pPort').focus()
  })
  $('#btnPair').addEventListener('click', doPair)
  $('#pCode').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doPair()
  })
  $('#autoReconnect').addEventListener('change', (e) => {
    for (const w of state.saved) api.wireless.touch(w.id, { autoReconnect: e.target.checked })
    toast(e.target.checked ? '启动时将自动重连已保存设备' : '已关闭启动自动重连')
  })

  // adb 的重启 / 选择都挪到设置面板里去了，侧栏不再放这两个按钮
  $$('#tabs .tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)))
  fitTabs()
  addEventListener('resize', () => {
    clearTimeout(tabFitTimer)
    tabFitTimer = setTimeout(() => {
      fitTabs()
      requestAnimationFrame(fitTabs)
    }, 120)
  })

  // 概览快捷操作
  $$('.quick-actions .btn').forEach((b) => {
    b.addEventListener('click', async () => {
      const act = b.dataset.act
      if (act === 'reload') return loadInfo()
      if (act === 'openapps') return switchTab('apps')
      if (act === 'screenshot') {
        switchTab('screen')
        return doScreenshot()
      }
      if (act === 'reboot') {
        const d = requireOnline()
        if (!d) return
        if (!confirm('确定重启这台手机？')) return
        await api.devices.reboot(d.serial, '')
        toast('重启命令已下发')
        return
      }
      if (act === 'reboot-recovery') {
        const d = requireOnline()
        if (!d) return
        if (!confirm('确定重启到 Recovery？')) return
        await api.devices.reboot(d.serial, 'recovery')
        toast('已下发重启到 Recovery')
        return
      }
      if (act === 'tcpip') {
        const d = requireOnline()
        if (!d) return
        if (d.wireless) return toast('这台已经是无线连接了')
        setBusy(b, true, '处理中')
        const r = await api.wireless.enableTcpip(d.serial, 5555)
        setBusy(b, false, '转无线调试')
        if (!r.ok) return toast('失败：' + r.error, 'error')
        if (!r.data.ip) return toast('已切到 5555 端口，但没读到手机 IP（确认手机连了 Wi-Fi）', 'error')
        toast('请在其它设备用 ' + r.data.target + ' 连接', 'success')
        $('#wHost').value = r.data.ip
        $('#wPort').value = '5555'
      }
    })
  })

  // 设备列表区域右键菜单：刷新 / 重启服务 / 诊断 / 复制序列号 / 折叠无线面板
  bindDeviceCardMenu()

  // 应用页
  $('#appSearch').addEventListener('input', (e) => {
    state.appQuery = e.target.value
    renderApps()
  })
  $$('#appFilter button').forEach((b) =>
    b.addEventListener('click', () => {
      $$('#appFilter button').forEach((x) => x.classList.remove('active'))
      b.classList.add('active')
      state.appFilter = b.dataset.f
      renderApps()
    })
  )
  $('#btnReloadApps').addEventListener('click', async () => {
    const btn = $('#btnReloadApps')
    if (btn.disabled) return
    setBusy(btn, true, '刷新中')
    await loadApps(true)
    setBusy(btn, false, '刷新')
  })
  $('#btnNames').addEventListener('click', () => fillNames())
  $('#btnBatch').addEventListener('click', () => toggleBatch())
  $('#batchCancel').addEventListener('click', () => toggleBatch(false))
  $('#batchAll').addEventListener('click', () => batchPickAll(false))
  $('#batchInv').addEventListener('click', () => batchPickAll(true))
  $('#batchExport').addEventListener('click', () => batchRun('export'))
  $('#batchUninstall').addEventListener('click', () => batchRun('uninstall'))
  $('#batchDisable').addEventListener('click', () => batchRun('disable'))
  $('#batchEnable').addEventListener('click', () => batchRun('enable'))
  $('#btnInstall').addEventListener('click', async () => {
    const d = requireOnline()
    if (!d) return
    const btn = $('#btnInstall')
    setBusy(btn, true, '安装中')
    const r = await api.apps.pickAndInstall(d.serial)
    setBusy(btn, false, '安装 APK')
    if (!r.ok) return toast('安装失败：' + r.error, 'error')
    if (r.data.canceled) return
    const res = r.data.results || []
    const okCount = res.filter((x) => x.ok).length
    toast(
      `安装结果：成功 ${okCount} / ${res.length}\n` + res.map((x) => `${x.ok ? '✔' : '✘'} ${x.file}`).join('\n'),
      okCount === res.length ? 'success' : 'error'
    )
    loadApps(true)
  })

  // 截图（按钮、滚轮缩放、拖动平移都在 bindShotViewer 里）
  bindShotViewer()

  // Logcat
  $('#btnLogStart').addEventListener('click', startLogcat)
  $('#btnLogStop').addEventListener('click', () => stopLogcat())
  $('#btnLogClear').addEventListener('click', async () => {
    state.log.raw = []
    $('#logView').innerHTML = ''
    if (state.current) await api.logcat.clear(state.current)
    $('#logStat').textContent = '已清空'
  })
  $('#btnLogExport').addEventListener('click', exportLog)
  $('#logPause').addEventListener('change', (e) => {
    state.log.paused = e.target.checked
    if (!state.log.paused) renderLog(true)
    else $('#logStat').textContent = `${state.log.raw.length} 行 · 已暂停`
  })
  $('#logLevel').addEventListener('change', (e) => {
    state.log.level = e.target.value
    renderLog(true)
  })
  $('#logTag').addEventListener('input', (e) => {
    state.log.tag = e.target.value.trim()
    renderLog(true)
  })
  $('#logKey').addEventListener('input', (e) => {
    state.log.keyword = e.target.value.trim()
    renderLog(true)
  })

  // 终端
  const runFromInput = () => {
    const v = $('#termInput').value
    if (!v.trim()) return
    $('#termInput').value = ''
    runTerm(v)
  }
  $('#btnTermRun').addEventListener('click', runFromInput)
  $('#termInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      runFromInput()
      return
    }
    if (e.key === 'ArrowUp') {
      if (termIdx > 0) {
        termIdx--
        $('#termInput').value = termHistory[termIdx] || ''
      }
      e.preventDefault()
    }
    if (e.key === 'ArrowDown') {
      if (termIdx < termHistory.length - 1) {
        termIdx++
        $('#termInput').value = termHistory[termIdx] || ''
      } else {
        termIdx = termHistory.length
        $('#termInput').value = ''
      }
      e.preventDefault()
    }
  })
  $$('.btn.chip[data-cmd]').forEach((b) =>
    b.addEventListener('click', () => {
      $('#termInput').value = b.dataset.cmd
      runFromInput()
    })
  )
  // 自定义快捷命令
  renderCustomCmds()
  const cmManage = $('#cmManage')
  if (cmManage) cmManage.addEventListener('click', openCmdManager)

  // 主进程通知
  api.misc.onNotify((n) => toast(n.text, n.type === 'error' ? 'error' : 'success'))
  // SDK 组件的下载进度
  api.sdk.onProgress(sdkOnProgress)
  // 新版安装包下载进度（设置抽屉关着也照收，重开时按 state.update 还原）
  api.app.onUpdateProgress((p) => {
    const u = state.update
    if (!p || !p.phase) return
    if (p.phase === 'meta') u.phase = 'meta'
    else if (p.phase === 'download') {
      u.phase = 'downloading'
      u.got = p.got || 0
      u.total = p.total || u.total
      u.pct = p.pct || 0
      if (p.version) u.latest = p.version
    } else if (p.phase === 'done') {
      u.phase = 'done'
      u.path = p.path || u.path
      u.name = p.name || u.name
      u.total = p.size || u.total
      u.latest = p.version || u.latest
      toast('新版已下载完成', 'success')
    } else if (p.phase === 'error') {
      u.phase = 'error'
      u.error = p.error || ''
    } else if (p.phase === 'cancel') u.phase = 'cancel'
    updRender()
  })
  api.wireless.onRetry((p) => {
    if (!p || !p.addr) return
    if (p.attempt) state.retry[p.addr] = { attempt: p.attempt }
    else delete state.retry[p.addr]
    renderSaved()
  })

  // 拖拽 APK 安装 + 应用详情抽屉
  bindFileDrop()
  bindFs()
  // 列表排序控件：应用 / 本机文件 / 手机文件
  bindSortCtl('appSort', 'appSort', () => renderApps())
  bindSortCtl('lfSort', 'lfSort', () => renderLf())
  bindSortCtl('fsSort', 'fsSort', () => renderFs())
  bindAsk()
  bindPerf()
  $('#drawerClose').addEventListener('click', closeDrawer)
  $('#drawerMask').addEventListener('click', closeDrawer)
  $('#utilClose').addEventListener('click', closeUtil)
  $('#utilMask').addEventListener('click', closeUtil)
  $('#btnSettings').addEventListener('click', openSettings)
  $('#btnDiag').addEventListener('click', openDiag)
  $('#btnCmdLog').addEventListener('click', openCmdLog)
  $('#btnHelp').addEventListener('click', openHelp)
  $('#btnHistory').addEventListener('click', openHistory)
  // scrcpy 下载进度：抽屉开着就实时刷新进度条
  api.scrcpy.onProgress((p) => {
    if (utilOpen() && $('#scProgress')) scShowProgress(p)
  })

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideMenu()
      if (drawerPkg) closeDrawer()
      if (utilOpen()) closeUtil()
      return
    }
    const ctrl = e.ctrlKey || e.metaKey
    if (e.key === 'F1') {
      e.preventDefault()
      openHelp()
      return
    }
    if (e.key === 'F5') {
      e.preventDefault()
      refreshCurrent()
      return
    }
    if (!ctrl) return
    if (e.key === 'k' || e.key === 'K') {
      e.preventDefault()
      openCmdLog()
      return
    }
    if (e.key === 'd' || e.key === 'D') {
      e.preventDefault()
      openDiag()
      return
    }
    if (e.key === ',') {
      e.preventDefault()
      openSettings()
      return
    }
    if (e.shiftKey && (e.key === 's' || e.key === 'S')) {
      e.preventDefault()
      switchTab('screen')
      doScreenshot()
      return
    }
    if (/^[1-9]$/.test(e.key)) {
      const tabs = ['overview', 'apps', 'files', 'mirror', 'perf', 'screen', 'logcat', 'term', 'tools']
      const name = tabs[Number(e.key) - 1]
      if (name) {
        e.preventDefault()
        switchTab(name)
      }
    }
  })

  // 日志流
  api.logcat.onData((p) => {
    if (p.serial !== state.current) return
    if (p.token != null && p.token !== state.log.token) return // 别的（旧）流的数据
    appendLog(p.text)
  })
  api.logcat.onExit((p) => {
    const st = state.log
    if (p.serial !== st.serial) return
    if (p.token != null && p.token !== st.token) return // 重启抓取时旧流的 close 会晚到
    if (st.pkg) {
      // 跟踪单个应用时，进程退出会让 logcat 一起结束：不当作停止，回等待态，pid 一变就重新挂上
      st.pid = ''
      st.exitCount = (st.exitCount || 0) + 1
      if (st.exitCount > 5) {
        st.exitCount = 0
        $('#logStat').textContent = `${st.raw.length} 行 · 日志流反复退出，已停止`
        toast('日志流反复退出，已停止（可重试或检查 adb）', 'error')
        stopLogcat(true)
        return
      }
      $('#logStat').textContent = `等待应用启动 · ${st.pkg}（进程已退出）`
      return
    }
    st.running = false
    $('#btnLogStart').disabled = false
    $('#btnLogStop').disabled = true
    $('#logStat').textContent = `${st.raw.length} 行 · 进程已退出${p.code ? ' (code ' + p.code + ')' : ''}`
  })

  // 设备变化
  api.devices.onChanged(onDevices)

  // 系统托盘命令：切换设备 / 打开设置
  if (api.tray) {
    api.tray.onSelectDevice((p) => {
      const serial = p && p.serial
      if (!serial) return
      const d = deviceBySerial(serial)
      if (d && d.state === 'device') selectDevice(serial)
      else toast('该设备当前不在线', 'error')
    })
    api.tray.onOpenSettings(() => {
      if (!utilOpen()) openSettings()
    })
  }

  bindMirror()
  bindTools()
  bindEmu()
}

// ------------------------------------------------------------ 启动

function refreshCurrent() {
  const active = (document.querySelector('.pane.active') || {}).id || ''
  if (active === 'pane-apps') return loadApps(true)
  if (active === 'pane-files') return fsLoad(state.fs.path)
  if (active === 'pane-perf') {
    loadProcs()
    loadCrashes()
    return
  }
  if (active === 'pane-overview') return loadInfo()
  if (active === 'pane-emus') return emuLoad()
  if (active === 'pane-screen') return loadShots()
  toast('已刷新')
}

async function boot() {
  bindUI()
  initWifiCard()
  if (api.apps.onNameProgress) {
    api.apps.onNameProgress((p) => {
      const f = state.nameFill
      if (!f.on || p.pkg !== f.cur) return
      f.detail = p.detail ? `${p.phase || ''} ${p.pct != null ? p.pct + '%' : ''} ${p.detail}`.trim() : p.phase || ''
      setAppTick()
    })
  }
  if (api.apps.onInstallProgress) api.apps.onInstallProgress((p) => showApkProgress(p))
  await loadNameCache()
  const r = await api.init()
  if (!r.ok) {
    toast('初始化失败：' + r.error, 'error')
    return
  }
  state.saved = r.data.wireless || []
  state.settings = r.data.settings || {}
  state.configFile = r.data.configFile || ''
  // 自定义快捷命令：settings 里存的是权威数据，取一份到 state 供终端页渲染
  state.customCmds = Array.isArray(state.settings.customCmds) ? state.settings.customCmds.slice() : []

  // 应用设置
  const s = state.settings
  $('#autoReconnect').checked = s.autoReconnect !== false
  // 模拟器：默认后台启动（不弹模拟器窗口、不弹命令行窗口）
  state.emu.headless = s.emuHeadless !== false
  if ($('#emuHeadless')) $('#emuHeadless').checked = state.emu.headless
  state.appFilter = s.defaultAppFilter || 'third'
  $$('#appFilter button').forEach((b) => b.classList.toggle('active', b.dataset.f === state.appFilter))
  state.perf.interval = Number(s.perfInterval) || 2000
  $('#perfInterval').value = String(state.perf.interval)

  renderAdb(r.data.version)
  // 标题下的版本号跟 package.json 走，别再写死在 HTML 里
  api.app.version().then((v) => {
    if (v.ok && $('#brandSub')) $('#brandSub').textContent = 'v' + v.data.version + ' · 模拟器 · 投屏'
  })
  renderSaved()
  startLatencyPoll()
  const list = await api.devices.list()
  if (list.ok) onDevices(list.data)
  if (s.lastTab && s.lastTab !== 'overview') setTimeout(() => switchTab(s.lastTab), 300)
}

boot()
