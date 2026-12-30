'use strict'

// Tauri 兼容层：把渲染层原来用的 window.api（Electron preload 形状）原样重建，
// 底下统一走一条 invoke('adbm', { channel, args })，事件走 'adbm:event' 单播再分发。
// 这样 app.js 一行都不用改（除拖拽与本地图片 URL 两处小适配）。

const T = window.__TAURI__
const core = T.core
const asset = (p) => {
  if (!p) return ''
  try {
    return T.core.convertFileSrc(String(p))
  } catch {
    return ''
  }
}

const invoke = (channel, ...args) => core.invoke('adbm', { channel, args })

// ------------------------------------------------------------ 事件分发
const listeners = new Map()
function on(channel, cb) {
  if (typeof cb !== 'function') return () => {}
  const list = listeners.get(channel) || []
  list.push(cb)
  listeners.set(channel, list)
  return () => {
    const cur = listeners.get(channel) || []
    const i = cur.indexOf(cb)
    if (i >= 0) cur.splice(i, 1)
  }
}
T.event.listen('adbm:event', (e) => {
  const payload = e && e.payload ? e.payload : {}
  const list = listeners.get(payload.channel)
  if (!list || !list.length) return
  for (const cb of list.slice()) {
    try {
      cb(payload.payload)
    } catch (err) {
      console.error('[event]', payload.channel, err)
    }
  }
})

// ------------------------------------------------------------ 原生拖拽（Tauri 拦截了 DOM drop）
function wireDragDrop() {
  const wv = T.webview && T.webview.getCurrentWebview ? T.webview.getCurrentWebview() : null
  if (!wv || !wv.onDragDropEvent) return
  let entered = false
  const cssPoint = () => {
    const dpr = window.devicePixelRatio || 1
    return { dpr }
  }
  const synth = (type, x, y) => {
    const el = document.elementFromPoint(x, y) || document.body
    const ev = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(ev, 'dataTransfer', {
      value: {
        types: ['Files'],
        files: [],
        dropEffect: 'copy',
        effectAllowed: 'copy',
        getData: () => ''
      }
    })
    Object.defineProperty(ev, 'clientX', { value: x })
    Object.defineProperty(ev, 'clientY', { value: y })
    el.dispatchEvent(ev)
  }
  wv.onDragDropEvent((e) => {
    const p = (e && e.payload) || {}
    const { dpr } = cssPoint()
    const pos = p.position || {}
    const x = (pos.x || 0) / dpr
    const y = (pos.y || 0) / dpr
    if (p.type === 'over') {
      if (!entered) {
        entered = true
        synth('dragenter', x, y)
      }
      synth('dragover', x, y)
      return
    }
    if (p.type === 'drop') {
      entered = false
      window.__adbm = window.__adbm || {}
      window.__adbm.pendingDropPaths = Array.isArray(p.paths) ? p.paths : []
      synth('drop', x, y)
      // 让可能晚到的异步读取也拿得到（读到就消费掉）
      setTimeout(() => {
        if (window.__adbm) window.__adbm.pendingDropPaths = []
      }, 2000)
      return
    }
    if (p.type === 'leave') {
      entered = false
      const ev = new Event('dragleave', { bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files: [], getData: () => '' } })
      document.body.dispatchEvent(ev)
    }
  })
}

// ------------------------------------------------------------ 返回体裁整
const withAsset = (data) => {
  if (data && typeof data === 'object' && data.icon) data.icon = asset(data.icon)
  return data
}

window.api = {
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
    names: (serial, pkg, vc) => invoke('apps:names', serial, pkg, vc).then((r) => (r.ok ? { ...r, data: withAsset(r.data) } : r)),
    namesCache: () =>
      invoke('apps:namesCache').then((r) => {
        if (!r.ok || !r.data) return r
        const out = {}
        for (const k of Object.keys(r.data)) out[k] = withAsset(r.data[k])
        return { ...r, data: out }
      }),
    namesClear: () => invoke('apps:namesClear'),
    aaptInfo: () => invoke('apps:aaptInfo'),
    onNameProgress: (cb) => on('appmeta:progress', cb),
    onInstallProgress: (cb) => on('app:apkInstallProgress', cb)
  },

  // 原生拖拽的路径由 api.js 自己接管，这里保持同名接口不炸老代码
  files: {
    pathOf: () => ''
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
    capture: (serial) =>
      invoke('screen:capture', serial).then((r) => {
        if (r.ok && r.data && r.data.path) r.data.asset = asset(r.data.path)
        return r
      }),
    openFolder: () => invoke('screen:openFolder'),
    listShots: () =>
      invoke('screen:listShots').then((r) => {
        if (r.ok && r.data && Array.isArray(r.data.files)) {
          r.data.files = r.data.files.map((f) => ({ ...f, asset: asset(f.path) }))
        }
        return r
      }),
    deleteShot: (file) => invoke('screen:deleteShot', file),
    offTimeout: (serial, ms) => invoke('screen:offTimeout', serial, ms)
  },

  mirror: {
    size: (serial) => invoke('mirror:size', serial),
    frame: (serial) =>
      invoke('mirror:frame', serial).then((r) => {
        if (r.ok && r.data) {
          if (r.data.path) r.data.asset = asset(r.data.path)
          if (r.data.url && String(r.data.url).startsWith('file:')) r.data.url = asset(r.data.path)
        }
        return r
      }),
    tap: (serial, x, y) => invoke('mirror:tap', serial, x, y),
    swipe: (serial, p) => invoke('mirror:swipe', serial, p),
    key: (serial, key) => invoke('mirror:key', serial, key),
    text: (serial, text) => invoke('mirror:text', serial, text),
    scrcpyLaunch: (serial, opts) => invoke('mirror:scrcpyLaunch', serial, opts)
  },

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
    setZoom: (percent) => invoke('scrcpy:setZoom', percent),
    embedShow: () => invoke('scrcpy:embedShow'),
    embedHide: () => invoke('scrcpy:embedHide')
  },

  rec: {
    start: (serial, opts) => invoke('rec:start', serial, opts),
    stop: (serial) => invoke('rec:stop', serial),
    status: (serial) => invoke('rec:status', serial)
  },

  monkey: {
    run: (serial, opts) => invoke('test:monkey', serial, opts),
    stop: (serial) => invoke('test:monkeyStop', serial)
  },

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
    residue: {
      probe: (serial) => invoke('emu:residue:probe', serial),
      close: (serial) => invoke('emu:residue:close', serial),
      disconnect: (serial) => invoke('emu:residue:disconnect', serial),
      forceKill: (serial) => invoke('emu:residue:forceKill', serial),
      dupProbe: (serial) => invoke('emu:residue:dupProbe', serial),
      dupDisconnect: (serial) => invoke('emu:residue:dupDisconnect', serial)
    }
  },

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

  hotkey: {
    defs: () => invoke('hotkey:defs'),
    setEnabled: (v) => invoke('hotkey:setEnabled', v),
    setBinding: (action, acc) => invoke('hotkey:setBinding', action, acc),
    reset: () => invoke('hotkey:reset')
  },

  cmd: {
    list: () => invoke('cmd:list'),
    save: (list) => invoke('cmd:save', list),
    exec: (serial, scope, cmd) => invoke('cmd:exec', serial, scope, cmd)
  },

  port: {
    list: (serial, kind) => invoke('port:list', serial, kind),
    change: (serial, kind, action, local, remote) => invoke('port:change', serial, kind, action, local, remote)
  },

  misc: {
    openPath: (p) => invoke('shell:openPath', p),
    showItem: (p) => invoke('shell:showItem', p),
    openExternal: (url) => invoke('shell:openExternal', url),
    saveText: (payload) => invoke('file:saveText', payload),
    onNotify: (cb) => on('notify', cb)
  },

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
}

wireDragDrop()
