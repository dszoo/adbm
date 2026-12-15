'use strict'

// 把 scrcpy 的 SDL 窗口变成主窗口的 Win32 子窗口，从而「投在投屏标签页里」而不是另开一个窗口。
// scrcpy 没有「渲染到指定 HWND」的参数，唯一可行的办法就是 SetParent：
// 用一个常驻的 PowerShell 助手做 P/Invoke（不引入原生模块，也不需要编译）。
// 助手进程只在第一次需要时拉起，之后从 stdin 读命令，失败一律降级为「不嵌入」，不影响投屏本身。

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { psExe } = require('./ps')

const PS_SRC = String.raw`
$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class ABW {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr SetParent(IntPtr c, IntPtr p);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  // 等到窗口真正画出来（可见且客户区非零）再 SetParent，否则 SDL 还在初始化，抢它的窗口会让它崩
  public static bool Ready(IntPtr h) {
    if (h == IntPtr.Zero || !IsWindow(h) || !IsWindowVisible(h)) return false;
    RECT r;
    if (!GetClientRect(h, out r)) return false;
    return (r.R - r.L) > 0 && (r.B - r.T) > 0;
  }
  public static IntPtr Find(uint pid, bool allowOther) {
    IntPtr found = IntPtr.Zero;
    IntPtr other = IntPtr.Zero;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p;
      GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      var cn = new StringBuilder(128);
      GetClassName(h, cn, 128);
      string cls = cn.ToString();
      // scrcpy 的视频窗口是 SDL_app；同进程还可能有 ConsoleWindowClass / IME 之类的隐形窗口
      if (cls == "SDL_app") { found = h; return false; }
      if (other == IntPtr.Zero && !cls.StartsWith("IME") && !cls.Contains("MSCTF") && cls != "ConsoleWindowClass") other = h;
      return true;
    }, IntPtr.Zero);
    if (found != IntPtr.Zero) return found;
    return allowOther ? other : IntPtr.Zero;
  }
}
'@
Add-Type -TypeDefinition $code -Language CSharp | Out-Null
[ABW]::SetProcessDPIAware() | Out-Null
try { [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { $null = 1 }

$gw = [IntPtr]::Zero
$hidden = $false
$dpiScale = 1.0

# 网页给的是 CSS 像素（DIP），Win32 要物理像素：按父窗口自身 DPI 换算，
# 不依赖渲染层的 devicePixelRatio（有缩放/多屏时它并不可靠）
function Scale-factor($parent) {
  try {
    $d = [ABW]::GetDpiForWindow($parent)
    if ($d -gt 0) { return $d / 96.0 }
  } catch {
    $null = 1
  }
  return 1.0
}

function Place($x, $y, $w, $h) {
  if ($gw -eq [IntPtr]::Zero) { return }
  $px = [int][math]::Round($x * $dpiScale)
  $py = [int][math]::Round($y * $dpiScale)
  $pw = [int][math]::Round($w * $dpiScale)
  $ph = [int][math]::Round($h * $dpiScale)
  # 关键：不带 SWP_NOZORDER，hWndInsertAfter 传 HWND_TOP(=0)，每次摆位都把 scrcpy 窗口提到同层最上。
  # 否则 Chromium 的渲染窗口会压在它上面，鼠标点击落在网页上，scrcpy 收不到点击（表现为「点不动」）。
  # SWP_FRAMECHANGED | SWP_NOACTIVATE
  [ABW]::SetWindowPos($gw, [IntPtr]::Zero, $px, $py, $pw, $ph, 0x0020 -bor 0x0010) | Out-Null
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  $line = $line.TrimStart([char]0xFEFF)   # 去掉上游可能带上的 BOM
  $line = $line.Trim()
  if ($line -eq '') { continue }
  $a = $line.Split(' ')
  try {
    switch ($a[0]) {
      'attach' {
        $procId = [uint32]$a[1]
        $parent = [IntPtr][int64]$a[2]
        $x = [int]$a[3]; $y = [int]$a[4]; $w = [int]$a[5]; $h = [int]$a[6]
        $tries = 0
        $gw = [IntPtr]::Zero
        # 先只认 SDL_app 的视频窗口，且要等它真的可见、客户区有尺寸
        # （scrcpy 还在初始化就抢窗口，会让它 SDL 算出 0 尺寸直接崩 0xC0000094）
        while ($tries -lt 150 -and -not [ABW]::Ready($gw)) {
          $gw = [ABW]::Find($procId, ($tries -ge 120))
          if (-not [ABW]::Ready($gw)) { Start-Sleep -Milliseconds 100; $tries++ }
        }
        if ($gw -eq [IntPtr]::Zero) { Write-Output 'ERR window-not-found'; break }
        Start-Sleep -Milliseconds 250   # 再稳一下，等首帧画出来
        if (-not [ABW]::IsWindow($gw)) { Write-Output 'ERR window-gone'; break }
        $dpiScale = Scale-factor $parent
        [ABW]::SetParent($gw, $parent) | Out-Null
        $st = [ABW]::GetWindowLong($gw, -16)
        $st = $st -band (-bnot 0x00C00000)   # WS_CAPTION
        $st = $st -band (-bnot 0x00040000)   # WS_THICKFRAME
        $st = $st -band (-bnot 0x00010000)   # WS_MAXIMIZEBOX/WS_MINIMIZEBOX 位
        $st = $st -band (-bnot 0x80000000)   # WS_POPUP
        $st = $st -bor 0x40000000            # WS_CHILD
        [ABW]::SetWindowLong($gw, -16, $st) | Out-Null
        Place $x $y $w $h
        [ABW]::ShowWindow($gw, 5) | Out-Null   # SW_SHOW
        Place $x $y $w $h
        $hidden = $false
        Write-Output ('OK attach ' + $gw.ToInt64())
      }
      'rect' {
        if ($gw -eq [IntPtr]::Zero -or -not [ABW]::IsWindow($gw)) { Write-Output 'ERR no-window'; break }
        Place ([int]$a[1]) ([int]$a[2]) ([int]$a[3]) ([int]$a[4])
        if ($hidden) { [ABW]::ShowWindow($gw, 5) | Out-Null; $hidden = $false }
        Write-Output 'OK rect'
      }
      'hide' {
        if ($gw -ne [IntPtr]::Zero -and [ABW]::IsWindow($gw)) {
          [ABW]::ShowWindow($gw, 0) | Out-Null
          $hidden = $true
        }
        Write-Output 'OK hide'
      }
      'show' {
        if ($gw -ne [IntPtr]::Zero -and [ABW]::IsWindow($gw)) {
          [ABW]::ShowWindow($gw, 5) | Out-Null
          $hidden = $false
        }
        Write-Output 'OK show'
      }
      'detach' {
        if ($gw -ne [IntPtr]::Zero -and [ABW]::IsWindow($gw)) {
          [ABW]::SetParent($gw, [IntPtr]::Zero) | Out-Null
        }
        $gw = [IntPtr]::Zero
        Write-Output 'OK detach'
      }
      'ping' { Write-Output 'OK ping' }
      'quit' { Write-Output 'OK quit'; exit 0 }
      default { Write-Output ('ERR unknown ' + $a[0]) }
    }
  } catch {
    Write-Output ('ERR ' + $_.Exception.Message)
  }
}
`

let child = null
let lastPid = 0
let waiters = [] // 每条命令一个 resolver，助手按顺序回 OK/ERR，天然一一对应

function scriptFile() {
  const p = path.join(os.tmpdir(), 'adbtool-scrcpy-host.ps1')
  // 带 BOM 写：Windows PowerShell 5.1 没有 BOM 时会按 ANSI 读，脚本里的中文注释会把语法读崩
  const body = '\uFEFF' + PS_SRC
  try {
    const old = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
    if (old !== body) fs.writeFileSync(p, body, 'utf8')
  } catch {
    /* ignore */
  }
  return p
}

function ensure() {
  if (process.platform !== 'win32') return false
  if (child && !child.killed && child.stdin && !child.stdin.destroyed) return true
  try {
    child = spawn(
      psExe(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile()],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    )
    // spawn 的 ENOENT/EPERM 是异步事件，不接住会直接掀翻主进程
    child.on('error', (e) => {
      console.warn('[scrcpy 嵌入] PowerShell 启动失败：' + (e && e.message))
      child = null
      const list = waiters
      waiters = []
      for (const w of list) w(false)
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d) => {
      for (const line of String(d).split(/\r?\n/)) {
        const t = line.trim()
        if (!t) continue
        const ok = t.startsWith('OK')
        if (!ok) console.warn('[scrcpy 嵌入] ' + t)
        const w = waiters.shift()
        if (w) w(ok)
      }
    })
    child.stderr.on('data', (d) => {
      const t = String(d).trim()
      if (t) console.warn('[scrcpy 嵌入] ' + t)
    })
    child.on('exit', () => {
      child = null
      const list = waiters
      waiters = []
      for (const w of list) w(false)
    })
    return true
  } catch (e) {
    child = null
    return false
  }
}

/** 发一条命令，等助手回 OK/ERR（超时按失败算，界面照常能用） */
function send(cmd, timeoutMs = 15000) {
  if (!ensure()) return Promise.resolve(false)
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      resolve(v)
    }
    waiters.push(finish)
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref && timer.unref()
    try {
      child.stdin.write(cmd + '\n')
    } catch {
      const i = waiters.indexOf(finish)
      if (i >= 0) waiters.splice(i, 1)
      finish(false)
    }
  })
}

/**
 * 把 pid 对应的窗口嵌到 parentHwnd 里，位置用物理像素
 * @returns {Promise<boolean>} 找到窗口并完成 SetParent 才为 true
 */
function attach(pid, parentHwnd, rect) {
  if (!pid || !parentHwnd) return Promise.resolve(false)
  lastPid = pid
  const r = rect || { x: 0, y: 0, w: 800, h: 600 }
  return send(`attach ${pid} ${parentHwnd} ${Math.round(r.x)} ${Math.round(r.y)} ${Math.round(r.w)} ${Math.round(r.h)}`, 20000)}

function move(rect) {
  if (!rect) return Promise.resolve(false)
  return send(`rect ${Math.round(rect.x)} ${Math.round(rect.y)} ${Math.round(rect.w)} ${Math.round(rect.h)}`, 4000)
}

function hide() {
  return send('hide', 4000)
}

function show() {
  return send('show', 4000)
}

function detach() {
  lastPid = 0
  return send('detach', 4000)
}

function info() {
  return { alive: !!(child && !child.killed), pid: lastPid }
}

/** 提前把帮助进程拉起来（Add-Type 编译约 4~5 秒，放到应用启动时做，别卡在点击投屏上） */
function warm() {
  return send('ping', 20000)
}

module.exports = { attach, move, hide, show, detach, info, warm }
