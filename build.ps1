# ADB 手机管家 · 一键编译 / 打包
#
#   .\build.ps1                 编译 debug 版（最快，用来跑）
#   .\build.ps1 -Mode release   编译 release 版并打 NSIS 安装包
#   .\build.ps1 -Mode release -Zip
#                               在上面基础上再出一个免安装 zip，以及一个单文件便携版 exe
#   .\build.ps1 -Mode check     只做类型检查
#
# 注意：本文件必须以 UTF-8 带 BOM 保存——Windows 自带的 PowerShell 5.1 读无 BOM 的文件会按
# 系统 ANSI 代码页解码，中文全变乱码、引号被吃掉直接报「表达式或语句中包含意外的标记」。
# 用 build.ps1 改完记得保持 BOM（可以跑 .\build.ps1 -Mode check 前的保存检查，或见仓库 README）。
#
# 说明：Rust 走的是 GNU 工具链（stable-x86_64-pc-windows-gnu），不需要 MSVC；
# 但 gcc/ld/dlltool 来自 MinGW，PATH 里没有时脚本会自己找。

param(
  [ValidateSet('debug', 'release', 'check')]
  [string]$Mode = 'debug',
  [switch]$Zip,
  [string]$Toolchain = 'stable-x86_64-pc-windows-gnu'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

# 版本号取自 tauri.conf.json，产物统一按 ASCII 命名：adbm-setup-<ver>.exe / adbm-portable-<ver>.zip / adbm-portable-<ver>.exe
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

Write-Host "cargo      : $((Get-Command cargo).Source)"
Write-Host "toolchain  : $Toolchain"
if ($mingw) { Write-Host "mingw      : $mingw" }
Write-Host ""

# ------------------------------------------------------------ 编译
function Invoke-Cargo {
  param([string[]]$CargoArgs)
  & cargo @CargoArgs
  if ($LASTEXITCODE -ne 0) { throw "cargo $($CargoArgs -join ' ') 失败（exit $LASTEXITCODE）" }
}

switch ($Mode) {
  'check' {
    Invoke-Cargo @('check', '--workspace')
    Write-Host "`n类型检查通过。" -ForegroundColor Green
    return
  }
  'debug' {
    Invoke-Cargo @('build', '-p', 'adbm-app')
    $exe = Join-Path $root 'target\debug\adbm-app.exe'
  }
  'release' {
    Invoke-Cargo @('build', '-p', 'adbm-app', '--release')
    $exe = Join-Path $root 'target\release\adbm-app.exe'
  }
}

if (-not (Test-Path $exe)) { throw "编译完成但没找到 $exe" }
$size = [math]::Round((Get-Item $exe).Length / 1MB, 1)
Write-Host "`n可执行文件：$exe（$size MB）" -ForegroundColor Green

if ($Mode -eq 'debug') {
  Write-Host "直接运行：`n  `$env:ADBM_RESOURCES='$root\resources'; $exe" -ForegroundColor DarkGray
  return
}

# ------------------------------------------------------------ 打安装包
# NSIS 安装包由 tauri-cli 生成；没装就先装一次
& cargo tauri --version *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Host "`n首次打包：安装 tauri-cli（一次即可，需要几分钟）..." -ForegroundColor Cyan
  Invoke-Cargo @('install', 'tauri-cli', '--locked')
}

Write-Host "`n打包 NSIS 安装包..." -ForegroundColor Cyan
# tauri.conf.json 跟着 app crate 走，所以要到它目录里执行
Push-Location (Join-Path $root 'crates\adbm-app')
& cargo tauri build --bundles nsis
$tauriExit = $LASTEXITCODE
Pop-Location
if ($tauriExit -ne 0) {
  Write-Host "[warn] NSIS 打包失败（常见原因：下载 NSIS 工具超时）。release 版 exe 已可用：$exe" -ForegroundColor Yellow
} else {
  $nsis = Get-ChildItem (Join-Path $root 'target\release\bundle\nsis') -Filter '*.exe' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($nsis) {
    $setupOut = Join-Path $root "target\adbm-setup-$ver.exe"
    Copy-Item $nsis.FullName $setupOut -Force
    $setupSize = [math]::Round((Get-Item $setupOut).Length / 1MB, 1)
    Write-Host "安装包：$setupOut（$setupSize MB）" -ForegroundColor Green
  }
}

# ------------------------------------------------------------ 免安装 zip
if ($Zip) {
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
  $zipPath = Join-Path $root "target\adbm-portable-$ver.zip"
  if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
  Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zipPath
  $zipSize = [math]::Round((Get-Item $zipPath).Length / 1MB, 1)
  Write-Host "免安装包：$zipPath（$zipSize MB）" -ForegroundColor Green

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
