# How Tracebar compares

Tracebar is not trying to replace a full charting platform. It does a few things those tools do not, and it does the core chart mechanics well enough to carry them. The claims below come from public documentation and issue trackers reviewed on 2026-12-13. "Not found" means we did not find it, not that it cannot exist.

| Capability | TradingView (app) | Lightweight Charts | Highcharts Stock | ECharts | uPlot | **Tracebar** |
|---|---|---|---|---|---|---|
| Which level was reached first inside a candle, for arbitrary user-drawn levels | Only in strategy backtests. Its Bar Magnifier (paid tiers) uses lower-timeframe data for fills, and otherwise assumes an OHLC path | No | No | No | No | **Yes**, using the 1m children, with *ambiguous* and *insufficient evidence* states |
| Distinguish live (tick-built) vs provider-confirmed candles | No visual distinction found | No | No | No | No | **Yes**, on every candle and in every answer |
| Show that a conclusion changed after late or corrected data, even with identical OHLC | Repainting is documented as a caveat, with no before/after view | No | No | No | No | **Yes**: Then / Now pins with `silentChange` |
| Missing data visible on the time axis | Index-based axis, so gaps are collapsed | Index-based | Optional `gapSize` breaks | Category or time | Time-based | Time-based. Gaps shaded; closed sessions collapsed |
| Out-of-order bar insertion | n/a | `update()` historically could not insert bars older than the last one (discussion #1341, partial fix #2194) | `addPoint`, re-sorted | `setOption` re-processes the series (issue #16838: ≥400 ms per update at 13k rows) | Arrays are replaced | Binary-search upsert, about 0.6 µs |
| Duplicate and out-of-order ticks | n/a | Caller's job | Caller's job | Caller's job | Caller's job | Idempotent by `(ts, seq)`; confirmed beats provisional |
| Agent-readable view API with a revision | Widget and chart state APIs | No | No | No | No | `inspect()`, `/api/views/:id` with `evidenceRevision` |

Tracebar's own bundle: about 41 KB minified for the library (core + DOM chart), with zero runtime dependencies. Other libraries' sizes vary by version and are not compared here.

## What Tracebar does *not* have (deliberately)

- Drawing tools, indicators, multiple panes, a symbol search UI, or a volume pane.
- Tick-level replay. Twelve Data's stream has no trade IDs and its timestamps are minute-truncated, so tick-level claims would be dishonest.
- A local market-holiday calendar. The provider's `is_market_open` flag is used instead.

## The prior art closest to the signature feature

- **TradingView Bar Magnifier.** It applies lower-timeframe data to *strategy fills* on paid tiers. It is not a user tool for arbitrary levels, and it has no explicit unknown or ambiguous state.
- **The public Pine script "Intrabar Ambiguity: Which Hit First, Stop or Target?"** It walks lower-timeframe bars for a strategy's ATR-based stop and target, and outputs resolved, unresolved or no-data. It has no user-drawn levels, no missing-minute → unknown rule, and no before/after view when data changes.
- **TradingView Charting Library.** It can reset and redraw revised history (`resetData`), but it does not show what changed.
