# 90-second demo

**Setup:** open https://d361wosi1w89vj.cloudfront.net on a laptop at full screen. Have it already loaded on BTC/USD 1m, with the pill showing **live**.

| Time | Do | Say |
|---|---|---|
| 0:00 | The page is already up. Drag to pan, then wheel-zoom on a candle | "Tracebar is a candlestick library written from scratch in TypeScript on Canvas. No chart libraries, no framework. This is real BTC/USD from Twelve Data, streaming through a small relay that keeps the API key on the server." |
| 0:12 | Point at a hollow dashed candle at the live edge, then a solid one | "Hollow dashed candles are live minutes we built from ticks. Solid ones have been confirmed by the provider. Every candle tells you which it is." |
| 0:20 | Click **AAPL** | "Stocks are closed today. You get real history, an accurate *market closed* status, and nights and weekends folded away rather than shown as missing data." |
| 0:28 | Click **BTC/USD**, then **Analyse the latest 5m candle** in the side panel | "Here's the first feature. A 5m candle shows its high and low, but not which came first. Tracebar reads the five 1m candles inside and answers: *upper reached first, confirmed, in minute 1*." |
| 0:40 | Drag the ▲ line down into another minute's range | "Move a level and the answer updates. If both levels fall in the same minute, it says *ambiguous ordering*, because a 1m candle doesn't record the order. No guessing." |
| 0:50 | Click **Recovery demo** (header) | "The second feature is about data that changes under you. This story is scripted and clearly labeled simulated." |
| 0:53 | Step 1 → **Reconnect** | "The connection dropped in minute 2, so the answer is *insufficient evidence*. Pinned." |
| 0:58 | Step 2 → **Provider confirms** | "Late ticks arrive, minus a dip that got lost. It says *upper observed first, provisional*. It is not presented as fact." |
| 1:05 | Step 3. Point at the **Then / Now** tab | "The provider confirms minute 2, and the dip is real. Now it's *lower reached first, confirmed*. Look at the candle: its OHLC is identical. A normal chart shows no change at all. Then / Now shows exactly what changed and why." |
| 1:15 | Open the **API** tab, or click **API link** on a real candle | "Agents get the same answer. `GET /api/views/:id` recomputes on the server with the same core code and returns the same evidence revision as the screen." |
| 1:22 | Open **Data**: counters and receive→draw latency | "Duplicates, out-of-order ticks, gaps repaired, frame time p95, receive-to-draw latency, all live. And `destroy()` cleans up everything. We test it with 100 create/destroy cycles." |
| 1:30 | End | |

**If the live feed is down:** the header shows *provider unavailable*, and a banner offers Retry or the Reliability Lab. Run the Recovery demo, which needs no network.
