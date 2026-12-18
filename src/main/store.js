'use strict'

const fs = require('fs')
const path = require('path')
const { app } = require('electron')

let file = null
let data = {
  adbPath: '',
  wireless: [],
  history: [],
  settings: {
    autoReconnect: true,
    logcatBuffer: 3000,
    shotDir: '',
    uploadDir: '/sdcard/Download',
    defaultAppFilter: 'third',
    perfInterval: 2000,
    trayEnabled: true,
    hotkeysEnabled: true,
    hotkeys: {},
    customCmds: [],
    lastTab: 'overview'
  }
}

function load() {
  file = path.join(app.getPath('userData'), 'settings.json')
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      data = {
        ...data,
        ...raw,
        settings: { ...data.settings, ...(raw.settings || {}) }
      }
    }
  } catch {
    /* 配置损坏就用默认值 */
  }
  if (!Array.isArray(data.wireless)) data.wireless = []
  if (!Array.isArray(data.history)) data.history = []
  return data
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
  } catch {
    /* ignore */
  }
}

function get() {
  return data
}

function getFile() {
  return file
}

// ---- 无线设备记录 ----

function listWireless() {
  return data.wireless
}

function upsertWireless(entry) {
  const host = String(entry.host || '').trim()
  const port = String(entry.port || '').trim()
  if (!host || !port) throw new Error('主机和端口不能为空')
  const id = `${host}:${port}`
  const exist = data.wireless.find((w) => w.id === id)
  if (exist) {
    Object.assign(exist, entry, { id, host, port })
  } else {
    data.wireless.push({
      id,
      host,
      port,
      label: entry.label || '',
      autoReconnect: entry.autoReconnect !== false,
      lastConnected: entry.lastConnected || 0,
      pairPort: entry.pairPort || '',
      createdAt: Date.now()
    })
  }
  data.wireless.sort((a, b) => (b.lastConnected || 0) - (a.lastConnected || 0))
  save()
  return data.wireless
}

function removeWireless(id) {
  data.wireless = data.wireless.filter((w) => w.id !== id)
  save()
  return data.wireless
}

function touchWireless(id, patch = {}) {
  const w = data.wireless.find((x) => x.id === id)
  if (w) {
    Object.assign(w, patch)
    save()
  }
  return data.wireless
}

function setSetting(key, value) {
  data.settings[key] = value
  save()
  return data.settings
}

// ---- 连接历史（成功/失败都记，用来归类失败原因） ----

function addHistory(entry) {
  const item = {
    ts: entry.ts || Date.now(),
    target: entry.target || '',
    host: entry.host || '',
    port: entry.port || '',
    success: !!entry.success,
    reason: entry.reason || '',
    label: entry.label || ''
  }
  data.history.unshift(item)
  if (data.history.length > 80) data.history.length = 80
  const w = data.wireless.find((x) => x.host === item.host && String(x.port) === String(item.port))
  if (w) {
    if (item.success) {
      w.lastConnected = item.ts
      w.lastError = ''
      w.okCount = (w.okCount || 0) + 1
    } else {
      w.lastError = item.reason
      w.failCount = (w.failCount || 0) + 1
    }
  }
  save()
  return data.history
}

function listHistory() {
  return data.history
}

function clearHistory() {
  data.history = []
  save()
  return data.history
}

/** 别名 / 分组（按 host:port 找） */
function labelWireless(id, patch) {
  const w = data.wireless.find((x) => x.id === id)
  if (!w) return data.wireless
  if ('label' in patch) w.label = String(patch.label || '').trim()
  if ('group' in patch) w.group = String(patch.group || '').trim()
  save()
  return data.wireless
}

function setAdbPath(p) {
  data.adbPath = p || ''
  save()
}

module.exports = {
  load,
  save,
  get,
  getFile,
  listWireless,
  upsertWireless,
  removeWireless,
  touchWireless,
  labelWireless,
  addHistory,
  listHistory,
  clearHistory,
  setSetting,
  setAdbPath
}
