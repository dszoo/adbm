# ADB 手机管家

Windows 上的 ADB 手机管理工具，给内部测试同学日常使用：**无线调试优先**，随包带 `adb.exe`，目标机器不用装 Android SDK、不用装 Node（打包版）或只需要 Node 18+（跑源码）。



* 十个页面：概览 / 应用 / 文件 / 投屏 / 性能 / 截图 / Logcat / 终端 / 工具 / 模拟器

* 拖一个 `.apk` 到设备列表或投屏画面，松手即装

* 投屏走截图流（免装 scrcpy），要 30 帧以上可外挂 scrcpy

* 录屏 / Monkey 压测 / UI 层级拾取 / 存储 Top / 电池详情 / 快捷开关 / 一键测试报告



***

## 一、功能

### 1. 无线调试（第一优先级）



| 能力      | 说明                                                                                                     |
| ------- | ------------------------------------------------------------------------------------------------------ |
| 配对码配对   | 填手机上的「配对端口 + 6 位配对码」走 `adb pair`，成功后自动去 mDNS 查出真实连接端口并连上（Android 11+ 配对端口和连接端口不是同一个，这步全自动）             |
| 直连      | 填 `IP:端口` 一键连接，支持 5555 和任意端口                                                                           |
| 局域网扫描   | `adb mdns services` 列出同网段可配对 / 可连接的设备，点一下填入，不用手抄 IP                                                    |
| 已保存设备   | 连接成功的地址自动记住：最近连接时间、在线状态、点一下重连、可删；右键可改别名（`vivo 测试机-1`）、设分组                                              |
| 启动自动重连  | 打开软件自动重连上次的设备，可关                                                                                       |
| 断线退避重连  | 每 2 秒轮询发现掉线，按 `1s → 2s → 5s → 10s → 20s → 30s` 退避重试，连上清零，设备行显示「重连中・第 N 次」                              |
| 连接质量    | 每 5 秒做一次 `shell echo ok` 往返计时（三次取最好），设备名后显示 `120ms`：<120ms 绿、<450ms 琥珀、其余红                             |
| 失败原因归类  | 把 adb 原始报错翻成人话：网络不可达 / 端口拒绝 / 超时 / 未授权 / IP 写错 / 已连接 / 协议异常                                            |
| 连接历史    | 最近 80 条，成功绿点、失败红点 + 原因 + 时间，可清空                                                                        |
| USB 转无线 | 插着 USB 时一键 `tcpip 5555`，自动读出手机局域网 IP 填进连接框                                                             |
| 真实连通性校验 | `adb connect` 回 `connected` 但设备实际 `offline`（手机没完成握手）时不再误判成功，提示重开一次无线调试                                 |
| 面板折叠    | 标题带图标、可点折叠（`▾`/`▸`），状态记本地。**默认折叠**，只有「一台可用设备都没有」时才自动展开（面板这时是唯一入口），这个判断只在拿到第一份设备列表时做一次；手动点过就按你的选择，不再自动切 |

> 二维码配对没做：Android 11+ 是
>
> **手机显示二维码、开发机去扫**
>
> ，没有「手机扫电脑二维码」的入口。替代方案是右键设备「复制地址」+ 局域网扫描 + 连接历史。

### 2. 设备管理



* 2 秒轮询热插拔无感；显示型号、`IP:端口`、USB / 无线、在线状态、响应延迟

* mDNS 发现的设备会还原成 `192.168.x.x:端口` 显示，不是 `adb-XXXX._adb-tls-connect._tcp`

* 未授权 / 离线 / 无权限的设备给出怎么处理

* **离线幽灵不入列表**：`adb` 会把曾经连过、端口已失效的无线目标一直挂成 `offline`，既不能操作还会挡住新的 `connect`。这类条目不显示，收成面板底部一行「已隐藏 N 台离线设备・清理」，点「清理」逐个 `adb disconnect` 后自动刷新；未授权 / 等待授权仍显示（要你去手机上点允许）。标题数字只统计可用设备，悬停可看「共 X 台：Y 台可用，Z 台离线已隐藏」

* **面板右键菜单**：在「已连接设备」面板任意位置（标题、空白行、底部提示行）右键 → 刷新设备列表 / 清理离线设备（N）/ 重启 adb 服务 / 一键诊断 / 命令日志 / 复制全部序列号 / 复制当前序列号 / 转无线调试（USB→5555）/ 折叠或展开无线调试面板 / 连接历史。设备行自己的右键（别名、分组）优先

* 概览页：型号、品牌、Android 版本、SDK、芯片、分辨率、DPI、ABI、电量（含充电状态 / 温度 / 进度条）、存储占用、局域网 IP、指纹、编译日期

* 快捷操作：截图、刷新、重启、进 Recovery、转无线、管理应用

* ADB 服务管理：版本与路径、一键重启服务、手动指定 `adb.exe`

### 3. 应用管理



* 列表秒出（先跑 3 条轻量命令，1–3 秒），版本名 / 安装时间 /targetSdk 由后台 `dumpsys` 补全后自动刷新

* 第三方 / 系统 / 全部 三档筛选 + 关键字搜索；运行中 / 系统 / 已禁用 标签

* 安装：文件选择器（支持多选、`.apks`/`.xapk` 拆分包，`-r -g` 覆盖并授予全部权限）、**拖拽安装**（拖 `.apk` 到设备列表某台手机上，多个包逐个装并显示 `(1/3)`，装完汇总成功 / 失败与原因）

* **应用详情抽屉**：版本 / SDK/ABI/UID/ 安装与更新时间 / 安装来源 / APK 路径 / 数据目录 / 签名 / 组件数量 / 全部权限（已授予绿标），底部可启动、强停、清除数据、导出、复制包名、卸载

* 卸载（可保留数据）、禁用 / 启用、强停、启动、清除数据、导出 APK（含 split）、复制包名

* 批量模式：多选后一键卸载 / 导出 / 禁用 / 启用，逐个执行并汇总「成功 x /y」与失败原因

* **中文名 + 真实图标**：设备端 `dumpsys package` 在国产 ROM 上拿不到应用名，所以在电脑侧用随包的 `aapt2` 解析 APK。为免整包拉取，只读 APK 关键段（`AndroidManifest.xml` + `resources.arsc` + 图标）拼一个临时小包交给 aapt2；结构不标准时回退全量 `adb pull`


  * 「补全名称」只处理当前筛选里还没名字的应用，逐条进度可停；解析结果缓存在 `%APPDATA%\ADB 手机管家\app-cache`（`index.json` + 每包一个 PNG，带 versionCode 校验）

  * 搜索框同时匹配中文名与包名

### 4. 投屏与控制



* 画面：连续取帧显示，工具栏实时给出「N 帧 / 秒・单帧耗时・单帧大小」，间隔 150/300/500/1000ms 可切，缩放 适应窗口 / 50% / 75% / 100%；连续取帧失败 4 次自动停并说明

* 鼠标：单击 = 点按（按实际分辨率等比换算），按住拖动超过 14px = 滑动，滚轮 = 上下滑

* 硬键：返回 / Home / 最近任务 / 电源 / 音量 ± / 静音 / 唤醒

* 文本：`input text` 只吃 ASCII，中文会被剔除并提示改用手机输入法；「电脑剪贴板 → 手机」一键发送

* 把 `.apk` 拖到画面里直接安装

* **后台模拟器的画面也在这里**：模拟器页以「后台启动」拉起后（不弹模拟器窗口、不弹命令行黑框），起来就自动切到本页并开始取帧

* 高帧率（可选）：检测 `settings.scrcpyPath` 或随包 `resources\scrcpy\scrcpy.exe`，点「scrcpy 高帧率」拉起独立窗口（画面交互交给 scrcpy，本页停止取帧）

> 为什么不是真推流：内置 scrcpy-server（H.264 + WebCodecs）能到 30–60 帧，但要往手机塞 
>
> `scrcpy-server.jar`
>
> 、自己实现 socket 协议与关键帧丢弃。当前按「够测试用、零外部依赖」取舍。

### 5. 截图



* 一键截图走 `exec-out screencap`，失败自动回退「设备存盘再 pull」

* 存到「图片 / ADB 手机管家」，带时间戳

* 大图预览 + 底部缩略图历史：滚轮以鼠标为锚点缩放（5%–1200%）、按住拖动平移、双击切适应 / 1:1，改窗口大小自动重新适应

### 6. 文件管理（本机 ↔ 手机双栏）



* 左「本机」默认打开下载目录：⌂ 主目录、↑ 上级、⟳ 刷新、… 换目录、路径回车跳转；双击目录进入、双击文件用系统程序打开；右键上传到手机 / 资源管理器显示 / 复制路径 / 上传本目录全部文件

* 右「手机」：单击选中（可多选）、双击进目录或下载、路径回车跳转、常用目录一键直达（sdcard / Download / DCIM / Pictures / Movies / Documents / Android/data/local/tmp），当前所在目录（含子目录）对应标签高亮

* 隐藏文件开关、类型图标、大小、属主、修改时间、目录优先排序

* 传输队列：上传 / 下载都进队列（并发 2），底部显示进度条、百分比、速度、排队 / 完成 / 失败，可单条取消、失败重试、清空已完成，面板可折叠

* 上传（选择器 / 拖本机文件进列表 / 左栏按钮）、下载（到本机当前目录，可「下载到…」另选，一键打开目录）、新建文件夹、重命名、删除（二次确认，根目录白名单保护）

* **两栏之间直接拖**：把本机栏里的文件行拖到右侧手机栏即上传；落在某个目录行上 = 传进那个子目录（行会高亮），落在空白处 = 传到当前目录；拖的是多选中的一项时整批一起走

* **上传/下载完成后自动刷新**：任务一收尾就重读对应一栏（上传刷手机栏、下载刷本机栏），多个任务同时收尾只刷一次，勾选会被保留

* 上传按原文件名落盘（含扩展名）：每个文件都拼好「目录/文件名」再交给 `adb push`，不再只把目录丢过去

* 重命名 / 新建文件夹用应用内输入框（带原文件路径提示，回车确定、Esc 取消），不用浏览器 `prompt`

* 右键菜单：进入目录 / 下载到本机 / 下载到…（选目录）/ 下载这个目录 / 文件信息 / 复制路径 / 复制名称 / 重命名 / 上传文件到此处 / 刷新 / 删除（红色）；目录额外有「统计目录大小（`du -sh`）」。右键空白区可新建文件夹 / 上传 / 刷新 / 复制当前路径。右键未选中的行会先选中再弹菜单

* 文件信息：权限位、属主、大小、修改时间、原始 `ls -ld`

* **文件预览**：双击或右键「预览」—— 图片（`exec-out cat` 回传，>16MB 提示先下载）、文本（前 60KB，等宽显示，提示是否截断）、APK（临时目录 + `aapt2 dump badging` 读包名 / 版本 / 权限 / SDK，不用装 SDK）

### 7. 性能与稳定性



* 实时曲线：CPU（合计 / 上限 = 核数 ×100%）、内存、电量、网络上下行，1/2/5 秒采样，带峰值

* 进程 Top：按 CPU 排序，CPU% / 内存 / 属主，可强停进程

* 崩溃 / ANR：崩溃取 `logcat -b crash`，ANR 取 `dumpsys activity anrs`，点 ANR 行看原因、主线程栈与原始片段（完整 `/data/anr` 需 root）

* 单应用跟踪：填包名 → 帧率（`gfxinfo` 帧数差值 + 90 线 + 掉帧率）、该应用 CPU（`/proc/<pid>/stat` 时间片差值）、该应用内存（`VmRSS` + 线程数 + PID），应用没运行会自动启动

* 测 5 秒帧率：`gfxinfo reset` → 采样 5 秒 → FPS / 渲染帧数 / 掉帧率 / P50・P90・P99 / 卡 UI・卡绘制・丢 Vsync 计数

* 测冷启动：`resolve-activity` 找入口 → `am start -W -S` → ThisTime / TotalTime / WaitTime，按 500ms / 1200ms 标绿黄红

* 一键「测试环境报告」Markdown（机型 / 系统 / 芯片 / 分辨率 / DPI / 序列号 / IP / 电量 / 存储 / 指纹），存「下载 / ADB 手机管家 - 报告」

### 8. 工具



| 卡片           | 能力                                                                                                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 录屏           | 10/30/60/180 秒、2–16 Mbps、原始 / 720p/1080p。停止时让设备端 `screenrecord` 正常收尾（`pkill -INT`，否则 mp4 尾部 moov 写不全），再 `adb pull` 到「下载 / ADB 手机管家 - 录屏」，显示大小、可打开目录或播放               |
| Monkey 压测    | 包名（留空 = 全设备随机）、事件数、节流毫秒、种子；`--ignore-crashes --ignore-timeouts --monitor-native-crashes`，出「注入 / 丢弃事件、是否正常结束、崩溃条数 + 崩溃与 ANR 原文」，完整日志落「下载 / ADB 手机管家 - 压测」，可用同 seed 复跑 |
| UI 层级 / 坐标拾取 | `uiautomator dump --compressed` 解析成节点列表（层级缩进、类名、文本 / 描述、可点击高亮、中心坐标），点行即 `input tap` 并显示等效命令；可复制原始 XML；偶发空返回自动重试                                                      |
| 存储 Top       | 指定目录 `du -sm dir/*` 取前 N，条形图 + 分区总量 / 已用 / 剩余 / 占用率                                                                                                                  |
| 电池详情         | 电量、状态、健康度、温度、电压、电流、电量计、循环次数                                                                                                                                          |
| 快捷开关         | Wi-Fi / 蓝牙 / 移动数据 / 飞行模式 / 屏幕常亮 / 动画缩放（关闭省电、看卡顿更直观），以及屏幕超时设置                                                                                                         |
| 报告导出         | 一页自适应样式的 HTML 测试报告（设备信息 + 应用清单前 500 + 崩溃 / ANR 表 + 环境明细）、应用清单 CSV（带 BOM，Excel 不乱码）                                                                                   |

### 9. 模拟器（AVD）

选中 Android SDK 根目录后，自动列出本机的模拟器，双击即可启动，右键管全部操作。



* **SDK 目录**：选一次记住（存 `settings.json` 的 `sdkPath`），之后自动识别；没选过时按 `ANDROID_SDK_ROOT`、`ANDROID_HOME`、`%LOCALAPPDATA%\Android\Sdk`、`D:\Env\Windows\android\sdk` 以及当前 adb 路径反推的顺序找

* **AVD 来源**：读 `%USERPROFILE%\.android\avd\*.ini` 与各自的 `config.ini`（同时支持 `ANDROID_AVD_HOME`、`ANDROID_USER_HOME`），拿到显示名、API 与变体、ABI、分辨率、内存、CPU 核数、数据分区、GPU 模式

* **运行状态**：拿 `adb devices` 里的 `emulator-NNNN` 逐个 `adb -s <serial> emu avd name` 反查 AVD 名，所以「运行中 / 未启动」和序列号都是真实状态，5 秒刷一次

* **启动方式**：默认**后台启动**（工具栏「后台启动」勾选，存 `settings.json` 的 `emuHeadless`）——`-no-window` 拉起，不弹模拟器窗口、也不弹命令行黑框，起来之后自动切到「投屏」页并开始取帧，画面就在标签页里看；取消勾选或走右键「启动（弹模拟器窗口）」才弹模拟器自己的窗口

* **其它启动变体**：冷启动（`-no-snapshot-load`）、清除数据启动（`-wipe-data`）。一律用独立进程拉起 `emulator.exe`，关掉本工具不影响模拟器继续跑

* **为什么不弹命令行黑框**：`emulator.exe` 会再拉起 `qemu-system-*.exe`，Node 的 `windowsHide` 只作用于直接子进程，qemu 会自己申请控制台，Win11 默认终端是 Windows Terminal，于是弹出黑框。这里改用 `WScript.Shell.Run(cmd, 0, False)` 以隐藏控制台启动，qemu 继承这个隐藏控制台，全程无窗口；`cscript` 不可用时退回 PowerShell `-WindowStyle Hidden`，再不行才直接 `spawn`。「弹模拟器窗口」模式同理：只隐藏命令行，模拟器界面照常显示

* **右键菜单**：启动（后台，用投屏看）、启动（弹模拟器窗口）、冷启动、清除数据启动、停止、重启、在投屏页打开、设备详情、打开 AVD 目录、复制 AVD 名称、复制启动命令、删除这个模拟器（不可恢复，二次确认）

* **面板右键**：重新扫描、选择 SDK 目录、打开 SDK 目录、打开 AVD 目录、全部停止（N）、复制 AVD 目录、刷新设备列表

* **防误触**：启动要几十秒、停止也要几秒，点下去按钮立刻变「启动中… / 停止中…」并禁用，状态胶囊同时显示转圈；等 `adb devices` 真的反映出新状态才解除（启动最多挂 180 秒、停止 30 秒，超时自动放开），期间双击、右键菜单里的同名操作都不响应。列表轮询不会被「切走标签页」打断，所以后台启动照样会在起来后跳投屏

* 停在「模拟器」页且没有任何设备连接时，主区域不会退回空态，可以直接从空态点「打开模拟器列表」进来

### 10. Logcat / 终端



* Logcat：`threadtime` 实时抓取，按等级着色；过滤等级、tag、关键字（支持正则）、按包名只抓该进程（自动 `pidof`）；暂停（期间继续接收，恢复后补渲染）、清屏（同步清设备缓冲）、导出 `.log`；8000 行环形缓冲，界面最多渲染 1500–2000 行

* 终端：交互式 shell，回车执行，`↑/↓` 翻历史；常用命令 chip（型号、电量、三方包、分辨率、前台界面、存储）；输出区分标准输出与错误

### 11. 体验与排障



* **命令日志**：所有 adb 调用环形记录 600 条（时间 / 命令 / 耗时 / 前几行输出），可过滤、复制全部、清空，单条右键「重放」或「复制命令」。2 秒轮询的 `devices -l`、`mdns services`、延迟探测不写日志

* **一键诊断**：adb 路径是否存在、版本、`start-server`、5037 端口监听、在线 / 未授权设备、指令往返延迟、push 通道；结果按「好 / 注意 / 有问题」三色显示并给建议

* **设置抽屉**：启动自动重连、截图目录、应用页默认筛选、性能采样间隔、scrcpy 路径、配置文件位置（打开目录 / 恢复默认）

* **快捷键**：`Ctrl+1…9` 切页、`F5` 刷新当前页、`Ctrl+Shift+S` 截屏、`Ctrl+K` 命令日志、`Ctrl+D` 诊断、`Ctrl+,` 设置、`F1` 快捷键表、`Esc` 逐层关闭（右键菜单 → 应用抽屉 → 工具抽屉）

* 记住上次停留的页面

* **慢操作的防误触约定**：凡是等手机/进程回执才出结果的按钮，点下就禁用并显示转圈文案（连接中、扫描中、配对中、安装中、删除中、启动中…、停止中…），结果回来后自动复原；批量操作（批量卸载/禁用/导出、全部停止）会把整排按钮一起锁住。这样连点两下不会重复下发命令



***

## 二、快速开始

### 从源码运行（当前默认方式）

双击项目根目录的 `启动开发版.bat`，菜单：



```
[1] 启动开发版（直接跑源码，不打包）
[2] 跑真机自检并截图（需要手机连着，约 1.5 分钟）
[3] 打包便携版 exe（单文件绿色版）
[4] 打包安装版 exe（NSIS 安装包）
[5] 只验证安装链路  node scripts\test-install.js
[6] 只验证文件管理  node scripts\test-fs.js
[7] 打开项目目录
[0] 退出
```



* 选 `1`：没装依赖先 `npm install`（走 npmmirror 镜像）、Electron 运行时缺失就补下载，然后 `electron .`

* 也支持命令行直接执行某一项：`启动开发版.bat 2`

* 脚本是 **GBK 编码**，别用记事本另存为 UTF-8

* 唯一前置：Node 18+。不需要 Android SDK、不需要 VS Build Tools



```
npm install
npm start
```

**本地不打包**：菜单 3 / 4 与 `npm run dist` / `npm run dist:portable` 只是命令入口，日常开发只跑源码，出安装包统一走 CI（见下）。

### 发布安装包（GitHub Actions）

打包环境在 GitHub 提供的 Windows runner 上，本机只要装 Node 就能开发。



```
git tag v0.4.0
git push origin v0.4.0     # 推 tag 即触发：打包 + 建 draft Release
```



| 项    | 说明                                                                                                                                                        |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 触发   | 推 `v*` tag → 打包并建 Release（草稿态，确认能装再 Publish）；或在 Actions 页面手动 Run workflow → 只出构建产物                                                                        |
| 产出   | NSIS 安装包 `ADB手机管家-<版本>-x64.exe`、便携版 `ADB手机管家-<版本>-绿色版.exe`，同时作为 Artifacts 保留 30 天                                                                         |
| 版本号  | 以 tag 为准，工作流会写回 `package.json` 再打包；手动构建则沿用现有版本号                                                                                                           |
| 随包资源 | `resources\platform-tools`、`resources\aapt2` 通过 `extraResources` 平铺到安装目录的 `resources\` 下（asar 里的 exe 不能执行，必须外置）；scrcpy 仍可选，放 `resources\scrcpy\` 或在设置里指路径 |
| 签名   | 没有证书，安装时 SmartScreen 会提示「未知发布者」→ 更多信息 → 仍要运行                                                                                                              |

工作流文件：`.github\workflows\release-windows.yml`。

### 输出位置



| 内容                 | 位置                                 |
| ------------------ | ---------------------------------- |
| 截图                 | `图片\ADB手机管家`                       |
| 录屏                 | `下载\ADB手机管家-录屏`                    |
| 压测日志               | `下载\ADB手机管家-压测`                    |
| 报告 / CSV / 导出的 APK | `下载\ADB手机管家-报告`、`下载\ADB手机管家-APK`   |
| 配置                 | `%APPDATA%\ADB 手机管家\settings.json` |
| 应用名与图标缓存           | `%APPDATA%\ADB 手机管家\app-cache`     |

### 手机端准备（无线调试）



1. 设置 → 关于手机 → 连点「版本号」7 次

2. 开发者选项 → 打开「USB 调试」和「无线调试」

3. 手机与电脑连同一 Wi-Fi

4. 「无线调试」页 →「使用配对码配对设备」，记下 **6 位配对码** 和 **IP: 配对端口**

5. 电脑端：填 IP →「配对设备…」填配对端口和码 → 配对成功后自动连上

6. 下次打开自动重连（可在面板里关）

> Android 11+ 的「配对端口」和「调试端口」是两个不同端口，无线调试页顶部显示的 
>
> `IP:端口`
>
>  才是调试端口。



***

## 三、技术要点



* **只用原生&#x20;**`adb.exe`：所有能力都是 adb 命令 + 输出解析，没有第三方 Android 库，没有 native 编译，便携版体积极小

* **投屏为什么是截图流**：每帧一次 `screencap`，本机模拟器约 2 帧 / 秒、USB 真机 3–6 帧 / 秒、无线 1–2 帧 / 秒。够点按钮和看界面变化，滑动会有拖影

* **投屏帧不走 IPC**：单帧 PNG 1–2MB，转 base64 过 IPC 会把界面卡死。现在由主进程写临时 PNG（`%TEMP%\adbtool-mirror\adbtool-mirror-frame.png`），渲染层用 `file://` 加时间戳加载，顺带不会堆内存

* **文件列目录必须带尾部&#x20;**`/`：Android toybox 的 `ls` 对符号链接（`/sdcard → /storage/self/primary`）只在带斜杠时才展开目录内容

* `input text`**&#x20;只支持 ASCII**：中文只能走手机输入法或先贴到手机剪贴板

* `dumpsys package`**&#x20;不含应用名**（国产 ROM 实测）：必须解析 APK，见上面 aapt2 的只读关键段方案

* **拖拽取真实路径**：Electron 32+ 移除了 `File.path`，改用 `webUtils.getPathForFile`；从压缩包或网盘客户端拖出的「虚拟文件」拿不到路径，会提示只支持本地 apk

* **上传为什么逐个拼全路径**：只把目标目录交给 `adb push` 时，设备端（Android 16 的 FUSE + adb 37）会把较长的文件名截短，`.png` 这类扩展名会跟着丢掉。改成 `目录/文件名` 显式传入就稳定保留原名，所以队列里的每个任务都存完整远端路径

* **栏间拖拽走自定义 MIME**：本机栏的行是 HTML 元素，没有真实文件，`dataTransfer.files` 是空的。拖起时写入 `application/x-adbtool-local`（JSON 路径数组），手机栏按这个类型判断「这是内部拖拽」，落点行是目录就传进那个子目录

* **重命名/新建走应用内输入框**：Electron 没有实现 `window.prompt`（调用直接抛异常，右键重命名表现为「点了没反应」），统一换成 `#askBox` 弹窗，回车确定、Esc 取消

* **UI 状态只记用户的选择**：面板折叠、上次标签页这类偏好用 `localStorage` 存，自检脚本跑完会清掉，不会把「展开态」留在机器上误导下次启动



***

## 四、目录结构



```
AdbManager/
├─ src/
│  ├─ main/
│  │  ├─ index.js      窗口、设备轮询、无线自动重连、自检
│  │  ├─ adb.js        adb.exe 调用层（设备/应用/文件/性能/Logcat/投屏/录屏/压测/UI 层级）
│  │  ├─ appmeta.js    应用中文名与图标（aapt2 + 只读 APK 关键段 + 本地缓存）
│  │  ├─ emulator.js   模拟器（AVD）发现、启停、删除
│  │  ├─ transfer.js   上传/下载队列（并发、进度、取消、重试）
│  │  ├─ ipc.js        渲染进程与主进程的接口
│  │  └─ store.js      配置与已保存无线设备（JSON 持久化）
│  ├─ preload/index.js contextBridge 安全桥
│  └─ renderer/        界面（原生 HTML/CSS/JS，无构建步骤）
├─ resources/
│  ├─ platform-tools/adb.exe   随包 adb
│  ├─ aapt2/aapt2.exe          随包 aapt2（解析应用名/图标/APK 元信息）
│  └─ scrcpy/                  （可选）放 scrcpy.exe 后投屏页可直接拉起
├─ scripts/            联调与自检脚本（见下）
├─ .github/workflows/release-windows.yml   推 tag 出 Windows 安装包
├─ 启动开发版.bat       菜单式启动脚本（GBK）
└─ package.json
```



***

## 五、已知限制



* **应用列表默认只有包名**，中文名与图标要按需读设备上的 APK：小包几秒，上百 MB 的系统包在无线链路上要几十秒到几分钟。解析过的一律进本地缓存，第二次秒出

* 首次进应用页，版本名要等一次 `dumpsys package packages`（vivo 实测 12 秒），期间列表已可用

* 无线链路慢时截图 5–10 秒（1080×2400、USB 约 1 秒）

* 投屏是截图流，滑动拖影明显；要流畅请配 scrcpy

* 手机 → 电脑剪贴板需要 root 或装辅助 App，没做

* 修改分辨率 / DPI、禁用系统应用、清除数据不可逆，界面有二次确认，仍请自行确认设备可恢复

* 文件页删除是 `rm -rf`，`/`、`/sdcard`、`/data`、`/system` 等根目录在白名单里被拒，其它目录删了找不回来

* Monkey 会真的乱点，建议只对测试包跑

* Flutter / 游戏自绘界面在 UI 层级里只有一层容器，属正常

* 模拟器页只列本机已有的 AVD：新建 AVD、改硬件参数仍要用 Android Studio 或 `sdkmanager`；删除 AVD 会连磁盘镜像一起删，不可恢复

* 模拟器启动依赖所选的 SDK 里有 `emulator\emulator.exe`；没有 SDK 时列表能读出来但启动按钮不可用

* 未做代码签名，首次运行 SmartScreen 会提示「未知发布者」→ 更多信息 → 仍要运行

* 便携版单文件约 109 MB（Electron 运行时为主），首次解包 2–4 秒



***

## 六、开发与自检

所有自检脚本都直接跑 adb 层，不需要开界面；界面级检查用 `ADBTOOL_SMOKE` / `ADBTOOL_SELFTEST`（应用是单实例，跑之前先杀残留进程）。



```
# 界面级：跑各页并截图到 %TEMP%，日志 %TEMP%\adbtool-smoke.log（约 5-6 分钟）
Get-Process electron -EA SilentlyContinue | Stop-Process -Force
$env:ADBTOOL_SMOKE='1'
& .\node_modules\electron\dist\electron.exe .

# 定向自检：左侧栏/投屏/录屏/压测/UI 层级/存储/电池/开关/报告/预览，约 1 分钟
# 日志 %TEMP%\adbtool-selftest.log，另出 %TEMP%\adbtool-st-*.png
$env:ADBTOOL_SELFTEST='1'
& .\node_modules\electron\dist\electron.exe .
# 追加 $env:ADBTOOL_CLEAN='1' 会顺带执行「清理离线设备」

# 只看模拟器页：SDK 识别 / AVD 列表 / 右键菜单，约 10 秒
# 日志 %TEMP%\adbtool-emucheck.log，截图 %TEMP%\adbtool-st-emus.png
$env:ADBTOOL_EMUCHECK='1'
& .\node_modules\electron\dist\electron.exe .
# 追加 $env:ADBTOOL_EMUBOOT='1' 会真点一次「启动」，验证无窗口启动后自动切到投屏页
# （截图 %TEMP%\adbtool-st-emu-mirror.png，需 2 分钟左右）

# 只看文件页：上传后自动刷新 / 落盘保留扩展名 / 重命名弹窗 / 本机行拖到手机栏，约 30 秒
# 日志 %TEMP%\adbtool-fscheck.log，截图 %TEMP%\adbtool-st-fs.png
# （会在手机上建 /sdcard/adbtool-fscheck 当试验目录）
$env:ADBTOOL_FSCHECK='1'
& .\node_modules\electron\dist\electron.exe .

# 命令行验模拟器数据层（不开界面）
node scripts\check-emu.js                       # 列 SDK 与 AVD
node scripts\check-emu.js --start Pixel_6       # 后台（-no-window）启动并等 adb 认出
node scripts\check-emu.js --start Pixel_6 --window   # 带模拟器窗口启动
node scripts\check-emu.js --stop Pixel_6

# 排查「启动模拟器弹命令行窗口」：对比几种拉起方式，跑完用 Get-Process 看有没有可见窗口
node scripts\probe-emu-window.js vbs        # 隐藏控制台（当前实现）
node scripts\probe-emu-window.js attach     # 直接 spawn + windowsHide（会弹）
node scripts\probe-emu-window.js detached   # detached + windowsHide（会弹）
node scripts\probe-emu-window.js ps         # PowerShell -WindowStyle Hidden

# 数据解析
node scripts\probe.js

# 安装链路（用已装应用覆盖安装，别拿陌生 apk 试）
node scripts\test-install.js "C:\path\to\some.apk"

# 文件管理（列表解析 / 上传 / 下载 / 新建 / 重命名 / 删除，临时目录用完自删）
node scripts\test-fs.js

# 应用名/图标解析（默认拿蓝牙小包试，可指定包名与序列号）
node scripts\test-appmeta.js [包名] [序列号]
node scripts\debug-appmeta.js [包名]      # 卡住时逐段打印快路径失败点

# 投屏取帧 / 文件预览（单点验证，不开界面）
node scripts\check-mirror.js
node scripts\check-preview.js
```