/**
 * Browser client for the Tracebar relay (/ws + /api/history).
 * One WebSocket per page, exponential backoff with full jitter, app-level
 * ping, and resubscription on reconnect. No provider credentials here: the
 * relay holds the Twelve Data key.
 */

export type ConnState = 'connecting' | 'open' | 'reconnecting' | 'closed';

export type RelayMessage =
  | { type: 'hello'; symbols: string[]; attribution: string }
  | { type: 'tick'; s: string; t: number; p: number; q: number }
  | { type: 'bars'; s: string; rev: number; bars: WireBar[] }
  | { type: 'status'; s: string; market: MarketStatus; upstream: string; lastTickAt: number | null; lastConfirmAt: number | null; confirmations: string; error: string | null }
  | { type: 'error'; code: string }
  | { type: 'pong'; t: number };

export type WireBar = [number, number, number, number, number, number, 'c' | 'p'];

export interface MarketStatus {
  state: 'open' | 'closed' | 'unknown';
  source: 'provider' | 'schedule' | 'quotes';
  reason: string;
  lastDataT: number | null;
}

export interface Snapshot {
  symbol: string;
  name: string;
  assetClass: string;
  decimals: number;
  source: string;
  seq: number;
  revision: number;
  market: MarketStatus;
  bars: WireBar[];
}

export function isWireBar(x: unknown): x is WireBar {
  return (
    Array.isArray(x) &&
    x.length === 7 &&
    x.slice(0, 6).every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    (x[6] === 'c' || x[6] === 'p')
  );
}

/** Runtime validation of relay messages (the relay is trusted, the network is not). */
export function parseRelay(raw: string): RelayMessage | null {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  switch (m.type) {
    case 'tick':
      return typeof m.s === 'string' && Number.isFinite(m.t) && Number.isFinite(m.p) && Number.isFinite(m.q) && (m.p as number) > 0 ? (m as unknown as RelayMessage) : null;
    case 'bars':
      return typeof m.s === 'string' && Array.isArray(m.bars) && m.bars.every(isWireBar) ? (m as unknown as RelayMessage) : null;
    case 'status':
      return typeof m.s === 'string' && typeof m.market === 'object' && m.market !== null ? (m as unknown as RelayMessage) : null;
    case 'hello':
    case 'error':
    case 'pong':
      return m as unknown as RelayMessage;
    default:
      return null;
  }
}

export async function fetchSnapshot(symbol: string, since?: number, signal?: AbortSignal): Promise<Snapshot> {
  const q = new URLSearchParams({ symbol });
  if (since !== undefined) q.set('since', String(Math.max(0, Math.floor(since))));
  const res = await fetch(`/api/history?${q}`, { signal });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  const s = (await res.json()) as Snapshot;
  if (!s || !Array.isArray(s.bars) || typeof s.seq !== 'number') throw new Error('Malformed history');
  s.bars = s.bars.filter(isWireBar);
  return s;
}

export class RelayClient {
  state: ConnState = 'connecting';
  reconnects = 0;
  lastMessageAt = 0;
  /** Round-trip time of the last app-level ping (ms). */
  rttMs: number | null = null;
  private ws: WebSocket | null = null;
  private subs = new Set<string>();
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private pinger: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private onMsg: (m: RelayMessage) => void;
  private onState: (s: ConnState, reconnected: boolean) => void;
  private everOpened = false;

  constructor(onMsg: (m: RelayMessage) => void, onState: (s: ConnState, reconnected: boolean) => void) {
    this.onMsg = onMsg;
    this.onState = onState;
    this.connect();
  }

  private url(): string {
    return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  }

  private setState(s: ConnState, reconnected = false): void {
    this.state = s;
    this.onState(s, reconnected);
  }

  private connect(): void {
    if (this.closed) return;
    const ws = new WebSocket(this.url());
    this.ws = ws;
    ws.onopen = () => {
      const re = this.everOpened;
      this.everOpened = true;
      this.attempt = 0;
      this.lastMessageAt = Date.now();
      for (const s of this.subs) ws.send(JSON.stringify({ op: 'sub', s }));
      this.setState('open', re);
      if (re) this.reconnects++;
      this.pinger = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        // Watchdog: the relay sends status at least every 20 s and answers pings.
        if (Date.now() - this.lastMessageAt > 45_000) return ws.close();
        ws.send(JSON.stringify({ op: 'ping' }));
        this.pingSent = performance.now();
      }, 15_000);
    };
    ws.onmessage = (e) => {
      this.lastMessageAt = Date.now();
      const m = parseRelay(String(e.data));
      if (!m) return;
      if (m.type === 'pong' && this.pingSent) this.rttMs = performance.now() - this.pingSent;
      this.onMsg(m);
    };
    ws.onclose = () => {
      if (this.pinger) clearInterval(this.pinger);
      this.pinger = null;
      this.ws = null;
      if (this.closed) return;
      const cap = Math.min(30_000, 1000 * 2 ** this.attempt);
      this.attempt = Math.min(this.attempt + 1, 8);
      this.setState('reconnecting');
      this.retry = setTimeout(() => this.connect(), 300 + Math.random() * cap);
    };
  }

  private pingSent = 0;

  subscribe(s: string): void {
    this.subs.add(s);
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ op: 'sub', s }));
  }

  unsubscribe(s: string): void {
    this.subs.delete(s);
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ op: 'unsub', s }));
  }

  /** Force a reconnect (used by the "drop connection" diagnostic). */
  drop(): void {
    this.ws?.close();
  }

  destroy(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.pinger) clearInterval(this.pinger);
    this.ws?.close();
    this.ws = null;
    this.setState('closed');
  }
}
