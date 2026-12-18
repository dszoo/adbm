'use strict'

// 全局快捷键：即使窗口隐藏到托盘、没有焦点也能触发。
// 动作由 index.js 注入；绑定与开关存 store.settings，改动即时重新注册。
const { globalShortcut } = require('electron')
const store = require('./store')

const DEFINITIONS = [
  { key: 'show', label: '显示 / 隐藏窗口', def: 'CommandOrControl+Alt+H' },
  { key: 'capture', label: '一键截图', def: 'CommandOrControl+Alt+S' },
  { key: 'refresh', label: '刷新设备', def: 'CommandOrControl+Alt+R' }
]
const DEF_MAP = Object.fromEntries(DEFINITIONS.map((d) => [d.key, d.def]))

let handlers = {}
let registered = []

function enabled() {
  return store.get().settings.hotkeysEnabled !== false
}

function bindings() {
  const saved = store.get().settings.hotkeys || {}
  const out = {}
  for (const d of DEFINITIONS) out[d.key] = saved[d.key] || d.def
  return out
}

// Electron 的 register 在快捷键被占用或格式非法时返回 false，不抛异常
function unregisterAll() {
  for (const acc of registered) {
    try {
      globalShortcut.unregister(acc)
    } catch {
      /* ignore */
    }
  }
  registered = []
}

function apply() {
  unregisterAll()
  const conflicts = []
  if (!enabled()) return { ok: true, conflicts }
  const b = bindings()
  for (const d of DEFINITIONS) {
    const acc = b[d.key]
    const fn = handlers[d.key]
    if (!acc || typeof fn !== 'function') continue
    let ok = false
    try {
      ok = globalShortcut.register(acc, () => {
        try {
          fn()
        } catch (e) {
          console.warn('[hotkey] 动作执行失败：', d.key, e && e.message)
        }
      })
    } catch (e) {
      ok = false
    }
    if (ok) registered.push(acc)
    else conflicts.push({ action: d.key, accelerator: acc })
  }
  return { ok: true, conflicts }
}

function setHandlers(h) {
  handlers = { ...handlers, ...(h || {}) }
}

function start() {
  return apply()
}

function stop() {
  unregisterAll()
}

module.exports = {
  start,
  stop,
  apply,
  setHandlers,
  enabled,
  bindings,
  definitions: () => DEFINITIONS.map((d) => ({ ...d })),
  defaults: () => ({ ...DEF_MAP })
}
