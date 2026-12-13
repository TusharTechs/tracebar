import type { BarInput, Tick } from './types.ts';

/**
 * Deterministic synthetic market. Same seed + same start time => identical
 * ticks, bars and damage, so every demo and test is reproducible.
 */

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hash2(a: number, b: number): number {
  let h = (a ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (b >>> 0), 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function gauss(rng: () => number): number {
  const u = Math.max(rng(), 1e-12);
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const round2 = (x: number) => Math.round(x * 100) / 100;

export interface ModelOptions {
  seed: number;
  /** Minute-aligned UTC seconds of the first generated minute. */
  startT: number;
  startPrice?: number;
  ticksPerMinute?: number;
  /** Per-tick return volatility. */
  sigma?: number;
}

/** Truth: per-second ticks and the provider's 1m bars computed from them. */
export class MarketModel {
  readonly seed: number;
  readonly startT: number;
  readonly ticksPerMinute: number;
  private sigma: number;
  private bars: BarInput[] = [];
  private tickCache = new Map<number, Tick[]>();
  private lastClose: number;
  private vol = 1;

  constructor(o: ModelOptions) {
    this.seed = o.seed;
    this.startT = Math.floor(o.startT / 60) * 60;
    this.ticksPerMinute = o.ticksPerMinute ?? 60;
    this.sigma = o.sigma ?? 0.00012;
    this.lastClose = o.startPrice ?? 42_000;
  }

  private generateNext(): void {
    const t = this.startT + this.bars.length * 60;
    const rng = mulberry32(hash2(this.seed, t));
    // Volatility regime drifts slowly; occasional bursts.
    this.vol = Math.min(3, Math.max(0.4, this.vol * Math.exp(0.15 * gauss(rng)) + (rng() < 0.01 ? 1.2 : 0)));
    this.vol = 1 + (this.vol - 1) * 0.97;
    const n = this.ticksPerMinute;
    const ticks: Tick[] = [];
    let p = this.lastClose;
    let o = 0;
    let h = -Infinity;
    let l = Infinity;
    for (let k = 0; k < n; k++) {
      const ret = this.sigma * this.vol * gauss(rng) + (rng() < 0.003 ? (rng() - 0.5) * 0.004 : 0);
      p = round2(p * (1 + ret));
      const ts = t + (k * 60) / n + Math.floor(rng() * 900) / 1000 / (n / 60);
      ticks.push({ ts: Math.round(ts * 1000) / 1000, price: p });
      if (k === 0) o = p;
      if (p > h) h = p;
      if (p < l) l = p;
    }
    this.bars.push({ t, o, h, l, c: p, v: n });
    this.lastClose = p;
    this.tickCache.set(t, ticks);
    if (this.tickCache.size > 240) {
      const oldest = this.tickCache.keys().next().value;
      if (oldest !== undefined) this.tickCache.delete(oldest);
    }
  }

  /** Make sure all minutes up to and including minute `t` exist. */
  ensure(t: number): void {
    while (this.startT + this.bars.length * 60 <= t) this.generateNext();
  }

  bar(t: number): BarInput | undefined {
    this.ensure(t);
    return this.bars[(t - this.startT) / 60];
  }

  /** Provider history, inclusive of both ends (minute open times). */
  history(from: number, to: number): BarInput[] {
    this.ensure(to);
    const i = Math.max(0, Math.ceil((from - this.startT) / 60));
    const j = Math.max(0, Math.floor((to - this.startT) / 60) + 1);
    return this.bars.slice(i, j).map((b) => ({ ...b }));
  }

  ticks(t: number): Tick[] {
    this.ensure(t);
    let ticks = this.tickCache.get(t);
    if (!ticks) {
      // Regenerate deterministically by replaying from the start (rare path).
      const replay = new MarketModel({ seed: this.seed, startT: this.startT, ticksPerMinute: this.ticksPerMinute, sigma: this.sigma, startPrice: this.bars[0]?.o });
      replay.ensure(t);
      ticks = replay.tickCache.get(t) ?? [];
    }
    return ticks;
  }
}

export interface DamageProfile {
  /** Probability a tick is dropped. */
  drop: number;
  /** Probability a tick is delivered twice. */
  duplicate: number;
  /** Probability a tick is delayed 1-6 s (arrives out of order). */
  reorder: number;
}

export const CLEAN: DamageProfile = { drop: 0, duplicate: 0, reorder: 0 };
export const ROUGH: DamageProfile = { drop: 0.08, duplicate: 0.1, reorder: 0.1 };

export interface FeedHandlers {
  tick(t: Tick): void;
  /** Provider confirmation of a closed minute (like polling REST 1m). */
  confirm(b: BarInput): void;
  status(s: 'connected' | 'disconnected'): void;
}

/**
 * Simulated live connection. Advance it with simulated time; it emits ticks
 * (with optional damage), minute confirmations after a delay, and
 * disconnect/reconnect transitions. Deterministic for a given seed.
 */
export class SimFeed {
  readonly model: MarketModel;
  damage: DamageProfile;
  confirmDelay: number;
  private h: FeedHandlers;
  private cursorT: number;
  private cursorK = 0;
  private now: number;
  private delayed: { at: number; tick: Tick }[] = [];
  private pendingConfirm: number[] = [];
  private downUntil = -Infinity;
  private connected = true;
  private rng: () => number;
  /** Minutes the provider will not confirm until `release()` (recovery demo). */
  withheld = new Set<number>();

  constructor(model: MarketModel, fromT: number, handlers: FeedHandlers, damage: DamageProfile = CLEAN, confirmDelay = 4) {
    this.model = model;
    this.h = handlers;
    this.damage = damage;
    this.confirmDelay = confirmDelay;
    this.cursorT = Math.floor(fromT / 60) * 60;
    this.now = fromT;
    this.rng = mulberry32(hash2(model.seed, 0xfeed));
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get time(): number {
    return this.now;
  }

  disconnect(seconds: number): void {
    this.downUntil = this.now + seconds;
    if (this.connected) {
      this.connected = false;
      this.delayed = [];
      this.h.status('disconnected');
    }
  }

  advance(to: number): void {
    while (this.now < to) {
      const step = Math.min(to, Math.floor(this.now) + 1);
      this.stepTo(step);
    }
  }

  private stepTo(to: number): void {
    this.now = to;
    if (!this.connected && this.now >= this.downUntil) {
      this.connected = true;
      this.h.status('connected');
    }
    // Emit truth ticks with ts <= now.
    for (;;) {
      const ticks = this.model.ticks(this.cursorT);
      const tick = ticks[this.cursorK];
      if (!tick) {
        this.pendingConfirm.push(this.cursorT);
        this.cursorT += 60;
        this.cursorK = 0;
        continue;
      }
      if (tick.ts > this.now) break;
      this.cursorK++;
      if (this.connected) this.deliver(tick);
    }
    // Delayed (reordered) ticks.
    if (this.delayed.length) {
      const due = this.delayed.filter((d) => d.at <= this.now);
      this.delayed = this.delayed.filter((d) => d.at > this.now);
      if (this.connected) for (const d of due) this.h.tick(d.tick);
    }
    // Confirmations are a poll: polls that fall due during an outage are lost,
    // so the client has to detect and backfill those minutes itself.
    if (!this.connected && this.pendingConfirm.length) {
      this.pendingConfirm = this.pendingConfirm.filter((t) => this.now < t + 60 + this.confirmDelay);
    }
    if (this.connected && this.pendingConfirm.length) {
      const keep: number[] = [];
      for (const t of this.pendingConfirm) {
        if (this.now >= t + 60 + this.confirmDelay) {
          if (this.withheld.has(t)) keep.push(t);
          else {
            const b = this.model.bar(t);
            if (b) this.h.confirm(b);
          }
        } else keep.push(t);
      }
      this.pendingConfirm = keep;
    }
  }

  private deliver(tick: Tick): void {
    const d = this.damage;
    const r = this.rng();
    if (r < d.drop) return;
    if (r < d.drop + d.reorder) {
      this.delayed.push({ at: this.now + 1 + Math.floor(this.rng() * 6), tick });
      return;
    }
    this.h.tick(tick);
    if (this.rng() < d.duplicate) this.h.tick({ ...tick });
  }

  /** Let withheld minutes be confirmed on the next advance. */
  release(): void {
    this.withheld.clear();
  }
}

/**
 * Build ticks that trace a path through the given prices (e.g. o, l, h, c).
 * Every path point is emitted exactly; noise never exceeds the path's range,
 * so the resulting bar's OHLC equals (first, max, min, last) of the points.
 */
export function ticksForPath(t: number, points: readonly number[], n: number, rng: () => number): Tick[] {
  const segs = points.length - 1;
  const per = Math.max(1, Math.floor((n - 1) / segs));
  const lo = Math.min(...points);
  const hi = Math.max(...points);
  const prices: number[] = [];
  for (let s = 0; s < segs; s++) {
    const a = points[s] as number;
    const b = points[s + 1] as number;
    for (let j = 0; j < per; j++) {
      let p = a + ((b - a) * j) / per;
      if (j > 0) p = Math.min(hi, Math.max(lo, p + (rng() - 0.5) * (hi - lo) * 0.05));
      prices.push(round2(p));
    }
  }
  prices.push(round2(points[segs] as number));
  const m = prices.length;
  return prices.map((price, k) => ({ ts: Math.round((t + (k * 59) / Math.max(1, m - 1)) * 1000) / 1000, price }));
}
