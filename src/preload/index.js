'use strict'

const { contextBridge, ipcRenderer, webUtils } = require('electron')

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args)

function on(channel, cb) {
  const listener = (_event, payload) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('api', {
  init: () => invoke('app:init'),

  adb: {
    restart: () => invoke('adb:restart'),
    version: () => invoke('adb:version'),
    pickPath: () => invoke('adb:pickPath'),
    resetPath: () => invoke('adb:resetPath')
  },

  devices: {
    list: () => invoke('devices:list'),
    info: (serial) => invoke('device:info', serial),
    reboot: (serial, mode) => invoke('device:reboot', serial, mode),
    latency: (serial) => invoke('device:latency', serial),
    onChanged: (cb) => on('devices:changed', cb)
  },

  wireless: {
    scan: () => invoke('wireless:scan'),
    pair: (payload) => invoke('wireless:pair', payload),
    connect: (payload) => invoke('wireless:connect', payload),
    disconnect: (payload) => invoke('wireless:disconnect', payload),
    enableTcpip: (serial, port) => invoke('wireless:enableTcpip', serial, port),
    list: () => invoke('wireless:list'),
    save: (entry) => invoke('wireless:save', entry),
    remove: (id) => invoke('wireless:remove', id),
    touch: (id, patch) => invoke('wireless:touch', id, patch),
    label: (id, patch) => invoke('wireless:label', id, patch),
    history: () => invoke('wireless:history'),
    clearHistory: () => invoke('wireless:clearHistory'),
    onRetry: (cb) => on('retry:state', cb)
  },

  settings: {
    get: () => invoke('settings:get'),
    set: (key, value) => invoke('settings:set', key, value)
  },

  diag: {
    run: () => invoke('diag:run'),
    log: () => invoke('diag:log'),
    logClear: () => invoke('diag:logClear'),
    replay: (id) => invoke('diag:replay', id)
  },

  apps: {
    list: (serial) => invoke('apps:list', serial),
    meta: (serial) => invoke('apps:meta', serial),
    detail: (serial, pkg) => invoke('apps:detail', serial, pkg),
    pickAndInstall: (serial) => invoke('apps:pickAndInstall', serial),
    install: (serial, files, opts) => invoke('apps:install', serial, files, opts),
    action: (serial, pkg, action) => invoke('apps:action', serial, pkg, action),
    exportApk: (serial, pkg) => invoke('apps:export', serial, pkg),
    names: (serial, pkg, vc) => invoke('apps:names', serial, pkg, vc),
    namesCache: () => invoke('apps:namesCache'),
    namesClear: () => invoke('apps:namesClear'),
    aaptInfo: () => invoke('apps:aaptInfo'),
    onNameProgress: (cb) => on('appmeta:progress', cb),
    onInstallProgress: (cb) => on('app:apkInstallProgress', cb)
  },

  // 拖拽进来的文件拿到真实本地路径（Electron 32+ 已移除 File.path）
  files: {
    pathOf: (file) => {
      try {
        return webUtils.getPathForFile(file) || ''
      } catch {
        return ''
      }
    }
  },

  fs: {
    list: (serial, remote) => invoke('file:list', serial, remote),
    mkdir: (serial, remote) => invoke('file:mkdir', serial, remote),
    rename: (serial, from, to) => invoke('file:rename', serial, from, to),
    remove: (serial, paths) => invoke('file:delete', serial, paths),
    pull: (serial, items, localDir) => invoke('file:pull', serial, items, localDir),
    push: (serial, locals, remoteDir) => invoke('file:push', serial, locals, remoteDir),
    pickUploads: () => invoke('file:pickUploads'),
    pickDir: () => invoke('file:pickDir'),
    openLocal: (p) => invoke('file:openLocal', p),
    du: (serial, remote) => invoke('file:du', serial, remote),
    stat: (serial, remote) => invoke('file:stat', serial, remote)
  },

  // 传输队列（上传/下载统一走这里，带进度）
  xf: {
    list: () => invoke('xf:list'),
    push: (serial, locals, remoteDir) => invoke('xf:push', serial, locals, remoteDir),
    pull: (serial, items, localDir) => invoke('xf:pull', serial, items, localDir),
    cancel: (id) => invoke('xf:cancel', id),
    retry: (id) => invoke('xf:retry', id),
    remove: (id) => invoke('xf:remove', id),
    clearDone: () => invoke('xf:clearDone'),
    clearAll: () => invoke('xf:clearAll'),
    onUpdate: (cb) => on('xf:update', cb)
  },

  // 本机文件（文件页左半边）
  lf: {
    home: () => invoke('lf:home'),
    list: (dir) => invoke('lf:list', dir),
    mkdir: (dir) => invoke('lf:mkdir', dir),
    reveal: (p) => invoke('lf:reveal', p),
    open: (p) => invoke('lf:open', p),
    thumb: (p) => invoke('lf:thumb', p),
    remove: (paths) => invoke('lf:delete', paths)
  },

  perf: {
    sample: (serial) => invoke('perf:sample', serial),
    procs: (serial, limit) => invoke('perf:procs', serial, limit),
    crashes: (serial) => invoke('perf:crashes', serial),
    anrs: (serial) => invoke('perf:anrs', serial),
    gfxReset: (serial, pkg) => invoke('perf:gfxReset', serial, pkg),
    gfx: (serial, pkg) => invoke('perf:gfx', serial, pkg),
    appProc: (serial, pkg) => invoke('perf:appProc', serial, pkg),
    coldStart: (serial, pkg) => invoke('perf:coldStart', serial, pkg),
    kill: (serial, pkg) => invoke('perf:kill', serial, pkg),
    report: (serial) => invoke('perf:report', serial)
  },

  screen: {
    capture: (serial) => invoke('screen:capture', serial),
    openFolder: () => invoke('screen:openFolder'),
    listShots: () => invoke('screen:listShots'),
    deleteShot: (file) => invoke('screen:deleteShot', file),
    offTimeout: (serial, ms) => invoke('screen:offTimeout', serial, ms)
  },

  // 投屏（截图流 + 输入注入；可选 scrcpy 高帧率）
  mirror: {
    size: (serial) => invoke('mirror:size', serial),
    frame: (serial) => invoke('mirror:frame', serial),
    tap: (serial, x, y) => invoke('mirror:tap', serial, x, y),
    swipe: (serial, p) => invoke('mirror:swipe', serial, p),
    key: (serial, key) => invoke('mirror:key', serial, key),
    text: (serial, text) => invoke('mirror:text', serial, text),
    scrcpyLaunch: (serial, opts) => invoke('mirror:scrcpyLaunch', serial, opts)
  },

  // scrcpy 管理（定位 / 下载 / 参数）
  scrcpy: {
    info: () => invoke('scrcpy:info'),
    pick: () => invoke('scrcpy:pick'),
    resetPath: () => invoke('scrcpy:resetPath'),
    openDir: () => invoke('scrcpy:openDir'),
    download: () => invoke('scrcpy:download'),
    cancel: () => invoke('scrcpy:cancel'),
    remove: () => invoke('scrcpy:remove'),
    saveOpts: (patch) => invoke('scrcpy:saveOpts', patch),
    onProgress: (cb) => on('scrcpy:progress', cb),
    onStats: (cb) => on('scrcpy:stats', cb),
    stop: () => invoke('scrcpy:stop'),
    running: () => invoke('scrcpy:running'),
    embed: (payload) => invoke('scrcpy:embed', payload),
    embedRect: (rect, scale) => invoke('scrcpy:embedRect', rect, scale),
    embedShow: () => invoke('scrcpy:embedShow'),
    embedHide: () => invoke('scrcpy:embedHide')
  },

  // 录屏
  rec: {
    start: (serial, opts) => invoke('rec:start', serial, opts),
    stop: (serial) => invoke('rec:stop', serial),
    status: (serial) => invoke('rec:status', serial)
  },

  // Monkey 压测
  monkey: {
    run: (serial, opts) => invoke('test:monkey', serial, opts),
    stop: (serial) => invoke('test:monkeyStop', serial)
  },

  // P2 工具
  ui: {
    dump: (serial) => invoke('ui:dump', serial)
  },
  store: {
    top: (serial, dir, limit) => invoke('store:top', serial, dir, limit)
  },
  batt: {
    detail: (serial) => invoke('batt:detail', serial)
  },
  toggles: {
    get: (serial) => invoke('toggles:get', serial),
    set: (serial, key, on) => invoke('toggles:set', serial, key, on)
  },
  preview: {
    file: (serial, remote) => invoke('file:preview', serial, remote)
  },
  report: {
    html: (serial) => invoke('report:html', serial),
    csv: (serial) => invoke('report:csv', serial)
  },

  // 模拟器（AVD）：选 SDK 目录 → 自动发现本地 AVD → 启动 / 停止 / 删除
  emu: {
    info: () => invoke('emu:info'),
    pickSdk: () => invoke('emu:pickSdk'),
    setSdk: (p) => invoke('emu:setSdk', p),
    list: () => invoke('emu:list'),
    detail: (name) => invoke('emu:detail', name),
    start: (name, opts) => invoke('emu:start', name, opts),
    stop: (name) => invoke('emu:stop', name),
    remove: (name) => invoke('emu:remove', name),
    saveConfig: (name, patch) => invoke('emu:saveConfig', name, patch),
    reveal: (name) => invoke('emu:reveal', name),
    devices: () => invoke('emu:devices'),
    images: () => invoke('emu:images'),
    create: (opts) => invoke('emu:create', opts),
    openSdk: () => invoke('emu:openSdk'),
    // 顽固模拟器残留：探测 / 优雅关闭 / 断开 adb / 强制结束进程
    residue: {
      probe: (serial) => invoke('emu:residue:probe', serial),
      close: (serial) => invoke('emu:residue:close', serial),
      disconnect: (serial) => invoke('emu:residue:disconnect', serial),
      forceKill: (serial) => invoke('emu:residue:forceKill', serial),
      // 重复 mDNS 连接：只断带编号的那条，保留同名主连接
      dupProbe: (serial) => invoke('emu:residue:dupProbe', serial),
      dupDisconnect: (serial) => invoke('emu:residue:dupDisconnect', serial)
    }
  },

  // SDK 组件（自建：直连 Google 仓库清单下载，不走 sdkmanager）
  sdk: {
    catalog: (opts) => invoke('sdk:catalog', opts),
    install: (pkgPath) => invoke('sdk:install', pkgPath),
    cancel: () => invoke('sdk:cancel'),
    onProgress: (cb) => on('sdk:progress', cb)
  },

  logcat: {
    start: (serial, opts) => invoke('logcat:start', serial, opts),
    stop: (serial) => invoke('logcat:stop', serial),
    clear: (serial) => invoke('logcat:clear', serial),
    pidOf: (serial, pkg) => invoke('logcat:pidOf', serial, pkg),
    onData: (cb) => on('logcat:data', cb),
    onExit: (cb) => on('logcat:exit', cb)
  },

  term: {
    exec: (serial, cmd) => invoke('term:exec', serial, cmd)
  },

  // 全局快捷键
  hotkey: {
    defs: () => invoke('hotkey:defs'),
    setEnabled: (v) => invoke('hotkey:setEnabled', v),
    setBinding: (action, accelerator) => invoke('hotkey:setBinding', action, accelerator),
    reset: () => invoke('hotkey:reset')
  },

  // 自定义快捷命令（终端页）
  cmd: {
    list: () => invoke('cmd:list'),
    save: (list) => invoke('cmd:save', list),
    exec: (serial, scope, cmd) => invoke('cmd:exec', serial, scope, cmd)
  },

  // 端口转发管理
  port: {
    list: (serial, kind) => invoke('port:list', serial, kind),
    change: (serial, kind, action, local, remote) =>
      invoke('port:change', serial, kind, action, local, remote)
  },

  misc: {
    openPath: (p) => invoke('shell:openPath', p),
    showItem: (p) => invoke('shell:showItem', p),
    openExternal: (url) => invoke('shell:openExternal', url),
    saveText: (payload) => invoke('file:saveText', payload),
    onNotify: (cb) => on('notify', cb)
  },

  // 系统托盘：主进程发来命令；setCurrent 回写当前选中设备供菜单打勾
  tray: {
    setCurrent: (serial) => invoke('tray:setCurrent', serial),
    setEnabled: (enabled) => invoke('tray:setEnabled', enabled),
    onSelectDevice: (cb) => on('tray:selectDevice', cb),
    onOpenSettings: (cb) => on('tray:openSettings', cb)
  },

  app: {
    version: () => invoke('app:version'),
    checkUpdate: () => invoke('app:checkUpdate'),
    updateDownload: (kind) => invoke('app:updateDownload', kind),
    updateCancel: () => invoke('app:updateCancel'),
    updateInstall: (file) => invoke('app:updateInstall', file),
    updateApply: (file) => invoke('app:updateApply', file),
    updateReveal: (file) => invoke('app:updateReveal', file),
    openDownloadDir: () => invoke('app:openDownloadDir'),
    onUpdateProgress: (cb) => on('app:updateProgress', cb)
  }
})
