# Tracebar benchmarks

Every number on this page was measured on 2026-12-13 on the machine described below. Nothing is estimated or extrapolated. Raw output is committed in `bench/results/stress.json` (Node) and `bench/results/browser.json` (browser).

## Environment

| | |
|---|---|
| CPU | Apple M5, 10 cores (`sysctl -n machdep.cpu.brand_string`) |
| Memory | 16 GB |
| OS | macOS 26.6 (Darwin 25.6.0) |
| Node | v22.23.3, run with `--expose-gc` for the memory test |
| Browser | Chromium 156 (the Claude desktop app's embedded browser pane), DPR 2, 1280×800 emulated viewport, tab visible |
| Build | `node scripts/build.mjs` (esbuild, minified `dist/lib/tracebar.min.js`) |

## How to reproduce

```bash
npm run bench          # quick core numbers (bench/core.bench.ts)
npm run bench:stress   # stress + correctness suite (bench/stress.bench.ts) -> bench/results/stress.json
npm run build && node dist/server.cjs   # no API key needed, then open:
#   http://localhost:5173/examples/bench.html?auto=1   -> results on page and in window.__benchResult
```

## What each kind of latency means

The numbers below are kept separate, because each measures a different stage:

| Stage | What is timed | Where |
|---|---|---|
| **Data ingestion** | `MarketSeries.applyTick` / `setHistory` / `applyConfirmed`: validation, dedupe, sorted upsert, provisional/confirmed rules, and the incremental 5m update | Node, per call |
| **Candle aggregation** | `AggIndex` full rebuild, single-bucket incremental update, and switching timeframe (fetching bars for an interval plus slicing the visible range) | Node, per call |
| **Rendering** | One full frame of both canvas layers (grid, candles, axes, overlay, legend). Read from the chart's own `'render'` event, which reports the time spent inside `render()` | Browser |
| **Receive→draw** | From `chart.applyTick()` until the end of the animation frame that draws the tick. This includes waiting for the next vsync, so at 60 Hz it is bounded below by about 0 ms and above by about 16.7 ms plus render time | Browser |
| **Network** | Not measured in these benchmarks. The app's **Data** tab measures the browser↔relay round trip live (an app-level `ping`/`pong` over the WebSocket every 15 s). Provider→relay latency **cannot** be measured: Twelve Data price events carry timestamps truncated to the minute, so there is no exchange timestamp to subtract | Live app only |

Percentiles are nearest-rank over the stated sample `n`. Times come from `performance.now()` around each call. In Node its resolution is well below 1 µs, but the timer call itself adds roughly 0.05–0.1 µs to every per-op sample.

## Node: core stress suite (`npm run bench:stress`)

### Ingestion

| Measurement | p50 | p95 | p99 | max | n |
|---|---|---|---|---|---|
| Load 20,000 confirmed 1m candles | 0.67 ms | 1.47 ms | 1.47 ms | 2.36 ms | 15 loads |
| Load 20,000 1m candles + live 5m index | 1.99 ms | 6.22 ms | 6.22 ms | 6.72 ms | 15 loads |
| `applyTick` at live edge, 5m index active | 0.333 µs | 0.75 µs | 1.33 µs | 0.81 ms | 34,000 ticks |
| Burst: 10,000 ticks in one synchronous chain (total) | 3.10 ms | 3.29 ms | 3.29 ms | 3.40 ms | 10 bursts |

**Fixed after the first run.** The first run measured p99 = 19.1 µs. The series in that test sits exactly at its 20,000-bar capacity, so the first tick of each new minute evicted the oldest bar with `Array.splice(0, 1)` and shifted the 5m index. That cost about 26 µs, on about 1 in 60 ticks.

`BarStore` now evicts in chunks: it lets the store run up to 5% over capacity, then trims back to capacity in one splice. The 5m index trims with one splice too. The p99 is now 1.33 µs (re-measured on the same machine). The rare sub-millisecond maxima are GC pauses.

### Aggregation

| Measurement | p50 | p95 | p99 | max | n |
|---|---|---|---|---|---|
| 5m index full rebuild from 20,000 1m bars | 0.45 ms | 0.71 ms | 0.75 ms | 1.78 ms | 30 |
| 5m incremental bucket update (random bucket) | 0.17 µs | 0.25 µs | 0.29 µs | 7.7 µs | 20,000 |
| Timeframe switch: `bars(iv)` + visible 150-bar slice | 1.46 µs | 1.58 µs | 1.83 µs | 23 µs | 10,000 switches |

### 100 symbols

100 independent `MarketSeries`, each fed by its own `SimFeed` with the ROUGH damage profile (8% drops, 10% duplicates, 10% reordered by 1–6 s) plus provider confirmations, run for 20 simulated minutes.

| Measurement | p50 | p95 | p99 | max | n |
|---|---|---|---|---|---|
| Ingest cost per event (tick or confirmation) | 0.29 µs | 0.58 µs | 1.08 µs | 1.57 ms | 122,040 events |

The 122,040 events took 65 ms wall time *including the simulator*, about 1.87 million events/s on one core. The product requirement is about 1 event/s/symbol.

### Correctness under stress (assertions)

| Scenario | Result |
|---|---|
| 50 disconnect/reconnect cycles (outages of 30–270 s, ROUGH feed). Final 1m series compared minute by minute with provider truth | **PASS**: 449/449 minutes confirmed and equal; 38 gaps detected, 38 repaired; 1,384 duplicates and 1,596 out-of-order ticks absorbed |
| Repair after each reconnect (gap scan + backfill, provider mocked as instant) | p50 0.002 ms · p95 0.01 ms · p99 0.057 ms |
| Ticks delayed 0–30 s and 30% delivered twice, in arrival order. Provisional OHLC compared with provider truth | **PASS** (300/300 minutes) |
| Adversarial: a 5-hour stream fully shuffled, with 30% duplicates | **PASS** after the fix below (the first run gave FAIL: 275/300 minutes had the wrong open or close) |

**Defect found by this benchmark, then fixed.** In the first run, out-of-order ticks were handled correctly only if they arrived within 15 minutes of their minute. A delay sweep gave 0 bad minutes up to 900 s and 258 bad minutes at 1,200 s.

The cause: `MarketSeries` kept per-minute tick state for only 15 minutes (`pruneOpen`). A later tick re-seeded from the stored bar with `lastTs` set to the minute start, so it overwrote the close.

The fix:
- When a minute's full tick state (including the duplicate-detection set) is pruned, its first and last tick timestamps are kept in a compact map. That map is bounded to the store's window and dropped once the minute is confirmed.
- A tick arriving hours late is therefore still ordered correctly against the open and close.
- If even that record has been evicted, a late tick may only widen the high and low.

There are regression tests in `test/core.test.ts`. One limit remains: a duplicate replayed more than 15 minutes late is not recognised as a duplicate. That affects only the tick count, never OHLC, because OHLC updates are idempotent.

### Memory stability

100 symbols at capacity 2,000 bars each, 5m index active, 8,000 minutes per symbol. Each minute had 6 ticks per symbol (10% duplicated) plus one confirmation, 4.8 million ticks in total. The heap was sampled after `global.gc()` every 1,000 minutes.

| | |
|---|---|
| Heap start → end (max) | 17.3 MB → 50.9 MB (max 51.8 MB), re-measured after the late-tick fix (was 46.3 MB end before it; the compact per-minute edge map adds about 4 MB across 100 symbols) |
| Spread once the series reached capacity (minutes 3,000–8,000) | 0.9 MB |
| Bars held at the end | 200,000 (100 × 2,000, as configured) |
| Verdict | **Plateau.** Memory is bounded by capacity, not by run time |

This test drives `MarketSeries` directly. The simulator's `MarketModel` deliberately keeps every truth bar it has generated, and is excluded so that the library is measured in isolation.

## Browser (`/examples/bench.html?auto=1`)

### Rendering: one full frame of both layers, 20,000 1m bars loaded, 1000×500 CSS px chart at DPR 2

| View | Bars drawn | p50 | p95 | p99 | max | n |
|---|---|---|---|---|---|---|
| 1m, default zoom | 109 | 0.9 ms | 1.1 ms | 1.1 ms | 1.1 ms | 120 |
| 1m, zoomed out to minimum spacing | 603 | 0.8 ms | 1.6 ms | 1.6 ms | 2.0 ms | 120 |
| 5m, default zoom | 109 | 1.1 ms | 1.3 ms | 1.4 ms | 1.4 ms | 120 |
| 5m, zoomed out to minimum spacing | 603 | 1.5 ms | 1.7 ms | 1.8 ms | 1.9 ms | 120 |

Only visible bars are read and drawn (binary search into the store), so frame cost depends on bars on screen, not bars held.

### Receive→draw and interaction

| Measurement | p50 | p95 | p99 | max | n |
|---|---|---|---|---|---|
| `applyTick()` synchronous cost in the browser | 0.1 ms | 0.2 ms | 0.2 ms | 0.4 ms | 300 |
| Receive→draw (tick at a random time → frame drawn) | 1.4 ms | 15.9 ms | 17.2 ms | 49 ms | 300 |
| Timeframe switch at a random time → frame drawn | 3.8 ms | 20.6 ms | 994 ms* | 1010 ms* | 200 |

Receive→draw is dominated by waiting for the next vsync, as expected at 60 Hz (p95 ≈ one frame).

\* The roughly 1-second outliers were not produced by Tracebar. They line up with the embedded browser pane pausing animation frames. An earlier run, while the pane was partly hidden, showed the same 1 s stalls in receive→draw. Re-run in a normal foreground browser window for clean tail numbers. The p50 and p95 are representative.

### Lifecycle, multiple instances, idle

| Measurement | Result |
|---|---|
| 100 create → `setHistory(2,000)` → render → `destroy()` cycles | 0 leftover canvases, 0 leftover children, all report `isDestroyed`, 0 renders after destroy |
| JS heap around the 100 cycles (`performance.memory`, no forced GC, indicative only) | 53.9 MB before → 33.8 MB after (GC ran in between; no growth) |
| 6 charts on one page, 5,000 bars each, one tick per chart per frame for 300 frames | Per-chart render p50 0.2 ms · p95 0.6 ms · p99 0.8 ms · max 0.9 ms |
| Same run: animation-frame interval | p50 32.9 ms · p95 50.1 ms. The embedded pane was running at about 30 Hz during this phase. Per-chart render cost (above) is the reliable figure |
| Idle 3 s with 7 charts mounted, no data and no input | **0** render events, **0** `requestAnimationFrame` calls by the library. Tracebar draws only when data, viewport or pointer state changes |

## Caveats

- These are single-machine results on a fast laptop CPU. Expect a mid-range phone to be several times slower. Even at 10× slower, the frame budget is still well inside 16 ms.
- The browser numbers come from the Claude desktop app's embedded Chromium pane, whose frame scheduling is less steady than a foreground Chrome window. CPU-time measurements (render ms, `applyTick` ms) are unaffected. Frame-cadence measurements (receive→draw, switch→draw, frame interval) are affected.
- `performance.memory` is Chromium-only and cannot force a GC. Memory stability is established by the Node test, which does force GC.
- The reconnect test mocks the provider as instant. Real backfill time is dominated by the network and by the provider's REST latency, which the live app logs.
- `whichCameFirst` costs about 1.35 µs per call (`npm run bench`, 100k calls). That is about 10× the 0.12 µs it cost before the evidence-revision hash was added. It is still negligible: it runs only while a candle is selected, once per data change.
