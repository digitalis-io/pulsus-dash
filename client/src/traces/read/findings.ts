/**
 * What stands out in one trace, and the sentence about it (T23-045): fixed rules over its numbers, which give kinds and
 * numbers. Of many like findings (one kind, name and lane) the longest stands for all.
 */
import {
  ANSWER,
  FAILED,
  FLAG,
  KIND,
  WAITED,
  type Finding,
  type Found,
  type Holder,
  type Sentence,
  type Stopped,
  type TraceColumns,
  type TracePath,
} from './protocol';
import { grainOf, isLost } from './path';
import { kidsOf, type Tree } from './tree';

/** Two attempts or more failed, and at most one didn't. */
const FAILURES = 2;
/** The longest over the shortest of attempts that took about the same. */
const ALIKE = 1.05;
const ROW = 8;
const ROW_SHARE = 0.05;
/** More than so many waited together, each this long, and ended this near each other: shares of the request. */
const TOGETHER = 5;
const WAITED_SHARE = 0.1;
const ENDS_SHARE = 0.004;
const SILENT_SHARE = 0.2;
/** Who held less than this isn't named. */
const NAMED_SHARE = 0.25;
const NAMED_ELSE = 3;
/** Nor who may have waited for more than this part of it for somebody else. */
const UNSURE_SHARE = 0.5;
const MOST = 20;

/** The most telling first. */
const RANK: Readonly<Record<Finding['t'], number>> = {
  attempts: 0,
  row: 1,
  together: 2,
  errors: 3,
  silent: 4,
};

/** The most telling fate of errors first. */
const FATES = ['caller', 'stopped', 'unknown', 'unheard'] as const;
const fateOf = (s: Stopped): (typeof FATES)[number] => (typeof s === 'string' ? s : 'stopped');
const fateRank = (f: Finding): number => (f.t === 'errors' ? FATES.indexOf(fateOf(f.stopped)) : 0);

interface Group {
  readonly found: Found;
  readonly steps: readonly number[];
}

export interface Read {
  readonly findings: readonly Found[];
  readonly sentence: Sentence;
}

/** `of` by what `key` says of each. */
function grouped<K>(of: Iterable<number>, key: (i: number) => K): Map<K, number[]> {
  const out = new Map<K, number[]>();
  for (const i of of) {
    const k = key(i);
    const g = out.get(k);
    if (g === undefined) out.set(k, [i]);
    else g.push(i);
  }
  return out;
}

/** Where the error of each failed step stopped, as `Stopped` has it. A parent stands before its children. */
function fatesOf(c: TraceColumns, waited: Uint8Array): (step: number) => Stopped {
  const [CALLER, UNKNOWN, UNHEARD] = [-1, -2, -3];
  const at = new Int32Array(c.n);
  for (let i = 0; i < c.n; i++) {
    if (c.status[i] !== FAILED) continue;
    const p = c.parent[i] ?? -1;
    const answer = (waited[i] ?? 0) & ANSWER;
    at[i] =
      ((c.flags[i] ?? 0) & (FLAG.orphan | FLAG.ring)) !== 0
        ? UNKNOWN
        : p < 0 || (c.madeUp && p === 0)
          ? CALLER
          : answer === WAITED.no
            ? UNHEARD
            : answer === WAITED.unsure
              ? UNKNOWN
              : c.status[p] === FAILED
                ? (at[p] ?? 0)
                : p;
  }
  return (i) => {
    const s = at[i] ?? 0;
    return s >= 0 ? { at: s } : s === CALLER ? 'caller' : s === UNKNOWN ? 'unknown' : 'unheard';
  };
}

/**
 * How long nothing was recorded in each step that has children: what is covered by none of them nor by anything below
 * them, whoever waited for it, nor by a step whose caller isn't known: it may have been this one. NaN where it isn't known: steps are missing, or a child is the other side of a call, and
 * between the two lie the way and the clocks.
 */
function gapsOf(c: TraceColumns, tree: Tree): { ns: Float64Array; of: (i: number) => number[] } {
  const from = Float64Array.from(c.start);
  const to = Float64Array.from(c.end);
  const known = new Uint8Array(c.n).fill(1);
  for (let i = c.n - 1; i > 0; i--) {
    if ((c.hidden[i] ?? 0) > 0) known[i] = 0;
    const p = c.parent[i] ?? -1;
    if (p < 0) continue;
    from[p] = Math.min(from[p] ?? 0, from[i] ?? 0);
    to[p] = Math.max(to[p] ?? 0, to[i] ?? 0);
    if (known[i] === 0) known[p] = 0;
  }
  if ((c.hidden[0] ?? 0) > 0) known[0] = 0;
  /** The gaps of a step, from and to by turns. */
  const of = (i: number): number[] => {
    const out: number[] = [];
    const end = c.end[i] ?? 0;
    let at = c.start[i] ?? 0;
    const kids = [...kidsOf(tree, i)].sort((a, b) => (from[a] ?? 0) - (from[b] ?? 0));
    for (const k of kids) {
      const start = Math.min(end, from[k] ?? 0);
      if (start > at) out.push(at, start);
      at = Math.max(at, Math.min(end, to[k] ?? 0));
    }
    if (end > at) out.push(at, end);
    return out;
  };
  // What steps of unknown callers cover, in order and apart, and how much of it lies before each.
  const strays = Array.from({ length: c.n }, (_, i) => i)
    .filter((i) => isLost(c, i))
    .sort((a, b) => (from[a] ?? 0) - (from[b] ?? 0));
  const begins: number[] = [];
  const ends: number[] = [];
  const before = [0];
  for (const i of strays) {
    const last = ends.length - 1;
    if (last >= 0 && (from[i] ?? 0) <= (ends[last] ?? 0))
      ends[last] = Math.max(ends[last] ?? 0, to[i] ?? 0);
    else {
      begins.push(from[i] ?? 0);
      ends.push(to[i] ?? 0);
    }
  }
  begins.forEach((a, k) => before.push((before[k] ?? 0) + (ends[k] ?? 0) - a));
  /** How much of the time up to `at` they cover. */
  const strayed = (at: number): number => {
    let [lo, hi] = [0, begins.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((begins[mid] ?? 0) < at) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? 0 : (before[lo] ?? 0) - Math.max(0, (ends[lo - 1] ?? 0) - at);
  };
  const ns = new Float64Array(c.n).fill(NaN);
  for (let i = c.madeUp ? 1 : 0; i < c.n; i++) {
    const kids = kidsOf(tree, i);
    if (kids.length === 0 || known[i] === 0) continue;
    if (kids.some((k) => c.kind[k] === KIND.server || c.kind[k] === KIND.consumer)) continue;
    ns[i] = of(i).reduce((n, x, k) => {
      const free = x - strayed(x);
      return k % 2 === 0 ? n - free : n + free;
    }, 0);
  }
  return { ns, of };
}

export function findingsOf(
  c: TraceColumns,
  tree: Tree,
  laneOf: Uint8Array,
  waited: Uint8Array,
  path: TracePath,
): Read {
  const start = (i: number): number => c.start[i] ?? 0;
  const end = (i: number): number => c.end[i] ?? 0;
  const failed = (i: number): boolean => c.status[i] === FAILED;
  const whole = end(0) - start(0);
  const best = new Map<string, Group>();
  const offer = (f: Finding, steps: readonly number[], ns: number, kind = ''): void => {
    let from = Infinity;
    let to = 0;
    for (const i of steps) {
      from = Math.min(from, start(i));
      to = Math.max(to, end(i));
    }
    const key = kind === '' ? `${f.t} ${String(c.name[f.i])} ${String(laneOf[f.i])}` : kind;
    const was = best.get(key);
    if (was === undefined || was.found.ns < ns)
      best.set(key, { found: { ...f, from, to, ns }, steps });
  };
  const sum = (steps: readonly number[]): number =>
    steps.reduce((n, i) => n + end(i) - start(i), 0);
  /** None begins before the one before it ended, but for what starts are told to. */
  const inTurn = (steps: readonly number[]): boolean =>
    steps.every((k, j) => {
      const before = steps[j - 1];
      if (before === undefined) return true;
      const over = end(before) - start(k);
      return over <= 0 || over < grainOf(c, before, k);
    });
  /** The other sides of these calls, if there are any, are one. */
  const oneTarget = (steps: readonly number[]): boolean => {
    let first = -1;
    return steps.every((i) =>
      kidsOf(tree, i).every((k) => {
        if (c.kind[k] !== KIND.server) return true;
        if (first < 0) first = k;
        return c.name[k] === c.name[first] && laneOf[k] === laneOf[first];
      }),
    );
  };

  const gaps = gapsOf(c, tree);
  const began: number[] = [];
  for (let p = 0; p < c.n; p++) {
    const kids = kidsOf(tree, p);
    // It may have begun in one that wasn't sent, too.
    if (
      failed(p) &&
      c.hidden[p] === 0 &&
      !kids.some((k) => failed(k) && ((waited[k] ?? 0) & ANSWER) !== WAITED.no)
    )
      began.push(p);
    const gap = gaps.ns[p] ?? 0;
    if (gap > SILENT_SHARE * whole) offer({ t: 'silent', i: p }, [p], gap);
    if (kids.length < FAILURES || (c.madeUp && p === 0)) continue;
    for (const steps of grouped(kids, (i) => (isLost(c, i) ? -1 : c.name[i])).values()) {
      const [i = 0] = steps;
      if (steps.length < FAILURES || isLost(c, i) || !inTurn(steps)) continue;
      const bad = steps.reduce((n, k) => n + (failed(k) ? 1 : 0), 0);
      const all = sum(steps);
      if (bad >= FAILURES && steps.length - bad <= 1 && oneTarget(steps)) {
        let [least, most] = [Infinity, 0];
        for (const k of steps) {
          least = Math.min(least, end(k) - start(k));
          most = Math.max(most, end(k) - start(k));
        }
        const alike = most <= ALIKE * least;
        offer({ t: 'attempts', i, n: steps.length, failed: bad, alike }, steps, all);
      } else if (steps.length >= ROW && all >= ROW_SHARE * whole)
        offer({ t: 'row', i, n: steps.length }, steps, all);
    }
  }

  const long: number[] = [];
  for (let i = c.madeUp ? 1 : 0; i < c.n; i++) {
    // One that still runs hasn't ended with others.
    if (((c.flags[i] ?? 0) & FLAG.running) === 0 && end(i) - start(i) > WAITED_SHARE * whole)
      long.push(i);
  }
  const locked: number[][] = [];
  for (const steps of grouped(long, (i) => c.name[i]).values()) {
    if (steps.length <= TOGETHER) continue;
    steps.sort((a, b) => end(a) - end(b) || a - b);
    let [from, to] = [0, 0];
    for (let a = 0, b = 0; b < steps.length; b++) {
      while (end(steps[b] ?? 0) - end(steps[a] ?? 0) > ENDS_SHARE * whole) a++;
      if (b + 1 - a > to - from) [from, to] = [a, b + 1];
    }
    if (to - from > TOGETHER) locked.push(steps.slice(from, to));
  }
  // Those that wait for one of these end with it: what they waited for is told.
  const inner = new Set(locked.flat().map((i) => c.parent[i] ?? -1));
  for (const all of locked) {
    const steps = all.filter((i) => !inner.has(i));
    if (steps.length <= TOGETHER) continue;
    steps.sort((a, b) => start(a) - start(b) || a - b);
    offer({ t: 'together', i: steps[0] ?? 0, n: steps.length }, steps, sum(steps));
  }

  began.sort((a, b) => start(a) - start(b) || a - b);
  const fate = fatesOf(c, waited);
  const fateKey = (i: number): string => {
    const stopped = fate(i);
    const where = typeof stopped === 'string' ? stopped : `at ${String(laneOf[stopped.at])}`;
    return `errors ${String(laneOf[i])} ${where}`;
  };
  for (const [key, steps] of grouped(began, fateKey)) {
    const [i = 0] = steps;
    offer({ t: 'errors', i, n: steps.length, stopped: fate(i) }, steps, sum(steps), key);
  }

  const groups = [...best.values()]
    .sort(
      (a, b) =>
        RANK[a.found.t] - RANK[b.found.t] ||
        fateRank(a.found) - fateRank(b.found) ||
        b.found.ns - a.found.ns,
    )
    .slice(0, MOST);
  return {
    findings: groups.map((g) => g.found),
    sentence: sentenceOf(c, tree, laneOf, waited, path, groups, whole, gaps.of),
  };
}

function sentenceOf(
  c: TraceColumns,
  tree: Tree,
  laneOf: Uint8Array,
  waited: Uint8Array,
  path: TracePath,
  groups: readonly Group[],
  whole: number,
  gapsOfStep: (i: number) => number[],
): Sentence {
  interface Held {
    i: number;
    readonly lane: number;
    ns: number;
    most: number;
    unsure: number;
    /** Places in the path. */
    readonly at: number[];
  }
  const by = new Map<string, Held>();
  path.span.forEach((i, k) => {
    // Between several beginnings nobody held.
    if (c.madeUp && i === 0) return;
    const ns = (path.to[k] ?? 0) - (path.from[k] ?? 0);
    const lane = laneOf[i] ?? 0;
    const key = `${String(lane)} ${String(c.name[i])}`;
    let h = by.get(key);
    if (h === undefined) by.set(key, (h = { i, lane, ns: 0, most: 0, unsure: 0, at: [] }));
    h.ns += ns;
    h.unsure += path.unsure[k] ?? 0;
    h.at.push(k);
    if (ns > h.most) [h.i, h.most] = [i, ns];
  });
  const [top, ...rest] = [...by.values()].sort((a, b) => b.ns - a.ns || a.i - b.i);
  const holder = ({ i, lane, ns }: Holder): Holder => ({ i, lane, ns });
  if (top === undefined || top.ns < NAMED_SHARE * whole)
    return {
      t: 'nobody',
      first: (top === undefined ? [] : [top, ...rest]).slice(0, NAMED_ELSE).map(holder),
    };
  if (top.unsure > UNSURE_SHARE * top.ns) {
    let [i, most]: [number | null, number] = [null, 0];
    for (const k of top.at) {
      if ((path.unsure[k] ?? 0) <= most) continue;
      for (const x of kidsOf(tree, path.span[k] ?? 0)) {
        if (((waited[x] ?? 0) & ANSWER) !== WAITED.unsure) continue;
        const ns =
          Math.min(path.to[k] ?? 0, c.end[x] ?? 0) - Math.max(path.from[k] ?? 0, c.start[x] ?? 0);
        if (ns > most) [i, most] = [x, ns];
      }
    }
    return { t: 'unsure', i, ns: top.unsure };
  }

  const above = new Set<number>();
  for (let p = top.i; p >= 0; p = c.parent[p] ?? -1) above.add(p);
  const own = (i: number): boolean => laneOf[i] === top.lane && c.name[i] === c.name[top.i];
  // "Of it": of the time that the one who is named held, not of another step of that name beside the path.
  const inHeld = (i: number): boolean => {
    const of = top.at.filter((k) => path.span[k] === i);
    const gaps = gapsOfStep(i);
    return gaps.every(
      (a, g) =>
        g % 2 === 1 ||
        of.some((k) => (path.from[k] ?? 0) <= a && (path.to[k] ?? 0) >= (gaps[g + 1] ?? 0)),
    );
  };
  const also = groups.findIndex(({ found, steps }) => {
    switch (found.t) {
      case 'attempts':
        return steps.some((i) => above.has(i));
      case 'errors':
        return laneOf[found.i] === top.lane;
      case 'silent':
        return own(found.i) && inHeld(found.i);
      default:
        return own(found.i);
    }
  });
  return { t: 'held', by: holder(top), also: also < 0 ? null : also };
}
