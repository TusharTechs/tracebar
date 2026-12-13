import { MarketSeries } from '../core/series.ts';
import { whichCameFirst } from '../core/firstTouch.ts';
import type { FirstTouchResult } from '../core/firstTouch.ts';
import { PriceScale, TimeScale, clamp, decimalsFor, niceTicks, timeTicks } from '../core/scale.ts';
import type { AggBar, Bar, BarInput, Tick } from '../core/types.ts';
import { DARK } from './theme.ts';
import type { Theme } from './theme.ts';

/**
 * DOM adapter + Canvas 2D renderer. All market logic lives in src/core; this
 * file only maps state to pixels and pointer input to state changes.
 */

export interface ChartOptions {
  symbol?: string;
  interval?: number;
  theme?: Partial<Theme>;
  /** Supply an existing series (e.g. shared with a feed controller). */
  series?: MarketSeries;
  /** Current time in UTC seconds; defaults to wall clock. */
  clock?: () => number;
  /** Bars kept to the right of the latest bar when following live. */
  rightOffsetBars?: number;
  /** Label of the data source, reported by inspect(). */
  source?: string;
  /** Minimum price decimals (e.g. 5 for EUR/USD). */
  priceDecimals?: number;
  /**
   * Collapse data gaps at least this long (seconds) instead of showing them
   * as missing data: use for closed sessions of stocks/ETFs/FX. 0 = never.
   */
  collapseGapsOver?: number;
}

export interface Marker {
  t: number;
  label: string;
  color?: string;
}

export interface Selection {
  parentT: number;
  interval: number;
  upper: number;
  lower: number;
}

export interface CrosshairInfo {
  t: number;
  price: number;
  bar: Bar | null;
  x: number;
  y: number;
}

export interface RenderMetrics {
  frames: number;
  lastMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  barsDrawn: number;
}

type Events = {
  crosshair: CrosshairInfo | null;
  click: { t: number; price: number; bar: Bar | null };
  selection: Selection | null;
  analysis: FirstTouchResult | null;
  viewport: { from: number; to: number; following: boolean };
  interval: number;
  render: { ms: number };
};
type Handler<K extends keyof Events> = (e: Events[K]) => void;

const AXIS_W = 88;
const AXIS_H = 26;
const HIT_PX = 8;

export function createChart(container: HTMLElement, options: ChartOptions = {}): TracebarChart {
  return new TracebarChart(container, options);
}

export class TracebarChart {
  readonly series: MarketSeries;
  readonly time = new TimeScale();
  readonly price = new PriceScale();
  private theme: Theme;
  private clock: () => number;
  private root: HTMLDivElement;
  private base: HTMLCanvasElement;
  private over: HTMLCanvasElement;
  private bctx: CanvasRenderingContext2D;
  private octx: CanvasRenderingContext2D;
  private dpr = 1;
  private cssW = 0;
  private cssH = 0;
  private raf = 0;
  private baseDirty = true;
  private overDirty = true;
  private destroyed = false;
  private abort = new AbortController();
  private ro: ResizeObserver;
  private unsubSeries: () => void;
  private handlers: { [K in keyof Events]?: Set<Handler<K>> } = {};
  private following = true;
  private rightOffset: number;
  private cross: { x: number; y: number } | null = null;
  private selection: Selection | null = null;
  private result: FirstTouchResult | null = null;
  private markers: Marker[] = [];
  private decimals = 2;
  private minDecimals = 2;
  private source = 'unspecified';
  private collapseOver = 0;
  private breaksForSize = -1;
  private frameTimes: number[] = [];
  private frames = 0;
  private barsDrawn = 0;
  // interaction state
  private pointers = new Map<number, { x: number; y: number }>();
  private lastPointerType = 'mouse';
  private drag:
    | { kind: 'pan'; x0: number; y0: number; rightT0: number; moved: boolean; t0: number; pointerType: string }
    | { kind: 'bound'; which: 'upper' | 'lower' }
    | { kind: 'price'; y0: number; zoom0: number }
    | { kind: 'pinch'; d0: number; spacing0: number; mid: number }
    | null = null;

  constructor(container: HTMLElement, o: ChartOptions) {
    this.series = o.series ?? new MarketSeries(o.symbol ?? 'SERIES');
    this.theme = { ...DARK, ...o.theme };
    this.clock = o.clock ?? (() => Date.now() / 1000);
    this.rightOffset = o.rightOffsetBars ?? 6;
    this.minDecimals = o.priceDecimals ?? 2;
    this.decimals = this.minDecimals;
    this.source = o.source ?? 'unspecified';
    this.collapseOver = o.collapseGapsOver ?? 0;
    this.time.interval = o.interval ?? 60;

    this.root = document.createElement('div');
    this.root.className = 'tracebar-root';
    this.root.tabIndex = 0;
    this.root.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;outline:none;touch-action:none;user-select:none;-webkit-user-select:none;';
    this.base = document.createElement('canvas');
    this.over = document.createElement('canvas');
    for (const c of [this.base, this.over]) {
      c.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;display:block;';
      this.root.appendChild(c);
    }
    this.over.style.cursor = 'crosshair';
    container.appendChild(this.root);
    const b = this.base.getContext('2d');
    const ov = this.over.getContext('2d');
    if (!b || !ov) throw new Error('Canvas 2D not available');
    this.bctx = b;
    this.octx = ov;

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.root);
    this.unsubSeries = this.series.onChange(() => this.onData());
    this.bindInput();
    this.resize();
    this.scrollToLatest();
  }

  // ---------------- public API ----------------

  on<K extends keyof Events>(ev: K, fn: Handler<K>): () => void {
    let set = this.handlers[ev] as Set<Handler<K>> | undefined;
    if (!set) {
      set = new Set();
      (this.handlers as Record<string, unknown>)[ev] = set;
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  private emit<K extends keyof Events>(ev: K, payload: Events[K]): void {
    const set = this.handlers[ev] as Set<Handler<K>> | undefined;
    if (set) for (const fn of set) fn(payload);
  }

  setHistory(bars: readonly BarInput[]): void {
    this.series.setHistory(bars);
    this.updateBreaks();
    this.scrollToLatest();
  }

  applyTick(t: Tick): void {
    this.series.applyTick(t);
  }

  applyConfirmed(b: BarInput): void {
    this.series.applyConfirmed(b);
  }

  get interval(): number {
    return this.time.interval;
  }

  setInterval(interval: number): void {
    if (interval === this.time.interval) return;
    // Keep the center of the view on the same moment.
    const centerV = this.time.virt(this.time.xToTime(this.time.width / 2));
    this.time.setInterval(interval);
    this.time.rightT = centerV + (this.time.width / 2 / this.time.spacing) * interval;
    if (this.following) this.scrollToLatest();
    else {
      // Never leave the viewport entirely outside the data.
      const first = this.series.m1.first();
      const last = this.series.m1.last();
      const { from, to } = this.time.visibleRange();
      if (last && from > last.t) this.scrollToLatest();
      else if (first && to < first.t) this.time.rightT = this.time.virt(first.t) + this.time.width / this.time.spacing * interval * 0.8;
    }
    this.invalidate();
    this.emit('interval', interval);
    this.emitViewport();
  }

  setTheme(theme: Partial<Theme>): void {
    this.theme = { ...this.theme, ...theme };
    this.invalidate();
  }

  setMarkers(markers: Marker[]): void {
    this.markers = markers.slice();
    this.invalidate();
  }

  /** Select a parent candle and boundaries for "Which Came First?". */
  setSelection(sel: Selection | null): void {
    this.selection = sel ? { ...sel } : null;
    this.recompute();
    this.emit('selection', this.selection ? { ...this.selection } : null);
  }

  getSelection(): Selection | null {
    return this.selection ? { ...this.selection } : null;
  }

  /** Select a candle with default boundaries near its extremes. */
  selectCandle(t: number, interval = this.time.interval): Selection | null {
    const bar = this.barAtTime(t, interval);
    if (!bar) return null;
    const r = bar.h - bar.l || bar.c * 0.001;
    const sel = { parentT: bar.t, interval, upper: round(bar.h - r * 0.18, this.decimals), lower: round(bar.l + r * 0.18, this.decimals) };
    this.setSelection(sel);
    return sel;
  }

  getAnalysis(): FirstTouchResult | null {
    return this.result;
  }

  scrollToLatest(): void {
    const last = this.series.bars(this.time.interval).at(-1);
    this.following = true;
    if (last) this.time.followLatest(last.t, this.rightOffset);
    this.invalidate();
    this.emitViewport();
  }

  /**
   * Frame a candle for reading: a width-aware bar spacing and the candle at
   * `frac` of the plot width (default ~2/3), so neighbours and room for labels
   * are both visible. Stops following the live edge.
   */
  frameCandle(t: number, frac = 0.66): void {
    const pw = this.time.width;
    if (!pw) return;
    const iv = this.time.interval;
    const k = Math.floor(t / iv) * iv;
    this.time.spacing = clamp(pw / 24, 10, 30);
    this.time.rightT = this.time.virt(k) + ((pw * (1 - frac) - this.time.spacing / 2) / this.time.spacing) * iv;
    this.following = false;
    this.invalidate();
    this.emitViewport();
  }

  /** Viewport state, for saving and restoring a view. */
  getViewport(): { rightT: number; spacing: number; following: boolean } {
    return { rightT: this.time.real(this.time.rightT), spacing: this.time.spacing, following: this.following };
  }

  setViewport(v: { rightT: number; spacing: number; following: boolean }): void {
    this.time.spacing = clamp(v.spacing, this.time.minSpacing, this.time.maxSpacing);
    if (v.following) {
      this.scrollToLatest();
      return;
    }
    this.time.rightT = this.time.virt(v.rightT);
    this.following = false;
    this.invalidate();
    this.emitViewport();
  }

  fitAll(): void {
    const bars = this.series.bars(this.time.interval);
    const first = bars[0];
    const last = bars.at(-1);
    if (!first || !last || !this.time.width) return;
    const n = (last.t - first.t) / this.time.interval + 1 + this.rightOffset;
    this.time.spacing = clamp(this.time.width / n, this.time.minSpacing, this.time.maxSpacing);
    this.scrollToLatest();
  }

  isFollowing(): boolean {
    return this.following;
  }

  resize(): void {
    if (this.destroyed) return;
    const r = this.root.getBoundingClientRect();
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const w = Math.max(1, Math.floor(r.width));
    const h = Math.max(1, Math.floor(r.height));
    if (w === this.cssW && h === this.cssH && dpr === this.dpr) return;
    this.cssW = w;
    this.cssH = h;
    this.dpr = dpr;
    for (const c of [this.base, this.over]) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    this.time.width = Math.max(10, w - AXIS_W);
    this.price.height = Math.max(10, h - AXIS_H);
    if (this.following) this.scrollToLatest();
    this.invalidate();
  }

  metrics(): RenderMetrics {
    const a = this.frameTimes.slice().sort((x, y) => x - y);
    const avg = a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
    const q = (p: number) => (a.length ? (a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))] as number) : 0);
    return { frames: this.frames, lastMs: this.frameTimes.at(-1) ?? 0, avgMs: avg, p50Ms: q(0.5), p95Ms: q(0.95), p99Ms: q(0.99), barsDrawn: this.barsDrawn };
  }

  /**
   * Structured, JSON-safe description of what the chart shows right now.
   * Intended for test harnesses and AI agents; contains only the visible
   * window summary, not the raw series.
   */
  inspect(): ChartSnapshot {
    const iv = this.time.interval;
    const { from, to } = this.time.visibleRange();
    const vis = this.visibleBars();
    const last = this.series.bars(iv).at(-1) ?? null;
    let hi = -Infinity;
    let lo = Infinity;
    let provisional = 0;
    for (const b of vis) {
      if (b.h > hi) hi = b.h;
      if (b.l < lo) lo = b.l;
      if (b.status === 'provisional') provisional++;
    }
    const ch = this.crosshairInfo();
    const holes = this.visibleHoles();
    return {
      version: 2,
      source: this.source,
      symbol: this.series.symbol,
      interval: iv,
      revision: this.series.revision,
      now: Math.floor(this.clock()),
      following: this.following,
      viewport: { from: Math.floor(from), to: Math.floor(to), barSpacingPx: round(this.time.spacing, 2), priceMin: this.price.min, priceMax: this.price.max, widthPx: this.cssW, heightPx: this.cssH },
      visible: {
        bars: vis.length,
        provisionalBars: provisional,
        high: Number.isFinite(hi) ? hi : null,
        low: Number.isFinite(lo) ? lo : null,
        firstT: vis[0]?.t ?? null,
        lastT: vis.at(-1)?.t ?? null,
        // from/to are the OPEN times of the first and last absent minute (inclusive):
        // {from: T, to: T, minutes: 1} is one missing minute starting at T.
        missingMinutes: holes.missing.map((g) => ({ from: g.from, to: g.to, minutes: (g.to - g.from) / 60 + 1 })),
        // Closed < 90 s ago and not yet received: provider delay, not (yet) missing.
        pendingMinutes: holes.pending.map((g) => ({ from: g.from, to: g.to, minutes: (g.to - g.from) / 60 + 1 })),
        formingMinute: Math.floor(this.clock() / 60) * 60,
        sessionBreaks: this.time.getBreaks().filter((b) => b.to >= from && b.from <= to).map((b) => ({ from: b.from, to: b.to })),
      },
      lastBar: last ? barJson(last) : null,
      crosshair: ch ? { t: ch.t, price: round(ch.price, this.decimals), bar: ch.bar ? barJson(ch.bar) : null } : null,
      selection: this.selection ? { ...this.selection } : null,
      analysis: this.result
        ? { verdict: this.result.verdict, certainty: this.result.certainty, basis: this.result.basis, decisiveMinute: this.result.decisiveIndex >= 0 ? this.result.decisiveIndex + 1 : null, present: this.result.present, expected: this.result.expected, reason: this.result.explanation, evidenceRevision: this.result.evidence }
        : null,
      // Lifetime counters for this chart's series (not the visible window).
      // gapsDetected/gapsRepaired count reconnect incidents found by a feed controller.
      counters: { ...this.series.counters },
      render: this.metrics(),
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.abort.abort();
    this.ro.disconnect();
    this.unsubSeries();
    this.handlers = {};
    this.root.remove();
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  // ---------------- internals ----------------

  /** Recompute collapsed breaks when the number of stored minutes changes. */
  private updateBreaks(): void {
    if (!this.collapseOver) return;
    const m1 = this.series.m1;
    if (m1.size === this.breaksForSize) return;
    this.breaksForSize = m1.size;
    // Snap break edges inward to 5-minute boundaries so 1m and 5m candles stay
    // on a uniform grid (no overlapping bars, barAt(barX(t)) === t).
    const Q = 300;
    const br = m1
      .gaps()
      .filter((g) => g.to - g.from + 60 >= this.collapseOver)
      .map((g) => ({ from: Math.ceil(g.from / Q) * Q, to: Math.floor((g.to + 60) / Q) * Q }))
      .filter((b) => b.to > b.from);
    this.time.setBreaks(br);
  }

  private onData(): void {
    this.updateBreaks();
    if (this.following) {
      const last = this.series.bars(this.time.interval).at(-1);
      if (last) this.time.followLatest(last.t, this.rightOffset);
    }
    this.recompute(false);
    this.invalidate();
  }

  private recompute(emit = true): void {
    const s = this.selection;
    const prev = this.result;
    this.result = s
      ? whichCameFirst({
          parentT: s.parentT,
          childInterval: 60,
          children: this.series.children(s.parentT, s.interval),
          upper: s.upper,
          lower: s.lower,
          closed: this.clock() >= s.parentT + s.interval,
        })
      : null;
    this.overDirty = true;
    this.baseDirty = true;
    this.schedule();
    const changed = !prev || !this.result || prev.verdict !== this.result.verdict || prev.basis !== this.result.basis || prev.decisiveIndex !== this.result.decisiveIndex || prev.present !== this.result.present;
    if (emit || changed) this.emit('analysis', this.result);
  }

  private invalidate(): void {
    this.baseDirty = true;
    this.overDirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.raf || this.destroyed) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  private emitViewport(): void {
    const { from, to } = this.time.visibleRange();
    this.emit('viewport', { from, to, following: this.following });
  }

  private barAtTime(t: number, interval: number): Bar | undefined {
    const k = Math.floor(t / interval) * interval;
    return interval === 60 ? this.series.m1.get(k) : this.series.agg(interval).get(k);
  }

  private visibleBars(): readonly Bar[] {
    const iv = this.time.interval;
    const { from, to } = this.time.visibleRange();
    if (iv === 60) {
      const [i, j] = this.series.m1.indexRange(from, to);
      return this.series.m1.all().slice(i, j);
    }
    const agg = this.series.agg(iv);
    const all = agg.all();
    return all.slice(agg.lowerBound(from), agg.lowerBound(to + 1));
  }

  /** Missing 1m runs in view, minus closed sessions; split into missing vs pending (provider grace). */
  private visibleHoles(): { missing: { from: number; to: number }[]; pending: { from: number; to: number }[] } {
    const m1 = this.series.m1;
    const first = m1.first();
    const last = m1.last();
    if (!first || !last) return { missing: [], pending: [] };
    const { from, to } = this.time.visibleRange();
    const a = Math.max(first.t, Math.floor(from / 60) * 60);
    const b = Math.min(last.t, Math.floor(to / 60) * 60);
    if (b <= a) return { missing: [], pending: [] };
    let gaps = m1.gaps({ from: a, to: b });
    // Collapsed breaks (closed sessions) are not missing data.
    if (this.collapseOver) gaps = gaps.filter((g) => g.to - g.from + 60 < this.collapseOver);
    // Grace period at the live edge: a minute that closed less than 90 s ago may
    // simply not have arrived yet (provider delay). It is pending, not missing.
    const graceT = this.clock() - 90;
    return { missing: gaps.filter((g) => g.to + 60 <= graceT).slice(0, 200), pending: gaps.filter((g) => g.to + 60 > graceT) };
  }

  private visibleGaps(): { from: number; to: number }[] {
    return this.visibleHoles().missing;
  }

  private crosshairInfo(): CrosshairInfo | null {
    if (!this.cross) return null;
    const { x, y } = this.cross;
    if (x > this.time.width || y > this.price.height) return null;
    const t = this.time.barAt(x);
    const bar = this.barAtTime(t, this.time.interval) ?? null;
    return { t, price: this.price.yToPrice(y), bar, x, y };
  }

  // ---------------- rendering ----------------

  private render(): void {
    if (this.destroyed) return;
    const t0 = performance.now();
    if (this.baseDirty) this.renderBase();
    if (this.overDirty) this.renderOverlay();
    this.baseDirty = false;
    this.overDirty = false;
    const dt = performance.now() - t0;
    this.frames++;
    this.frameTimes.push(dt);
    this.emit('render', { ms: dt });
    if (this.frameTimes.length > 240) this.frameTimes.shift();
  }

  private autoscale(bars: readonly Bar[]): void {
    let hi = -Infinity;
    let lo = Infinity;
    for (const b of bars) {
      if (b.h > hi) hi = b.h;
      if (b.l < lo) lo = b.l;
    }
    if (!Number.isFinite(hi)) {
      const last = this.series.m1.last();
      if (last) {
        hi = last.h;
        lo = last.l;
      }
    }
    // Keep both selected levels on screen while their candle is in view.
    const sel = this.selection;
    if (sel && Number.isFinite(hi)) {
      const x = this.time.barX(Math.floor(sel.parentT / this.time.interval) * this.time.interval);
      if (x >= 0 && x <= this.time.width) {
        hi = Math.max(hi, sel.upper);
        lo = Math.min(lo, sel.lower);
      }
    }
    this.price.fit(lo, hi);
  }

  private renderBase(): void {
    const ctx = this.bctx;
    const th = this.theme;
    const W = this.cssW;
    const H = this.cssH;
    const pw = this.time.width;
    const ph = this.price.height;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, W, H);

    const bars = this.visibleBars();
    if (this.series.m1.size === 0) {
      ctx.fillStyle = th.axisText;
      ctx.font = th.font;
      ctx.textAlign = 'center';
      ctx.fillText('Waiting for data…', pw / 2, ph / 2);
      return;
    }
    this.autoscale(bars);
    const pt = niceTicks(this.price.min, this.price.max, Math.max(2, Math.floor(ph / 56)));
    this.decimals = Math.max(this.minDecimals, decimalsFor(pt.step));
    const tz = -new Date().getTimezoneOffset() * 60;
    const tt = timeTicks(this.time, 90, tz);

    // grid
    ctx.strokeStyle = th.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const p of pt.ticks) {
      const y = crisp(this.price.priceToY(p));
      ctx.moveTo(0, y);
      ctx.lineTo(pw, y);
    }
    for (const t of tt.ticks) {
      const x = crisp(this.time.timeToX(t));
      ctx.moveTo(x, 0);
      ctx.lineTo(x, ph);
    }
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, pw, ph);
    ctx.clip();

    // gaps (missing intervals)
    const sp = this.time.spacing;
    for (const g of this.visibleGaps()) {
      const x0 = this.time.timeToX(g.from);
      const x1 = this.time.timeToX(g.to + 60);
      ctx.fillStyle = th.gap;
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), ph);
      if (x1 - x0 > 46) {
        ctx.fillStyle = th.gapText;
        ctx.font = th.font;
        ctx.textAlign = 'center';
        ctx.fillText(`missing ${(g.to - g.from) / 60 + 1}m`, (x0 + x1) / 2, 34);
      }
    }

    // collapsed session breaks: thin separator
    if (this.collapseOver) {
      const { from, to } = this.time.visibleRange();
      ctx.strokeStyle = th.axisLine;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      for (const b of this.time.getBreaks()) {
        if (b.to < from || b.from > to) continue;
        const x = crisp(this.time.timeToX(b.to));
        ctx.moveTo(x, 0);
        ctx.lineTo(x, ph);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      // Label the skipped time so a closure is never read as a data gap.
      ctx.font = th.font;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      let lastLx = -Infinity;
      for (const b of this.time.getBreaks()) {
        if (b.to < from || b.from > to) continue;
        const x = this.time.timeToX(b.to);
        if (x - lastLx < 70 || x < 24 || x > pw - 24) continue;
        lastLx = x;
        const hrs = (b.to - b.from) / 3600;
        const label = `closed ${hrs >= 36 ? Math.round(hrs / 24) + 'd' : Math.round(hrs) + 'h'}`;
        const w = ctx.measureText(label).width + 8;
        ctx.fillStyle = th.bg;
        ctx.fillRect(x - w / 2, ph - 34, w, 14);
        ctx.fillStyle = th.axisText;
        ctx.fillText(label, x, ph - 27);
      }
      ctx.textBaseline = 'alphabetic';
    }

    // selection band
    const sel = this.selection;
    if (sel && sel.interval === this.time.interval) {
      const x0 = this.time.timeToX(sel.parentT);
      ctx.fillStyle = th.selection;
      ctx.fillRect(x0, 0, sp, ph);
    }

    this.drawCandles(ctx, bars);
    ctx.restore();

    // last price line
    const lastBar = this.series.bars(this.time.interval).at(-1);
    if (lastBar) {
      const y = crisp(this.price.priceToY(lastBar.c));
      const col = lastBar.c >= lastBar.o ? th.up : th.down;
      ctx.strokeStyle = col;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(pw, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // markers (pins)
    for (const m of this.markers) {
      const x = this.time.barX(Math.floor(m.t / this.time.interval) * this.time.interval);
      if (x < -20 || x > pw + 20) continue;
      const b = this.barAtTime(m.t, this.time.interval);
      const y = b ? this.price.priceToY(b.h) - 10 : 16;
      ctx.fillStyle = m.color ?? th.warn;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - 5, y - 8);
      ctx.lineTo(x + 5, y - 8);
      ctx.closePath();
      ctx.fill();
      ctx.font = th.font;
      ctx.textAlign = 'center';
      ctx.fillText(m.label, x, y - 12);
    }

    // axes
    ctx.fillStyle = th.bg;
    ctx.fillRect(pw, 0, W - pw, H);
    ctx.fillRect(0, ph, W, H - ph);
    ctx.strokeStyle = th.axisLine;
    ctx.beginPath();
    ctx.moveTo(crisp(pw), 0);
    ctx.lineTo(crisp(pw), ph);
    ctx.moveTo(0, crisp(ph));
    ctx.lineTo(pw, crisp(ph));
    ctx.stroke();
    ctx.font = th.font;
    ctx.fillStyle = th.axisText;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    // Price-axis badges (last price, selected levels) are laid out together so
    // they never overlap: stacked with a leader line to their true price.
    const badges: { y: number; text: string; bg: string; fg: string }[] = [];
    if (lastBar) badges.push({ y: this.price.priceToY(lastBar.c), text: fmtPrice(lastBar.c, this.decimals), bg: lastBar.c >= lastBar.o ? th.up : th.down, fg: '#fff' });
    const selB = this.selection;
    if (selB) {
      badges.push({ y: this.price.priceToY(selB.upper), text: '▲ ' + fmtPrice(selB.upper, this.decimals), bg: th.upper, fg: '#0d1117' });
      badges.push({ y: this.price.priceToY(selB.lower), text: '▼ ' + fmtPrice(selB.lower, this.decimals), bg: th.lower, fg: '#0d1117' });
    }
    const placed = layoutBadges(badges.filter((b) => b.y >= -9 && b.y <= ph + 9), 18, 9, ph - 9);
    for (const p of pt.ticks) {
      const y = this.price.priceToY(p);
      if (y < 6 || y > ph - 6) continue;
      if (placed.some((b) => Math.abs(b.at - y) < 14)) continue; // a badge owns this spot
      ctx.fillText(fmtPrice(p, this.decimals), pw + 8, y);
    }
    ctx.textAlign = 'center';
    for (const t of tt.ticks) {
      const x = this.time.timeToX(t);
      if (x < 20 || x > pw - 20) continue;
      ctx.fillText(fmtTimeTick(t, tt.step), x, ph + AXIS_H / 2);
    }
    for (const b of placed) {
      if (Math.abs(b.at - b.y) > 1.5) {
        ctx.strokeStyle = b.bg;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pw - 6, crisp(b.y));
        ctx.lineTo(pw + 1, crisp(b.at));
        ctx.stroke();
      }
      this.axisLabel(ctx, b.text, b.at, b.bg, b.fg);
    }
    // Time zone of the axis labels.
    ctx.fillStyle = th.axisText;
    ctx.textAlign = 'center';
    ctx.fillText(tzLabel(), pw + AXIS_W / 2, ph + AXIS_H / 2);
    ctx.textBaseline = 'alphabetic';
  }

  /**
   * Candles are laid out in DEVICE pixels: integer wick and body positions,
   * body width chosen so the wick is exactly centred. No half-pixel blur at
   * any devicePixelRatio.
   */
  private drawCandles(ctx: CanvasRenderingContext2D, bars: readonly Bar[]): void {
    const th = this.theme;
    const dpr = this.dpr;
    const sp = this.time.spacing;
    const wickW = Math.max(1, Math.floor(dpr));
    let bodyW = Math.max(wickW, Math.floor(sp * 0.72 * dpr));
    if ((bodyW - wickW) % 2) bodyW -= 1;
    const side = (bodyW - wickW) / 2;
    const now = this.clock();
    const groups = {
      up: { wick: new Path2D(), body: new Path2D(), hollow: new Path2D() },
      down: { wick: new Path2D(), body: new Path2D(), hollow: new Path2D() },
    };
    const incomplete: number[] = [];
    for (const b of bars) {
      const xc = this.time.barX(b.t);
      const xd = Math.round(xc * dpr) - Math.floor(wickW / 2);
      const g = b.c >= b.o ? groups.up : groups.down;
      const yh = Math.round(this.price.priceToY(b.h) * dpr);
      const yl = Math.round(this.price.priceToY(b.l) * dpr);
      const yo = Math.round(this.price.priceToY(b.o) * dpr);
      const yc = Math.round(this.price.priceToY(b.c) * dpr);
      const top = Math.min(yo, yc);
      const bh = Math.max(wickW, Math.abs(yo - yc));
      const bx = xd - side;
      if (b.status === 'provisional' && bodyW >= 3 * wickW) {
        // Hollow body: wick only outside the body so the outline stays readable.
        g.wick.rect(xd, yh, wickW, Math.max(0, top - yh));
        g.wick.rect(xd, top + bh, wickW, Math.max(0, yl - top - bh));
        g.hollow.rect(bx + wickW / 2, top + wickW / 2, bodyW - wickW, Math.max(0, bh - wickW));
      } else {
        g.wick.rect(xd, yh, wickW, Math.max(wickW, yl - yh));
        g.body.rect(bx, top, bodyW, bh);
      }
      const agg = b as Partial<AggBar>;
      if (agg.expected && agg.present !== undefined && agg.present < agg.expected) {
        const forming = b.t + this.time.interval > now && !agg.openUnknown;
        if (!forming) incomplete.push(xc);
      }
    }
    this.barsDrawn = bars.length;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (const k of ['up', 'down'] as const) {
      const g = groups[k];
      const solid = k === 'up' ? th.up : th.down;
      const prov = k === 'up' ? th.upProvisional : th.downProvisional;
      ctx.fillStyle = solid;
      ctx.fill(g.wick);
      ctx.fill(g.body);
      ctx.fillStyle = prov;
      ctx.globalAlpha = 0.18;
      ctx.fill(g.hollow);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = solid;
      ctx.lineWidth = wickW;
      ctx.setLineDash(bodyW >= 6 * wickW ? [2 * wickW, 2 * wickW] : []);
      ctx.stroke(g.hollow);
      ctx.setLineDash([]);
    }
    ctx.restore();
    if (incomplete.length) {
      ctx.fillStyle = th.warn;
      const y = this.price.height - 6;
      for (const x of incomplete) {
        ctx.beginPath();
        ctx.arc(x, y, Math.min(3, Math.max(1.5, sp * 0.15)), 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private axisLabel(ctx: CanvasRenderingContext2D, text: string, y: number, bg: string, fg: string): void {
    const pw = this.time.width;
    ctx.fillStyle = bg;
    ctx.fillRect(pw + 1, Math.round(y - 9), AXIS_W - 1, 18);
    ctx.fillStyle = fg;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, pw + 8, y);
  }

  private renderOverlay(): void {
    const ctx = this.octx;
    const th = this.theme;
    const pw = this.time.width;
    const ph = this.price.height;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssW, this.cssH);
    ctx.font = th.font;

    // boundaries
    const sel = this.selection;
    if (sel) {
      for (const which of ['upper', 'lower'] as const) {
        const p = sel[which];
        const y = this.price.priceToY(p);
        if (y < -2 || y > ph + 2) continue;
        const col = which === 'upper' ? th.upper : th.lower;
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, crisp(y));
        ctx.lineTo(pw, crisp(y));
        ctx.stroke();
        // drag handle near the selected candle
        const x = sel.interval === this.time.interval ? this.time.barX(sel.parentT) : pw - 40;
        ctx.fillStyle = col;
        ctx.fillRect(clamp(x, 8, pw - 8) - 7, y - 4, 14, 8);
      }
      // per-child trace under the selected candle
      const r = this.result;
      if (r && sel.interval === this.time.interval && sel.interval > 60) {
        const xc = this.time.barX(sel.parentT);
        const n = r.trace.length;
        const cell = clamp(this.time.spacing / n, 3, 10);
        const x0 = xc - (cell * n) / 2;
        const y = ph - 18;
        r.trace.forEach((c, i) => {
          ctx.fillStyle = !c.present ? th.warn : c.hitUpper && c.hitLower ? '#a371f7' : c.hitUpper ? th.upper : c.hitLower ? th.lower : th.axisLine;
          if (!c.present) {
            ctx.strokeStyle = th.warn;
            ctx.strokeRect(x0 + i * cell + 0.5, y + 0.5, cell - 2, cell - 2);
          } else ctx.fillRect(x0 + i * cell, y, cell - 1, cell - 1);
          if (i === r.decisiveIndex) {
            ctx.fillStyle = th.labelText;
            ctx.fillRect(x0 + i * cell, y + cell + 1, cell - 1, 2);
          }
        });
      }
    }

    // crosshair
    const ch = this.crosshairInfo();
    if (ch) {
      const x = crisp(this.time.barX(ch.t));
      const y = crisp(ch.y);
      ctx.strokeStyle = th.crosshair;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, ph);
      ctx.moveTo(0, y);
      ctx.lineTo(pw, y);
      ctx.stroke();
      ctx.setLineDash([]);
      this.axisLabel(ctx, fmtPrice(ch.price, this.decimals), ch.y, th.labelBg, th.labelText);
      const label = fmtFullTime(ch.t);
      ctx.font = th.font;
      const tw = ctx.measureText(label).width + 14;
      const lx = clamp(x - tw / 2, 0, pw - tw);
      ctx.fillStyle = th.labelBg;
      ctx.fillRect(lx, ph + 1, tw, AXIS_H - 2);
      ctx.fillStyle = th.labelText;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, lx + tw / 2, ph + AXIS_H / 2);
    }

    // legend
    const lb = ch?.bar ?? this.series.bars(this.time.interval).at(-1) ?? null;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    let lx = 10;
    let ly = 8;
    // Wrap onto a new line instead of running into the price axis on narrow screens.
    const put = (s: string, c: string) => {
      const w = ctx.measureText(s).width;
      if (lx > 10 && lx + w > pw - 8) {
        lx = 10;
        ly += 15;
      }
      ctx.fillStyle = c;
      ctx.fillText(s, lx, ly);
      lx += w + 8;
    };
    put(`${this.series.symbol} · ${this.time.interval / 60}m`, th.labelText);
    if (lb) {
      const col = lb.c >= lb.o ? th.up : th.down;
      put(`O ${fmtPrice(lb.o, this.decimals)}`, col);
      put(`H ${fmtPrice(lb.h, this.decimals)}`, col);
      put(`L ${fmtPrice(lb.l, this.decimals)}`, col);
      put(`C ${fmtPrice(lb.c, this.decimals)}`, col);
      const chg = ((lb.c - lb.o) / lb.o) * 100;
      put(`${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`, col);
      put(lb.status === 'confirmed' ? '● confirmed' : '◌ provisional', lb.status === 'confirmed' ? th.axisText : th.warn);
      const agg = lb as Partial<AggBar>;
      if (agg.expected && agg.present !== undefined && agg.present < agg.expected) put(`${agg.present}/${agg.expected} min`, th.warn);
    }
    ctx.textBaseline = 'alphabetic';
    // Keep candles out from under the legend: reserve its height at the top of the price range.
    const reserve = ly + 12;
    if (reserve !== this.price.topReservePx) {
      this.price.topReservePx = reserve;
      this.baseDirty = true;
      this.schedule();
    }
  }

  // ---------------- input ----------------

  private local(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const r = this.root.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private hitBoundary(x: number, y: number): 'upper' | 'lower' | null {
    const s = this.selection;
    if (!s || x > this.time.width) return null;
    const du = Math.abs(this.price.priceToY(s.upper) - y);
    const dl = Math.abs(this.price.priceToY(s.lower) - y);
    // Touch needs a bigger target than a mouse.
    const tol = this.lastPointerType === 'mouse' ? HIT_PX : HIT_PX * 2.5;
    if (Math.min(du, dl) > tol) return null;
    return du <= dl ? 'upper' : 'lower';
  }

  private bindInput(): void {
    const sig = { signal: this.abort.signal };
    const el = this.over;

    el.addEventListener(
      'pointerdown',
      (e) => {
        this.root.focus({ preventScroll: true });
        this.lastPointerType = e.pointerType;
        const p = this.local(e);
        this.pointers.set(e.pointerId, p);
        el.setPointerCapture(e.pointerId);
        if (this.pointers.size === 2) {
          const [a, b] = [...this.pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
          this.drag = { kind: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, spacing0: this.time.spacing, mid: (a.x + b.x) / 2 };
          this.cross = null;
          return;
        }
        const hb = this.hitBoundary(p.x, p.y);
        if (hb) {
          this.drag = { kind: 'bound', which: hb };
          return;
        }
        if (p.x > this.time.width) {
          this.drag = { kind: 'price', y0: p.y, zoom0: this.price.zoom };
          return;
        }
        this.drag = { kind: 'pan', x0: p.x, y0: p.y, rightT0: this.time.rightT, moved: false, t0: performance.now(), pointerType: e.pointerType };
        if (e.pointerType !== 'mouse') {
          this.cross = p;
          this.overDirty = true;
          this.schedule();
        }
      },
      sig,
    );

    el.addEventListener(
      'pointermove',
      (e) => {
        const p = this.local(e);
        if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, p);
        const d = this.drag;
        if (!d) {
          this.cross = p;
          el.style.cursor = this.hitBoundary(p.x, p.y) ? 'ns-resize' : p.x > this.time.width ? 'ns-resize' : 'crosshair';
          this.overDirty = true;
          this.schedule();
          this.emit('crosshair', this.crosshairInfo());
          return;
        }
        if (d.kind === 'pinch' && this.pointers.size >= 2) {
          const [a, b] = [...this.pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
          const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
          const target = clamp(d.spacing0 * (dist / d0Safe(d.d0)), this.time.minSpacing, this.time.maxSpacing);
          this.time.zoom(target / this.time.spacing, (a.x + b.x) / 2);
          this.following = false;
          this.invalidate();
          this.emitViewport();
        } else if (d.kind === 'pan') {
          const dx = p.x - d.x0;
          if (!d.moved && Math.hypot(dx, p.y - d.y0) > 4) d.moved = true;
          if (d.moved) {
            this.time.rightT = d.rightT0;
            this.time.pan(dx);
            this.following = this.isAtLiveEdge();
            if (d.pointerType !== 'mouse') this.cross = null;
            else this.cross = p;
            this.invalidate();
            this.emitViewport();
          }
        } else if (d.kind === 'bound' && this.selection) {
          const price = round(this.price.yToPrice(p.y), this.decimals);
          const s = this.selection;
          if (d.which === 'upper') s.upper = Math.max(price, s.lower + Math.pow(10, -this.decimals));
          else s.lower = Math.min(price, s.upper - Math.pow(10, -this.decimals));
          this.cross = p;
          this.recompute();
          this.emit('selection', { ...s });
        } else if (d.kind === 'price') {
          const f = Math.exp(-(p.y - d.y0) / 150);
          this.price.zoom = clamp(d.zoom0 * f, 0.2, 8);
          this.invalidate();
        }
      },
      sig,
    );

    const end = (e: PointerEvent) => {
      const d = this.drag;
      this.pointers.delete(e.pointerId);
      if (e.type === 'pointerup' && d?.kind === 'pan' && !d.moved && performance.now() - d.t0 < 500) {
        const p = this.local(e);
        const t = this.time.barAt(p.x);
        const bar = this.barAtTime(t, this.time.interval) ?? null;
        this.emit('click', { t, price: this.price.yToPrice(p.y), bar });
      }
      if (d?.kind === 'pinch' && this.pointers.size === 1) {
        const [rest] = [...this.pointers.values()] as [{ x: number; y: number }];
        this.drag = { kind: 'pan', x0: rest.x, y0: rest.y, rightT0: this.time.rightT, moved: true, t0: 0, pointerType: 'touch' };
        return;
      }
      if (this.pointers.size === 0) this.drag = null;
      if (e.pointerType !== 'mouse') {
        // keep crosshair visible after a tap so the legend shows the bar
        this.overDirty = true;
        this.schedule();
      }
    };
    el.addEventListener('pointerup', end, sig);
    el.addEventListener('pointercancel', end, sig);
    el.addEventListener(
      'pointerleave',
      (e) => {
        if (e.pointerType === 'mouse' && !this.drag) {
          this.cross = null;
          this.overDirty = true;
          this.schedule();
          this.emit('crosshair', null);
        }
      },
      sig,
    );

    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const p = this.local(e);
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
        const dx = e.deltaX * unit;
        const dy = e.deltaY * unit;
        if (Math.abs(dx) > Math.abs(dy) && !e.ctrlKey) {
          this.time.pan(-dx);
          this.following = this.isAtLiveEdge();
        } else {
          const f = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.002));
          // Anchor at the live edge when following, so zoom does not detach.
          const anchor = this.following ? this.time.width : Math.min(p.x, this.time.width);
          this.time.zoom(f, anchor);
          if (this.following) {
            const last = this.series.bars(this.time.interval).at(-1);
            if (last) this.time.followLatest(last.t, this.rightOffset);
          }
        }
        this.invalidate();
        this.emitViewport();
      },
      { signal: this.abort.signal, passive: false },
    );

    el.addEventListener(
      'dblclick',
      (e) => {
        const p = this.local(e);
        if (p.x > this.time.width) this.price.zoom = 1;
        else {
          this.time.spacing = 8;
          this.price.zoom = 1;
          this.scrollToLatest();
        }
        this.invalidate();
      },
      sig,
    );

    this.root.addEventListener(
      'keydown',
      (e) => {
        const k = e.key;
        let handled = true;
        if (k === 'ArrowLeft') this.time.pan(80);
        else if (k === 'ArrowRight') this.time.pan(-80);
        else if (k === '+' || k === '=') this.time.zoom(1.2, this.time.width);
        else if (k === '-' || k === '_') this.time.zoom(1 / 1.2, this.time.width);
        else if (k === 'End') this.scrollToLatest();
        else handled = false;
        if (handled) {
          e.preventDefault();
          this.following = k === 'End' || this.isAtLiveEdge();
          this.invalidate();
          this.emitViewport();
        }
      },
      sig,
    );
  }

  private isAtLiveEdge(): boolean {
    const last = this.series.bars(this.time.interval).at(-1);
    if (!last) return true;
    const x = this.time.barX(last.t);
    return x <= this.time.width - this.time.spacing && x >= this.time.width - this.time.spacing * (this.rightOffset + 2);
  }
}

function d0Safe(d: number): number {
  return d || 1;
}

export interface ChartSnapshot {
  version: 2;
  source: string;
  symbol: string;
  interval: number;
  revision: number;
  now: number;
  following: boolean;
  viewport: { from: number; to: number; barSpacingPx: number; priceMin: number; priceMax: number; widthPx: number; heightPx: number };
  visible: {
    bars: number;
    provisionalBars: number;
    high: number | null;
    low: number | null;
    firstT: number | null;
    lastT: number | null;
    missingMinutes: { from: number; to: number; minutes: number }[];
    pendingMinutes: { from: number; to: number; minutes: number }[];
    formingMinute: number;
    sessionBreaks: { from: number; to: number }[];
  };
  lastBar: ReturnType<typeof barJson> | null;
  crosshair: { t: number; price: number; bar: ReturnType<typeof barJson> | null } | null;
  selection: Selection | null;
  analysis: { verdict: string; certainty: string; basis: string; decisiveMinute: number | null; present: number; expected: number; reason: string; evidenceRevision: string } | null;
  counters: Record<string, number>;
  render: RenderMetrics;
}

function barJson(b: Bar) {
  const a = b as Partial<AggBar>;
  // A provisional bar's v is the number of live price observations we built it
  // from, not exchange volume; only provider bars carry the provider's volume.
  return {
    t: b.t,
    iso: new Date(b.t * 1000).toISOString(),
    o: b.o,
    h: b.h,
    l: b.l,
    c: b.c,
    status: b.status,
    ...(b.status === 'provisional' ? { observations: b.v } : { providerVolume: b.v }),
    ...(a.expected ? { present: a.present, expected: a.expected } : {}),
  };
}

/** Stack labels (sorted by y) at least `h` apart within [min, max]. */
export function layoutBadges<T extends { y: number }>(items: T[], h: number, min: number, max: number): (T & { at: number })[] {
  const out = items.map((b) => ({ ...b, at: clamp(b.y, min, max) })).sort((a, b) => a.at - b.at);
  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1] as { at: number };
    const cur = out[i] as { at: number };
    if (cur.at < prev.at + h) cur.at = prev.at + h;
  }
  // Push back up if the stack ran off the bottom.
  for (let i = out.length - 1; i >= 0; i--) {
    const cur = out[i] as { at: number };
    const limit = i === out.length - 1 ? max : (out[i + 1] as { at: number }).at - h;
    if (cur.at > limit) cur.at = limit;
  }
  return out;
}

let tzCache = '';
/** Short name of the viewer's time zone, e.g. "GMT+5:30" or "UTC". */
export function tzLabel(): string {
  if (tzCache) return tzCache;
  try {
    tzCache = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName')?.value ?? 'local';
  } catch {
    tzCache = 'local';
  }
  return tzCache;
}

function crisp(v: number): number {
  return Math.round(v) + 0.5;
}

function round(x: number, d: number): number {
  const m = Math.pow(10, d);
  return Math.round(x * m) / m;
}

export function fmtPrice(p: number, d: number): string {
  return p.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

const pad = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtTimeTick(t: number, step: number): string {
  const d = new Date(t * 1000);
  if (step >= 86400 || (d.getHours() === 0 && d.getMinutes() === 0)) return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtFullTime(t: number): string {
  const d = new Date(t * 1000);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
