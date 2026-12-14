'use strict'

// 调试「只取关键段」快路径，逐步打印失败点
// node scripts\debug-appmeta.js com.android.settings

const os = require('os')
const path = require('path')
const adb = require('../src/main/adb')
const appmeta = require('../src/main/appmeta')

async function main() {
  const pkg = process.argv[2] || 'com.android.settings'
  adb.init('')
  appmeta.init({ cacheDir: path.join(os.tmpdir(), 'adbtool-appmeta-dbg') })
  const d = appmeta._debug
  const list = await adb.listDevices()
  const serial = list.devices.find((x) => x.state === 'device').serial
  const remote = await d.pmPath(serial, pkg)
  console.log('remote =', remote)
  let t = Date.now()
  const size = await d.remoteSize(serial, remote)
  console.log('size =', size, Date.now() - t, 'ms')
  t = Date.now()
  const buf = await d.fetchRange(serial, remote, size - 100 + 1, 100)
  console.log('fetch last 100 bytes =', buf.length, buf.toString('hex').slice(0, 40), Date.now() - t, 'ms')
  t = Date.now()
  const map = await d.remoteZipIndex(serial, remote, size)
  console.log('zip entries =', map.size, 'cost', Date.now() - t, 'ms')
  const man = map.get('AndroidManifest.xml')
  const arsc = map.get('resources.arsc')
  console.log('manifest =', man, 'arsc =', arsc)
  if (man) {
    t = Date.now()
    const head = await d.fetchRange(serial, remote, man.lho + 1, 30)
    console.log('manifest lho head 30B =', head.length, head.readUInt32LE(0).toString(16), Date.now() - t, 'ms')
  }
  try {
    const r = await d.quickParse(serial, remote, (pct, got, total) => console.log('  pct', pct, got, total))
    console.log('quickParse ok:', r.label, r.iconBuf ? r.iconBuf.length : 0)
  } catch (e) {
    console.log('quickParse FAILED:', e.message)
  }
  process.exit(0)
}

main().catch((e) => {
  console.error('ERR', e)
  process.exit(1)
})
