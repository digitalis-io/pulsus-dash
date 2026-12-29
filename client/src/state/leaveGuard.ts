/**
 * The one guard before the page leaves (#60). The router asks only the blocker that was registered last, whether it holds or not, so a dialog with
 * one of its own would hide the page's beneath. Here all give the router the same answer, from everybody who holds: `useBlocker` is used nowhere else.
 *
 * - A holder that **refuses** (a text that shows only once) stops any step, on the same page too, and nobody is asked.
 * - Else each holder **asks** in turn, the last one first, before another page opens. It leaves when all have agreed.
 */
import { useEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from 'react';
import { useBlocker, useLocation, type Blocker, type BlockerFunction } from 'react-router';

export interface LeaveGuardOptions {
  /** True while the page opens another one itself, after a save. */
  readonly allowed?: RefObject<boolean>;
  /** Never agrees; called when somebody tried. */
  readonly refuse?: () => void;
}
export interface LeaveGuard {
  /** Show the question now. */
  readonly asked: boolean;
  readonly leave: () => void;
  readonly stay: () => void;
}
type Blocked = Extract<Blocker, { state: 'blocked' }>;
type Holder = RefObject<LeaveGuardOptions>;

/** Only who holds is in here, in the order they came to. */
const holders = new Set<Holder>();
/** Who still has to agree to the step that waits, and that step. */
let queue: readonly Holder[] = [];
let waiting: Blocked | null = null;
/** Where all agreed to go: the router may ask once more on the way. */
let agreed: string | null = null;

const watchers = new Set<() => void>();
const changed = (): void => {
  for (const w of watchers) w();
};
const subscribe = (w: () => void): (() => void) => {
  watchers.add(w);
  return () => {
    watchers.delete(w);
  };
};
const pathOf = (l: { pathname: string; search: string; hash: string }): string =>
  l.pathname + l.search + l.hash;

const blocks: BlockerFunction = ({ currentLocation, nextLocation }) => {
  if (agreed === pathOf(nextLocation)) return false;
  agreed = null;
  queue = [];
  const held = [...holders].reverse();
  const no = held.find((h) => h.current.refuse !== undefined);
  if (no !== undefined) {
    no.current.refuse?.();
    return true;
  }
  if (currentLocation.pathname === nextLocation.pathname) return false;
  queue = held.filter((h) => h.current.allowed?.current !== true);
  return queue.length > 0;
};

function drop(): void {
  queue = [];
  waiting = null;
  changed();
}

export function useLeaveGuard(on: boolean, options: LeaveGuardOptions = {}): LeaveGuard {
  const holder = useRef(options);
  useEffect(() => {
    holder.current = options;
  });
  useEffect(() => {
    if (!on) return undefined;
    holders.add(holder);
    return () => {
      holders.delete(holder);
    };
  }, [on]);

  // Whichever of them the router asks waits for all.
  const blocker = useBlocker(blocks);
  const mine = useRef<Blocked | null>(null);
  useEffect(() => {
    mine.current = null;
    if (blocker.state !== 'blocked') return;
    if (queue.length === 0) {
      blocker.reset();
      return;
    }
    mine.current = blocker;
    waiting = blocker;
    changed();
  }, [blocker]);
  useEffect(
    () => () => {
      // The router forgets the step with its blocker, and the page stays. A holder that is gone can't be answered for either.
      if (mine.current !== null && waiting === mine.current) drop();
      else if (queue[0] === holder && waiting !== null) {
        waiting.reset();
        drop();
      }
    },
    [],
  );
  const { key } = useLocation();
  useEffect(() => {
    agreed = null;
  }, [key]);

  const asked = useSyncExternalStore(subscribe, () => waiting !== null && queue[0] === holder);
  return useMemo(
    () => ({
      asked,
      leave() {
        const step = waiting;
        if (step === null) return;
        queue = queue.slice(1);
        if (queue.length === 0) {
          waiting = null;
          agreed = pathOf(step.location);
          step.proceed();
        }
        changed();
      },
      stay() {
        waiting?.reset();
        drop();
      },
    }),
    [asked],
  );
}
