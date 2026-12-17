'use strict'

// “顽固”模拟器残留清理。
// 只处理「序列号像模拟器 + 状态不健康」的设备行；正常连接的设备一律不碰。
// 三条路径，影响由小到大：优雅关闭 → 断开 adb 连接 → 强制结束本机进程。
// 每个动作执行前都会重新读一遍设备列表二次判定，避免界面状态过时误伤正常设备。

const { execFileSync, spawnSync } = require('child_process')
const adb = require('./adb')
const { psExe } = require('./ps')

// 正常连接的设备（含在线模拟器）不算残留，绝不允许清理
const HEALTHY_STATES = new Set(['device'])

/** 序列号是否像模拟器 / 无线存根 */
function serialKind(serial) {
  const s = String(serial || '')
  // 标准 AVD：`emulator-5554`，控制台端口就是 5554
  if (/^emulator-\d+$/.test(s)) return { kind: 'avd', port: Number(s.split('-')[1]) }
  // adb mDNS 无线存根：`adb-XXXX._adb-tls-connect._tcp`（各种下划线写法都认）
  if (/adb[-_]?tls[-_]?connect/i.test(s)) return { kind: 'mdns', port: 0 }
  // 本机回环 TCP（第三方模拟器常见）：127.0.0.1:5555
  const loop = /^(?:127\.0\.0\.1|localhost|0\.0\.0\.0):(\d+)$/i.exec(s)
  if (loop) return { kind: 'local', port: Number(loop[1]) }
  return { kind: '', port: 0 }
}

/**
 * 唯一的残留判定入口（主进程为准）。
 * 条件：序列号像模拟器/存根，且状态不是正常连接。
 */
function classify(d) {
  const sk = serialKind(d && d.serial)
  const state = String((d && d.state) || '')
  const residual = !!sk.kind && !HEALTHY_STATES.has(state)
  const addr = String((d && d.addr) || '')
  const target = addr || String((d && d.serial) || '')
  const reason = !sk.kind
    ? '序列号不是模拟器或本地存根'
    : HEALTHY_STATES.has(state)
      ? '设备正常连接中，不属于残留'
      : `状态「${state || '未知'}」的${sk.kind === 'avd' ? '模拟器' : '本地存根'}残留`
  return { residual, kind: sk.kind, port: sk.port, state, serial: String((d && d.serial) || ''), target, reason }
}

/** 动作前重新读列表做二次校验，返回 { d, c } */
async function assertResidual(serial) {
  const key = String(serial || '')
  if (!key) throw new Error('缺少设备序列号')
  const list = await adb.listDevices()
  const d = ((list && list.devices) || []).find((x) => x.serial === key)
  if (!d) throw new Error('这台设备已不在线，可能已被清理')
  const c = classify(d)
  if (!c.residual) throw new Error(c.reason + '，已取消操作')
  return { d, c }
}

/** netstat 里监听某端口的 PID（Windows） */
function listeningPids(port) {
  if (!port || process.platform !== 'win32') return []
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    const pids = new Set()
    const suffix = ':' + port
    for (const line of String(out).split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue
      const parts = line.trim().split(/\s+/)
      const local = parts[1] || ''
      if (!local.endsWith(suffix)) continue
      const pid = Number(parts[parts.length - 1])
      if (pid > 4) pids.add(pid)
    }
    return Array.from(pids)
  } catch {
    return []
  }
}

/** 本机模拟器相关进程（emulator.exe / qemu-system-*.exe） */
function emulatorProcesses() {
  if (process.platform !== 'win32') return []
  const cmd =
    "$ErrorActionPreference='SilentlyContinue';" +
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(emulator|qemu-system)' } |" +
    'Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress -Depth 3'
  try {
    const r = spawnSync(psExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 12000,
      maxBuffer: 8 * 1024 * 1024
    })
    if (r.error || r.status !== 0) return []
    const j = JSON.parse((r.stdout || '').trim() || '[]')
    return (Array.isArray(j) ? j : [j])
      .map((p) => ({ pid: Number(p.ProcessId) || 0, name: String(p.Name || ''), cmd: String(p.CommandLine || '') }))
      .filter((p) => p.pid > 4)
  } catch {
    return []
  }
}

/** 尽量问出 AVD 名字（离线时可能失败，失败就算了） */
async function avdName(serial) {
  try {
    const r = await adb.run(['-s', serial, 'emu', 'avd', 'name'], { noLog: true, timeout: 5000 })
    const name = String(r.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s && !/^OK$/i.test(s) && !/^error/i.test(s))
    return name || ''
  } catch {
    return ''
  }
}

/**
 * 找出属于该残留实例的本机进程。
 * 只认模拟器进程名，且必须与端口 / AVD 名对得上；认不出就宁可不杀。
 */
async function findTargets(c) {
  const procs = emulatorProcesses()
  if (!procs.length) return []
  const byPid = new Map(procs.map((p) => [p.pid, p]))
  const pids = new Set(listeningPids(c.port))
  const name = c.kind === 'avd' ? await avdName(c.serial) : ''
  for (const p of procs) {
    const cmd = p.cmd.toLowerCase()
    if (name && cmd.includes((' ' + name).toLowerCase())) pids.add(p.pid)
    // 端口既可能写成 -port 5554，也可能就是 5554；进程名已在下面白名单里过滤
    if (c.port && new RegExp('(^|[^0-9])' + c.port + '([^0-9]|$)').test(cmd)) pids.add(p.pid)
  }
  const out = []
  for (const pid of pids) {
    if (pid === process.pid || pid === process.ppid) continue
    const p = byPid.get(pid)
    // 查不到进程详情、或名字不是模拟器 → 不杀
    if (!p || !/^(emulator|qemu-system)/i.test(p.name)) continue
    out.push({ pid, name: p.name, cmd: p.cmd.slice(0, 300) })
  }
  return out
}

/** 弹确认框前给渲染层看的信息：目标、可能要结束的进程 */
async function probe(serial) {
  const { d, c } = await assertResidual(serial)
  const processes = c.kind === 'avd' || c.kind === 'local' ? await findTargets(c) : []
  return {
    serial: c.serial,
    state: c.state,
    kind: c.kind,
    reason: c.reason,
    target: c.target,
    model: (d && d.model) || '',
    processes
  }
}

/** 优雅关闭：AVD 走 `emu kill`；无线/本地存根没有本机控制台，退化为断开连接 */
async function close(serial) {
  const { c } = await assertResidual(serial)
  if (c.kind === 'avd') {
    const r = await adb.run(['-s', c.serial, 'emu', 'kill'], { timeout: 15000 })
    const out = ((r.stdout || '') + (r.stderr || '')).trim()
    if (!r.ok && !/device offline|no devices|device not found/i.test(out)) throw new Error(out || '关闭模拟器失败')
    return { mode: 'emu-kill', serial: c.serial, target: c.target, out }
  }
  const r = await adb.run(['disconnect', c.target], { timeout: 15000 })
  return {
    mode: 'disconnect',
    serial: c.serial,
    target: c.target,
    out: ((r.stdout || '') + (r.stderr || '')).trim()
  }
}

/** 断开 adb 连接：只移除传输条目，不动本机进程 */
async function disconnect(serial) {
  const { c } = await assertResidual(serial)
  const r = await adb.run(['disconnect', c.target], { timeout: 15000 })
  return {
    mode: 'disconnect',
    serial: c.serial,
    target: c.target,
    out: ((r.stdout || '') + (r.stderr || '')).trim()
  }
}

/** 强制结束：taskkill 匹配到的模拟器进程，再断开残留的 adb 条目 */
async function forceKill(serial) {
  const { c } = await assertResidual(serial)
  const targets = await findTargets(c)
  const killed = []
  const failed = []
  for (const t of targets) {
    try {
      const r = spawnSync('taskkill', ['/PID', String(t.pid), '/F', '/T'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 12000
      })
      if (r.status === 0 && !r.error) killed.push(t)
      else failed.push({ ...t, error: String(r.stderr || r.stdout || r.error || 'taskkill 失败').trim() })
    } catch (e) {
      failed.push({ ...t, error: e && e.message ? e.message : String(e) })
    }
  }
  // 进程没了，adb 里的条目可能还在，顺手断开（这一步也可能因为设备已消失而报错，忽略）
  let unlinked = null
  try {
    unlinked = await disconnect(serial)
  } catch {
    /* ignore */
  }
  return { mode: 'force-kill', serial: c.serial, target: c.target, targets, killed, failed, unlinked }
}

// ------------------------------------------------------------------ 重复 mDNS 连接
// adb 在同名 mDNS 服务撞名时会给后一个加 " (2)." / " (3)." 编号，例如：
//   adb-XXXX (2)._adb-tls-connect._tcp   ← 重复条目（可单独断开）
//   adb-XXXX._adb-tls-connect._tcp       ← 主连接（要保留）
// 只认「带编号 + mDNS + 还有一条同名在线连接」这一种情况，避免把设备彻底断开。
const DUP_MARK_RE = /\s\(\d+\)(?=\.)/

function mdnsDuplicateInfo(d, devices) {
  if (!d) return { duplicate: false, reason: '设备不存在' }
  const serial = String(d.serial || '')
  const sk = serialKind(serial)
  if (sk.kind !== 'mdns') return { duplicate: false, reason: '不是 mDNS 无线设备' }
  if (!DUP_MARK_RE.test(serial)) return { duplicate: false, reason: '不是带编号的重复条目' }
  const base = serial.replace(DUP_MARK_RE, '')
  const siblings = (devices || []).filter(
    (x) =>
      x &&
      x.serial !== serial &&
      serialKind(x.serial).kind === 'mdns' &&
      String(x.serial).replace(DUP_MARK_RE, '') === base
  )
  const online = siblings.find((x) => x.state === 'device')
  if (!online)
    return { duplicate: false, reason: '没有另一条同名在线连接，断开会让设备彻底掉线，已阻止' }
  return {
    duplicate: true,
    kind: 'mdns',
    serial,
    base,
    sibling: online.serial,
    state: String(d.state || ''),
    model: String(d.model || '')
  }
}

/** 执行前重新读一遍设备列表，确认目标仍是重复条目且主连接仍在线 */
async function assertDuplicate(serial) {
  const key = String(serial || '')
  if (!key) throw new Error('缺少设备序列号')
  const list = await adb.listDevices()
  const devices = (list && list.devices) || []
  const d = devices.find((x) => x.serial === key)
  if (!d) throw new Error('这条连接已经不在线，可能已被清理')
  const info = mdnsDuplicateInfo(d, devices)
  if (!info.duplicate) throw new Error(info.reason || '不是可清理的重复连接')
  return { d, info }
}

async function probeDuplicate(serial) {
  const { info } = await assertDuplicate(serial)
  return { ...info }
}

/** 只断开这一条 adb 连接记录，保留同名主连接，不动任何本机进程 */
async function disconnectDuplicate(serial) {
  const { info } = await assertDuplicate(serial)
  const r = await adb.run(['disconnect', info.serial], { timeout: 15000 })
  const out = ((r.stdout || '') + (r.stderr || '')).trim()
  return { mode: 'disconnect-duplicate', serial: info.serial, sibling: info.sibling, out }
}

module.exports = {
  classify,
  serialKind,
  probe,
  close,
  disconnect,
  forceKill,
  findTargets,
  mdnsDuplicateInfo,
  probeDuplicate,
  disconnectDuplicate
}
