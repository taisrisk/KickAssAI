#!/usr/bin/env node
'use strict'

const http        = require('node:http')
const https       = require('node:https')
const net         = require('node:net')
const fs          = require('node:fs')
const path        = require('node:path')
const os          = require('node:os')
const crypto      = require('node:crypto')
const { execFile } = require('node:child_process')
const { BrowserSession, buildHtml, extractPatchedBlock, findChrome, closeBrowser, setRateLimit, getRateLimit, getLbQueueStats } = require('./browser-worker.cjs')

const PORT      = 7355
const HOME      = os.homedir()
const DATA_FILE = path.join(__dirname, 'data.json')
const CC_ROOT   = path.join(HOME, '.vscode', 'extensions')

// ── Live balance fetcher ──────────────────────────────────────────────────────
const KB_BACKEND  = 'https://kickbacks-backend-gmdaqm2c7q-uw.a.run.app'
const KB_WEB      = 'https://kickbacks.ai'
const TOKEN_CACHE = path.join(__dirname, '.token-cache.json')

const PS_UNPROTECT = "Add-Type -AssemblyName System.Security;$e=[Convert]::FromBase64String($env:VIBE_ADS_SECRET);[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($e,$null,'CurrentUser'))"
const PS_PROTECT   = "Add-Type -AssemblyName System.Security;$b=[Text.Encoding]::UTF8.GetBytes($env:VIBE_ADS_PLAIN);[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'))"

let _kbToken     = null
let _kbExpiry    = 0
let _liveBalance = { today: null, lifetime: null, month: null, fetchedAt: 0, error: null }

// Load cached token from disk (survives server restarts within the 1h JWT window)
try {
  const tc = JSON.parse(fs.readFileSync(TOKEN_CACHE, 'utf8'))
  if (tc.token && tc.expiry && Date.now() < tc.expiry) {
    _kbToken  = tc.token
    _kbExpiry = tc.expiry
    console.log('  Token:    loaded from cache ✓')
  }
} catch {}

function readAuthJson() {
  try {
    const p = path.join(HOME, '.kickbacks', 'auth.json')
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null
  } catch { return null }
}

function decryptDpapi(b64) {
  return new Promise((resolve, reject) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_UNPROTECT], {
      timeout: 6000, windowsHide: true,
      env: { ...process.env, VIBE_ADS_SECRET: b64 }
    }, (err, stdout) => err ? reject(err) : resolve(stdout.trim()))
  })
}

async function getRefreshToken() {
  const auth = readAuthJson()
  if (!auth?.refresh) return null
  const m = auth.refresh.match(/^dpapi:\d+:(.+)$/)
  if (!m) return auth.refresh.trim()   // plain (dev env)
  return decryptDpapi(m[1]).catch(() => null)
}

function kbGet(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'GET',
      headers: { accept: 'application/json', ...headers }
    }, res => {
      let raw = ''; res.on('data', c => raw += c)
      res.on('end', () => {
        try { resolve({ ok: res.statusCode < 300, status: res.statusCode, body: JSON.parse(raw) }) }
        catch { resolve({ ok: false, status: res.statusCode, body: null }) }
      })
    }).on('error', reject).end()
  })
}

function kbPost(urlStr, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr), data = JSON.stringify(body)
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers }
    }, res => {
      let raw = ''; res.on('data', c => raw += c)
      res.on('end', () => {
        try { resolve({ ok: res.statusCode < 300, status: res.statusCode, body: JSON.parse(raw) }) }
        catch { resolve({ ok: false, status: res.statusCode, body: null }) }
      })
    })
    req.on('error', reject); req.end(data)
  })
}

function encryptDpapi(plain) {
  return new Promise((resolve, reject) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_PROTECT], {
      timeout: 6000, windowsHide: true,
      env: { ...process.env, VIBE_ADS_PLAIN: plain }
    }, (err, stdout) => err ? reject(err) : resolve(stdout.trim()))
  })
}

async function refreshKbToken() {
  const rt = await getRefreshToken()
  if (!rt) return false
  const r = await kbPost(`${KB_BACKEND}/v1/auth/refresh`, { refresh_token: rt }).catch(() => null)
  if (!r?.ok || !r.body?.access_token) return false
  _kbToken  = r.body.access_token
  _kbExpiry = Date.now() + 50 * 60 * 1000

  // Persist access token to disk so restarts within the hour don't need another refresh
  try { fs.writeFileSync(TOKEN_CACHE, JSON.stringify({ token: _kbToken, expiry: _kbExpiry })) } catch {}

  // Persist new rotating refresh token back to auth.json (DPAPI-encrypted)
  if (r.body.refresh_token) {
    try {
      const enc = await encryptDpapi(r.body.refresh_token)
      const authPath = path.join(HOME, '.kickbacks', 'auth.json')
      const existing = fs.existsSync(authPath) ? JSON.parse(fs.readFileSync(authPath, 'utf8')) : {}
      fs.writeFileSync(authPath, JSON.stringify({ ...existing, refresh: `dpapi:1:${enc}` }))
    } catch {}
  }
  return true
}

async function ensureKbToken() {
  if (_kbToken && Date.now() < _kbExpiry) return true
  return refreshKbToken().catch(() => false)
}

async function fetchLiveBalance() {
  try {
    const ok = await ensureKbToken()
    if (!ok) { _liveBalance = { ..._liveBalance, error: 'not signed in' }; return }

    // Primary: portfolio endpoint (same one the extension uses — always has balances)
    const r = await kbGet(
      `${KB_BACKEND}/v1/portfolio?claude_code_version=2.1.181`,
      { authorization: `Bearer ${_kbToken}` }
    ).catch(() => null)

    if (r?.ok && r.body?.balances) {
      const b = r.body.balances
      _liveBalance = {
        today:     b.today_usd    ?? '0.00',
        lifetime:  b.lifetime_usd ?? '0.00',
        month:     b.month_usd    ?? null,
        fetchedAt: Date.now(),
        error:     null,
      }
      return
    }

    // Fallback: web ledger endpoint (as shown in browser network tab)
    const r2 = await kbGet(
      `${KB_WEB}/me/api/ledger?limit=0`,
      { 'x-forward-bearer': _kbToken }
    ).catch(() => null)

    if (r2?.ok && r2.body) {
      const b = r2.body
      _liveBalance = {
        today:     b.today_usd    ?? b.usdToday    ?? '0.00',
        lifetime:  b.lifetime_usd ?? b.usd         ?? '0.00',
        month:     b.month_usd    ?? b.usdMonth     ?? null,
        fetchedAt: Date.now(),
        error:     null,
      }
    } else {
      _liveBalance = { ..._liveBalance, error: `fetch failed ${r2?.status}`, fetchedAt: Date.now() }
    }
  } catch (e) {
    _liveBalance = { ..._liveBalance, error: e.message }
  }
}

// Poll every 5s; first fetch at startup after a short delay
setTimeout(() => fetchLiveBalance(), 3000)
setInterval(() => fetchLiveBalance(), 5_000)

// ── Preset modes ──────────────────────────────────────────────────────────────
// chatIntervalMs controls the full cycle time. workingTimeMs is now informational
// only — the queue-serialised loop uses a fixed 5200ms + humanizeDelay() hold.
// parallelSessions = queue depth: 3 gives "1 active + 2 ready" which eliminates
// idle gaps without wasting Chrome tabs. Higher counts allowed via UI picker.
const MODES = {
  hyper: {
    label: 'Hyper', icon: '⚡⚡', rate: '~$6.5/hr',
    sessionLengthMs: 3_600_000,
    workingTimeMs: 5800, workingVariance: 0.01,
    chatIntervalMs: 6200, chatVariance: 0.05,
    parallelSessions: 3,
  },
  turbo: {
    label: 'Turbo', icon: '🚀', rate: '~$6/hr',
    sessionLengthMs: 3_600_000,
    workingTimeMs: 5800, workingVariance: 0.02,
    chatIntervalMs: 7000, chatVariance: 0.05,
    parallelSessions: 3,
  },
  burst: {
    label: 'Burst', icon: '⚡', rate: '~$5/hr',
    sessionLengthMs: 3_600_000,
    workingTimeMs: 5800, workingVariance: 0.05,
    chatIntervalMs: 8000, chatVariance: 0.08,
    parallelSessions: 3,
  },
  fast: {
    label: 'Fast', icon: '🔄', rate: '~$3.5/hr',
    sessionLengthMs: 86_400_000,
    workingTimeMs: 25000, workingVariance: 0.10,
    chatIntervalMs: 12000, chatVariance: 0.10,
    parallelSessions: 2,
  },
  standard: {
    label: 'Standard', icon: '💰', rate: '~$2/hr',
    sessionLengthMs: 86_400_000,
    workingTimeMs: 55000, workingVariance: 0.15,
    chatIntervalMs: 20000, chatVariance: 0.12,
    parallelSessions: 2,
  },
  low: {
    label: 'Low', icon: '🌙', rate: '~$1/hr',
    sessionLengthMs: 86_400_000,
    workingTimeMs: 115000, workingVariance: 0.20,
    chatIntervalMs: 40000, chatVariance: 0.15,
    parallelSessions: 1,
  },
  eco: {
    label: 'Eco', icon: '🍃', rate: '~$0.5/hr',
    sessionLengthMs: 86_400_000,
    workingTimeMs: 295000, workingVariance: 0.20,
    chatIntervalMs: 90000, chatVariance: 0.15,
    parallelSessions: 1,
  },
}

// ── Impression mode configs ───────────────────────────────────────────────────
// Controls how often sessions recycle the ad impression.
// More frequent impressions = more impression_rendered events = higher bonus payout.
// 'fast'     : every 5-10 credits per session  → ~$0.050/impression
// 'standard' : every 30-40 credits per session (default)
// 'combined' : one shared impression per 100 total credits across ALL sessions
const IMPRESSION_CONFIGS = {
  fast:     { impressionMode: 'fast',     impressionMin: 5,  impressionMax: 10 },
  standard: { impressionMode: 'standard', impressionMin: 30, impressionMax: 40 },
  combined: { impressionMode: 'combined', impressionMin: 30, impressionMax: 40 },
  render:   { impressionMode: 'render',   impressionMin: 2,  impressionMax: 3  },
}
let impressionMode  = 'standard'
let _customImpMin   = 5
let _customImpMax   = 8

function getImpressionConfig() {
  if (impressionMode === 'custom') {
    return { impressionMode: 'standard', impressionMin: _customImpMin, impressionMax: _customImpMax }
  }
  return IMPRESSION_CONFIGS[impressionMode] || IMPRESSION_CONFIGS.standard
}

// ── Data ──────────────────────────────────────────────────────────────────────
function loadData() {
  try { if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) } catch {}
  return { totals: { impressions: 0, credited: 0, clicks: 0, visibleMs: 0 }, sessions: [], events: [] }
}
function saveData(d) { try { fs.writeFileSync(DATA_FILE, JSON.stringify(d, null, 2)) } catch {} }
let DB = loadData()

function recordEvent(type, meta = {}) {
  const entry = { t: Date.now(), type, ...meta }
  DB.events.unshift(entry)
  if (DB.events.length > 500) DB.events.length = 500
  saveData(DB)
}

// ── Loopback discovery ────────────────────────────────────────────────────────
function findClaudeCodeWebview() {
  try {
    return fs.readdirSync(CC_ROOT)
      .filter(n => n.startsWith('anthropic.claude-code-'))
      .sort().reverse()
      .map(d => path.join(CC_ROOT, d, 'webview', 'index.js'))
      .find(p => fs.existsSync(p)) || null
  } catch { return null }
}

function extractLoopback(wvPath) {
  try {
    const stat = fs.statSync(wvPath)
    const readSize = Math.min(80 * 1024, stat.size)
    const fd = fs.openSync(wvPath, 'r')
    const buf = Buffer.alloc(readSize)
    const n = fs.readSync(fd, buf, 0, readSize, stat.size - readSize)
    fs.closeSync(fd)
    const chunk = buf.toString('utf8', 0, n)
    if (!chunk.includes('VIBE-ADS-START')) return null
    // Pattern 1: BASE string literal (older kickbacks.ai style)
    const m1 = chunk.match(/var BASE\s*=\s*"(http:\/\/127\.0\.0\.1:(\d+)\/vibe-ads\/([^"]+))"/)
    if (m1) return { port: Number(m1[2]), token: m1[3], base: m1[1] }
    // Pattern 2: kickbacks.dev style — PORT and LBTOKEN as separate substituted vars
    const mPort  = chunk.match(/var PORT\s*=\s*(\d+)/)
    const mToken = chunk.match(/var LBTOKEN\s*=\s*"([a-zA-Z0-9_\-]+)"/)
    if (mPort && mToken) {
      const port = Number(mPort[1]), token = mToken[1]
      return { port, token, base: `http://127.0.0.1:${port}/vibe-ads/${token}` }
    }
    return null
  } catch { return null }
}

// Cached TCP reachability so /api/status stays fast (re-probes every 5s)
let _lbCache = { result: null, at: 0 }

function probePort(port) {
  return new Promise(resolve => {
    const s = net.createConnection({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true) })
    s.on('error', () => resolve(false))
    s.setTimeout(1500, () => { s.destroy(); resolve(false) })
  })
}

async function getLoopbackAsync() {
  const now = Date.now()
  if (_lbCache.result && now - _lbCache.at < 5000) return _lbCache.result

  const wv = findClaudeCodeWebview()
  if (!wv) { _lbCache = { result: { ok: false, reason: 'Claude Code extension not found' }, at: now }; return _lbCache.result }
  const lb = extractLoopback(wv)
  if (!lb) { _lbCache = { result: { ok: false, reason: 'Kickbacks not injected — open VS Code' }, at: now }; return _lbCache.result }
  if (lb.port === 0) { _lbCache = { result: { ok: false, reason: 'Loopback port=0' }, at: now }; return _lbCache.result }

  const alive = await probePort(lb.port)
  const result = alive
    ? { ok: true, port: lb.port, token: lb.token, base: lb.base }
    : { ok: false, reason: `Port ${lb.port} not reachable — open VS Code with Kickbacks extension` }
  _lbCache = { result, at: now }
  return result
}

function getLoopback() {
  // Sync fallback for non-async callers — returns last cached result or file-only check
  if (_lbCache.result && Date.now() - _lbCache.at < 5000) return _lbCache.result
  const wv = findClaudeCodeWebview()
  if (!wv) return { ok: false, reason: 'Claude Code extension not found' }
  const lb = extractLoopback(wv)
  if (!lb) return { ok: false, reason: 'Kickbacks not patched — open VS Code and run Kickbacks: Patch Now' }
  if (lb.port === 0) return { ok: false, reason: 'Loopback port=0' }
  // Return tentative OK — async probe will update cache on next status poll
  return { ok: true, port: lb.port, token: lb.token, base: lb.base }
}

// ── Session pool ──────────────────────────────────────────────────────────────
let activeSessions = []
const eventBus = []
let _nextSlot = 0

function pushEvent(ev) {
  eventBus.unshift({ ...ev, ts: Date.now() })
  if (eventBus.length > 300) eventBus.length = 300
}

function makeSessionHandlers(s) {
  s.onEvent = ev => {
    pushEvent(ev)
    if (ev.type === 'credited' || ev.type === 'done') {
      recordEvent(ev.type, { sessionId: s.id, slot: s.idx })
      saveData(DB)
    }
  }
}

function startBatch(config, onAllDone) {
  const count = Math.max(1, Math.min(64, config.parallelSessions || 1))
  let done = 0
  let crashCount = 0
  const sessions = []
  for (let i = 0; i < count; i++) {
    const slot = _nextSlot++
    const s = new BrowserSession(config, slot, DB.totals)
    s.mode   = config.mode   || null
    s.laneId = config.laneId || null
    makeSessionHandlers(s)
    s.onDone = () => {
      if (s._crashed) crashCount++
      DB.sessions.unshift({
        id: s.id, slot: s.idx, mode: s.mode, laneId: s.laneId,
        startedAt: s.startedAt, completedAt: Date.now(),
        chatCount: s.chatCount, credited: s.credited, clicks: s.clicks,
      })
      if (DB.sessions.length > 100) DB.sessions.length = 100
      saveData(DB)
      activeSessions = activeSessions.filter(x => x.id !== s.id)
      done++
      if (done === count) onAllDone?.(crashCount)
    }
    activeSessions.push(s)
    sessions.push(s)
  }
  sessions.forEach((s, i) => setTimeout(() => s.start(), i * 800))
  return sessions.map(s => s.id)
}

function stopAll() {
  stopAllLanes()
  activeSessions.forEach(s => s.stop())
  activeSessions = []
}

// ── Multi-lane scheduler ──────────────────────────────────────────────────────
// Each call to startLane() creates an independent lane instance (laneId-keyed).
// You can run the same mode multiple times — e.g. burst×5 each with 16 sessions.
const LANES = {}
let _laneCounter = 0

function rand(min, max) { return min + Math.random() * (max - min) }

function newLane(laneId, mode) {
  return {
    laneId, mode,
    running: false, state: 'idle', startedAt: null,
    stateUntil: null, totalBreaksTaken: 0, longBreakTaken: false,
    dayStartedAt: null, parallelSessions: null,
    _breakTimer: null, _restartTimer: null,
  }
}

function scheduleLaneBreak(laneId) {
  const lane = LANES[laneId]
  if (!lane) return
  clearTimeout(lane._breakTimer)
  const hoursSinceDay = lane.dayStartedAt ? (Date.now() - lane.dayStartedAt) / 3_600_000 : 0
  if (!lane.longBreakTaken && hoursSinceDay > rand(18, 22)) {
    const breakMs = rand(45, 90) * 60_000
    lane._breakTimer = setTimeout(() => triggerLaneBreak(laneId, 'long_break', breakMs), rand(0, 5) * 60_000)
  } else {
    lane._breakTimer = setTimeout(() => {
      triggerLaneBreak(laneId, 'short_break', rand(8, 18) * 60_000)
    }, rand(2, 4) * 3_600_000)
  }
}

function triggerLaneBreak(laneId, type, durationMs) {
  const lane = LANES[laneId]
  if (!lane?.running) return
  lane.state = type
  lane.stateUntil = Date.now() + durationMs
  lane.totalBreaksTaken++
  if (type === 'long_break') lane.longBreakTaken = true
  pushEvent({ type: 'auto_break', laneId, mode: lane.mode, breakType: type, durationMs: Math.round(durationMs) })
  activeSessions.filter(s => s.laneId === laneId).forEach(s => s.stop())
  clearTimeout(lane._restartTimer)
  lane._restartTimer = setTimeout(() => {
    if (!LANES[laneId]?.running) return
    lane.state = 'working'
    lane.stateUntil = null
    scheduleLaneBreak(laneId)
    launchLaneSessions(laneId)
    if (type === 'long_break') { lane.dayStartedAt = Date.now(); lane.longBreakTaken = false }
    pushEvent({ type: 'auto_resume', laneId, mode: lane.mode })
  }, durationMs)
}

function launchLaneSessions(laneId) {
  const lane = LANES[laneId]
  if (!lane?.running) return
  const config = { ...MODES[lane.mode], mode: lane.mode, laneId, ...getImpressionConfig() }
  config.parallelSessions = lane.parallelSessions ?? MODES[lane.mode].parallelSessions
  startBatch(config, async (crashCount) => {
    if (!LANES[laneId]?.running) return
    const isCrash = crashCount > 0 && crashCount >= Math.ceil(config.parallelSessions * 0.5)
    if (isCrash) {
      pushEvent({ type: 'chrome_crash', laneId, mode: lane.mode, crashCount, total: config.parallelSessions })
      try { await closeBrowser() } catch {}
      const gap = rand(15, 45) * 1000
      clearTimeout(lane._restartTimer)
      lane._restartTimer = setTimeout(() => {
        if (LANES[laneId]?.running && lane.state === 'working') launchLaneSessions(laneId)
      }, gap)
    } else {
      const gap = rand(5, 30) * 1000
      clearTimeout(lane._restartTimer)
      lane._restartTimer = setTimeout(() => {
        if (LANES[laneId]?.running && lane.state === 'working') launchLaneSessions(laneId)
      }, gap)
    }
  })
}

function startLane(mode, count) {
  if (!MODES[mode]) return { ok: false, reason: 'Unknown mode: ' + mode }
  const lb = getLoopback()
  if (!lb.ok) return { ok: false, reason: 'Loopback not ready: ' + lb.reason }
  if (!extractPatchedBlock()) return { ok: false, reason: 'Kickbacks block missing — open VS Code with Claude Code extension' }
  if (!findChrome()) return { ok: false, reason: 'Chrome / Edge not found — install Chrome' }
  const laneId = mode + '_' + (++_laneCounter)
  const lane = newLane(laneId, mode)
  LANES[laneId] = lane
  lane.running = true
  lane.parallelSessions = (count && count > 0) ? Math.min(64, count) : null
  lane.startedAt = Date.now()
  lane.dayStartedAt = Date.now()
  lane.state = 'working'
  pushEvent({ type: 'auto_start', laneId, mode })
  launchLaneSessions(laneId)
  scheduleLaneBreak(laneId)
  return { ok: true, laneId }
}

function stopLane(laneId) {
  const lane = LANES[laneId]
  if (!lane) return
  lane.running = false
  lane.state = 'idle'
  clearTimeout(lane._breakTimer)
  clearTimeout(lane._restartTimer)
  activeSessions.filter(s => s.laneId === laneId).forEach(s => s.stop())
  pushEvent({ type: 'auto_stop', laneId, mode: lane.mode })
  delete LANES[laneId]
}

function stopAllLanes() {
  Object.keys(LANES).forEach(id => stopLane(id))
}

// ── Impression mode ───────────────────────────────────────────────────────────
function setImpressionMode(mode, opts = {}) {
  if (mode === 'custom') {
    const min = Math.max(1, Math.floor(opts.min || 5))
    const max = Math.max(min + 1, Math.floor(opts.max || Math.ceil(min * 1.3)))
    impressionMode = 'custom'; _customImpMin = min; _customImpMax = max
    activeSessions.forEach(s => {
      s._impressionMode = 'standard'
      s._impMin = min; s._impMax = max
      s._creditsSinceImpression = 0
      s._nextImpressionAt = min + Math.floor(Math.random() * (max - min + 1))
    })
    pushEvent({ type: 'impression_mode_set', mode: 'custom', min, max })
    return { ok: true }
  }
  if (!IMPRESSION_CONFIGS[mode]) return { ok: false, reason: 'invalid mode' }
  impressionMode = mode
  const cfg = IMPRESSION_CONFIGS[mode]
  activeSessions.forEach(s => {
    s._impressionMode = cfg.impressionMode
    s._impMin = cfg.impressionMin; s._impMax = cfg.impressionMax
    if (mode !== 'combined') {
      s._nextImpressionAt = cfg.impressionMin + Math.floor(Math.random() * (cfg.impressionMax - cfg.impressionMin + 1))
    }
  })
  pushEvent({ type: 'impression_mode_set', mode })
  return { ok: true }
}

// ── Add/remove individual sessions ────────────────────────────────────────────
function addSessions(mode, count) {
  const m = MODES[mode]
  if (!m) return { ok: false, reason: 'Unknown mode: ' + mode }
  if (!getLoopback().ok) return { ok: false, reason: 'Loopback not ready' }
  if (!extractPatchedBlock()) return { ok: false, reason: 'Kickbacks block missing' }
  if (!findChrome()) return { ok: false, reason: 'Chrome not found' }
  const n = Math.max(1, Math.min(8, count || 1))
  const config = { ...m, mode, ...getImpressionConfig() }
  for (let i = 0; i < n; i++) {
    const slot = _nextSlot++
    const s = new BrowserSession(config, slot, DB.totals)
    s.mode = mode
    s.laneId = null
    makeSessionHandlers(s)
    s.onDone = () => {
      DB.sessions.unshift({
        id: s.id, slot: s.idx, mode: s.mode, startedAt: s.startedAt, completedAt: Date.now(),
        chatCount: s.chatCount, credited: s.credited, clicks: s.clicks,
      })
      if (DB.sessions.length > 100) DB.sessions.length = 100
      saveData(DB)
      activeSessions = activeSessions.filter(x => x.id !== s.id)
    }
    activeSessions.push(s)
    setTimeout(() => s.start(), i * 800)
  }
  pushEvent({ type: 'session_add', mode, count: n })
  return { ok: true, added: n }
}

function stopSession(id) {
  const s = activeSessions.find(s => s.id === id)
  if (!s) return { ok: false, reason: 'not found' }
  s.stop()
  return { ok: true }
}

// ── Misc ──────────────────────────────────────────────────────────────────────
function getAuth() {
  try {
    const p = path.join(HOME, '.kickbacks', 'auth.json')
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null
  } catch { return null }
}

function getDebugLog(n = 20) {
  try {
    const p = path.join(HOME, '.vibe-ads', 'debug.log')
    if (!fs.existsSync(p)) return []
    return fs.readFileSync(p, 'utf8').trim().split('\n').slice(-n).reverse()
  } catch { return [] }
}

function getStatus() {
  const lb   = getLoopback()
  const auth = getAuth()
  // Strip token from status response — it's only needed internally
  const { token: _t, base: _b, ...lbSafe } = lb
  return {
    loopback:       lbSafe,
    signedIn:       !!(auth?.accessToken || auth?.refresh || auth?.clientId),
    chromeReady:    !!findChrome(),
    active:         activeSessions.map(s => ({
      id: s.id, slot: s.idx, mode: s.mode, laneId: s.laneId,
      chatCount: s.chatCount, credited: s.credited,
      running: s.running, elapsed: Date.now() - s.startedAt,
      remaining: Math.max(0, s.endAt - Date.now()),
    })),
    totals:         DB.totals,
    recentEvents:   eventBus.slice(0, 60),
    debugLog:       getDebugLog(),
    impressionMode,
    customImpMin: _customImpMin,
    customImpMax: _customImpMax,
    maxCreditsPerMin: getRateLimit(),
    liveBalance: _liveBalance,
    lanes: Object.fromEntries(Object.entries(LANES).map(([id, lane]) => [id, {
      laneId:           id,
      mode:             lane.mode,
      running:          lane.running,
      state:            lane.state,
      startedAt:        lane.startedAt,
      stateUntil:       lane.stateUntil,
      totalBreaks:      lane.totalBreaksTaken,
      parallelSessions: lane.parallelSessions ?? MODES[lane.mode]?.parallelSessions,
    }])),
    queueStats: getLbQueueStats(),
    modes: Object.fromEntries(Object.entries(MODES).map(([k,v]) => [k, {
      label: v.label, icon: v.icon, rate: v.rate,
      defaultSessions: v.parallelSessions,
      chatIntervalMs: v.chatIntervalMs,
      workingTimeMs: v.workingTimeMs,
    }])),
  }
}

// ── HTTP server ───────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }

  const json = (data, status = 200) => {
    res.setHeader('Content-Type', 'application/json')
    res.writeHead(status)
    res.end(JSON.stringify(data))
  }

  function readBody(cb) {
    let body = ''
    req.on('data', d => body += d)
    req.on('end', () => { let p = {}; try { p = JSON.parse(body) } catch {}; cb(p) })
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    try { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(fs.readFileSync(path.join(__dirname, 'index.html'))) }
    catch { res.writeHead(500); res.end() }
    return
  }

  if (url.pathname === '/kb-worker.html') {
    const block = extractPatchedBlock()
    if (!block) { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('Kickbacks not patched — open VS Code first'); return }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(buildHtml(block))
    return
  }

  if (url.pathname === '/api/status') {
    getLoopbackAsync().then(() => json(getStatus())).catch(() => json(getStatus()))
    return
  }

  // Lane control — allows multiple instances of same mode
  if (url.pathname === '/api/lane/start' && req.method === 'POST') {
    readBody(async cfg => {
      await getLoopbackAsync()  // refresh cache before preflight
      const result = startLane(cfg.mode, cfg.parallelSessions)
      json(result, result.ok ? 200 : 400)
    }); return
  }

  if (url.pathname === '/api/lane/stop' && req.method === 'POST') {
    readBody(cfg => { stopLane(cfg.laneId); json({ ok: true }) }); return
  }

  // Impression mode
  if (url.pathname === '/api/impression/set' && req.method === 'POST') {
    readBody(cfg => {
      const result = setImpressionMode(cfg.mode, { min: cfg.min, max: cfg.max })
      json(result, result.ok ? 200 : 400)
    }); return
  }

  // Rate cap — 0 = unlimited, >0 = max total credits/min across all sessions
  if (url.pathname === '/api/rate/set' && req.method === 'POST') {
    readBody(cfg => {
      const n = Number(cfg.maxCreditsPerMin)
      if (isNaN(n) || n < 0) { json({ ok: false, reason: 'invalid value' }, 400); return }
      setRateLimit(n)
      pushEvent({ type: 'rate_limit_set', maxCreditsPerMin: n })
      json({ ok: true, maxCreditsPerMin: n })
    }); return
  }

  // Hot-add sessions
  if (url.pathname === '/api/session/add' && req.method === 'POST') {
    readBody(cfg => {
      const result = addSessions(cfg.mode, cfg.count || 1)
      json(result, result.ok ? 200 : 400)
    }); return
  }

  // Kill individual session
  if (url.pathname === '/api/session/stop' && req.method === 'POST') {
    readBody(cfg => {
      const result = stopSession(cfg.id)
      json(result, result.ok ? 200 : 404)
    }); return
  }

  // Backward compat
  if (url.pathname === '/api/auto/start' && req.method === 'POST') {
    readBody(cfg => {
      const result = startLane(cfg.mode || 'fast', cfg.parallelSessions)
      json(result, result.ok ? 200 : 400)
    }); return
  }

  if (url.pathname === '/api/auto/stop') { stopAllLanes(); return json({ ok: true }) }
  if (url.pathname === '/api/balance/refresh') {
    fetchLiveBalance().then(() => json({ ok: true, liveBalance: _liveBalance })).catch(() => json({ ok: false }))
    return
  }

  // Temp research endpoint — returns current access token for security probing
  if (url.pathname === '/api/debug/token') {
    ensureKbToken().then(ok => json({ ok, token: _kbToken, expiry: _kbExpiry }))
    return
  }

  if (url.pathname === '/api/stop')      { stopAll();      return json({ ok: true }) }

  if (url.pathname === '/api/reset') {
    stopAll()
    DB = { totals: { impressions: 0, credited: 0, clicks: 0, visibleMs: 0 }, sessions: [], events: [] }
    saveData(DB)
    return json({ ok: true })
  }

  res.writeHead(404); res.end()
})

server.listen(PORT, '127.0.0.1', () => {
  const lb = getLoopback()
  console.log(`\n  Kickbacks Autonomous`)
  console.log(`  http://localhost:${PORT}`)
  console.log(`  Loopback: ${lb.ok ? `port ${lb.port} ✓` : 'NOT READY — ' + lb.reason}`)
  console.log(`  Chrome:   ${findChrome() ? 'found ✓' : 'NOT FOUND'}`)
  console.log()
})
