// 临时验证：文件预览（图片 / 文本 / 二进制）——用完可删
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const adb = require('../src/main/adb')

const ADB = path.join(__dirname, '..', 'resources', 'platform-tools', 'adb.exe')

;(async () => {
  adb.init()
  const devs = (await adb.listDevices()).devices
  const s = devs[0].serial
  console.log('device', s)

  const buf = await adb.screenshot(s)
  const tmp = path.join(__dirname, 'tmp-shot.png')
  fs.writeFileSync(tmp, buf)
  execFileSync(ADB, ['-s', s, 'push', tmp, '/sdcard/DCIM/adbtool-preview.png'])
  execFileSync(ADB, ['-s', s, 'shell', 'sh', '-c', 'echo good > /sdcard/adbtool-preview.txt'])

  const t0 = Date.now()
  const img = await adb.previewFile(s, '/sdcard/DCIM/adbtool-preview.png')
  console.log('image', img.kind, img.bytes, (img.dataUrl || '').slice(0, 22), Date.now() - t0, 'ms')

  const txt = await adb.previewFile(s, '/sdcard/adbtool-preview.txt')
  console.log('text', txt.kind, JSON.stringify((txt.text || '').trim()))

  const bin = await adb.previewFile(s, '/sdcard/adbtool-preview.mp4')
  console.log('missing', bin.kind, bin.error || '')

  execFileSync(ADB, ['-s', s, 'shell', 'rm', '-f', '/sdcard/DCIM/adbtool-preview.png', '/sdcard/adbtool-preview.txt'])
  fs.unlinkSync(tmp)
  console.log('cleaned')
})().catch((e) => {
  console.error('FAIL', e.message)
  process.exit(1)
})


