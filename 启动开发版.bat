@echo off
chcp 936 >nul
setlocal enabledelayedexpansion
title ADB 手机管家 - 开发菜单
cd /d "%~dp0"

rem 支持命令行参数直接执行，例如: 启动开发版.bat 2
if not "%~1"=="" (
  set "choice=%~1"
  goto dispatch
)

:menu
cls
echo ==============================================================
echo    ADB 手机管家  -  开发菜单
echo    目录: %CD%
echo ==============================================================
echo    [1] 启动开发版（直接跑源码，不打包）
echo    [2] 跑真机自检并截图（需要手机连着，约 1.5 分钟）
echo    [3] 打包便携版 exe（单文件绿色版，约 15-20 分钟）
echo    [4] 打包安装版 exe（NSIS 安装包，约 15-20 分钟）
echo    [5] 只验证安装链路  node scripts\test-install.js
echo    [6] 只验证文件管理  node scripts\test-fs.js
echo    [7] 打开项目目录
echo    [0] 退出
echo ==============================================================
set /p choice=请输入编号并回车: 

:dispatch
if "%choice%"=="1" goto dev
if "%choice%"=="2" goto smoke
if "%choice%"=="3" goto pack_portable
if "%choice%"=="4" goto pack_nsis
if "%choice%"=="5" goto test_install
if "%choice%"=="6" goto test_fs
if "%choice%"=="7" goto opendir
if "%choice%"=="0" exit /b 0
goto menu

:ensure_deps
if not exist "package.json" (
  echo 当前目录找不到 package.json，请把本脚本放在 AdbManager 目录下。
  pause
  exit /b 1
)
if not exist "node_modules\electron\package.json" (
  echo.
  echo [1/2] 安装依赖（npmmirror 镜像，首次约 1-3 分钟）...
  call npm install --registry=https://registry.npmmirror.com
  if errorlevel 1 (
    echo 依赖安装失败，检查网络后重试。
    pause
    exit /b 1
  )
)
if not exist "node_modules\electron\dist\electron.exe" (
  echo [2/2] 补下载 Electron 运行时...
  set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
  node node_modules\electron\install.js
)
exit /b 0

:dev
call :ensure_deps
if errorlevel 1 goto menu
echo.
echo 启动中...（关掉程序窗口即退出）
set "ADBTOOL_SMOKE="
call npx electron .
echo.
pause
goto menu

:smoke
call :ensure_deps
if errorlevel 1 goto menu
echo.
echo 正在跑自检，请保持手机连接（会依次打开各页面并截图）...
powershell -NoProfile -Command "Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force"
set "ADBTOOL_SMOKE=1"
call npx electron . > so.txt 2> se.txt
set "ADBTOOL_SMOKE="
echo.
echo ---- 自检结果（SMOKE_ 开头的行） ----
findstr /C:"SMOKE_" so.txt
echo ------------------------------------
echo 截图在: %TEMP%\adbtool-smoke-*.png
echo 日志在: %CD%\so.txt / se.txt
echo.
pause
goto menu

:pack_portable
call :ensure_deps
if errorlevel 1 goto menu
echo.
echo 打包便携版（绿色单文件），约 15-20 分钟，请勿关闭窗口...
set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
set "CSC_IDENTITY_AUTO_DISCOVERY=false"
call npx electron-builder --win portable --x64
if errorlevel 1 (
  echo.
  echo 打包失败，看上面的报错。常见原因：网络、或 dist 目录被占用。
) else (
  echo.
  echo 打包完成，产物在 dist\ 目录。
  start "" "dist"
)
pause
goto menu

:pack_nsis
call :ensure_deps
if errorlevel 1 goto menu
echo.
echo 打包安装版（NSIS），约 15-20 分钟，请勿关闭窗口...
set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
set "CSC_IDENTITY_AUTO_DISCOVERY=false"
call npx electron-builder --win nsis --x64
if errorlevel 1 (
  echo.
  echo 打包失败，看上面的报错。
) else (
  echo.
  echo 打包完成，产物在 dist\ 目录。
  start "" "dist"
)
pause
goto menu

:test_install
call :ensure_deps
if errorlevel 1 goto menu
echo.
echo 用法: node scripts\test-install.js [apk 路径]
echo 不填则用 %%TEMP%%\apk-test\widget.apk
set /p apk=APK 路径（直接回车用默认）: 
if "%apk%"=="" (
  call node scripts\test-install.js
) else (
  call node scripts\test-install.js "%apk%"
)
echo.
pause
goto menu

:test_fs
call :ensure_deps
if errorlevel 1 goto menu
echo.
call node scripts\test-fs.js
echo.
pause
goto menu

:opendir
start "" "%CD%"
goto menu