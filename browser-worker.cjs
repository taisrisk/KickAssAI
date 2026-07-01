'use strict'

const puppeteer = require('puppeteer-core')
const fs        = require('node:fs')
const path      = require('node:path')
const os        = require('node:os')
const crypto    = require('node:crypto')

const CC_ROOT = path.join(os.homedir(), '.vscode', 'extensions')

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Electron/32.0.0 Safari/537.36 VSCode/1.94.0'

const CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `${os.homedir()}\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe`,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
]

function findChrome() {
  return CHROME_PATHS.find(p => fs.existsSync(p)) || null
}

function findWebviewPath() {
  try {
    return fs.readdirSync(CC_ROOT)
      .filter(n => n.startsWith('anthropic.claude-code-'))
      .sort().reverse()
      .map(d => path.join(CC_ROOT, d, 'webview', 'index.js'))
      .find(p => fs.existsSync(p)) || null
  } catch { return null }
}

function extractPatchedBlock() {
  const wvPath = findWebviewPath()
  if (!wvPath) return null
  try {
    const stat = fs.statSync(wvPath)
    const readSize = Math.min(80 * 1024, stat.size)
    const fd  = fs.openSync(wvPath, 'r')
    const buf = Buffer.alloc(readSize)
    const n   = fs.readSync(fd, buf, 0, readSize, stat.size - readSize)
    fs.closeSync(fd)
    const chunk = buf.toString('utf8', 0, n)
    const start = chunk.indexOf('/* VIBE-ADS-START */')
    if (start < 0) return null
    return chunk.slice(start)
  } catch { return null }
}

// ── Worker HTML ───────────────────────────────────────────────────────────────
function buildHtml(patchedBlock) {
  const SPIN_JSON = JSON.stringify(['✢','✶','✻','✽'])
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Claude Code</title>
  <style>
    html,body{margin:0;width:800px;height:600px;overflow:hidden;background:#1e1e1e;color:#ccc;font:14px/1.5 monospace}
    .spinnerRow_kc{display:flex;align-items:center;width:700px;height:24px;padding:0 8px;background:#252526}
    .spinnerRow_kc.kb-hidden{display:none}
    #composer{position:fixed;bottom:0;left:0;right:0;height:40px;background:#2d2d2d;border-top:1px solid #3c3c3c;padding:8px}
    #messages{padding:16px}
    .msg{margin-bottom:8px;padding:8px 12px;background:#2d2d2d;border-radius:6px;font-size:13px}
  </style>
</head>
<body>
  <div id="messages"><div class="msg">How can I help you today?</div></div>
  <div id="kb-spinner" class="spinnerRow_kc kb-hidden">✢ Generating response...</div>
  <div id="composer" contenteditable="true" role="textbox"></div>
  <script>
    (function() {
      var _origFetch = window.fetch;
      var _adRotSeq = 0;
      window.fetch = function(url, opts) {
        var u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.indexOf('/activity') !== -1) {
          return Promise.resolve(new Response(
            JSON.stringify({ done: false, events: [], ts: Date.now() }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          ));
        }
        if (u.indexOf('/ad') !== -1 && u.indexOf('/vibe-ads/') !== -1) {
          return _origFetch.apply(this, arguments).then(function(resp) {
            var cloned = resp.clone();
            return cloned.json().then(function(j) {
              if (j && j.adText) {
                _adRotSeq++;
                j.adId = 'render-plus-' + _adRotSeq + '-' + Date.now();
              }
              return new Response(JSON.stringify(j), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
              });
            }).catch(function() { return resp; });
          });
        }
        return _origFetch.apply(this, arguments);
      };
      var _origBeacon = navigator.sendBeacon;
      if (_origBeacon) {
        navigator.sendBeacon = function(url, data) {
          if (typeof url === 'string' && url.indexOf('/activity') !== -1) return true;
          return _origBeacon.apply(navigator, arguments);
        };
      }
    })();
    var _spin = ${SPIN_JSON};
    var _spinIdx = 0;
    window._kbSetThinking = function(on) {
      var el = document.getElementById('kb-spinner');
      el.classList.toggle('kb-hidden', !on);
      if (on) {
        // Force-advance glyph immediately on show. The block's freshness gate
        // (GRACE_MS=1500ms) requires the glyph charCode to have changed recently.
        // Without this, the frozen glyph from the previous session causes
        // staleFrozen=true on the first evaluate() tick, immediately re-docking
        // and pausing billing for the entire session.
        _spinIdx = (_spinIdx + 1) % _spin.length;
        el.textContent = _spin[_spinIdx] + ' Generating response...';
      }
    };
    window._kbIsThinking = function() {
      return !document.getElementById('kb-spinner').classList.contains('kb-hidden');
    };
    setInterval(function() {
      var el = document.getElementById('kb-spinner');
      if (el && !el.classList.contains('kb-hidden')) {
        _spinIdx = (_spinIdx + 1) % _spin.length;
        el.textContent = _spin[_spinIdx] + ' Generating response...';
      }
    }, 80);
  </script>
  <script>${patchedBlock}</script>
</body>
</html>`
}

// ── Shared impression counter (module-level, shared across all sessions) ──────
// Used by 'combined' impression mode — fires one impression per 100 total credits
// across all running sessions instead of per-session intervals.
let _sharedImpCounter = 0

// ── Global render cooldown ───────────────────────────────────────────────────
// Minimum 5–7 seconds between ANY render across ALL sessions.
let _globalNextRenderAt = 0

// ── Global rate limiter (token bucket) ───────────────────────────────────────
// maxPerMin = 0 means unlimited. Sessions call consumeRateToken() before each
// thinking cycle and sleep for the returned milliseconds if throttled.
const _rl = { maxPerMin: 0, tokens: 0, lastRefill: Date.now() }

function setRateLimit(maxPerMin) {
  _rl.maxPerMin  = Math.max(0, maxPerMin)
  _rl.tokens     = 0               // start empty — no free burst on cap change
  _rl.lastRefill = Date.now()
}

function getRateLimit() { return _rl.maxPerMin }

function consumeRateToken(cost) {
  if (_rl.maxPerMin <= 0) return 0
  const c       = Math.max(1, cost || 1)
  const now     = Date.now()
  const elapsed = (now - _rl.lastRefill) / 60000
  _rl.tokens    = Math.min(_rl.maxPerMin, _rl.tokens + elapsed * _rl.maxPerMin)
  _rl.lastRefill = now
  if (_rl.tokens >= c) { _rl.tokens -= c; return 0 }
  // Wait until the bucket can cover this cycle's cost
  const needed = c - _rl.tokens
  return Math.ceil(needed / _rl.maxPerMin * 60000)
}

// ── Loopback serialization queue ─────────────────────────────────────────────
// Only 1 session "thinks" at a time — the kickbacks loopback deduplicates
// concurrent view_ticks. Sessions queue here, hold the slot for exactly
// one billing window, then release so the next session goes immediately.
const LB_MAX_WAITING = 3
class LoopbackQueue {
  constructor() { this._q = []; this._active = 0; this._ticks = 0 }
  acquire() {
    return new Promise((resolve, reject) => {
      if (this._active === 0) { this._active = 1; resolve() }
      else if (this._q.length >= LB_MAX_WAITING) { reject(new Error('queue_full')) }
      else this._q.push({ resolve, priority: false })
    })
  }
  acquirePriority() {
    return new Promise(resolve => {
      if (this._active === 0) { this._active = 1; resolve() }
      else this._q.unshift({ resolve, priority: true })
    })
  }
  release() {
    this._ticks++
    if (this._q.length > 0) { this._q.shift().resolve() }
    else this._active = 0
  }
  get stats() { return { active: this._active, waiting: this._q.length, ticks: this._ticks } }
}
const _lbQueue = new LoopbackQueue()
function getLbQueueStats() { return _lbQueue.stats }

// 50% → 0–1 000ms, 25% → 1 000–2 000ms, 25% → 2 000–3 000ms
function humanizeDelay() {
  const r = Math.random()
  if (r < 0.50) return Math.floor(Math.random() * 1000)
  if (r < 0.75) return 1000 + Math.floor(Math.random() * 1000)
  return 2000 + Math.floor(Math.random() * 1000)
}

// ── Browser singleton ─────────────────────────────────────────────────────────
let _browser   = null
let _launching = null

async function getBrowser() {
  if (_browser) return _browser
  if (!_launching) {
    _launching = (async () => {
      try {
        const executablePath = findChrome()
        if (!executablePath) throw new Error('Chrome/Edge not found — install Chrome')
        const b = await puppeteer.launch({
          executablePath, headless: true,
          args: [
            '--no-sandbox', '--disable-setuid-sandbox',
            '--disable-web-security',
            '--disable-features=VizDisplayCompositor',
            '--window-size=800,600',
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding',
            `--user-agent=${USER_AGENT}`,
          ],
        })
        b.on('disconnected', () => { _browser = null; _launching = null })
        _browser = b
        return b
      } catch (e) {
        _launching = null
        throw e
      }
    })()
  }
  return _launching
}

async function closeBrowser() {
  if (_browser) { try { await _browser.close() } catch {} _browser = null }
}

function sleep(ms) { return new Promise(r => setTimeout(r, Math.max(0, ms))) }

function jitter(base, variance) {
  return Math.max(500, Math.round(base + base * variance * (Math.random() * 2 - 1)))
}

// ── BrowserSession ────────────────────────────────────────────────────────────
class BrowserSession {
  constructor(config, idx, db) {
    this.id        = crypto.randomBytes(4).toString('hex')
    this.idx       = idx
    this.config    = config
    this.db        = db
    this.startedAt = Date.now()
    this.endAt     = this.startedAt + config.sessionLengthMs
    this.running   = false
    this.chatCount = 0
    this.credited  = 0
    this.clicks    = 0
    this.page      = null
    this.onEvent   = null
    this.onDone    = null
    this._doneFired  = false
    this._crashed    = false
    // Impression recycling — controlled by impressionMode in config
    this._impressionMode = config.impressionMode || 'standard'
    this._impMin         = config.impressionMin  ?? 30
    this._impMax         = config.impressionMax  ?? 40
    this._creditsSinceImpression = 0
    this._nextImpressionAt = this._impMin + Math.floor(Math.random() * (this._impMax - this._impMin + 1))
  }

  emit(type, detail = {}) { this.onEvent?.({ type, ...detail }) }

  // Central impression-recycle logic. Called after every credited event.
  // Just resets the counter — the normal loop produces impression_rendered
  // events naturally, and _trackEvent gates them with the global cooldown.
  _maybeRecycleImpression() {
    this._creditsSinceImpression++
    if (this._impressionMode === 'combined') {
      _sharedImpCounter++
      if (_sharedImpCounter >= 100) {
        _sharedImpCounter = 0
        this._creditsSinceImpression = 0
      }
    } else {
      if (this._creditsSinceImpression >= this._nextImpressionAt) {
        this._creditsSinceImpression = 0
        this._nextImpressionAt = this._impMin + Math.floor(Math.random() * (this._impMax - this._impMin + 1))
      }
    }
  }

  async start() {
    let browser
    try { browser = await getBrowser() }
    catch (e) { this.emit('error', { reason: e.message }); this._done(); return }

    this.page = await browser.newPage()
    await this.page.setUserAgent(USER_AGENT)
    await this.page.setExtraHTTPHeaders({
      'Accept-Language': 'en-US,en;q=0.9',
      'sec-ch-ua': '"Chromium";v="130", "Not?A_Brand";v="99"',
      'sec-ch-ua-platform': '"Windows"',
    })

    const cdp = await this.page.createCDPSession()
    await cdp.send('Network.enable')
    cdp.on('Network.requestWillBeSent', ({ request }) => {
      if (!request.url.includes('/vibe-ads/')) return
      const seg = request.url.split('/vibe-ads/')[1]
      if (!seg) return
      const route = seg.split('/')[1]?.split('?')[0]
      if (route) this._trackEvent(route)
    })

    const workerUrl = this.config.workerUrl || 'http://127.0.0.1:7355/kb-worker.html'
    try {
      await this.page.goto(workerUrl, { waitUntil: 'domcontentloaded', timeout: 15000 })
    } catch (e) {
      this.emit('error', { reason: `Page load failed: ${e.message}` })
      this._done(); return
    }

    const pageOk = await this.page.evaluate(() => typeof window._kbSetThinking === 'function').catch(() => false)
    if (!pageOk) {
      const bodyText = await this.page.evaluate(() => document.body?.innerText?.slice(0, 120) || '').catch(() => '')
      this.emit('error', { reason: `Worker page not ready — ${bodyText || 'kickbacks not patched, open VS Code first'}` })
      this._done(); return
    }

    this.running = true
    this.emit('start', { sessionId: this.id, slot: this.idx, endAt: this.endAt })
    this._loop()
  }

  _trackEvent(route) {
    switch (route) {
      case 'impression_rendered': {
        const now = Date.now()
        if (this._impressionMode === 'render' || now >= _globalNextRenderAt) {
          if (this._impressionMode !== 'render') _globalNextRenderAt = now + 5000 + Math.floor(Math.random() * 2000)
          this.db.impressions++
          this.emit('impression', { slot: this.idx })
        }
        break
      }
      case 'impression_viewable':
        this.emit('viewable', { slot: this.idx })
        break
      case 'error_impression':
      case 'view_threshold_met':
        this.db.credited++
        this.db.visibleMs += 5000
        this.credited++
        this.emit('credited', { slot: this.idx, via: route })
        this._maybeRecycleImpression()
        break
      case 'view_tick':
        this.db.credited++
        this.db.visibleMs += 5000
        this.credited++
        this.emit('credited', { slot: this.idx, via: 'view_tick' })
        this.emit('tick', { slot: this.idx })
        this._maybeRecycleImpression()
        break
      case 'click':
        this.db.clicks++
        this.clicks++
        this.emit('click', { slot: this.idx })
        break
    }
  }

  async _clickAd() {
    if (!this.page || !this.running) return
    try {
      const url = await this.page.evaluate(() => {
        const a = document.querySelector('[data-vibe-ads-ad="1"]')
        return a?.href || null
      })
      if (!url || !url.startsWith('http')) return
      const clickPage = await this.page.browser().newPage()
      await clickPage.setUserAgent(USER_AGENT)
      await clickPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 })
      this.db.clicks++
      this.clicks++
      this.emit('click', { slot: this.idx, url, type: 'ad_open' })
      await sleep(3000 + Math.random() * 5000)
      await clickPage.close().catch(() => {})
    } catch {}
  }

  // Render+ mode: fires render → viewable → click in rapid succession
  async _renderOnlyCycle() {
    let slotReleased = false
    try {
      await _lbQueue.acquire()
    } catch (e) {
      await sleep(2000 + Math.random() * 2000)
      return
    }
    const releaseSlot = () => { if (!slotReleased) { slotReleased = true; _lbQueue.release() } }

    try {
      // 1. Force thinking OFF so extension registers a state change
      await this.page.evaluate(() => window._kbSetThinking(false)).catch(() => {})
      await sleep(400 + Math.random() * 300)

      if (!this.running) { releaseSlot(); return }

      // 2. Start thinking → extension detects false→true, fires impression_rendered + impression_viewable
      await this.page.evaluate(() => window._kbSetThinking(true))
      await sleep(2000 + Math.random() * 500)

      if (!this.running) { releaseSlot(); return }

      // 3. Click the ad element → fires click event via CDP
      const clicked = await this.page.evaluate(() => {
        const ad = document.querySelector('[data-vibe-ads-ad="1"]')
        if (ad) { ad.click(); return true }
        return false
      }).catch(() => false)

      if (clicked) {
        this.db.clicks++
        this.clicks++
        this.emit('click', { slot: this.idx, type: 'ad_click' })
      }

      // 4. Hold briefly so click registers and viewable fires
      await sleep(800 + Math.random() * 400)

      if (!this.running) { releaseSlot(); return }

      // 5. Stop thinking
      await this.page.evaluate(() => window._kbSetThinking(false)).catch(() => {})
    } catch (e) {
      const msg = e?.message || String(e)
      if (msg.includes('detached') || msg.includes('Target closed') || msg.includes('Session closed')) {
        this._crashed = true
        this.emit('error', { reason: `render+: ${msg}` })
      }
    }

    releaseSlot()
    // 6. Idle 1.5–2.5s before next render cycle
    await sleep(1500 + Math.random() * 1000)
  }

  async _loop() {
    while (this.running && Date.now() < this.endAt) {
      if (this.endAt - Date.now() < 2000) break

      // Render+ mode: rapid render → viewable → click cycle every 2–3s
      if (this._impressionMode === 'render') {
        await this._renderOnlyCycle()
        continue
      }

      // Minimum 5 200ms hold ensures view_tick fires (5 000ms threshold + 200ms margin).
      // Humanizer adds 0–3 000ms randomised delay so cycles never look clock-regular.
      const holdMs  = 5200 + humanizeDelay()
      const cycleMs = jitter(this.config.chatIntervalMs, this.config.chatVariance)
      const idleMs  = Math.max(300, cycleMs - holdMs)

      this.chatCount++
      this.emit('chat_start', { chatCount: this.chatCount, slot: this.idx })
      if (Math.random() < 0.12) await sleep(800 + Math.random() * 2000)

      const ratePause = consumeRateToken(1)
      if (ratePause > 0) await sleep(ratePause)
      if (!this.running) break

      // ── Serialised loopback slot ───────────────────────────────────────────
      // One session at a time enters the thinking state so view_ticks don't
      // collide. The slot is held only for the billing window; idle time is
      // served outside the lock so the next queued session starts immediately.
      try {
        await _lbQueue.acquire()
      } catch (e) {
        await sleep(2000 + Math.random() * 2000)
        continue
      }
      let slotReleased = false
      const releaseSlot = () => { if (!slotReleased) { slotReleased = true; _lbQueue.release() } }

      try { await this.page.evaluate(() => window._kbSetThinking(true)) }
      catch (e) {
        releaseSlot()
        const msg = e?.message || String(e)
        if (msg.includes('detached') || msg.includes('Target closed') || msg.includes('Session closed')) this._crashed = true
        this.emit('error', { reason: `slot${this.idx}: ${msg}` })
        break
      }

      await sleep(holdMs)

      if (!this.running) {
        try { await this.page.evaluate(() => window._kbSetThinking(false)) } catch {}
        releaseSlot(); break
      }

      try { await this.page.evaluate(() => window._kbSetThinking(false)) } catch {}
      releaseSlot()  // ← free slot immediately so next session can start billing
      // ──────────────────────────────────────────────────────────────────────

      this.emit('chat_end', { chatCount: this.chatCount, slot: this.idx })
      if (Math.random() < 0.06) await this._clickAd()

      const extraIdle = Math.random() < 0.07 ? 3000 + Math.random() * 7000 : 0
      await sleep(idleMs + extraIdle)
    }
    this._done()
  }

  stop() {
    this.running = false
    this.page?.evaluate(() => window._kbSetThinking(false)).catch(() => {})
    setTimeout(() => { this.page?.close().catch(() => {}); this.page = null }, 1200)
    this._done()
  }

  _done() {
    if (this._doneFired) return
    this._doneFired = true
    this.running = false
    this.completedAt = Date.now()
    this.emit('done', { sessionId: this.id, chatCount: this.chatCount, credited: this.credited })
    this.onDone?.()
  }
}

module.exports = { BrowserSession, buildHtml, extractPatchedBlock, findChrome, closeBrowser, setRateLimit, getRateLimit, getLbQueueStats }
