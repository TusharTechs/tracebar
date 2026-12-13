import { MarketSeries } from '../src/core/series.ts';
import { whichCameFirst, headline } from '../src/core/firstTouch.ts';
import type { BarInput } from '../src/core/types.ts';
import { CONFIG, SYMBOLS, findSymbol } from './config.ts';
import type { SymbolInfo } from './config.ts';
import { TwelveDataRest, TwelveDataStream } from './twelvedata.ts';
import type { PriceEvent } from './twelvedata.ts';

/**
 * Relay hub. One MarketSeries per symbol (the same core code the browser
 * runs), fed by the shared upstream stream (provisional) and periodic REST
 * confirmations. Clients get a snapshot plus a sequence watermark, then
 * live deltas, so a refresh or reconnect never loses or double-counts ticks.
 */

export interface Subscriber {
  send(msg: object): void;
  symbols: Set<string>;
}

export interface MarketStatus {
  state: 'open' | 'closed' | 'unknown';
  source: 'provider' | 'schedule';
  reason: string;
  lastDataT: number | null;
}

class Channel {
  readonly info: SymbolInfo;
  readonly series: MarketSeries;
  subs = new Set<Subscriber>();
  // Monotonic across restarts, so clients never mistake new ticks for replays.
  seq = Date.now() * 1000;
  loaded: Promise<void> | null = null;
  loadedAt = 0;
  lastTickAt = 0;
  lastConfirmAt = 0;
  lastConfirmedT = 0;
  providerOpen: boolean | null = null;
  providerOpenAt = 0;
  error: string | null = null;

  constructor(info: SymbolInfo) {
    this.info = info;
    this.series = new MarketSeries(info.id, 20_000);
  }
}

export class Hub {
  readonly rest: TwelveDataRest;
  readonly stream: TwelveDataStream;
  private channels = new Map<string, Channel>();
  private poller: ReturnType<typeof setInterval>;
  private statusTimer: ReturnType<typeof setInterval>;
  readonly startedAt = Date.now();

  constructor(apiKey: string) {
    this.rest = new TwelveDataRest(apiKey);
    this.stream = new TwelveDataStream(apiKey, (e) => this.onPrice(e), () => this.broadcastStatus());
    for (const s of SYMBOLS) this.channels.set(s.id, new Channel(s));
    this.poller = setInterval(() => void this.pollConfirmations(), 15_000);
    this.statusTimer = setInterval(() => this.broadcastStatus(), 20_000);
  }

  channel(id: string): Channel | undefined {
    return this.channels.get(id);
  }

  /** Load or top up history. Reconciles the overlap with what we already hold. */
  async ensureHistory(id: string): Promise<Channel> {
    const ch = this.channels.get(id);
    if (!ch) throw new Error('unknown symbol');
    // Top up at most every 10 minutes, whether or not anyone is subscribed: a
    // symbol that sat idle for hours must not be served with a hole.
    const last = ch.series.m1.last();
    const behind = !last || Date.now() / 1000 - last.t > 5 * 60;
    const stale = Date.now() - ch.loadedAt > 10 * 60_000 && (ch.subs.size === 0 || behind);
    if (!ch.loaded || (stale && !this.rest.lowOnCredits)) {
      const p = (async () => {
        const last = ch.series.m1.last();
        const minutes = last ? Math.ceil((Date.now() / 1000 - last.t) / 60) + 10 : CONFIG.historyBars;
        const bars = await this.rest.timeSeries(id, Math.min(CONFIG.historyBars, minutes));
        this.applyConfirmed(ch, bars);
        ch.loadedAt = Date.now();
        ch.error = null;
      })();
      ch.loaded = p;
      p.catch((e: unknown) => {
        ch.error = e instanceof Error ? e.message : 'history failed';
        // Never keep a rejected promise: serve what we hold, retry the top-up later.
        ch.loaded = ch.series.m1.size ? Promise.resolve() : null;
      });
    }
    await ch.loaded;
    return ch;
  }

  /** Only closed minutes become confirmed; the provider's forming minute is ignored. */
  private applyConfirmed(ch: Channel, bars: BarInput[]): BarInput[] {
    const nowS = Date.now() / 1000;
    const closed = bars.filter((b) => b.t + 60 <= nowS - 2);
    const before = ch.series.revision;
    const changed: BarInput[] = [];
    for (const b of closed) {
      const out = ch.series.applyConfirmed(b);
      if (out === 'inserted' || out === 'updated') changed.push(b);
    }
    if (closed.length) ch.lastConfirmedT = Math.max(ch.lastConfirmedT, closed[closed.length - 1]!.t);
    ch.lastConfirmAt = Date.now();
    if (changed.length && ch.series.revision !== before) {
      const msg = { type: 'bars', s: ch.info.id, rev: ch.series.revision, bars: changed.map((b) => [b.t, b.o, b.h, b.l, b.c, b.v ?? 0, 'c']) };
      for (const sub of ch.subs) sub.send(msg);
    }
    return changed;
  }

  private onPrice(e: PriceEvent): void {
    const ch = this.channels.get(e.symbol);
    if (!ch) return;
    ch.seq++;
    ch.lastTickAt = Date.now();
    const out = ch.series.applyTick({ ts: e.ts, price: e.price, seq: ch.seq });
    if (out !== 'applied') return;
    const msg = { type: 'tick', s: e.symbol, t: e.ts, p: e.price, q: ch.seq };
    for (const sub of ch.subs) sub.send(msg);
  }

  subscribe(sub: Subscriber, id: string): boolean {
    const ch = this.channels.get(id);
    if (!ch) return false;
    ch.subs.add(sub);
    sub.symbols.add(id);
    this.updateUpstream();
    sub.send(this.statusMessage(ch));
    return true;
  }

  unsubscribe(sub: Subscriber, id: string): void {
    this.channels.get(id)?.subs.delete(sub);
    sub.symbols.delete(id);
    this.updateUpstream();
  }

  dropSubscriber(sub: Subscriber): void {
    for (const id of [...sub.symbols]) this.unsubscribe(sub, id);
  }

  private updateUpstream(): void {
    const wanted = [...this.channels.values()].filter((c) => c.subs.size > 0 && this.marketStatus(c).state !== 'closed').map((c) => c.info.id);
    this.stream.setWanted(wanted);
  }

  /**
   * Confirm recent minutes for watched, open markets. Cadence adapts to the
   * remaining daily credit balance; stops entirely near the floor.
   */
  private async pollConfirmations(): Promise<void> {
    const left = this.rest.creditsLeft;
    const every = left === null || left > 300 ? 120_000 : left > 120 ? 300_000 : Infinity;
    for (const ch of this.channels.values()) {
      if (!ch.subs.size || !ch.loaded || this.rest.lowOnCredits) continue;
      if (this.marketStatus(ch).state === 'closed') {
        // One last confirmation pass after the close, so the session's final
        // minutes do not stay provisional all night.
        const lb = ch.series.m1.last();
        if (!lb || lb.status === 'confirmed' || Date.now() - ch.lastConfirmAt < 120_000) continue;
      }
      // Catch up faster while recent minutes are missing or still provisional.
      const nowS = Math.floor(Date.now() / 1000 / 60) * 60;
      const recent = ch.series.m1.range(nowS - 10 * 60, nowS - 120);
      const holes = ch.series.m1.gaps({ from: nowS - 10 * 60, to: nowS - 120 }).length > 0 || recent.some((b) => b.status === 'provisional');
      const cadence = holes && (left === null || left > 200) ? 60_000 : every;
      if (Date.now() - ch.lastConfirmAt < cadence) continue;
      ch.lastConfirmAt = Date.now();
      try {
        const sinceMin = Math.ceil((Date.now() / 1000 - ch.lastConfirmedT) / 60) + 2;
        const bars = await this.rest.timeSeries(ch.info.id, Math.min(CONFIG.historyBars, Math.max(4, sinceMin)));
        this.applyConfirmed(ch, bars);
      } catch {
        /* status reports provider errors */
      }
    }
    void this.refreshProviderStatus();
  }

  /** Provider market-open flag, at most every 30 min per watched non-crypto symbol. */
  private async refreshProviderStatus(): Promise<void> {
    for (const ch of this.channels.values()) {
      if (ch.info.schedule === '24x7' || !ch.subs.size || this.rest.lowOnCredits) continue;
      if (Date.now() - ch.providerOpenAt < 30 * 60_000) continue;
      ch.providerOpenAt = Date.now();
      try {
        ch.providerOpen = await this.rest.isMarketOpen(ch.info.id);
        this.updateUpstream();
        this.broadcastStatus();
      } catch {
        /* keep schedule-based status */
      }
    }
  }

  marketStatus(ch: Channel): MarketStatus {
    const last = ch.series.m1.last();
    const lastDataT = last ? last.t : null;
    if (ch.info.schedule === '24x7') return { state: 'open', source: 'schedule', reason: 'Trades 24/7', lastDataT };
    if (ch.info.schedule === 'fx' && fxWeekend(new Date())) {
      // Spot FX closes Fri 17:00 to Sun 17:00 New York. Any quotes in this window are not a live market.
      return { state: 'closed', source: 'schedule', reason: 'Weekend — FX market closed (reopens Sun 17:00 New York)', lastDataT };
    }
    if (ch.providerOpen !== null && Date.now() - ch.providerOpenAt < 45 * 60_000) {
      return { state: ch.providerOpen ? 'open' : 'closed', source: 'provider', reason: ch.providerOpen ? 'Provider reports market open' : 'Provider reports market closed', lastDataT };
    }
    const now = new Date();
    if (ch.info.schedule === 'us-equity') {
      const ny = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now);
      const wd = ny.find((p) => p.type === 'weekday')?.value ?? '';
      const h = Number(ny.find((p) => p.type === 'hour')?.value ?? 0) % 24;
      const m = Number(ny.find((p) => p.type === 'minute')?.value ?? 0);
      const mins = h * 60 + m;
      const open = !['Sat', 'Sun'].includes(wd) && mins >= 570 && mins < 960;
      return { state: open ? 'open' : 'closed', source: 'schedule', reason: open ? 'Regular session (holidays not modelled)' : wd === 'Sat' || wd === 'Sun' ? 'Weekend — US market closed' : 'Outside regular session', lastDataT };
    }
    // FX: provider data decides; treat fresh data as open.
    const fresh = lastDataT !== null && Date.now() / 1000 - lastDataT < 15 * 60;
    return { state: fresh ? 'open' : 'unknown', source: 'schedule', reason: fresh ? 'Provider is publishing quotes' : 'No recent provider data', lastDataT };
  }

  statusMessage(ch: Channel): object {
    return {
      type: 'status',
      s: ch.info.id,
      market: this.marketStatus(ch),
      upstream: this.stream.state === 'open' && !this.stream.active.has(ch.info.id) && this.stream.failed.has(ch.info.id) ? 'unavailable' : this.stream.state,
      lastTickAt: ch.lastTickAt || null,
      lastConfirmAt: ch.lastConfirmAt || null,
      confirmations: this.rest.lowOnCredits ? 'paused-credit-budget' : 'active',
      error: ch.error,
    };
  }

  private broadcastStatus(): void {
    for (const ch of this.channels.values()) {
      if (!ch.subs.size) continue;
      const msg = this.statusMessage(ch);
      for (const sub of ch.subs) sub.send(msg);
    }
  }

  /** Snapshot of the series for a client, plus the tick watermark. */
  async snapshot(id: string, since?: number): Promise<object> {
    const ch = await this.ensureHistory(id);
    const bars = since ? ch.series.m1.range(since, Number.MAX_SAFE_INTEGER) : ch.series.m1.all();
    return {
      symbol: ch.info.id,
      name: ch.info.name,
      assetClass: ch.info.assetClass,
      decimals: ch.info.decimals,
      interval: 60,
      source: 'twelvedata',
      seq: ch.seq,
      revision: ch.series.revision,
      market: this.marketStatus(ch),
      bars: bars.map((b) => [b.t, b.o, b.h, b.l, b.c, b.v, b.status === 'confirmed' ? 'c' : 'p']),
    };
  }

  /** Server-side analysis with the same core code as the browser. */
  async analyze(def: ViewDef): Promise<object> {
    const ch = await this.ensureHistory(def.symbol);
    const kids = ch.series.children(def.parentT, def.interval);
    const nowS = Date.now() / 1000;
    const r = whichCameFirst({ parentT: def.parentT, childInterval: 60, children: kids, upper: def.upper, lower: def.lower, closed: nowS >= def.parentT + def.interval });
    const parent = ch.series.agg(def.interval).get(def.parentT);
    return {
      symbol: def.symbol,
      source: 'twelvedata',
      timeframe: `${def.interval / 60}m`,
      candle: { t: def.parentT, iso: new Date(def.parentT * 1000).toISOString(), ohlc: parent ? { o: parent.o, h: parent.h, l: parent.l, c: parent.c } : null, status: parent?.status ?? null },
      boundaries: { upper: def.upper, lower: def.lower },
      verdict: r.verdict,
      headline: headline(r),
      certainty: r.certainty,
      basis: r.basis,
      coverage: { present: r.present, expected: r.expected },
      decisiveMinute: r.decisiveIndex >= 0 ? r.decisiveIndex + 1 : null,
      reason: r.explanation,
      evidenceRevision: r.evidence,
      dataRevision: ch.series.revision,
      minutes: r.trace.map((c) => ({ t: c.t, status: c.status, hitUpper: c.hitUpper, hitLower: c.hitLower })),
      generatedAt: new Date().toISOString(),
      attribution: 'Data by Twelve Data (twelvedata.com)',
    };
  }

  health(): object {
    return {
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      provider: {
        configured: this.rest.configured,
        upstream: this.stream.state,
        upstreamReconnects: this.stream.reconnects,
        upstreamMessages: this.stream.messages,
        upstreamInvalid: this.stream.invalid,
        lastUpstreamMessageAgoSec: this.stream.lastMessageAt ? Math.round((Date.now() - this.stream.lastMessageAt) / 1000) : null,
        restRequests: this.rest.requests,
        restErrors: this.rest.errors,
        restQueued: this.rest.queued,
        creditsLeft: this.rest.creditsLeft,
        confirmations: this.rest.lowOnCredits ? 'paused' : 'active',
      },
      symbols: [...this.channels.values()].map((c) => ({ symbol: c.info.id, subscribers: c.subs.size, bars: c.series.m1.size, market: this.marketStatus(c).state, lastTickAgoSec: c.lastTickAt ? Math.round((Date.now() - c.lastTickAt) / 1000) : null })),
    };
  }

  stop(): void {
    clearInterval(this.poller);
    clearInterval(this.statusTimer);
    this.stream.stop();
  }
}

export interface ViewDef {
  symbol: string;
  interval: number;
  parentT: number;
  upper: number;
  lower: number;
}

/** Validate an untrusted view definition. */
export function parseViewDef(x: unknown): ViewDef | null {
  const v = x as Record<string, unknown>;
  if (!v || typeof v !== 'object') return null;
  const sym = findSymbol(v.symbol);
  const interval = v.interval;
  const parentT = v.parentT;
  const upper = v.upper;
  const lower = v.lower;
  if (!sym || interval !== 300) return null;
  if (typeof parentT !== 'number' || !Number.isInteger(parentT) || parentT % 300 !== 0) return null;
  const nowS = Date.now() / 1000;
  if (parentT < nowS - 30 * 86400 || parentT > nowS + 600) return null;
  if (typeof upper !== 'number' || typeof lower !== 'number' || !Number.isFinite(upper) || !Number.isFinite(lower) || !(upper > lower) || lower <= 0) return null;
  return { symbol: sym.id, interval, parentT, upper, lower };
}

/** Spot FX weekly close: Friday 17:00 to Sunday 17:00 America/New_York. */
export function fxWeekend(now: Date): boolean {
  const ny = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hour12: false }).formatToParts(now);
  const wd = ny.find((p) => p.type === 'weekday')?.value ?? '';
  const h = Number(ny.find((p) => p.type === 'hour')?.value ?? 0) % 24;
  return wd === 'Sat' || (wd === 'Fri' && h >= 17) || (wd === 'Sun' && h < 17);
}
