/**
 * Who held the request (T23-040): from the first step's end backwards, always the child that ended last, until all of the
 * first step is given to somebody. The server works out the same path by the same rule for its lists.
 */
import { FLAG, type TraceColumns, type TracePath } from './protocol';
import { kidsOf, type Tree } from './tree';

type Shape = Pick<TraceColumns, 'n' | 'start' | 'end' | 'flags' | 'madeUp'>;

/** Where nobody knows who waited: its parent wasn't received, or named it as its own parent. */
export const isLost = (c: Pick<TraceColumns, 'flags' | 'madeUp'>, i: number): boolean =>
  !c.madeUp && ((c.flags[i] ?? 0) & (FLAG.orphan | FLAG.ring)) !== 0;

interface Level {
  readonly step: number;
  /** It holds nothing before this. */
  readonly from: number;
  /** All after this is given away. */
  until: number;
  /** Its children, the one that ended last first. */
  readonly kids: Uint32Array;
  next: number;
}

/** The stretches in order, without a gap or an overlap; two of one step in a row are one. */
export function pathOf(c: Shape, tree: Tree): TracePath {
  const span: number[] = [];
  const from: number[] = [];
  const to: number[] = [];
  // Backwards: the last stretch comes first.
  const hold = (step: number, a: number, b: number): void => {
    if (b <= a) return;
    if (span.at(-1) === step) {
      from[from.length - 1] = a;
      return;
    }
    span.push(step);
    from.push(a);
    to.push(b);
  };
  const enter = (step: number, a: number, b: number): Level => ({
    step,
    from: a,
    until: b,
    kids: kidsOf(tree, step)
      .slice()
      .sort(
        (x, y) =>
          (c.end[y] ?? 0) - (c.end[x] ?? 0) || (c.start[y] ?? 0) - (c.start[x] ?? 0) || x - y,
      ),
    next: 0,
  });
  // A stack of its own: a chain may be 5,000 deep.
  const stack: Level[] = c.n === 0 ? [] : [enter(0, c.start[0] ?? 0, c.end[0] ?? 0)];
  for (;;) {
    const l = stack.at(-1);
    if (l === undefined) break;
    const k = l.until > l.from ? l.kids[l.next] : undefined;
    const end = k === undefined ? 0 : (c.end[k] ?? 0);
    // What ended before this step began can't have been waited for, nor what ended earlier still.
    if (k === undefined || end <= l.from) {
      hold(l.step, l.from, l.until);
      stack.pop();
      continue;
    }
    l.next++;
    const start = c.start[k] ?? 0;
    if (start >= l.until || isLost(c, k)) continue;
    const begins = Math.max(start, l.from);
    const ends = Math.min(end, l.until);
    hold(l.step, ends, l.until);
    l.until = begins;
    stack.push(enter(k, begins, ends));
  }
  return {
    span: Uint32Array.from(span.reverse()),
    from: Float64Array.from(from.reverse()),
    to: Float64Array.from(to.reverse()),
  };
}

/** How long each step held. */
export function heldOf(n: number, path: TracePath): Float64Array {
  const held = new Float64Array(n);
  path.span.forEach((i, k) => {
    held[i] = (held[i] ?? 0) + (path.to[k] ?? 0) - (path.from[k] ?? 0);
  });
  return held;
}

/** Each step's duration without what its children cover. */
export function ownOf(c: Shape, tree: Tree): Float64Array {
  const own = new Float64Array(c.n);
  for (let i = 0; i < c.n; i++) {
    const end = c.end[i] ?? 0;
    let at = c.start[i] ?? 0;
    let sum = 0;
    for (const k of kidsOf(tree, i)) {
      if (isLost(c, k)) continue;
      const start = Math.min(end, c.start[k] ?? 0);
      if (start > at) sum += start - at;
      at = Math.max(at, Math.min(end, c.end[k] ?? 0));
    }
    own[i] = sum + Math.max(0, end - at);
  }
  return own;
}
