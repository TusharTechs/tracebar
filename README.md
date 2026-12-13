<p align="center">
  <img src="docs/assets/logo.svg" alt="Tracebar: evidence-aware candlestick charts" width="720">
</p>

<p align="center">
  A candlestick charting library written from scratch in <b>strict TypeScript + Canvas 2D</b>. No chart libraries, no framework.<br>
  It answers a question ordinary charts can't: <b>what actually happened inside this candle, and how sure can we be?</b>
</p>

<p align="center">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178c6">
  <img alt="Tests" src="https://img.shields.io/badge/tests-32%20passing-2ea043">
  <img alt="Lifecycle test" src="https://img.shields.io/badge/lifecycle-12%2F12-2ea043">
  <img alt="Runtime dependencies (browser)" src="https://img.shields.io/badge/browser%20deps-0-8b949e">
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-8b949e">
</p>

<p align="center">
  <a href="https://github.com/TusharTechs/tracebar/releases/download/v1.0.0/tracebar-demo.mp4"><img src="docs/assets/video-thumb.png" alt="Watch the 2-minute narrated demo" width="720"></a>
</p>

## Links

| What | Link |
|---|---|
| 🌐 **Live app** (real Twelve Data feed) | **https://d361wosi1w89vj.cloudfront.net** |
| 🎬 **Demo video** (2 min, narrated) | [tracebar-demo.mp4](https://github.com/TusharTechs/tracebar/releases/download/v1.0.0/tracebar-demo.mp4) · [release page](https://github.com/TusharTechs/tracebar/releases/tag/v1.0.0) |
| 💻 **Source code** | https://github.com/TusharTechs/tracebar |
| 🧪 **SDK lifecycle test** (runs in your browser) | [/examples/lifecycle.html](https://d361wosi1w89vj.cloudfront.net/examples/lifecycle.html) |
| 🧩 **Plain-JS embed example** | [/examples/vanilla.html](https://d361wosi1w89vj.cloudfront.net/examples/vanilla.html) |
| 📈 **Browser benchmarks** | [/examples/bench.html?auto=1](https://d361wosi1w89vj.cloudfront.net/examples/bench.html?auto=1) · results in [BENCHMARKS.md](BENCHMARKS.md) |
| 🩺 **Relay health** | [/healthz](https://d361wosi1w89vj.cloudfront.net/healthz) |
| 🤖 **Inspect API** | `window.tracebar` in the console · `POST /api/views` ([docs/API.md](docs/API.md)) |
| 🏗️ **Architecture** | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [diagram](#architecture) |
| ⚖️ **Decisions and trade-offs** | [docs/DECISIONS.md](docs/DECISIONS.md) |
| ❓ **Judges' Q&A** | [docs/JUDGES_QA.md](docs/JUDGES_QA.md) |
| 📋 **Hackathon brief** | https://github.com/mnvx/hackathon-frontend |

## Two-minute tour for judges

1. Open the **[live app](https://d361wosi1w89vj.cloudfront.net)**. BTC/USD streams in real time. Drag to pan, scroll or pinch to zoom, hover for the crosshair, switch **1m / 5m**.
2. Look at the right edge: **hollow dashed** candles are live and provisional; **solid** candles are confirmed by the provider.
3. Click **Analyse latest closed 5m candle**. Tracebar reads the five 1m candles inside it and says which level was reached first, how certain that is, and which minute decided it. Drag the ▲ / ▼ lines to ask a different question.
4. Click **Recovery demo** and step through it (clearly labeled **SIMULATED**). At step 3 the **Then / Now** card shows the conclusion flip from *upper observed first, provisional* to *lower reached first, confirmed* while the 5m candle's OHLC stays **identical**.
5. Open the **[lifecycle test](https://d361wosi1w89vj.cloudfront.net/examples/lifecycle.html)**: two charts, resize, double `destroy()`, recreate, and 100 create/destroy cycles, with every listener, observer, timer and animation frame counted back to zero.

## Screenshots

| Live market + "Which came first?" | Recovery demo: Then / Now |
|---|---|
| <img src="docs/assets/screenshot-live.png" alt="Live BTC/USD with a confirmed which-came-first answer"> | <img src="docs/assets/screenshot-recovery.png" alt="Same 5m candle, different first touch"> |

| Phone (390 × 844) | SDK lifecycle test |
|---|---|
| <img src="docs/assets/screenshot-mobile.png" alt="Then / Now on a phone" width="300"> | <img src="docs/assets/screenshot-lifecycle.png" alt="Lifecycle test PASS 12/12"> |

## What it does

- **Which Came First?** Select a 5m candle and two price levels. Tracebar walks the five 1m candles inside it and returns *upper first*, *lower first*, *neither*, or says plainly when the data can't tell: **Ambiguous ordering** (both levels inside one 1m candle) or **Insufficient evidence** (a minute is missing). An answer built on live, unconfirmed data is labeled *observed first, provisional*, never stated as fact.
- **Then / Now pins.** Pin an answer. When late or corrected minutes arrive, the pin shows what you saw then next to what the data says now, minute by minute. It flags a changed conclusion even when **the 5m candle's OHLC is exactly the same**, which no ordinary chart can show.
- **Provisional vs confirmed, everywhere.** Live minutes built from ticks are hollow and dashed. Provider-confirmed minutes are solid. Missing minutes are shaded amber. Closed sessions (nights and weekends for stocks) are folded out of the time axis and labeled, not drawn as gaps.
- **A real charting core.** History, real-time updates, zoom, pan, crosshair, touch pinch, keyboard, 1m/5m, duplicate and out-of-order ticks, reconnect with backfill, gap detection, and a `destroy()` that releases everything.

| Mode | Data |
|---|---|
| **Markets** (default) | Real Twelve Data for BTC/USD, EUR/USD, AAPL and SPY: 1m REST history plus live WebSocket ticks through a small Node relay. The API key never reaches the browser. |
| **Reliability Lab** | A deterministic simulated market with injected damage (drops, duplicates, reordering, disconnects). Always labeled **SIMULATED**. |
| **Recovery demo** | A scripted, reproducible four-step story: insufficient evidence → observed first (provisional) → confirmed first (the conclusion flips while OHLC stays identical) → ambiguous ordering. |

## Requirements coverage

| Requirement | Where | How it is verified |
|---|---|---|
| Strict TypeScript, Canvas, no chart libraries or frameworks | `src/`, `tsconfig*.json` | `npm run typecheck` (two passes, one with no DOM/Node types) |
| Historical data | `MarketSeries.setHistory`, relay `/api/history` | tests, live app |
| Real-time updates | `MarketSeries.applyTick`, `src/web/realfeed.ts` | live app, receive→draw benchmark |
| Zoom, pan, crosshair, keyboard | `src/web/chart.ts` | live app |
| Touch (drag, pinch) | `src/web/chart.ts` pointer handling | emulated phone viewports (see limitations) |
| 1m and 5m | `AggIndex` derives 5m from 1m | tests: 1m and 5m can't disagree |
| Duplicates and out-of-order data | ordering by `(ts, relay seq)`, dedupe | tests, adversarial shuffle benchmark |
| Reconnects and gaps | gap scan + backfill, amber gap shading | 50-reconnect stress benchmark, "Simulate disconnect" |
| Clean destroy | `TracebarChart.destroy()` | [lifecycle test](https://d361wosi1w89vj.cloudfront.net/examples/lifecycle.html), 12/12 |
| Provisional vs confirmed data | `Bar.status`, renderer styles | tests, legend, inspect API |
| Signature features | `src/core/firstTouch.ts`, `src/core/pin.ts` | 32 tests including the wording suite |

## Architecture

<p align="center"><img src="docs/assets/architecture.svg" alt="Architecture: Twelve Data → Node relay on EC2 → CloudFront → browser (RelayClient → src/core → TracebarChart)"></p>

- **One core, two runtimes.** `src/core` is pure TypeScript. `tsconfig.core.json` compiles it with no DOM or Node types, so a stray browser or server dependency fails the build. The relay imports the same files.
- **1m bars are the single source of truth.** `BarStore` keeps sorted arrays with binary-search upsert. `AggIndex` derives 5m incrementally per touched bucket, so 1m and 5m are the same data and can never disagree.
- **Ticks are ordered by `(timestamp, relay sequence)`, not by arrival.** Twelve Data's price timestamps are truncated to the minute, so the relay stamps a monotonic sequence number. Duplicates, reordering and ticks hours late are absorbed.
- **The renderer draws only on change.** Two canvases (base + overlay), rAF-coalesced, binary search for the visible range. An idle chart requests zero animation frames.
- **Secrets stay server-side.** The API key lives in AWS SSM and is written to a root-only env file on the instance. The relay serves four symbols with fixed request shapes, so it is not an open market-data proxy.

More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Key technical decisions

| Decision | Why | Rejected alternative |
|---|---|---|
| Derive 5m from 1m instead of storing both | One source of truth: no reconciliation bugs | Separate 5m feed, which can disagree with 1m |
| Say "ambiguous" or "insufficient" instead of guessing | A 1m candle does not record intra-minute order | Heuristics such as "open-to-nearest-extreme" that look confident and are sometimes wrong |
| Track `provisional` vs `confirmed` per bar | Live ticks miss prints; the provider's bar is the truth | Treat streamed candles as final |
| Collapse closed sessions in the time axis | Weekends are not missing data | Show them as gaps, which hides real outages |
| Plain Canvas 2D, two layers | Full control, small bundle, fast crosshair | WebGL (overkill below ~50k visible bars) or SVG/DOM (too slow at 20k candles) |
| One EC2 relay behind CloudFront | The provider allows one WebSocket per key; a long-lived process can share it | Serverless, which cannot hold the upstream socket |

All 17 decisions, with what was tried and dropped: [docs/DECISIONS.md](docs/DECISIONS.md).

## Measured results

Measured on an Apple M5 laptop, Node 22 and Chromium 156. Method, environment and raw output are in [BENCHMARKS.md](BENCHMARKS.md).

| Measurement | Result |
|---|---|
| `applyTick` at the live edge, 5m index active | p50 0.33 µs · p99 1.33 µs (34,000 ticks) |
| Load 20,000 confirmed 1m candles | p50 0.67 ms |
| Full frame, both canvases, 20,000 bars loaded | p99 ≤ 1.8 ms |
| 100 symbols, damaged feeds, 122,040 events | ≈ 1.87 million events/s on one core |
| 50 disconnect/reconnect cycles | 449/449 minutes equal to provider truth; 38/38 gaps repaired |
| Fully shuffled 5-hour stream with 30% duplicates | PASS (every minute's OHLC correct) |
| Memory, 100 symbols × 4.8 M ticks | plateau: 0.9 MB spread once at capacity |
| Idle chart | 0 animation frames, 0 renders |
| 100 create/destroy cycles | 0 leftover canvases, listeners, observers or timers |

## Project structure

```
tracebar/
├── src/
│   ├── core/            pure TypeScript domain logic (no DOM, no Node)
│   │   ├── store.ts         BarStore: sorted 1m arrays, upsert, chunked eviction, gaps
│   │   ├── series.ts        MarketSeries: ticks → provisional bars, confirmations, AggIndex (5m)
│   │   ├── firstTouch.ts    whichCameFirst(): verdict, certainty, evidence hash, wording
│   │   ├── pin.ts           createPin / comparePin: Then / Now diffs
│   │   ├── scale.ts         TimeScale (collapsed sessions) and PriceScale
│   │   ├── simulator.ts     deterministic market + damage profiles for the Reliability Lab
│   │   ├── engine.ts, fixtures.ts, types.ts, index.ts
│   ├── web/
│   │   ├── chart.ts         TracebarChart: Canvas renderer, input, inspect API
│   │   ├── mini.ts          small per-minute charts for Then / Now
│   │   ├── realfeed.ts      relay client: WebSocket, reconnect, backfill
│   │   ├── main.ts          demo app (not part of the library)
│   │   └── index.html, style.css, theme.ts, favicon.svg
│   └── lib.ts           public library entry (ESM + global `Tracebar`)
├── server/              Node relay: Twelve Data REST/WS, credit budget, /api, /ws, static files
├── test/                node:test correctness tests (32)
├── bench/               core and stress benchmarks + committed raw results
├── examples/            vanilla.html, lifecycle.html, bench.html
├── deploy/              AWS provision / deploy / teardown scripts, systemd unit
├── scripts/build.mjs    esbuild bundle: app, library (ESM + minified IIFE), server
└── docs/                architecture, decisions, API, deploy, comparison, Q&A, assets
```

## Run it locally

Requirements: **Node 22.18 or newer**. A Twelve Data API key is optional: without one, the Reliability Lab and the Recovery demo work fully, and the Markets view shows a clear "provider unavailable" state.

```bash
git clone https://github.com/TusharTechs/tracebar.git
cd tracebar
npm install
```

```bash
npm test             # 32 correctness tests (node:test, no DOM)
npm run typecheck    # strict TS + a core-only pass with no DOM/Node types
```

```bash
echo "TWELVEDATA_API_KEY=your_key_here" > .env   # optional; .env is gitignored
npm run dev          # builds, then serves app + relay on http://localhost:5173
```

Then open:
- http://localhost:5173: the app
- http://localhost:5173/examples/lifecycle.html: the lifecycle test
- http://localhost:5173/examples/bench.html?auto=1: the browser benchmarks

```bash
npm run bench          # core micro-benchmarks
npm run bench:stress   # stress + correctness suite → bench/results/stress.json
```

The Twelve Data Basic plan allows **one WebSocket per key**. Use a separate key locally, or the local relay and production will compete for the connection.

## Use the library

Plain JavaScript, no build step:

```html
<div id="c" style="height:480px"></div>
<script src="/lib/tracebar.min.js"></script>
<script>
  const chart = Tracebar.createChart(document.getElementById('c'), { symbol: 'BTC/USD', interval: 60 });
  chart.setHistory(bars);                                         // [{t,o,h,l,c,v}] confirmed 1m bars, t = UTC seconds
  socket.onmessage = (e) => chart.applyTick(JSON.parse(e.data));  // {ts, price}
  // later: chart.destroy();
</script>
```

For TypeScript, import from `src/lib.ts` or `dist/lib/tracebar.esm.js`. Full API: [docs/API.md](docs/API.md).

## Security and data hygiene

- The Twelve Data key is never in Git, the frontend bundle, EC2 user data or command output. It lives in AWS SSM and is written to a root-only file on the instance.
- The relay allows four symbols and fixed request shapes, with per-IP rate limits. It is not an open proxy.
- The raw series lives in module-scoped objects, never on `window` or in the DOM. `window.tracebar` is frozen and returns deep-frozen copies.
- Simulated data is always labeled **SIMULATED**, on the chart, in the header and in the footer.

## Deployment

AWS: one EC2 t4g.micro running the relay under systemd, behind CloudFront for HTTPS and WSS, at about USD 10/month. `deploy/deploy.sh` builds, uploads to S3 and swaps the release over SSM with a health check. Details: [docs/DEPLOY.md](docs/DEPLOY.md).

## Known limitations

- Phone layouts were checked in emulated viewports (360, 390, 768 px wide), not on physical devices.
- Browser timings come from one machine and Chromium; Safari and Firefox were not benchmarked.
- Twelve Data price events carry minute-truncated timestamps, so provider→relay latency can't be measured.
- A duplicate replayed more than 15 minutes late is not recognised as a duplicate. It affects only the tick count, never OHLC.

## How it was built

Built for the hackathon with Claude Code as a pair programmer: design, implementation, review agents for code, UI and benchmarks, and the deployment. The AI transcript is submitted separately with the entry. Every number in this repository was measured, and the method is documented next to it.

## License

[MIT](LICENSE) © 2026 Tushar Agarwal. Market data in the live deployment is provided by [Twelve Data](https://twelvedata.com) under its own terms.
