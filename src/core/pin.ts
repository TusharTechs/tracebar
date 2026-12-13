import { whichCameFirst, headline } from './firstTouch.ts';
import type { FirstTouchResult } from './firstTouch.ts';
import type { MarketSeries } from './series.ts';
import type { Bar } from './types.ts';

/**
 * "Then / Now"
 *
 * A pin freezes what the chart showed for one parent candle and its analysis
 * at a moment in time. Later, after late or corrected data has been
 * reconciled, `comparePin` re-runs the same analysis on current data and
 * reports what changed: OHLC, child minutes, and the conclusion. The key case
 * is a conclusion that changes while the parent OHLC stays identical.
 */

export interface BarSnap {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  status: Bar['status'];
}

export interface Pin {
  id: string;
  symbol: string;
  parentT: number;
  interval: number;
  upper: number;
  lower: number;
  createdAt: number;
  revision: number;
  parent: BarSnap | null;
  children: (BarSnap | null)[];
  result: FirstTouchResult;
}

export type ChildChange = 'same' | 'added' | 'removed' | 'confirmed-same' | 'revised';

export interface PinComparison {
  pin: Pin;
  now: {
    revision: number;
    parent: BarSnap | null;
    children: (BarSnap | null)[];
    result: FirstTouchResult;
  };
  parentOhlcChanged: boolean;
  childChanges: ChildChange[];
  verdictChanged: boolean;
  decisiveMinuteChanged: boolean;
  basisChanged: boolean;
  /** The headline case: conclusion changed because data changed, parent OHLC did not. */
  silentChange: boolean;
  /** A pending answer resolved because the candle closed, with no data changed. */
  resolved: boolean;
  summary: string;
}

function snap(b: Bar | undefined): BarSnap | null {
  return b ? { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, status: b.status } : null;
}

function sameOhlc(a: BarSnap | null, b: BarSnap | null): boolean {
  if (!a || !b) return a === b;
  return a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c;
}

function analyze(series: MarketSeries, parentT: number, interval: number, upper: number, lower: number, nowSec: number): FirstTouchResult {
  return whichCameFirst({
    parentT,
    childInterval: 60,
    children: series.children(parentT, interval),
    upper,
    lower,
    closed: nowSec >= parentT + interval,
  });
}

let pinSeq = 0;

export function createPin(series: MarketSeries, parentT: number, interval: number, upper: number, lower: number, nowSec: number): Pin {
  const parent = interval === 60 ? series.m1.get(parentT) : series.agg(interval).get(parentT);
  return {
    id: `pin-${++pinSeq}`,
    symbol: series.symbol,
    parentT,
    interval,
    upper,
    lower,
    createdAt: nowSec,
    revision: series.revision,
    parent: snap(parent),
    children: series.children(parentT, interval).map(snap),
    result: analyze(series, parentT, interval, upper, lower, nowSec),
  };
}

export function comparePin(series: MarketSeries, pin: Pin, nowSec: number): PinComparison {
  if (pin.symbol !== series.symbol) throw new Error(`Pin is for ${pin.symbol}, not ${series.symbol}`);
  const parentNow = snap(pin.interval === 60 ? series.m1.get(pin.parentT) : series.agg(pin.interval).get(pin.parentT));
  const childrenNow = series.children(pin.parentT, pin.interval).map(snap);
  const result = analyze(series, pin.parentT, pin.interval, pin.upper, pin.lower, nowSec);

  const childChanges: ChildChange[] = childrenNow.map((now, i) => {
    const then = pin.children[i] ?? null;
    if (!then && !now) return 'same';
    if (!then) return 'added';
    if (!now) return 'removed';
    if (!sameOhlc(then, now)) return 'revised';
    if (then.status !== now.status) return 'confirmed-same';
    return 'same';
  });

  const parentOhlcChanged = !sameOhlc(pin.parent, parentNow);
  // A move from provisional to confirmed with the same side is not a change of conclusion,
  // but the certainty change is reported via basisChanged.
  // Only data can change a conclusion. If no minute changed, a different verdict
  // means the clock moved (a pending candle closed): that is a resolution.
  const dataChanged = childChanges.some((c) => c !== 'same');
  const verdictDiffers = pin.result.verdict !== result.verdict;
  const verdictChanged = verdictDiffers && dataChanged;
  const resolved = verdictDiffers && !dataChanged;
  const decisiveMinuteChanged = pin.result.decisiveIndex !== result.decisiveIndex;
  const basisChanged = pin.result.basis !== result.basis;
  const silentChange = verdictChanged && !parentOhlcChanged && !!parentNow;

  const parts: string[] = [];
  if (resolved) {
    parts.push(`The candle closed: ${headline(pin.result)} → ${headline(result)}. No data changed.`);
  } else if (verdictChanged) {
    parts.push(`Conclusion changed: ${headline(pin.result)} → ${headline(result)}.`);
  } else if (decisiveMinuteChanged) {
    parts.push(`Same conclusion (${headline(result)}), but the deciding minute moved from ${pin.result.decisiveIndex + 1} to ${result.decisiveIndex + 1}.`);
  } else {
    parts.push(`Conclusion unchanged: ${headline(result)}.`);
  }
  parts.push(parentOhlcChanged ? 'The candle OHLC changed.' : 'The candle OHLC is identical.');
  const added = childChanges.filter((c) => c === 'added').length;
  const revised = childChanges.filter((c) => c === 'revised').length;
  const confirmed = childChanges.filter((c) => c === 'confirmed-same').length;
  const detail: string[] = [];
  if (added) detail.push(`${added} minute${added > 1 ? 's' : ''} arrived late`);
  if (revised) detail.push(`${revised} minute${revised > 1 ? 's' : ''} revised by the provider`);
  if (confirmed) detail.push(`${confirmed} confirmed unchanged`);
  if (detail.length) parts.push(capitalize(detail.join(', ')) + '.');
  if (basisChanged) parts.push(`Evidence basis: ${pin.result.basis} → ${result.basis}.`);

  return {
    pin,
    now: { revision: series.revision, parent: parentNow, children: childrenNow, result },
    parentOhlcChanged,
    childChanges,
    verdictChanged,
    decisiveMinuteChanged,
    basisChanged,
    silentChange,
    resolved,
    summary: parts.join(' '),
  };
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
