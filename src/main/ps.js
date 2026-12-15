'use strict'

// Windows PowerShell 的绝对路径兜底。
// 直接 spawn('powershell') 依赖 PATH；PATH 被裁剪（部分启动器、精简环境、沙箱）时会 ENOENT，
// 而 spawn 的 ENOENT 是异步 error 事件，不监听就会变成未捕获异常，整个主进程直接弹框退出。
// 这里优先取系统目录下的真身，取不到再退回 PATH。

const fs = require('fs')
const path = require('path')

function psExe() {
  if (process.platform !== 'win32') return 'powershell'
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const cands = [
    path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    // 32 位进程跑在 64 位系统上时 System32 被重定向，Sysnative 才是真身
    path.join(root, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  ]
  for (const c of cands) {
    try {
      if (fs.existsSync(c)) return c
    } catch {
      /* ignore */
    }
  }
  return 'powershell'
}

module.exports = { psExe }
