'use strict'

// adb 选用的唯一出处：主进程里凡是要「找一个 adb」的地方都走这里，
// 免得出现「界面显示 A、scrcpy 用 B、模拟器从 C 反推 SDK」三套结果。
//
// 顺序（前者覆盖后者）：
//   1. 手动指定（界面上选的，存在设置里，属于显式覆盖）
//   2. 环境变量 ADB_PATH —— 系统级显式覆盖
//   3. 系统 PATH —— where.exe adb 的全部结果
//   4. 常见 SDK 安装位置
//   5. 随包 resources/platform-tools/adb.exe —— 系统里一个 adb 都没有时的兜底
//
// 也就是说：系统装了 adb 就用系统的，没装才用内置那份。
//
// 另外：SDK 根目录的发现跟「当前用哪个 adb」解耦（sdkRoots），
// 否则一旦用随包 adb 兜底，反推出来的 SDK 会变成 <应用目录>\resources，模拟器就找不到了。

const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFileSync } = require('child_process')

const SOURCE_TEXT = {
  manual: '手动指定',
  bundled: '随包内置',
  env: '环境变量 ADB_PATH',
  path: '系统 PATH',
  sdk: 'SDK 目录',
  none: '未找到'
}

function isFile(p) {
  try {
    return !!p && fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** PATH 里所有 adb.exe（可能不止一个，旧版残留最容易在这里） */
function pathAdbAll() {
  try {
    const out = execFileSync('where.exe', ['adb'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    })
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && isFile(s))
  } catch {
    return []
  }
}

function bundledAdb() {
  const cands = []
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'platform-tools', 'adb.exe'))
  cands.push(path.join(__dirname, '..', '..', 'resources', 'platform-tools', 'adb.exe'))
  for (const p of cands) if (isFile(p)) return p
  return ''
}

/** 常见 SDK 安装位置（找的是 platform-tools\adb.exe） */
function sdkAdbCandidates() {
  const roots = []
  for (const k of ['ANDROID_SDK_ROOT', 'ANDROID_HOME']) {
    if (process.env[k]) roots.push(process.env[k])
  }
  const local = process.env.LOCALAPPDATA || ''
  const home = os.homedir()
  if (local) roots.push(path.join(local, 'Android', 'Sdk'))
  roots.push(path.join(home, 'AppData', 'Local', 'Android', 'Sdk'))
  roots.push('D:\\Env\\Windows\\android\\sdk')
  roots.push('C:\\Android\\sdk', 'D:\\Android\\sdk', 'C:\\Android', 'D:\\Android')
  // PATH 里的 adb 通常是 <sdk>\platform-tools\adb.exe，把它所在的 SDK 也算进来
  for (const p of pathAdbAll()) roots.push(path.resolve(path.dirname(p), '..'))
  return roots.map((r) => path.join(r, 'platform-tools', 'adb.exe'))
}

function dedupe(list) {
  const seen = new Set()
  const out = []
  for (const it of list) {
    const key = it.path.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(it)
  }
  return out
}

/**
 * 解析当前该用哪个 adb
 * @param {string} manualPath 界面上手动指定的路径（可以是空）
 */
function resolveAdb(manualPath) {
  const cands = []
  if (manualPath) cands.push({ path: manualPath, source: 'manual' })
  if (process.env.ADB_PATH) cands.push({ path: process.env.ADB_PATH, source: 'env' })
  for (const p of pathAdbAll()) cands.push({ path: p, source: 'path' })
  for (const p of sdkAdbCandidates()) cands.push({ path: p, source: 'sdk' })
  // 内置的最后兜底：机器上找不到任何系统 adb 时才用它
  const bundled = bundledAdb()
  if (bundled) cands.push({ path: bundled, source: 'bundled' })

  const all = dedupe(cands).map((it) => ({ ...it, exists: isFile(it.path) }))
  const hit = all.find((it) => it.exists) || null
  return {
    path: hit ? hit.path : '',
    source: hit ? hit.source : 'none',
    sourceText: hit ? SOURCE_TEXT[hit.source] : SOURCE_TEXT.none,
    exists: !!hit,
    // 供诊断展示：这台机器上还有哪些 adb，容易抢 5037
    candidates: all
  }
}

/** 真实 SDK 根目录（不会返回随包 resources 那种假 SDK） */
function sdkRoots() {
  const roots = []
  for (const k of ['ANDROID_SDK_ROOT', 'ANDROID_HOME']) {
    if (process.env[k]) roots.push(process.env[k])
  }
  const local = process.env.LOCALAPPDATA || ''
  if (local) roots.push(path.join(local, 'Android', 'Sdk'))
  roots.push(path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk'))
  roots.push('D:\\Env\\Windows\\android\\sdk')
  roots.push('C:\\Android\\sdk', 'D:\\Android\\sdk', 'C:\\Android', 'D:\\Android')
  for (const p of pathAdbAll()) roots.push(path.resolve(path.dirname(p), '..'))
  const out = []
  for (const r of roots) {
    const abs = path.resolve(r)
    if (out.some((x) => x.toLowerCase() === abs.toLowerCase())) continue
    out.push(abs)
  }
  return out
}

module.exports = { resolveAdb, sdkRoots, pathAdbAll, bundledAdb, sdkAdbCandidates, SOURCE_TEXT, isFile }
