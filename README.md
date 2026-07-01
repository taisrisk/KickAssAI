# KickAssAI

> built this because i was tired of watching my kickbacks.ai balance sit at zero while my VS Code was open 24/7 anyway. if the extension's gonna be running, it might as well be making money. so yeah — autonomous ad impression engine. runs headless chrome sessions that bill against your kickbacks.ai account on a serialized loopback queue with humanized timing so it doesn't look like a damn robot. which it is. but a polite one.

---

## what it does

- **serialized loopback queue** — one session holds the billing slot at a time, no wasted concurrent collisions that kickbacks deduplicates anyway
- **humanizer** — 50% chance 0–1s delay, 25% 1–2s, 25% 2–3s on top of the 5.2s billing window so cycle timing never looks machine-regular
- **hyper / turbo / burst / fast / standard / low / eco modes** — pick your risk tolerance
- **multi-lane** — run multiple independent mode instances simultaneously, each with their own session pool
- **custom impression rate slider** — drag from 1 to 60 credits between impressions, system auto-applies ±18–40% randomness on top based on where you set it
- **live billing feed** — see every `view_tick`, `impression_rendered`, and click as it fires, timestamped
- **live balance** — polls kickbacks.ai API every 5s, snaps to real value instantly on load, no animate-from-zero nonsense
- **rate projection** — calculated from actual observed balance change, not estimates
- **queue strip** — shows active/waiting sessions and live ticks/min
- **rate cap** — global credits/min ceiling with token bucket
- **DPAPI token refresh** — reads your VS Code extension's auth, refreshes the JWT, re-encrypts the new refresh token back to disk

---

## requirements

- **Node.js** 18+
- **Google Chrome** or Microsoft Edge installed
- **kickbacks.ai VS Code extension** installed and signed in
- Windows (DPAPI token decryption is Windows-only)

---

## setup

```bash
cd kickbacks-demo
npm install
node server.cjs
```

open `http://localhost:7355`

make sure VS Code is open with the kickbacks.ai extension active — the loopback port needs to be live before launching sessions.

---

## usage

1. open the dashboard at `http://localhost:7355`
2. confirm the green **LIVE** badge and loopback port in the connection bar
3. pick a mode (Hyper = tightest cycle, Eco = lowest footprint)
4. adjust session count and impression rate slider
5. hit **Launch**
6. watch the live billing feed

---

## how the billing works

the kickbacks.ai extension injects a loopback HTTP server into VS Code's webview. when the spinner (`_kbSetThinking`) is visible for 5000ms+, the extension fires a `view_tick` to that loopback, which gets credited to your account. each session holds the loopback slot for exactly one billing window (5200ms + humanized jitter), then releases it so the next queued session picks up immediately.

running 32 sessions simultaneously does nothing useful — the loopback deduplicates concurrent ticks. 3 sessions in a queue is the sweet spot.

---

## impression recycling

each new `impression_rendered` event starts a fresh ad impression cycle. recycling more frequently = more impression bonus payouts. the slider controls the base interval (in credits earned) between recycles, with automatic randomness on top.

- **1 cr** — recycles almost every tick, max impression events
- **35 cr** — default balanced behavior  
- **combined** — one shared impression per 100 credits across all sessions

---

## project structure

```
kickbacks-demo/
├── server.cjs          # HTTP server, lane manager, balance fetcher, loopback discovery
├── browser-worker.cjs  # puppeteer sessions, loopback queue, humanizer
├── index.html          # dashboard UI
└── data.json           # local session/event log (auto-generated)
```

---

## license

MIT — do whatever, i'm not your dad.
