'use strict'

// 文件传输队列：adb push / pull 都走这里，统一进度、并发、失败重试
// adb 在管道下仍然会往 stderr 打 "[ 42%] /sdcard/x.apk"，按行解析百分比

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const adb = require('./adb')

const MAX_PARALLEL = 2

let seq = 1
const tasks = new Map()
const pending = []
let running = 0
let notifyFn = null
let notifyTimer = null

function init(fn) {
  notifyFn = typeof fn === 'function' ? fn : null
}

function flush() {
  if (notifyTimer) return
  notifyTimer = setTimeout(() => {
    notifyTimer = null
    if (notifyFn) {
      try {
        notifyFn(list())
      } catch {
        /* ignore */
      }
    }
  }, 250)
}

function pub(t) {
  return {
    id: t.id,
    kind: t.kind,
    serial: t.serial,
    name: t.name,
    local: t.local,
    remote: t.remote,
    state: t.state,
    percent: t.percent,
    bytes: t.bytes,
    total: t.total,
    speed: t.speed,
    error: t.error || '',
    startedAt: t.startedAt || 0,
    endedAt: t.endedAt || 0
  }
}

function list() {
  return [...tasks.values()].map(pub)
}

function add(spec) {
  const id = seq++
  const t = {
    id,
    kind: spec.kind, // push | pull
    serial: spec.serial,
    local: spec.local || '',
    remote: spec.remote || '',
    name: spec.name || path.basename(String(spec.local || spec.remote || '')),
    size: Number(spec.size) || 0,
    state: 'queued',
    percent: 0,
    bytes: 0,
    total: Number(spec.size) || 0,
    speed: 0,
    error: '',
    startedAt: 0,
    endedAt: 0
  }
  tasks.set(id, t)
  pending.push(id)
  flush()
  pump()
  return id
}

function pump() {
  while (running < MAX_PARALLEL && pending.length) {
    const id = pending.shift()
    const t = tasks.get(id)
    if (!t || t.state !== 'queued') continue
    run(t)
  }
}

// adb shell 把整条命令交给设备 sh 执行，含空格/引号的远端路径需要转义
function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

// 新版 adb（37.x / 1.0.41）在输出走管道（程序捕获）时不再打印中间的 "[NN%]" 进度，
// 只有结束那一行汇总，所以旧的按行解析百分比拿不到任何中间值，进度条会一直停在 0%。
// 改为自己读「已落盘字节数」：push 读设备端目标文件，pull 读本机目标文件。
// 目录任务（push 一个文件夹）没有单一目标文件、拿不到准确字节数，跳过轮询。
function startProgressPoll(t) {
  if (!t.total) return null
  let busy = false
  const localFile =
    t.kind === 'pull' ? path.join(t.local || '', path.basename(t.remote || '')) : ''
  const quoteRemote = shellQuote(t.remote || '')
  const timer = setInterval(async () => {
    if (t.state !== 'running' || busy) return
    busy = true
    try {
      let bytes = 0
      if (t.kind === 'push') {
        const r = await adb.run(['-s', t.serial, 'shell', 'stat -c %s ' + quoteRemote], {
          timeout: 5000,
          noLog: true
        })
        const n = Number(String(r.stdout || '').trim().split(/\s+/)[0])
        if (Number.isFinite(n) && n > 0) bytes = n
      } else {
        try {
          bytes = fs.statSync(localFile).size
        } catch {
          bytes = 0
        }
      }
      if (t.state !== 'running') return
      if (bytes > 0 && bytes <= t.total * 1.02) {
        const pct = Math.min(99, Math.round((bytes / t.total) * 100))
        if (pct > t.percent) {
          t.percent = pct
          t.bytes = bytes
          const dt = (Date.now() - t.startedAt) / 1000
          if (dt > 0.8) t.speed = Math.round(bytes / dt)
          flush()
        }
      }
    } catch {
      /* ignore */
    } finally {
      busy = false
    }
  }, 250)
  return timer
}

function run(t) {
  const args =
    t.kind === 'push'
      ? ['-s', t.serial, 'push', t.local, t.remote]
      : ['-s', t.serial, 'pull', t.remote, t.local]

  running++
  t.state = 'running'
  t.startedAt = Date.now()
  t.percent = 0
  t.bytes = 0
  t.error = ''
  flush()

  let child
  try {
    child = spawn(adb.getAdbPath(), args, { windowsHide: true })
  } catch (e) {
    running--
    t.state = 'error'
    t.error = e.message
    flush()
    pump()
    return
  }
  t.child = child
  const pollTimer = startProgressPoll(t)

  const bufRef = { s: '' }
  const onData = (d) => {
    const text = d.toString('utf8')
    bufRef.s += text
    const lines = bufRef.s.split(/\r?\n/)
    bufRef.s = lines.pop() || ''
    for (const line of lines) takeLine(t, line)
    if (bufRef.s.length > 4000) bufRef.s = ''
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)

  const finish = (code) => {
    if (pollTimer) clearInterval(pollTimer)
    running--
    t.child = null
    const now = Date.now()
    t.endedAt = now
    if (t.state === 'canceled') {
      t.error = '已取消'
    } else if (code === 0 && !/error:|failed|No such file|not found/i.test(t.lastMsg || '')) {
      t.state = 'done'
      t.percent = 100
      t.bytes = t.total || t.bytes
      t.speed = 0
    } else {
      t.state = 'error'
      t.error = (t.lastMsg || '').trim().slice(0, 200) || `adb 退出码 ${code}`
    }
    t.lastMsg = ''
    flush()
    pump()
  }
  child.on('error', (e) => {
    t.lastMsg = e.message
    finish(-1)
  })
  child.on('close', (code) => finish(code))
}

function takeLine(t, line) {
  const s = line.replace(/\r/g, '').trim()
  if (!s) return
  t.lastMsg = s
  const m = s.match(/(\d{1,3})%/)
  if (m) {
    const p = Math.max(0, Math.min(100, Number(m[1])))
    // 只升不降：stat 轮询可能已经推进到更高百分比，别被旧 adb 的百分比回拉
    if (p > t.percent) {
      t.percent = p
      if (t.total) t.bytes = Math.round((t.total * p) / 100)
      const dt = (Date.now() - t.startedAt) / 1000
      if (dt > 0.8 && t.bytes) t.speed = Math.round(t.bytes / dt)
      flush()
    }
    return
  }
  if (/error|failed|denied|not found|No such file/i.test(s)) t.lastMsg = s
  else flush()
}

function cancel(id) {
  const t = tasks.get(Number(id))
  if (!t) return false
  if (t.state === 'running' && t.child) {
    t.state = 'canceled'
    try {
      t.child.kill()
    } catch {
      /* ignore */
    }
    flush()
    return true
  }
  if (t.state === 'queued') {
    t.state = 'canceled'
    t.endedAt = Date.now()
    t.error = '已取消'
    const i = pending.indexOf(t.id)
    if (i >= 0) pending.splice(i, 1)
    flush()
    return true
  }
  return false
}

function retry(id) {
  const t = tasks.get(Number(id))
  if (!t) return false
  if (t.state === 'running' || t.state === 'queued') return false
  t.state = 'queued'
  t.percent = 0
  t.bytes = 0
  t.speed = 0
  t.error = ''
  t.startedAt = 0
  t.endedAt = 0
  pending.push(t.id)
  flush()
  pump()
  return true
}

function clearDone() {
  let n = 0
  for (const [id, t] of [...tasks.entries()]) {
    if (t.state === 'done' || t.state === 'canceled') {
      tasks.delete(id)
      n++
    }
  }
  flush()
  return n
}

/** 单条移除记录：只删已经结束的任务（完成 / 失败 / 已取消） */
function removeOne(id) {
  const n = Number(id)
  const t = tasks.get(n)
  if (!t) return false
  if (t.state === 'running' || t.state === 'queued') return false
  tasks.delete(n)
  flush()
  return true
}

function clearAll() {
  for (const t of tasks.values()) {
    if (t.state === 'running' && t.child) {
      try {
        t.child.kill()
      } catch {
        /* ignore */
      }
    }
  }
  tasks.clear()
  pending.length = 0
  flush()
  return true
}

/** 给调用方一个「等全部结束」的钩子（批量上传后用） */
function waitAll() {
  return new Promise((resolve) => {
    const tick = () => {
      const busy = [...tasks.values()].some((t) => t.state === 'running' || t.state === 'queued')
      if (!busy) return resolve(list())
      setTimeout(tick, 400)
    }
    tick()
  })
}

/** 本机文件大小（push 时算总进度用） */
function localSize(p) {
  try {
    return fs.statSync(p).size
  } catch {
    return 0
  }
}

module.exports = {
  init,
  add,
  list,
  cancel,
  retry,
  removeOne,
  clearDone,
  clearAll,
  waitAll,
  localSize
}
