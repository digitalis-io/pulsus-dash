/** The order of a trace's steps: by start, and each one's children by start. */
import type { TraceColumns } from './protocol';

export interface Tree {
  /** All steps by start; of equal ones the one that was sent first. */
  readonly byStart: Uint32Array;
  /** The children of step `i`, by start: `kids[kidsAt[i]]` up to `kids[kidsAt[i + 1]]`. */
  readonly kids: Uint32Array;
  readonly kidsAt: Uint32Array;
}

type Shape = Pick<TraceColumns, 'n' | 'parent' | 'start'>;

export function treeOf(c: Shape): Tree {
  const byStart = new Uint32Array(c.n);
  for (let i = 0; i < c.n; i++) byStart[i] = i;
  byStart.sort((a, b) => (c.start[a] ?? 0) - (c.start[b] ?? 0) || a - b);
  const kidsAt = new Uint32Array(c.n + 1);
  for (const p of c.parent) if (p >= 0) kidsAt[p + 1] = (kidsAt[p + 1] ?? 0) + 1;
  for (let i = 0; i < c.n; i++) kidsAt[i + 1] = (kidsAt[i + 1] ?? 0) + (kidsAt[i] ?? 0);
  const next = kidsAt.slice();
  const kids = new Uint32Array(kidsAt[c.n] ?? 0);
  for (const i of byStart) {
    const p = c.parent[i] ?? -1;
    if (p < 0) continue;
    kids[next[p] ?? 0] = i;
    next[p] = (next[p] ?? 0) + 1;
  }
  return { byStart, kids, kidsAt };
}

export const kidsOf = (t: Tree, i: number): Uint32Array =>
  t.kids.subarray(t.kidsAt[i] ?? 0, t.kidsAt[i + 1] ?? 0);
