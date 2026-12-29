# ADB 手机管家 · 现有实现功能档案（删除前留档）

> 用途：`rust-adbm` 分支用 Rust 重建时的实现依据。本文件在 `adbm` 分支上写成并提交，
> 之后在 `rust-adbm` 分支保留，作为「删除旧代码前已通读整个仓库」的产物。
> 旧实现可通过 `git show adbm:<path>` 随时取回。

## 0. 运行形态

Electron 45 主进程 + preload contextBridge + 原生 HTML/CSS/JS 渲染层（无构建步骤）。
渲染层只能通过 `window.api`（preload 暴露的 17 组方法）与主进程通信，主进程用
`ipcMain.handle` 注册 164 个 channel，统一信封：

```js
{ ok: true, data }  |  { ok: false, error: string }
```

主进程 → 渲染层是 `webContents.send`，事件：`devices:changed`、`retry:state`、
`appmeta:progress`、`app:apkInstallProgress`、`xf:update`、`logcat:data`、`logcat:exit`、
`scrcpy:progress`、`scrcpy:stats`、`sdk:progress`、`app:updateProgress`、`notify`、
`tray:selectDevice`、`tray:openSettings`。

配置：`%APPDATA%\ADB 手机管家\settings.json`（`{ adbPath, wireless[], history[], settings{} }`）。
应用名/图标缓存：`%APPDATA%\ADB 手机管家\app-cache\index.json` + `<pkg>.png`。

## 1. 命令清单（164 个 channel → 后端动作）

| 组 | channel | 行为要点 |
| --- | --- | --- |
| app | `app:init` | 返回版本、平台、adb 信息、settings、已存无线设备、热键定义 |
| | `app:version` | 包版本 / 名称 |
| | `app:checkUpdate` | GitHub release `dszoo/adbm` 最新版，返回 current/latest/hasUpdate/notes/url/asset 名 |
| | `app:updateDownload` | 按形态取 `Portable.exe` / `Setup.exe`，进度事件，可取消 |
| | `app:updateCancel` / `app:updateInstall` / `app:updateApply` / `app:updateReveal` / `app:openDownloadDir` | 安装版拉安装器退出；便携版 VBS 助手原地替换后重启 |
| | `shell:openExternal` / `shell:openPath` / `shell:showItem` / `file:saveText` | 仅 http(s) 外链；其余 shell API |
| hotkey | `hotkey:defs` / `setEnabled` / `setBinding` / `reset` | `Ctrl+Alt+H` 显隐窗口、`Ctrl+Alt+S` 截图、`Ctrl+Alt+R` 刷新设备 |
| adb | `adb:version` | `adb version` → clientVersion / buildVersion / path / source |
| | `adb:pickPath` / `adb:resetPath` / `adb:restart` | 手动指定 / 恢复自动 / kill+start server |
| devices | `devices:list` | `devices -l` 解析 + mDNS 补真实地址；2s 轮询 `devices:changed` |
| | `device:info` | getprop + wm size/density + dumpsys battery + df /data + wlan0 IP |
| | `device:reboot` | reboot / recovery / bootloader |
| | `device:latency` | `shell echo ok` 三次取最好，<120 绿 / <450 琥珀 / 其余红 |
| wireless | `wireless:scan` | `mdns check` + `mdns services` 解析 |
| | `wireless:pair` | `pair host:port code`，`Successfully paired` 判成功 |
| | `wireless:connect` | `connect` 后再查设备状态，offline/unauthorized 判失败并给人话原因 |
| | `wireless:disconnect` / `enableTcpip` | 断开 / `tcpip 5555` + 读 wlan0 IP |
| | `wireless:list/save/remove/touch/label` | 已存设备 CRUD（别名、分组、最近连接时间、配对端口） |
| | `wireless:history/clearHistory` | 最近 80 条连接历史 |
| settings | `settings:get` / `settings:set` | 单键读写并落盘 |
| diag | `diag:run` | adb 存在/来源/其它 adb/版本/5037 监听/设备/延迟/push 通道，三色判定 |
| | `diag:log` / `logClear` / `replay` | 600 条命令日志（轮询类不记），按 id 重放 |
| apps | `apps:list` | `pm list packages -3/-s/-d -f --show-versioncode` + `ps -A -o NAME` |
| | `apps:meta` | `dumpsys package packages` 补 versionName/安装时间/targetSdk |
| | `apps:install` | 单包：push 到 `/data/local/tmp/...apk` + `stat -c %s` 轮询进度 + `pm install -r -g` + 删临时；split 组走 `install-multiple` |
| | `apps:detail` | `dumpsys package <pkg>` → 版本/ABI/UID/权限/组件数/签名 |
| | `apps:action` | uninstall(-k) / disable-user / enable / force-stop / clear / monkey 启动 / install-existing |
| | `apps:export` | `pm path` + pull，split 多个带包名前缀 |
| | `apps:names` | aapt2 只读关键段（Manifest+arsc+图标）拼小包解析，失败回退全量 pull；结果进缓存 |
| | `apps:namesCache` / `namesClear` / `aaptInfo` | 缓存读/清；aapt2 路径信息 |
| fs | `file:list` | `ls -la '<path>/'`（尾部斜杠必带）双正则解析（新/旧 ROM 时间格式），目录置顶 |
| | `file:mkdir` / `rename` / `delete` / `du` / `stat` | 受保护目录白名单（`/`、`/sdcard`、`/data` 等）拒写拒删 |
| | `file:pull` / `push` | pull 到本地目录；push 逐个拼「目录/文件名」防截断 |
| | `file:pickUploads` / `pickDir` / `openLocal` | 对话框 / 本地打开 |
| | `file:preview` | 图片 `exec-out cat`（>16MB 拒绝）、文本前 60KB、APK 走 aapt2 dump badging |
| xf | `xf:list/push/pull/cancel/retry/remove/clearDone/clearAll` | 传输队列并发 2，进度事件 400ms 节流 |
| lf | `lf:home/list/mkdir/reveal/open/thumb/delete` | 本机栏；`createThumbnailFromPath` 320px；删除走回收站、目录拒删 |
| perf | `perf:sample` | 单次 shell 抓 /proc/stat、meminfo、battery、net/dev、thermal、核数（`@@` 分段），差值得 CPU% |
| | `perf:procs` / `crashes` / `anrs` / `kill` | 进程 Top / `logcat -b crash` / `dumpsys activity anrs` / `am force-stop` |
| | `perf:gfxReset` / `gfx` / `appProc` / `coldStart` | gfxinfo 帧数差值 + 掉帧率；`/proc/<pid>/stat` 时间片；`am start -W -S` |
| | `perf:report` | 环境 Markdown 报告落「下载\ADB手机管家-报告」 |
| screen | `screen:capture` | `exec-out screencap -p` 校验 PNG 头，失败回退设备存盘 + pull |
| | `screen:listShots` / `deleteShot` / `openFolder` / `offTimeout` | 截图目录缩略图条；越界路径拒绝 |
| mirror | `mirror:size/frame/tap/swipe/key/text` | 帧写 `%TEMP%\adbtool-mirror\adbtool-mirror-frame.png`，渲染层按时间戳取图；输入注入 |
| scrcpy | `scrcpy:info/pick/resetPath/openDir` | 查找顺序：手动 → 随包 → 已下载 → PATH |
| | `scrcpy:download/cancel/remove` | 官方 release + `SHA256SUMS.txt` 校验，直连失败走加速前缀 |
| | `scrcpy:saveOpts` / `mirror:scrcpyLaunch` / `scrcpy:stop` / `running` | 参数拼装、启动、`--print-fps` 帧率解析 |
| | `scrcpy:embed/embedRect/embedShow/embedHide` | Win32 `SetParent` 把 SDL 窗口嵌进主窗口；每次摆位 `HWND_TOP` 防被 WebView 压住；DPI 用 `GetDpiForWindow` |
| rec | `rec:start/status/stop` | `screenrecord` + 停止时 `pkill -INT` 收尾 + pull |
| test | `test:monkey` / `monkeyStop` | `--ignore-crashes --ignore-timeouts --monitor-native-crashes`，统计崩溃条数 |
| ui | `ui:dump` | `uiautomator dump --compressed` → 节点树 + 中心坐标，空返回重试 |
| store | `store:top` | `du -sm dir/*` 前 N + 分区占用 |
| batt | `batt:detail` | 电量/状态/健康/温度/电压/电流/循环 |
| toggles | `toggles:get` / `set` | Wi-Fi/蓝牙/数据/飞行/常亮/动画缩放 |
| term | `term:exec` | `adb shell <cmd>` 返回 stdout/stderr 与是否成功 |
| cmd | `cmd:list/save/exec` | 自定义快捷命令，`{serial}` 占位，scope=shell/adb |
| port | `port:list` / `change` | `adb forward/reverse --list`、`--remove-all`、单条增删 |
| logcat | `logcat:start/stop/clear/pidOf` | `threadtime` 流；按包名用 `--pid` + 2s `pidof` 轮询重挂，`token` 丢弃旧流迟到事件 |
| report | `report:html` / `csv` | 自适应 HTML 报告；CSV 带 BOM |
| emu | `emu:info/pickSdk/setSdk/list/detail/start/stop/remove/saveConfig/reveal/openSdk` | AVD 读 `.android/avd/*.ini` + `config.ini`；运行态用 `adb -s emulator-N emu avd name` 反查；后台启动 `-no-window` 后自动跳投屏；`patchIni()` 逐行替换 + `.bak` 备份 + 范围校验 |
| | `emu:devices/images/create` | 随包 device-profiles.json 33 台；手写 ini 建 AVD；镜像只列已装 x86/x86_64 |
| | `emu:residue:probe/close/disconnect/forceKill` / `dupProbe/dupDisconnect` | 顽固模拟器残留与重复 mDNS 条目清理 |
| sdk | `sdk:catalog` / `install` / `cancel` | 直连 `repository2-3.xml`（失败换腾讯云镜像，缓存 6h），按 windows/x64 挑归档，边下边算 sha1，系统 `tar` 解压 |
| tray | `tray:setCurrent` / `setEnabled` | 托盘菜单顶部列在线设备、打勾当前；开关持久化 |

## 2. 十一个模块的实现要点

- `toolchain.js`：adb 选取顺序「手动 → `ADB_PATH` → PATH 全部 adb → 常见 SDK 目录 → 随包 `resources/platform-tools`」，
  `sdkRoots()` 与 adb 选取解耦（避免随包兜底时反推出 `<应用目录>\resources`）。
- `appmeta.js`：`dumpsys package` 不提供中文名，靠 aapt2 解析 APK；只读 `AndroidManifest.xml` +
  `resources.arsc` + 图标拼临时小包；缓存按 versionCode 失效。
- `transfer.js`：并发 2 队列，任务存完整远端路径；`push` 进度靠 `stat -c %s` 轮询；
  完成即刷新对应栏（多任务同帧只刷一次，勾选保留）。
- `scrcpy.js` / `scrcpyWin.js`：定位→下载校验→参数→启动→帧率解析→窗口嵌入（原实现借常驻
  PowerShell P/Invoke 助手，Rust 版可直接调 Win32）。
- `emulator.js` / `emuResidue.js` / `sdk.js`：AVD 读写、隐藏启动（原实现依次用 VBS `WScript.Shell.Run(cmd,0,False)`、
  `PowerShell -WindowStyle Hidden`、spawn 三档兜底以避免 qemu 自己申请控制台），SDK 组件自建下载器。
- `update.js` / `selfReplace.js`：GitHub release 检查 + 按形态取资产 + 便携版 VBS 原地替换重启。
- `tray.js` / `globalHotkey.js` / `devReload.js`：托盘动态菜单、全局快捷键录制、开发热重载。
- `store.js`：JSON 持久化，settings 默认值见 §0。
- `index.js`：窗口、2s 设备轮询（签名变化才推事件）、无线断线退避重连（1/2/5/10/20/30s）、
  单实例、托盘显隐语义、自检入口（`ADBTOOL_SMOKE` / `SELFTEST` / `FSCHECK` / `EMUCHECK`）。

## 3. README 里的踩坑结论（必须保留的行为）

1. 文件列目录必须带尾斜杠，否则符号链接不展开。
2. `input text` 只吃 ASCII，中文要提示改用手机输入法。
3. `dumpsys package` 不含应用名，必须解析 APK。
4. 拖拽真实路径：Electron 用 `webUtils.getPathForFile`（Rust 版用 Tauri 拖拽事件）。
5. 上传必须逐个拼「目录/文件名」，否则长文件名被截断、扩展名丢失。
6. 栏间拖拽用自定义 MIME（本机→手机 `application/x-adbtool-local`，手机→本机 `application/x-adbtool-remote`）。
7. 不用 `window.prompt`，用应用内输入框（回车确定、Esc 取消）。
8. 可拖拽行上的双击要自己判定（300–400ms 内同一条）。
9. 悬停缩略图在主进程出 320px 小图，不把原图搬进 DOM。
10. 本机删除走回收站，目录拒删。
11. 抽屉第二个参数是纯文本（副标题 `textContent`，正文才 `innerHTML`）。
12. 按包名抓日志用设备端 `--pid`，进程重启要重挂，旧流用 token 丢弃；没 pid 就停在等待态，绝不退化成全量。
13. AVD 硬件调整只改 `config.ini` 文本，先备份，改完需重启生效。
14. UI 偏好（面板折叠、上次标签页）存 `localStorage`，自检脚本跑完清掉。
