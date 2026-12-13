# API

## Library (`src/lib.ts`, `dist/lib/tracebar.esm.js`, `dist/lib/tracebar.min.js` → global `Tracebar`)

### createChart(container, options?) → TracebarChart

| Option | Type | Default | |
|---|---|---|---|
| `symbol` | string | `'SERIES'` | Label shown in the legend |
| `interval` | number (s) | `60` | Initial timeframe (60 or 300 in the demo; any multiple of 60 works) |
| `series` | `MarketSeries` | new | Share a series with a feed controller |
| `clock` | `() => number` | wall clock | UTC seconds. Used for "forming" and "closed" decisions |
| `source` | string | `'unspecified'` | Reported by `inspect()` |
| `priceDecimals` | number | 2 | Minimum price decimals (5 for EUR/USD) |
| `collapseGapsOver` | number (s) | 0 | Collapse gaps at least this long, for closed sessions |
| `rightOffsetBars` | number | 6 | Empty bars to the right of the latest bar |
| `theme` | `Partial<Theme>` | `DARK` | `LIGHT` is also exported |

### Methods

```ts
chart.setHistory(bars: BarInput[])        // confirmed 1m bars {t,o,h,l,c,v?}; t = UTC seconds, 60-aligned
chart.applyTick({ ts, price, seq? })      // live tick -> provisional 1m bar (idempotent, order-independent)
chart.applyConfirmed(bar: BarInput)       // provider bar replaces provisional
chart.series.applyBatch(bars)             // many bars, one redraw ({...bar, status})
chart.setInterval(300)                    // timeframe switch; same data
chart.scrollToLatest(); chart.fitAll(); chart.isFollowing()
chart.selectCandle(t, 300)                // Which Came First with default levels
chart.setSelection({ parentT, interval, upper, lower } | null)
chart.getAnalysis()                       // FirstTouchResult | null
chart.setMarkers([{ t, label, color? }])
chart.setTheme(partialTheme)
chart.inspect()                           // ChartSnapshot (JSON-safe, visible window only)
chart.metrics()                           // { frames, lastMs, avgMs, p50Ms, p95Ms, p99Ms, barsDrawn }
chart.resize()                            // normally automatic (ResizeObserver)
chart.destroy()                           // removes listeners, RAF, observer, DOM; idempotent
chart.on(event, fn) -> unsubscribe
```

| Event | Payload |
|---|---|
| `click` | `{ t, price, bar }`. Bar open time under the pointer |
| `crosshair` | `{ t, price, bar, x, y }` or `null` |
| `selection` | `Selection` or `null` |
| `analysis` | `FirstTouchResult` or `null` |
| `viewport` | `{ from, to, following }` |
| `interval` | number |
| `render` | `{ ms }`. Emitted after each drawn frame |

### Pure core (no DOM)

```ts
const s = new MarketSeries('BTC/USD');      // bounded 1m store + derived timeframes
s.applyTick(t); s.applyConfirmed(b); s.bars(300); s.children(parentT, 300); s.counters
whichCameFirst({ parentT, childInterval: 60, children, upper, lower, closed }) -> FirstTouchResult
headline(result)                            // user-facing wording that never overstates certainty
createPin(series, parentT, 300, upper, lower, nowSec) / comparePin(series, pin, nowSec)
// comparePin -> { verdictChanged, silentChange, resolved, childChanges, ... }
// verdictChanged/silentChange need a changed minute; a pending candle that simply
// closed is `resolved`. Throws if the pin belongs to another symbol.
new FeedController(series, { history(from, to) }) // reconnect -> gap detection -> backfill
new MarketModel({ seed, startT }), new SimFeed(model, fromT, handlers, ROUGH)  // deterministic simulator
```

The fields of `FirstTouchResult` are:
- `verdict`: `upper_first | lower_first | ambiguous | unknown | neither | pending | invalid`
- `certainty`: `confirmed | provisional | ambiguous | insufficient | pending | invalid`
- `basis`: `confirmed | provisional | none`
- `decisiveIndex`, `present`, `expected`
- `trace[]`: per minute, `{ t, present, status, hitUpper, hitLower }`
- `explanation`, `evidence` (hash)

## Relay HTTP

Every endpoint is rate limited per IP (120 requests/min). Symbols are allowlisted: `BTC/USD`, `EUR/USD`, `AAPL`, `SPY`.

| Endpoint | Description |
|---|---|
| `GET /healthz` | Liveness and provider state: upstream state, reconnects, credits left, per-symbol subscribers and bars |
| `GET /api/symbols` | The allowlist with asset class and decimals |
| `GET /api/history?symbol=BTC/USD[&since=<utc s>]` | Snapshot. See below |
| `POST /api/views` | Body `{symbol, interval:300, parentT, upper, lower}`. `parentT` is 5m-aligned and within the last 30 days, and `upper > lower > 0`. Returns 201 `{id, url, view}`. Limited to 20/min per IP |
| `GET /api/views/:id` | Recomputes the analysis on current server data. Views expire after 24 h, and at most 1,000 are kept |

The snapshot from `/api/history` has these fields:
- `symbol`, `name`, `assetClass`, `decimals`, `source`
- `seq`: the sequence watermark
- `revision`
- `market`: `{state, source, reason, lastDataT}`
- `bars`: `[[t,o,h,l,c,v,'c'|'p']…]`

The response is gzipped when it is larger than 2 KB.

A view response contains:

```json
{
  "id": "O6MQqWWO4Qb6", "symbol": "BTC/USD", "source": "twelvedata", "timeframe": "5m",
  "candle": { "t": 1797157800, "iso": "2026-12-13T10:30:00.000Z", "ohlc": {"o":…,"h":…,"l":…,"c":…}, "status": "confirmed" },
  "boundaries": { "upper": 47816.03, "lower": 47652.05 },
  "verdict": "upper_first", "headline": "Upper reached first — confirmed", "certainty": "confirmed", "basis": "confirmed",
  "coverage": { "present": 5, "expected": 5 }, "decisiveMinute": 1,
  "reason": "Upper boundary reached first, in minute 1.",
  "evidenceRevision": "fc0135de", "dataRevision": 5051,
  "minutes": [{ "t": …, "status": "confirmed", "hitUpper": true, "hitLower": false }, …],
  "generatedAt": "…", "attribution": "Data by Twelve Data (twelvedata.com)"
}
```

**Agreement.** The browser computes `evidenceRevision` from its own data with the same core function. Equal hashes mean the API and the screen used identical minutes (OHLC and status) and identical levels. The "API link" button checks this and reports the result.

## Relay WebSocket `/ws`

Client → server: `{"op":"sub","s":"BTC/USD"}` · `{"op":"unsub","s":…}` · `{"op":"ping"}`

The connection limits are:
- 1 KB per message
- 30 messages per 10 s
- 4 subscriptions per socket
- 6 sockets per IP

Server → client:

| Message | Meaning |
|---|---|
| `{type:'hello', symbols, attribution}` | Sent on connect |
| `{type:'tick', s, t, p, q}` | Live price. `q` is the relay sequence, monotonic per symbol |
| `{type:'bars', s, rev, bars:[[t,o,h,l,c,v,'c']]}` | Provider-confirmed minutes |
| `{type:'status', s, market, upstream, lastTickAt, lastConfirmAt, confirmations, error}` | Sent on change and every 20 s |
| `{type:'error', code}` / `{type:'pong', t}` | |

**Client protocol:**
1. Subscribe.
2. Buffer ticks.
3. Fetch the snapshot.
4. Apply the buffered ticks with `q > seq`.
5. On reconnect, fetch `since = lastBar − 900` and upsert.

## Browser agent interface: `window.tracebar` (read-only)

```js
tracebar.version      // 1
tracebar.inspect()    // deep-frozen ChartSnapshot + {source, mode}
tracebar.analysis()   // {headline, verdict, certainty, basis, decisiveMinute, coverage, reason, evidenceRevision} | null
tracebar.pins()       // [{parentT, upper, lower, then, now, conclusionChanged, ohlcChanged, summary}]
```

The object is frozen and non-configurable, and every result is a new deep-frozen copy. Nothing returned refers to live state.

### Snapshot contract (`inspect()` version 2)

| Field | Meaning |
|---|---|
| `visible.missingMinutes` | Absent 1m minutes in view that closed more than 90 s ago. `from` and `to` are the open times of the first and last absent minute, inclusive, so `{from: T, to: T, minutes: 1}` is one minute. |
| `visible.pendingMinutes` | Absent minutes that closed less than 90 s ago. This is provider delay, not (yet) missing data. |
| `visible.formingMinute` | Open time of the current, unfinished minute. |
| `visible.sessionBreaks` | Collapsed closed sessions in view. These are never counted as missing data. |
| `counters.gapsDetected` / `gapsRepaired` | Lifetime incident counters for the series: gaps found and repaired after reconnects. They do not count the minutes currently in view. |
| `lastBar.observations` | For a provisional (live) bar, the number of price observations it was built from. It is **not** exchange volume. |
| `lastBar.providerVolume` | For a confirmed bar, the volume as reported by the provider. |

`tracebar.pins()` returns each pin's frozen question (`symbol`, `mode`, `interval`, `parentIso`, `pinnedLevels`), then and now (`verdict`, `certainty`, `reason`, `evidenceRevision`), `conclusionChanged`, `resolvedByClose`, `ohlcChanged` and `childChanges`.

Market status `source` is one of:
- `provider`: Twelve Data's session flag.
- `schedule`: the US equity session, or 24/7 crypto.
- `quotes`: FX with no fresh provider flag. Fresh quotes alone are reported as "session unverified", never as "open".

