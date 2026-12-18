'use strict'

// Windows 系统托盘：右键菜单列出当前已连接设备（可切换），另有显示窗口 / 设置 / 退出。
// 关闭窗口默认隐藏到托盘；只有走「退出」或 before-quit 才真正销毁托盘并结束进程。

const path = require('path')
const fs = require('fs')
const { Tray, Menu, nativeImage } = require('electron')

let tray = null

// 由 index.js 注入的回调
let hooks = {
  devices: () => [],
  current: () => '',
  onShow: () => {},
  onSettings: () => {},
  onQuit: () => {},
  onSelectDevice: () => {}
}

function trayIcon() {
  const cands = []
  if (process.resourcesPath) {
    cands.push(path.join(process.resourcesPath, 'icon.ico')) // Windows 托盘用 ico 更清晰
    cands.push(path.join(process.resourcesPath, 'icon.png'))
  }
  cands.push(path.join(__dirname, '..', '..', 'resources', 'icon.ico'))
  cands.push(path.join(__dirname, '..', '..', 'resources', 'icon.png'))
  for (const p of cands) {
    try {
      if (fs.existsSync(p)) {
        const img = nativeImage.createFromPath(p)
        if (!img.isEmpty()) return img
      }
    } catch {
      /* ignore */
    }
  }
  return nativeImage.createEmpty()
}

function deviceLabel(d, cur) {
  const name = d.model || d.serial
  const state = d.state === 'device' ? '在线' : d.state === 'offline' ? '离线' : d.state || ''
  const kind = d.wireless ? '无线' : 'USB'
  return `${name === d.serial ? d.serial : `${name} · ${d.serial}`}  [${kind} · ${state}]${d.serial === cur ? '  ●' : ''}`
}

function buildMenu() {
  const devices = (hooks.devices && hooks.devices()) || []
  const cur = (hooks.current && hooks.current()) || ''
  const usable = devices.filter((d) => d && d.state === 'device')

  const tpl = []
  tpl.push({ label: 'ADB 手机管家', enabled: false })
  tpl.push({ type: 'separator' })
  tpl.push({ label: '已连接设备', enabled: false })

  if (usable.length) {
    for (const d of usable) {
      const serial = d.serial
      tpl.push({
        label: deviceLabel(d, cur),
        type: 'radio',
        checked: serial === cur,
        click: () => {
          try {
            hooks.onSelectDevice && hooks.onSelectDevice(serial)
          } catch {
            /* ignore */
          }
        }
      })
    }
  } else {
    tpl.push({ label: '（暂无在线设备）', enabled: false })
  }

  tpl.push({ type: 'separator' })
  tpl.push({ label: '显示窗口', click: () => hooks.onShow && hooks.onShow() })
  tpl.push({ label: '设置', click: () => hooks.onSettings && hooks.onSettings() })
  tpl.push({ type: 'separator' })
  tpl.push({ label: '退出', click: () => hooks.onQuit && hooks.onQuit() })

  return Menu.buildFromTemplate(tpl)
}

function refreshMenu() {
  if (tray && !tray.isDestroyed()) {
    try {
      tray.setContextMenu(buildMenu())
    } catch {
      /* ignore */
    }
  }
}

function create(opts) {
  hooks = Object.assign({}, hooks, opts || {})
  if (tray && !tray.isDestroyed()) return tray

  tray = new Tray(trayIcon())
  tray.setToolTip('ADB 手机管家')
  // 只在 setContextMenu 里挂菜单（由轮询/切换设备时的 refreshMenu 刷新）。
  // 不再额外监听 right-click 手动 popUp，否则 Windows 上右键会弹出两次。
  refreshMenu()

  // 双击托盘图标显示窗口
  tray.on('double-click', () => {
    try {
      hooks.onShow && hooks.onShow()
    } catch {
      /* ignore */
    }
  })
  return tray
}

function destroy() {
  if (tray) {
    try {
      tray.destroy()
    } catch {
      /* ignore */
    }
    tray = null
  }
}

module.exports = {
  create,
  destroy,
  refreshMenu
}
