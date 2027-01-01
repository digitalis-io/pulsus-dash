/**
 * The slowest of more than one search gives (SRF-040, T09-025 item 3). A search gives the most recent, not the slowest, and the
 * picture counts in doublings: so where a doubling holds more than fit, the source is asked how many are above a duration
 * within it, until one is found above which they fit.
 */
import { useEffect, useRef, useState } from 'react';
import type { TraceSelected } from '../../../state/tracesParams';
import type { Reading } from '../../../traces/query/read';
import { countIn, slowest, type DurationGrid } from './bucketGrid';
import { MOST_LISTED, readSelected, type FindScope, type Picture } from './useFind';

/** So many the list shows: "the slowest" are at least these. */
const LEAST = 50;
/** How many to aim at: far from both ends. */
const AIM = 200;
/** Each is a count over the whole time. */
const READS = 12;

/** So many took longer than `ns`. */
export interface Above {
  readonly ns: number;
  readonly n: number;
}

/**
 * A duration above which there are some, and no more than fit, between `low`, above which there are too many, and `high`, above
 * which there are too few. Where so many took equally long that there is none: the one above which there are few; null: none.
 */
export async function leastOf(
  low: Above,
  high: Above,
  count: (ns: number) => Promise<number>,
): Promise<number | null> {
  let [many, few] = [low, high];
  /** How often in a row there were too many, or too few below 0. */
  let side = 0;
  for (let i = 0; i < READS && few.ns - many.ns > 1; i++) {
    const [a, b, n, m] = [many.ns, few.ns, many.n, few.n].map((x) => Math.log(Math.max(0.5, x)));
    if (a === undefined || b === undefined || n === undefined || m === undefined) break;
    // Where a straight line between the two has as many as are wanted; halfway once it stays on one side, as no line fits then.
    const share = Math.abs(side) >= 2 ? 0.5 : (n - Math.log(AIM)) / (n - m);
    const ns = Math.round(Math.exp(a + Math.max(0.02, Math.min(0.98, share)) * (b - a)));
    const own = { ns, n: await count(ns) };
    if (own.n >= LEAST && own.n <= MOST_LISTED) return ns;
    const isMany = own.n > MOST_LISTED;
    if (isMany) many = own;
    else few = own;
    side = isMany ? Math.max(0, side) + 1 : Math.min(0, side) - 1;
  }
  return few.n > 0 ? few.ns : null;
}

export interface Slowest {
  readonly find: () => void;
  /**
   * It is looked for; or why it wasn't found: too many took about as long, the source didn't count to the end, or an error.
   */
  readonly is: 'idle' | 'reading' | 'equal' | 'stopped' | { readonly error: unknown };
}

/** The source didn't count to the end, so nobody knows how many there are. */
class Stopped extends Error {}

/** So many took longer, or more. */
async function countTo(read: Promise<Picture>): Promise<number> {
  const { grid, isCut } = await read;
  // Of a part there are at least as many: too many stay too many.
  if (isCut && grid.total <= MOST_LISTED) throw new Stopped();
  return grid.total;
}

interface State {
  readonly of: string;
  readonly is: Slowest['is'];
  /** The search that says so. */
  readonly by: AbortController | null;
}

/** Selects the slowest of the picture, or of what is selected in it. `of`: what was asked for; another one ends the search. */
export function useSlowest(a: {
  readonly scope: FindScope;
  readonly reading: Reading;
  readonly picture: Picture | null;
  readonly sel: TraceSelected | null;
  readonly of: string;
  readonly onFound: (s: TraceSelected) => void;
}): Slowest {
  const { scope, reading, picture, sel, of, onFound } = a;
  const [state, setState] = useState<State>({ of, is: 'idle', by: null });
  const running = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      running.current?.abort();
    },
    [of],
  );
  const find = (): void => {
    if (picture === null) return;
    const { grid, isCut } = picture;
    const top = slowest(grid, LEAST, sel);
    if (top === null) return;
    running.current?.abort();
    if (isCut) {
      setState({ of, is: 'stopped', by: null });
      return;
    }
    const n = countIn(grid, top);
    if (n <= MOST_LISTED) {
      onFound(top);
      return;
    }
    const own = new AbortController();
    running.current = own;
    setState({ of, is: 'reading', by: own });
    /** One that was ended says nothing of the next one. */
    const end = (is: Slowest['is']): void => {
      setState((s) => (s.by === own ? { ...s, is: own.signal.aborted ? 'idle' : is } : s));
    };
    // The lowest of its rows holds too many, those above it too few.
    const edge = lowestTop(grid, top);
    const least = leastOf(
      { ns: top.min, n },
      { ns: edge, n: countIn(grid, { ...top, min: edge }) },
      (ns) => countTo(readSelected(scope, reading, { ...top, min: ns }, grid.step, own.signal)),
    );
    least.then(
      (min) => {
        end(min === null ? 'equal' : 'idle');
        if (min !== null && !own.signal.aborted) onFound({ ...top, min });
      },
      (error: unknown) => {
        end(error instanceof Stopped ? 'stopped' : { error });
      },
    );
  };
  return { find, is: state.of === of ? state.is : 'idle' };
}

/** The upper end of the lowest row of `top`. */
const lowestTop = (g: DurationGrid, top: TraceSelected): number =>
  Math.min(top.max, Math.max(2 ** g.low, top.min * 2));
