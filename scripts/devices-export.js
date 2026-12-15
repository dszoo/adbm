// 从 Android Studio / cmdline-tools 的 sdklib.jar 里导出「设备定义」→ resources/device-profiles.json
//
// 为什么要导出成 JSON：Android Studio 的「Add Device」列表来自 sdklib.jar 里的
//   com/android/sdklib/devices/{devices,nexus,tv,wear,automotive,desktop,xr}.xml
// 我们不想为了读这几个 xml 去解析 zip 或依赖 java，所以构建期导出一份精简 JSON 随包走。
//
// 用法：node scripts/devices-export.js [sdklib.jar 路径]
//   默认找 Android Studio 的 plugins\android\lib\sdklib.jar，找不到再试 cmdline-tools 的 sdklib.core.jar
//
// 只导出手机 / 平板 / 电视三类（XR / Automotive / Wear OS / Desktop 不做）。

'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const WANTED = ['devices.xml', 'nexus.xml', 'tv.xml']

function candidates() {
  const out = []
  const as = process.env.ANDROID_STUDIO_DIR || 'C:\\Program Files\\Android\\Android Studio'
  out.push(path.join(as, 'plugins', 'android', 'lib', 'sdklib.jar'))
  const sdk = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME || ''
  if (sdk) out.push(path.join(sdk, 'cmdline-tools', 'latest', 'lib', 'sdklib', 'sdklib.core.jar'))
  return out
}

function findJar(arg) {
  if (arg) return arg
  for (const p of candidates()) if (fs.existsSync(p)) return p
  throw new Error('找不到 sdklib.jar，请显式传路径')
}

/** jar 就是 zip，系统自带 bsdtar 能直接取成员 */
function extract(jar, names) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devprof-'))
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  const members = names.map((n) => 'com/android/sdklib/devices/' + n)
  const r = spawnSync(tar, ['-xf', jar, '-C', tmp, ...members], { windowsHide: true })
  if (r.status !== 0) throw new Error('解压失败：' + String(r.stderr || '').trim())
  return tmp
}

const unescape = (s) =>
  String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')

function pick(body, tag) {
  const m = body.match(new RegExp('<d:' + tag + '>([\\s\\S]*?)</d:' + tag + '>'))
  return m ? unescape(m[1].trim()) : ''
}

function num(text, tag) {
  const m = text.match(new RegExp('<d:' + tag + '(?:\\s[^>]*)?>([\\d.]+)'))
  return m ? Number(m[1]) : 0
}

// pixel-density 有时直接写数字（420dpi），有时写档位名（xhdpi），电视就是后者
const DENSITY = { ldpi: 120, mdpi: 160, tvdpi: 213, hdpi: 240, xhdpi: 320, xxhdpi: 480, xxxhdpi: 640 }

function parseDevices(xml, file) {
  const out = []
  for (const chunk of String(xml).split('<d:device>').slice(1)) {
    const body = chunk.split('</d:device>')[0]
    const id = pick(body, 'id')
    const name = pick(body, 'name')
    if (!id || !name) continue
    const screen = (body.match(/<d:screen>([\s\S]*?)<\/d:screen>/) || [])[1] || ''
    const w = num(screen, 'x-dimension')
    const h = num(screen, 'y-dimension')
    // AVD 的 hw.lcd.density 取的是 pixel-density（420 或 xhdpi 这种），xdpi 是物理精度，别混用
    const densRaw = ((screen.match(/<d:pixel-density>([^<]+)/) || [])[1] || '').trim().toLowerCase()
    let dpiD = 0
    const densNum = densRaw.match(/^(\d+)/)
    if (densNum) dpiD = Number(densNum[1])
    else if (DENSITY[densRaw]) dpiD = DENSITY[densRaw]
    else dpiD = num(screen, 'xdpi')
    const diag = num(screen, 'diagonal-length') || Number((screen.match(/<d:diagonal-length>([\d.]+)/) || [])[1] || 0)
    const size = (screen.match(/<d:screen-size>([^<]+)/) || [])[1] || ''
    // ram 的单位有 KiB / MiB / GiB 三种写法，统一换成 MB，给 config.ini 的 hw.ramSize 用
    const ramM = body.match(/<d:ram(?:\s+unit="([^"]+)")?\s*>(\d+)/)
    let ram = ramM ? Number(ramM[2]) : 0
    const ramUnit = (ramM && ramM[1] ? ramM[1] : 'MiB').toLowerCase()
    if (ramUnit.startsWith('kib')) ram = Math.round(ram / 1024)
    else if (ramUnit.startsWith('gib')) ram *= 1024
    else if (ramUnit === 'b') ram = Math.round(ram / (1024 * 1024))
    const api = pick(body, 'api-level').replace(/-+$/, '')
    const skin = pick(body, 'skin')
    const abi = pick(body, 'abi')
    // 只做手机 / 平板 / 电视；电视按文件来源认，平板看屏幕尺寸或对角长度
    let form = 'phone'
    if (file === 'tv.xml') form = 'tv'
    else if (size === 'xlarge' || diag >= 7) form = 'tablet'
    out.push({
      id,
      name,
      oem: pick(body, 'manufacturer'),
      form,
      play: /<d:playstore-enabled>true/.test(body),
      w,
      h,
      dpi: Math.round(dpiD),
      diag: Math.round(diag * 10) / 10,
      ram: ram || 0,
      api,
      skin,
      abi: abi.split(/\s+/).filter(Boolean)[0] || '',
      cpu: pick(body, 'cpu')
    })
  }
  return out
}

function main() {
  const jar = findJar(process.argv[2])
  console.log('读取：' + jar)
  const tmp = extract(jar, WANTED)
  const all = []
  for (const f of WANTED) {
    const p = path.join(tmp, 'com', 'android', 'sdklib', 'devices', f)
    if (!fs.existsSync(p)) continue
    const got = parseDevices(fs.readFileSync(p, 'utf8'), f)
    console.log(`  ${f}: ${got.length} 台`)
    all.push(...got)
  }
  // 同名设备只留一条（devices.xml 与 nexus.xml 有重叠）
  const seen = new Set()
  const rows = all.filter((d) => (seen.has(d.id) ? false : (seen.add(d.id), true)))
  const byForm = { phone: 0, tablet: 0, tv: 0 }
  for (const d of rows) byForm[d.form] = (byForm[d.form] || 0) + 1
  const dest = path.join(__dirname, '..', 'resources', 'device-profiles.json')
  fs.writeFileSync(dest, JSON.stringify({ source: path.basename(jar), rows }, null, 1) + '\n', 'utf8')
  console.log(`共 ${rows.length} 台（手机 ${byForm.phone} / 平板 ${byForm.tablet} / 电视 ${byForm.tv}）→ ${dest}`)
  fs.rmSync(tmp, { recursive: true, force: true })
}

main()
