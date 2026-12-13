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
  /** Hash of the exact child evidence used (times, OHLC, status). Equal hash => equal inputs. */
  evidence: string;
  /** Plain-language certainty class shown to users and agents. */
  certainty: Certainty;
}

/**
 * confirmed      : decided from provider-confirmed minutes only.
 * provisional    : an answer exists but rests on live, unconfirmed minutes ("first observed").
 * ambiguous      : both boundaries in one minute; order not recorded.
 * insufficient   : a missing minute could hide the first touch.
 * pending        : candle still forming, nothing reached yet.
 * invalid        : bad boundaries.
 */
export type Certainty = 'confirmed' | 'provisional' | 'ambiguous' | 'insufficient' | 'pending' | 'invalid';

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
  const r = decide(input);
  const certainty: Certainty =
    r.verdict === 'invalid' ? 'invalid'
    : r.verdict === 'ambiguous' ? 'ambiguous'
    : r.verdict === 'unknown' ? 'insufficient'
    : r.verdict === 'pending' ? 'pending'
    : r.basis === 'confirmed' ? 'confirmed'
    : 'provisional';
  return { ...r, certainty, evidence: evidenceHash(input.children, input.upper, input.lower) };
}

/** FNV-1a over the evidence; stable across platforms (portable integer math). */
export function evidenceHash(children: readonly (Bar | undefined)[], upper: number, lower: number): string {
  let h = 0x811c9dc5;
  const feed = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  };
  feed(`${upper}|${lower}`);
  for (const b of children) feed(b ? `|${b.t},${b.o},${b.h},${b.l},${b.c},${b.status === 'confirmed' ? 'c' : 'p'}` : '|-');
  return h.toString(16).padStart(8, '0');
}

/** Headline that never presents provisional evidence as definitive. */
export function headline(r: Pick<FirstTouchResult, 'verdict' | 'certainty'>): string {
  const side = r.verdict === 'upper_first' ? 'Upper' : r.verdict === 'lower_first' ? 'Lower' : '';
  switch (r.certainty) {
    case 'confirmed':
      return r.verdict === 'neither' ? 'Neither reached (confirmed)' : `${side} reached first — confirmed`;
    case 'provisional':
      return r.verdict === 'neither' ? 'Neither reached so far (provisional)' : `${side} observed first — provisional`;
    case 'ambiguous':
      return 'Ambiguous ordering';
    case 'insufficient':
      return 'Insufficient evidence';
    case 'pending':
      return 'Pending — candle still forming';
    default:
      return 'Invalid boundaries';
  }
}

type Decision = Omit<FirstTouchResult, 'evidence' | 'certainty'>;

function decide(input: FirstTouchInput): Decision {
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
    return { ...base, verdict: 'invalid', decisiveIndex: -1, decisiveT: null, basis: 'none', explanation: 'The upper level must be above the lower level.' };
  }

  // Wording rule: "reached" only for provider-confirmed evidence; anything that
  // rests on live samples says "observed" and says what could be missed.
  const neitherBefore = (i: number) => (i === 1 ? 'Minute 1 reached neither level' : `Minutes 1–${i} reached neither level`);
  let usedProvisional = false;
  for (let i = 0; i < trace.length; i++) {
    const c = trace[i] as ChildTrace;
    const label = minuteLabel(i);
    if (!c.present) {
      if (!closed && trace.slice(i).every((x) => !x.present)) break; // future minutes, not missing
      const before = i === 0 ? '' : usedProvisional ? ` No level was observed in the live ${i === 1 ? 'minute' : 'minutes'} before it.` : ` ${neitherBefore(i)} (confirmed).`;
      return {
        ...base,
        verdict: 'unknown',
        decisiveIndex: i,
        decisiveT: c.t,
        // Evidence used = minutes before the missing one only.
        basis: i === 0 ? 'none' : usedProvisional ? 'provisional' : 'confirmed',
        explanation: `${cap(label)} is missing.${before} The first touch could be in the missing minute.`,
      };
    }
    const prefixProvisional = usedProvisional;
    if (c.status !== 'confirmed') usedProvisional = true;
    const basis: Basis = usedProvisional ? 'provisional' : 'confirmed';
    if (c.hitUpper && c.hitLower) {
      return {
        ...base,
        verdict: 'ambiguous',
        decisiveIndex: i,
        decisiveT: c.t,
        basis,
        explanation: `Both levels are inside ${label}'s range. A 1m candle does not record which came first.` + (i > 0 ? (prefixProvisional ? ' Earlier minutes are live samples.' : ` ${neitherBefore(i)}.`) : ''),
      };
    }
    if (c.hitUpper || c.hitLower) {
      const side = c.hitUpper ? 'upper' : 'lower';
      let explanation: string;
      if (basis === 'confirmed') {
        explanation = i === 0 ? `${cap(side)} level reached first, in minute 1.` : `${neitherBefore(i)}; ${side} level reached first in ${label}.`;
      } else if (prefixProvisional) {
        explanation = `First observed ${side} touch in ${label}. Earlier sampled prices may miss a touch.`;
      } else {
        explanation = (i > 0 ? `${neitherBefore(i)} (confirmed). ` : '') + `First observed ${side} touch in ${label}, a live minute the provider has not confirmed yet.`;
      }
      return { ...base, verdict: c.hitUpper ? 'upper_first' : 'lower_first', decisiveIndex: i, decisiveT: c.t, basis, explanation };
    }
  }

  const basis: Basis = usedProvisional ? 'provisional' : present > 0 ? 'confirmed' : 'none';
  if (closed && present === expected) {
    return {
      ...base,
      verdict: 'neither',
      decisiveIndex: -1,
      decisiveT: null,
      basis,
      explanation: basis === 'confirmed' ? `All ${expected} minutes are confirmed; neither level was reached.` : `Neither level was observed in the ${expected} minutes; some are live samples and may miss a touch.`,
    };
  }
  return {
    ...base,
    verdict: 'pending',
    decisiveIndex: -1,
    decisiveT: null,
    basis,
    explanation: closed ? 'Neither level reached in the minutes available, but the final minute(s) are missing.' : 'Neither level reached yet; the candle is still forming.',
  };
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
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
