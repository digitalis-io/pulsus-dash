/**
 * The steps of a trace as rows, in the order of the calls (T23-042): each under the step that called it, by start, and runs of
 * like steps as one. A step whose caller isn't known stands under nobody, after the first step and all that it called.
 */
import { coverOf } from './cover';
import { isLost, lostOf } from './path';
import {
  CROWD,
  FAILED,
  RUN,
  type Tells,
  type TraceColumns,
  type TraceFacts,
  type TraceRows,
} from './protocol';
import { kidsOf, type Tree } from './tree';

/** A list that grows by what it is given. */
interface Runs {
  readonly of: number[];
  readonly at: number[];
}

const KINDS = 8;
/** Names and kind of two like steps are the same. */
const likeness = (c: TraceColumns, i: number): number =>
  (c.name[i] ?? 0) * KINDS + (c.kind[i] ?? 0);

/** What stands below a step: its calls by start, each run of like ones as -1 less its number. */
function folded(c: TraceColumns, calls: Uint32Array, runs: Runs): number[] {
  const out: number[] = [];
  if (calls.length < RUN) {
    out.push(...calls);
    return out;
  }
  const fold = (of: Iterable<number>): number => {
    for (const i of of) runs.of.push(i);
    return -1 - (runs.at.push(runs.of.length) - 2);
  };
  // Runs first: the order of the calls stays as it was.
  const parts: number[][] = [];
  let singles = 0;
  for (let a = 0; a < calls.length;) {
    const like = likeness(c, calls[a] ?? 0);
    let b = a + 1;
    while (b < calls.length && likeness(c, calls[b] ?? 0) === like) b++;
    if (b - a >= RUN) parts.push([...calls.subarray(a, b)]);
    else for (let k = a; k < b; k++) parts.push([calls[k] ?? 0]);
    singles += b - a >= RUN ? 1 : b - a;
    a = b;
  }
  if (singles <= CROWD) {
    for (const p of parts) out.push(p.length > 1 ? fold(p) : (p[0] ?? 0));
    return out;
  }
  // Two queries by turns, a thousand times: like ones stand together where the first of them began.
  const groups = new Map<number, number[]>();
  for (const i of calls) {
    const like = likeness(c, i);
    const g = groups.get(like);
    if (g === undefined) groups.set(like, [i]);
    else g.push(i);
  }
  for (const i of calls) {
    const g = groups.get(likeness(c, i)) ?? [];
    if (g.length < RUN) out.push(i);
    else if (g[0] === i) out.push(fold(g));
  }
  return out;
}

/** Above this part of the steps one kind is nearly all there is, and tells nothing. */
const NEARLY_ALL = 0.9;
/** The series colours. */
const HUES = 8;
/** The colour of each kind, the same on every trace: not said, internal, server, client, producer, consumer. */
const KIND_HUE = [7, 6, 0, 1, 2, 3];

/** The hue of each step where nothing splits the trace: of its kind, or of its name, who held longest first. */
function huesOf(c: TraceColumns, held: Float64Array): { tells: Tells; hueOf: Uint8Array } {
  const first = c.madeUp ? 1 : 0;
  const kinds = new Uint32Array(KINDS);
  for (let i = first; i < c.n; i++) {
    const k = c.kind[i] ?? 0;
    kinds[k] = (kinds[k] ?? 0) + 1;
  }
  if (Math.max(...kinds) <= NEARLY_ALL * (c.n - first))
    return { tells: 'kind', hueOf: Uint8Array.from(c.kind, (k) => KIND_HUE[k] ?? 7) };
  const names = new Map<number, { held: number; steps: number }>();
  for (let i = first; i < c.n; i++) {
    const name = c.name[i] ?? 0;
    const was = names.get(name) ?? { held: 0, steps: 0 };
    names.set(name, { held: was.held + (held[i] ?? 0), steps: was.steps + 1 });
  }
  const order = [...names].sort(([, a], [, b]) => b.held - a.held || b.steps - a.steps);
  const hue = new Map(order.map(([name], k) => [name, Math.min(k, HUES - 1)]));
  return { tells: 'name', hueOf: Uint8Array.from(c.name, (x) => hue.get(x) ?? HUES - 1) };
}

type Split = Pick<TraceFacts, 'lanes' | 'laneOf'>;

/** The hue of each step by what splits the trace: as its lane has it, or, with more values than colours, the last for the rest. */
function splitHues({ lanes, laneOf }: Split): Uint8Array {
  if (lanes.length <= HUES) return laneOf.slice();
  const kept = lanes
    .map(({ held, steps }, l) => ({ held, steps, l }))
    .sort((a, b) => b.held - a.held || b.steps - a.steps || a.l - b.l)
    .slice(0, HUES - 1)
    .map(({ l }) => l)
    .sort((a, b) => a - b);
  const hue = lanes.map((_, l) => (kept.includes(l) ? kept.indexOf(l) : HUES - 1));
  return laneOf.map((l) => hue[l] ?? HUES - 1);
}

/** `split`: the lanes of the attribute that tells the steps apart, and gives the colours; null: none does. */
export function callsOf(
  c: TraceColumns,
  tree: Tree,
  held: Float64Array,
  split: Split | null,
): TraceRows {
  const runs: Runs = { of: [], at: [0] };
  const line: number[] = [];
  const depth: number[] = [];
  const at = new Int32Array(c.n).fill(-1);
  // A stack of its own: a chain may be 5,000 deep.
  const todo: number[] = [];
  const deep: number[] = [];
  const later = (of: ArrayLike<number>, d: number): void => {
    for (let k = of.length - 1; k >= 0; k--) {
      todo.push(of[k] ?? 0);
      deep.push(d);
    }
  };
  // Under the first step hang those, too, whose callers aren't known; under a made-up one all beginnings.
  const lost = c.madeUp ? kidsOf(tree, 0) : Uint32Array.from(lostOf(c, tree));
  later(folded(c, lost, runs), 0);
  if (!c.madeUp && c.n > 0) later([0], 0);
  for (;;) {
    const x = todo.pop();
    if (x === undefined) break;
    const d = deep.pop() ?? 0;
    const l = line.push(x) - 1;
    depth.push(d);
    if (x < 0) {
      const k = -1 - x;
      later(runs.of.slice(runs.at[k], runs.at[k + 1]), d + 1);
      continue;
    }
    at[x] = l;
    const kids = kidsOf(tree, x);
    if (kids.length > 0)
      later(folded(c, x === 0 ? kids.filter((i) => !isLost(c, i)) : kids, runs), d + 1);
  }
  const n = line.length;
  const end = new Uint32Array(n);
  const above: number[] = [];
  /** How long the steps before each line held. */
  const heldTo = new Float64Array(n + 1);
  for (let l = 0; l <= n; l++) {
    while (above.length > 0 && (l === n || (depth[above.at(-1) ?? 0] ?? 0) >= (depth[l] ?? 0)))
      end[above.pop() ?? 0] = l;
    if (l === n) break;
    above.push(l);
    heldTo[l + 1] = (heldTo[l] ?? 0) + (held[line[l] ?? -1] ?? 0);
  }
  const many = runs.at.length - 1;
  const until = new Float64Array(runs.of.length);
  const [runTook, runHeld] = [new Float64Array(many), new Float64Array(many)];
  const runFailed = new Uint32Array(many);
  const failures: number[] = [];
  let closed = 0;
  let hidden = 0;
  line.forEach((x, l) => {
    if (l >= hidden) closed++;
    if (x >= 0 && c.status[x] === FAILED) failures.push(l);
    if (x >= 0) return;
    const k = -1 - x;
    const last = end[l] ?? 0;
    hidden = Math.max(hidden, last);
    const of = runs.of.slice(runs.at[k], runs.at[k + 1]);
    let latest = -Infinity;
    of.forEach((i, j) => {
      latest = Math.max(latest, c.end[i] ?? 0);
      until[(runs.at[k] ?? 0) + j] = latest;
      if (c.status[i] === FAILED) runFailed[k] = (runFailed[k] ?? 0) + 1;
    });
    const cover = coverOf(
      of,
      (i) => c.start[i] ?? 0,
      (i) => c.end[i] ?? 0,
    );
    runTook[k] = cover.to.reduce((sum, b, j) => sum + b - (cover.from[j] ?? 0), 0);
    runHeld[k] = (heldTo[last] ?? 0) - (heldTo[l] ?? 0);
  });
  return {
    line: Int32Array.from(line),
    depth: Uint32Array.from(depth),
    end,
    at,
    of: Uint32Array.from(runs.of),
    until,
    runsAt: Uint32Array.from(runs.at),
    runTook,
    runHeld,
    runFailed,
    failures: Uint32Array.from(failures),
    closed,
    ...(split === null ? huesOf(c, held) : { tells: 'split', hueOf: splitHues(split) }),
  };
}
