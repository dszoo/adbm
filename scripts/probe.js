'use strict'

/**
 * 真机联调探测脚本（开发自用，不参与打包）
 * 用法：node scripts/probe.js
 * 直接调用主进程的 adb 层，逐项打印解析结果，确认各功能在真机上是否正常
 */

const adb = require('../src/main/adb')

async function main() {
  adb.init('')
  const v = await adb.version()
  console.log('[version]', v.clientVersion, v.path)

  const { devices } = await adb.listDevices()
  console.log('[devices]', JSON.stringify(devices, null, 2))
  if (!devices.length) {
    console.log('没有设备，退出')
    return
  }
  const serial = devices[0].serial

  const t0 = Date.now()
  const info = await adb.deviceInfo(serial)
  console.log('[deviceInfo]', ((Date.now() - t0) / 1000).toFixed(1) + 's')
  console.log(JSON.stringify(info, null, 2))

  const t1 = Date.now()
  const { apps, count } = await adb.listApps(serial)
  console.log('[apps]', count, ((Date.now() - t1) / 1000).toFixed(1) + 's')
  console.log(JSON.stringify(apps.slice(0, 5), null, 2))

  const t2 = Date.now()
  const buf = await adb.screenshot(serial)
  console.log('[screenshot]', buf.length, 'bytes', ((Date.now() - t2) / 1000).toFixed(1) + 's')
  require('fs').writeFileSync(require('path').join(require('os').tmpdir(), 'probe-shot.png'), buf)

  const pid = await adb.pidOf(serial, 'com.android.systemui')
  console.log('[pidOf systemui]', pid || '(未运行)')

  const mdns = await adb.scanMdns()
  console.log('[mdns]', JSON.stringify(mdns.services, null, 2))

  const term = await adb.execShell(serial, 'getprop ro.build.version.release')
  console.log('[term]', term)
}

main().catch((e) => {
  console.error('FAILED:', e)
  process.exit(1)
})
