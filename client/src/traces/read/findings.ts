/**
 * What stands out in one trace, and the sentence about it (T23-045): fixed rules over its numbers, which give kinds and
 * numbers. Of many like findings (one kind, name and lane) the longest stands for all.
 */
import {
  FAILED,
  type Finding,
  type Found,
  type Holder,
  type Sentence,
  type TraceColumns,
  type TracePath,
} from './protocol';
import { isLost } from './path';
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
const MOST = 20;

/** The most telling first. */
const RANK: Readonly<Record<Finding['t'], number>> = {
  attempts: 0,
  row: 1,
  together: 2,
  errors: 3,
  silent: 4,
};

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

export function findingsOf(
  c: TraceColumns,
  tree: Tree,
  laneOf: Uint8Array,
  own: Float64Array,
  path: TracePath,
): Read {
  const start = (i: number): number => c.start[i] ?? 0;
  const end = (i: number): number => c.end[i] ?? 0;
  const failed = (i: number): boolean => c.status[i] === FAILED;
  const whole = end(0) - start(0);
  const best = new Map<string, Group>();
  const offer = (f: Finding, steps: readonly number[], ns: number): void => {
    let from = Infinity;
    let to = 0;
    for (const i of steps) {
      from = Math.min(from, start(i));
      to = Math.max(to, end(i));
    }
    const key = `${f.t} ${String(c.name[f.i])} ${String(laneOf[f.i])}`;
    const was = best.get(key);
    if (was === undefined || was.found.ns < ns)
      best.set(key, { found: { ...f, from, to, ns }, steps });
  };
  const sum = (steps: readonly number[]): number =>
    steps.reduce((n, i) => n + end(i) - start(i), 0);

  const began: number[] = [];
  for (let p = 0; p < c.n; p++) {
    const kids = kidsOf(tree, p);
    if (kids.length === 0) {
      if (failed(p)) began.push(p);
      continue;
    }
    if (failed(p) && !kids.some(failed)) began.push(p);
    if (c.madeUp && p === 0) continue;
    if ((own[p] ?? 0) > SILENT_SHARE * whole && c.hidden[p] === 0)
      offer({ t: 'silent', i: p }, [p], own[p] ?? 0);
    if (kids.length < FAILURES) continue;
    for (const steps of grouped(kids, (i) => (isLost(c, i) ? -1 : c.name[i])).values()) {
      const [i = 0] = steps;
      if (steps.length < FAILURES || isLost(c, i)) continue;
      const bad = steps.reduce((n, k) => n + (failed(k) ? 1 : 0), 0);
      const all = sum(steps);
      if (bad >= FAILURES && steps.length - bad <= 1) {
        const each = steps.map((k) => end(k) - start(k));
        const alike = Math.max(...each) <= ALIKE * Math.min(...each);
        offer({ t: 'attempts', i, n: steps.length, failed: bad, alike }, steps, all);
      } else if (
        steps.length >= ROW &&
        all >= ROW_SHARE * whole &&
        steps.every((k, j) => j === 0 || start(k) >= end(steps[j - 1] ?? 0))
      )
        offer({ t: 'row', i, n: steps.length }, steps, all);
    }
  }

  const long: number[] = [];
  for (let i = c.madeUp ? 1 : 0; i < c.n; i++)
    if (end(i) - start(i) > WAITED_SHARE * whole) long.push(i);
  const waited: number[][] = [];
  for (const steps of grouped(long, (i) => c.name[i]).values()) {
    if (steps.length <= TOGETHER) continue;
    steps.sort((a, b) => end(a) - end(b) || a - b);
    let [from, to] = [0, 0];
    for (let a = 0, b = 0; b < steps.length; b++) {
      while (end(steps[b] ?? 0) - end(steps[a] ?? 0) > ENDS_SHARE * whole) a++;
      if (b + 1 - a > to - from) [from, to] = [a, b + 1];
    }
    if (to - from > TOGETHER) waited.push(steps.slice(from, to));
  }
  // Those that wait for one of these end with it: what they waited for is told.
  const inner = new Set(waited.flat().map((i) => c.parent[i] ?? -1));
  for (const all of waited) {
    const steps = all.filter((i) => !inner.has(i));
    if (steps.length <= TOGETHER) continue;
    steps.sort((a, b) => start(a) - start(b) || a - b);
    offer({ t: 'together', i: steps[0] ?? 0, n: steps.length }, steps, sum(steps));
  }

  began.sort((a, b) => start(a) - start(b) || a - b);
  for (const steps of grouped(began, (i) => laneOf[i]).values()) {
    const [i = 0] = steps;
    let stopped: number | null = i;
    while (stopped !== null && stopped >= 0 && failed(stopped))
      stopped = isLost(c, stopped) ? null : (c.parent[stopped] ?? -1);
    // The one that was made up is nobody.
    if (c.madeUp && stopped === 0) stopped = -1;
    offer({ t: 'errors', i, n: steps.length, stopped }, steps, sum(steps));
  }

  const groups = [...best.values()]
    .sort((a, b) => RANK[a.found.t] - RANK[b.found.t] || b.found.ns - a.found.ns)
    .slice(0, MOST);
  return {
    findings: groups.map((g) => g.found),
    sentence: sentenceOf(c, laneOf, path, groups, whole),
  };
}

function sentenceOf(
  c: TraceColumns,
  laneOf: Uint8Array,
  path: TracePath,
  groups: readonly Group[],
  whole: number,
): Sentence {
  const by = new Map<
    string,
    { i: number; lane: number; ns: number; most: number; steps: Set<number> }
  >();
  path.span.forEach((i, k) => {
    // Between several beginnings nobody held.
    if (c.madeUp && i === 0) return;
    const ns = (path.to[k] ?? 0) - (path.from[k] ?? 0);
    const lane = laneOf[i] ?? 0;
    const key = `${String(lane)} ${String(c.name[i])}`;
    let h = by.get(key);
    if (h === undefined) by.set(key, (h = { i, lane, ns: 0, most: 0, steps: new Set() }));
    h.ns += ns;
    h.steps.add(i);
    if (ns > h.most) [h.i, h.most] = [i, ns];
  });
  const [top, ...rest] = [...by.values()].sort((a, b) => b.ns - a.ns || a.i - b.i);
  const holder = ({ i, lane, ns }: Holder): Holder => ({ i, lane, ns });
  if (top === undefined || top.ns < NAMED_SHARE * whole)
    return {
      t: 'nobody',
      first: (top === undefined ? [] : [top, ...rest]).slice(0, NAMED_ELSE).map(holder),
    };
  // A finding is about the same lane if a step of it is there, or if the one that held is below one of several alike.
  const near = new Set(top.steps);
  for (let p = c.parent[top.i] ?? -1; p >= 0; p = c.parent[p] ?? -1) near.add(p);
  const also = groups.findIndex(
    ({ found, steps }) =>
      laneOf[found.i] === top.lane || (steps.length > 1 && steps.some((i) => near.has(i))),
  );
  return { t: 'held', by: holder(top), also: also < 0 ? null : also };
}
