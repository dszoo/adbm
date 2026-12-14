'use strict'

// 应用中文名 / 图标：设备上的 dumpsys 不含 label，只能把 APK 拉到本机用 aapt2 解析。
// 策略：按需解析（打开详情或点「补全名称」），解析结果落到本地缓存，第二次直接读缓存。

const fs = require('fs')
const path = require('path')
const os = require('os')
const zlib = require('zlib')
const { spawn, execFileSync } = require('child_process')
const adb = require('./adb')

let cacheDir = ''
let aapt = ''
let index = {} // pkg -> { label, vc, icon, at }
let idxFile = ''

function init(opts = {}) {
  cacheDir = opts.cacheDir || path.join(os.tmpdir(), 'adbtool-appcache')
  idxFile = path.join(cacheDir, 'index.json')
  try {
    fs.mkdirSync(cacheDir, { recursive: true })
  } catch {
    /* ignore */
  }
  try {
    index = JSON.parse(fs.readFileSync(idxFile, 'utf8')) || {}
  } catch {
    index = {}
  }
  aapt = opts.aapt || findAapt() || ''
}

function findAapt() {
  const cands = []
  if (process.env.AAPT2) cands.push(process.env.AAPT2)
  // 打包后随包携带（extraResources，asar 里的 exe 不能直接执行）
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'aapt2', 'aapt2.exe'))
  // 源码运行时随包携带
  cands.push(path.join(__dirname, '..', '..', 'resources', 'aapt2', 'aapt2.exe'))
  // 本机 Android SDK
  for (const root of [process.env.ANDROID_SDK_ROOT, process.env.ANDROID_HOME, 'D:\\Env\\Windows\\android\\sdk']) {
    if (!root) continue
    const bt = path.join(root, 'build-tools')
    try {
      for (const v of fs.readdirSync(bt).sort().reverse()) {
        cands.push(path.join(bt, v, 'aapt2.exe'))
        cands.push(path.join(bt, v, 'aapt.exe'))
      }
    } catch {
      /* ignore */
    }
  }
  for (const c of cands) {
    try {
      if (c && fs.existsSync(c)) return c
    } catch {
      /* ignore */
    }
  }
  // PATH 里找
  for (const name of ['aapt2.exe', 'aapt.exe']) {
    try {
      const out = execFileSync('where', [name], { encoding: 'utf8', windowsHide: true })
      const first = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0]
      if (first && fs.existsSync(first)) return first
    } catch {
      /* ignore */
    }
  }
  return ''
}

function setAapt(p) {
  aapt = p || findAapt() || ''
}

function getAapt() {
  return aapt
}

function list() {
  return index
}

function saveIndex() {
  try {
    fs.writeFileSync(idxFile, JSON.stringify(index, null, 2), 'utf8')
  } catch {
    /* ignore */
  }
}

function cacheGet(pkg, vc) {
  const it = index[pkg]
  if (!it) return null
  if (vc && it.vc && String(it.vc) !== String(vc)) return null
  if (!it.icon || !fs.existsSync(path.join(cacheDir, it.icon))) {
    return it.label ? { label: it.label, icon: '', vc: it.vc } : null
  }
  return { label: it.label, icon: path.join(cacheDir, it.icon), vc: it.vc }
}

/** 设备上的 base.apk 路径 */
async function pmPath(serial, pkg) {
  const r = await adb.shell(serial, `pm path ${pkg}`, { timeout: 20000 })
  const text = (r.stdout || '') + (r.stderr || '')
  const lines = text.split(/\r?\n/).filter((l) => l.startsWith('package:'))
  const paths = lines.map((l) => l.slice(8).trim())
  const base = paths.find((p) => /base\.apk$/i.test(p)) || paths[0] || ''
  return base
}

async function remoteSize(serial, remote) {
  const r = await adb.shell(serial, `stat -c %s '${remote}' 2>/dev/null || echo 0`, { timeout: 15000 })
  return Number(((r.stdout || '').trim().split(/\r?\n/).pop() || '0').trim()) || 0
}

/** 拉取单个文件到本地，按字节轮询回报进度（adb pull 在管道下不输出百分比） */
async function pullWithProgress(serial, remote, local, onPct) {
  try {
    fs.unlinkSync(local)
  } catch {
    /* ignore */
  }
  const total = await remoteSize(serial, remote)
  const task = adb.run(['-s', serial, 'pull', remote, local], {
    timeout: 1800000,
    noLog: true,
    kind: 'pull'
  })
  let timer = null
  if (total > 0 && typeof onPct === 'function') {
    timer = setInterval(() => {
      let cur = 0
      try {
        cur = fs.statSync(local).size
      } catch {
        cur = 0
      }
      onPct(Math.max(1, Math.min(99, Math.round((cur / total) * 100))), cur, total)
    }, 400)
  }
  const r = await task
  if (timer) clearInterval(timer)
  if (typeof onPct === 'function') onPct(100, total, total)
  return r
}

// ---------------------------------------------------------------- 极简 ZIP 读取（只取一个成员）

function readZipEntry(buf, name) {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return null
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) return null
    const method = buf.readUInt16LE(off + 10)
    const csize = buf.readUInt32LE(off + 20)
    const nlen = buf.readUInt16LE(off + 28)
    const elen = buf.readUInt16LE(off + 30)
    const clen = buf.readUInt16LE(off + 32)
    const lho = buf.readUInt32LE(off + 42)
    const nm = buf.toString('utf8', off + 46, off + 46 + nlen)
    if (nm === name) {
      const lnlen = buf.readUInt16LE(lho + 26)
      const lelen = buf.readUInt16LE(lho + 28)
      const start = lho + 30 + lnlen + lelen
      const data = buf.subarray(start, start + csize)
      if (method === 0) return Buffer.from(data)
      if (method === 8) return zlib.inflateRawSync(data)
      return null
    }
    off += 46 + nlen + elen + clen
  }
  return null
}

// ---------------------------------------------------------------- 远端「只取关键段」快路径
// 手机上的 APK 动辄几十上百 MB，无线链路 0.4 MB/s 全量拉要几分钟。
// 这里只读 ZIP 目录 + AndroidManifest.xml + resources.arsc + 图标，拼一个临时 APK 给 aapt2，
// 通常 1–5 MB 就能出名字和图标。

function crc32(buf) {
  let c
  const table = crc32.table || (crc32.table = (() => {
    const t = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      t[n] = c
    }
    return t
  })())
  let crc = -1
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff]
  return (crc ^ -1) >>> 0
}

/** 用 store（不压缩）方式拼一个最小 ZIP，只放 aapt2 需要的文件 */
function makeZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8')
    const crc = crc32(f.data)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0, 6)
    lh.writeUInt16LE(0, 8) // store
    lh.writeUInt16LE(0, 10)
    lh.writeUInt16LE(0, 12)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(f.data.length, 18)
    lh.writeUInt32LE(f.data.length, 22)
    lh.writeUInt16LE(name.length, 26)
    lh.writeUInt16LE(0, 28)
    locals.push(lh, name, f.data)

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0, 8)
    ch.writeUInt16LE(0, 10)
    ch.writeUInt16LE(0, 12)
    ch.writeUInt16LE(0, 14)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(f.data.length, 20)
    ch.writeUInt32LE(f.data.length, 24)
    ch.writeUInt16LE(name.length, 28)
    ch.writeUInt16LE(0, 30)
    ch.writeUInt16LE(0, 32)
    ch.writeUInt16LE(0, 34)
    ch.writeUInt16LE(0, 36)
    ch.writeUInt32LE(0, 38)
    ch.writeUInt32LE(offset, 42)
    centrals.push(ch, name)
    offset += 30 + name.length + f.data.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

/** 按 1-based 起点读远端文件的一段（走 exec-out，避免二进制被换行转换） */
async function fetchRange(serial, remote, start, len, timeout = 900000) {
  const cmd = `tail -c +${start} '${remote}' | head -c ${len}`
  const r = await adb.runBuffer(['-s', serial, 'exec-out', cmd], { timeout })
  const buf = r.buffer || Buffer.alloc(0)
  if (!r.ok && buf.length === 0) throw new Error((r.stderr || '读取失败').trim().slice(0, 120))
  return buf
}

/** 读远端 APK 的 ZIP 目录，返回 name -> {method, csize, lho} */
async function remoteZipIndex(serial, remote, size) {
  const tailLen = Math.min(size, 1024 * 1024)
  const tailStart = size - tailLen
  const tail = await fetchRange(serial, remote, tailStart + 1, tailLen)
  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('读不到 ZIP 目录')
  const count = tail.readUInt16LE(eocd + 10)
  const cdStart = tail.readUInt32LE(eocd + 16)
  let off = cdStart - tailStart
  const map = new Map()
  for (let i = 0; i < count; i++) {
    if (off < 0 || off + 46 > tail.length) break
    if (tail.readUInt32LE(off) !== 0x02014b50) break
    const method = tail.readUInt16LE(off + 10)
    const csize = tail.readUInt32LE(off + 20)
    const nlen = tail.readUInt16LE(off + 28)
    const elen = tail.readUInt16LE(off + 30)
    const clen = tail.readUInt16LE(off + 32)
    const lho = tail.readUInt32LE(off + 42)
    const nm = tail.toString('utf8', off + 46, off + 46 + nlen)
    map.set(nm, { method, csize, lho })
    off += 46 + nlen + elen + clen
  }
  return map
}

/** 从远端 APK 里取一个成员的原始（未解压）数据；大成员按 4MB 分块读，便于回报进度 */
async function fetchRemoteEntry(serial, remote, ent, onBytes) {
  const head = await fetchRange(serial, remote, ent.lho + 1, 30)
  if (head.length < 30) throw new Error('读不到成员头')
  const nlen = head.readUInt16LE(26)
  const elen = head.readUInt16LE(28)
  const start = ent.lho + 30 + nlen + elen
  let raw
  if (ent.csize > 8 * 1048576 && typeof onBytes === 'function') {
    const CHUNK = 4 * 1048576
    const parts = []
    let got = 0
    while (got < ent.csize) {
      const want = Math.min(CHUNK, ent.csize - got)
      const part = await fetchRange(serial, remote, start + got + 1, want)
      if (!part.length) break
      parts.push(part)
      got += part.length
      onBytes(got)
      if (part.length < want) break
    }
    raw = Buffer.concat(parts)
  } else {
    raw = await fetchRange(serial, remote, start + 1, ent.csize)
  }
  if (raw.length < ent.csize) throw new Error(`成员数据不完整（${raw.length}/${ent.csize}）`)
  if (ent.method === 0) return raw
  if (ent.method === 8) return zlib.inflateRawSync(raw)
  throw new Error('不支持的压缩方式')
}

/** 快路径：只取 manifest + resources.arsc + 图标 */
async function quickParse(serial, remote, onPct) {
  const size = await remoteSize(serial, remote)
  if (!size) throw new Error('读不到 APK 大小')
  onPct && onPct(8, 0, size)
  const map = await remoteZipIndex(serial, remote, size)
  const man = map.get('AndroidManifest.xml')
  const arsc = map.get('resources.arsc')
  if (!man || !arsc) throw new Error('这个 APK 结构不标准（缺 manifest / resources.arsc）')
  const payload = man.csize + arsc.csize
  onPct && onPct(20, 0, size)
  const manBuf = await fetchRemoteEntry(serial, remote, man)
  onPct && onPct(20 + (man.csize / payload) * 55, payload, size)
  const arscBuf = await fetchRemoteEntry(serial, remote, arsc, (got) => {
    const pct = 20 + ((man.csize + got) / payload) * 55
    onPct && onPct(pct, man.csize + got, size)
  })
  onPct && onPct(80, payload, size)

  const tmp = path.join(os.tmpdir(), `adbtool-slim-${process.pid}-${Date.now()}.apk`)
  try {
    fs.writeFileSync(tmp, makeZip([{ name: 'AndroidManifest.xml', data: manBuf }, { name: 'resources.arsc', data: arscBuf }]))
    const badging = await runAapt(['dump', 'badging', tmp])
    if (!badging.ok) throw new Error('aapt2 解析失败：' + (badging.err || '').trim().slice(0, 120))
    const { label, icon } = parseBadging(badging.out)
    let iconBuf = null
    if (icon) {
      const ent = map.get(icon)
      if (ent) {
        try {
          iconBuf = await fetchRemoteEntry(serial, remote, ent)
        } catch {
          iconBuf = null
        }
      }
    }
    return { label, iconBuf }
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- aapt 解析

function runAapt(args, timeout = 60000) {
  return new Promise((resolve) => {
    if (!aapt) {
      resolve({ ok: false, out: '', err: '没找到 aapt2.exe' })
      return
    }
    let child
    try {
      child = spawn(aapt, args, { windowsHide: true })
    } catch (e) {
      resolve({ ok: false, out: '', err: e.message })
      return
    }
    const chunks = []
    const errs = []
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }, timeout)
    child.stdout.on('data', (d) => chunks.push(d))
    child.stderr.on('data', (d) => errs.push(d))
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, out: '', err: e.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({
        ok: code === 0,
        out: Buffer.concat(chunks).toString('utf8'),
        err: Buffer.concat(errs).toString('utf8')
      })
    })
  })
}

function parseBadging(text) {
  const lines = text.split(/\r?\n/)
  let label = ''
  let icon = ''
  const icons = {}
  for (const line of lines) {
    let m = line.match(/^application-label(?:-([a-zA-Z-]+))?:'(.*)'$/)
    if (m) {
      const loc = (m[1] || '').toLowerCase()
      if (!loc && !label) label = m[2]
      if (loc === 'zh' || loc === 'zh-cn') label = m[2]
      continue
    }
    m = line.match(/^application-icon-(\d+):'(.*)'$/)
    if (m) {
      icons[Number(m[1])] = m[2]
      continue
    }
    m = line.match(/^application: label='(.*?)' icon='(.*?)'/)
    if (m) {
      if (!label) label = m[1]
      if (!icon) icon = m[2]
    }
  }
  const best = Object.keys(icons)
    .map(Number)
    .sort((a, b) => b - a)[0]
  if (best) icon = icons[best]
  return { label, icon }
}

/**
 * 解析一个包的中文名与图标。命中缓存直接返回。
 * onProgress({phase, pct, detail})
 */
async function resolve(serial, pkg, vc, onProgress) {
  const hit = cacheGet(pkg, vc)
  if (hit) return { ...hit, cached: true }
  if (!aapt) {
    throw new Error('缺少 aapt2.exe：放到 resources\\aapt2\\aapt2.exe，或设置 ANDROID_HOME')
  }
  const say = (phase, pct, detail) => {
    if (typeof onProgress === 'function') onProgress({ phase, pct: pct == null ? null : Math.round(pct), detail: detail || '' })
  }

  say('定位 APK', 2)
  const remote = await pmPath(serial, pkg)
  if (!remote) throw new Error('设备上找不到这个包的 apk 路径')

  // 优先只取关键段（几 MB），失败再退回全量拉取
  let parsed = null
  try {
    parsed = await quickParse(serial, remote, (pct, got, total) => {
      say('读取 APK 关键段', pct, total ? `约 ${(got / 1048576).toFixed(1)} MB / 包体 ${(total / 1048576).toFixed(1)} MB` : '')
    })
  } catch (e) {
    say('快读失败，改为完整拉取', 5, e.message)
  }

  if (!parsed) {
    const tmp = path.join(os.tmpdir(), `adbtool-apk-${process.pid}-${Date.now()}.apk`)
    try {
      const r = await pullWithProgress(serial, remote, tmp, (pct, cur, total) => {
        say('拉取 APK', 5 + pct * 0.8, total ? `${(cur / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB` : '')
      })
      if (!r.ok || !fs.existsSync(tmp)) throw new Error('拉取 APK 失败：' + ((r.stderr || '').trim() || '未知原因'))
      say('解析名称', 88)
      const badging = await runAapt(['dump', 'badging', tmp])
      if (!badging.ok) throw new Error('aapt2 解析失败：' + (badging.err || '').trim().slice(0, 120))
      const b = parseBadging(badging.out)
      let iconBuf = null
      if (b.icon) {
        try {
          iconBuf = readZipEntry(fs.readFileSync(tmp), b.icon)
        } catch {
          iconBuf = null
        }
      }
      parsed = { label: b.label, iconBuf }
    } finally {
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* ignore */
      }
    }
  }

  say('保存缓存', 94)
  let iconFile = ''
  if (parsed.iconBuf && parsed.iconBuf.length > 100) {
    const name = `${pkg}@${vc || 0}.png`
    try {
      fs.writeFileSync(path.join(cacheDir, name), parsed.iconBuf)
      iconFile = name
    } catch {
      /* 图标写不进去就只存名字 */
    }
  }
  index[pkg] = { label: parsed.label || '', vc: vc || 0, icon: iconFile, at: Date.now() }
  saveIndex()
  say('完成', 100)
  return {
    label: parsed.label || '',
    icon: iconFile ? path.join(cacheDir, iconFile) : '',
    vc: vc || 0,
    cached: false
  }
}

function clearCache() {
  for (const k of Object.keys(index)) {
    const ic = index[k].icon
    if (ic) {
      try {
        fs.unlinkSync(path.join(cacheDir, ic))
      } catch {
        /* ignore */
      }
    }
  }
  index = {}
  saveIndex()
  return true
}

module.exports = {
  init,
  setAapt,
  getAapt,
  findAapt,
  list,
  cacheGet,
  resolve,
  clearCache,
  // 调试用
  _debug: { quickParse, remoteZipIndex, fetchRange, remoteSize, pmPath, makeZip, crc32 }
}
