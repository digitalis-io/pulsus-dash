/**
 * The list of one card (T09 §4.9): the chosen things on top, the others below them, of which only those in sight are drawn.
 * It is a grid with one Tab stop: the arrows go through the rows and on to the next card, and Tab to the buttons of the row
 * it is at. The focus stays with a thing that moves to the top.
 */
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { cssVar } from '../../../explore/query/cssVar';
import { cx } from '../../../kit/cx';
import { size } from '../../../styles/tokens';
import styles from './browse.module.css';
import { TraysContext } from './traysContext';
import { inSight, offsetsOf, scrollFor, sliceOf } from './trayView';

export interface TrayItem {
  /** Of the thing, wherever it stands. */
  readonly key: string;
  readonly height: number;
  /** A heading or a note: the arrows pass over it. */
  readonly still?: boolean;
  /** Of one on top: as high as it is, whatever `height` says. */
  readonly isLoose?: boolean;
}

/** Whether a row is where Tab gets to. */
export type Tab = 0 | -1;

export interface TrayListProps<T extends TrayItem> {
  readonly id: string;
  readonly label: string;
  readonly pinned: readonly T[];
  readonly items: readonly T[];
  /** Held below them, always in sight. */
  readonly foot?: readonly T[];
  readonly row: (item: T, tab: Tab) => ReactNode;
  /** A key on a row that isn't the list's own; false when it isn't the row's either. */
  readonly onKey: (item: T, key: string) => boolean;
  /** The items in sight, whenever that changes. */
  readonly onSight?: (items: readonly T[]) => void;
  /** The end is near: there may be further items. */
  readonly onMore?: (() => void) | undefined;
  /** Rows that aren't listed yet; null: nobody knows how many. */
  readonly nMore?: number | null;
  /** What the list is about: another begins at the top. */
  readonly about: string;
  /** Instead of the items when there are none. */
  readonly empty?: ReactNode;
}

/** Before a list has been laid out. */
const FIRST_HEIGHT = 480;
/** A page of rows. */
const PAGE = 10;
/** So many rows before its end a list asks for more. */
const NEAR = 20;
const NO_ITEMS: readonly never[] = [];

export function TrayList<T extends TrayItem>(p: TrayListProps<T>): JSX.Element {
  const { id, pinned, items, foot = NO_ITEMS, onSight, onMore, about } = p;
  const trays = useContext(TraysContext);
  const grid = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: FIRST_HEIGHT });
  const [active, setActive] = useState<string | null>(null);
  /** The focus is in the list, also while its row is drawn elsewhere. */
  const held = useRef(false);
  /** A row that gets the focus as soon as it is drawn. */
  const wants = useRef<string | null>(null);

  const offsets = useMemo(() => offsetsOf(items), [items]);
  const slice = useMemo(() => sliceOf(offsets, view.top, view.height), [offsets, view]);
  const seen = useMemo(() => inSight(offsets, view.top, view.height), [offsets, view]);
  const rows = useMemo(
    () => [...pinned, ...items, ...foot].filter((x) => x.still !== true),
    [pinned, items, foot],
  );
  const stop = rows.some((x) => x.key === active) ? active : (rows[0]?.key ?? null);

  useEffect(() => {
    onSight?.(items.slice(seen.from, seen.to));
  }, [onSight, items, seen.from, seen.to]);
  useEffect(() => {
    if (seen.to >= items.length - NEAR) onMore?.();
  }, [onMore, items.length, seen.to]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el === null) return undefined;
    const measure = () => {
      const height = el.clientHeight || FIRST_HEIGHT;
      setView((v) => (v.height === height ? v : { ...v, height }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, []);
  const [shown, setShown] = useState(about);
  if (shown !== about) {
    setShown(about);
    setView((v) => ({ ...v, top: 0 }));
  }
  const begun = useRef(about);
  useLayoutEffect(() => {
    // It runs again when the cards are unfolded, too: then the list stays where it was.
    if (begun.current === about) return;
    begun.current = about;
    if (scroller.current !== null) scroller.current.scrollTop = 0;
  }, [about]);

  // A press puts a row on top, or takes one away: the list scrolls by as much, so what is under the pointer stays there and
  // a second press takes the same thing out. A short list gets the room for that.
  const top = useRef<HTMLDivElement>(null);
  const isPressed = useRef(false);
  const was = useRef({ about, height: 0 });
  const goal = useRef<number | null>(null);
  const [room, setRoom] = useState(0);
  const inAll = offsets[items.length] ?? 0;
  useLayoutEffect(() => {
    const el = scroller.current;
    const height = top.current?.offsetHeight ?? 0;
    const by = height - was.current.height;
    const isSame = was.current.about === about;
    was.current = { about, height };
    if (el === null) return;
    if (!isSame) {
      goal.current = null;
      setRoom(0);
    } else if (by !== 0 && isPressed.current) {
      const to = Math.max(0, el.scrollTop + by);
      goal.current = to;
      setRoom(to === 0 ? 0 : Math.max(0, to + el.clientHeight - inAll));
    }
    if (goal.current === null) return;
    // Again once the room is there.
    el.scrollTop = goal.current;
    if (Math.abs(el.scrollTop - goal.current) < 1) goal.current = null;
  }, [pinned, about, room, inAll]);

  const find = useCallback((key: string): HTMLElement | null => {
    for (const el of grid.current?.querySelectorAll<HTMLElement>('[data-key]') ?? [])
      if (el.dataset['key'] === key) return el.querySelector<HTMLElement>('[data-main]');
    return null;
  }, []);
  /** Goes to a row, which may not be drawn yet. */
  const goTo = useCallback(
    (key: string) => {
      const i = items.findIndex((x) => x.key === key);
      const el = scroller.current;
      if (i >= 0 && el !== null) {
        const height = el.clientHeight || FIRST_HEIGHT;
        const top = scrollFor(offsets, i, el.scrollTop, height, size['scroll-fade']);
        if (top !== el.scrollTop) el.scrollTop = top;
        setView((v) => (v.top === top ? v : { ...v, top }));
      }
      wants.current = key;
      held.current = true;
      setActive(key);
      // It may be the row that the list was left at: then nothing is drawn anew.
      const row = find(key);
      if (row !== null) {
        wants.current = null;
        row.focus({ preventScroll: true });
      }
    },
    [items, offsets, find],
  );
  useLayoutEffect(() => {
    const now = document.activeElement;
    const lost = held.current && (now === null || now === document.body);
    const key = wants.current ?? (lost ? active : null);
    if (key === null) return;
    const el = find(key);
    if (el === null) {
      // Scrolled out of what is drawn: the keys still work.
      if (lost) grid.current?.focus({ preventScroll: true });
      return;
    }
    wants.current = null;
    if (el !== now) el.focus({ preventScroll: true });
    if (pinned.some((x) => x.key === key)) el.scrollIntoView({ block: 'nearest' });
  });
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || grid.current?.contains(e.target) !== true)
        held.current = false;
      isPressed.current = e.target instanceof Node && grid.current?.contains(e.target) === true;
    };
    document.addEventListener('pointerdown', away, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
    };
  }, []);

  const { enter } = trays;
  useEffect(
    () =>
      enter(id, () => {
        if (stop === null) return false;
        goTo(stop);
        return true;
      }),
    [enter, id, stop, goTo],
  );

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
    const i = rows.findIndex((x) => x.key === stop);
    const to = {
      ArrowDown: i + 1,
      ArrowUp: i - 1,
      Home: 0,
      End: rows.length - 1,
      PageDown: Math.min(rows.length - 1, i + PAGE),
      PageUp: Math.max(0, i - PAGE),
    }[e.key];
    const onMain = e.target instanceof HTMLElement && 'main' in e.target.dataset;
    if (to !== undefined) {
      if (to < 0) trays.search(id);
      else {
        const x = rows[to];
        if (x !== undefined) goTo(x.key);
      }
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (!trays.cross(id, e.key === 'ArrowRight' ? 1 : -1)) return;
      held.current = false;
    } else {
      const x = rows[i];
      if (x === undefined || (!onMain && e.key !== 'Delete')) return;
      if (!p.onKey(x, e.key)) {
        // Any other row does with Space what it does with Enter.
        if (e.key !== ' ' || !(e.target instanceof HTMLElement)) return;
        e.target.click();
      }
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const count = pinned.length + items.length + foot.length;
  const draw = (list: readonly T[], from: number) =>
    list.map((x, i) => (
      <div
        key={x.key}
        role="row"
        aria-rowindex={from + i + 1}
        data-key={x.key}
        className={cx(styles[x.isLoose === true ? 'loose' : 'item'])}
        ref={cssVar('--item', String(x.height))}
      >
        {p.row(x, x.key === stop ? 0 : -1)}
      </div>
    ));

  return (
    // Its keys are those of a grid, which it is as soon as it has rows.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      ref={grid}
      // Without rows it is no grid: what is there instead is read as text.
      role={count === 0 ? 'group' : 'grid'}
      aria-label={p.label}
      aria-rowcount={count === 0 ? undefined : p.nMore === null ? -1 : count + (p.nMore ?? 0)}
      tabIndex={-1}
      className={cx(styles['grid'])}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => {
        // Space has done its part when it went down; a button would be clicked now.
        if (e.key === ' ' && e.target instanceof HTMLElement && 'main' in e.target.dataset)
          e.preventDefault();
      }}
      onFocus={(e) => {
        const key = e.target.closest<HTMLElement>('[data-key]')?.dataset['key'];
        held.current = true;
        if (key !== undefined && key !== active) setActive(key);
      }}
      onBlur={(e) => {
        const to = e.relatedTarget;
        if (to !== null && !e.currentTarget.contains(to)) held.current = false;
      }}
    >
      {pinned.length > 0 && (
        <div ref={top} className={cx(styles['pinned'])} role="rowgroup" data-pinned="">
          {draw(pinned, 0)}
        </div>
      )}
      {/* Its rows can be reached by the keys, so it needs no stop of its own. */}
      <div
        ref={scroller}
        className={cx(styles['list'])}
        role={items.length === 0 ? undefined : 'rowgroup'}
        data-scroll-fade=""
        onScroll={(e) => {
          // In steps of a row or so: more needn't be drawn anew.
          const top = Math.floor(e.currentTarget.scrollTop / 28) * 28;
          setView((v) => (v.top === top ? v : { ...v, top }));
        }}
      >
        <div
          role="presentation"
          ref={cssVar('--item', String(slice.before))}
          className={cx(styles['item'])}
        />
        {draw(items.slice(slice.from, slice.to), pinned.length + slice.from)}
        <div
          role="presentation"
          ref={cssVar('--item', String(slice.after + room))}
          className={cx(styles['item'])}
        />
        {items.length === 0 && p.empty}
      </div>
      {foot.length > 0 && (
        <div className={cx(styles['foot'])} role="rowgroup">
          {draw(foot, pinned.length + items.length)}
        </div>
      )}
    </div>
  );
}
