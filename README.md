# Tracebar

**Live:** https://d361wosi1w89vj.cloudfront.net · market data by [Twelve Data](https://twelvedata.com)

Tracebar is a small candlestick charting library written from scratch in strict TypeScript and Canvas 2D, with no framework. It is built around one question that common charting tools answer badly: **how sure can I be about what happened inside this candle?**

- **Which Came First?** Select a 5m candle and two price levels. Tracebar reads the five 1m candles inside it and says which level was reached first. When the data cannot tell, it says so plainly: *Ambiguous ordering* or *Insufficient evidence*. An answer built on live, unconfirmed data is labeled *observed first — provisional*, never presented as fact.
- **Then / Now.** Pin an answer. When late or corrected minutes arrive, the pin shows what you saw then next to what the data says now. It flags a changed conclusion even when **the 5m candle's OHLC is exactly the same**, which an ordinary chart cannot show.
- **Provisional vs confirmed** is visible on every candle. Live minutes built from ticks are hollow and dashed. Provider-confirmed minutes are solid. Missing minutes are shaded amber, and 5m candles with missing minutes get an amber dot. Closed sessions (nights and weekends for stocks) are collapsed and marked, not shown as missing.

| Mode | Data |
|---|---|
| **Markets** (default) | Real Twelve Data for BTC/USD, EUR/USD, AAPL and SPY: 1m REST history plus live WebSocket ticks through a small Node relay. The API key never reaches the browser. |
| **Reliability Lab** | A deterministic simulated market with injected damage (drops, duplicates, reordering, disconnects). It is always labeled **SIMULATED**. |
| **Recovery demo** | A scripted, reproducible four-step story: insufficient evidence → observed first (provisional) → confirmed first (the conclusion flips while OHLC stays identical) → ambiguous ordering. |

## Quick start

```bash
npm install
npm test                 # 31 correctness tests (node:test, no DOM)
npm run typecheck        # strict TS + a core-only pass with no DOM/Node types
echo "TWELVEDATA_API_KEY=..." > .env
npm run dev              # build + relay on http://localhost:5173
npm run bench            # core micro-benchmarks (see BENCHMARKS.md for the full suite)
```

The Twelve Data Basic plan allows **one WebSocket per key**. Run either the local relay or production, not both.

## Embed it (plain JavaScript, no build step)

```html
<div id="c" style="height:480px"></div>
<script src="/lib/tracebar.min.js"></script>
<script>
  const chart = Tracebar.createChart(document.getElementById('c'), { symbol: 'BTC/USD', interval: 60 });
  chart.setHistory(bars);                     // [{t,o,h,l,c,v}] confirmed 1m bars, t = UTC seconds
  socket.onmessage = (e) => chart.applyTick(JSON.parse(e.data));   // {ts, price}
  // later: chart.destroy();
</script>
```

Try it live:
- **Plain-JS embed:** [/examples/vanilla.html](https://d361wosi1w89vj.cloudfront.net/examples/vanilla.html), with live `destroy()` and re-create buttons.
- **Lifecycle test:** [/examples/lifecycle.html](https://d361wosi1w89vj.cloudfront.net/examples/lifecycle.html), a repeatable in-browser test that uses only the public API.
  - It mounts two charts, resizes them independently and destroys one twice.
  - It streams to the survivor, re-creates the destroyed chart and runs 100 create/destroy cycles.
  - It counts every event listener, `ResizeObserver` target, animation frame, timer and WebSocket the library creates, and checks that each returns to the baseline.
  - The result is shown on the page and exposed as `window.lifecycleResult`.

Locally, run `npm run dev` and open `http://localhost:5173/examples/lifecycle.html`. For TypeScript, import from `src/lib.ts` or `dist/lib/tracebar.esm.js`. The full API is in [docs/API.md](docs/API.md).

## Documentation

| Doc | Contents |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Layers, data flow, data model, rendering, relay, portability |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Why each choice, what was tried and rejected |
| [docs/API.md](docs/API.md) | Library API, relay HTTP/WS protocol, `/api/views`, `window.tracebar` |
| [BENCHMARKS.md](BENCHMARKS.md) | Measured performance with method and environment |
| [docs/COMPARISON.md](docs/COMPARISON.md) | Comparison with TradingView and other libraries |
| [docs/DEPLOY.md](docs/DEPLOY.md) | AWS deployment, operations, cost, teardown |
| [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) | 90-second demo script |
| [docs/JUDGES_QA.md](docs/JUDGES_QA.md) | Expected technical questions and answers |

## Layout

```
src/core/     pure TypeScript domain logic: no DOM, no Node (checked by tsconfig.core.json)
src/web/      Canvas renderer + DOM adapter (chart.ts), relay client, demo app
server/       Node relay: Twelve Data REST/WS, credit budget, views API, static files
test/         node:test correctness tests      bench/   benchmarks
deploy/       AWS provision / deploy / teardown scripts
examples/     vanilla.html (plain JS embed), lifecycle.html (cleanup test), bench.html (browser benchmarks)
```

## Data hygiene, briefly

- The raw series lives inside module-scoped objects. It is never on `window` and never in the DOM.
- `window.tracebar` is a frozen, read-only object whose methods return deep-frozen copies of view summaries.
- The browser only ever talks to the relay. The relay allows four symbols and fixed request shapes, so it is not an open proxy.
- Anything sent to a browser can be read by its user, and Tracebar doesn't claim otherwise. What it does protect is the credentials and the upstream quota.
