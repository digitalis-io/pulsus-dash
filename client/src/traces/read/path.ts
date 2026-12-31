/**
 * Who held the request (T23-040): from the first step's end backwards, always the child that ended last, until all of the
 * first step is given to somebody. The server works out the same path by the same rule for its lists.
 */
import {
  ANSWER,
  FLAG,
  KIND,
  WAIT_BIT,
  WAITED,
  type TraceColumns,
  type TracePath,
} from './protocol';
import { kidsOf, type Tree } from './tree';

type Shape = Pick<
  TraceColumns,
  'n' | 'start' | 'end' | 'flags' | 'madeUp' | 'parent' | 'kind' | 'startNs' | 'cut' | 'hidden'
>;
type Times = Pick<TraceColumns, 'start' | 'startNs'>;

/** Where nobody knows who waited: its parent wasn't received, or named it as its own parent. */
export const isLost = (c: Pick<TraceColumns, 'flags' | 'madeUp'>, i: number): boolean =>
  !c.madeUp && ((c.flags[i] ?? 0) & (FLAG.orphan | FLAG.ring)) !== 0;

/**
 * How finely the starts of these steps are told, ns. Some sources cut starts to whole ms and keep durations exact: that
 * alone lets a step end up to so much late.
 */
export function grainOf({ start, startNs }: Times, i: number, j: number): number {
  const base = Number(startNs.slice(-6));
  const whole = (by: number): boolean =>
    (base + (start[i] ?? 0)) % by === 0 && (base + (start[j] ?? 0)) % by === 0;
  return whole(1e6) ? 1e6 : whole(1e3) ? 1e3 : 1;
}

/** Whether a step's end is later than its parent's, and by more than starts are told to. */
function isOver(c: Shape, i: number): boolean {
  const p = c.parent[i] ?? -1;
  if (p < 0 || (c.madeUp && p === 0)) return false;
  const over = (c.end[i] ?? 0) - (c.end[p] ?? 0);
  return over > 0 && over >= grainOf(c, i, p);
}

/**
 * Whether step `i` was waited for: `WAITED.yes`, `.no` or `.unsure`. By the kinds of the step and its parent and by their
 * times only, which the server has, too, where it looks for who held. The first that fits.
 */
export function waitedFor(c: Shape, i: number): number {
  const p = c.parent[i] ?? -1;
  if (p < 0 || (c.madeUp && p === 0)) return WAITED.yes;
  // Who called it isn't known.
  if (isLost(c, i)) return WAITED.unsure;
  const runs = (k: number): boolean => ((c.flags[k] ?? 0) & FLAG.running) !== 0;
  if (runs(i) && !runs(p)) return WAITED.no;
  const [kind, by] = [c.kind[i] ?? 0, c.kind[p] ?? 0];
  const { internal, server, client, producer, consumer } = KIND;
  // Sending a message waits for the queue, not for who works on it.
  if (by === producer && (kind === server || kind === consumer)) return WAITED.no;
  const over = isOver(c, i);
  // The step that sent the message wasn't recorded.
  if (kind === consumer && (by === server || by === client || by === 0))
    return over ? WAITED.no : WAITED.unsure;
  if (!over) return WAITED.yes;
  // The same process and clock: it went on.
  if (kind === internal || kind === client || kind === producer || kind === consumer)
    return WAITED.no;
  const took = (k: number): number => (c.end[k] ?? 0) - (c.start[k] ?? 0);
  if (took(i) > took(p)) return WAITED.no;
  // A call waits for its answer, so the clocks of its two sides differ.
  return kind === server && by === client ? WAITED.yes : WAITED.unsure;
}

/** `waitedFor` of each, with the bits of `WAIT_BIT`. */
export function waitedOf(c: Shape): Uint8Array {
  const { over, unheard, doubt, ahead } = WAIT_BIT;
  const out = new Uint8Array(c.n);
  // A parent stands before its children.
  for (let i = 0; i < c.n; i++) {
    const answer = waitedFor(c, i);
    const late = isOver(c, i);
    out[i] =
      answer |
      (late ? over : 0) |
      (answer === WAITED.no ? unheard : answer === WAITED.unsure ? doubt : late ? ahead : 0) |
      ((out[c.parent[i] ?? -1] ?? 0) & (unheard | doubt | ahead));
  }
  return out;
}

const isYes = (waited: Uint8Array, i: number): boolean =>
  ((waited[i] ?? 0) & ANSWER) === WAITED.yes;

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

type Stretches = Omit<TracePath, 'unsure'>;

/** The stretches in order, without a gap or an overlap; two of one step in a row are one. */
export function pathOf(c: Shape, tree: Tree, waited: Uint8Array): Stretches {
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
    if (start >= l.until || !isYes(waited, k)) continue;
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

/** Of each stretch the time that children cover of which nobody knows whether they were waited for. */
export function unsureOf(
  c: Shape,
  tree: Tree,
  waited: Uint8Array,
  { span, from, to }: Stretches,
): Float64Array {
  /** What such children of a step cover, from and to by turns, and how far its stretches have come. */
  const covers = new Map<number, { readonly of: readonly number[]; at: number }>();
  const coverOf = (i: number): number[] => {
    const of: number[] = [];
    for (const k of kidsOf(tree, i)) {
      if (((waited[k] ?? 0) & ANSWER) !== WAITED.unsure) continue;
      const [a, b] = [c.start[k] ?? 0, c.end[k] ?? 0];
      if (of.length > 0 && a <= (of.at(-1) ?? 0)) of[of.length - 1] = Math.max(b, of.at(-1) ?? 0);
      else of.push(a, b);
    }
    return of;
  };
  return Float64Array.from(span, (i, k) => {
    let l = covers.get(i);
    if (l === undefined) covers.set(i, (l = { of: coverOf(i), at: 0 }));
    const [a, b] = [from[k] ?? 0, to[k] ?? 0];
    while (l.at < l.of.length && (l.of[l.at + 1] ?? 0) <= a) l.at += 2;
    let sum = 0;
    for (let j = l.at; j < l.of.length && (l.of[j] ?? 0) < b; j += 2)
      sum += Math.min(b, l.of[j + 1] ?? 0) - Math.max(a, l.of[j] ?? 0);
    return sum;
  });
}

/** Each step's duration without what children cover that it waited for; NaN where steps below it are missing. */
export function ownOf(c: Shape, tree: Tree, waited: Uint8Array): Float64Array {
  const own = new Float64Array(c.n);
  for (let i = 0; i < c.n; i++) {
    if (c.cut !== null || (c.hidden[i] ?? 0) > 0) {
      own[i] = NaN;
      continue;
    }
    const end = c.end[i] ?? 0;
    let at = c.start[i] ?? 0;
    let sum = 0;
    for (const k of kidsOf(tree, i)) {
      if (!isYes(waited, k)) continue;
      const start = Math.min(end, c.start[k] ?? 0);
      if (start > at) sum += start - at;
      at = Math.max(at, Math.min(end, c.end[k] ?? 0));
    }
    own[i] = sum + Math.max(0, end - at);
  }
  return own;
}
