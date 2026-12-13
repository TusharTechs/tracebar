// Stress and reliability benchmarks for the pure core (Node, no DOM).
// Run: npm run bench:stress   (uses --expose-gc for the memory test)
// Writes bench/results/stress.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, platform, release } from 'node:os';
import { MarketSeries } from '../src/core/series.ts';
import { MarketModel, SimFeed, ROUGH, mulberry32 } from '../src/core/simulator.ts';
import { FeedController } from '../src/core/engine.ts';
import type { Tick } from '../src/core/types.ts';

const T0 = 1_765_600_000 - (1_765_600_000 % 300);
const now = () => performance.now();

interface Stats {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
  unit: string;
}

function stats(xs: number[], unit = 'µs', scale = 1000): Stats {
  const a = xs.map((x) => x * scale).sort((x, y) => x - y);
  const q = (p: number) => (a.length ? (a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))] as number) : 0);
  const mean = a.reduce((s, x) => s + x, 0) / (a.length || 1);
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { n: a.length, p50: r(q(0.5)), p95: r(q(0.95)), p99: r(q(0.99)), max: r(a[a.length - 1] ?? 0), mean: r(mean), unit };
}

const results: Record<string, unknown> = {};
const rows: [string, Stats | string][] = [];
function record(key: string, label: string, v: Stats | string, extra: Record<string, unknown> = {}): void {
  results[key] = typeof v === 'string' ? { value: v, ...extra } : { ...v, ...extra };
  rows.push([label, v]);
}

const gc = (globalThis as { gc?: () => void }).gc;

// ---------------------------------------------------------------- ingestion
{
  const model = new MarketModel({ seed: 1, startT: T0 });
  const hist = model.history(T0, T0 + 20_000 * 60 - 60);
  const loads: number[] = [];
  const loadsAgg: number[] = [];
  for (let k = 0; k < 15; k++) {
    const s = new MarketSeries('A');
    let t = now();
    s.setHistory(hist);
    loads.push(now() - t);
    const s2 = new MarketSeries('B');
    s2.agg(300);
    t = now();
    s2.setHistory(hist);
    loadsAgg.push(now() - t);
  }
  record('ingest.history20k', 'Load 20,000 1m candles (per load, ms)', stats(loads, 'ms', 1), { runs: 15 });
  record('ingest.history20kWith5m', 'Load 20,000 1m candles + live 5m index (per load, ms)', stats(loadsAgg, 'ms', 1), { runs: 15 });

  // Per-tick latency at the live edge (5m index active, like the app).
  const s = new MarketSeries('C');
  s.agg(300);
  s.setHistory(hist);
  const ticks: Tick[] = [];
  for (let m = 0; m < 600; m++) ticks.push(...model.ticks(T0 + 20_000 * 60 + m * 60));
  for (let i = 0; i < 2000; i++) s.applyTick(ticks[i]!); // warm-up
  const per: number[] = [];
  for (let i = 2000; i < ticks.length; i++) {
    const t = now();
    s.applyTick(ticks[i]!);
    per.push(now() - t);
  }
  record('ingest.tickLiveEdge', 'applyTick at live edge, 5m index active (per tick)', stats(per), { ticks: per.length });
}

// ---------------------------------------------------------------- aggregation
{
  const model = new MarketModel({ seed: 2, startT: T0 });
  const s = new MarketSeries('D');
  s.setHistory(model.history(T0, T0 + 20_000 * 60 - 60));
  const agg = s.agg(300);
  const rebuild: number[] = [];
  for (let k = 0; k < 30; k++) {
    const t = now();
    agg.rebuild();
    rebuild.push(now() - t);
  }
  record('agg.rebuild20k', '5m index full rebuild from 20,000 1m bars (ms)', stats(rebuild, 'ms', 1), { runs: 30 });

  const rng = mulberry32(9);
  const touch: number[] = [];
  for (let k = 0; k < 20_000; k++) {
    const ct = T0 + Math.floor(rng() * 20_000) * 60;
    const t = now();
    agg.touch(ct);
    touch.push(now() - t);
  }
  record('agg.touch', '5m incremental bucket update, random bucket (per touch)', stats(touch), { ops: touch.length });

  // Rapid timeframe switching: fetch bars for the interval + visible-range slice.
  const sw: number[] = [];
  const last = s.m1.last()!.t;
  for (let k = 0; k < 10_000; k++) {
    const iv = k % 2 ? 300 : 60;
    const t = now();
    const bars = s.bars(iv);
    const to = last - (k % 50) * 600;
    const from = to - 150 * iv;
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (bars[mid]!.t < from) lo = mid + 1;
      else hi = mid;
    }
    let j = lo;
    while (j < bars.length && bars[j]!.t <= to) j++;
    const vis = bars.slice(lo, j);
    if (!vis.length) throw new Error('empty visible slice');
    sw.push(now() - t);
  }
  record('agg.timeframeSwitch', 'Timeframe switch: bars(iv) + visible 150-bar slice (per switch)', stats(sw), { switches: sw.length });
}

// ---------------------------------------------------------------- 100 symbols
{
  const N = 100;
  const MIN = 20;
  const feeds: SimFeed[] = [];
  const series: MarketSeries[] = [];
  const per: number[] = [];
  let events = 0;
  for (let i = 0; i < N; i++) {
    const model = new MarketModel({ seed: 1000 + i, startT: T0 - 600 * 60, startPrice: 100 + i });
    const s = new MarketSeries('S' + i, 20_000);
    s.agg(300);
    s.setHistory(model.history(T0 - 600 * 60, T0 - 60));
    series.push(s);
    feeds.push(
      new SimFeed(
        model,
        T0,
        {
          tick: (tk) => {
            const t = now();
            s.applyTick(tk);
            per.push(now() - t);
            events++;
          },
          confirm: (b) => {
            const t = now();
            s.applyConfirmed(b);
            per.push(now() - t);
            events++;
          },
          status: () => undefined,
        },
        ROUGH,
      ),
    );
  }
  // Pre-generate truth so model generation is not timed as ingestion.
  for (const f of feeds) f.model.ensure(T0 + MIN * 60 + 60);
  const t0 = now();
  for (let sec = 1; sec <= MIN * 60; sec++) for (const f of feeds) f.advance(T0 + sec);
  const wall = now() - t0;
  record('multi.perEvent', `100 symbols, ROUGH feed, ${MIN} sim-min: ingest per event`, stats(per), {
    symbols: N,
    events,
    wallMs: Math.round(wall),
    eventsPerSecWallIncludingSimulator: Math.round((events / wall) * 1000),
  });
  rows.push([`  ↳ ${events} events in ${Math.round(wall)} ms wall (incl. simulator)`, `${Math.round((events / wall) * 1000)} events/s`]);
}

// ---------------------------------------------------------------- burst
{
  const model = new MarketModel({ seed: 3, startT: T0 });
  const s = new MarketSeries('E');
  s.agg(300);
  s.setHistory(model.history(T0, T0 + 5000 * 60 - 60));
  const ticks: Tick[] = [];
  for (let m = 0; m < 170; m++) ticks.push(...model.ticks(T0 + 5000 * 60 + m * 60));
  const burst = ticks.slice(0, 10_000);
  const runs: number[] = [];
  for (let k = 0; k < 10; k++) {
    const x = new MarketSeries('E' + k);
    x.agg(300);
    x.setHistory(model.history(T0, T0 + 5000 * 60 - 60));
    const t = now();
    for (const tk of burst) x.applyTick(tk);
    runs.push(now() - t);
  }
  record('burst.10k', 'Burst: 10,000 ticks in one synchronous call chain (total ms)', stats(runs, 'ms', 1), { runs: 10, ticks: burst.length });
}

// ---------------------------------------------------------------- reconnects
{
  const model = new MarketModel({ seed: 11, startT: T0 - 3600 });
  const series = new MarketSeries('R');
  series.agg(300);
  const ctl = new FeedController(series, { history: async (f: number, t: number) => model.history(f, t) });
  await ctl.loadHistory(T0 - 3600, T0 - 60, T0);
  const pending: Promise<unknown>[] = [];
  const feed: SimFeed = new SimFeed(
    model,
    T0,
    {
      tick: (t) => ctl.tick(t),
      confirm: (b) => ctl.confirm(b),
      status: (st) => {
        if (st === 'disconnected') ctl.disconnected(feed.time);
        else pending.push(ctl.reconnected(feed.time));
      },
    },
    ROUGH,
  );
  const rng = mulberry32(77);
  let t = T0;
  const repairMs: number[] = [];
  for (let c = 0; c < 50; c++) {
    t += 60 + Math.floor(rng() * 240);
    feed.advance(t);
    feed.disconnect(30 + Math.floor(rng() * 240));
    t += 300;
    feed.advance(t);
    const r0 = now();
    await Promise.all(pending.splice(0));
    repairMs.push(now() - r0);
  }
  t += 120;
  feed.advance(t);
  await Promise.all(pending.splice(0));
  const truth = model.history(T0 - 3600, Math.floor(t / 60) * 60 - 120);
  let mismatches = 0;
  for (const tb of truth) {
    const b = series.m1.get(tb.t);
    if (!b || b.status !== 'confirmed' || b.o !== tb.o || b.h !== tb.h || b.l !== tb.l || b.c !== tb.c) mismatches++;
  }
  const ok = mismatches === 0 && series.counters.reconnects === 50;
  record('reconnect.50', '50 disconnect/reconnect cycles: final series == provider truth', ok ? 'PASS' : `FAIL (${mismatches} mismatched minutes)`, {
    minutesChecked: truth.length,
    mismatches,
    reconnects: series.counters.reconnects,
    gapsDetected: series.counters.gapsDetected,
    gapsRepaired: series.counters.gapsRepaired,
    duplicateTicks: series.counters.duplicateTicks,
    outOfOrderTicks: series.counters.outOfOrderTicks,
  });
  record('reconnect.repair', '  repair after reconnect (gap scan + backfill, ms)', stats(repairMs, 'ms', 1));
}

// ---------------------------------------------------------------- duplicates / out-of-order
{
  const model = new MarketModel({ seed: 21, startT: T0 });
  const ticks: Tick[] = [];
  for (let m = 0; m < 300; m++) ticks.push(...model.ticks(T0 + m * 60));
  const truth = model.history(T0, T0 + 299 * 60);

  const run = (label: string, key: string, delivered: Tick[], extra: Record<string, unknown>) => {
    const b = new MarketSeries('MESSY');
    const per: number[] = [];
    for (const tk of delivered) {
      const t = now();
      b.applyTick(tk);
      per.push(now() - t);
    }
    let diff = 0;
    for (const tb of truth) {
      const y = b.m1.get(tb.t);
      if (!y || y.o !== tb.o || y.h !== tb.h || y.l !== tb.l || y.c !== tb.c) diff++;
    }
    record(key, label, diff === 0 ? 'PASS' : `FAIL (${diff}/${truth.length} minutes differ from truth)`, {
      ticks: ticks.length,
      delivered: delivered.length,
      duplicatesIgnored: b.counters.duplicateTicks,
      outOfOrder: b.counters.outOfOrderTicks,
      mismatchedMinutes: diff,
      ...extra,
    });
    record(key + '.perTick', '  applyTick on this stream (per tick)', stats(per));
  };

  // Realistic: every tick delayed 0–30 s, 30% delivered twice, delivered in arrival order.
  const rng = mulberry32(5);
  const arrivals: { at: number; tk: Tick }[] = [];
  for (const tk of ticks) {
    arrivals.push({ at: tk.ts + rng() * 30, tk });
    if (rng() < 0.3) arrivals.push({ at: tk.ts + rng() * 30, tk: { ...tk } });
  }
  arrivals.sort((x, y) => x.at - y.at);
  run('Delayed 0–30 s + 30% duplicated stream == provider truth', 'dupOoo.realistic', arrivals.map((x) => x.tk), { maxDelaySec: 30 });

  // Adversarial: whole 5-hour stream fully shuffled (+30% duplicates).
  const messy: Tick[] = [];
  for (const tk of ticks) {
    messy.push(tk);
    if (rng() < 0.3) messy.push({ ...tk });
  }
  for (let i = messy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [messy[i], messy[j]] = [messy[j]!, messy[i]!];
  }
  run('Adversarial: 5 h stream fully shuffled + 30% duplicated == truth', 'dupOoo.adversarial', messy, {});
}

// ---------------------------------------------------------------- memory stability
{
  const N = 100;
  const CAP = 2000;
  const MINUTES = 8000;
  const TPM = 6;
  const all: MarketSeries[] = [];
  const price: number[] = [];
  const rng = mulberry32(99);
  for (let i = 0; i < N; i++) {
    const s = new MarketSeries('M' + i, CAP);
    s.agg(300);
    all.push(s);
    price.push(100 + i);
  }
  const samples: { minute: number; heapMB: number; bars: number }[] = [];
  const sample = (minute: number) => {
    gc?.();
    const heap = process.memoryUsage().heapUsed / 1048576;
    samples.push({ minute, heapMB: Math.round(heap * 10) / 10, bars: all.reduce((s, x) => s + x.m1.size, 0) });
  };
  const t0 = now();
  sample(0);
  for (let m = 0; m < MINUTES; m++) {
    const mt = T0 + m * 60;
    for (let i = 0; i < N; i++) {
      const s = all[i]!;
      let p = price[i]!;
      let o = p;
      let h = p;
      let l = p;
      for (let k = 0; k < TPM; k++) {
        p = Math.round(p * (1 + (rng() - 0.5) * 0.002) * 100) / 100;
        if (k === 0) o = p;
        if (p > h) h = p;
        if (p < l) l = p;
        const tk = { ts: mt + k * 10, price: p };
        s.applyTick(tk);
        if (rng() < 0.1) s.applyTick(tk);
      }
      price[i] = p;
      s.applyConfirmed({ t: mt, o, h: Math.max(h, o, p), l: Math.min(l, o, p), c: p });
    }
    if ((m + 1) % 1000 === 0) sample(m + 1);
  }
  const wall = now() - t0;
  const heaps = samples.map((x) => x.heapMB);
  const afterFill = samples.filter((x) => x.minute >= CAP + 1000).map((x) => x.heapMB);
  const spread = afterFill.length ? Math.max(...afterFill) - Math.min(...afterFill) : NaN;
  const plateau = afterFill.length >= 3 && spread < Math.max(2, 0.1 * Math.max(...afterFill));
  record('memory.100symbols', `Memory: 100 symbols × ${MINUTES} min, capacity ${CAP} (heap after GC)`, plateau ? 'PLATEAU' : 'GROWING', {
    gcAvailable: !!gc,
    startMB: heaps[0],
    endMB: heaps[heaps.length - 1],
    maxMB: Math.max(...heaps),
    spreadAfterCapacityMB: Math.round(spread * 10) / 10,
    ticks: N * MINUTES * TPM,
    wallMs: Math.round(wall),
    samples,
  });
  rows.push([`  ↳ heap MB start/end/max`, `${heaps[0]} / ${heaps[heaps.length - 1]} / ${Math.max(...heaps)} (bars held ${samples[samples.length - 1]!.bars})`]);
}

// ---------------------------------------------------------------- output
const env = {
  cpu: cpus()[0]?.model,
  cores: cpus().length,
  memGB: Math.round(totalmem() / 1073741824),
  node: process.version,
  platform: `${platform()} ${release()}`,
  gc: !!gc,
  date: new Date().toISOString(),
};
console.log(`Tracebar stress bench — ${env.cpu}, ${env.cores} cores, ${env.memGB} GB, Node ${env.node}, gc ${env.gc ? 'on' : 'off'}`);
for (const [label, v] of rows) {
  if (typeof v === 'string') console.log(`${label.padEnd(72)} ${v}`);
  else console.log(`${label.padEnd(72)} p50 ${v.p50} · p95 ${v.p95} · p99 ${v.p99} · max ${v.max} ${v.unit}  (n=${v.n})`);
}
mkdirSync('bench/results', { recursive: true });
writeFileSync('bench/results/stress.json', JSON.stringify({ env, results }, null, 2) + '\n');
console.log('wrote bench/results/stress.json');
