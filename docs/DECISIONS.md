# Decisions

Each entry lists the choice, the reason for it, the alternatives I rejected, and the trade-off I accepted.

## Product

**1. Build two analytical features rather than many visual ones.**
- *Why:* The brief asks for capabilities that are "missing or awkward" in existing tools. Intrabar order and late data are genuinely missing:
  - TradingView's strategy emulator assumes an OHLC path unless the paid Bar Magnifier is enabled.
  - No mainstream chart shows that a candle's *meaning* changed after a correction.
- *Rejected:* These were scored in a blind review of six concepts (research notes, not shipped):
  - Session-aligned multi-asset overlay: weak demand, plus holiday and currency correctness risk.
  - Pixel-column wick preservation: a well-established technique.
  - "Catch-up strip": weak differentiation.
  - "Feed Lab": strong engineering, weak user value. It became the Reliability Lab.

**2. Refuse to guess.**
- *Why:* When both levels sit in one 1m candle, the order is not recorded, and a heuristic answer is how traders get misled. Tracebar returns **Ambiguous ordering**. When a minute is missing before any touch, the answer is **Insufficient evidence**, and that takes precedence over later hits.
- *Trade-off:* Answers are sometimes less satisfying.

**3. Never present provisional data as fact.**
- *Why:* Live minutes are built from a price stream that can drop ticks. Any answer that rests on such a minute is labeled **observed first — provisional**. Only provider-confirmed minutes give **reached first — confirmed**.

**4. Then / Now compares conclusions, not candles.**
- *Why:* The key case is a conclusion that changes while the 5m OHLC stays identical. A candle diff would show nothing. `comparePin` re-runs the analysis and reports `silentChange`.

## Data

**5. 1m is the single source of truth, and 5m is derived.**
- *Rejected:* a separate 5m feed, which can disagree with 1m and breaks drill-down.
- *Trade-off:* 5m is limited by how far back the 1m history goes (5,000 minutes per symbol on the Basic plan).

**6. Idempotent ticks, not exactly-once delivery.**
- *Why:* Twelve Data price events have no trade ID and minute-truncated timestamps, so exactly-once delivery cannot be promised.
- *Instead:*
  - High and low are order-independent.
  - Open and close are chosen by `(timestamp, relay sequence)`.
  - Exact replays are dropped.
  - A confirmed bar always replaces the tick-built one.
- *Honest limit:* two genuinely identical provider ticks are indistinguishable from a duplicate. High, low, open and close are unaffected. Only the tick count can be off.

**7. Confirm by polling, on a credit budget.**
- *Why:* The plan has 800 credits a day and 8 a minute. Polling only for watched, open markets keeps the live demo inside the budget for a full day:
  - every 60 s while recent minutes have gaps, otherwise 2 min, then 5 min, then a pause near the floor
  - only closed minutes accepted
- *Rejected:* polling every minute for every symbol, which would run out of credits in hours.

**8. Time-based x axis with collapsible sessions.**
- *Why:* An index-based axis, like TradingView's or Lightweight Charts', silently hides missing data. Tracebar's axis shows gaps for 24/7 crypto and collapses long gaps (nights and weekends) for stocks, ETFs and FX into a dashed separator.
- *Tried first:* a pure time axis. It wasted most of the screen on closed hours for AAPL and SPY, and shaded them as "missing", which was wrong. I replaced it with virtual-time breaks.

## Engineering

**9. Canvas 2D, two layers, dirty flags, `Path2D` batching.**
- *Why:* It is simple and fast enough (see BENCHMARKS.md). Pointer movement redraws only the overlay.
- *Rejected:* WebGL, which is overkill below about 50k visible bars, and SVG/DOM, which is too slow at 20k candles.

**10. Device-pixel candle layout.**
- *Why:* With CSS-pixel layout, at DPR 1.25 or 1.5, wicks blurred across two pixels. Laying out in device pixels with odd/even width matching keeps wicks crisp and centred.

**11. Pointer Events for mouse, touch and pen.**
- *Why:* One code path. Pinch is computed from two active pointers. Level lines get a 2.5× larger hit target on touch. `touch-action: none` applies only to the chart.

**12. `destroy()` uses one `AbortController` for every listener.**
- *Why:* It can't miss a listener. It also cancels the `requestAnimationFrame`, disconnects the `ResizeObserver`, unsubscribes from the series and removes the DOM. The benchmark page runs 100 create/destroy cycles and checks that no canvases are left behind.

**13. A small Node relay instead of calling Twelve Data from the browser.**
- *Why:*
  - It keeps the key server-side.
  - It shares the single allowed upstream WebSocket between all viewers.
  - It enforces the credit budget.
  - It gives every client the same sequence-numbered stream, so snapshot plus live delta has no gaps or doubles.
- *Rejected:* Serverless (Lambda + API Gateway WebSockets), because it cannot hold a long-lived upstream socket.

**14. Deployment: one EC2 t4g.micro behind CloudFront.**
- *Why:* HTTPS and WebSocket support on a `cloudfront.net` domain, with no domain, certificate or load balancer to manage. The origin accepts traffic only from CloudFront's prefix list, and there is no SSH (SSM only).
- *Cost:* about USD 10 a month. `deploy/teardown.sh` removes everything.
- *Rejected:*
  - App Runner: it doesn't support WebSockets.
  - ALB: about USD 16 a month for one target.
  - Lightsail containers: less control over the upstream socket lifecycle.

**15. An agent API that is read-only by design.**
- *Why:* The organizer evaluates data hygiene.
  - `window.tracebar` is frozen and returns deep-frozen copies of summaries.
  - No series, store or chart instance is reachable.
- *The HTTP view API:*
  - `POST /api/views` stores only a *definition*: symbol, candle, levels.
  - `GET /api/views/:id` recomputes on server data with the same core code.
  - Both sides publish the `evidenceRevision` hash, so "the API and the screen agree" can be checked.

**16. Only data can change a conclusion.**
- *Why:* An early version raised "conclusion changed" when a pinned *pending* candle simply closed, which is a false alarm on the headline feature. `comparePin` now needs at least one changed minute for `verdictChanged` and `silentChange`. A clock-only change is reported as `resolved`.

**17. Trust only the last X-Forwarded-For entry.**
- *Why:* CloudFront appends the viewer address to whatever header the client sent. The origin accepts only CloudFront's prefix list, so the last entry is the only trustworthy one. The first entry, which the earlier code used, let a client bypass the per-IP limits.

## Things that did not work, or were cut

- **Showing the outage while the connection is down.** I tried drawing the gap as it formed. It was confusing because the gap usually becomes a confirmed minute within seconds. The chart now shades only gaps that persist after repair.
- **Keeping the visible time span on a timeframe switch** (multiplying bar spacing by 5). Switching to 5m left about 10 fat candles on screen. Keeping bar spacing (TradingView's behaviour) reads better.
- **Using the `/quote` endpoint for market status on every request.** It costs one credit per call. The relay now combines the exchange schedule (America/New_York for US equities), data freshness, and the provider's `is_market_open` flag at most every 30 minutes per watched symbol.
- **US market holidays** are not modelled locally. The provider flag corrects the status within 30 minutes.
