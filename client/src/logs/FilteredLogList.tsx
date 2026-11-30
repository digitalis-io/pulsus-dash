/**
 * The filtered log list (#288): the held rows that match the Filter lines text, in page order, as
 * a second list virtualised by `@tanstack/react-virtual` over the matches. It is laid over the
 * unfiltered list, which stays mounted (hidden and inert) so clearing the filter shows the reader's
 * position unchanged. At most `FILTER_ROWS` matches and, with wrap or Prettify JSON, `FILTER_PX`
 * estimated pixels are listed (the list stays within the element height limit, as the slice does);
 * the last row is the footer: the scan, cap and no-match notes and the tail sentinel (Load more
 * lines loads the next page, which is scanned in turn).
 */
import { useVirtualizer, type VirtualItem } from '@tanstack/react-virtual';
import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type Ref,
} from 'react';
import { LOG_LEVELS } from '../data/logFrame';
import { t } from '../i18n/t';
import type { InspectorTarget, Selection } from '../inspector/types';
import { cx } from '../kit/cx';
import { size } from '../styles/tokens';
import { expandOf } from './expand';
import type { LogRow } from './logBuffer';
import { logRowMatch, logTarget, prettyAttr, selectingIn, tailSentinel } from './logRow';
import type { LogPager, LogPagerState } from './logPager';
import { RowBody, rowArrowKey, treeExtraPx } from './LogTree';
import type { LineFilterView } from './useLineFilter';
import styles from './LogStream.module.css';

/** Matches listed at most. */
export const FILTER_ROWS = 100_000;
/** Estimated pixels listed at most with wrap or Prettify JSON (the slice's `maxPx`). */
export const FILTER_PX = 8_000_000;

const ROW_PX = size['log-row'];
const SENTINEL_PX = size['log-sentinel'];
const OVERSCAN = 10;

const COUNT = new Intl.NumberFormat('en-GB');
const NO_ORDS: readonly number[] = [];

export interface FilteredLogListHandle {
  /** Aligns match `i` (clamped to the listed matches) to the top (T26-003). */
  scrollToIndex(i: number): void;
}

/** The index of `ord` among the first `n` of the ascending `ords`, else null. */
function indexOfOrd(ords: readonly number[], n: number, ord: number): number | null {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((ords[mid] ?? 0) < ord) lo = mid + 1;
    else hi = mid;
  }
  return lo < n && ords[lo] === ord ? lo : null;
}

export interface FilteredLogListProps {
  readonly pager: LogPager;
  readonly state: LogPagerState;
  /** Null until the first slice of the scan is published. */
  readonly view: LineFilterView | null;
  readonly text: string;
  readonly label: string;
  readonly wrap: boolean;
  /** Prettify JSON (T26-009): JSON rows show their printed text and are measured. */
  readonly prettify: boolean;
  /** The unfiltered list's columns per line (its wrap estimate). */
  readonly perLine: number;
  readonly tz: string;
  readonly selection: Selection | null;
  readonly onRerun: () => void;
  /** As the unfiltered list's (#298). */
  readonly level: 'tag' | 'none';
  readonly rowLabels: readonly string[];
  readonly onInspect?: (
    t: InspectorTarget,
    source: 'pointer' | 'keyboard',
    returnFocus: HTMLElement | null,
  ) => void;
  /** After each commit: the first visible match and the matches visible (the minimap's box). */
  readonly onView?: (top: number, visible: number) => void;
  /** The matches listed (`FILTER_ROWS` and `FILTER_PX` applied), when it changes. */
  readonly onShown?: (n: number) => void;
  readonly ref?: Ref<FilteredLogListHandle>;
}

interface Cap {
  readonly ords: readonly number[];
  /** The estimate rule counted under: `wrap|prettify`. */
  readonly rule: string;
  readonly perLine: number;
  readonly count: number;
  readonly px: number;
  /** The cap stopped the count (a later append changes nothing). */
  readonly full: boolean;
}

/** The matches listed: at most FILTER_ROWS, and with wrap or Prettify JSON at most FILTER_PX of
 *  estimates. Appends continue the previous count (`ords` is the same array). */
function capOf(
  ords: readonly number[],
  wrap: boolean,
  prettify: boolean,
  perLine: number,
  pager: LogPager,
  prev: Cap | null,
): Cap {
  const rule = `${String(wrap)}|${String(prettify)}`;
  if (!wrap && !prettify) {
    const count = Math.min(ords.length, FILTER_ROWS);
    return { ords, rule, perLine, count, px: count * ROW_PX, full: count < ords.length };
  }
  let count = 0;
  let px = 0;
  if (
    prev !== null &&
    prev.ords === ords &&
    prev.rule === rule &&
    prev.perLine === perLine &&
    prev.px > 0
  ) {
    if (prev.full) return prev;
    count = prev.count;
    px = prev.px;
  }
  const buffer = pager.buffer;
  while (count < ords.length && count < FILTER_ROWS) {
    const next = px + ROW_PX * buffer.lineRowsAt(ords[count] ?? 0, wrap, prettify, perLine);
    if (next > FILTER_PX) break;
    px = next;
    count += 1;
  }
  return { ords, rule, perLine, count, px, full: count < ords.length };
}

export function FilteredLogList(props: FilteredLogListProps): JSX.Element {
  const {
    pager,
    state,
    view,
    text,
    label,
    wrap,
    prettify,
    perLine,
    tz,
    selection,
    onRerun,
    onInspect,
    level: levelDisplay,
    rowLabels,
    onView,
    onShown,
    ref,
  } = props;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const focusedIndex = useRef<number | null>(null);
  const capRef = useRef<Cap | null>(null);
  const buffer = pager.buffer;
  const ords = view?.index.ords ?? NO_ORDS;
  const complete = view?.index.complete ?? false;
  // `view.version` changes with every published step: the cap follows the appended matches.
  const cap = capOf(ords, wrap, prettify, perLine, pager, capRef.current);
  capRef.current = cap;
  const shown = cap.count;
  /** The footer is the row after the last match. */
  const count = shown + 1;

  /** The pager's open rows (T26-007), shared with the unfiltered list. */
  const expand = expandOf(pager);
  useSyncExternalStore(expand.subscribe, expand.getVersion);
  const estimateSize = useCallback(
    (i: number): number => {
      if (i >= shown) return SENTINEL_PX;
      const o = ords[i] ?? 0;
      // An open unwrapped row is exactly its tree's height, never measured (T26-007); a
      // prettified row is estimated from its printed lines (T26-009) and measured.
      const tree = expand.isOpen(o) ? treeExtraPx(expand, pager, buffer.rowAt(o)) : 0;
      return ROW_PX * buffer.lineRowsAt(o, wrap, prettify, perLine) + tree;
    },
    [shown, wrap, prettify, buffer, ords, perLine, expand, pager],
  );
  const getItemKey = useCallback(
    (i: number): number | string => (i >= shown ? 'footer' : (ords[i] ?? i)),
    [shown, ords],
  );

  // eslint-disable-next-line react-hooks/incompatible-library -- the build has no React Compiler; nothing memoises the virtualiser's functions
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollerRef.current,
    estimateSize,
    getItemKey,
    overscan: OVERSCAN,
    measureElement: (el) => Math.max(ROW_PX, Math.round(el.getBoundingClientRect().height)),
  });
  const items: VirtualItem[] = virtualizer.getVirtualItems();
  const totalPx = virtualizer.getTotalSize();
  const range = virtualizer.range;

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex(i: number) {
        const scroller = scrollerRef.current;
        if (scroller === null || shown <= 0) return;
        const at = Math.min(Math.max(Math.round(i), 0), shown - 1);
        // The match's start as laid out (estimated until measured with wrap); the browser clamps
        // the write to the scroll range.
        const offset = virtualizer.measurementsCache[at]?.start;
        if (offset !== undefined) scroller.scrollTop = offset;
      },
    }),
    [virtualizer, shown],
  );

  // The visible matches, for the minimap's box (the footer is not a match).
  useLayoutEffect(() => {
    if (onView === undefined) return;
    if (range === null || shown <= 0) {
      onView(0, 0);
      return;
    }
    const top = Math.min(range.startIndex, shown - 1);
    onView(top, Math.min(range.endIndex, shown - 1) - top + 1);
  });

  useLayoutEffect(() => {
    onShown?.(shown);
  }, [shown, onShown]);

  // A row opened or closed: its new height, set without wrap, measured with wrap when mounted.
  const onTreeChange = useRef<(changed: readonly number[]) => void>(() => undefined);
  useLayoutEffect(() => {
    onTreeChange.current = (changed) => {
      for (const ord of changed) {
        const i = indexOfOrd(ords, shown, ord);
        if (i === null) continue;
        const mounted = listRef.current?.querySelector(`[data-log-row][data-ord="${String(ord)}"]`);
        if (mounted != null && (wrap || mounted.hasAttribute('data-pretty'))) continue;
        virtualizer.resizeItem(i, estimateSize(i));
      }
    };
  });
  useLayoutEffect(
    () =>
      expand.subscribe((changed) => {
        onTreeChange.current(changed);
      }),
    [expand],
  );

  // A wrap or prettify change drops every measurement: the rows measure again as they mount.
  const ruleSeen = useRef(cap.rule);
  useLayoutEffect(() => {
    if (ruleSeen.current === cap.rule) return;
    ruleSeen.current = cap.rule;
    virtualizer.measure();
  });

  // A new text starts at the top.
  const textSeen = useRef(text);
  useLayoutEffect(() => {
    if (textSeen.current === text) return;
    textSeen.current = text;
    if (scrollerRef.current !== null) scrollerRef.current.scrollTop = 0;
  }, [text]);

  // Rows and the list's height through CSSOM (T08-023).
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    list.style.height = `${String(totalPx)}px`;
    const byIndex = new Map(items.map((it) => [it.index, it]));
    for (const el of list.children) {
      if (!(el instanceof HTMLElement)) continue;
      const it = byIndex.get(Number(el.dataset['index']));
      if (it === undefined) continue;
      el.style.transform = `translateY(${String(it.start)}px)`;
      // An open unwrapped row's exact height (T26-007); a prettified row is measured.
      if (el.dataset['logRow'] !== undefined) {
        const exact =
          !wrap && el.dataset['open'] !== undefined && el.dataset['pretty'] === undefined;
        const h = exact ? `${String(it.size)}px` : '';
        if (el.style.height !== h) el.style.height = h;
      }
    }
  });

  // The focused row unmounted (scrolled out, filtered out): focus goes to the scroller.
  useLayoutEffect(() => {
    const i = focusedIndex.current;
    if (i === null) return;
    if (listRef.current?.querySelector(`[data-index="${String(i)}"][data-log-row]`) != null) {
      return;
    }
    focusedIndex.current = null;
    const a = document.activeElement;
    if (a === null || a === document.body) scrollerRef.current?.focus();
  });

  const rowRef = useCallback(
    (el: HTMLDivElement | null) => {
      // With wrap every row is measured; with Prettify JSON only the JSON candidates (T26-009).
      if (wrap || (prettify && (el === null || el.dataset['pretty'] !== undefined))) {
        virtualizer.measureElement(el);
      }
    },
    // perLine: a new ref re-measures every mounted row after the estimate changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [virtualizer, wrap, prettify, perLine],
  );

  /** ↑/↓ by one mounted match; → and ← open and close a structured row (T26-008); Enter or Space
   *  inspects, with an Inspector host (T25 §4.2). */
  const onRowKey = (e: ReactKeyboardEvent<HTMLDivElement>, index: number, row: LogRow): void => {
    if (e.target !== e.currentTarget) return;
    if (rowArrowKey(e, expand, pager, row)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const step = e.key === 'ArrowDown' ? 1 : -1;
      e.preventDefault();
      listRef.current
        ?.querySelector<HTMLElement>(`[data-index="${String(index + step)}"][data-log-row]`)
        ?.focus();
      return;
    }
    if (onInspect !== undefined && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      e.stopPropagation();
      onInspect(logTarget(row), 'keyboard', e.currentTarget);
    }
  };

  /** Enter on the scroller focuses the first visible match. */
  const onScrollerKey = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'Enter' || e.target !== e.currentTarget) return;
    const top = e.currentTarget.getBoundingClientRect().top;
    const rowsNow = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-log-row]') ?? [])];
    const first = rowsNow.find((r) => r.getBoundingClientRect().bottom > top) ?? rowsNow[0];
    if (first === undefined) return;
    e.preventDefault();
    first.focus();
  };

  const loaded = (key: string): boolean => buffer.hasStream(key);
  const rows = items.map((it) => {
    if (it.index >= shown) {
      return (
        <div
          key="footer"
          data-index={it.index}
          className={cx(styles['sentinel'])}
          role="listitem"
          data-log-filter-footer=""
        >
          {footer(pager, state, view, text, cap, complete, onRerun)}
        </div>
      );
    }
    const o = ords[it.index] ?? -1;
    const row = buffer.rowAt(o);
    if (row === null) {
      return (
        <div
          key={o}
          data-index={it.index}
          data-placeholder=""
          className={cx(styles['row'])}
          aria-hidden="true"
        />
      );
    }
    const level = LOG_LEVELS[row.level] ?? 'unknown';
    const { match, mute } = logRowMatch(row, selection, loaded);
    const open = treeExtraPx(expand, pager, row) > 0;
    const pretty = prettify ? buffer.prettyLinesAt(o) : 0;
    return (
      <div
        key={o}
        ref={rowRef}
        data-index={it.index}
        data-ord={o}
        data-log-row=""
        data-zoom-origin=""
        data-level={level}
        data-selected={match ? '' : undefined}
        data-muted={mute ? '' : undefined}
        data-open={open ? '' : undefined}
        data-pretty={prettyAttr(pretty)}
        className={cx(
          styles['row'],
          open && styles['rowOpen'],
          onInspect !== undefined && styles['inspectable'],
        )}
        role="listitem"
        aria-posinset={it.index + 1}
        aria-setsize={complete && !cap.full ? shown : -1}
        {...{
          // Rows are focusable whether or not an Inspector host is present (T26-008).
          tabIndex: -1,
          onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => {
            onRowKey(e, it.index, row);
          },
          onFocus: () => {
            focusedIndex.current = it.index;
          },
        }}
        {...(onInspect === undefined
          ? {}
          : {
              onClick: (e: ReactMouseEvent<HTMLDivElement>) => {
                if (selectingIn(e.currentTarget)) return;
                onInspect(logTarget(row), 'pointer', e.currentTarget);
              },
            })}
      >
        <RowBody
          x={expand}
          pager={pager}
          row={row}
          tz={tz}
          match={match}
          mute={mute}
          level={levelDisplay}
          rowLabels={rowLabels}
          prettify={prettify}
        />
      </div>
    );
  });

  const listLabel = t('logs.filter.listLabel', { label, q: text });
  return (
    // Enter on the region focuses its first visible match (T25 §4.2).
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={scrollerRef}
      className={cx(styles['scroller'], styles['filtered'])}
      data-log-scroller="filtered"
      data-log-filtered=""
      role="region"
      aria-label={listLabel}
      // A scrollable region is a tab stop (as the unfiltered list).
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      onKeyDown={onScrollerKey}
    >
      <div ref={listRef} className={cx(styles['list'])} role="list" aria-label={listLabel}>
        {rows}
      </div>
    </div>
  );
}

function footer(
  pager: LogPager,
  state: LogPagerState,
  view: LineFilterView | null,
  text: string,
  cap: Cap,
  complete: boolean,
  onRerun: () => void,
): JSX.Element {
  let note: string | null = null;
  if (!complete) note = t('logs.filter.scanning');
  else if (cap.full) note = t('logs.filter.capped', { n: COUNT.format(cap.count) });
  else if ((view?.index.ords.length ?? 0) === 0) note = t('logs.filter.none', { q: text });
  return (
    <>
      {note !== null && <span className={cx(styles['filterNote'])}>{note}</span>}
      {tailSentinel(pager, state, onRerun)}
    </>
  );
}
