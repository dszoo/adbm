/**
 * 安装链路自测：直接调 adb.js 的 installApk，验证「拖拽安装」底层真正跑通。
 * 用法：node scripts/test-install.js <apk路径> [...更多apk]
 *      不传参数时用 %TEMP%\apk-test\widget.apk
 */
'use strict'

const path = require('path')
const fs = require('fs')
const adb = require('../src/main/adb.js')

const ADB = process.env.ADB_PATH || 'D:\\Env\\Windows\\android\\sdk\\platform-tools\\adb.exe'

async function main() {
  adb.init(ADB)
  const raw = adb.listDevices()
  const payload = typeof raw.then === 'function' ? await raw : raw
  const list = Array.isArray(payload) ? payload : (payload && payload.devices) || []
  const dev = list.find((d) => d.state === 'device')
  if (!dev) {
    console.log('没有在线设备')
    process.exit(1)
  }
  console.log('adb:', adb.getAdbPath())
  console.log('设备:', dev.serial, dev.model || '')

  const files = process.argv.slice(2).length
    ? process.argv.slice(2)
    : [path.join(process.env.TEMP, 'apk-test', 'widget.apk')]

  for (const f of files) {
    if (!fs.existsSync(f)) {
      console.log('文件不存在:', f)
      continue
    }
    const mb = (fs.statSync(f).size / 1048576).toFixed(1)
    console.log(`\n=> 安装 ${path.basename(f)} (${mb} MB)`)
    const t0 = Date.now()
    const res = await adb.installApk(dev.serial, [f])
    const sec = ((Date.now() - t0) / 1000).toFixed(1)
    for (const r of res) {
      console.log(`   ${r.ok ? 'OK  ' : 'FAIL'} ${r.file}  ${sec}s`)
      console.log('   ' + String(r.message).replace(/\s+/g, ' ').slice(0, 300))
    }
  }
}

main().catch((e) => {
  console.error('ERR', e.message)
  process.exit(1)
})
