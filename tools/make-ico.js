// 把多个 PNG 打包成 Windows .ico（Vista+ 支持 PNG 压缩条目）
// 用法：node tools/make-ico.js out.ico 16:a.png 24:b.png ...
const fs = require('fs')

const [, , outPath, ...pairs] = process.argv
if (!outPath || !pairs.length) {
  console.error('用法: node make-ico.js out.ico 16:icon-16.png [24:... 32:...]')
  process.exit(1)
}

const items = pairs.map((p) => {
  const m = String(p).match(/^(\d+):(.+)$/)
  if (!m) throw new Error('参数要写成 尺寸:文件，例如 32:icon-32.png → ' + p)
  const png = fs.readFileSync(m[2])
  return { size: Number(m[1]), png }
})

const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0) // reserved
header.writeUInt16LE(1, 2) // type = icon
header.writeUInt16LE(items.length, 4)

const dir = Buffer.alloc(16 * items.length)
let offset = 6 + dir.length
items.forEach((it, i) => {
  const b = i * 16
  dir.writeUInt8(it.size >= 256 ? 0 : it.size, b + 0) // width
  dir.writeUInt8(it.size >= 256 ? 0 : it.size, b + 1) // height
  dir.writeUInt8(0, b + 2) // 调色板
  dir.writeUInt8(0, b + 3) // reserved
  dir.writeUInt16LE(1, b + 4) // color planes
  dir.writeUInt16LE(32, b + 6) // bpp
  dir.writeUInt32LE(it.png.length, b + 8)
  dir.writeUInt32LE(offset, b + 12)
  offset += it.png.length
})

fs.writeFileSync(outPath, Buffer.concat([header, dir, ...items.map((i) => i.png)]))
console.log(outPath + '  ' + items.map((i) => i.size + 'px').join(' / '))
