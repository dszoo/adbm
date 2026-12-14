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
    if (p !== t.percent) {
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
