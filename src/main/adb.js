'use strict'

/**
 * adb 交互层：所有对 adb.exe 的调用都从这里走
 * 设计原则：不实现 ADB 协议，直接 spawn 官方 adb.exe，稳定可靠
 */

const { spawn, execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')
const toolchain = require('./toolchain')

let adbPath = null
let adbSource = 'none'
/** 所有在跑的子进程，退出时统一清理 */
const children = new Set()
/** logcat 流：serial -> child */
const logcatStreams = new Map()

// ---------------------------------------------------------------- 路径探测
// 具体顺序见 toolchain.js（手动 → ADB_PATH → PATH → SDK 常见位置 → 随包兜底）

function findAdb() {
  return toolchain.resolveAdb('').path
}

function init(savedPath) {
  const r = toolchain.resolveAdb(savedPath || '')
  adbPath = r.path || null
  adbSource = r.path ? r.source : 'none'
  return adbPath
}

function getAdbPath() {
  return adbPath
}

/** 当前 adb 的来历：manual / bundled / env / path / sdk */
function getAdbInfo() {
  return {
    path: adbPath || '',
    source: adbSource,
    sourceText: toolchain.SOURCE_TEXT[adbSource] || '',
    exists: !!adbPath && fs.existsSync(adbPath),
    candidates: toolchain.resolveAdb(adbSource === 'manual' ? adbPath : '').candidates
  }
}

function setAdbPath(p) {
  if (!p || !fs.existsSync(p)) throw new Error('adb 路径不存在：' + p)
  adbPath = p
  adbSource = 'manual'
  return adbPath
}

// ---------------------------------------------------------------- 基础执行

/** 命令日志（体验收尾：可回看/复制/重放） */
const cmdLog = []
let cmdSeq = 0
const CMD_LOG_MAX = 600

function logCmd(args, startedAt, result, extra = {}) {
  const ms = Date.now() - startedAt
  const text = ((result && (result.stdout || result.stderr)) || '').trim()
  const entry = {
    id: ++cmdSeq,
    ts: startedAt,
    ms,
    args,
    cmd: 'adb ' + args.join(' '),
    ok: !!(result && result.ok),
    code: result ? result.code : -1,
    out: text.length > 1200 ? text.slice(0, 1200) + '\n…（已截断）' : text,
    kind: extra.kind || ''
  }
  cmdLog.push(entry)
  if (cmdLog.length > CMD_LOG_MAX) cmdLog.splice(0, cmdLog.length - CMD_LOG_MAX)
  return entry
}

function getCmdLog() {
  return cmdLog
}

function clearCmdLog() {
  cmdLog.length = 0
}

/** 重放一条历史命令（只允许 adb 参数级重放，不执行拼接的 shell 字符串） */
async function replayCmd(id) {
  const entry = cmdLog.find((x) => x.id === Number(id))
  if (!entry) throw new Error('这条命令已被清理')
  const r = await run(entry.args.slice(), { timeout: 60000, kind: 'replay' })
  return { ok: r.ok, code: r.code, out: ((r.stdout || '') + (r.stderr || '')).trim().slice(0, 4000) }
}

function run(args, opts = {}) {
  return new Promise((resolve) => {
    if (!adbPath) {
      const r = {
        ok: false,
        code: -1,
        stdout: '',
        stderr: '未找到 adb 可执行文件，请点右下角「选择 adb」指定路径'
      }
      if (!opts.noLog) logCmd(args, Date.now(), r, { kind: opts.kind })
      resolve(r)
      return
    }
    const startedAt = Date.now()
    let child
    try {
      child = spawn(adbPath, args, { windowsHide: true })
    } catch (e) {
      const r = { ok: false, code: -1, stdout: '', stderr: e.message }
      if (!opts.noLog) logCmd(args, startedAt, r, { kind: opts.kind })
      resolve(r)
      return
    }
    children.add(child)
    let out = ''
    let err = ''
    let settled = false
    const finish = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      children.delete(child)
      if (!opts.noLog) logCmd(args, startedAt, r, { kind: opts.kind })
      resolve(r)
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish({ ok: false, code: -2, stdout: out, stderr: '命令超时（' + (opts.timeout || 20000) + 'ms）' })
    }, opts.timeout || 20000)

    child.stdout.on('data', (d) => {
      out += d.toString('utf8')
    })
    child.stderr.on('data', (d) => {
      err += d.toString('utf8')
    })
    child.on('error', (e) => finish({ ok: false, code: -1, stdout: out, stderr: e.message }))
    child.on('close', (code) => finish({ ok: code === 0, code, stdout: out, stderr: err }))
  })
}

function runBuffer(args, opts = {}) {
  return new Promise((resolve) => {
    if (!adbPath) {
      resolve({ ok: false, code: -1, buffer: Buffer.alloc(0), stderr: '未找到 adb' })
      return
    }
    const child = spawn(adbPath, args, { windowsHide: true })
    children.add(child)
    const chunks = []
    let err = ''
    let settled = false
    const finish = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      children.delete(child)
      resolve(r)
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish({ ok: false, code: -2, buffer: Buffer.concat(chunks), stderr: '命令超时' })
    }, opts.timeout || 20000)

    child.stdout.on('data', (d) => chunks.push(d))
    child.stderr.on('data', (d) => {
      err += d.toString('utf8')
    })
    child.on('error', (e) =>
      finish({ ok: false, code: -1, buffer: Buffer.concat(chunks), stderr: e.message })
    )
    child.on('close', (code) =>
      finish({ ok: code === 0, code, buffer: Buffer.concat(chunks), stderr: err })
    )
  })
}

/** 单台设备上执行 shell 命令 */
function shell(serial, cmd, opts = {}) {
  return run(['-s', serial, 'shell', cmd], opts)
}

async function shellText(serial, cmd, opts = {}) {
  const r = await shell(serial, cmd, opts)
  return (r.stdout || '') + (r.ok ? '' : r.stderr || '')
}

// ---------------------------------------------------------------- 服务管理

async function version() {
  const r = await run(['version'], { timeout: 8000 })
  const raw = (r.stdout || '') + (r.stderr || '')
  const m = raw.match(/Android Debug Bridge version ([\d.]+)/)
  const v = raw.match(/Version ([\d.]+[-\w]*)/)
  return {
    ok: r.ok,
    clientVersion: m ? m[1] : '',
    buildVersion: v ? v[1] : '',
    path: adbPath,
    source: adbSource,
    sourceText: toolchain.SOURCE_TEXT[adbSource] || '',
    raw
  }
}

async function startServer() {
  return run(['start-server'], { timeout: 20000 })
}

async function killServer() {
  return run(['kill-server'], { timeout: 15000 })
}

async function restartServer() {
  await killServer()
  await new Promise((r) => setTimeout(r, 400))
  const r = await startServer()
  return r
}

// ---------------------------------------------------------------- 设备列表

function parseDeviceLine(line) {
  const parts = line.trim().split(/\s+/)
  if (parts.length < 2) return null
  const serial = parts[0]
  const state = parts[1]
  const info = {}
  for (let i = 2; i < parts.length; i++) {
    const idx = parts[i].indexOf(':')
    if (idx > 0) info[parts[i].slice(0, idx)] = parts[i].slice(idx + 1)
  }
  // mDNS 自动发现的设备，序列号形如 adb-XXXX-YYYY._adb-tls-connect._tcp
  const mdns = /_adb-tls-connect\._tcp$/i.test(serial)
  const hasPort = /^\d+\.\d+\.\d+\.\d+:\d+$/.test(serial)
  return {
    serial,
    state,
    model: (info.model || '').replace(/_/g, ' '),
    product: info.product || '',
    device: info.device || '',
    transportId: info.transport_id || '',
    mdns,
    wireless: hasPort || mdns,
    host: hasPort ? serial.split(':')[0] : '',
    port: hasPort ? serial.split(':')[1] : '',
    addr: hasPort ? serial : ''
  }
}

async function listDevices() {
  // 2 秒轮询会一直调这两个命令，不进命令日志，日志里只留用户动作触发的调用
  const r = await run(['devices', '-l'], { timeout: 12000, noLog: true, kind: 'poll' })
  const raw = (r.stdout || '') + '\n' + (r.stderr || '')
  const devices = []
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    if (/^List of devices/i.test(t)) continue
    if (/^\*/.test(t)) continue
    if (/^(adb server|daemon|error:|failed)/i.test(t)) continue
    const d = parseDeviceLine(t)
    if (d && d.state) devices.push(d)
  }

  // mDNS 设备的真实 IP:端口，从 mdns 服务表里补全，界面显示更友好
  const mdnsDevices = devices.filter((d) => d.mdns && !d.addr)
  if (mdnsDevices.length) {
    try {
      const svcs = await mdnsServicesCached()
      for (const d of mdnsDevices) {
        const key = d.serial.replace(/\.?_adb-tls-connect\._tcp$/i, '')
        const s = svcs.find((x) => x.name === key || x.name === d.serial)
        if (s) {
          d.host = s.host
          d.port = s.port
          d.addr = `${s.host}:${s.port}`
        }
      }
    } catch {
      /* 拿不到就退回显示序列号 */
    }
  }
  return { ok: r.ok, devices, raw }
}

// mdns 服务表 8 秒内复用，避免每 2 秒重新扫一次
let mdnsCache = { at: 0, list: [] }
async function mdnsServicesCached() {
  if (Date.now() - mdnsCache.at < 8000 && mdnsCache.list.length) return mdnsCache.list
  const m = await run(['mdns', 'services'], { timeout: 6000, noLog: true, kind: 'poll' })
  const list = parseMdns((m.stdout || '') + (m.stderr || ''))
  mdnsCache = { at: Date.now(), list }
  return list
}

const STATE_TEXT = {
  device: '在线',
  offline: '离线',
  unauthorized: '未授权',
  authorizing: '等待授权',
  recovery: 'Recovery',
  bootloader: 'Bootloader',
  sideload: 'Sideload',
  connecting: '连接中',
  unknown: '未知',
  'no permissions': '无权限'
}

// ---------------------------------------------------------------- 设备信息

function parseProps(text) {
  const props = {}
  const re = /^\[([^\]]+)\]: \[(.*)\]$/gm
  let m
  while ((m = re.exec(text))) props[m[1]] = m[2]
  return props
}

function pick(props, keys, fallback = '') {
  for (const k of keys) {
    if (props[k] !== undefined && props[k] !== '') return props[k]
  }
  return fallback
}

function humanSize(bytes) {
  if (!bytes || bytes <= 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let n = bytes
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return n.toFixed(n >= 100 || i === 0 ? 0 : 1) + ' ' + units[i]
}

async function deviceInfo(serial) {
  const propsR = await shell(serial, 'getprop', { timeout: 20000 })
  const props = parseProps(propsR.stdout || '')
  if (!propsR.ok || !Object.keys(props).length) {
    throw new Error('读取设备信息失败：' + ((propsR.stderr || '').trim() || '设备无响应'))
  }

  const [sizeR, densityR, battR, dfR, ipR] = await Promise.all([
    shell(serial, 'wm size', { timeout: 8000 }),
    shell(serial, 'wm density', { timeout: 8000 }),
    shell(serial, 'dumpsys battery', { timeout: 10000 }),
    shell(serial, 'df /data', { timeout: 10000 }),
    shell(serial, "ip -f inet addr show wlan0 2>/dev/null || ifconfig wlan0 2>/dev/null", {
      timeout: 8000
    })
  ])

  const sizeText = sizeR.stdout || ''
  const phys = sizeText.match(/Physical size:\s*(\d+)x(\d+)/)
  const override = sizeText.match(/Override size:\s*(\d+)x(\d+)/)
  const densityText = densityR.stdout || ''
  const dPhys = densityText.match(/Physical density:\s*(\d+)/)
  const dOverride = densityText.match(/Override density:\s*(\d+)/)

  const batt = {}
  for (const line of (battR.stdout || '').split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i > 0) batt[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }

  let storage = null
  const dfLines = (dfR.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^\//.test(s))
  if (dfLines.length) {
    const cols = dfLines[dfLines.length - 1].split(/\s+/)
    if (cols.length >= 4) {
      const total = Number(cols[1]) * 1024
      const used = Number(cols[2]) * 1024
      const free = Number(cols[3]) * 1024
      if (total > 0) storage = { total, used, free, pct: Math.round((used / total) * 100) }
    }
  }

  const ipMatch = (ipR.stdout || '').match(/inet\s+(?:\d+\.\d+\.\d+\.\d+)/)
  const lanIp = ipMatch ? ipMatch[0].replace(/inet\s+/, '') : pick(props, ['dhcp.wlan0.ipaddress'])

  return {
    serial,
    brand: pick(props, ['ro.product.brand', 'ro.product.manufacturer']),
    model: pick(props, ['ro.product.model', 'ro.product.vendor.model']),
    marketName: pick(props, ['ro.product.marketname', 'ro.config.marketing_name']),
    device: pick(props, ['ro.product.device']),
    android: pick(props, ['ro.build.version.release']),
    sdk: pick(props, ['ro.build.version.sdk']),
    abi: pick(props, ['ro.product.cpu.abi']),
    soc: pick(props, ['ro.soc.model', 'ro.board.platform', 'ro.hardware']),
    resolution: phys ? `${phys[1]}×${phys[2]}` : '',
    resolutionOverride: override ? `${override[1]}×${override[2]}` : '',
    density: dPhys ? dPhys[1] : '',
    densityOverride: dOverride ? dOverride[1] : '',
    battery: {
      level: batt.level ? Number(batt.level) : null,
      status: batt.status || '',
      temperature: batt.temperature ? (Number(batt.temperature) / 10).toFixed(1) : '',
      voltage: batt.voltage || '',
      charging: batt['AC powered'] === 'true' || batt['USB powered'] === 'true' || batt['Wireless powered'] === 'true',
      health: batt.health || ''
    },
    storage,
    storageText: storage
      ? `${humanSize(storage.used)} / ${humanSize(storage.total)}（${storage.pct}%）`
      : '',
    lanIp: lanIp || '',
    uptime: pick(props, ['ro.build.date']),
    fingerprint: pick(props, ['ro.build.fingerprint'])
  }
}

// ---------------------------------------------------------------- 无线调试

/** 解析 adb mdns services 输出 */
function parseMdns(text) {
  const list = []
  for (const line of (text || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t || /^List of discovered/i.test(t)) continue
    const cols = t.split(/\t+/).filter(Boolean)
    if (cols.length < 3) continue
    const [name, type, addr] = cols
    const i = addr.lastIndexOf(':')
    if (i < 0) continue
    list.push({
      name,
      type,
      host: addr.slice(0, i),
      port: addr.slice(i + 1),
      pairing: /pairing/i.test(type),
      connect: /connect/i.test(type)
    })
  }
  return list
}

async function scanMdns() {
  try {
    await run(['mdns', 'check'], { timeout: 6000 })
  } catch {
    /* ignore */
  }
  const r = await run(['mdns', 'services'], { timeout: 12000 })
  const raw = (r.stdout || '') + (r.stderr || '')
  return { services: parseMdns(raw), raw }
}

async function pair(host, port, code) {
  const target = port ? `${host}:${port}` : host
  const r = await run(['pair', target, String(code).trim()], { timeout: 45000 })
  const raw = ((r.stdout || '') + '\n' + (r.stderr || '')).trim()
  const success = /Successfully paired/i.test(raw)
  return { success, raw, target }
}

async function connect(host, port) {
  const target = port ? `${host}:${port}` : host
  const r = await run(['connect', target], { timeout: 25000 })
  const raw = ((r.stdout || '') + '\n' + (r.stderr || '')).trim()
  const lower = raw.toLowerCase()
  let success =
    /connected to/i.test(raw) && !/failed|cannot|unable|refused|timed out/i.test(lower)
  let reason = success ? '' : classifyConnError(raw)

  // adb 会先回 connected，但握手没成时设备是 offline / unauthorized，
  // 这种情况再问一次设备列表，避免把"端口通了"当成"能用了"
  if (success) {
    const state = await waitDeviceState(target, 4, 350)
    if (state === 'device') {
      success = true
    } else if (state === 'offline') {
      success = false
      reason = '端口通了但设备 offline：手机端没完成握手，重开一次「无线调试」再连'
    } else if (state === 'unauthorized') {
      success = false
      reason = '端口通了但未授权：看手机屏幕点「允许」'
    } else {
      success = false
      reason = 'adb 回已连接，但设备没出现在列表里：多半是端口过期了，重开「无线调试」'
    }
  }
  return { success, raw, target, reason, state: success ? 'device' : '' }
}

/** ping 设备列表直到目标出现或次数用完，返回 device/offline/unauthorized/'' */
async function waitDeviceState(target, tries = 4, gap = 350) {
  for (let i = 0; i < tries; i++) {
    const res = await listDevices()
    const list = (res && res.devices) || []
    const d = list.find((x) => x.serial === target)
    if (d && d.state) return d.state
    if (i < tries - 1) await new Promise((res) => setTimeout(res, gap))
  }
  return ''
}

async function disconnect(host, port) {
  const target = port ? `${host}:${port}` : host
  const r = await run(target ? ['disconnect', target] : ['disconnect'], { timeout: 15000 })
  return { raw: ((r.stdout || '') + (r.stderr || '')).trim() }
}

/** 把 USB 设备切成无线模式，返回 <ip>:5555 */
async function enableTcpip(serial, port = 5555) {
  const r = await run(['-s', serial, 'tcpip', String(port)], { timeout: 20000 })
  let ip = ''
  const ipR = await shell(serial, "ip -f inet addr show wlan0 2>/dev/null || ifconfig wlan0")
  const m = (ipR.stdout || '').match(/inet\s+(\d+\.\d+\.\d+\.\d+)/)
  if (m) ip = m[1]
  return {
    raw: ((r.stdout || '') + (r.stderr || '')).trim(),
    ip,
    target: ip ? `${ip}:${port}` : ''
  }
}

/** 把 adb 的原始报错归成一句人话，界面直接用 */
function classifyConnError(raw) {
  const s = String(raw || '').toLowerCase()
  if (!s) return '连接失败（无输出），确认手机和电脑在同一 Wi-Fi'
  if (/no route to host|network is unreachable|unreachable/.test(s)) return '网络不可达：手机 IP 变了，或不在同一网段'
  if (/connection refused/.test(s)) return '端口拒绝连接：手机的「无线调试」被关掉或重启过，端口会变，请重新配对/扫码'
  if (/timed out|timeout/.test(s)) return '连接超时：可能不在同一 Wi-Fi，或被防火墙/公司网络隔离'
  if (/failed to authenticate|unauthorized|authentication/.test(s)) return '认证失败：需要在手机上确认授权，或重新配对'
  if (/cannot resolve host|unknown host|bad address/.test(s)) return 'IP 写错了或主机名解析不了'
  if (/already connected/.test(s)) return '已经连上了'
  if (/protocol fault|offline/.test(s)) return '协议异常：先 adb kill-server 再试'
  if (/device '.*' not found/.test(s)) return '设备没找到：先确认手机在线'
  return raw.split(/\r?\n/).filter(Boolean).pop().slice(0, 140)
}

/** 一次管理命令的往返耗时（ms），用来显示连接质量 */
async function latency(serial) {
  // 无线链路抖动大，取三次里最好的一次，避免偶发排队被判成"很慢"
  let best = null
  let lastErr = ''
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now()
    const r = await run(['-s', serial, 'shell', 'echo ok'], { timeout: 8000, noLog: true, kind: 'latency' })
    const ms = Date.now() - t0
    if (r.ok && /ok/.test(r.stdout || '')) {
      best = best == null ? ms : Math.min(best, ms)
    } else {
      lastErr = (r.stderr || '').trim()
    }
    if (best != null && best < 120) break
  }
  if (best == null) return { ok: false, ms: 0, error: lastErr || '无响应' }
  return { ok: true, ms: best, error: '' }
}

/** 一键诊断：adb、服务、端口、授权、无线可达性 */
async function diagnose() {
  const checks = []
  const push = (name, state, detail, hint) => checks.push({ name, state, detail, hint: hint || '' })

  const p = getAdbPath()
  if (!p) {
    push('adb 可执行文件', 'bad', '没找到 adb.exe', '点右下角「选择 adb」指定 platform-tools\\adb.exe')
  } else {
    const exists = fs.existsSync(p)
    push('adb 可执行文件', exists ? 'good' : 'bad', p, exists ? '' : '路径不存在，请重新指定')
  }

  // 用的是哪一个 adb：手动 / 环境变量 / PATH / SDK / 随包兜底
  if (p) {
    const info = getAdbInfo()
    const others = (info.candidates || []).filter(
      (it) => it.exists && it.path.toLowerCase() !== p.toLowerCase()
    )
    push(
      'adb 来源',
      'good',
      `${info.sourceText}：${p}`,
      info.source === 'manual'
        ? '手动指定的优先于系统 adb；想改回默认点下面「恢复自动选 adb」'
        : ''
    )
    if (others.length) {
      push(
        '其它 adb',
        'warn',
        others.map((it) => `${toolchain.SOURCE_TEXT[it.source] || it.source}：${it.path}`).join('\n'),
        '同一时间只该有一个 adb 在跟 5037 打交道，版本不同会互相杀 server'
      )
    }
  }

  const v = await version()
  const vText = v.clientVersion ? `${v.clientVersion}${v.buildVersion ? ' / ' + v.buildVersion : ''}` : ''
  push('adb 版本', vText ? 'good' : 'bad', vText || (v.raw || '').trim().split(/\r?\n/)[0] || '读不到版本', vText ? '' : '尝试「重启服务」，或重新指定 adb 路径')

  const srv = await startServer()
  push('adb 服务（5037）', srv.ok ? 'good' : 'bad', srv.ok ? '服务正常' : (srv.stderr || '启动失败'), srv.ok ? '' : '可能是 5037 端口被别的 adb 版本占用')

  // 5037 端口占用（Windows netstat）
  try {
    const { execFileSync } = require('child_process')
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    const lines = out.split(/\r?\n/).filter((l) => /:5037\b/.test(l))
    const listening = lines.find((l) => /LISTENING/i.test(l))
    push(
      '5037 端口',
      listening ? 'good' : 'warn',
      listening ? listening.trim().replace(/\s+/g, ' ') : '没有进程在监听 5037',
      listening ? '' : 'adb 服务没起来，点「重启服务」'
    )
  } catch {
    push('5037 端口', 'warn', '无法读取 netstat（可忽略）')
  }

  const devs = await listDevices()
  const online = (devs.devices || []).filter((d) => d.state === 'device')
  const unauth = (devs.devices || []).filter((d) => d.state === 'unauthorized')
  push(
    '设备连接',
    online.length ? 'good' : unauth.length ? 'warn' : 'warn',
    online.length
      ? `在线 ${online.length} 台：${online.map((d) => d.model || d.serial).join('、')}`
      : unauth.length
        ? '设备未授权'
        : '没有在线设备',
    unauth.length ? '在手机上点「允许 USB 调试」' : online.length ? '' : '插 USB 或先做无线配对'
  )

  if (online.length) {
    const d = online[0]
    const rt = await latency(d.serial)
    push(
      '指令往返延迟',
      rt.ok ? (rt.ms < 120 ? 'good' : rt.ms < 450 ? 'warn' : 'bad') : 'bad',
      rt.ok ? `${rt.ms} ms（${d.wireless ? '无线' : 'USB'}）` : rt.error || '无响应',
      rt.ok ? '' : '连接不稳，重开手机「无线调试」后重连'
    )
  }

  if (p) {
    try {
      const tmp = path.join(os.tmpdir(), 'adbtool-diag-' + Date.now() + '.txt')
      fs.writeFileSync(tmp, 'diag')
      const t0 = Date.now()
      const r = await run(['-s', online[0] ? online[0].serial : 'none', 'push', tmp, '/data/local/tmp/adbtool-diag.txt'], {
        timeout: 20000,
        noLog: true
      })
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      if (online[0]) {
        push('文件传输通道', r.ok ? 'good' : 'warn', r.ok ? `push 正常（${Date.now() - t0} ms）` : classifyConnError(r.stderr), r.ok ? '' : '可能是存储权限或空间不足')
      }
    } catch {
      /* ignore */
    }
  }

  return { checks, at: Date.now() }
}

// ---------------------------------------------------------------- 应用管理

function parseDumpsysPackages(text) {
  const map = new Map()
  let cur = null
  for (const line of text.split(/\r?\n/)) {
    const head = line.match(/^ {2}Package \[([^\]]+)\] /)
    if (head) {
      cur = { name: head[1] }
      map.set(cur.name, cur)
      continue
    }
    if (!cur) continue
    const t = line.trim()
    let m
    if (!cur.versionName && (m = t.match(/^versionName=(\S+)/))) {
      cur.versionName = m[1]
    } else if (!cur.versionCode && (m = t.match(/^versionCode=(\d+)/))) {
      cur.versionCode = m[1]
      const tg = t.match(/targetSdk=(\d+)/)
      if (tg) cur.targetSdk = tg[1]
      const mn = t.match(/minSdk=(\d+)/)
      if (mn) cur.minSdk = mn[1]
    } else if (!cur.firstInstall && (m = t.match(/^firstInstallTime=(.+)$/))) {
      cur.firstInstall = m[1].trim()
    } else if (!cur.codeDir && (m = t.match(/^codePath=(.+)$/))) {
      cur.codeDir = m[1].trim()
    } else if (!cur.dataDir && (m = t.match(/^dataDir=(.+)$/))) {
      cur.dataDir = m[1].trim()
    } else if (!cur.flags && (m = t.match(/^pkgFlags=\[(.*)\]$/))) {
      cur.flags = m[1]
    }
  }
  return map
}

/** pm list packages 输出 → [{pkg, apk, code}]（兼容 --show-versioncode） */
function parsePkgList(text) {
  const out = []
  for (const line of (text || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t.startsWith('package:')) continue
    let body = t.slice(8)
    let code = ''
    const ci = body.lastIndexOf(' versionCode:')
    if (ci >= 0) {
      code = body.slice(ci + ' versionCode:'.length).trim()
      body = body.slice(0, ci)
    }
    const ei = body.lastIndexOf('=')
    const apk = ei >= 0 ? body.slice(0, ei) : ''
    const pkg = (ei >= 0 ? body.slice(ei + 1) : body).trim()
    if (pkg) out.push({ pkg, apk: apk.trim(), code })
  }
  return out
}

function parseNameSet(text) {
  const set = new Set()
  for (const line of (text || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t.startsWith('package:')) continue
    const body = t.slice(8)
    const ci = body.lastIndexOf(' versionCode:')
    set.add((ci >= 0 ? body.slice(0, ci) : body).trim())
  }
  return set
}

/**
 * 快速列表：只跑 3 条轻量命令（1–3 秒），先让界面出结果
 * 版本名/安装时间由 appsMeta() 在后台补全
 */
async function listAppsFast(serial) {
  const [thirdR, sysR, disabledR] = await Promise.all([
    shell(serial, 'pm list packages -3 -f --show-versioncode --user 0', { timeout: 40000 }),
    shell(serial, 'pm list packages -s --show-versioncode --user 0', { timeout: 40000 }),
    shell(serial, 'pm list packages -d --user 0', { timeout: 40000 })
  ])

  const third = parsePkgList(thirdR.stdout)
  const sysList = parsePkgList(sysR.stdout)
  const disabledSet = parseNameSet(disabledR.stdout)

  // 运行中的进程名
  const runningSet = new Set()
  try {
    const psR = await shell(serial, 'ps -A -o NAME', { timeout: 15000 })
    for (const line of (psR.stdout || '').split(/\r?\n/)) {
      const name = line.trim()
      if (!name || name === 'NAME') continue
      runningSet.add(name.split(':')[0])
    }
  } catch {
    /* 部分机型没有 toybox ps -o，忽略 */
  }

  const apps = []
  const seen = new Set()
  const push = (item, system) => {
    if (seen.has(item.pkg)) return
    seen.add(item.pkg)
    apps.push({
      pkg: item.pkg,
      apk: item.apk,
      system,
      disabled: disabledSet.has(item.pkg),
      running: runningSet.has(item.pkg),
      versionName: '',
      versionCode: item.code || '',
      targetSdk: '',
      minSdk: '',
      installedAt: '',
      codeDir: ''
    })
  }
  for (const item of third) push(item, false)
  for (const item of sysList) push(item, true)

  apps.sort((a, b) => a.pkg.localeCompare(b.pkg))
  return { apps, count: apps.length, thirdParty: third.length }
}

/** 后台补全：一次 dumpsys package packages 拿到全部包的版本名/安装时间（较慢，10s 级） */
async function appsMeta(serial) {
  const r = await shell(serial, 'dumpsys package packages', { timeout: 180000 })
  const map = parseDumpsysPackages(r.stdout || '')
  const out = {}
  for (const [pkg, v] of map) {
    out[pkg] = {
      versionName: v.versionName || '',
      versionCode: v.versionCode || '',
      targetSdk: v.targetSdk || '',
      minSdk: v.minSdk || '',
      installedAt: v.firstInstall || '',
      codeDir: v.codeDir || ''
    }
  }
  return out
}

/** 一次性拿全量（探测脚本用，界面走 fast + meta 两段式） */
async function listApps(serial) {
  const fast = await listAppsFast(serial)
  const meta = await appsMeta(serial)
  for (const a of fast.apps) {
    const m = meta[a.pkg]
    if (!m) continue
    if (m.versionName) a.versionName = m.versionName
    if (m.versionCode) a.versionCode = m.versionCode
    a.targetSdk = m.targetSdk || ''
    a.minSdk = m.minSdk || ''
    a.installedAt = m.installedAt || ''
    a.codeDir = m.codeDir || ''
  }
  return fast
}

/**
 * 安装 APK。多个文件默认视为「多个独立应用」，逐个装（拖拽多个 apk 是最常见的用法）；
 * 只有显式传入 split 组时才走 install-multiple。
 *
 * 单个 APK 走「push 到设备临时目录 + pm install」两步（等价于 adb install --no-streaming），
 * 目的是能在 push 阶段按实际落盘字节数回报进度——adb install 本身不输出进度，
 * 而且管道化时 adb push 也只给最终汇总，所以这里用 stat 轮询真实文件大小。
 * opts.onProgress 收到 { phase, file, index, total, percent, transferred, totalBytes, speed, message, ok, final }
 */
async function installApk(serial, files, opts = {}) {
  const emit = (p) => {
    if (typeof opts.onProgress !== 'function') return
    try {
      opts.onProgress(p)
    } catch {
      /* 进度回调不能影响安装本身 */
    }
  }
  const results = []
  const fileCount = files.length
  // 渲染层批量安装时一次只传一个文件，用 index/total 把整体进度串起来
  const total = Number(opts.total) > 0 ? Number(opts.total) : fileCount
  const offset = Number(opts.index) > 0 ? Number(opts.index) - 1 : 0
  let doneCount = 0

  if (opts.split && fileCount > 1) {
    const label = files.map((f) => path.basename(f)).join(' + ')
    const idx = offset + 1
    emit({ phase: 'install', file: label, index: idx, total, percent: 0, indeterminate: true })
    const multi = ['-s', serial, 'install-multiple', '-r', '-g', ...files]
    const r = await run(multi, { timeout: 600000 })
    const msg = ((r.stdout || '') + (r.stderr || '')).trim()
    const ok = r.ok && !/Failure/i.test(msg)
    emit({ phase: 'done', file: label, index: idx, total, percent: 100, ok, message: msg, final: true })
    return [{ file: label, ok, message: msg }]
  }

  for (let i = 0; i < fileCount; i++) {
    const f = files[i]
    const idx = offset + i + 1
    const name = path.basename(f)
    let totalBytes = 0
    try {
      totalBytes = fs.statSync(f).size
    } catch {
      /* 文件被删了也交给 push 去报错 */
    }
    const remote = `/data/local/tmp/adbmanager-install-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.apk`
    const basePercent = Math.round((i / total) * 100)
    emit({ phase: 'push', file: name, index: idx, total, percent: basePercent, transferred: 0, totalBytes })

    // push 期间轮询远端文件大小。stat 是只读命令，失败就保持上一次的数值。
    let pushDone = false
    let statBusy = false
    let transferred = 0
    let prevBytes = 0
    let prevAt = Date.now()
    let speed = 0
    const poll = setInterval(async () => {
      if (pushDone || statBusy) return
      statBusy = true
      try {
        const s = await run(['-s', serial, 'shell', 'stat -c %s ' + remote], { timeout: 5000, noLog: true })
        // push 可能已经结束，这条在途 stat 的结果不能再回退进度
        if (pushDone) return
        const n = Number(String(s.stdout || '').trim().split(/\s+/)[0])
        if (Number.isFinite(n) && n > 0) transferred = Math.max(transferred, n)
        const now = Date.now()
        if (now - prevAt >= 600) {
          speed = Math.max(0, (transferred - prevBytes) / ((now - prevAt) / 1000))
          prevBytes = transferred
          prevAt = now
        }
        const part = totalBytes > 0 ? Math.min(1, transferred / totalBytes) : 0
        emit({
          phase: 'push',
          file: name,
          index: idx,
          total,
          percent: Math.min(99, Math.round(basePercent + part * (90 / total))),
          transferred,
          totalBytes,
          speed
        })
      } catch {
        /* 单次 stat 失败不影响 push */
      } finally {
        statBusy = false
      }
    }, 250)

    let push
    try {
      push = await run(['-s', serial, 'push', f, remote], { timeout: 600000, kind: 'apk-push' })
    } finally {
      pushDone = true
      clearInterval(poll)
    }

    if (!push.ok) {
      const msg = (push.stderr || push.stdout || '推送失败').trim()
      // push 失败也可能在设备上留下了半个文件，同样清掉
      await run(['-s', serial, 'shell', `rm -f ${remote}`], { timeout: 10000, noLog: true }).catch(() => {})
      emit({
        phase: 'error',
        file: name,
        index: idx,
        total,
        percent: basePercent,
        transferred,
        totalBytes,
        message: msg
      })
      results.push({ file: name, ok: false, message: msg })
      continue
    }

    emit({
      phase: 'install',
      file: name,
      index: idx,
      total,
      percent: Math.round(((i + 0.92) / total) * 100),
      transferred: totalBytes,
      totalBytes
    })
    let r
    try {
      r = await run(['-s', serial, 'shell', `pm install -r -g ${remote}`], { timeout: 600000, kind: 'apk-install' })
    } finally {
      // 临时包必须清掉，否则会一直占着设备空间（失败时也要清）
      await run(['-s', serial, 'shell', `rm -f ${remote}`], { timeout: 10000, noLog: true }).catch(() => {})
    }
    const msg = ((r.stdout || '') + (r.stderr || '')).trim()
    const ok = r.ok && /Success/i.test(msg)
    if (ok) doneCount++
    else
      emit({
        phase: 'error',
        file: name,
        index: idx,
        total,
        percent: Math.round(((i + 0.92) / total) * 100),
        transferred: totalBytes,
        totalBytes,
        message: msg
      })
    results.push({ file: name, ok, message: msg })
  }

  emit({
    phase: 'done',
    index: offset + fileCount,
    total,
    percent: 100,
    ok: doneCount === fileCount,
    failed: fileCount - doneCount,
    final: true
  })
  return results
}

// ---------------------------------------------------------------- 应用详情

/**
 * 从单包 `dumpsys package <pkg>` 里抠出详情字段。
 * 注意：全量 `dumpsys package` 在部分 ROM（如 vivo）上不含包块，所以这里始终带包名查询。
 */
function parseAppDetail(text, pkg) {
  const idx = text.indexOf(`Package [${pkg}]`)
  const seg = idx >= 0 ? text.slice(idx) : text
  const pick = (re) => {
    const m = seg.match(re)
    return m ? String(m[1]).trim() : ''
  }

  const lines = seg.split(/\r?\n/)
  const requested = []
  const granted = []
  const counts = { activity: 0, service: 0, receiver: 0, provider: 0 }
  const seen = { activity: new Set(), service: new Set(), receiver: new Set(), provider: new Set() }
  let mode = ''

  // 组件统计：Resolver Table 在包块之前，必须扫全文（只统计本包的行）
  {
    let section = ''
    for (const raw of text.split(/\r?\n/)) {
      const t = raw.trim()
      if (!/^\s/.test(raw) && /^[A-Za-z][A-Za-z ]*:$/.test(t)) {
        const secM = t.match(/^(Activity|Service|Receiver|Provider) Resolver Table:$/)
        section = secM ? secM[1].toLowerCase() : ''
        continue
      }
      if (!section) continue
      const cm = raw.match(/^\s+[0-9a-f]+\s+([\w.]+)\/([\w.$]+)/)
      if (cm && cm[1] === pkg && !seen[section].has(cm[2])) {
        seen[section].add(cm[2])
        counts[section]++
      }
    }
  }

  for (const raw of lines) {
    const t = raw.trim()

    if (/^requested permissions:$/.test(t)) {
      mode = 'req'
      continue
    }
    if (/^install permissions:$/.test(t)) {
      mode = 'inst'
      continue
    }
    if (/^(runtime permissions|User \d+:|disabledComponents:|enabledComponents:|forceQueryable|Queries:)$/.test(t)) {
      mode = ''
      continue
    }
    if (mode === 'req') {
      if (/^[A-Za-z0-9_.]+$/.test(t)) requested.push(t)
      else if (!t) mode = ''
    } else if (mode === 'inst') {
      const m = t.match(/^([A-Za-z0-9_.]+): granted=(true|false)/)
      if (m) {
        if (m[2] === 'true') granted.push(m[1])
      } else if (!t) mode = ''
    }
  }

  const enabledPick = pick(/\n\s+User 0:[^\n]*enabled=(\d)/)
  return {
    pkg,
    versionName: pick(/versionName=(\S+)/),
    versionCode: pick(/versionCode=(\d+)/),
    minSdk: pick(/minSdk=(\d+)/),
    targetSdk: pick(/targetSdk=(\d+)/),
    abi: pick(/primaryCpuAbi=(\S+)/),
    codePath: pick(/codePath=(\S+)/),
    dataDir: pick(/dataDir=(\S+)/),
    appId: pick(/appId=(\d+)/),
    installedAt: pick(/firstInstallTime=(.+)/),
    updatedAt: pick(/lastUpdateTime=(.+)/),
    installer: pick(/installerPackageName=(\S+)/),
    signature: pick(/signatures:\[([0-9a-f, ]+)\]/),
    flags: pick(/^\s+flags=\[([^\]]*)\]/m),
    enabledCode: enabledPick,
    requested,
    granted,
    counts
  }
}

async function appDetail(serial, pkg) {
  const r = await shell(serial, `dumpsys package ${pkg}`, { timeout: 45000 })
  const text = (r.stdout || '') + '\n' + (r.stderr || '')
  if (!text.includes(`Package [${pkg}]`)) {
    throw new Error('读取失败：设备上没有这个包，或 dumpsys 输出异常')
  }
  return parseAppDetail(text, pkg)
}

const APP_ACTIONS = {
  uninstall: (pkg) => ['uninstall', '--user', '0', pkg],
  uninstallKeep: (pkg) => ['uninstall', '--user', '0', '-k', pkg],
  disable: (pkg) => ['shell', 'pm', 'disable-user', '--user', '0', pkg],
  enable: (pkg) => ['shell', 'pm', 'enable', pkg],
  forceStop: (pkg) => ['shell', 'am', 'force-stop', pkg],
  clear: (pkg) => ['shell', 'pm', 'clear', pkg],
  launch: (pkg) => ['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'],
  killBg: (pkg) => ['shell', 'am', 'kill', pkg],
  reset: (pkg) => ['shell', 'pm', 'install-existing', pkg]
}

async function appAction(serial, pkg, action) {
  const build = APP_ACTIONS[action]
  if (!build) throw new Error('不支持的操作：' + action)
  const r = await run(['-s', serial, ...build(pkg)], { timeout: 60000 })
  const msg = ((r.stdout || '') + (r.stderr || '')).trim()
  const failed = /Failure|Error|Exception|not found|denied/i.test(msg)
  return { ok: r.ok && !failed, message: msg, raw: msg }
}

async function exportApk(serial, pkg, destDir) {
  const infoR = await shell(serial, `pm path ${pkg}`, { timeout: 15000 })
  const paths = (infoR.stdout || '')
    .split(/\r?\n/)
    .filter((l) => l.startsWith('package:'))
    .map((l) => l.slice(8).trim())
  if (!paths.length) throw new Error('无法获取 APK 路径（系统应用或权限不足）')
  fs.mkdirSync(destDir, { recursive: true })
  const saved = []
  for (const p of paths) {
    const saveName = paths.length > 1 ? `${pkg}-${path.basename(p)}` : `${pkg}.apk`
    const dest = path.join(destDir, saveName)
    const r = await run(['-s', serial, 'pull', p, dest], { timeout: 300000 })
    if (r.ok) saved.push(dest)
  }
  return saved
}

// ---------------------------------------------------------------- 文件管理

const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`

// ls -la 一行：-rw-rw---- 1 root everybody 65 2026-06-30 04:54 name
const LS_RE = /^([-dl])[rwxstST-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.*)$/
// 老 ROM 的月份格式：-rw-rw---- 1 root sdcard_rw 65 Jan  8 04:54 name
const LS_RE_OLD = /^([-dl])[rwxstST-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2})\s+(.*)$/

function parseLsLine(line) {
  let type, size, time, name
  const m = line.match(LS_RE)
  if (m) {
    type = m[1]
    size = m[2]
    time = m[3] + ' ' + m[4]
    name = m[5]
  } else {
    const m2 = line.match(LS_RE_OLD)
    if (!m2) return null
    type = m2[1]
    size = m2[2]
    time = m2[3]
    name = m2[4]
  }
  name = name.replace(/\s+$/, '')
  if (!name || name === '.' || name === '..') return null
  let link = ''
  const arrow = name.indexOf(' -> ')
  if (arrow > 0) {
    link = name.slice(arrow + 4)
    name = name.slice(0, arrow)
  }
  return { name, dir: type === 'd', link, size: Number(size) || 0, mtime: time, owner: ownerOf(line), mode: String(line).slice(0, 10) }
}

/** -rw-rw---- 1 root everybody 65 … → root */
function ownerOf(line) {
  const m = String(line).match(/^[-dl][rwxstST-]{9}[.+@]?\s+\d+\s+(\S+)/)
  return m ? m[1] : ''
}

async function listDir(serial, remote) {
  const p = !remote || remote === '/' ? '/' : remote.replace(/\/+$/, '') || '/'
  // 末尾必须带 /：toybox 的 ls 遇到符号链接（如 /sdcard → /storage/self/primary）只回显链接本身
  const lsTarget = p === '/' ? '/' : p + '/'
  const r = await shell(serial, `ls -la ${q(lsTarget)}`, { timeout: 30000 })
  const text = (r.stdout || '') + (r.stderr || '')
  if (/No such file or directory/i.test(text)) throw new Error('目录不存在：' + p)
  if (/Permission denied/i.test(text)) throw new Error('没有权限访问：' + p)
  if (/Not a directory/i.test(text)) throw new Error('不是目录：' + p)

  const entries = []
  for (const line of text.split(/\r?\n/)) {
    const e = parseLsLine(line)
    if (e) entries.push({ ...e, path: (p === '/' ? '' : p) + '/' + e.name })
  }
  entries.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' })
  })
  return { path: p, entries }
}

const PROTECTED = ['/', '/sdcard', '/storage', '/storage/emulated', '/storage/emulated/0', '/data', '/system', '/vendor']

async function fsMkdir(serial, remote) {
  if (PROTECTED.includes(remote.replace(/\/+$/, ''))) throw new Error('不能在这里新建同名目录')
  const r = await shell(serial, `mkdir -p ${q(remote)}`, { timeout: 20000 })
  const msg = ((r.stdout || '') + (r.stderr || '')).trim()
  if (msg && /denied|No such|Read-only/i.test(msg)) throw new Error(msg)
  return { ok: true, path: remote }
}

async function fsRename(serial, from, to) {
  if (PROTECTED.includes(from.replace(/\/+$/, ''))) throw new Error('受保护的目录不允许重命名')
  const r = await shell(serial, `mv ${q(from)} ${q(to)}`, { timeout: 30000 })
  const msg = ((r.stdout || '') + (r.stderr || '')).trim()
  if (msg && /denied|No such|Read-only|exists/i.test(msg)) throw new Error(msg)
  return { ok: true, from, to }
}

async function fsDelete(serial, paths) {
  const done = []
  for (const p of paths) {
    const clean = String(p).replace(/\/+$/, '')
    if (!clean || PROTECTED.includes(clean)) {
      done.push({ path: p, ok: false, message: '受保护的目录，拒绝删除' })
      continue
    }
    const r = await shell(serial, `rm -rf ${q(clean)}`, { timeout: 60000 })
    const msg = ((r.stdout || '') + (r.stderr || '')).trim()
    done.push({ path: p, ok: !/denied|Read-only/i.test(msg), message: msg })
  }
  return done
}

async function pullItems(serial, items, localDir) {
  fs.mkdirSync(localDir, { recursive: true })
  const results = []
  for (const it of items) {
    const r = await run(['-s', serial, 'pull', it.remote, localDir], { timeout: 1800000 })
    const msg = ((r.stdout || '') + (r.stderr || '')).trim()
    results.push({
      remote: it.remote,
      ok: r.ok && !/error:|failed|No such file/i.test(msg),
      message: msg.split(/\r?\n/).filter(Boolean).pop() || ''
    })
  }
  return { dir: localDir, results }
}

async function pushFiles(serial, locals, remoteDir) {
  if (!locals.length) return { ok: false, message: '没有要上传的文件' }
  // 逐个给全路径：只给目录时，设备端对长文件名会截断（连扩展名一起丢）
  const dir = String(remoteDir || '/sdcard').replace(/\/+$/, '') || '/sdcard'
  const outs = []
  let ok = true
  for (const f of locals) {
    const target = dir + '/' + path.basename(String(f))
    const r = await run(['-s', serial, 'push', f, target], { timeout: 1800000 })
    const msg = ((r.stdout || '') + (r.stderr || '')).trim()
    if (!(r.ok && !/error:|failed/i.test(msg))) ok = false
    outs.push(msg)
  }
  return { ok, message: outs.filter(Boolean).join('\n') }
}

/** 单个远端文件大小（字节），读不到返回 0 */
async function fileSize(serial, remote) {
  const r = await shell(serial, `stat -c %s '${remote}' 2>/dev/null || echo 0`, { timeout: 15000 })
  return Number(((r.stdout || '').trim().split(/\r?\n/).pop() || '0').trim()) || 0
}

/** 目录/文件占用：du -sh（慢，按需调用） */
async function dirSize(serial, remote) {
  const r = await shell(serial, `du -sh '${remote}' 2>/dev/null || echo '?'`, { timeout: 120000 })
  const line = ((r.stdout || '') + (r.stderr || '')).trim().split(/\r?\n/).pop() || ''
  const m = line.match(/^(\S+)\s+(.*)$/)
  return { size: m ? m[1] : '?', path: m ? m[2] : remote, raw: line }
}

/** 单个路径的权限/属主/大小/时间（ls -ld） */
async function fileStat(serial, remote) {
  const r = await shell(serial, `ls -ld '${remote}' 2>&1`, { timeout: 20000 })
  const text = ((r.stdout || '') + (r.stderr || '')).trim()
  const first = text.split(/\r?\n/)[0] || ''
  const e = parseLsLine(first)
  return {
    raw: first,
    mode: e ? e.mode : '',
    owner: e ? e.owner : '',
    size: e ? e.size : 0,
    mtime: e ? e.mtime : '',
    error: e ? '' : text.slice(0, 160)
  }
}

// ---------------------------------------------------------------- 截图 / 录屏

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

async function screenshot(serial) {
  // 首选 exec-out，最快；必要时回退到「设备端存盘再 pull」
  const r = await runBuffer(['-s', serial, 'exec-out', 'screencap', '-p'], { timeout: 30000 })
  let buf = r.buffer
  if (buf && buf.length > 8 && buf.subarray(0, 8).equals(PNG_SIG)) {
    return buf
  }
  const tmpDev = '/sdcard/.adbtool_shot.png'
  await shell(serial, `screencap -p ${tmpDev}`, { timeout: 20000 })
  const local = path.join(os.tmpdir(), `adbtool_${Date.now()}.png`)
  const pull = await run(['-s', serial, 'pull', tmpDev, local], { timeout: 60000 })
  await shell(serial, `rm -f ${tmpDev}`)
  if (!pull.ok) throw new Error('截图失败：' + ((pull.stderr || '') + (r.stderr || '')).trim())
  buf = fs.readFileSync(local)
  try {
    fs.unlinkSync(local)
  } catch {
    /* ignore */
  }
  return buf
}

// ---------------------------------------------------------------- Logcat

function startLogcat(serial, onData, onExit, opts = {}) {
  stopLogcat(serial)
  if (!adbPath) throw new Error('未找到 adb')
  const args = ['-s', serial, 'logcat', '-v', 'threadtime']
  if (opts.pid) args.push('--pid', String(opts.pid))
  const child = spawn(adbPath, args, { windowsHide: true })
  children.add(child)
  logcatStreams.set(serial, child)
  child.stdout.on('data', (d) => onData(d.toString('utf8')))
  child.stderr.on('data', (d) => onData(d.toString('utf8')))
  child.on('close', (code) => {
    children.delete(child)
    if (logcatStreams.get(serial) === child) logcatStreams.delete(serial)
    onExit && onExit(code)
  })
  child.on('error', (e) => {
    children.delete(child)
    onExit && onExit(-1, e.message)
  })
  return true
}

function stopLogcat(serial) {
  const c = serial ? logcatStreams.get(serial) : null
  const targets = serial ? (c ? [c] : []) : Array.from(logcatStreams.values())
  for (const child of targets) {
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
  if (serial) logcatStreams.delete(serial)
  else logcatStreams.clear()
}

async function clearLogcat(serial) {
  return run(['-s', serial, 'logcat', '-c'], { timeout: 15000 })
}

async function pidOf(serial, pkg) {
  const r = await shell(serial, `pidof ${pkg}`, { timeout: 8000 })
  const t = (r.stdout || '').trim()
  return t ? t.split(/\s+/)[0] : ''
}

// ---------------------------------------------------------------- 性能与稳定性

const perfPrev = new Map()

/** 一次 shell 拿齐 CPU / 内存 / 电量 / 温度 / 流量，用 @@ 分隔各段 */
async function perfSample(serial) {
  const script = [
    'cat /proc/stat',
    "grep -E 'MemTotal|MemAvailable' /proc/meminfo",
    'dumpsys battery',
    'cat /proc/net/dev',
    'cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null',
    'grep -c ^processor /proc/cpuinfo 2>/dev/null || nproc 2>/dev/null'
  ].join('; echo "@@"; ')

  const r = await shell(serial, script, { timeout: 20000 })
  if (!r.ok) throw new Error((r.stderr || '').trim() || '采样失败')
  const p = (r.stdout || '').split('@@')
  const ts = Date.now()

  const cores = Math.max(1, Number((p[5] || '').trim()) || 8)

  const cpuLine = (p[0] || '').split(/\r?\n/).find((l) => /^cpu\s/.test(l)) || ''
  const nums = cpuLine.trim().split(/\s+/).slice(1).map((x) => Number(x) || 0)
  const total = nums.slice(0, 8).reduce((a, b) => a + b, 0)
  const idle = (nums[3] || 0) + (nums[4] || 0)

  const mem = {}
  for (const line of (p[1] || '').split(/\r?\n/)) {
    const m = line.match(/^(\w+):\s+(\d+)/)
    if (m) mem[m[1]] = Number(m[2]) * 1024
  }
  const memTotal = mem.MemTotal || 0
  const memAvail = mem.MemAvailable || 0
  const memUsed = Math.max(0, memTotal - memAvail)

  const batt = {}
  for (const line of (p[2] || '').split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i > 0) batt[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }

  // 流量：所有非 lo 网卡累加
  let rx = 0
  let tx = 0
  for (const line of (p[3] || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\w+):\s*(\d+)\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)/)
    if (!m || m[1] === 'lo') continue
    rx += Number(m[2])
    tx += Number(m[3])
  }

  // 温度：所有 thermal zone 的最大值（多为毫摄氏度）
  let socTemp = 0
  for (const raw of (p[4] || '').split(/\r?\n/)) {
    const v = Number(String(raw).trim())
    if (!v || v < 1000 || v > 150000) continue
    const c = v / 1000
    if (c > socTemp) socTemp = c
  }

  const prev = perfPrev.get(serial)
  let cpuPct = null
  let rxBps = null
  let txBps = null
  if (prev) {
    const dt = (ts - prev.ts) / 1000
    const dTotal = total - prev.total
    const dIdle = idle - prev.idle
    if (dTotal > 0) cpuPct = Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100)) * cores
    if (dt > 0.2) {
      rxBps = Math.max(0, (rx - prev.rx) / dt)
      txBps = Math.max(0, (tx - prev.tx) / dt)
    }
  }
  perfPrev.set(serial, { total, idle, rx, tx, ts })

  return {
    ts,
    cores,
    cpuPct: cpuPct == null ? null : Number(cpuPct.toFixed(1)),
    cpuMax: cores * 100,
    memTotal,
    memUsed,
    memAvail,
    memPct: memTotal ? Number(((memUsed / memTotal) * 100).toFixed(1)) : 0,
    level: batt.level ? Number(batt.level) : null,
    status: batt.status || '',
    battTemp: batt.temperature ? Number(batt.temperature) / 10 : null,
    socTemp: socTemp ? Number(socTemp.toFixed(1)) : null,
    voltage: batt.voltage ? Number(batt.voltage) : null,
    rxTotal: rx,
    txTotal: tx,
    rxBps,
    txBps
  }
}

/** 进程 Top（按 CPU 排序，toybox top 单次快照） */
async function perfProcs(serial, limit = 15) {
  const r = await shell(serial, `top -b -n 1 -m ${Math.max(5, Math.min(40, limit))}`, { timeout: 20000 })
  const lines = (r.stdout || '').split(/\r?\n/)
  const rows = []
  for (const line of lines) {
    const m = line.match(
      /^\s*(\d+)\s+(\S+)\s+(-?\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+([A-Z])\s+([\d.]+)\s+([\d.]+)\s+(\S+)\s+(.+)$/
    )
    if (!m) continue
    const name = m[12].trim()
    if (/^top\b/.test(name)) continue // 采样命令自己
    const pkgMatch = name.match(/^([a-z][\w.]*[a-z0-9])(?::[\w.]+)?$/)
    rows.push({
      pid: Number(m[1]),
      user: m[2],
      state: m[8],
      cpu: Number(m[9]),
      memPct: Number(m[10]),
      res: m[6],
      time: m[11],
      name,
      pkg: pkgMatch && pkgMatch[1].includes('.') ? pkgMatch[1] : ''
    })
  }
  const head = lines.filter((l) => /^(Tasks:|  Mem:| Swap:|\d+%cpu)/.test(l))
  return { rows, head }
}

/** 崩溃 / ANR 摘要：crash 缓冲 + 主缓冲里的 ANR */
async function crashList(serial, limit = 20) {
  const [crashR, anrR] = await Promise.all([
    shell(serial, 'logcat -b crash -d -t 400', { timeout: 20000 }),
    shell(serial, "logcat -d -t 600 -s ActivityManager:* | grep -E 'ANR in|Force stopping' ", { timeout: 20000 })
  ])
  const out = []
  const lines = (crashR.stdout || '').split(/\r?\n/)
  let cur = null
  for (const line of lines) {
    const ts = line.match(/^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})/)
    if (/FATAL EXCEPTION/.test(line)) {
      cur = { time: ts ? ts[1] : '', kind: 'crash', pkg: '', message: '' }
      out.push(cur)
      continue
    }
    if (!cur) continue
    const pm = line.match(/Process:\s*([\w.:]+)/)
    if (pm && !cur.pkg) {
      cur.pkg = pm[1]
      continue
    }
    const em = line.match(/^\s*(?:E|F)\/[\w.$]+\s*\(\s*\d+\):\s*(.+)$/) || line.match(/^\s*([\w.]*(?:Exception|Error)[\w.: ]*)$/)
    if (em && !cur.message) cur.message = em[1].trim().slice(0, 160)
  }
  for (const line of (anrR.stdout || '').split(/\r?\n/)) {
    const m = line.match(/^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3}).*ANR in ([\w.]+)/)
    if (m) out.push({ time: m[1], kind: 'anr', pkg: m[2], message: 'ANR（应用无响应）' })
  }
  out.sort((a, b) => String(b.time).localeCompare(String(a.time)))
  return out.slice(0, limit)
}

/** 测试环境报告（Markdown） */
async function envReport(serial) {
  const info = await deviceInfo(serial)
  const t = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`
  const lines = [
    `# 测试环境报告`,
    '',
    `- 生成时间：${stamp}`,
    `- 设备：${info.brand || ''} ${info.model || ''}${info.marketName ? '（' + info.marketName + '）' : ''}`,
    `- 系统：Android ${info.android || ''}（SDK ${info.sdk || ''}）`,
    `- 芯片 / ABI：${info.soc || '-'} / ${info.abi || '-'}`,
    `- 分辨率 / DPI：${info.resolution || '-'}${info.resolutionOverride ? '（当前 ' + info.resolutionOverride + '）' : ''} / ${info.density || '-'}`,
    `- 序列号：${serial}`,
    `- 局域网 IP：${info.lanIp || '-'}`,
    `- 电量：${info.battery.level == null ? '-' : info.battery.level + '%'}${info.battery.charging ? '（充电中）' : ''}，${info.battery.temperature || '-'} ℃`,
    `- 存储：${info.storageText || '-'}`,
    `- 系统编译：${info.uptime || '-'}`,
    `- 指纹：${info.fingerprint || '-'}`,
    '',
    `## 备注`,
    '',
    '- （在这里补充复现步骤 / 预期结果 / 实际结果）'
  ]
  return { text: lines.join('\n'), stamp }
}

// ---------------------------------------------------------------- 单应用性能

/** 清空某应用的帧统计，开始新一轮统计窗口 */
async function gfxReset(serial, pkg) {
  await shell(serial, `dumpsys gfxinfo ${pkg} reset`, { timeout: 20000 })
  return true
}

function parseGfxinfo(text) {
  const num = (re) => {
    const m = text.match(re)
    return m ? Number(m[1]) : null
  }
  return {
    frames: num(/Total frames rendered:\s*(\d+)/),
    janky: num(/Janky frames:\s*(\d+)/),
    jankyPct: num(/Janky frames:\s*\d+\s*\(([\d.]+)%\)/),
    p50: num(/50th percentile:\s*(\d+)ms/),
    p90: num(/90th percentile:\s*(\d+)ms/),
    p95: num(/95th percentile:\s*(\d+)ms/),
    p99: num(/99th percentile:\s*(\d+)ms/),
    missedVsync: num(/Number Missed Vsync:\s*(\d+)/),
    slowUi: num(/Number Slow UI thread:\s*(\d+)/),
    slowDraw: num(/Number Slow issue draw commands:\s*(\d+)/)
  }
}

async function gfxinfo(serial, pkg) {
  const r = await shell(serial, `dumpsys gfxinfo ${pkg}`, { timeout: 30000 })
  const text = (r.stdout || '') + (r.stderr || '')
  if (/No process found|Unable to find process|Unknown package/i.test(text)) {
    throw new Error('这个应用没在运行，先启动它再测帧率')
  }
  return parseGfxinfo(text)
}

/** 应用的 CPU 时间片与内存（读 /proc，比 dumpsys meminfo 快得多） */
async function appProcStat(serial, pkg) {
  const cmd = `p=$(pidof ${pkg}); if [ -z "$p" ]; then echo NOPID; else echo "PID $p"; cat /proc/$p/stat 2>/dev/null | cut -d' ' -f14,15; grep -E 'VmRSS|Threads' /proc/$p/status 2>/dev/null; fi`
  const r = await shell(serial, cmd, { timeout: 20000 })
  const text = ((r.stdout || '') + (r.stderr || '')).trim()
  if (!text || /NOPID/.test(text)) return { pid: 0, ticks: 0, rssKB: 0, threads: 0 }
  const lines = text.split(/\r?\n/)
  const pid = Number((lines[0] || '').replace('PID', '').trim()) || 0
  const pair = (lines[1] || '').trim().split(/\s+/).map(Number)
  const rss = (text.match(/VmRSS:\s*(\d+)\s*kB/) || [])[1]
  const thr = (text.match(/Threads:\s*(\d+)/) || [])[1]
  return {
    pid,
    ticks: (pair[0] || 0) + (pair[1] || 0),
    rssKB: Number(rss) || 0,
    threads: Number(thr) || 0
  }
}

/** 冷启动耗时：am start -W -S（先强停再起，ThisTime/TotalTime/WaitTime） */
async function coldStart(serial, pkg) {
  const rr = await shell(serial, `cmd package resolve-activity --brief ${pkg}`, { timeout: 20000 })
  const lines = ((rr.stdout || '') + (rr.stderr || ''))
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  const comp = lines.reverse().find((l) => l.includes('/')) || ''
  if (!comp) throw new Error('找不到这个应用的启动 Activity')
  const r = await shell(serial, `am start -W -S -n ${comp}`, { timeout: 60000 })
  const text = (r.stdout || '') + (r.stderr || '')
  const g = (k) => {
    const m = text.match(new RegExp(k + ':\\s*(\\d+)'))
    return m ? Number(m[1]) : null
  }
  const out = {
    component: comp,
    thisTime: g('ThisTime'),
    totalTime: g('TotalTime'),
    waitTime: g('WaitTime'),
    status: (text.match(/Status:\s*(\S+)/) || [])[1] || '',
    error: /Error|Exception/.test(text) ? text.slice(0, 240) : ''
  }
  if (out.totalTime == null && out.error) throw new Error('启动失败：' + out.error)
  return out
}

/** ANR 记录（dumpsys activity anrs，取每个 ANR 的包名/时间/首段栈） */
async function anrList(serial, limit = 10) {
  const r = await shell(serial, `dumpsys activity anrs`, { timeout: 30000 })
  const text = (r.stdout || '') + (r.stderr || '')
  const blocks = text.split(/\n(?=ANR in )/).filter((b) => b.startsWith('ANR in '))
  return blocks.slice(0, limit).map((b) => {
    const first = b.split(/\r?\n/)[0]
    const pkg = (first.match(/ANR in (\S+)/) || [])[1] || ''
    const time = (b.match(/Time:\s*(.+)/) || [])[1] || ''
    const reason = (b.match(/Reason:\s*(.+)/) || [])[1] || ''
    const stack = b
      .split(/\r?\n/)
      .filter((l) => /^\s+at |^"main"|^DALVIK THREADS/.test(l))
      .slice(0, 14)
      .join('\n')
    return { pkg, time: time.trim(), reason: reason.trim(), text: b.slice(0, 20000), stack }
  })
}

// ---------------------------------------------------------------- 其他

async function execShell(serial, cmd) {
  const r = await shell(serial, cmd, { timeout: 60000 })
  return {
    ok: r.ok,
    out: (r.stdout || '') + (r.stderr || ''),
    code: r.code
  }
}

// ---------------------------------------------------------------- 端口转发（forward / reverse）
// forward: 电脑端口 → 手机；reverse: 手机端口 → 电脑（含反向代理）。
// adb forward --list 输出每行: <serial> <local> <remote>
function parsePortRules(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    const parts = t.split(/\s+/)
    if (parts.length < 3) continue
    out.push({ serial: parts[0], local: parts[1], remote: parts.slice(2).join(' ') })
  }
  return out
}

async function portList(serial, kind) {
  const dir = kind === 'reverse' ? 'reverse' : 'forward'
  const r = await run(['-s', serial, dir, '--list'])
  return {
    ok: r.ok,
    rules: parsePortRules(r.stdout || ''),
    error: (r.stderr || '').trim()
  }
}

// action: add / remove / removeAll
async function portChange(serial, kind, action, local, remote) {
  const dir = kind === 'reverse' ? 'reverse' : 'forward'
  let args
  if (action === 'add') {
    if (!local || !remote) throw new Error('本机地址与远端地址都不能为空')
    args = ['-s', serial, dir, String(local), String(remote)]
  } else if (action === 'remove') {
    if (!local) throw new Error('本机地址不能为空')
    args = ['-s', serial, dir, '--remove', String(local)]
  } else if (action === 'removeAll') {
    args = ['-s', serial, dir, '--remove-all']
  } else {
    throw new Error('未知的端口转发操作：' + action)
  }
  const r = await run(args)
  return { ok: r.ok, out: (r.stdout || '') + (r.stderr || ''), code: r.code }
}

async function reboot(serial, mode) {
  const args = ['-s', serial, 'reboot']
  if (mode) args.push(mode)
  return run(args, { timeout: 20000 })
}

// ---------------------------------------------------------------- 投屏 / 输入注入
/** 屏幕物理分辨率（wm size），缓存一次，投屏坐标换算要用 */
const sizeCache = new Map()
async function screenSize(serial) {
  if (sizeCache.has(serial)) return sizeCache.get(serial)
  const r = await shell(serial, 'wm size', { timeout: 8000 })
  const text = (r.stdout || '') + (r.stderr || '')
  const over = text.match(/Override size:\s*(\d+)x(\d+)/)
  const phys = text.match(/Physical size:\s*(\d+)x(\d+)/)
  const m = over || phys
  const out = m ? { w: Number(m[1]), h: Number(m[2]) } : { w: 1080, h: 1920 }
  sizeCache.set(serial, out)
  return out
}

function shq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

async function inputTap(serial, x, y) {
  const r = await shell(serial, `input tap ${Math.round(x)} ${Math.round(y)}`, { timeout: 8000 })
  return { ok: r.ok, out: ((r.stdout || '') + (r.stderr || '')).trim() }
}

async function inputSwipe(serial, x1, y1, x2, y2, ms) {
  const d = Math.max(60, Math.min(3000, Number(ms) || 200))
  const r = await shell(
    serial,
    `input swipe ${Math.round(x1)} ${Math.round(y1)} ${Math.round(x2)} ${Math.round(y2)} ${Math.round(d)}`,
    { timeout: 10000 }
  )
  return { ok: r.ok, out: ((r.stdout || '') + (r.stderr || '')).trim() }
}

const KEYCODES = {
  back: 4,
  home: 3,
  recents: 187,
  power: 26,
  menu: 82,
  volumeUp: 24,
  volumeDown: 25,
  mute: 164,
  enter: 66,
  del: 67,
  wake: 224,
  sleep: 223,
  screenshot: 120
}

async function inputKey(serial, key) {
  const code = typeof key === 'number' ? key : KEYCODES[key] || Number(key)
  if (!code) throw new Error('未知按键：' + key)
  const r = await shell(serial, `input keyevent ${code}`, { timeout: 8000 })
  return { ok: r.ok, code }
}

/** `input text` 只吃 ASCII；中文请走手机输入法（这里直接把非 ASCII 剔掉并提示） */
async function inputText(serial, text) {
  let s = String(text || '')
  const hadCjk = /[^\x00-\x7f]/.test(s)
  s = s.replace(/[^\x20-\x7e]/g, '')
  if (!s) return { ok: false, out: '', hadCjk, note: '只能输入英文/数字/符号' }
  const r = await shell(serial, `input text ${shq(s)}`, { timeout: 15000 })
  return { ok: r.ok, out: ((r.stdout || '') + (r.stderr || '')).trim(), hadCjk, note: hadCjk ? '中文被剔除' : '' }
}

/** 投屏用的一帧：整屏 PNG 的 dataURL（1080 宽约 0.3–0.8MB，本地链路 2–5 帧/秒） */
async function mirrorFrame(serial) {
  const t0 = Date.now()
  const buf = await screenshot(serial)
  if (!buf || buf.length < 100) throw new Error('取帧失败')
  return { dataUrl: 'data:image/png;base64,' + buf.toString('base64'), bytes: buf.length, ms: Date.now() - t0 }
}

/** 帧落盘版本：大图不走 IPC（1.7MB 的 base64 过 IPC 会非常慢），渲染层直接 load 本地文件 */
let mirrorFile = ''
async function mirrorFrameFile(serial, dir) {
  const t0 = Date.now()
  const buf = await screenshot(serial)
  if (!buf || buf.length < 100) throw new Error('取帧失败')
  if (!mirrorFile) mirrorFile = path.join(dir, 'adbtool-mirror-frame.png')
  fs.writeFileSync(mirrorFile, buf)
  const url = 'file:///' + mirrorFile.replace(/\\/g, '/').replace(/^\/+/, '') + '?t=' + Date.now()
  return { url, path: mirrorFile, bytes: buf.length, ms: Date.now() - t0 }
}

// ---------------------------------------------------------------- 录屏
/** serial -> { child, remote, startedAt } */
const recorders = new Map()

async function recordStart(serial, opts = {}) {
  if (recorders.has(serial)) throw new Error('已经在录了')
  const limit = Math.max(5, Math.min(180, Number(opts.timeLimit) || 180))
  const bitrate = Math.max(500000, Number(opts.bitrate) || 6000000)
  const remote = opts.remote || '/sdcard/adbtool-' + Date.now() + '.mp4'
  const args = ['-s', serial, 'shell', 'screenrecord', '--time-limit', String(limit), '--bit-rate', String(bitrate)]
  if (opts.size && /^\d+x\d+$/.test(opts.size)) args.push('--size', opts.size)
  args.push(remote)
  const startedAt = Date.now()
  const child = spawn(adbPath, args, { windowsHide: true })
  children.add(child)
  let err = ''
  child.stderr.on('data', (d) => {
    err += d.toString('utf8')
  })
  child.on('close', () => {
    children.delete(child)
    const cur = recorders.get(serial)
    if (cur && cur.child === child) {
      cur.done = true
      cur.stoppedAt = Date.now()
    }
  })
  recorders.set(serial, { child, remote, startedAt, timeLimit: limit, err: () => err })
  return { remote, timeLimit: limit, bitrate }
}

async function recordStop(serial) {
  const cur = recorders.get(serial)
  if (!cur) throw new Error('当前没有在录屏')
  // screenrecord 收到 SIGINT 才会把 moov 写完，所以远端发信号而不是杀本地进程
  await shell(serial, 'pkill -INT screenrecord 2>/dev/null || killall -2 screenrecord 2>/dev/null || true', {
    timeout: 8000
  })
  for (let i = 0; i < 40 && !cur.done; i++) await new Promise((r) => setTimeout(r, 150))
  recorders.delete(serial)
  const secs = Math.max(0, Math.round(((cur.stoppedAt || Date.now()) - cur.startedAt) / 1000))
  return { remote: cur.remote, secs, finished: !!cur.done }
}

async function recordStatus(serial) {
  const cur = recorders.get(serial)
  if (!cur) return { running: false }
  return {
    running: true,
    remote: cur.remote,
    secs: Math.round((Date.now() - cur.startedAt) / 1000),
    timeLimit: cur.timeLimit
  }
}

// ---------------------------------------------------------------- Monkey 压测
async function monkeyRun(serial, opts = {}) {
  const events = Math.max(10, Math.min(200000, Number(opts.events) || 500))
  const seed = Number(opts.seed) || Math.floor(Math.random() * 100000)
  const throttle = Math.max(0, Math.min(2000, Number(opts.throttle) || 200))
  const args = ['-s', serial, 'shell', 'monkey']
  if (opts.pkg) args.push('-p', String(opts.pkg).trim())
  args.push('--throttle', String(throttle), '-s', String(seed))
  args.push('--ignore-crashes', '--ignore-timeouts', '--ignore-security-exceptions', '--monitor-native-crashes')
  args.push('-v', String(events))
  const budget = Math.min(900000, events * (throttle + 120) + 60000)
  const r = await run(args, { timeout: budget })
  const text = (r.stdout || '') + (r.stderr || '')
  const injected = (text.match(/Events injected:\s*(\d+)/) || [])[1] || ''
  const drops = (text.match(/Dropped:\s*(\d+)/) || [])[1] || ''
  const finished = /Monkey finished/.test(text)
  const crashes = []
  const re = /\/\/ (CRASH|NOT RESPONDING): ([^\n]+)/g
  let m
  while ((m = re.exec(text))) crashes.push({ type: m[1], target: m[2].trim() })
  const anr = /ANR in ([\w.]+)/.test(text)
  return {
    ok: r.ok || finished,
    seed,
    events,
    throttle,
    injected,
    dropped: drops,
    finished,
    anr,
    crashes: crashes.slice(0, 20),
    text: text.slice(-20000),
    code: r.code
  }
}

// ---------------------------------------------------------------- UI 层级
function parseUiXml(xml) {
  const nodes = []
  const re = /<node\b([^>]*)\/?>/g
  let m
  let depth = 0
  // 用简单的缩进计数：遇到 <node 就 +1，遇到 </node> 就 -1
  const tokens = xml.match(/<node\b[^>]*\/?>|<\/node>/g) || []
  for (const tk of tokens) {
    if (tk === '</node>') {
      depth = Math.max(0, depth - 1)
      continue
    }
    const attrs = {}
    const ar = /([\w-]+)="([^"]*)"/g
    let a
    while ((a = ar.exec(tk))) attrs[a[1]] = a[2]
    const b = (attrs.bounds || '').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/)
    nodes.push({
      depth,
      cls: (attrs.class || '').replace(/^.*\./, ''),
      text: attrs.text || '',
      desc: attrs['content-desc'] || '',
      id: attrs['resource-id'] || '',
      pkg: attrs.package || '',
      clickable: attrs.clickable === 'true',
      scrollable: attrs.scrollable === 'true',
      enabled: attrs.enabled !== 'false',
      checked: attrs.checked === 'true',
      bounds: attrs.bounds || '',
      x: b ? Math.round((Number(b[1]) + Number(b[3])) / 2) : 0,
      y: b ? Math.round((Number(b[2]) + Number(b[4])) / 2) : 0
    })
    if (!tk.endsWith('/>')) depth++
  }
  return nodes
}

async function uiDump(serial) {
  const remote = '/sdcard/adbtool-ui.xml'
  // uiautomator 偶发空转（界面正在动画 / 刚启动），失败就重试两次，别把偶发当错误
  let xml = ''
  for (let i = 0; i < 3; i++) {
    await shell(serial, `uiautomator dump --compressed ${remote} 2>&1`, { timeout: 30000 })
    const r = await shell(serial, `cat ${remote} 2>/dev/null; rm -f ${remote}`, { timeout: 20000 })
    xml = (r.stdout || '').trim()
    if (xml.startsWith('<?xml') || xml.startsWith('<hierarchy')) break
    if (i < 2) await new Promise((res) => setTimeout(res, 800))
  }
  if (!xml.startsWith('<?xml') && !xml.startsWith('<hierarchy')) {
    throw new Error('抓取 UI 层级失败：' + (xml.slice(0, 200) || '设备没有返回内容'))
  }
  const nodes = parseUiXml(xml)
  return { xml: xml.slice(0, 400000), nodes: nodes.slice(0, 800), total: nodes.length }
}

// ---------------------------------------------------------------- 存储 / 电池 / 开关
async function storageTop(serial, dir = '/sdcard', limit = 15) {
  const d = dir || '/sdcard'
  const [duR, dfR] = await Promise.all([
    shell(serial, `du -sm ${shq(d)}/* 2>/dev/null | sort -rn | head -${Math.max(1, Math.min(50, limit))}`, {
      timeout: 120000
    }),
    shell(serial, `df -m ${shq(d)} 2>/dev/null`, { timeout: 15000 })
  ])
  const rows = (duR.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^(\d+)\s+(.+)$/)
      if (!m) return null
      const p = m[2]
      return { mb: Number(m[1]), path: p, name: p.split('/').filter(Boolean).pop() || p }
    })
    .filter(Boolean)
  const dfLine = ((dfR.stdout || '').split(/\r?\n/).filter((x) => /\/|\d+%/.test(x)).pop() || '').trim()
  const dm = dfLine.match(/(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%/)
  return {
    dir: d,
    rows,
    total: dm ? { sizeMb: Number(dm[2]), usedMb: Number(dm[3]), freeMb: Number(dm[4]), pct: Number(dm[5]) } : null,
    raw: dfLine
  }
}

const BATT_HEALTH = { 1: '未知', 2: '良好', 3: '过热', 4: '已损坏', 5: '过压', 6: '未指定故障', 7: '过冷' }

async function batteryDetail(serial) {
  const [b, cyc, chg] = await Promise.all([
    shell(serial, 'dumpsys battery', { timeout: 15000 }),
    shell(serial, 'cat /sys/class/power_supply/battery/cycle_count 2>/dev/null', { timeout: 8000 }),
    shell(
      serial,
      'cat /sys/class/power_supply/battery/current_now 2>/dev/null; cat /sys/class/power_supply/battery/voltage_now 2>/dev/null',
      { timeout: 8000 }
    )
  ])
  const text = b.stdout || ''
  const get = (k) => {
    const m = text.match(new RegExp('^\\s*' + k + ':\\s*(.+)$', 'm'))
    return m ? m[1].trim() : ''
  }
  const chgLines = (chg.stdout || '').trim().split(/\r?\n/)
  const currentNow = Number(chgLines[0]) || 0 // µA，负数=放电
  const voltageNow = Number(chgLines[1]) || 0 // µV
  return {
    level: Number(get('level')) || 0,
    scale: Number(get('scale')) || 100,
    status: Number(get('status')) || 0,
    health: BATT_HEALTH[Number(get('health'))] || get('health') || '',
    present: get('present') === 'true',
    voltageMv: Number(get('voltage')) || Math.round(voltageNow / 1000) || 0,
    temperatureC: (Number(get('temperature')) || 0) / 10,
    technology: get('technology') || '',
    chargeCounterUah: Number(get('Charge counter')) || 0,
    currentNowMa: currentNow ? Math.round(currentNow / 1000) : 0,
    cycleCount: Number((cyc.stdout || '').trim()) || 0,
    raw: text.trim()
  }
}

const TOGGLE_DEFS = {
  wifi: { label: 'Wi-Fi', get: 'settings get global wifi_on', set: (on) => `svc wifi ${on ? 'enable' : 'disable'}` },
  bt: {
    label: '蓝牙',
    get: 'settings get global bluetooth_on',
    set: (on) => `svc bluetooth ${on ? 'enable' : 'disable'}`
  },
  data: {
    label: '移动数据',
    get: 'settings get global mobile_data',
    set: (on) => `svc data ${on ? 'enable' : 'disable'}`
  },
  airplane: {
    label: '飞行模式',
    get: 'settings get global airplane_mode_on',
    set: (on) =>
      `settings put global airplane_mode_on ${on ? 1 : 0}; am broadcast -a android.intent.action.AIRPLANE_MODE --ez state ${
        on ? 'true' : 'false'
      }`
  },
  stayon: {
    label: '屏幕常亮',
    get: 'settings get global stay_on_while_plugged_in',
    set: (on) => `svc power stayon ${on ? 'true' : 'false'}`
  },
  anim: {
    label: '动画缩放',
    get: 'settings get global window_animation_scale',
    set: (on) =>
      `settings put global window_animation_scale ${on ? 1 : 0}; settings put global transition_animation_scale ${
        on ? 1 : 0
      }; settings put global animator_duration_scale ${on ? 1 : 0}`
  }
}

async function togglesGet(serial) {
  const keys = Object.keys(TOGGLE_DEFS)
  const script = keys.map((k) => `${TOGGLE_DEFS[k].get} 2>/dev/null`).join('; echo @@; ')
  const r = await shell(serial, script, { timeout: 20000 })
  const parts = (r.stdout || '').split('@@').map((s) => s.trim())
  const out = {}
  keys.forEach((k, i) => {
    const v = (parts[i] || '').split(/\r?\n/).pop() || ''
    out[k] = { label: TOGGLE_DEFS[k].label, on: v === '1' || v === 'true' || (k === 'anim' && Number(v) > 0), raw: v }
  })
  return out
}

async function toggleSet(serial, key, on) {
  const def = TOGGLE_DEFS[key]
  if (!def) throw new Error('未知开关：' + key)
  const r = await shell(serial, def.set(!!on), { timeout: 15000 })
  return { ok: r.ok, out: ((r.stdout || '') + (r.stderr || '')).trim() }
}

async function screenOffTimeout(serial, ms) {
  if (ms == null) {
    const r = await shell(serial, 'settings get system screen_off_timeout', { timeout: 8000 })
    return { ms: Number((r.stdout || '').trim()) || 0 }
  }
  const v = Math.max(15000, Math.min(1800000, Number(ms)))
  await shell(serial, `settings put system screen_off_timeout ${v}`, { timeout: 8000 })
  return { ms: v }
}

// ---------------------------------------------------------------- 文件预览
const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i
const TXT_EXT = /\.(txt|log|json|xml|md|csv|ini|conf|properties|sh|js|java|kt|html|css|yml|yaml)$/i

async function previewFile(serial, remote) {
  const name = String(remote || '').split('/').pop() || ''
  const st = await fileStat(serial, remote)
  if (st.error) return { kind: 'error', name, error: st.error }
  if (IMG_EXT.test(name) || IMG_EXT.test(String(remote))) {
    if (st.size > 16 * 1024 * 1024) return { kind: 'toolarge', name, size: st.size }
    const r = await runBuffer(['-s', serial, 'exec-out', 'cat', remote], { timeout: 60000 })
    const buf = r.buffer
    if (!buf || buf.length < 100) return { kind: 'error', name, error: '读不到文件内容' }
    const mime = /\.png$/i.test(name)
      ? 'image/png'
      : /\.gif$/i.test(name)
        ? 'image/gif'
        : /\.webp$/i.test(name)
          ? 'image/webp'
          : /\.bmp$/i.test(name)
            ? 'image/bmp'
            : 'image/jpeg'
    return { kind: 'image', name, size: st.size, mime, dataUrl: `data:${mime};base64,` + buf.toString('base64') }
  }
  if (TXT_EXT.test(name) || st.size < 200 * 1024) {
    const r = await shell(serial, `head -c 60000 ${shq(remote)} 2>/dev/null`, { timeout: 30000 })
    const text = r.stdout || ''
    if (/[\x00-\x08\x0e-\x1f]/.test(text.slice(0, 2000)) && !TXT_EXT.test(name)) {
      return { kind: 'binary', name, size: st.size }
    }
    return { kind: 'text', name, size: st.size, text: text.slice(0, 60000), truncated: st.size > 60000 }
  }
  return { kind: 'binary', name, size: st.size }
}

// ---------------------------------------------------------------- 一页 HTML 报告
async function fullReport(serial) {
  const [env, apps, crashes, batt, info] = await Promise.all([
    envReport(serial).catch(() => ({ text: '环境报告失败' })),
    listAppsFast(serial).catch(() => ({ apps: [], meta: {} })),
    crashList(serial).catch(() => ({ crashes: [] })),
    batteryDetail(serial).catch(() => null),
    deviceInfo(serial).catch(() => ({}))
  ])
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false })
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  const appRows = (apps.apps || [])
    .slice(0, 500)
    .map(
      (a) =>
        `<tr><td>${esc(a.pkg)}</td><td>${esc(a.versionName || '')}</td><td>${a.system ? '系统' : '三方'}</td><td>${
          a.disabled ? '已禁用' : '启用'
        }</td></tr>`
    )
    .join('')
  const crashRows = (crashes.crashes || [])
    .slice(0, 100)
    .map((c) => `<tr><td>${esc(c.time || '')}</td><td>${esc(c.pkg || '')}</td><td>${esc((c.message || c.kind || '').slice(0, 160))}</td></tr>`)
    .join('')
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>设备测试报告 ${esc(
    info.model || serial
  )}</title>
<style>
body{font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;margin:32px;color:#1c2430;background:#f7f9fc}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px;padding-left:8px;border-left:3px solid #3d8ee8}
table{border-collapse:collapse;width:100%;background:#fff;font-size:13px}
th,td{border:1px solid #e3e8f0;padding:6px 8px;text-align:left}th{background:#f0f4fa}
.kv{display:grid;grid-template-columns:120px 1fr;gap:4px 12px;background:#fff;border:1px solid #e3e8f0;border-radius:8px;padding:12px}
.kv b{color:#5b6b82;font-weight:500}
pre{background:#fff;border:1px solid #e3e8f0;border-radius:8px;padding:12px;white-space:pre-wrap;font-size:12px}
</style></head><body>
<h1>${esc(info.model || '')} 测试环境报告</h1>
<div style="color:#6b7a90">生成时间 ${esc(stamp)} · 序列号 ${esc(serial)}</div>
<h2>设备</h2>
<div class="kv">
<b>型号</b><span>${esc(info.model || '')}</span>
<b>品牌</b><span>${esc(info.brand || '')}</span>
<b>系统</b><span>Android ${esc(info.android || '')}（SDK ${esc(info.sdk || '')}）</span>
<b>分辨率</b><span>${esc(info.resolution || '')} @ ${esc(info.density || '')}</span>
<b>ABI</b><span>${esc(info.abi || '')}</span>
<b>电量</b><span>${batt ? batt.level + '% · ' + batt.temperatureC + '°C · ' + batt.health : esc(info.batteryText || '')}</span>
<b>存储</b><span>${esc(info.storageText || '')}</span>
</div>
<h2>应用（${(apps.apps || []).length} 个，列出前 500）</h2>
<table><tr><th>包名</th><th>版本</th><th>类型</th><th>状态</th></tr>${appRows}</table>
<h2>崩溃 / ANR（${(crashes.crashes || []).length} 条）</h2>
<table><tr><th>时间</th><th>包名</th><th>摘要</th></tr>${crashRows || '<tr><td colspan="3">无记录</td></tr>'}</table>
<h2>环境明细</h2><pre>${esc((env && env.text) || '')}</pre>
</body></html>`
  return { html, stamp }
}

async function appCsv(serial) {
  const apps = await listAppsFast(serial)
  const head = '包名,版本名,versionCode,系统应用,已禁用,targetSdk,安装时间'
  const lines = (apps.apps || []).map((a) =>
    [a.pkg, a.versionName || '', a.versionCode || '', a.system ? '1' : '0', a.disabled ? '1' : '0', a.targetSdk || '', a.firstInstall || '']
      .map((v) => `"${String(v).replace(/"/g, '""')}"`)
      .join(',')
  )
  return { csv: [head, ...lines].join('\r\n'), count: lines.length }
}

function killAll() {
  logcatStreams.clear()
  for (const c of children) {
    try {
      c.kill()
    } catch {
      /* ignore */
    }
  }
  children.clear()
}

module.exports = {
  init,
  findAdb,
  getAdbPath,
  getAdbInfo,
  setAdbPath,
  version,
  startServer,
  killServer,
  restartServer,
  listDevices,
  deviceInfo,
  scanMdns,
  pair,
  connect,
  disconnect,
  enableTcpip,
  listApps,
  listAppsFast,
  appsMeta,
  installApk,
  appDetail,
  parseAppDetail,
  appAction,
  exportApk,
  listDir,
  parseLsLine,
  fsMkdir,
  fsRename,
  fsDelete,
  pullItems,
  pushFiles,
  fileSize,
  dirSize,
  fileStat,
  perfSample,
  perfProcs,
  crashList,
  envReport,  gfxReset,
  gfxinfo,
  appProcStat,
  coldStart,
  anrList,
  latency,
  diagnose,
  classifyConnError,
  getCmdLog,
  clearCmdLog,
  replayCmd,
  screenshot,
  // 投屏 / 输入注入 / 录屏 / 压测 / UI 层级 / 存储电池开关 / 预览与报告
  screenSize,
  mirrorFrame,
  mirrorFrameFile,
  inputTap,
  inputSwipe,
  inputKey,
  inputText,
  recordStart,
  recordStop,
  recordStatus,
  monkeyRun,
  uiDump,
  parseUiXml,
  storageTop,
  batteryDetail,
  togglesGet,
  toggleSet,
  screenOffTimeout,
  previewFile,
  fullReport,
  appCsv,
  KEYCODES,
  startLogcat,
  stopLogcat,
  clearLogcat,
  pidOf,
  execShell,
  parsePortRules,
  portList,
  portChange,
  reboot,
  killAll,
  humanSize,
  // 给 appmeta / 传输队列复用的底层能力
  run,
  runBuffer,
  shell,
  shellText,
  STATE_TEXT
}
