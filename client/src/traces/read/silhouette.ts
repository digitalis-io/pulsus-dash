/** How many steps are at work at each moment, for lanes with too many steps to draw one by one (T23-043). */
import { SLICES, type Silhouette, type TraceColumns, type TraceFacts } from './protocol';
import type { Tree } from './tree';

/** From so many steps in view on a lane is drawn as a silhouette. */
export const MANY = 150;

export function silhouetteOf(
  c: TraceColumns,
  tree: Tree,
  f: TraceFacts,
  from: number,
  to: number,
): Silhouette {
  const lanes = f.lanes.length;
  const work = new Float32Array(lanes * SLICES);
  const wait = new Float32Array(lanes * SLICES);
  const slice = (to - from) / SLICES;
  // What begins at a slice, and what is in part of it alone.
  const [begins, parts] = [new Float64Array(SLICES + 1), new Float64Array(SLICES + 1)];
  f.lanes.forEach((lane, l) => {
    if (lane.steps < MANY) return;
    for (const waits of [false, true]) {
      begins.fill(0);
      parts.fill(0);
      const add = (at: number, n: number): void => {
        parts[at] = (parts[at] ?? 0) + n;
      };
      const [first = 0, last = 0] = f.lanesAt.subarray(l, l + 2);
      for (let p = first; p < last; p++) {
        const i = f.order[p] ?? 0;
        if ((tree.kidsAt[i + 1] ?? 0) > (tree.kidsAt[i] ?? 0) !== waits) continue;
        const a = Math.max(0, ((c.start[i] ?? 0) - from) / slice);
        const b = Math.min(SLICES, ((c.end[i] ?? 0) - from) / slice);
        if (b < a || a >= SLICES) continue;
        const [x, y] = [Math.floor(a), Math.floor(b)];
        if (x === y) {
          add(x, b - a);
          continue;
        }
        add(x, x + 1 - a);
        add(y, b - y);
        begins[x + 1] = (begins[x + 1] ?? 0) + 1;
        begins[y] = (begins[y] ?? 0) - 1;
      }
      const out = waits ? wait : work;
      let n = 0;
      for (let s = 0; s < SLICES; s++) {
        n += begins[s] ?? 0;
        out[l * SLICES + s] = n + (parts[s] ?? 0);
      }
    }
  });
  return { by: f.by, from, to, work, wait };
}
