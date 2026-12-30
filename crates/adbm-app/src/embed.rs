//! 把 scrcpy 的 SDL 窗口塞进主窗口（Win32 SetParent）。
//! 原实现用一个常驻 PowerShell 助手做 P/Invoke，这里原样保留协议：
//! 只在需要时拉起，之后从 stdin 读命令，失败一律降级为「不嵌入」。

use crate::state::App;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::Arc;

const PS_SRC: &str = r#"$ErrorActionPreference = 'Stop'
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
  [ABW]::SetWindowPos($gw, [IntPtr]::Zero, $px, $py, $pw, $ph, 0x0020 -bor 0x0010) | Out-Null
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  $line = $line.TrimStart([char]0xFEFF)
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
        while ($tries -lt 150 -and -not [ABW]::Ready($gw)) {
          $gw = [ABW]::Find($procId, ($tries -ge 120))
          if (-not [ABW]::Ready($gw)) { Start-Sleep -Milliseconds 100; $tries++ }
        }
        if ($gw -eq [IntPtr]::Zero) { Write-Output 'ERR window-not-found'; break }
        Start-Sleep -Milliseconds 250
        if (-not [ABW]::IsWindow($gw)) { Write-Output 'ERR window-gone'; break }
        $dpiScale = Scale-factor $parent
        [ABW]::SetParent($gw, $parent) | Out-Null
        $st = [ABW]::GetWindowLong($gw, -16)
        $st = $st -band (-bnot 0x00C00000)
        $st = $st -band (-bnot 0x00040000)
        $st = $st -band (-bnot 0x00010000)
        $st = $st -band (-bnot 0x80000000)
        $st = $st -bor 0x40000000
        [ABW]::SetWindowLong($gw, -16, $st) | Out-Null
        Place $x $y $w $h
        [ABW]::ShowWindow($gw, 5) | Out-Null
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
"#;

pub struct Host {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

fn script_file() -> PathBuf {
    let p = adbm_core::paths::temp_dir().join("adbtool-scrcpy-host.ps1");
    let body = format!("\u{FEFF}{}", PS_SRC);
    let same = std::fs::read_to_string(&p).map(|old| old == body).unwrap_or(false);
    if !same {
        let _ = std::fs::write(&p, body);
    }
    p
}

impl Host {
    fn spawn() -> Option<Host> {
        let mut cmd = Command::new(adbm_core::runner::powershell());
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            &script_file().display().to_string(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
        // 这是常驻助手进程：不带 CREATE_NO_WINDOW 的话每次启动都会弹出一个 PowerShell 黑窗口
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(adbm_core::runner::CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().ok()?;
        let stdin = child.stdin.take()?;
        let stdout = child.stdout.take()?;
        Some(Host { child, stdin, stdout: BufReader::new(stdout) })
    }

    fn send(&mut self, line: &str) -> bool {
        if self.stdin.write_all(format!("{}\n", line).as_bytes()).is_err() {
            return false;
        }
        let _ = self.stdin.flush();
        let mut buf = String::new();
        match self.stdout.read_line(&mut buf) {
            Ok(0) => false,
            Ok(_) => buf.trim().starts_with("OK"),
            Err(_) => false,
        }
    }
}

fn with_host<F: FnOnce(&mut Host) -> bool>(app: &Arc<App>, f: F) -> bool {
    let mut guard = app.embed.lock().unwrap();
    if guard.is_none() {
        *guard = Host::spawn();
    }
    match guard.as_mut() {
        Some(host) => f(host),
        None => false,
    }
}

pub fn attach(app: &Arc<App>, pid: u32, parent: i64, x: i32, y: i32, w: i32, h: i32) -> bool {
    if pid == 0 || parent == 0 {
        return false;
    }
    with_host(app, |host| host.send(&format!("attach {} {} {} {} {} {}", pid, parent, x, y, w, h)))
}

pub fn move_rect(app: &Arc<App>, x: i32, y: i32, w: i32, h: i32) -> bool {
    with_host(app, |host| host.send(&format!("rect {} {} {} {}", x, y, w, h)))
}

pub fn show(app: &Arc<App>) -> bool {
    with_host(app, |host| host.send("show"))
}

pub fn hide(app: &Arc<App>) -> bool {
    with_host(app, |host| host.send("hide"))
}

/// 启动时预热：Add-Type 编译约 4~5 秒，放到后台先跑掉。
/// 默认使用 Rust 原生投屏时不需要拉起 PowerShell 助手，仅在 legacy 模式下预热。
pub fn warm(app: &Arc<App>) {
    let mode = app.store.setting("scrcpy_client");
    let legacy = mode.as_str().map(|s| s == "legacy").unwrap_or(false);
    if !legacy {
        return;
    }
    let a = app.clone();
    std::thread::spawn(move || {
        let _ = with_host(&a, |host| host.send("ping"));
    });
}

#[allow(dead_code)]
fn kill(app: &Arc<App>) {
    if let Some(mut host) = app.embed.lock().unwrap().take() {
        let _ = host.child.kill();
    }
}
