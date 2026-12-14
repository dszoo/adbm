'use strict'
// 文件管理链路自测：列表解析 / 新建 / 重命名 / 上传 / 下载 / 删除
// 用法：node scripts\test-fs.js [serial]

const fs = require('fs')
const path = require('path')
const os = require('os')
const adb = require('../src/main/adb')

const ADB = process.env.ADB_PATH || 'D:\\Env\\Windows\\android\\sdk\\platform-tools\\adb.exe'

async function main() {
  await adb.init(ADB)
  let serial = process.argv[2]
  if (!serial) {
    const res = await adb.listDevices()
    const d = (res.devices || []).find((x) => x.state === 'device')
    if (!d) throw new Error('没有在线设备')
    serial = d.serial
  }
  console.log('设备:', serial)

  const root = await adb.listDir(serial, '/sdcard')
  console.log(`/sdcard → ${root.entries.length} 项`)
  console.log(
    root.entries
      .slice(0, 6)
      .map((e) => `${e.dir ? 'D' : 'F'} ${e.name} ${e.dir ? '' : e.size + 'B'} ${e.mtime}`)
      .join('\n')
  )

  const dl = await adb.listDir(serial, '/sdcard/Download')
  console.log(`\n/sdcard/Download → ${dl.entries.length} 项`)
  dl.entries.slice(0, 8).forEach((e) => console.log(`  ${e.dir ? '[D]' : '[F]'} ${e.name}  ${e.dir ? '' : e.size}  ${e.mtime}`))

  // 找个小于 2MB 的文件做下载测试
  let sample = null
  for (const e of dl.entries) {
    if (!e.dir && e.size > 0 && e.size < 2 * 1024 * 1024) {
      sample = e
      break
    }
  }
  const tmpOut = path.join(os.tmpdir(), 'adbtool-fs-test')
  if (sample) {
    const r = await adb.pullItems(serial, [{ remote: sample.path }], tmpOut)
    console.log('\n下载测试:', JSON.stringify(r.results[0]))
    const local = path.join(tmpOut, sample.name)
    console.log('落盘:', fs.existsSync(local) ? fs.statSync(local).size + ' 字节' : '缺失')
  } else {
    console.log('\nDownload 里没有合适的小文件，跳过下载测试')
  }

  // 新建 / 重命名 / 删除
  const dir = '/sdcard/Download/adbtool-fs-test'
  console.log('\n新建:', JSON.stringify(await adb.fsMkdir(serial, dir)))
  const localFile = path.join(os.tmpdir(), 'adbtool-fs-test.txt')
  fs.writeFileSync(localFile, 'hello adb manager ' + new Date().toISOString())
  console.log('上传:', JSON.stringify(await adb.pushFiles(serial, [localFile], dir)))
  const inside = await adb.listDir(serial, dir)
  console.log('目录内容:', inside.entries.map((e) => e.name).join(', ') || '(空)')
  console.log('重命名:', JSON.stringify(await adb.fsRename(serial, dir + '/adbtool-fs-test.txt', dir + '/renamed.txt')))
  console.log('删除:', JSON.stringify(await adb.fsDelete(serial, [dir])))
  const gone = await adb.listDir(serial, '/sdcard/Download')
  console.log('目录已清理:', !gone.entries.some((e) => e.name === 'adbtool-fs-test'))
}

main().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
