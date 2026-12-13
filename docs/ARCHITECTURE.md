# Architecture

```
                 ┌──────────────────────────── browser ───────────────────────────┐
 Twelve Data     │  src/web/realfeed.ts      src/core (pure TS)       src/web/chart.ts │
 REST  ─┐        │  RelayClient ──ticks──▶ MarketSeries ──bars──▶ TracebarChart     │
 WS    ─┤        │  fetchSnapshot ─bars─▶  ├ BarStore (1m, truth)    ├ TimeScale/PriceScale
        ▼        │                         ├ AggIndex (5m, derived)  ├ base canvas (candles)
  server/ relay  │                         ├ whichCameFirst()        └ overlay canvas (crosshair,
  (Node, 1 proc) │                         └ createPin/comparePin        levels, legend)
  ├ TwelveDataRest (credit budget, validation)                                       │
  ├ TwelveDataStream (1 shared upstream WS, heartbeat, backoff)                      │
  ├ Hub: MarketSeries per symbol (same core code) ─── /api/history, /ws, /api/views  │
  └ static files, rate limits, health                                                │
                 └────────────────────────────────────────────────────────────────┘
```

## Layers

| Layer | Files | Knows about |
|---|---|---|
| **Domain/state** | `src/core/store.ts`, `series.ts`, `engine.ts` | Bars, ticks, revisions. Numbers and arrays only |
| **Analysis** | `src/core/firstTouch.ts`, `pin.ts` | Pure functions over bars |
| **Coordinate math** | `src/core/scale.ts` | Time ↔ x and price ↔ y, ticks, collapsed sessions |
| **Rendering + input** | `src/web/chart.ts`, `mini.ts`, `theme.ts` | Canvas 2D, pointer, wheel, keyboard, ResizeObserver |
| **Transport** | `src/web/realfeed.ts`, `server/*` | WebSocket, HTTP |
| **Host app** | `src/web/main.ts`, `index.html` | Demo UI. Not part of the library |

`tsconfig.core.json` compiles `src/core` with `lib: ES2022` and **no DOM or Node types**, so any browser or Node dependency in the core fails the typecheck. The relay imports the same core files, which shows that the core runs outside the browser.

## Data model

- **Single source of truth: 1m bars.** `BarStore` is a pair of sorted arrays (`times`, `bars`):
  - Binary-search upsert, with O(1) fast paths to append or mutate the last bar.
  - A monotonically increasing `revision`.
  - Bounded `capacity` (20,000 by default). The oldest bars are evicted.
- **Status per bar:** `provisional` (built from live ticks) or `confirmed` (from the provider). A provisional write never overwrites a confirmed bar, and a confirmed write always wins.
- **Higher timeframes are derived.** `AggIndex` keeps 5m bars up to date incrementally per touched bucket. Each one carries `present/expected` children, `openUnknown` and `closeUnknown`. A 5m bar is `confirmed` only when all five children are present and confirmed. 1m and 5m can never disagree, because they are the same data.
- **Ticks:**
  - Ticks become provisional 1m bars. High and low are order-independent.
  - Open and close are chosen by timestamp, then by relay sequence number, not by arrival order.
  - Exact replays (same relay `seq`, or same `(ts, price)` when there is no seq) are ignored.
  - Twelve Data's price timestamps are minute-truncated, which is why the relay adds a sequence number. The sequence is monotonic across relay restarts (`Date.now() * 1000` base).
- **Gaps:** `BarStore.gaps()` lists missing 1m intervals. The chart shades them amber unless they are longer than the symbol's collapse threshold. Above it they are closed sessions, which are collapsed out of the time axis.

## Analysis

`whichCameFirst({parentT, children, upper, lower, closed})` walks the child minutes in order:

1. If a minute is missing before any touch, the answer is **unknown / insufficient evidence**. A forming candle's future minutes count as *pending* instead.
2. If both levels are touched in the same minute, the answer is **ambiguous**.
3. If one level is touched, the answer is **upper_first** or **lower_first**. The certainty is `confirmed` only if every minute up to and including the deciding one is confirmed. Otherwise it is `provisional` ("observed first").
4. If all minutes are present, the candle has closed and nothing was touched, the answer is **neither**.

Each result carries an `evidence` hash (FNV-1a over levels and child OHLC and status), so a browser and a server can prove they used identical inputs.

`createPin` freezes the parent OHLC, the children and the result. `comparePin` re-runs the analysis on current data and classifies each child as `same | added | removed | revised | confirmed-same`. It sets `silentChange = verdictChanged && !parentOhlcChanged`.

## Rendering

- **Two stacked canvases.**
  - *Base*: grid, gaps, session separators, candles, last-price line, axes.
  - *Overlay*: crosshair, level lines, child trace, legend.
  - Moving the mouse redraws only the overlay.
- **Render scheduling.** Rendering is dirty-flagged and coalesced into one `requestAnimationFrame`. An idle chart uses no frames.
- **Batched candles.** Candles are built into six `Path2D` objects (up/down × wick/body/hollow): six fills per frame, not one per candle.
- **Visible bars only.** The visible bars are found by binary search on the time index, so nothing outside the viewport is touched.
- **Device-pixel layout.** Wicks are an integer number of device pixels wide, and body width is adjusted so the wick is exactly centred. Nothing is blurred at a fractional DPR.
- **Time axis.** The axis is **time-based** (missing minutes take space) with **collapsible breaks** for closed sessions. `TimeScale` works in *virtual time* (real time minus collapsed breaks), with binary-searched `virt()` and `real()` mappings.

## Relay

- **Upstream WebSocket.** There is one upstream connection for all browsers, with reference-counted symbols. An unused upstream closes after a 60 s grace period, which frees the single connection slot.
  - A heartbeat is sent every 10 s, and a 35 s silence watchdog kills a dead link.
  - Reconnects use exponential backoff with full jitter, capped at 30 s.
- **REST budget.** REST calls go through a per-minute token budget (6/min, under the 8/min Basic limit) and a bounded queue. Every response is validated at runtime: datetime format, finite OHLC, `h ≥ max(o,c)`, `l ≤ min(o,c)`, 60 s alignment, and duplicates.
- **Confirmations.** Recent minutes are confirmed by REST polling only for symbols with subscribers and open markets.
  - The cadence adapts to the remaining daily credits: 60 s while gaps exist, otherwise 2 min, then 5 min, then a pause near the floor.
  - Only closed minutes are accepted. The provider's forming minute is ignored.
- **Snapshots without double counting.** Clients get a snapshot (`/api/history`) with a **sequence watermark**. Ticks that arrive before the snapshot are buffered, and on replay only ticks with `seq > watermark` are applied.
- **Reconnects.** On reconnect the client re-fetches `since = lastBar − 15 min` and upserts the overlap. Idempotent upserts make this safe.
- **Limits.** Per-IP HTTP and WebSocket limits, a 1 KB WebSocket message cap, at most 4 subscriptions per socket, a dropped-message policy for slow clients (`bufferedAmount`), and 25 s pings, which stay under CloudFront's idle timeout.

## Portability (Flutter/Dart)

`src/core` uses only classes, arrays, maps, `Math` and integer timestamps, with no closures over the DOM. Porting it is mechanical:

| TypeScript | Dart |
|---|---|
| `BarStore` | `List<int>` + `List<Bar>` |
| `Path2D` batches | `Path` objects in a `CustomPainter` |
| `TimeScale` / `PriceScale` | Unchanged arithmetic |

Only `chart.ts`, the DOM adapter of about 900 lines, is browser-specific.
