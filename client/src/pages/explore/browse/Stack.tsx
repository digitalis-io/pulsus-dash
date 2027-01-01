/**
 * The lists of a query page one below the other (SRF-093), each in a section that folds by its arrow as on a board. The arrows
 * go from list to list; `\` folds all of them, or opens them again. Which are folded is kept in this browser.
 */
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import { cx } from '../../../kit/cx';
import { safeStorage } from '../../../theme/theme';
import styles from './frame.module.css';
import { FrameContext, type Frame } from './frameContext';
import { Tip, useTip } from './Tip';
import { SaidContext, toSearch, TraysContext, type TraysControl } from './traysContext';

const KEY = 'pulsus-dash.queryFolds';

const read = (): readonly string[] => {
  try {
    return (safeStorage()?.getItem(KEY) ?? '').split(' ').filter((x) => x !== '');
  } catch {
    return [];
  }
};
const write = (ids: readonly string[]): void => {
  try {
    safeStorage()?.setItem(KEY, ids.join(' '));
  } catch {
    // Storage unavailable: it lives for this page only.
  }
};

/** Which of the lists are folded. */
export function useFolds(all: readonly string[]) {
  const [folded, setFolded] = useState(read);
  return useMemo(() => {
    const set = (to: readonly string[]) => {
      setFolded(to);
      write(to);
    };
    return {
      folded,
      turn: (id: string) => {
        set(folded.includes(id) ? folded.filter((x) => x !== id) : [...folded, id]);
      },
      turnAll: () => {
        set(all.every((id) => folded.includes(id)) ? [] : all);
      },
    };
  }, [folded, all]);
}
export type Folds = ReturnType<typeof useFolds>;

export interface StackHandle {
  /** Goes into the first list that has rows; false when there is none. */
  readonly into: () => boolean;
}

export interface Stacked {
  readonly id: string;
  /** What is chosen in it, in a few words. */
  readonly said: string;
  readonly node: ReactNode;
}

export function Stack({
  ref,
  lists: own,
  also = null,
  folds,
  isSearch,
}: {
  readonly ref?: Ref<StackHandle>;
  /** From top to bottom. */
  readonly lists: readonly Stacked[];
  /** One more below them, for now. */
  readonly also?: Stacked | null;
  readonly folds: Folds;
  /** What is found has to be seen: none is folded then. */
  readonly isSearch: boolean;
}): JSX.Element {
  const lists = useMemo(() => (also === null ? own : [...own, also]), [own, also]);
  const root = useRef<HTMLDivElement>(null);
  const [enters] = useState(() => new Map<string, () => boolean>());
  const ids = lists.map((l) => l.id).join(' ');
  const go = useCallback((id: string): boolean => enters.get(id)?.() === true, [enters]);
  const control = useMemo<TraysControl>(() => {
    const order = ids.split(' ');
    return {
      enter: (id, focus) => {
        enters.set(id, focus);
        return () => {
          if (enters.get(id) === focus) enters.delete(id);
        };
      },
      cross: (from, by) => {
        for (let i = order.indexOf(from) + by; i >= 0 && i < order.length; i += by)
          if (go(order[i] ?? '')) return true;
        return false;
      },
      into: (id) => (id === null ? order.some(go) : go(id)),
      search: (id) => {
        toSearch(root.current, id);
      },
    };
  }, [ids, enters, go]);
  useImperativeHandle(ref, () => ({ into: () => control.into(null) }), [control]);
  const said = useMemo(() => new Map(lists.map((l) => [l.id, l.said])), [lists]);
  const { folded, turn } = folds;
  const frame = useMemo<Frame>(
    () => ({ isFolded: (id) => !isSearch && folded.includes(id), onFold: turn }),
    [isSearch, folded, turn],
  );
  const tip = useTip();
  // What had the focus goes with a section that folds: its arrow takes it.
  const had = useRef<string | null>(null);
  useEffect(() => {
    const id = had.current;
    if (id === null || !folded.includes(id) || document.activeElement !== document.body) return;
    root.current?.querySelector<HTMLElement>(`[data-tray="${id}"] button[aria-expanded]`)?.focus();
  }, [folded]);
  return (
    <FrameContext.Provider value={frame}>
      <TraysContext.Provider value={control}>
        <SaidContext.Provider value={said}>
          <div
            ref={root}
            className={cx(styles['stack'])}
            data-trays=""
            {...tip.on}
            onFocusCapture={(e) => {
              had.current = e.target.closest<HTMLElement>('[data-tray]')?.dataset['tray'] ?? null;
            }}
          >
            {lists.map((l) => (
              <div key={l.id} className={cx(styles['stacked'])} data-of={l.id}>
                {l.node}
              </div>
            ))}
            <Tip tip={tip.tip} />
          </div>
        </SaidContext.Provider>
      </TraysContext.Provider>
    </FrameContext.Provider>
  );
}
