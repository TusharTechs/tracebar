import { MarketModel, mulberry32, ticksForPath } from './simulator.ts';
import type { BarInput, Tick } from './types.ts';

/**
 * Scripted recovery scenario for the Then/Now demo and tests.
 *
 * A 5m candle forms live from ticks. During minute 2 the live feed drops the
 * ticks of a sharp dip, so the provisional minute-2 bar never reaches the
 * lower boundary. Minute 4 reaches the upper boundary, minute 5 the lower.
 * Provisional verdict: UPPER FIRST (minute 4).
 *
 * After reconciliation the provider's confirmed minute 2 shows the dip.
 * Confirmed verdict: LOWER FIRST (minute 2).
 * The 5m OHLC is identical before and after: the dip in minute 2 is above the
 * candle's low in minute 5, and open/high/close come from other minutes.
 */
export interface RecoveryScenario {
  history: BarInput[];
  bucketT: number;
  upper: number;
  lower: number;
  /** What the live feed delivered (minute 2's dip removed). */
  liveTicks: Tick[];
  /** The provider's confirmed bars for the bucket. */
  confirmed: BarInput[];
  /** Simulated time when the candle has closed and the pin is taken. */
  closeTime: number;
}

export function recoveryScenario(endT: number, seed = 7): RecoveryScenario {
  const bucketT = Math.floor(endT / 300) * 300;
  const histStart = bucketT - 600 * 60;
  const model = new MarketModel({ seed, startT: histStart, startPrice: 42_000 });
  const history = model.history(histStart, bucketT - 60);
  const P = history[history.length - 1]?.c ?? 42_000;
  const u = Math.round(P * 0.0006 * 100) / 100;
  const r = (x: number) => Math.round(x * 100) / 100;
  const upper = r(P + 3 * u);
  const lower = r(P - 3 * u);

  // Paths per minute (true provider data).
  const truePaths: number[][] = [
    [P, P + 0.8 * u, P - 0.9 * u, P + 0.3 * u],
    [P + 0.3 * u, P - 3.3 * u, P - 0.4 * u, P + 0.5 * u], // dip below lower
    [P + 0.5 * u, P + 1.6 * u, P - 0.2 * u, P + 1.2 * u],
    [P + 1.2 * u, P + 3.4 * u, P + 0.9 * u, P + 1.0 * u], // reaches upper
    [P + 1.0 * u, P - 3.6 * u, P - 2.0 * u], // reaches lower, sets candle low
  ].map((p) => p.map(r));

  const rng = mulberry32(seed * 31 + 1);
  const liveTicks: Tick[] = [];
  const confirmed: BarInput[] = [];
  truePaths.forEach((path, i) => {
    const t = bucketT + i * 60;
    const ticks = ticksForPath(t, path, 60, rng);
    confirmed.push({
      t,
      o: ticks[0]!.price,
      h: Math.max(...ticks.map((k) => k.price)),
      l: Math.min(...ticks.map((k) => k.price)),
      c: ticks[ticks.length - 1]!.price,
      v: ticks.length,
    });
    if (i === 1) {
      // Live feed drops every tick below P - 1.2u (the dip).
      liveTicks.push(...ticks.filter((k) => k.price > P - 1.2 * u));
    } else {
      liveTicks.push(...ticks);
    }
  });

  return { history, bucketT, upper, lower, liveTicks, confirmed, closeTime: bucketT + 300 + 2 };
}
