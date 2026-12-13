import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarStore } from '../src/core/store.ts';
import { MarketSeries } from '../src/core/series.ts';
import { whichCameFirst } from '../src/core/firstTouch.ts';
import type { Bar } from '../src/core/types.ts';
import { createPin, comparePin } from '../src/core/pin.ts';
import { MarketModel, SimFeed, ROUGH } from '../src/core/simulator.ts';
import { FeedController } from '../src/core/engine.ts';
import { recoveryScenario } from '../src/core/fixtures.ts';
import { TimeScale, niceTicks } from '../src/core/scale.ts';

const T0 = 1_765_600_000 - (1_765_600_000 % 300); // 5m aligned

const bar = (t: number, o: number, h: number, l: number, c: number, status: Bar['status'] = 'confirmed'): Bar => ({ t, o, h, l, c, v: 1, status, rev: 1 });

test('store: out-of-order insert keeps sorted order', () => {
  const s = new BarStore(60);
  for (const k of [3, 1, 4, 0, 2]) s.upsert({ t: T0 + k * 60, o: 1, h: 2, l: 0.5, c: 1.5 }, 'confirmed');
  assert.deepEqual(s.all().map((b) => (b.t - T0) / 60), [0, 1, 2, 3, 4]);
});

test('store: duplicate is detected and does not bump revision', () => {
  const s = new BarStore(60);
  assert.equal(s.upsert({ t: T0, o: 1, h: 2, l: 0.5, c: 1.5 }, 'confirmed'), 'inserted');
  const rev = s.revision;
  assert.equal(s.upsert({ t: T0, o: 1, h: 2, l: 0.5, c: 1.5 }, 'confirmed'), 'duplicate');
  assert.equal(s.revision, rev);
});

test('store: provisional never overwrites confirmed; confirmed replaces provisional', () => {
  const s = new BarStore(60);
  s.upsert({ t: T0, o: 1, h: 2, l: 0.5, c: 1.5 }, 'provisional');
  assert.equal(s.upsert({ t: T0, o: 1, h: 3, l: 0.5, c: 1.5 }, 'confirmed'), 'updated');
  assert.equal(s.upsert({ t: T0, o: 1, h: 9, l: 0.5, c: 1.5 }, 'provisional'), 'ignored-confirmed');
  assert.equal(s.get(T0)?.h, 3);
});

test('store: rejects invalid bars and misaligned times', () => {
  const s = new BarStore(60);
  assert.equal(s.upsert({ t: T0, o: 1, h: 0.5, l: 2, c: 1 }, 'confirmed'), 'invalid');
  assert.equal(s.upsert({ t: T0 + 7, o: 1, h: 2, l: 0.5, c: 1 }, 'confirmed'), 'invalid');
  assert.equal(s.upsert({ t: T0, o: NaN, h: 2, l: 0.5, c: 1 }, 'confirmed'), 'invalid');
});

test('store: bounded capacity evicts oldest', () => {
  const s = new BarStore(60, 100);
  for (let k = 0; k < 250; k++) s.upsert({ t: T0 + k * 60, o: 1, h: 1, l: 1, c: 1 }, 'confirmed');
  assert.ok(s.size >= 100 && s.size <= 105, `size ${s.size}`);
  assert.equal(s.last()?.t, T0 + 249 * 60);
  assert.ok((s.first()?.t as number) >= T0 + 145 * 60);
  assert.equal(s.upsert({ t: T0, o: 1, h: 1, l: 1, c: 1 }, 'confirmed'), 'ignored-expired');
});

test('store: gaps are reported', () => {
  const s = new BarStore(60);
  for (const k of [0, 1, 4, 5, 9]) s.upsert({ t: T0 + k * 60, o: 1, h: 1, l: 1, c: 1 }, 'confirmed');
  assert.deepEqual(
    s.gaps().map((g) => [(g.from - T0) / 60, (g.to - T0) / 60]),
    [[2, 3], [6, 8]],
  );
});

test('series: ticks are order-independent and duplicate-safe', () => {
  const ticks = [
    { ts: T0 + 1, price: 100 },
    { ts: T0 + 10, price: 103 },
    { ts: T0 + 20, price: 98 },
    { ts: T0 + 59, price: 101 },
  ];
  const a = new MarketSeries('X');
  for (const t of ticks) a.applyTick(t);
  const b = new MarketSeries('X');
  for (const t of [ticks[3]!, ticks[1]!, ticks[0]!, ticks[1]!, ticks[2]!, ticks[3]!]) b.applyTick(t);
  const ba = a.m1.get(T0)!;
  const bb = b.m1.get(T0)!;
  assert.deepEqual([ba.o, ba.h, ba.l, ba.c], [100, 103, 98, 101]);
  assert.deepEqual([bb.o, bb.h, bb.l, bb.c], [100, 103, 98, 101]);
  assert.equal(b.counters.duplicateTicks, 2);
  assert.ok(b.counters.outOfOrderTicks >= 2);
  assert.equal(ba.status, 'provisional');
});

test('series: late ticks for a confirmed minute are ignored', () => {
  const s = new MarketSeries('X');
  s.applyConfirmed({ t: T0, o: 1, h: 2, l: 0.5, c: 1.5 });
  assert.equal(s.applyTick({ ts: T0 + 5, price: 50 }), 'late-ignored');
  assert.equal(s.m1.get(T0)?.h, 2);
});

test('series: 5m aggregation matches children and flags incompleteness', () => {
  const s = new MarketSeries('X');
  s.setHistory([
    { t: T0, o: 10, h: 12, l: 9, c: 11 },
    { t: T0 + 60, o: 11, h: 15, l: 10, c: 14 },
    { t: T0 + 180, o: 14, h: 14, l: 7, c: 8 },
    { t: T0 + 240, o: 8, h: 9, l: 8, c: 9 },
  ]);
  const a = s.agg(300).get(T0)!;
  assert.deepEqual([a.o, a.h, a.l, a.c], [10, 15, 7, 9]);
  assert.equal(a.present, 4);
  assert.equal(a.status, 'provisional');
  s.applyConfirmed({ t: T0 + 120, o: 14, h: 14.5, l: 13, c: 14 });
  const b = s.agg(300).get(T0)!;
  assert.equal(b.present, 5);
  assert.equal(b.status, 'confirmed');
  // incremental result equals full rebuild
  s.agg(300).rebuild();
  assert.deepEqual({ ...s.agg(300).get(T0)!, rev: 0 }, { ...b, rev: 0 });
});

// ---- Which Came First ----
const wcf = (children: (Bar | undefined)[], upper = 110, lower = 90, closed = true) =>
  whichCameFirst({ parentT: T0, childInterval: 60, children, upper, lower, closed });

test('wcf: upper first', () => {
  const r = wcf([bar(T0, 100, 105, 95, 100), bar(T0 + 60, 100, 111, 99, 108), bar(T0 + 120, 108, 108, 85, 86), bar(T0 + 180, 86, 90, 85, 88), bar(T0 + 240, 88, 92, 87, 90)]);
  assert.equal(r.verdict, 'upper_first');
  assert.equal(r.decisiveIndex, 1);
  assert.equal(r.basis, 'confirmed');
});

test('wcf: lower first', () => {
  const r = wcf([bar(T0, 100, 105, 89, 100), bar(T0 + 60, 100, 115, 99, 108), undefined, undefined, undefined]);
  assert.equal(r.verdict, 'lower_first');
  assert.equal(r.decisiveIndex, 0);
});

test('wcf: ambiguous when both in same minute', () => {
  const r = wcf([bar(T0, 100, 105, 95, 100), bar(T0 + 60, 100, 112, 88, 100), bar(T0 + 120, 100, 101, 99, 100), bar(T0 + 180, 100, 101, 99, 100), bar(T0 + 240, 100, 101, 99, 100)]);
  assert.equal(r.verdict, 'ambiguous');
  assert.equal(r.decisiveIndex, 1);
});

test('wcf: unknown when a minute is missing before any hit (unknown wins)', () => {
  const r = wcf([bar(T0, 100, 105, 95, 100), undefined, bar(T0 + 120, 100, 112, 99, 111), bar(T0 + 180, 100, 101, 80, 100), bar(T0 + 240, 100, 101, 99, 100)]);
  assert.equal(r.verdict, 'unknown');
  assert.equal(r.decisiveIndex, 1);
});

test('wcf: missing minute AFTER the decisive hit does not matter', () => {
  const r = wcf([bar(T0, 100, 111, 95, 100), undefined, undefined, undefined, undefined]);
  assert.equal(r.verdict, 'upper_first');
});

test('wcf: touch is inclusive (>= upper, <= lower)', () => {
  const r = wcf([bar(T0, 100, 110, 95, 100), bar(T0 + 60, 100, 101, 90, 100), bar(T0 + 120, 100, 101, 99, 100), bar(T0 + 180, 100, 101, 99, 100), bar(T0 + 240, 100, 101, 99, 100)]);
  assert.equal(r.verdict, 'upper_first');
});

test('wcf: neither only when closed and complete; otherwise pending', () => {
  const full = [0, 1, 2, 3, 4].map((k) => bar(T0 + k * 60, 100, 101, 99, 100));
  assert.equal(wcf(full).verdict, 'neither');
  assert.equal(wcf(full, 110, 90, false).verdict, 'pending');
  assert.equal(wcf([...full.slice(0, 4), undefined]).verdict, 'unknown');
  assert.equal(wcf([...full.slice(0, 3), undefined, undefined], 110, 90, false).verdict, 'pending');
});

test('wcf: provisional evidence is labeled', () => {
  const r = wcf([bar(T0, 100, 105, 95, 100, 'provisional'), bar(T0 + 60, 100, 111, 99, 108)]);
  assert.equal(r.basis, 'provisional');
});

test('wcf: invalid boundaries', () => {
  assert.equal(wcf([bar(T0, 100, 105, 95, 100)], 90, 110).verdict, 'invalid');
});

// ---- Then / Now ----
test('then/now: recovery scenario flips conclusion with identical OHLC', () => {
  const sc = recoveryScenario(T0 + 10_000);
  const s = new MarketSeries('SIM');
  s.setHistory(sc.history);
  for (const t of sc.liveTicks) s.applyTick(t);
  const pin = createPin(s, sc.bucketT, 300, sc.upper, sc.lower, sc.closeTime);
  assert.equal(pin.result.verdict, 'upper_first');
  assert.equal(pin.result.basis, 'provisional');
  for (const b of sc.confirmed) s.applyConfirmed(b);
  const cmp = comparePin(s, pin, sc.closeTime + 10);
  assert.equal(cmp.now.result.verdict, 'lower_first');
  assert.equal(cmp.now.result.basis, 'confirmed');
  assert.equal(cmp.parentOhlcChanged, false);
  assert.equal(cmp.silentChange, true);
  assert.equal(cmp.childChanges[1], 'revised');
  assert.match(cmp.summary, /OHLC is identical/);
});

test('then/now: missing minute arrives late => unknown resolves', () => {
  const s = new MarketSeries('X');
  s.setHistory([bar(T0, 100, 105, 95, 100), bar(T0 + 120, 100, 112, 99, 111), bar(T0 + 180, 100, 101, 80, 100), bar(T0 + 240, 100, 101, 99, 100)]);
  const pin = createPin(s, T0, 300, 110, 90, T0 + 400);
  assert.equal(pin.result.verdict, 'unknown');
  s.applyConfirmed({ t: T0 + 60, o: 100, h: 104, l: 89, c: 100 });
  const cmp = comparePin(s, pin, T0 + 500);
  assert.equal(cmp.now.result.verdict, 'lower_first');
  assert.equal(cmp.childChanges[1], 'added');
  assert.equal(cmp.parentOhlcChanged, false); // low 80 still from minute 4
  assert.equal(cmp.silentChange, true);
});

// ---- Simulator + feed ----
test('simulator: deterministic for the same seed', () => {
  const a = new MarketModel({ seed: 42, startT: T0 });
  const b = new MarketModel({ seed: 42, startT: T0 });
  assert.deepEqual(a.history(T0, T0 + 3600), b.history(T0, T0 + 3600));
  const c = new MarketModel({ seed: 43, startT: T0 });
  assert.notDeepEqual(a.history(T0, T0 + 600), c.history(T0, T0 + 600));
});

test('simulator: confirmed bars equal OHLC of the truth ticks', () => {
  const m = new MarketModel({ seed: 5, startT: T0 });
  const b = m.bar(T0 + 120)!;
  const ticks = m.ticks(T0 + 120);
  assert.equal(b.o, ticks[0]!.price);
  assert.equal(b.c, ticks[ticks.length - 1]!.price);
  assert.equal(b.h, Math.max(...ticks.map((t) => t.price)));
});

test('feed: damaged stream + disconnect converges to truth after repair', async () => {
  const model = new MarketModel({ seed: 11, startT: T0 - 3600 });
  const series = new MarketSeries('SIM');
  const provider = { history: async (f: number, t: number) => model.history(f, t) };
  const ctl = new FeedController(series, provider);
  await ctl.loadHistory(T0 - 3600, T0 - 60, T0);
  let reconnect: Promise<void> | null = null;
  const feed = new SimFeed(model, T0, {
    tick: (t) => ctl.tick(t),
    confirm: (b) => ctl.confirm(b),
    status: (s) => {
      if (s === 'disconnected') ctl.disconnected(feed.time);
      else reconnect = ctl.reconnected(feed.time);
    },
  }, ROUGH);
  feed.advance(T0 + 600);
  feed.disconnect(150);
  feed.advance(T0 + 1200);
  if (reconnect) await reconnect;
  await ctl.repair(T0 + 1200, T0);
  const truth = model.history(T0 - 3600, T0 + 1200 - 120);
  for (const tb of truth) {
    const b = series.m1.get(tb.t);
    assert.ok(b, `missing ${tb.t}`);
    assert.equal(b.status, 'confirmed');
    assert.deepEqual([b.o, b.h, b.l, b.c], [tb.o, tb.h, tb.l, tb.c]);
  }
  assert.ok(series.counters.duplicateTicks > 0);
  assert.ok(series.counters.outOfOrderTicks > 0);
  assert.ok(series.counters.reconnects === 1);
});

// ---- Scales ----
test('scale: zoom keeps anchor time fixed; x<->t roundtrip', () => {
  const s = new TimeScale();
  s.width = 1000;
  s.rightT = T0;
  const t = s.xToTime(400);
  s.zoom(2, 400);
  assert.ok(Math.abs(s.xToTime(400) - t) < 1e-6);
  assert.ok(Math.abs(s.timeToX(s.xToTime(123)) - 123) < 1e-6);
});

test('scale: nice ticks', () => {
  const { step, ticks } = niceTicks(0, 100, 5);
  assert.equal(step, 20);
  assert.deepEqual(ticks, [0, 20, 40, 60, 80, 100]);
});

test('scale: collapsed breaks map real<->virtual and skip closed time', () => {
  const s = new TimeScale();
  s.width = 1000;
  s.setBreaks([{ from: T0 + 600, to: T0 + 3600 }]);
  assert.equal(s.virt(T0 + 300), T0 + 300);
  assert.equal(s.virt(T0 + 3600), T0 + 600); // first bar after the break sits right after the last before it
  assert.equal(s.virt(T0 + 4000), T0 + 1000);
  assert.equal(s.real(s.virt(T0 + 4000)), T0 + 4000);
  s.followLatest(T0 + 3600, 0);
  // the bar before the break is exactly one bar to the left of the bar after it
  assert.ok(Math.abs(s.barX(T0 + 3600) - s.barX(T0 + 540) - s.spacing) < 1e-9);
});

test('recovery scenario: missing minute 2 => insufficient; narrow levels => ambiguous', () => {
  const sc = recoveryScenario(T0 + 10_000);
  const s = new MarketSeries('SIM');
  s.setHistory(sc.history);
  for (const t of sc.liveTicks) if (!(t.ts >= sc.bucketT + 60 && t.ts < sc.bucketT + 120)) s.applyTick(t);
  const p1 = createPin(s, sc.bucketT, 300, sc.upper, sc.lower, sc.closeTime);
  assert.equal(p1.result.verdict, 'unknown');
  assert.equal(p1.result.certainty, 'insufficient');
  for (const b of sc.confirmed) s.applyConfirmed(b);
  const m1 = s.m1.get(sc.bucketT)!;
  const r = m1.h - m1.l;
  const p2 = createPin(s, sc.bucketT, 300, m1.h - r * 0.1, m1.l + r * 0.1, sc.closeTime + 30);
  assert.equal(p2.result.verdict, 'ambiguous');
  assert.equal(p2.result.certainty, 'ambiguous');
  assert.equal(comparePin(s, p1, sc.closeTime + 30).now.result.certainty, 'confirmed');
});

test('series: a tick arriving after its minute was pruned only widens high/low', () => {
  const s = new MarketSeries('X');
  s.applyTick({ ts: T0 + 1, price: 10 });
  s.applyTick({ ts: T0 + 50, price: 12 });
  for (let k = 1; k <= 40; k++) s.applyTick({ ts: T0 + k * 60 + 5, price: 11 });
  s.applyTick({ ts: T0 + 30, price: 9 }); // very late, mid-minute
  const b = s.m1.get(T0)!;
  assert.equal(b.o, 10);
  assert.equal(b.c, 12);
  assert.equal(b.l, 9);
});

test('series: equal-timestamp ticks are ordered by relay seq, not arrival', () => {
  const s = new MarketSeries('X');
  s.applyTick({ ts: T0, price: 100, seq: 1 });
  s.applyTick({ ts: T0, price: 102, seq: 3 });
  s.applyTick({ ts: T0, price: 101, seq: 2 }); // late arrival, earlier seq
  s.applyTick({ ts: T0, price: 99, seq: 0 }); // even earlier: becomes the open
  const b = s.m1.get(T0)!;
  assert.equal(b.c, 102);
  assert.equal(b.o, 99);
});

test('aggregation: oldest bucket is recomputed after capacity eviction', () => {
  const s = new MarketSeries('X', 100);
  s.agg(300);
  for (let k = 0; k < 140; k++) s.applyConfirmed({ t: T0 + k * 60, o: 100 + k, h: 101 + k, l: 99 + k, c: 100 + k });
  const fresh = new MarketSeries('Y', 1000);
  for (const b of s.m1.all()) fresh.applyConfirmed(b);
  assert.deepEqual(
    s.agg(300).all().map((b) => [b.t, b.o, b.present, b.openUnknown]),
    fresh.agg(300).all().map((b) => [b.t, b.o, b.present, b.openUnknown]),
  );
});

test('then/now: a pending pin that closes with no new data is "resolved", not "changed"', () => {
  const s = new MarketSeries('X');
  const P = T0 + 3000 * 60 - ((T0 + 3000 * 60) % 300);
  for (let k = 0; k < 5; k++) s.applyConfirmed({ t: P + k * 60, o: 100, h: 100.5, l: 99.5, c: 100 });
  const pin = createPin(s, P, 300, 110, 90, P + 200);
  assert.equal(pin.result.verdict, 'pending');
  const cmp = comparePin(s, pin, P + 400);
  assert.equal(cmp.now.result.verdict, 'neither');
  assert.equal(cmp.verdictChanged, false);
  assert.equal(cmp.silentChange, false);
  assert.equal(cmp.resolved, true);
  assert.throws(() => comparePin(new MarketSeries('Z'), pin, P + 400));
});

test('whichCameFirst wording: never asserts what live samples cannot show', () => {
  const P = 1_700_000_100 - (1_700_000_100 % 300);
  const mk = (h: number, l: number, status: 'confirmed' | 'provisional', k: number) => ({ t: P + k * 60, o: (h + l) / 2, h, l, c: (h + l) / 2, v: 1, status, rev: 1 });
  const run = (children: (ReturnType<typeof mk> | undefined)[], upper = 110, lower = 90, closed = true) =>
    whichCameFirst({ parentT: P, childInterval: 60, children, upper, lower, closed });

  // missing prefix -> insufficient evidence
  let r = run([undefined, mk(111, 95, 'confirmed', 1), mk(100, 100, 'confirmed', 2), mk(100, 100, 'confirmed', 3), mk(100, 100, 'confirmed', 4)]);
  assert.equal(r.certainty, 'insufficient');
  assert.equal(r.basis, 'none');
  assert.match(r.explanation, /^Minute 1 is missing\./);

  // provisional prefix -> "observed", and no claim that earlier minutes reached neither
  r = run([mk(100, 95, 'provisional', 0), mk(100, 95, 'provisional', 1), mk(100, 95, 'provisional', 2), mk(111, 95, 'provisional', 3), mk(100, 95, 'provisional', 4)]);
  assert.equal(r.certainty, 'provisional');
  assert.equal(r.explanation, 'First observed upper touch in minute 4. Earlier sampled prices may miss a touch.');
  assert.doesNotMatch(r.explanation, /reached/);

  // confirmed prefix, decisive minute 2, later gap -> still confirmed; singular wording
  r = run([mk(100, 95, 'confirmed', 0), mk(100, 89, 'confirmed', 1), undefined, mk(100, 100, 'confirmed', 3), undefined]);
  assert.equal(r.verdict, 'lower_first');
  assert.equal(r.certainty, 'confirmed');
  assert.equal(r.explanation, 'Minute 1 reached neither level; lower level reached first in minute 2.');
  assert.doesNotMatch(r.explanation, /1–1/);

  // confirmed prefix, provisional decisive minute
  r = run([mk(100, 95, 'confirmed', 0), mk(100, 95, 'confirmed', 1), mk(111, 95, 'provisional', 2), undefined, undefined], 110, 90, false);
  assert.equal(r.certainty, 'provisional');
  assert.match(r.explanation, /^Minutes 1–2 reached neither level \(confirmed\)\. First observed upper touch in minute 3/);

  // both hits in one minute -> ambiguous
  r = run([mk(100, 95, 'confirmed', 0), mk(111, 89, 'confirmed', 1), mk(100, 95, 'confirmed', 2), mk(100, 95, 'confirmed', 3), mk(100, 95, 'confirmed', 4)]);
  assert.equal(r.verdict, 'ambiguous');
  assert.match(r.explanation, /does not record which came first/);

  // neither
  r = run([0, 1, 2, 3, 4].map((k) => mk(100, 95, 'confirmed', k)));
  assert.equal(r.verdict, 'neither');
  assert.equal(r.certainty, 'confirmed');

  // equality to the threshold counts as reaching it
  r = run([mk(110, 95, 'confirmed', 0), mk(100, 90, 'confirmed', 1), mk(100, 95, 'confirmed', 2), mk(100, 95, 'confirmed', 3), mk(100, 95, 'confirmed', 4)]);
  assert.equal(r.verdict, 'upper_first');
  assert.equal(r.decisiveIndex, 0);

  // invalid / inverted levels
  assert.equal(run([0, 1, 2, 3, 4].map((k) => mk(100, 95, 'confirmed', k)), 90, 110).verdict, 'invalid');
  assert.equal(run([0, 1, 2, 3, 4].map((k) => mk(100, 95, 'confirmed', k)), NaN, 90).verdict, 'invalid');
});
