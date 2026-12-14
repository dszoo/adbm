'use strict'

// 模拟器页数据层自检：不开界面，直接验 SDK 识别 / AVD 解析 / 启停。
//   node scripts\check-emu.js                  列出 SDK 与 AVD
//   node scripts\check-emu.js --start Pixel_6  后台启动（-no-window）并等到 adb 认出
//   node scripts\check-emu.js --start Pixel_6 --window   带模拟器窗口启动
//   node scripts\check-emu.js --stop Pixel_6   停掉
//   node scripts\check-emu.js --detail Pixel_6 打印 config.ini 摘要

const path = require('path')
const adb = require(path.join(__dirname, '..', 'src', 'main', 'adb'))
const emu = require(path.join(__dirname, '..', 'src', 'main', 'emulator'))

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : ''
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  adb.init(path.join(__dirname, '..', 'resources', 'platform-tools', 'adb.exe'))
  const info = emu.info()
  console.log('SDK      :', info.sdkPath || '(未找到)')
  console.log('emulator :', info.emulatorPath || '(未找到)')
  console.log('AVD 目录 :', info.avdHome, info.avdHomeExists ? '' : '(不存在)')

  const detail = flag('--detail')
  if (detail) {
    console.log(JSON.stringify(emu.detail(detail), null, 2))
    return
  }

  const startName = flag('--start')
  if (startName) {
    const r = emu.start(startName, { headless: !args.includes('--window'), cold: args.includes('--cold') })
    console.log('已拉起 pid=' + r.pid + ' headless=' + r.headless + ' args=' + r.args.join(' '))
    for (let i = 0; i < 50; i++) {
      await sleep(3000)
      const list = await emu.list()
      const a = (list.avds || []).find((x) => x.name === startName)
      if (a && a.running) {
        console.log(`启动成功：${a.display} → ${a.serial}（约 ${(i + 1) * 3} 秒）`)
        return
      }
      process.stdout.write('.')
    }
    console.log('\n150 秒内没等到 adb 认出这台模拟器')
    process.exitCode = 1
    return
  }

  const stopName = flag('--stop')
  if (stopName) {
    const r = await emu.stop(stopName)
    console.log('已停止：', r)
    return
  }

  const list = await emu.list()
  console.log(`\n共 ${list.avds.length} 个 AVD：`)
  for (const a of list.avds) {
    console.log(
      [
        a.running ? '[运行中]' : '[未启动]',
        a.display,
        `(${a.name})`,
        a.api ? 'API ' + a.api : a.target,
        a.abi,
        a.width && a.height ? `${a.width}x${a.height}` : '',
        a.ram ? a.ram + 'MB' : '',
        a.serial || ''
      ]
        .filter(Boolean)
        .join(' ')
    )
  }
}

main().catch((e) => {
  console.error('失败：', e.message)
  process.exitCode = 1
})
