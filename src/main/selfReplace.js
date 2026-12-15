'use strict'

// 便携版自我替换用的小脚本生成器。
// 为什么用 wscript + VBS 而不是 PowerShell：
//   1) Electron 退出时，它顺带回收的子进程会被一起带走；只有 GUI 子系统的进程适合 detached 脱离
//      （electron-updater 走 NSIS 安装包也是同一套路）。powershell.exe 是控制台程序，
//      detached 起会因为没有控制台直接静默退出，不 detached 又会随主进程一起被杀。
//   2) wscript.exe 天生 GUI、无窗口，跑 VBS 不弹黑框，也不依赖 PowerShell 执行策略。
// 脚本自己完成：等旧 exe 解锁 → 覆盖 → 删掉下载来的新文件 → 重新启动。
function replaceVbs() {
  return (
    [
      "' ADB 手机管家 便携版自我替换",
      'Option Explicit',
      'Dim fso, sh, nw, tg, i, ok',
      'Set fso = CreateObject("Scripting.FileSystemObject")',
      'Set sh = CreateObject("WScript.Shell")',
      'nw = WScript.Arguments(0)',
      'tg = WScript.Arguments(1)',
      "' 旧进程还在跑时目标 exe 是被锁的，复制失败就重试，最多约 2 分钟",
      'ok = False',
      'For i = 1 To 400',
      '  On Error Resume Next',
      '  fso.CopyFile nw, tg, True',
      '  If Err.Number = 0 Then ok = True',
      '  Err.Clear',
      '  On Error GoTo 0',
      '  If ok Then Exit For',
      '  WScript.Sleep 300',
      'Next',
      'If ok Then',
      '  On Error Resume Next',
      '  fso.DeleteFile nw, True',
      '  On Error GoTo 0',
      'End If',
      'WScript.Sleep 500',
      'On Error Resume Next',
      'sh.Run Chr(34) & tg & Chr(34), 1, False',
      'fso.DeleteFile WScript.ScriptFullName, True'
    ].join('\r\n') + '\r\n'
  )
}

module.exports = { replaceVbs }
