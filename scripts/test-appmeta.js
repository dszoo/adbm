'use strict'

// 验证「中文应用名 / 图标」链路：定位 APK → 拉取 → aapt2 解析 → 提取图标 → 落缓存
// 用法：node scripts\test-appmeta.js [包名] [serial]
// 默认包名 com.android.settings（系统小包，拉取快）

const os = require('os')
const fs = require('fs')
const path = require('path')
const adb = require('../src/main/adb')
const appmeta = require('../src/main/appmeta')

async function main() {
  const pkg = process.argv[2] || 'com.android.settings'
  adb.init('')
  const cacheDir = path.join(os.tmpdir(), 'adbtool-appmeta-test')
  appmeta.init({ cacheDir })
  console.log('aapt =', appmeta.getAapt())

  const list = await adb.listDevices()
  const dev = list.devices.find((d) => d.state === 'device')
  if (!dev) throw new Error('没有在线设备')
  const serial = process.argv[3] || dev.serial
  console.log('device =', serial, 'pkg =', pkg)

  const t0 = Date.now()
  const r = await appmeta.resolve(serial, pkg, 0, (p) => {
    process.stdout.write(`\r  ${p.phase} ${p.pct == null ? '' : p.pct + '%'} ${p.detail || ''}        `)
  })
  console.log('\n结果：', JSON.stringify(r))
  console.log('耗时：', ((Date.now() - t0) / 1000).toFixed(1) + 's')
  if (r.icon) console.log('图标大小：', fs.statSync(r.icon).size, 'bytes')

  // 第二次应该直接命中缓存，不发 adb 命令
  const t1 = Date.now()
  const r2 = await appmeta.resolve(serial, pkg, 0)
  console.log('二次命中缓存：', r2.cached, '耗时', Date.now() - t1, 'ms')
  process.exit(0)
}

main().catch((e) => {
  console.error('失败：', e.message)
  process.exit(1)
})
