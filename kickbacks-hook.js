/**
 * kickbacks-hook.js
 * Drop-in Kickbacks.ai integration for Mimo Desktop / OpenCode.
 *
 * Hook points:
 *   - Browser demo: call hook.triggerThinking() / hook.triggerIdle() manually
 *   - Mimo Desktop (renderer): call hook.attachToMimoBus(window.__mimoBus)
 *   - OpenCode bus (main process): call hook.attachToBus(Bus)
 *
 * The real kickbacks.ai API endpoints are stubbed with MOCK_MODE = true.
 * Flip to false and supply your API key to go live.
 */

const MOCK_MODE = true
const KICKBACKS_API = "https://api.kickbacks.ai/v1"
const CPM_RATE = 0.50        // $0.50 per 1000 impressions (50% rev share)
const CLICK_VALUE = 0.025    // $0.025 per click

const MOCK_ADS = [
  { id: "ad_001", sponsor: "Vercel",   text: "Ship faster with Vercel — zero config deploys",  cta: "Try free →", color: "#000000" },
  { id: "ad_002", sponsor: "Supabase", text: "Supabase — Build in a weekend, scale to millions", cta: "Start building →", color: "#1c1c1c" },
  { id: "ad_003", sponsor: "Linear",   text: "Linear — The issue tracker that doesn't get in the way", cta: "Get Linear →", color: "#5e6ad2" },
  { id: "ad_004", sponsor: "Resend",   text: "Resend — Email for developers",                  cta: "Send your first →", color: "#000000" },
  { id: "ad_005", sponsor: "Planetscale", text: "PlanetScale — The MySQL-compatible serverless DB", cta: "Explore →", color: "#171717" },
]

class KickbacksHook extends EventTarget {
  constructor() {
    super()
    this.enabled = false
    this.currentAd = null
    this.isThinking = false
    this.apiKey = null

    this._stats = this._loadStats()
    this._log = []
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  enable(apiKey) {
    this.enabled = true
    this.apiKey = apiKey ?? null
    this._emit("toggle", { enabled: true })
    this._addLog("Kickbacks enabled")
  }

  disable() {
    this.enabled = false
    this.currentAd = null
    this.isThinking = false
    this._emit("toggle", { enabled: false })
    this._emit("ad:clear")
    this._addLog("Kickbacks disabled")
  }

  toggle(apiKey) {
    this.enabled ? this.disable() : this.enable(apiKey)
    return this.enabled
  }

  /** Call when Mimo starts generating (actor.status → "running") */
  async triggerThinking(sessionId) {
    if (!this.enabled || this.isThinking) return
    this.isThinking = true

    const ad = await this._fetchAd()
    if (!ad) return

    this.currentAd = ad
    this._stats.impressions++
    this._stats.balance += CPM_RATE / 1000
    this._saveStats()

    this._addLog(`Impression — ${ad.sponsor}`)
    this._emit("ad:show", { ad, stats: this._stats })
    this._reportImpression(ad.id, sessionId)
  }

  /** Call when Mimo finishes generating (actor.status → "idle") */
  triggerIdle() {
    if (!this.isThinking) return
    this.isThinking = false
    this.currentAd = null
    this._emit("ad:clear")
  }

  /** Call when user clicks the ad */
  async recordClick(adId) {
    this._stats.clicks++
    this._stats.balance += CLICK_VALUE
    this._saveStats()
    this._addLog(`Click — ${this.currentAd?.sponsor ?? adId} (+$${CLICK_VALUE.toFixed(3)})`)
    this._emit("stats:update", { stats: this._stats })
    await this._reportClick(adId)
  }

  getStats() {
    return { ...this._stats }
  }

  getLog() {
    return [...this._log]
  }

  resetStats() {
    this._stats = { impressions: 0, clicks: 0, balance: 0 }
    this._saveStats()
    this._emit("stats:update", { stats: this._stats })
  }

  // ─── Mimo Bus Attachment ──────────────────────────────────────────────────

  /**
   * Attach to the Mimo/OpenCode bus in the renderer process.
   * The bus emits SSE events forwarded from the backend via GlobalBus.
   *
   * @param {EventSource | BroadcastChannel | EventEmitter} mimoBus
   */
  attachToMimoBus(mimoBus) {
    if (!mimoBus) return
    mimoBus.addEventListener("event", (e) => {
      const payload = typeof e.data === "string" ? JSON.parse(e.data) : e.data
      this._handleBusEvent(payload)
    })
    this._addLog("Attached to Mimo bus")
  }

  /**
   * Attach to the OpenCode Bus service directly (main process / plugin).
   * @param {import('../packages/opencode/src/bus')} Bus
   */
  attachToBus(Bus) {
    Bus.subscribeAll((event) => this._handleBusEvent(event))
    this._addLog("Attached to OpenCode Bus")
  }

  _handleBusEvent(event) {
    const { type, properties } = event?.payload ?? event ?? {}
    if (type === "actor.status") {
      if (properties?.status === "running") {
        this.triggerThinking(properties.sessionID)
      } else if (properties?.status === "idle") {
        this.triggerIdle()
      }
    }
  }

  // ─── Internal ─────────────────────────────────────────────────────────────

  async _fetchAd() {
    if (MOCK_MODE) {
      await _sleep(120)
      return MOCK_ADS[Math.floor(Math.random() * MOCK_ADS.length)]
    }
    try {
      const res = await fetch(`${KICKBACKS_API}/ads/next`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      })
      return res.ok ? await res.json() : null
    } catch {
      return null
    }
  }

  async _reportImpression(adId, sessionId) {
    if (MOCK_MODE) return
    fetch(`${KICKBACKS_API}/impression`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ adId, sessionId, platform: "mimo-desktop", ts: Date.now() }),
    }).catch(() => {})
  }

  async _reportClick(adId) {
    if (MOCK_MODE) return
    fetch(`${KICKBACKS_API}/click`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ adId, platform: "mimo-desktop", ts: Date.now() }),
    }).catch(() => {})
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(Object.assign(new Event(name), { detail }))
  }

  _addLog(msg) {
    const entry = { time: new Date().toLocaleTimeString(), msg }
    this._log.unshift(entry)
    if (this._log.length > 50) this._log.pop()
    this._emit("log", { entry })
  }

  _loadStats() {
    try {
      const raw = (typeof localStorage !== "undefined" && localStorage.getItem("kickbacks_stats"))
      return raw ? JSON.parse(raw) : { impressions: 0, clicks: 0, balance: 0 }
    } catch {
      return { impressions: 0, clicks: 0, balance: 0 }
    }
  }

  _saveStats() {
    try {
      typeof localStorage !== "undefined" && localStorage.setItem("kickbacks_stats", JSON.stringify(this._stats))
    } catch {}
  }
}

function _sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

// Export for both ESM and browser global
if (typeof module !== "undefined") module.exports = { KickbacksHook }
if (typeof window !== "undefined") window.KickbacksHook = KickbacksHook
