/**
 * The derived log list (#288; T26-020, #372): the shown list when a stage is active — Filter
 * lines' matches, dedupe's groups, or both in that order — as a second list virtualised by
 * `@tanstack/react-virtual` over a `ShownSequence`. It is laid over the unfiltered list, which stays
 * mounted (hidden and inert) so clearing every stage shows the reader's position unchanged. At most
 * `DERIVED_ROWS` rows and, with wrap or Prettify JSON, `DERIVED_PX` estimated pixels are listed (the
 * list stays within the element height limit, as the slice does); the last row is the footer: the
 * notes of `derivedNotes` and the tail sentinel (Load more lines loads the next page, which every
 * stage scans in turn). A row standing for a group of two or more shows the `×n` badge (T26-024).
 * With Context lines (T26-023, T26-024; #373) a hit has the accent bar and the hidden word "match",
 * a context row shows its line muted, and the first row of a run after skipped rows carries the
 * gap: a hairline rule above it with 4 px space (24 + 1 + 4 = 29 px) and the hidden "6 lines
 * skipped".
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
import type { InspectorTarget, Selection } from '../inspector/types';
import { cx } from '../kit/cx';
import { t } from '../i18n/t';
import { border, size, space } from '../styles/tokens';
import type { DedupeMode, ShownSequence } from './dedupe';
import { DERIVED_ROWS, derivedNotes, type DerivedState } from './derived';
import { expandOf } from './expand';
import type { LogRow } from './logBuffer';
import { logRowMatch, logTarget, prettyAttr, selectingIn, tailSentinel } from './logRow';
import type { LogPager, LogPagerState } from './logPager';
import { RowBody, rowArrowKey, treeExtraPx } from './LogTree';
import styles from './LogStream.module.css';

export { DERIVED_ROWS } from './derived';
/** Estimated pixels listed at most with wrap or Prettify JSON (the slice's `maxPx`). */
export const DERIVED_PX = 8_000_000;

const ROW_PX = size['log-row'];
/** A gap row's rule and the space under it (T26-023): 1 + 4 px over the row. */
export const GAP_PX = border.hairline + space['1'];
const COUNT = new Intl.NumberFormat('en-GB');
const SENTINEL_PX = size['log-sentinel'];
const OVERSCAN = 10;

const EMPTY: ShownSequence = {
  length: 0,
  ordAt: () => -1,
  hitAt: () => true,
  gapBefore: () => 0,
  countAt: () => 1,
  source: [],
};

export interface DerivedLogListHandle {
  /** Aligns row `i` (clamped to the listed rows) to the top (T26-003). */
  scrollToIndex(i: number): void;
}

/** The last row among the first `n` of `s` whose ordinal is at most `ord`, else −1. */
function rowAtOrBefore(s: ShownSequence, n: number, ord: number): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (s.ordAt(mid) <= ord) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** The row among the first `n` of `s` whose ordinal is `ord`, else null. */
function indexOfOrd(s: ShownSequence, n: number, ord: number): number | null {
  const i = rowAtOrBefore(s, n, ord);
  return i >= 0 && s.ordAt(i) === ord ? i : null;
}

export interface DerivedLogListProps {
  readonly pager: LogPager;
  readonly state: LogPagerState;
  /** The shown rows; null until the first slice of every active stage is published. */
  readonly seq: ShownSequence | null;
  /** Changes whenever the rows change (the stages' published versions): a new render. */
  readonly version: string;
  /** The stages and their scan, for the footer's notes (`capped` is the list's own). */
  readonly stages: Omit<DerivedState, 'capped'>;
  /** The dedupe mode: a group's hidden text says "identical" (Exact) or "similar". */
  readonly dedupe: DedupeMode;
  /** A new key (a filter text or a stage change) shows `anchorOrd`'s row when it is still shown,
   *  else the top (T26-020). */
  readonly resetKey: string;
  /** The held ordinal at the top of the list shown before. */
  readonly anchorOrd: number | null;
  /** The list's accessible name. */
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
  /** After each commit: the first visible row, the rows visible (the minimap's box) and the top
   *  row's ordinal. */
  readonly onView?: (top: number, visible: number, topOrd: number | null) => void;
  /** The rows listed (`DERIVED_ROWS` and `DERIVED_PX` applied), when it changes. */
  readonly onShown?: (n: number) => void;
  readonly ref?: Ref<DerivedLogListHandle>;
}

interface Cap {
  readonly source: object;
  /** The estimate rule counted under: `wrap|prettify`. */
  readonly rule: string;
  readonly perLine: number;
  readonly count: number;
  readonly px: number;
  /** The cap stopped the count (a later append changes nothing). */
  readonly full: boolean;
}

/** The rows listed: at most DERIVED_ROWS, and with wrap or Prettify JSON at most DERIVED_PX of
 *  estimates. Appends continue the previous count (the same source). */
function capOf(
  seq: ShownSequence,
  wrap: boolean,
  prettify: boolean,
  perLine: number,
  pager: LogPager,
  prev: Cap | null,
): Cap {
  const rule = `${String(wrap)}|${String(prettify)}`;
  const source = seq.source;
  const n = seq.length;
  if (!wrap && !prettify) {
    const count = Math.min(n, DERIVED_ROWS);
    return { source, rule, perLine, count, px: count * ROW_PX, full: count < n };
  }
  let count = 0;
  let px = 0;
  if (
    prev !== null &&
    prev.source === source &&
    prev.count <= n &&
    prev.rule === rule &&
    prev.perLine === perLine &&
    prev.px > 0
  ) {
    if (prev.full) return prev;
    count = prev.count;
    px = prev.px;
  }
  const buffer = pager.buffer;
  while (count < n && count < DERIVED_ROWS) {
    const next = px + ROW_PX * buffer.lineRowsAt(seq.ordAt(count), wrap, prettify, perLine);
    if (next > DERIVED_PX) break;
    px = next;
    count += 1;
  }
  return { source, rule, perLine, count, px, full: count < n };
}

export function DerivedLogList(props: DerivedLogListProps): JSX.Element {
  const {
    pager,
    state,
    seq: seqOrNull,
    stages,
    dedupe,
    resetKey,
    anchorOrd,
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
  const seq = seqOrNull ?? EMPTY;
  const complete = seqOrNull !== null && stages.complete;
  // `version` changes with every published step: the cap follows the appended rows.
  const cap = capOf(seq, wrap, prettify, perLine, pager, capRef.current);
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
      const o = seq.ordAt(i);
      // An open unwrapped row is exactly its tree's height, never measured (T26-007); a
      // prettified row is estimated from its printed lines (T26-009) and measured.
      const tree = expand.isOpen(o) ? treeExtraPx(expand, pager, buffer.rowAt(o)) : 0;
      const gap = seq.gapBefore(i) > 0 ? GAP_PX : 0;
      return ROW_PX * buffer.lineRowsAt(o, wrap, prettify, perLine) + tree + gap;
    },
    // `seq` keeps its identity while rows are only appended (`DedupeIndex.view`): the rows laid
    // out stay, and only the added ones are measured.
    [shown, wrap, prettify, buffer, seq, perLine, expand, pager],
  );
  const getItemKey = useCallback(
    (i: number): number | string => (i >= shown ? 'footer' : seq.ordAt(i)),
    [shown, seq],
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

  // The visible rows, for the minimap's box (the footer is not a row).
  useLayoutEffect(() => {
    if (onView === undefined) return;
    if (range === null || shown <= 0) {
      onView(0, 0, null);
      return;
    }
    const top = Math.min(range.startIndex, shown - 1);
    onView(top, Math.min(range.endIndex, shown - 1) - top + 1, seq.ordAt(top));
  });

  useLayoutEffect(() => {
    onShown?.(shown);
  }, [shown, onShown]);

  // A row opened or closed: its new height, set without wrap, measured with wrap when mounted.
  const onTreeChange = useRef<(changed: readonly number[]) => void>(() => undefined);
  useLayoutEffect(() => {
    onTreeChange.current = (changed) => {
      for (const ord of changed) {
        const i = indexOfOrd(seq, shown, ord);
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

  // A new key shows the anchor's row while it is still shown, else the top (T26-020): the anchor
  // waits for the scan to reach it, and a reader's own scroll ends the wait.
  const anchor = useRef<{ key: string; ord: number | null } | null>(null);
  if (anchor.current === null || anchor.current.key !== resetKey) {
    anchor.current = { key: resetKey, ord: anchorOrd };
  }
  const placed = useRef<string | null>(null);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const a = anchor.current;
    if (scroller === null || a === null || placed.current === a.key) return;
    const toTop = (): void => {
      placed.current = a.key;
      scroller.scrollTop = 0;
    };
    if (a.ord === null) {
      toTop();
      return;
    }
    const i = rowAtOrBefore(seq, shown, a.ord);
    const o = i >= 0 ? seq.ordAt(i) : -1;
    // The row shown at `o`, or the dedupe group there that folds the anchor (T26-020): over the
    // held rows a run of ordinals, over a filtered or context sequence its input rows' ordinals.
    const covers = o === a.ord || (i >= 0 && (seq.holds?.(i, a.ord) ?? false));
    if (covers) {
      placed.current = a.key;
      const offset = virtualizer.measurementsCache[i]?.start;
      scroller.scrollTop = offset ?? 0;
      return;
    }
    if (complete || (shown > 0 && seq.ordAt(shown - 1) > a.ord) || cap.full) toTop();
  });
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return undefined;
    const stop = (): void => {
      placed.current = anchor.current?.key ?? null;
    };
    for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) {
      scroller.addEventListener(type, stop, { passive: true });
    }
    return () => {
      for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) {
        scroller.removeEventListener(type, stop);
      }
    };
  }, []);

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
          data-log-derived-footer=""
        >
          {derivedNotes({ ...stages, complete, capped: cap.full }).map((note) => (
            <span key={note} className={cx(styles['filterNote'])} data-log-derived-note="">
              {note}
            </span>
          ))}
          {tailSentinel(pager, state, onRerun)}
        </div>
      );
    }
    const o = seq.ordAt(it.index);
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
    // Context lines (T26-023, T26-024): hits and context rows, and the gap before a run.
    const hit = stages.context && seq.hitAt(it.index);
    const around = stages.context && !hit;
    const gap = seq.gapBefore(it.index);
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
        data-log-hit={hit ? '' : undefined}
        data-log-context={around ? '' : undefined}
        data-log-gap={gap > 0 ? gap : undefined}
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
        {gap > 0 && (
          <span className={cx(styles['srOnly'])}>
            {gap === 1
              ? t('logs.context.skipped.one')
              : t('logs.context.skipped', { n: COUNT.format(gap) })}
          </span>
        )}
        {hit && <span className={cx(styles['srOnly'])}>{t('logs.context.match')}</span>}
        <RowBody
          x={expand}
          pager={pager}
          row={row}
          tz={tz}
          match={match}
          mute={mute || around}
          level={levelDisplay}
          rowLabels={rowLabels}
          prettify={prettify}
          dupes={seq.countAt(it.index)}
          dupesSimilar={dedupe !== 'exact'}
        />
      </div>
    );
  });

  return (
    // Enter on the region focuses its first visible match (T25 §4.2).
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={scrollerRef}
      className={cx(styles['scroller'], styles['filtered'])}
      data-log-scroller="derived"
      data-log-derived=""
      data-log-filtered={stages.filter ? '' : undefined}
      role="region"
      aria-label={label}
      // A scrollable region is a tab stop (as the unfiltered list).
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      onKeyDown={onScrollerKey}
    >
      <div
        ref={listRef}
        className={cx(styles['list'])}
        role="list"
        aria-label={label}
        // A stage still scanning: the rows are not final yet (the footer says so).
        aria-busy={!complete}
      >
        {rows}
      </div>
    </div>
  );
}
