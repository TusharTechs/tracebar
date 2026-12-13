# Technical Q&A

**How do you handle duplicates without trade IDs?**
Every tick write is idempotent:
- High and low are min/max, so the order doesn't matter.
- Open and close are chosen by `(timestamp, relay sequence)`.
- An exact replay (same relay `seq`, or same `(ts, price)` with no seq) is dropped.
- Provider-confirmed minutes then replace tick-built ones, which fixes any residual error.

We cannot tell two genuinely identical provider ticks from a duplicate. That affects only the tick count, not OHLC.

**Out-of-order updates?**
- Bars are inserted with a binary-search upsert, never a blind append.
- Ticks for an earlier minute update that minute.
- Ticks for a minute that is already confirmed are ignored and counted.
- 5m bars are recomputed incrementally for the touched bucket only.

**Reconnects and missing intervals?**
- Relay ↔ Twelve Data: heartbeat every 10 s, a 35 s silence watchdog, and exponential backoff with full jitter (capped at 30 s), then resubscribe.
- Browser ↔ relay: the same backoff. On reconnect the browser re-fetches the last 15 minutes plus everything since, and upserts. The sequence watermark prevents double-applying ticks.
- Lab mode: the `FeedController` finds holes with `BarStore.gaps()` after a reconnect and backfills from the provider.
- The Data tab shows *gaps detected / repaired*.

**Why is the time axis time-based instead of index-based?**
So missing data is visible. For markets with sessions, gaps longer than a threshold are collapsed into a dashed separator, so the stock chart doesn't waste screen space on nights.

**How do you know 1m and 5m agree?**
They are the same data. 5m is derived from 1m, and a test checks that the incremental 5m equals a full rebuild.

**What does "provisional" mean exactly?**
A minute built from live ticks that the provider has not yet confirmed. A Which-Came-First answer is *confirmed* only if every minute up to and including the deciding one is confirmed.

**Why "insufficient evidence" instead of using the 5m high/low?**
The 5m high and low tell you both levels were reached, not in which order. If a minute is missing before the first observed touch, the true first touch could be in that minute.

**Is this about exchange fills?**
No. It analyses candle data from one provider. It says nothing about fills, other venues or order queues. The UI says so.

**How does `destroy()` guarantee cleanup?**
- Every DOM listener is registered with one `AbortController` signal, which is aborted.
- The pending `requestAnimationFrame` is cancelled.
- The `ResizeObserver` is disconnected.
- The series subscription is removed.
- The event handlers are cleared.
- The root element is removed.

The browser benchmark runs 100 create/destroy cycles and checks that no canvas remains.

**What can't you protect client-side?**
Anything rendered can be read: prices, candles, the analysis. We protect:
- the API key, which exists only in the relay process, set from SSM on deploy
- the upstream quota, through an allowlist, rate limits, caching and the credit budget
- the internals: no raw series or mutable state is reachable from `window` or the DOM

**How would this port to Flutter?**
`src/core` has no DOM or Node types, which the `tsconfig.core.json` typecheck enforces. The rendering layer maps one to one onto a `CustomPainter`: the `Path2D` batches become `Path`, and the scales are plain arithmetic.

**Why one EC2 instance and not serverless?**
- Twelve Data's Basic plan allows a single WebSocket. One long-lived process shares it with every viewer.
- Lambda can't hold that socket.
- CloudFront provides HTTPS and WebSocket support without a domain or load balancer, and the origin accepts only CloudFront.
- `Restart=always` (systemd) restarts the process.

**What would you do next?**
1. A per-exchange holiday calendar.
2. Second-resolution confirmed data, where a provider has it, to resolve some *ambiguous* cases.
3. Persisting pins server-side, so Then / Now works across devices.
4. A Dart port of `src/core`.
5. Volume and indicators on the same evidence model ("this SMA crossing rests on provisional data").

**What didn't work?**
See docs/DECISIONS.md: pure time axis for stocks, span-preserving timeframe switch, per-request market-status calls, drawing the outage live.
