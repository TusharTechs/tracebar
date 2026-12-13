import { WebSocket } from 'ws';
import { CONFIG, findSymbol } from './config.ts';
import type { BarInput } from '../src/core/types.ts';
import { isValidBar } from '../src/core/store.ts';

/**
 * Twelve Data adapters. The API key never leaves this process: it is only
 * placed in upstream URLs, and those URLs are never logged.
 */

export class ProviderError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const DT = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

/** Parse "YYYY-MM-DD HH:MM:SS" (requested with timezone=UTC) to UTC seconds. */
export function parseUtc(dt: unknown): number | null {
  if (typeof dt !== 'string') return null;
  const m = DT.exec(dt);
  if (!m) return null;
  const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) / 1000;
  return Number.isFinite(t) ? t : null;
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Runtime validation of a time_series payload. Invalid rows are dropped and counted. */
export function parseTimeSeries(payload: unknown): { bars: BarInput[]; dropped: number } {
  const p = payload as { status?: unknown; values?: unknown; code?: unknown; message?: unknown };
  if (!p || typeof p !== 'object') throw new ProviderError(502, 'Malformed provider response');
  if (p.status === 'error') throw new ProviderError(num(p.code) ?? 502, String(p.message ?? 'Provider error'));
  if (!Array.isArray(p.values)) throw new ProviderError(502, 'Provider response has no values');
  const bars: BarInput[] = [];
  let dropped = 0;
  for (const row of p.values as unknown[]) {
    const r = row as Record<string, unknown>;
    const t = parseUtc(r?.datetime);
    const o = num(r?.open);
    const h = num(r?.high);
    const l = num(r?.low);
    const c = num(r?.close);
    const v = num(r?.volume) ?? 0;
    const bar = t !== null && o !== null && h !== null && l !== null && c !== null ? { t, o, h, l, c, v } : null;
    if (!bar || bar.t % 60 !== 0 || !isValidBar(bar)) {
      dropped++;
      continue;
    }
    bars.push(bar);
  }
  bars.sort((a, b) => a.t - b.t);
  // Drop duplicate timestamps (keep last occurrence).
  const out: BarInput[] = [];
  for (const b of bars) {
    if (out.length && out[out.length - 1]!.t === b.t) out[out.length - 1] = b;
    else out.push(b);
  }
  return { bars: out, dropped: dropped + (bars.length - out.length) };
}

interface Job<T> {
  run: () => Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

/** REST client with a per-minute credit budget, a queue and credit tracking. */
export class TwelveDataRest {
  creditsLeft: number | null = null;
  creditsUsedToday: number | null = null;
  requests = 0;
  errors = 0;
  lastError: string | null = null;
  private window: number[] = [];
  private queue: Job<unknown>[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  get configured(): boolean {
    return this.apiKey.length > 0;
  }

  /** True when optional polling should stop to preserve the daily budget. */
  get lowOnCredits(): boolean {
    return this.creditsLeft !== null && this.creditsLeft < CONFIG.creditFloor;
  }

  get queued(): number {
    return this.queue.length;
  }

  private schedule(): void {
    if (this.timer) return;
    const now = Date.now();
    this.window = this.window.filter((t) => now - t < 60_000);
    if (!this.queue.length) return;
    if (this.window.length < CONFIG.restPerMinute) {
      const job = this.queue.shift()!;
      this.window.push(now);
      job.run().then(job.resolve, job.reject).finally(() => this.schedule());
      this.schedule();
      return;
    }
    const wait = 60_000 - (now - this.window[0]!) + 50;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.schedule();
    }, wait);
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.queue.length > 50) return reject(new ProviderError(429, 'Upstream queue full'));
      this.queue.push({ run, resolve, reject } as Job<unknown>);
      this.schedule();
    });
  }

  private async get(path: string, params: Record<string, string>): Promise<unknown> {
    if (!this.configured) throw new ProviderError(503, 'Provider not configured');
    return this.enqueue(async () => {
      const qs = new URLSearchParams({ ...params, apikey: this.apiKey });
      this.requests++;
      let res: Response;
      try {
        res = await fetch(`${CONFIG.restBase}${path}?${qs}`, { signal: AbortSignal.timeout(15_000) });
      } catch (e) {
        this.errors++;
        this.lastError = 'network: ' + (e instanceof Error ? e.name : 'error');
        throw new ProviderError(504, 'Provider unreachable');
      }
      const left = num(res.headers.get('api-credits-left'));
      const used = num(res.headers.get('api-credits-used'));
      if (left !== null) this.creditsLeft = left;
      if (used !== null) this.creditsUsedToday = used;
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        this.errors++;
        throw new ProviderError(502, 'Provider returned non-JSON');
      }
      const b = body as { status?: unknown; code?: unknown; message?: unknown };
      if (!res.ok || b?.status === 'error') {
        this.errors++;
        const code = num(b?.code) ?? res.status;
        // Never echo provider messages verbatim to clients (they can include request details).
        this.lastError = `${code}`;
        throw new ProviderError(code, code === 429 ? 'Provider rate limit reached' : 'Provider error');
      }
      return body;
    });
  }

  async timeSeries(symbol: string, outputsize: number): Promise<BarInput[]> {
    const body = await this.get('/time_series', {
      symbol,
      interval: '1min',
      outputsize: String(Math.max(1, Math.min(5000, Math.floor(outputsize)))),
      timezone: 'UTC',
      order: 'asc',
    });
    return parseTimeSeries(body).bars;
  }

  /** Provider's own market-open flag. */
  async isMarketOpen(symbol: string): Promise<boolean | null> {
    const body = (await this.get('/quote', { symbol })) as { is_market_open?: unknown };
    return typeof body?.is_market_open === 'boolean' ? body.is_market_open : null;
  }
}

export type UpstreamState = 'idle' | 'connecting' | 'open' | 'backoff' | 'disabled';

export interface PriceEvent {
  symbol: string;
  ts: number;
  price: number;
}

/**
 * One shared upstream WebSocket for all clients. Reference-counted
 * subscriptions, heartbeat, stale-connection watchdog, and exponential
 * backoff with full jitter.
 */
export class TwelveDataStream {
  state: UpstreamState = 'idle';
  reconnects = 0;
  messages = 0;
  invalid = 0;
  lastMessageAt = 0;
  failed = new Set<string>();
  active = new Set<string>();
  private wanted = new Set<string>();
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private idleClose: ReturnType<typeof setTimeout> | null = null;
  private apiKey: string;
  private onPrice: (e: PriceEvent) => void;
  private onState: () => void;
  private stopped = false;

  constructor(apiKey: string, onPrice: (e: PriceEvent) => void, onState: () => void) {
    this.apiKey = apiKey;
    this.onPrice = onPrice;
    this.onState = onState;
    if (!apiKey) this.state = 'disabled';
  }

  setWanted(symbols: Iterable<string>): void {
    this.wanted = new Set(symbols);
    if (this.state === 'disabled' || this.stopped) return;
    if (this.wanted.size === 0) {
      // Close the upstream after a grace period to free the single connection slot.
      if (!this.idleClose && this.ws) this.idleClose = setTimeout(() => this.closeUpstream(), CONFIG.unsubscribeGraceMs);
      return;
    }
    if (this.idleClose) {
      clearTimeout(this.idleClose);
      this.idleClose = null;
    }
    if (!this.ws && this.state !== 'backoff') this.connect();
    else this.sync();
  }

  private setState(s: UpstreamState): void {
    this.state = s;
    this.onState();
  }

  private connect(): void {
    this.setState('connecting');
    const ws = new WebSocket(`${CONFIG.wsUrl}?apikey=${encodeURIComponent(this.apiKey)}`, { handshakeTimeout: 10_000 });
    this.ws = ws;
    ws.on('open', () => {
      this.attempt = 0;
      this.active.clear();
      this.lastMessageAt = Date.now();
      this.setState('open');
      this.sync();
      this.heartbeat = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ action: 'heartbeat' }));
        // Watchdog: provider answers heartbeats, so silence means a dead link.
        if (Date.now() - this.lastMessageAt > 35_000) ws.terminate();
      }, 10_000);
    });
    ws.on('message', (data) => this.onMessage(data.toString()));
    ws.on('error', () => {
      /* handled by close */
    });
    ws.on('close', () => {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = null;
      this.ws = null;
      this.active.clear();
      if (this.stopped) return;
      if (this.wanted.size === 0) {
        this.setState('idle');
        return;
      }
      this.reconnects++;
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    const cap = Math.min(30_000, 1000 * 2 ** this.attempt);
    const delay = 500 + Math.random() * cap; // full jitter
    this.attempt = Math.min(this.attempt + 1, 10);
    this.setState('backoff');
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.stopped && this.wanted.size) this.connect();
      else this.setState('idle');
    }, delay);
    this.timers.add(t);
  }

  private sync(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const add = [...this.wanted].filter((s) => !this.active.has(s) && !this.failed.has(s));
    const remove = [...this.active].filter((s) => !this.wanted.has(s));
    if (add.length) ws.send(JSON.stringify({ action: 'subscribe', params: { symbols: add.join(',') } }));
    if (remove.length) {
      ws.send(JSON.stringify({ action: 'unsubscribe', params: { symbols: remove.join(',') } }));
      for (const s of remove) this.active.delete(s);
    }
  }

  private onMessage(raw: string): void {
    this.lastMessageAt = Date.now();
    this.messages++;
    if (raw.length > 64_000) {
      this.invalid++;
      return;
    }
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      this.invalid++;
      return;
    }
    if (m.event === 'price') {
      const sym = findSymbol(m.symbol);
      const ts = num(m.timestamp);
      const price = num(m.price);
      if (!sym || ts === null || price === null || price <= 0 || ts < 1_000_000_000 || ts > Date.now() / 1000 + 3600) {
        this.invalid++;
        return;
      }
      this.onPrice({ symbol: sym.id, ts, price });
    } else if (m.event === 'subscribe-status') {
      const ok = Array.isArray(m.success) ? (m.success as { symbol?: unknown }[]) : [];
      const fails = Array.isArray(m.fails) ? (m.fails as { symbol?: unknown }[]) : [];
      for (const s of ok) if (typeof s?.symbol === 'string') this.active.add(s.symbol);
      for (const s of fails) if (typeof s?.symbol === 'string') this.failed.add(s.symbol);
      this.onState();
    }
  }

  private closeUpstream(): void {
    this.idleClose = null;
    if (this.wanted.size) return;
    this.ws?.close();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.idleClose) clearTimeout(this.idleClose);
    this.ws?.terminate();
    this.ws = null;
  }
}
