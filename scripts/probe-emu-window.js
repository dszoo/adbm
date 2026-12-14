// 排查「启动模拟器仍弹命令行窗口」：用几种拉起方式各试一次，看哪种没有可见窗口。
//   node scripts\probe-emu-window.js attach     不 detached + windowsHide（CREATE_NO_WINDOW）
//   node scripts\probe-emu-window.js detached   detached + windowsHide（当前实现）
//   node scripts\probe-emu-window.js vbs        WScript.Shell.Run(..., 0, False) 隐藏窗口
//   node scripts\probe-emu-window.js ps         PowerShell Start-Process -WindowStyle Hidden
// 跑完由外部 PowerShell 检查 Get-Process 的 MainWindowTitle 是否为空。
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const emu = require('../src/main/emulator')

const mode = process.argv[2] || 'attach'
const avd = process.argv[3] || 'Pixel_6'
const exe = emu.emulatorExe()
const args = ['-avd', avd, '-no-window']
const env = { ...process.env, ANDROID_SDK_ROOT: emu.sdkPath() }
console.log('mode=' + mode + ' exe=' + exe)

if (mode === 'vbs') {
  const cmd = '"' + exe + '" ' + args.join(' ')
  const vbs = path.join(os.tmpdir(), 'adbtool-emu-hidden.vbs')
  fs.writeFileSync(vbs, 'CreateObject("WScript.Shell").Run "' + cmd.replace(/"/g, '""') + '", 0, False\r\n', 'ascii')
  const c = spawn('cscript.exe', ['//nologo', vbs], { windowsHide: true, stdio: 'ignore', env })
  c.unref()
  console.log('cscript pid=' + c.pid)
} else if (mode === 'conhost') {
  // Win10 1809+ 的 conhost --headless：给控制台程序一个没有窗口的宿主，子进程继承它
  const c = spawn('conhost.exe', ['--headless', exe, ...args], {
    cwd: path.dirname(exe),
    windowsHide: true,
    stdio: 'ignore',
    env
  })
  c.unref()
  console.log('conhost pid=' + c.pid)
} else if (mode === 'ps') {
  const ps = [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Start-Process -FilePath '${exe}' -ArgumentList '-avd','${avd}','-no-window' -WindowStyle Hidden`
  ]
  const c = spawn('powershell.exe', ps, { windowsHide: true, stdio: 'ignore', env })
  c.unref()
  console.log('powershell pid=' + c.pid)
} else {
  const c = spawn(exe, args, {
    cwd: path.dirname(exe),
    detached: mode === 'detached',
    stdio: 'ignore',
    windowsHide: true,
    env
  })
  c.unref()
  console.log('emulator pid=' + c.pid)
}
setTimeout(() => process.exit(0), 1500)