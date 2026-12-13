/**
 * Coordinate math. No DOM: plain numbers in, plain numbers out.
 *
 * Time axis is TIME-based (not index-based): a missing minute occupies real
 * space, so gaps in data are visible instead of silently collapsed.
 */
export class TimeScale {
  /** Plot width in CSS pixels. */
  width = 800;
  interval = 60;
  /** Pixels per bar. */
  spacing = 8;
  /**
   * VIRTUAL time at the right edge of the plot. Virtual time is real time
   * with collapsed breaks (closed sessions) removed; without breaks the two
   * are identical.
   */
  rightT = 0;
  minSpacing = 1.5;
  maxSpacing = 60;
  private breaks: { from: number; to: number }[] = [];
  private cum: number[] = [];

  /**
   * Real-time ranges [from, to) to collapse (e.g. nights and weekends for a
   * stock). Keeps the view anchored on the same real time.
   */
  setBreaks(breaks: readonly { from: number; to: number }[]): void {
    const anchor = this.real(this.rightT);
    this.breaks = breaks.filter((b) => b.to > b.from).slice().sort((x, y) => x.from - y.from);
    this.cum = [];
    let c = 0;
    for (const b of this.breaks) {
      this.cum.push(c);
      c += b.to - b.from;
    }
    this.rightT = this.virt(anchor);
  }

  getBreaks(): readonly { from: number; to: number }[] {
    return this.breaks;
  }

  /** Real -> virtual time. Times inside a break map to the break start. */
  virt(t: number): number {
    const br = this.breaks;
    if (!br.length) return t;
    let lo = 0;
    let hi = br.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((br[mid] as { from: number }).from <= t) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return t;
    const b = br[lo - 1] as { from: number; to: number };
    const before = this.cum[lo - 1] as number;
    return t < b.to ? b.from - before : t - before - (b.to - b.from);
  }

  /** Virtual -> real time. */
  real(v: number): number {
    const br = this.breaks;
    if (!br.length) return v;
    let lo = 0;
    let hi = br.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const b = br[mid] as { from: number; to: number };
      if (b.from - (this.cum[mid] as number) <= v) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return v;
    const b = br[lo - 1] as { from: number; to: number };
    return v + (this.cum[lo - 1] as number) + (b.to - b.from);
  }

  timeToX(t: number): number {
    return this.width - ((this.rightT - this.virt(t)) / this.interval) * this.spacing;
  }

  /** Center x of the bar opening at t. */
  barX(t: number): number {
    return this.timeToX(t) + this.spacing / 2;
  }

  private xToVirtual(x: number): number {
    return this.rightT - ((this.width - x) / this.spacing) * this.interval;
  }

  xToTime(x: number): number {
    return this.real(this.xToVirtual(x));
  }

  /** Open time of the bar under x. */
  barAt(x: number): number {
    return Math.floor(this.xToTime(x) / this.interval) * this.interval;
  }

  visibleRange(): { from: number; to: number } {
    return { from: this.xToTime(0) - this.interval, to: this.real(this.rightT) };
  }

  pan(dx: number): void {
    this.rightT -= (dx / this.spacing) * this.interval;
  }

  /** Zoom by factor (>1 zooms in) keeping the time under anchorX fixed. */
  zoom(factor: number, anchorX: number): void {
    const vAnchor = this.xToVirtual(anchorX);
    this.spacing = clamp(this.spacing * factor, this.minSpacing, this.maxSpacing);
    this.rightT = vAnchor + ((this.width - anchorX) / this.spacing) * this.interval;
  }

  /**
   * Switch interval keeping bar spacing (so candles keep their visual weight
   * and more history comes into view on higher timeframes).
   */
  setInterval(interval: number): void {
    if (interval === this.interval) return;
    this.interval = interval;
  }

  /** Right edge so that bar `lastT` sits `offsetBars` bars from the edge. */
  followLatest(lastT: number, offsetBars = 4): void {
    this.rightT = this.virt(lastT) + this.interval + offsetBars * this.interval;
  }
}

export class PriceScale {
  height = 400;
  min = 0;
  max = 1;
  /** Extra vertical zoom applied on top of auto range (1 = auto). */
  zoom = 1;
  /** Vertical shift as a fraction of range when user drags. */
  autoScale = true;
  padding = 0.08;
  /** Pixels at the top kept clear of data (e.g. for a legend). */
  topReservePx = 0;

  fit(lo: number, hi: number): void {
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return;
    if (hi - lo < 1e-9) {
      const d = Math.abs(hi) * 0.001 || 1;
      lo -= d;
      hi += d;
    }
    const mid = (lo + hi) / 2;
    const half = ((hi - lo) / 2) * (1 + this.padding * 2) / this.zoom;
    this.min = mid - half;
    this.max = mid + half;
    const res = this.topReservePx;
    if (res > 0 && this.height > res * 3) this.max = this.min + ((this.max - this.min) * this.height) / (this.height - res);
  }

  priceToY(p: number): number {
    return this.height - ((p - this.min) / (this.max - this.min)) * this.height;
  }

  yToPrice(y: number): number {
    return this.min + ((this.height - y) / this.height) * (this.max - this.min);
  }
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** "Nice" price ticks (1, 2, 2.5, 5 x 10^n). */
export function niceTicks(min: number, max: number, approxCount: number): { step: number; ticks: number[] } {
  if (!(max > min) || approxCount < 1) return { step: 0, ticks: [] };
  const raw = (max - min) / approxCount;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  const step = nice * mag;
  const ticks: number[] = [];
  const start = Math.ceil(min / step) * step;
  for (let v = start; v <= max + step * 1e-9; v += step) ticks.push(Math.round(v / step) * step);
  return { step, ticks };
}

const TIME_STEPS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800, 604800];

/** Time ticks at least `minPx` apart, aligned to round boundaries in the given UTC offset. */
export function timeTicks(scale: TimeScale, minPx: number, tzOffsetSec = 0): { step: number; ticks: number[] } {
  const secPerPx = scale.interval / scale.spacing;
  const need = secPerPx * minPx;
  const step = TIME_STEPS.find((s) => s >= need) ?? 604800;
  const { from, to } = scale.visibleRange();
  const ticks: number[] = [];
  const breaks = scale.getBreaks();
  let bi = 0;
  let lastX = -Infinity;
  let t = Math.ceil((from + tzOffsetSec) / step) * step - tzOffsetSec;
  for (let guard = 0; t <= to && guard < 5000; t += step, guard++) {
    while (bi < breaks.length && (breaks[bi] as { to: number }).to <= t) bi++;
    const b = breaks[bi];
    if (b && t >= b.from && t < b.to) continue; // inside a collapsed break
    const x = scale.timeToX(t);
    if (x - lastX < minPx * 0.75) continue;
    lastX = x;
    ticks.push(t);
  }
  return { step, ticks };
}

/** Decimal places that make sense for a price step. */
export function decimalsFor(step: number): number {
  if (!(step > 0)) return 2;
  return Math.max(0, Math.min(8, Math.ceil(-Math.log10(step) + 0.0001)));
}
