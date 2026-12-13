/**
 * Tracebar core types. Everything in src/core is pure TypeScript with no DOM
 * and no Node APIs, so it can run in a browser, a worker, a server, or be
 * ported line-by-line to another language (e.g. Dart for Flutter).
 *
 * Time is always UTC seconds (integer). A bar's `t` is its OPEN time.
 */

/** Interval in seconds. The demo uses 60 (1m) and 300 (5m). */
export type IntervalSec = number;

/**
 * provisional: built locally from live ticks; may be incomplete or wrong.
 * confirmed:   delivered by the provider as an authoritative historical bar.
 */
export type BarStatus = 'provisional' | 'confirmed';

export interface Bar {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  readonly v: number;
  readonly status: BarStatus;
  /** Store revision at which this bar last changed. */
  readonly rev: number;
}

/** Derived (aggregated) bar, e.g. 5m from 1m children. */
export interface AggBar extends Bar {
  /** Children present out of expected (e.g. 4 of 5). */
  readonly present: number;
  readonly expected: number;
  /** True when the first child (which defines the open) is missing. */
  readonly openUnknown: boolean;
  /** True when the last child (which defines the close) is missing. */
  readonly closeUnknown: boolean;
}

export interface BarInput {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
}

export interface Tick {
  /** UTC seconds, may be fractional. */
  ts: number;
  price: number;
  /**
   * Optional sequence number assigned by the relay (monotonic per symbol).
   * When present it is the identity of the tick: exact replays are dropped
   * and arrival order within the same timestamp is preserved.
   */
  seq?: number;
}

export type UpsertOutcome =
  | 'inserted'
  | 'updated'
  | 'duplicate'
  /** Provisional data tried to overwrite a confirmed bar: ignored. */
  | 'ignored-confirmed'
  /** Older than the retention window: ignored. */
  | 'ignored-expired'
  | 'invalid';

export interface FeedCounters {
  ticks: number;
  duplicateTicks: number;
  outOfOrderTicks: number;
  lateTicksIgnored: number;
  barsConfirmed: number;
  barsRevised: number;
  gapsDetected: number;
  gapsRepaired: number;
  reconnects: number;
}

export function emptyCounters(): FeedCounters {
  return {
    ticks: 0,
    duplicateTicks: 0,
    outOfOrderTicks: 0,
    lateTicksIgnored: 0,
    barsConfirmed: 0,
    barsRevised: 0,
    gapsDetected: 0,
    gapsRepaired: 0,
    reconnects: 0,
  };
}

export interface TimeRange {
  from: number;
  to: number;
}
