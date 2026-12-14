'use strict'

// 检查 GitHub 上的 release 有没有新版本。
// 和 scrcpy 下载一样：先直连 api.github.com，不通再走内置加速前缀。

const { app } = require('electron')

const REPO = 'dszoo/adbm'
const API = `https://api.github.com/repos/${REPO}/releases/latest`
const MIRRORS = ['', 'https://ghfast.top/', 'https://gh-proxy.com/']

function cmpVer(a, b) {
  const pa = String(a || '')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0)
  const pb = String(b || '')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0
    const y = pb[i] || 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

function proxy(raw, mirror) {
  const m = String(mirror || '').trim()
  if (!m) return raw
  return m.replace(/\/+$/, '') + '/' + raw
}

async function getJson(pathname, timeoutMs = 15000) {
  let lastErr = null
  for (const m of MIRRORS) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const r = await fetch(proxy(pathname, m), {
        signal: ac.signal,
        redirect: 'follow',
        headers: { 'User-Agent': 'ADB-Manager', Accept: 'application/vnd.github+json' }
      })
      clearTimeout(timer)
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return await r.json()
    } catch (e) {
      clearTimeout(timer)
      lastErr = e
    }
  }
  throw new Error('连不上 GitHub（已试过直连和内置加速）：' + (lastErr && lastErr.message ? lastErr.message : '未知错误'))
}

function assetInfo(a) {
  return {
    name: a.name,
    size: a.size,
    downloads: a.download_count,
    url: a.browser_download_url
  }
}

async function check() {
  const current = app.getVersion()
  const j = await getJson(API)
  const latest = String(j.tag_name || '').replace(/^v/i, '')
  const assets = (j.assets || []).map(assetInfo)
  const setup = assets.find((a) => /Setup\.exe$/i.test(a.name)) || null
  const portable = assets.find((a) => /Portable\.exe$/i.test(a.name)) || null
  return {
    repo: REPO,
    current,
    latest,
    hasUpdate: !!latest && cmpVer(latest, current) > 0,
    title: j.name || j.tag_name || '',
    notes: j.body || '',
    url: j.html_url || `https://github.com/${REPO}/releases/latest`,
    publishedAt: j.published_at || '',
    setup,
    portable
  }
}

module.exports = { check, cmpVer, REPO }
