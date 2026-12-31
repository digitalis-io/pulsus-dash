/** The lanes of a trace (T23-042): one for each value of what splits it, and in each the steps at the lowest free level. */
import { BLOCK, LANES, LEVELS, type Lane, type TraceColumns, type TraceFacts } from './protocol';
import type { Tree } from './tree';
import type { StepValues } from './values';

type Laid = Pick<TraceFacts, 'lanes' | 'laneOf' | 'levelOf' | 'order' | 'lanesAt' | 'latest'>;

interface Making {
  readonly value: number;
  readonly more: number;
  steps: number;
  held: number;
  beyond: number;
  /** When each level is free again. */
  readonly free: number[];
}

/** The lane of each value (place 0: no value), in the order in which they first work; past `LANES` the last has the rest. */
function placed(
  tree: Tree,
  v: StepValues,
  held: Float64Array,
): { laneAt: Int32Array; lanes: Making[] } {
  const seen: number[] = [];
  const holds = new Float64Array(v.values.length + 1);
  const laneAt = new Int32Array(v.values.length + 1).fill(-1);
  for (const i of tree.byStart) {
    const at = (v.of[i] ?? -1) + 1;
    if (laneAt[at] === -1) laneAt[at] = seen.push(at) - 1;
    holds[at] = (holds[at] ?? 0) + (held[i] ?? 0);
  }
  let own = seen;
  if (seen.length > LANES) {
    const kept = new Set(
      seen
        .slice()
        .sort((a, b) => (holds[b] ?? 0) - (holds[a] ?? 0) || (laneAt[a] ?? 0) - (laneAt[b] ?? 0))
        .slice(0, LANES - 1),
    );
    own = seen.filter((x) => kept.has(x));
    laneAt.fill(LANES - 1);
    own.forEach((x, l) => {
      laneAt[x] = l;
    });
  }
  const lane = (value: number, more: number): Making => ({
    value,
    more,
    steps: 0,
    held: 0,
    beyond: 0,
    free: [],
  });
  const lanes = own.map((x) => lane(x - 1, 0));
  if (own.length < seen.length) lanes.push(lane(-1, seen.length - own.length));
  return { laneAt, lanes };
}

export function lanesOf(c: TraceColumns, tree: Tree, v: StepValues, held: Float64Array): Laid {
  const { laneAt, lanes } = placed(tree, v, held);
  const laneOf = new Uint8Array(c.n);
  const levelOf = new Uint8Array(c.n);
  for (const i of tree.byStart) {
    const at = laneAt[(v.of[i] ?? -1) + 1] ?? 0;
    laneOf[i] = at;
    const lane = lanes[at];
    if (lane === undefined) continue;
    lane.steps++;
    lane.held += held[i] ?? 0;
    const start = c.start[i] ?? 0;
    let level = lane.free.findIndex((end) => end <= start);
    if (level < 0) level = lane.free.length;
    if (level >= LEVELS) {
      levelOf[i] = LEVELS;
      lane.beyond++;
      continue;
    }
    // A step without a length has its place all the same.
    lane.free[level] = Math.max(c.end[i] ?? 0, start);
    levelOf[i] = level;
  }
  const lanesAt = new Uint32Array(lanes.length + 1);
  lanes.forEach((l, k) => {
    lanesAt[k + 1] = (lanesAt[k] ?? 0) + l.steps;
  });
  const next = lanesAt.slice();
  const order = new Uint32Array(c.n);
  const latest = new Float64Array(Math.ceil(c.n / BLOCK));
  for (const i of tree.byStart) {
    const l = laneOf[i] ?? 0;
    const at = next[l] ?? 0;
    next[l] = at + 1;
    order[at] = i;
    const b = Math.floor(at / BLOCK);
    latest[b] = Math.max(latest[b] ?? 0, c.end[i] ?? 0);
  }
  return {
    lanes: lanes.map((l): Lane => ({
      value: l.value < 0 ? null : (v.values[l.value] ?? ''),
      more: l.more,
      steps: l.steps,
      held: l.held,
      levels: l.free.length + (l.beyond > 0 ? 1 : 0),
      beyond: l.beyond,
    })),
    laneOf,
    levelOf,
    order,
    lanesAt,
    latest,
  };
}
