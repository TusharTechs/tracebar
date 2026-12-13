import type { MarketSeries } from './series.ts';
import type { BarInput, Tick, TimeRange } from './types.ts';

export type FeedState = 'connecting' | 'live' | 'disconnected' | 'backfilling';

export interface HistoryProvider {
  /** Confirmed 1m bars with from <= t <= to. */
  history(from: number, to: number): Promise<BarInput[]>;
}

export interface FeedEvent {
  kind: 'state' | 'gap' | 'repaired' | 'note';
  at: number;
  text: string;
  range?: TimeRange;
}

/**
 * Binds a live source and a history provider to a MarketSeries.
 * Handles reconnects by backfilling every missing or still-provisional
 * minute since the last confirmed minute before the outage.
 * Pure logic: the host supplies the clock (`now`) and the transport.
 */
export class FeedController {
  readonly series: MarketSeries;
  private provider: HistoryProvider;
  state: FeedState = 'connecting';
  private disconnectedAt: number | null = null;
  private log: FeedEvent[] = [];
  private listeners = new Set<(e: FeedEvent) => void>();
  private backfillSeq = 0;
  /** How far back to look for holes after a reconnect (seconds). */
  lookback = 30 * 60;

  constructor(series: MarketSeries, provider: HistoryProvider) {
    this.series = series;
    this.provider = provider;
  }

  onEvent(fn: (e: FeedEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  events(): readonly FeedEvent[] {
    return this.log;
  }

  private push(e: FeedEvent): void {
    this.log.push(e);
    if (this.log.length > 200) this.log.shift();
    for (const fn of this.listeners) fn(e);
  }

  async loadHistory(from: number, to: number, now: number): Promise<void> {
    const bars = await this.provider.history(from, to);
    this.series.setHistory(bars);
    this.setState('live', now, `Loaded ${bars.length} confirmed 1m bars`);
  }

  tick(t: Tick): void {
    this.series.applyTick(t);
  }

  confirm(b: BarInput): void {
    this.series.applyConfirmed(b);
  }

  disconnected(now: number): void {
    if (this.state === 'disconnected') return;
    this.disconnectedAt = now;
    this.setState('disconnected', now, 'Connection lost');
  }

  async reconnected(now: number): Promise<void> {
    this.series.counters.reconnects++;
    const since = this.disconnectedAt ?? now - this.lookback;
    this.disconnectedAt = null;
    await this.repair(now, since);
  }

  /**
   * Find holes and provisional minutes in [since - 2m, now - 1m] and fetch
   * confirmed bars for them. Safe to call repeatedly (idempotent upserts).
   */
  async repair(now: number, since: number): Promise<number> {
    const seq = ++this.backfillSeq;
    const m1 = this.series.m1;
    const lastClosed = Math.floor(now / 60) * 60 - 60;
    const from = Math.max(Math.floor(since / 60) * 60 - 120, lastClosed - this.lookback);
    if (lastClosed < from) {
      this.setState('live', now, 'Reconnected');
      return 0;
    }
    const gaps = m1.gaps({ from, to: lastClosed });
    const provisional = m1.range(from, lastClosed).filter((b) => b.status === 'provisional').length;
    const missing = gaps.reduce((s, g) => s + (g.to - g.from) / 60 + 1, 0);
    if (!gaps.length && !provisional) {
      this.setState('live', now, 'Reconnected, nothing to repair');
      return 0;
    }
    this.series.counters.gapsDetected += gaps.length;
    for (const g of gaps) this.push({ kind: 'gap', at: now, text: `Missing ${(g.to - g.from) / 60 + 1} min`, range: g });
    this.setState('backfilling', now, `Backfilling ${missing} missing + ${provisional} provisional min`);
    const bars = await this.provider.history(from, lastClosed);
    if (seq !== this.backfillSeq) return 0; // superseded by a newer repair
    let applied = 0;
    for (const b of bars) {
      const out = this.series.applyConfirmed(b);
      if (out === 'inserted' || out === 'updated') applied++;
    }
    const stillMissing = m1.gaps({ from, to: lastClosed });
    this.series.counters.gapsRepaired += gaps.length - stillMissing.length;
    this.push({ kind: 'repaired', at: now, text: `Repaired ${applied} bars; ${stillMissing.length} gap(s) remain`, range: { from, to: lastClosed } });
    this.setState('live', now, 'Live');
    return applied;
  }

  private setState(s: FeedState, at: number, text: string): void {
    this.state = s;
    this.push({ kind: 'state', at, text });
  }
}
