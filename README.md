# Tracebar

A small, framework-free candlestick charting library written from scratch in strict TypeScript and Canvas 2D. It is built around one question that common charting tools answer badly: **how sure can I be about what happened inside this candle?**

- **Which Came First?** Select a 5m candle and two price boundaries. Tracebar reads the five 1m candles underneath and says which boundary was reached first. If the data cannot tell, it says **Ambiguous** or **Unknown** rather than guessing.
- **Then / Now.** Pin an observation. When late or corrected minutes arrive, the pin shows the old and new evidence side by side and flags a changed conclusion, **even when the 5m candle's OHLC is exactly the same**.
- **Provisional vs confirmed** is visible on every candle. Live, tick-built bars are hollow and dashed. Provider-confirmed bars are solid. Missing minutes are shaded amber, and 5m candles with missing minutes get an amber dot.

```
npm install
npm run dev        # build + serve on http://localhost:5173
npm test           # 25 correctness tests (node:test, no DOM)
npm run typecheck  # strict TS, plus a core-only pass with no DOM/Node types
npm run bench      # core performance numbers
```

## Demo walkthrough (2 minutes)

1. **Live chart.** A deterministic simulated BTC/USD feed runs at 10×. "Rough feed" injects 8% dropped ticks, 10% duplicates and 10% reordered ticks. The **Feed** tab counts every duplicate ignored, out-of-order tick, late tick and revised bar.
2. **Drop connection.** The feed goes down for 150 simulated seconds. On reconnect, Tracebar finds the missing minutes, shows them shaded, backfills them from the provider and logs the repair.
3. **Switch to 5m and tap a candle.** Drag the ▲ / ▼ lines, or type values. The verdict, its evidence basis (provisional/confirmed), coverage (e.g. 4/5 minutes) and the deciding minute update live.
4. **Recovery demo.** This scripted, reproducible case is the core story. A 5m candle was built from live ticks, but the feed lost the ticks of a dip in minute 2, so the live view says *Upper first (provisional)*. Click **Reconcile with provider**. Minute 2 is replaced by the confirmed bar, and the pin now reads *Lower first (confirmed)*. The 5m OHLC did not change at all. A chart that only shows the 5m candle cannot show you this.

## Why these features

The research is in `research/` (local only). In short:

- Traders often ask "would my stop or my target have been hit first?". Standard charts either hide the question or fake an answer. TradingView's strategy emulator assumes an OHLC path unless Bar Magnifier (paid) is used. Public scripts exist, but none takes arbitrary user-drawn levels, treats a missing minute as "unknown", or shows what changed after late data.
- Live candles built from ticks are not the same as the provider's historical candles. Vendors (Alpaca, Polygon, Zerodha help articles) document that candles change after refresh. Users experience this as "the chart changed under me". Then / Now makes that change visible and explains it.
- The two features share one engine: the 1m store is the single source of truth, and every higher timeframe and every analysis is derived from it.

### What I rejected

- **Index-based x axis** (as in TradingView and Lightweight Charts). It hides missing data. Tracebar uses a time-based x axis, so a missing minute takes real space and is shaded.
- **A separate 5m feed.** It can disagree with the 1m data. 5m bars are always aggregated from 1m bars, maintained incrementally per touched bucket.
- **Guessing intrabar order** (OHLC vs OLHC heuristics). When both boundaries fall in one minute, the answer is *Ambiguous*. That is less satisfying and more honest.
- **Exactly-once tick processing.** The price stream has no trade IDs, so a duplicate tick cannot be identified with certainty. Tracebar instead makes tick handling *idempotent*. High and low are order-independent. Open and close are chosen by tick timestamp, not arrival order. An exact `(ts, price)` repeat is ignored. Confirmed provider bars always win over tick-built ones.
- **Session Lens, Wick Lens, Feed Lab and others.** These were scored in a blind review (`research/cards.md`). Feed Lab became the simulator and the test harness. The "View API" idea became `chart.inspect()`.

## Architecture

```
src/core/            pure TypeScript: no DOM, no Node (checked by tsconfig.core.json)
  types.ts           Bar, Tick, statuses, counters
  store.ts           BarStore: sorted, binary-search upsert, bounded, revisioned, gap finder
  series.ts          MarketSeries: ticks → provisional 1m; confirmed upserts; AggIndex (5m…)
  firstTouch.ts      whichCameFirst(): the verdict state machine
  pin.ts             createPin / comparePin: Then / Now diff
  scale.ts           TimeScale / PriceScale / nice ticks: coordinate math
  engine.ts          FeedController: reconnect → gap detection → backfill
  simulator.ts       deterministic market model + damaged live feed
  fixtures.ts        scripted recovery scenario
src/web/             DOM adapter
  chart.ts           createChart(): two canvases (base + overlay), pointer/touch/wheel/keyboard
  mini.ts            child-minute magnifier
  main.ts            demo host (not part of the library)
```

- **State, math and rendering are separate.** The renderer reads `MarketSeries` plus `TimeScale` and `PriceScale` and draws. Input handlers only change the scale or selection state and mark layers dirty.
- **Portability.** `src/core` uses only numbers, arrays and maps, so it ports almost line for line to Dart. The Flutter version would replace `chart.ts` with a `CustomPainter`.
- **Rendering.** Candles are batched into a few `Path2D`s per colour, so there is one fill per group, not per candle. The overlay canvas (crosshair, boundaries, legend) redraws without touching candles. Rendering is coalesced to `requestAnimationFrame` and only dirty layers redraw. Only visible bars are read, found by binary search.
- **Bounded memory.** 20,000 1m bars by default (about 14 days). Older bars are evicted, and open-minute tick state is pruned.

## Library API

```ts
import { createChart } from 'tracebar';

const chart = createChart(el, { symbol: 'BTC/USD', interval: 60 });
chart.setHistory(bars);                    // confirmed 1m bars {t,o,h,l,c,v}
chart.applyTick({ ts, price });            // live tick -> provisional 1m bar
chart.applyConfirmed(bar);                 // provider bar replaces provisional
chart.setInterval(300);                    // 1m <-> 5m, same data
chart.selectCandle(t);                     // Which Came First, default boundaries
chart.setSelection({ parentT, interval: 300, upper, lower });
chart.getAnalysis();                       // { verdict, basis, decisiveIndex, trace, explanation }
chart.on('analysis' | 'click' | 'crosshair' | 'selection' | 'viewport' | 'interval', fn);
chart.inspect();                           // JSON snapshot of what is on screen
chart.metrics();                           // frame avg / p95, bars drawn
chart.destroy();                           // removes listeners (AbortController), RAF, ResizeObserver, DOM
```

The pure core can be used without a chart: `new MarketSeries()`, `whichCameFirst()`, `createPin()` / `comparePin()`.

- **Plain JavaScript:** `dist/lib/tracebar.min.js` exposes a `Tracebar` global. See `examples/vanilla.html`, which has no build step, and live destroy and create buttons.
- **Agents:** in the demo, `window.tracebar.inspect()`, `.analysis()`, `.pins()`, `.select(t, upper, lower)` and `.setInterval(iv)` return JSON view summaries. The raw series is never exposed as a global.

## Verdict rules

Minutes are read in order. A minute reaches the upper boundary if `high ≥ upper`, and the lower boundary if `low ≤ lower`.

| Verdict | Meaning |
|---|---|
| Upper first / Lower first | One boundary was reached in an earlier minute than the other |
| Ambiguous | Both were reached inside the same minute. Intrabar order is not recorded |
| Unknown | A minute is missing before any boundary was reached. This takes precedence over later evidence |
| Neither | All minutes are present, the candle has closed, and no boundary was reached |
| Pending | The candle is still forming and nothing has been reached yet |

The evidence **basis** is `provisional` if any minute up to the deciding one is still tick-built. This analyses candle data. It is not a claim about exchange fills.

## Interactions

| Action | Mouse / keyboard | Touch |
|---|---|---|
| Pan | Drag, horizontal wheel, ← → | One-finger drag |
| Zoom | Wheel / ctrl+wheel (pinch on trackpad), + − | Pinch |
| Price scale | Drag the price axis; double-click it to reset | Drag the price axis |
| Reset / go live | Double-click / End | — |
| Crosshair | Hover | Tap |
| Select 5m candle | Click | Tap |
| Move boundary | Drag ▲ / ▼ line | Drag (larger hit area) |

## Data hygiene and honesty

- Raw series live inside a `MarketSeries` instance, never on `window` and never in DOM nodes. `inspect()` returns only a summary of the visible window.
- Anything shipped to a browser can be read by its user. Tracebar does not pretend otherwise. Provider API keys belong on a server proxy, never in client code.
- The default data is synthetic and deterministic (seed shown in the footer). Every run, demo and test is reproducible.

## Performance (MacBook, Node 22, `npm run bench`)

| Operation | Cost |
|---|---|
| Load 20k confirmed 1m bars + 5m index | ~9 ms |
| Live tick, in order | ~0.75 µs |
| Tick, shuffled and duplicated | ~0.4 µs |
| Out-of-order confirmed bar into 20k history | ~0.6 µs |
| whichCameFirst | ~0.12 µs |

In the browser, a full frame (both layers, ~150 visible candles) renders in about 1–2 ms. Live numbers are in the **Feed** tab.
