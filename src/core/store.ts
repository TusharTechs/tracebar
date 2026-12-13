import type { Bar, BarInput, BarStatus, TimeRange, UpsertOutcome } from './types.ts';

/**
 * Sorted bar store keyed by open time.
 *
 * - O(log n) lookup and upsert via binary search; O(1) amortised for the
 *   common case (append or mutate the last bar).
 * - Out-of-order bars are inserted in place, never appended blindly.
 * - Confirmed bars are never overwritten by provisional ones.
 * - Bounded: keeps at most `capacity` bars, plus up to 5% slack so the oldest
 *   are evicted in chunks rather than one O(n) splice per new bar.
 * - Every change bumps a monotonically increasing revision.
 */
export class BarStore {
  readonly interval: number;
  readonly capacity: number;
  private times: number[] = [];
  private bars: Bar[] = [];
  private _rev = 0;

  constructor(interval: number, capacity = 20_000) {
    this.interval = interval;
    this.capacity = capacity;
  }

  get revision(): number {
    return this._rev;
  }

  get size(): number {
    return this.bars.length;
  }

  /** Read-only view; do not mutate. */
  all(): readonly Bar[] {
    return this.bars;
  }

  first(): Bar | undefined {
    return this.bars[0];
  }

  last(): Bar | undefined {
    return this.bars[this.bars.length - 1];
  }

  align(t: number): number {
    return Math.floor(t / this.interval) * this.interval;
  }

  /** Index of first bar with time >= t. */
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

  get(t: number): Bar | undefined {
    const i = this.lowerBound(t);
    return this.times[i] === t ? this.bars[i] : undefined;
  }

  /** Bars with from <= t <= to. */
  range(from: number, to: number): Bar[] {
    const i = this.lowerBound(from);
    const j = this.lowerBound(to + 1);
    return this.bars.slice(i, j);
  }

  /** Index range [i, j) for from <= t <= to without copying. */
  indexRange(from: number, to: number): [number, number] {
    return [this.lowerBound(from), this.lowerBound(to + 1)];
  }

  at(i: number): Bar | undefined {
    return this.bars[i];
  }

  upsert(input: BarInput, status: BarStatus): UpsertOutcome {
    if (!isValidBar(input) || input.t % this.interval !== 0) return 'invalid';
    const t = input.t;
    const first = this.times[0];
    if (this.bars.length >= this.capacity && first !== undefined && t < first) {
      return 'ignored-expired';
    }

    const n = this.times.length;
    // Fast paths: append, or mutate last.
    let i: number;
    const lastT = this.times[n - 1];
    if (n === 0 || (lastT !== undefined && t > lastT)) i = n;
    else if (lastT === t) i = n - 1;
    else i = this.lowerBound(t);

    const existing = this.times[i] === t ? this.bars[i] : undefined;
    if (existing) {
      if (existing.status === 'confirmed' && status === 'provisional') return 'ignored-confirmed';
      if (
        existing.status === status &&
        existing.o === input.o &&
        existing.h === input.h &&
        existing.l === input.l &&
        existing.c === input.c &&
        existing.v === (input.v ?? 0)
      ) {
        return 'duplicate';
      }
      this._rev++;
      this.bars[i] = makeBar(input, status, this._rev);
      return 'updated';
    }

    this._rev++;
    const bar = makeBar(input, status, this._rev);
    if (i === n) {
      this.times.push(t);
      this.bars.push(bar);
    } else {
      this.times.splice(i, 0, t);
      this.bars.splice(i, 0, bar);
    }
    if (this.bars.length > this.capacity + Math.ceil(this.capacity * 0.05)) {
      const drop = this.bars.length - this.capacity;
      this.times.splice(0, drop);
      this.bars.splice(0, drop);
    }
    return 'inserted';
  }

  remove(t: number): boolean {
    const i = this.lowerBound(t);
    if (this.times[i] !== t) return false;
    this.times.splice(i, 1);
    this.bars.splice(i, 1);
    this._rev++;
    return true;
  }

  clear(): void {
    this.times = [];
    this.bars = [];
    this._rev++;
  }

  /**
   * Missing intervals between the first and last stored bar (or within the
   * given bounds). Each gap is [from, to] inclusive of bar open times.
   */
  gaps(bounds?: TimeRange): TimeRange[] {
    const out: TimeRange[] = [];
    const n = this.times.length;
    if (n === 0) return out;
    const from = bounds ? this.align(bounds.from) : (this.times[0] as number);
    const to = bounds ? this.align(bounds.to) : (this.times[n - 1] as number);
    let expect = from;
    let i = this.lowerBound(from);
    while (expect <= to) {
      const t = this.times[i];
      if (t === undefined || t > to) {
        out.push({ from: expect, to });
        break;
      }
      if (t > expect) out.push({ from: expect, to: t - this.interval });
      expect = t + this.interval;
      i++;
    }
    return out;
  }
}

export function isValidBar(b: BarInput): boolean {
  return (
    Number.isFinite(b.t) &&
    Number.isFinite(b.o) &&
    Number.isFinite(b.h) &&
    Number.isFinite(b.l) &&
    Number.isFinite(b.c) &&
    b.h >= b.l &&
    b.h >= Math.max(b.o, b.c) &&
    b.l <= Math.min(b.o, b.c)
  );
}

function makeBar(b: BarInput, status: BarStatus, rev: number): Bar {
  return { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0, status, rev };
}
