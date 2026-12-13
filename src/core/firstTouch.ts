import type { Bar } from './types.ts';

/**
 * "Which Came First?"
 *
 * Given a parent candle (e.g. 5m) and two price boundaries, read the ordered
 * child candles (1m) and decide which boundary was reached first.
 *
 * Verdicts:
 *  - upper_first / lower_first : one boundary was reached in an earlier child
 *                                than the other (or the other never was).
 *  - ambiguous                 : both were reached inside the SAME child; a 1m
 *                                OHLC bar does not record intrabar order.
 *  - unknown                   : a child is missing before any boundary was
 *                                reached, so the first hit may be hidden.
 *                                Unknown takes precedence over later evidence.
 *  - neither                   : all children present, interval closed, and no
 *                                boundary reached.
 *  - pending                   : nothing reached yet and the interval has not
 *                                closed (or is still incomplete at the end).
 *  - invalid                   : upper <= lower.
 *
 * Touch rule: high >= upper reaches upper; low <= lower reaches lower.
 */
export type Verdict = 'upper_first' | 'lower_first' | 'ambiguous' | 'unknown' | 'neither' | 'pending' | 'invalid';

/** confirmed: every child used is provider-confirmed. provisional: at least one is not. */
export type Basis = 'confirmed' | 'provisional' | 'none';

export interface ChildTrace {
  t: number;
  present: boolean;
  status: Bar['status'] | 'missing';
  hitUpper: boolean;
  hitLower: boolean;
}

export interface FirstTouchResult {
  verdict: Verdict;
  /** Index of the child that decided the verdict (or blocked it, for unknown). */
  decisiveIndex: number;
  decisiveT: number | null;
  basis: Basis;
  present: number;
  expected: number;
  upper: number;
  lower: number;
  trace: ChildTrace[];
  explanation: string;
}

export interface FirstTouchInput {
  parentT: number;
  childInterval: number;
  /** Ordered child slots; undefined = missing. */
  children: readonly (Bar | undefined)[];
  upper: number;
  lower: number;
  /** True once wall-clock time has passed the parent's end. */
  closed: boolean;
}

export function whichCameFirst(input: FirstTouchInput): FirstTouchResult {
  const { parentT, childInterval, children, upper, lower, closed } = input;
  const expected = children.length;
  const trace: ChildTrace[] = children.map((b, i) => ({
    t: parentT + i * childInterval,
    present: !!b,
    status: b ? b.status : 'missing',
    hitUpper: !!b && b.h >= upper,
    hitLower: !!b && b.l <= lower,
  }));
  const present = trace.filter((c) => c.present).length;
  const base = { upper, lower, trace, present, expected };

  if (!(upper > lower) || !Number.isFinite(upper) || !Number.isFinite(lower)) {
    return { ...base, verdict: 'invalid', decisiveIndex: -1, decisiveT: null, basis: 'none', explanation: 'Upper boundary must be above lower boundary.' };
  }

  let usedProvisional = false;
  for (let i = 0; i < trace.length; i++) {
    const c = trace[i] as ChildTrace;
    const label = minuteLabel(i);
    if (!c.present) {
      if (!closed && trace.slice(i).every((x) => !x.present)) break; // future minutes, not missing
      return {
        ...base,
        verdict: 'unknown',
        decisiveIndex: i,
        decisiveT: c.t,
        basis: usedProvisional ? 'provisional' : present > 0 ? 'confirmed' : 'none',
        explanation: `${label} is missing and no boundary was reached before it. The first touch could be hidden in the missing minute.`,
      };
    }
    if (c.status !== 'confirmed') usedProvisional = true;
    const basis: Basis = usedProvisional ? 'provisional' : 'confirmed';
    if (c.hitUpper && c.hitLower) {
      return {
        ...base,
        verdict: 'ambiguous',
        decisiveIndex: i,
        decisiveT: c.t,
        basis,
        explanation: `Both boundaries were reached inside ${label}. A 1m candle does not record which came first.`,
      };
    }
    if (c.hitUpper || c.hitLower) {
      const which = c.hitUpper ? 'Upper' : 'Lower';
      return {
        ...base,
        verdict: c.hitUpper ? 'upper_first' : 'lower_first',
        decisiveIndex: i,
        decisiveT: c.t,
        basis,
        explanation: `${which} boundary reached first, in ${label}${i > 0 ? `; minutes 1–${i} reached neither` : ''}.`,
      };
    }
  }

  const basis: Basis = usedProvisional ? 'provisional' : present > 0 ? 'confirmed' : 'none';
  if (closed && present === expected) {
    return { ...base, verdict: 'neither', decisiveIndex: -1, decisiveT: null, basis, explanation: 'All minutes present; neither boundary was reached.' };
  }
  return {
    ...base,
    verdict: 'pending',
    decisiveIndex: -1,
    decisiveT: null,
    basis,
    explanation: closed
      ? 'Neither boundary reached in the minutes available, but the final minute(s) are missing.'
      : 'Neither boundary reached yet; the candle is still forming.',
  };
}

function minuteLabel(i: number): string {
  return `minute ${i + 1}`;
}

export const VERDICT_LABEL: Record<Verdict, string> = {
  upper_first: 'Upper first',
  lower_first: 'Lower first',
  ambiguous: 'Ambiguous',
  unknown: 'Unknown',
  neither: 'Neither',
  pending: 'Pending',
  invalid: 'Invalid',
};
