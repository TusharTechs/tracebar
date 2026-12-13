import { BarStore } from './store.ts';
import type { AggBar, Bar, BarInput, FeedCounters, Tick, UpsertOutcome } from './types.ts';
import { emptyCounters } from './types.ts';

export type TickOutcome = 'applied' | 'duplicate' | 'late-ignored' | 'invalid';

interface OpenMinute {
  firstTs: number;
  lastTs: number;
  /** Relay sequence of the opening/closing tick (NaN if unknown). */
  firstSeq: number;
  lastSeq: number;
  o: number;
  h: number;
  l: number;
  c: number;
  n: number;
  seen: Set<string>;
}

/**
 * One instrument's data. The single source of truth is the 1m store; higher
 * timeframes are derived from it so that every timeframe agrees with every
 * other (no separate 5m feed that could drift).
 *
 * Live ticks build PROVISIONAL 1m bars. Provider bars arrive as CONFIRMED and
 * replace provisional ones. Provisional data never overwrites confirmed data.
 */
export class MarketSeries {
  readonly symbol: string;
  readonly m1: BarStore;
  readonly counters: FeedCounters = emptyCounters();
  private open = new Map<number, OpenMinute>();
  /**
   * Compact [firstTs, lastTs] for minutes whose full tick state was pruned, so a
   * tick arriving much later is still ordered correctly against open/close.
   * Bounded by the store's window.
   */
  private edges = new Map<number, [number, number]>();
  private latestMinute = 0;
  private lastTickTs = -Infinity;
  private aggs = new Map<number, AggIndex>();
  private listeners = new Set<(rev: number) => void>();

  constructor(symbol: string, capacity = 20_000) {
    this.symbol = symbol;
    this.m1 = new BarStore(60, capacity);
  }

  get revision(): number {
    return this.m1.revision;
  }

  onChange(fn: (rev: number) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.m1.revision);
  }

  /** Replace or merge provider history (confirmed). */
  setHistory(bars: readonly BarInput[]): void {
    for (const b of bars) this.writeM1(b, 'confirmed');
    this.emit();
  }

  /** A provider-confirmed 1m bar (REST backfill, or periodic confirmation). */
  applyConfirmed(b: BarInput): UpsertOutcome {
    const before = this.m1.get(b.t);
    const out = this.writeM1(b, 'confirmed');
    if (out === 'inserted' || out === 'updated') {
      this.counters.barsConfirmed++;
      if (
        before &&
        before.status === 'provisional' &&
        (before.o !== b.o || before.h !== b.h || before.l !== b.l || before.c !== b.c)
      ) {
        this.counters.barsRevised++;
      }
      this.open.delete(b.t);
      this.edges.delete(b.t);
      this.emit();
    }
    return out;
  }

  /** A live price tick. Idempotent for exact duplicates; order-independent. */
  applyTick(tick: Tick): TickOutcome {
    if (!Number.isFinite(tick.ts) || !Number.isFinite(tick.price) || tick.price <= 0) return 'invalid';
    this.counters.ticks++;
    const t = Math.floor(tick.ts / 60) * 60;
    const existing = this.m1.get(t);
    if (existing && existing.status === 'confirmed') {
      this.counters.lateTicksIgnored++;
      return 'late-ignored';
    }
    const hasSeq = tick.seq !== undefined && Number.isFinite(tick.seq);
    // Ordering key: timestamp, then relay sequence for equal timestamps.
    const key = hasSeq ? 'q' + tick.seq : tick.ts + ':' + tick.price;
    const order = hasSeq ? (tick.seq as number) : tick.ts;
    if (order < this.lastTickTs) this.counters.outOfOrderTicks++;
    else this.lastTickTs = order;

    if (t > this.latestMinute) this.latestMinute = t;
    let m = this.open.get(t);
    if (!m && existing) {
      // Continue a provisional bar received as a snapshot (e.g. from the relay):
      // new ticks may move the close. If the minute's tick state was pruned
      // (a very late tick), we no longer know the ordering, so the tick may only
      // widen high/low and must not overwrite open or close.
      const edge = this.edges.get(t);
      const stale = !edge && t < this.latestMinute - 15 * 60;
      m = {
        firstTs: edge ? edge[0] : t,
        lastTs: edge ? edge[1] : stale ? t + 60 : t,
        firstSeq: NaN,
        lastSeq: NaN,
        o: existing.o,
        h: existing.h,
        l: existing.l,
        c: existing.c,
        n: existing.v,
        seen: new Set(),
      };
      if (edge) this.edges.delete(t);
      this.open.set(t, m);
    }
    if (!m) {
      const sq0 = hasSeq ? (tick.seq as number) : NaN;
      m = { firstTs: tick.ts, lastTs: tick.ts, firstSeq: sq0, lastSeq: sq0, o: tick.price, h: tick.price, l: tick.price, c: tick.price, n: 0, seen: new Set() };
      this.open.set(t, m);
      this.pruneOpen(t);
    } else {
      if (m.seen.has(key)) {
        this.counters.duplicateTicks++;
        return 'duplicate';
      }
      // Order by (timestamp, relay seq). Without seq, equal timestamps fall back to arrival order.
      const sq = hasSeq ? (tick.seq as number) : NaN;
      if (tick.ts < m.firstTs || (tick.ts === m.firstTs && sq < m.firstSeq)) {
        m.firstTs = tick.ts;
        m.firstSeq = sq;
        m.o = tick.price;
      }
      if (tick.ts > m.lastTs || (tick.ts === m.lastTs && !(sq < m.lastSeq))) {
        m.lastTs = tick.ts;
        m.lastSeq = sq;
        m.c = tick.price;
      }
      if (tick.price > m.h) m.h = tick.price;
      if (tick.price < m.l) m.l = tick.price;
    }
    m.seen.add(key);
    if (m.seen.size > 5000) m.seen.clear();
    m.n++;
    this.writeM1({ t, o: m.o, h: m.h, l: m.l, c: m.c, v: m.n }, 'provisional');
    this.emit();
    return 'applied';
  }

  /** A provisional bar snapshot (e.g. relay state on connect). Never overrides confirmed. */
  applyProvisional(b: BarInput): UpsertOutcome {
    const out = this.writeM1(b, 'provisional');
    if (out === 'inserted' || out === 'updated') {
      this.open.delete(b.t);
      this.edges.delete(b.t);
      this.emit();
    }
    return out;
  }

  /** Apply many bars with one change notification. */
  applyBatch(bars: readonly (BarInput & { status: 'provisional' | 'confirmed' })[]): number {
    let n = 0;
    for (const b of bars) {
      const before = this.m1.get(b.t);
      const out = this.writeM1(b, b.status);
      if (out === 'inserted' || out === 'updated') {
        n++;
        if (b.status === 'confirmed') {
          this.counters.barsConfirmed++;
          if (before && before.status === 'provisional' && (before.o !== b.o || before.h !== b.h || before.l !== b.l || before.c !== b.c)) this.counters.barsRevised++;
        }
        this.open.delete(b.t);
        if (b.status === 'confirmed') this.edges.delete(b.t);
      }
    }
    if (n) this.emit();
    return n;
  }

  /** Keep the per-minute tick state bounded (only recent minutes stay open). */
  private pruneOpen(latest: number): void {
    if (this.open.size <= 16) return;
    for (const [k, m] of this.open) {
      if (k < latest - 15 * 60) {
        this.edges.set(k, [m.firstTs, m.lastTs]);
        this.open.delete(k);
      }
    }
    // Keep edges bounded to the stored window (amortised: only when it overshoots).
    if (this.edges.size > this.m1.capacity * 1.05 + 16) {
      const first = this.m1.first()?.t ?? latest;
      for (const k of this.edges.keys()) if (k < first) this.edges.delete(k);
    }
  }

  private writeM1(b: BarInput, status: 'provisional' | 'confirmed'): UpsertOutcome {
    const out = this.m1.upsert(b, status);
    if (out === 'inserted' || out === 'updated') {
      for (const agg of this.aggs.values()) agg.touch(b.t);
    }
    return out;
  }

  /** Bars for any interval that is a multiple of 60s. */
  bars(interval: number): readonly Bar[] {
    if (interval === 60) return this.m1.all();
    return this.agg(interval).all();
  }

  agg(interval: number): AggIndex {
    let a = this.aggs.get(interval);
    if (!a) {
      a = new AggIndex(this.m1, interval);
      a.rebuild();
      this.aggs.set(interval, a);
    }
    return a;
  }

  /** Child 1m slots of a parent bar, in order; `undefined` marks a missing minute. */
  children(parentT: number, interval: number): (Bar | undefined)[] {
    const out: (Bar | undefined)[] = [];
    for (let t = parentT; t < parentT + interval; t += 60) out.push(this.m1.get(t));
    return out;
  }

  clear(): void {
    this.m1.clear();
    this.open.clear();
    this.edges.clear();
    this.lastTickTs = -Infinity;
    for (const a of this.aggs.values()) a.rebuild();
    Object.assign(this.counters, emptyCounters());
    this.emit();
  }
}

/** Derived higher-timeframe bars, maintained incrementally per touched bucket. */
export class AggIndex {
  readonly interval: number;
  private src: BarStore;
  private times: number[] = [];
  private bars: AggBar[] = [];
  private rev = 0;

  constructor(src: BarStore, interval: number) {
    if (interval % src.interval !== 0) throw new Error('interval must be a multiple of source interval');
    this.src = src;
    this.interval = interval;
  }

  all(): readonly AggBar[] {
    return this.bars;
  }

  get(t: number): AggBar | undefined {
    const i = this.lowerBound(t);
    return this.times[i] === t ? this.bars[i] : undefined;
  }

  lowerBound(t: number): number {
    const a = this.times;
    let lo = 0;
    let hi = a.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((a[mid] as number) < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  rebuild(): void {
    this.times = [];
    this.bars = [];
    const all = this.src.all();
    let lastBucket = NaN;
    for (const b of all) {
      const k = Math.floor(b.t / this.interval) * this.interval;
      if (k !== lastBucket) {
        lastBucket = k;
        const agg = this.compute(k);
        if (agg) {
          this.times.push(k);
          this.bars.push(agg);
        }
      }
    }
  }

  touch(childT: number): void {
    const k = Math.floor(childT / this.interval) * this.interval;
    const agg = this.compute(k);
    const i = this.lowerBound(k);
    const exists = this.times[i] === k;
    if (!agg) {
      if (exists) {
        this.times.splice(i, 1);
        this.bars.splice(i, 1);
      }
      return;
    }
    if (exists) this.bars[i] = agg;
    else {
      this.times.splice(i, 0, k);
      this.bars.splice(i, 0, agg);
    }
    // Evict buckets older than the source window.
    const first = this.src.first();
    if (first && this.times.length && (this.times[0] as number) + this.interval <= first.t) {
      let n = 0;
      while (n < this.times.length && (this.times[n] as number) + this.interval <= first.t) n++;
      this.times.splice(0, n);
      this.bars.splice(0, n);
      // The oldest remaining bucket may have lost children to eviction: recompute it.
      const k0 = Math.floor(first.t / this.interval) * this.interval;
      if (this.times[0] === k0) {
        const a0 = this.compute(k0);
        if (a0) this.bars[0] = a0;
      }
    }
  }

  private compute(k: number): AggBar | undefined {
    const step = this.src.interval;
    const expected = this.interval / step;
    const [i, j] = this.src.indexRange(k, k + this.interval - step);
    if (j <= i) return undefined;
    let h = -Infinity;
    let l = Infinity;
    let v = 0;
    let rev = 0;
    let allConfirmed = true;
    for (let x = i; x < j; x++) {
      const b = this.src.at(x) as Bar;
      if (b.h > h) h = b.h;
      if (b.l < l) l = b.l;
      v += b.v;
      if (b.rev > rev) rev = b.rev;
      if (b.status !== 'confirmed') allConfirmed = false;
    }
    const firstB = this.src.at(i) as Bar;
    const lastB = this.src.at(j - 1) as Bar;
    const present = j - i;
    this.rev++;
    return {
      t: k,
      o: firstB.o,
      h,
      l,
      c: lastB.c,
      v,
      status: allConfirmed && present === expected ? 'confirmed' : 'provisional',
      rev,
      present,
      expected,
      openUnknown: firstB.t !== k,
      closeUnknown: lastB.t !== k + this.interval - step,
    };
  }
}
