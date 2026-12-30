# ADB 手机管家 · 一键编译 / 打包（菜单选择，按需执行，不做无谓的全量构建）
#
# 直接运行进入菜单：
#   .\build.ps1
# 也可以带参数非交互执行（CI / 脚本里用）：
#   .\build.ps1 -Mode check       只做类型检查
#   .\build.ps1 -Mode debug       只编译 debug 版
#   .\build.ps1 -Mode release     编译 release 主程序 + 打 NSIS 安装包
#   .\build.ps1 -Mode release -Zip  再加免安装 zip 和单文件便携版 exe
#
# 注意：本文件必须以 UTF-8 带 BOM 保存——Windows 自带的 PowerShell 5.1 读无 BOM 的文件会按
# 系统 ANSI 代码页解码，中文全变乱码、引号被吃掉直接报「表达式或语句中包含意外的标记」。
#
# 产物命名（ASCII，版本号取自 tauri.conf.json）：
#   target\adbm-setup-<ver>.exe        安装包
#   target\adbm-portable-<ver>.zip     免安装 zip
#   target\adbm-portable-<ver>.exe     单文件便携版

param(
  [ValidateSet('', 'debug', 'release', 'check')]
  [string]$Mode = '',
  [switch]$Zip,
  [string]$Toolchain = 'stable-x86_64-pc-windows-gnu'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

# 版本号取自 tauri.conf.json
$ver = (Get-Content (Join-Path $root 'crates\adbm-app\tauri.conf.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $ver) { throw '读不到 crates\adbm-app\tauri.conf.json 里的 version' }

# ------------------------------------------------------------ 环境
$cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
if (Test-Path $cargoBin) { $env:PATH = "$cargoBin;$env:PATH" }

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  throw "没找到 cargo。先装 Rust：https://rustup.rs （或 rustup toolchain install $Toolchain）"
}

# MinGW 的 bin 目录：环境变量 -> winget 安装位置 -> 常见路径
$mingwCandidates = @()
if ($env:ADBM_MINGW_BIN) { $mingwCandidates += $env:ADBM_MINGW_BIN }
$wingetRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
if (Test-Path $wingetRoot) {
  Get-ChildItem $wingetRoot -Directory -Filter 'BrechtSanders.WinLibs*' -ErrorAction SilentlyContinue |
    ForEach-Object { $mingwCandidates += (Join-Path $_.FullName 'mingw64\bin') }
}
$mingwCandidates += 'C:\mingw64\bin', 'C:\msys64\mingw64\bin'
$mingw = $mingwCandidates | Where-Object { Test-Path (Join-Path $_ 'gcc.exe') } | Select-Object -First 1
if ($mingw) {
  $env:PATH = "$mingw;$env:PATH"
} else {
  Write-Host "[warn] 没找到 MinGW（gcc.exe）。链接阶段很可能失败，可先装： winget install BrechtSanders.WinLibs.POSIX.UCRT" -ForegroundColor Yellow
}

# 当前 PowerShell 不会继承新加的 PATH，所以每次都显式指定工具链
if ($Toolchain) { $env:RUSTUP_TOOLCHAIN = $Toolchain }

# GNU 工具链默认动态链接 libgcc/libwinpthread，exe 拿到别的机器会缺 DLL。
# 加 crt-static 把 C 运行库和这两个静态链进来，产物才是单文件可分发。
$env:RUSTFLAGS = '-C target-feature=+crt-static'

# ------------------------------------------------------------ 基础动作
function Invoke-Cargo {
  param([string[]]$CargoArgs)
  & cargo @CargoArgs
  if ($LASTEXITCODE -ne 0) { throw "cargo $($CargoArgs -join ' ') 失败（exit $LASTEXITCODE）" }
}

function Build-Check {
  Invoke-Cargo @('check', '--workspace')
  Write-Host "`n类型检查通过。" -ForegroundColor Green
}

# 编译主程序；cargo 自身增量，没改过源码时几乎瞬间完成
function Build-App {
  param([switch]$Release)
  if ($Release) {
    Invoke-Cargo @('build', '-p', 'adbm-app', '--release')
    $exe = Join-Path $root 'target\release\adbm-app.exe'
  } else {
    Invoke-Cargo @('build', '-p', 'adbm-app')
    $exe = Join-Path $root 'target\debug\adbm-app.exe'
  }
  if (-not (Test-Path $exe)) { throw "编译完成但没找到 $exe" }
  $size = [math]::Round((Get-Item $exe).Length / 1MB, 1)
  Write-Host "`n可执行文件：$exe（$size MB）" -ForegroundColor Green
  return $exe
}

# 暂存目录 target\portable：ADB手机管家.exe + WebView2Loader.dll + resources\
function New-Stage {
  $exe = Build-App -Release
  $stage = Join-Path $root 'target\portable'
  if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
  New-Item -ItemType Directory -Path $stage | Out-Null
  Copy-Item $exe (Join-Path $stage 'ADB手机管家.exe')
  Copy-Item (Join-Path $root 'resources') (Join-Path $stage 'resources') -Recurse
  # WebView2Loader.dll 必须跟 exe 放一起，否则在没有 WebView2 SDK 的机器上直接报「找不到 WebView2Loader.dll」
  $loader = Join-Path $root 'target\release\WebView2Loader.dll'
  if (Test-Path $loader) {
    Copy-Item $loader (Join-Path $stage 'WebView2Loader.dll')
  } else {
    Write-Host "[warn] 没找到 $loader，便携包里会缺 WebView2Loader.dll" -ForegroundColor Yellow
  }
  return $stage
}

function Build-Setup {
  [void](Build-App -Release)
  # NSIS 安装包由 tauri-cli 生成；没装就先装一次
  & cargo tauri --version *> $null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "`n首次打包：安装 tauri-cli（一次即可，需要几分钟）..." -ForegroundColor Cyan
    Invoke-Cargo @('install', 'tauri-cli', '--locked')
  }
  Write-Host "`n打包 NSIS 安装包..." -ForegroundColor Cyan
  # tauri.conf.json 跟着 app crate 走，所以要到它目录里执行
  Push-Location (Join-Path $root 'crates\adbm-app')
  try {
    & cargo tauri build --bundles nsis
    $tauriExit = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  if ($tauriExit -ne 0) {
    Write-Host "[warn] NSIS 打包失败（常见原因：下载 NSIS 工具超时）。release 版 exe 已可用：target\release\adbm-app.exe" -ForegroundColor Yellow
    return
  }
  $nsis = Get-ChildItem (Join-Path $root 'target\release\bundle\nsis') -Filter '*.exe' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $nsis) { Write-Host "[warn] 没找到 NSIS 输出" -ForegroundColor Yellow; return }
  $setupOut = Join-Path $root "target\adbm-setup-$ver.exe"
  Copy-Item $nsis.FullName $setupOut -Force
  $setupSize = [math]::Round((Get-Item $setupOut).Length / 1MB, 1)
  Write-Host "安装包：$setupOut（$setupSize MB）" -ForegroundColor Green
}

function Build-PortableZip {
  $stage = New-Stage
  $zipPath = Join-Path $root "target\adbm-portable-$ver.zip"
  if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
  Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zipPath
  $zipSize = [math]::Round((Get-Item $zipPath).Length / 1MB, 1)
  Write-Host "免安装包：$zipPath（$zipSize MB）" -ForegroundColor Green
}

function Build-PortableExe {
  $stage = New-Stage
  # 单文件便携版：adbm-portable 启动器把暂存目录整包内嵌，双击一个 exe 即用
  Write-Host "`n打单文件便携版..." -ForegroundColor Cyan
  $env:ADBM_PORTABLE_STAGE = $stage
  try {
    Invoke-Cargo @('build', '-p', 'adbm-portable', '--release')
  } finally {
    Remove-Item Env:\ADBM_PORTABLE_STAGE -ErrorAction SilentlyContinue
  }
  $single = Join-Path $root 'target\release\adbm-portable.exe'
  if (-not (Test-Path $single)) { throw "编译完成但没找到 $single" }
  $singleOut = Join-Path $root "target\adbm-portable-$ver.exe"
  Copy-Item $single $singleOut -Force
  $singleSize = [math]::Round((Get-Item $singleOut).Length / 1MB, 1)
  Write-Host "单文件便携版：$singleOut（$singleSize MB）" -ForegroundColor Green
}

function Build-All {
  [void](Build-App -Release)
  Build-Setup
  Build-PortableZip
  Build-PortableExe
}

function Show-Artifacts {
  Write-Host "`n当前产物（target\）：" -ForegroundColor Cyan
  $found = $false
  foreach ($name in @("adbm-setup-$ver.exe", "adbm-portable-$ver.zip", "adbm-portable-$ver.exe")) {
    $p = Join-Path $root "target\$name"
    if (Test-Path $p) {
      $found = $true
      Write-Host ("  {0}  {1} MB  {2}" -f $name, [math]::Round((Get-Item $p).Length / 1MB, 1), (Get-Item $p).LastWriteTime.ToString('yyyy-MM-dd HH:mm'))
    } else {
      Write-Host "  $name  （未生成）" -ForegroundColor DarkGray
    }
  }
  if (-not $found) { Write-Host "  还没有打包产物，选 4/5/6/7 生成。" -ForegroundColor DarkGray }
}

# ------------------------------------------------------------ 非交互模式（带参数直接执行）
if ($Mode -or $Zip) {
  switch ($Mode) {
    'check' {
      Build-Check
      return
    }
    'debug' {
      $exe = Build-App
      Write-Host "直接运行：`n  `$env:ADBM_RESOURCES='$root\resources'; $exe" -ForegroundColor DarkGray
      return
    }
    default {
      if ($Zip) {
        Build-All
      } else {
        Build-Setup
      }
      return
    }
  }
}

# ------------------------------------------------------------ 交互菜单
Write-Host "ADB 手机管家 构建脚本  v$ver" -ForegroundColor Cyan
Write-Host "cargo      : $((Get-Command cargo).Source)"
Write-Host "toolchain  : $Toolchain"
if ($mingw) { Write-Host "mingw      : $mingw" }

while ($true) {
  Write-Host ""
  Write-Host "=============== 请选择要执行的操作 ===============" -ForegroundColor Cyan
  Write-Host "  1  类型检查（cargo check，不产二进制）"
  Write-Host "  2  编译 Debug 主程序（target\debug\adbm-app.exe）"
  Write-Host "  3  编译 Release 主程序（增量，未改动时很快）"
  Write-Host "  4  打包安装包     → adbm-setup-$ver.exe"
  Write-Host "  5  打包免安装 zip → adbm-portable-$ver.zip"
  Write-Host "  6  打包单文件便携版 → adbm-portable-$ver.exe"
  Write-Host "  7  全部打包（主程序 + 安装包 + zip + 单文件便携版）"
  Write-Host "  8  查看当前产物"
  Write-Host "  0  退出"
  Write-Host "==================================================" -ForegroundColor Cyan
  $sel = Read-Host "请输入编号后回车"
  if ($null -eq $sel) { return }
  $sel = $sel.Trim()
  if ($sel -eq '' -or $sel -eq '0') { return }

  try {
    switch ($sel) {
      '1' { Build-Check }
      '2' {
        $exe = Build-App
        Write-Host "直接运行：`n  `$env:ADBM_RESOURCES='$root\resources'; $exe" -ForegroundColor DarkGray
      }
      '3' { [void](Build-App -Release) }
      '4' { Build-Setup }
      '5' { Build-PortableZip }
      '6' { Build-PortableExe }
      '7' { Build-All }
      '8' { Show-Artifacts; continue }
      default { Write-Host "无效编号：$sel（输入 0 退出）" -ForegroundColor Yellow; continue }
    }
  } catch {
    Write-Host "[失败] $($_.Exception.Message)" -ForegroundColor Red
  }
  Write-Host ""
  [void](Read-Host "按回车返回菜单")
}
