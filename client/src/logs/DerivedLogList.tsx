/**
 * The derived log list (#288; T26-020, #372; from #379 T26 L4): the shown list when a stage is
 * active — Filter lines' matches, dedupe's groups, or both in that order — as a second list with
 * its own position (`useLogWindow`) over a `ShownSequence`. It is laid over the unfiltered list,
 * which stays mounted (hidden and inert) so clearing every stage shows the reader's position
 * unchanged. At most `DERIVED_ROWS` (10⁶) rows are listed; the last row is the footer: the notes of
 * `derivedNotes` and the tail sentinel (Load more lines loads the next page, which every stage
 * scans in turn). A row standing for a group of two or more shows the `×n` badge (T26-024). With
 * Context lines (T26-023, T26-024; #373) a hit has the accent bar and the hidden word "match", a
 * context row shows its line muted, and the first row of a run after skipped rows carries the
 * gap: a hairline rule above it with 4 px space (24 + 1 + 4 = 29 px) and the hidden "6 lines
 * skipped".
 */
import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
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
import { rowStep, logRowMatch, logTarget, prettyAttr, selectingIn, tailSentinel } from './logRow';
import type { LogPager, LogPagerState } from './logPager';
import { RowBody, rowArrowKey, treeExtraPx } from './LogTree';
import type { FrameSample } from './useLogScroll';
import { compactRowPx } from './compactRow';
import { useLogWindow, type LogView } from './useLogWindow';
import type { RowHeights } from './viewport';
import styles from './LogStream.module.css';

export { DERIVED_ROWS } from './derived';

const ROW_PX = size['log-row'];
/** A gap row's rule and the space under it (T26-023): 1 + 4 px over the row. */
export const GAP_PX = border.hairline + space['1'];
const COUNT = new Intl.NumberFormat('en-GB');
const SENTINEL_PX = size['log-sentinel'];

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
  scrollBy(dy: number): void;
  scrollToFraction(f: number): void;
  pageBy(dir: 1 | -1): void;
  stop(): void;
  /** The top row's index, the px of it above the top and its ordinal (null on the footer). */
  position(): { index: number; offset: number; ord: number | null };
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
  /** On a phone (`compactRow.ts`): the text whole, or cut to two rows. */
  readonly compact?: 'whole' | 'cut' | null;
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
  /** Input is handled (false under Patterns: the list is idle, its position kept). */
  readonly enabled?: boolean;
  readonly onInspect?: (
    t: InspectorTarget,
    source: 'pointer' | 'keyboard',
    returnFocus: HTMLElement | null,
  ) => void;
  /** After each move: the view (the minimap's box, the scrollbar) and the top row's ordinal. */
  readonly onView?: (v: LogView, topOrd: number | null) => void;
  /** The rows listed (`DERIVED_ROWS` applied), when it changes. */
  readonly onShown?: (n: number) => void;
  readonly onFrame?: (s: FrameSample) => void;
  readonly ref?: Ref<DerivedLogListHandle>;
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
    compact = null,
    prettify,
    perLine,
    tz,
    selection,
    onRerun,
    onInspect,
    level: levelDisplay,
    rowLabels,
    enabled = true,
    onView,
    onShown,
    onFrame,
    ref,
  } = props;
  const listRef = useRef<HTMLDivElement | null>(null);
  const focusedIndex = useRef<number | null>(null);
  const buffer = pager.buffer;
  const seq = seqOrNull ?? EMPTY;
  const complete = seqOrNull !== null && stages.complete;
  // `version` changes with every published step: the count follows the appended rows.
  const shown = Math.min(seq.length, DERIVED_ROWS);
  const capped = shown < seq.length;

  /** The pager's open rows (T26-007), shared with the unfiltered list. */
  const expand = expandOf(pager);
  const expandVersion = useSyncExternalStore(expand.subscribe, expand.getVersion);
  // Rows, then the footer at `shown`. Without wrap, prettify, open rows and gaps every row is
  // 24 px: moves are O(1) at 10⁶ rows.
  const heights = useMemo<RowHeights>(
    () => ({
      length: shown,
      uniformPx:
        !wrap && !prettify && !stages.context && expand.openCount === 0 ? ROW_PX : undefined,
      heightAt: (i) => {
        if (i >= shown) return SENTINEL_PX;
        const o = seq.ordAt(i);
        // An open unwrapped row is exactly its tree's height, never measured (T26-007); a
        // prettified row is estimated from its printed lines (T26-009) and measured.
        const tree = expand.isOpen(o) ? treeExtraPx(expand, pager, buffer.rowAt(o)) : 0;
        const gap = seq.gapBefore(i) > 0 ? GAP_PX : 0;
        const lines = buffer.lineRowsAt(o, wrap, prettify, perLine);
        const whole = compact === 'whole' || (prettify && buffer.prettyLinesAt(o) > 0);
        return (compact === null ? ROW_PX * lines : compactRowPx(lines, whole)) + tree + gap;
      },
    }),
    // `seq` keeps its identity while rows are only appended (`DedupeIndex.view`).
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `expandVersion`: a row opened or closed
    [
      shown,
      wrap,
      compact,
      prettify,
      buffer,
      seq,
      perLine,
      expand,
      pager,
      stages.context,
      expandVersion,
    ],
  );
  const ordAt = useCallback(
    (i: number): number | 'tail' => (i >= shown ? 'tail' : seq.ordAt(i)),
    [shown, seq],
  );
  const onWindowView = (v: LogView): void => {
    if (onView === undefined) return;
    if (shown <= 0) {
      onView({ ...v, top: 0, visible: 0, n: 0 }, null);
      return;
    }
    onView(v, seq.ordAt(Math.min(v.first, shown - 1)));
  };
  const win = useLogWindow({
    heights,
    ordAt,
    measured: wrap || prettify,
    measureKey: `${String(wrap)}${compact ?? ''}|${String(prettify)}|${String(perLine)}`,
    enabled,
    onView: onWindowView,
    ...(onFrame === undefined ? {} : { onFrame }),
  });

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex(i: number) {
        if (shown <= 0) return;
        win.stop();
        win.setPos({ index: Math.min(Math.max(Math.round(i), 0), shown - 1), offset: 0 });
      },
      scrollBy: (dy) => {
        win.scrollBy(dy);
      },
      scrollToFraction: (f) => {
        win.scrollToFraction(f);
      },
      pageBy: (dir) => {
        win.pageBy(dir);
      },
      stop: () => {
        win.stop();
      },
      position: () => {
        const p = win.pos();
        return { ...p, ord: p.index < shown ? seq.ordAt(p.index) : null };
      },
    }),
    [win, shown, seq],
  );

  useLayoutEffect(() => {
    onShown?.(shown);
  }, [shown, onShown]);

  // A row opened or closed: its measurement goes; the commit lays the list out again.
  const onTreeChange = useRef<(changed: readonly number[]) => void>(() => undefined);
  useLayoutEffect(() => {
    onTreeChange.current = (changed) => {
      for (const ord of changed) win.forget(ord);
    };
  });
  useLayoutEffect(
    () =>
      expand.subscribe((changed) => {
        onTreeChange.current(changed);
      }),
    [expand],
  );

  // A new key shows the anchor's row while it is still shown, else the top (T26-020): the anchor
  // waits for the scan to reach it, and a reader's own input ends the wait.
  const [anchor, setAnchor] = useState({ key: resetKey, ord: anchorOrd });
  if (anchor.key !== resetKey) setAnchor({ key: resetKey, ord: anchorOrd });
  /** The key last placed (or whose wait the reader's input ended). */
  const placed = useRef<string | null>(null);
  const anchorKey = useRef(anchor.key);
  useLayoutEffect(() => {
    anchorKey.current = anchor.key;
    const a = anchor;
    if (placed.current === a.key) return;
    const toTop = (): void => {
      placed.current = a.key;
      win.setPos({ index: 0, offset: 0 });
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
      win.setPos({ index: i, offset: 0 });
      return;
    }
    if (complete || (shown > 0 && seq.ordAt(shown - 1) > a.ord) || capped) toTop();
  });
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return undefined;
    const stop = (): void => {
      placed.current = anchorKey.current;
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
  const attach = win.viewportRef;
  const viewportRef = useCallback(
    (el: HTMLDivElement | null) => {
      scrollerRef.current = el;
      attach(el);
    },
    [attach],
  );

  // An open unwrapped row's exact height (T26-007); a prettified row is measured.
  useLayoutEffect(() => {
    const layer = listRef.current?.firstElementChild;
    if (layer == null) return;
    for (const el of layer.children) {
      if (!(el instanceof HTMLElement) || el.dataset['logRow'] === undefined) continue;
      const exact = !wrap && el.dataset['open'] !== undefined && el.dataset['pretty'] === undefined;
      const h = exact ? `${String(heights.heightAt(Number(el.dataset['index'])))}px` : '';
      if (el.style.height !== h) el.style.height = h;
    }
  });

  // The focused row's slot shows another row now (or it unmounted): focus goes to the viewport.
  useLayoutEffect(() => {
    const i = focusedIndex.current;
    if (i === null) return;
    const a = document.activeElement;
    const list = listRef.current;
    const inList = a instanceof HTMLElement && list !== null && list.contains(a);
    // Focus in the row (or its tree) still showing that index stays.
    if (inList && a.closest<HTMLElement>('[data-log-row]')?.dataset['index'] === String(i)) return;
    focusedIndex.current = null;
    if (a === null || a === document.body || inList) {
      scrollerRef.current?.focus({ preventScroll: true });
    }
  });

  /** ↑/↓ by one mounted match; → and ← open and close a structured row (T26-008); Enter or Space
   *  inspects, with an Inspector host (T25 §4.2). */
  const onRowKey = (e: ReactKeyboardEvent<HTMLDivElement>, index: number, row: LogRow): void => {
    if (e.target !== e.currentTarget) return;
    if (rowArrowKey(e, expand, pager, row)) return;
    const step = rowStep(e);
    if (step !== 0) {
      e.preventDefault();
      const next = listRef.current?.querySelector<HTMLElement>(
        `[data-index="${String(index + step)}"][data-log-row]`,
      );
      if (next == null) return;
      next.focus({ preventScroll: true });
      win.ensureVisible(index + step);
      return;
    }
    if (onInspect !== undefined && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      e.stopPropagation();
      onInspect(logTarget(row), 'keyboard', e.currentTarget);
    }
  };

  /** Enter on the viewport focuses the first visible match; the arrow, Page, Space, Home and End
   *  keys move the list (T26-064). */
  const onScrollerKey = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Enter' && e.target === e.currentTarget) {
      const top = e.currentTarget.getBoundingClientRect().top;
      const rowsNow = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-log-row]') ?? [])]
        .filter((r) => Number(r.dataset['index']) >= win.pos().index)
        .sort((a, b) => Number(a.dataset['index']) - Number(b.dataset['index']));
      const first = rowsNow.find((r) => r.getBoundingClientRect().bottom > top) ?? rowsNow[0];
      if (first === undefined) return;
      e.preventDefault();
      first.focus({ preventScroll: true });
      return;
    }
    win.onKey(e);
  };

  const { layerRef } = win;
  const loaded = (key: string): boolean => buffer.hasStream(key);
  const rows: JSX.Element[] = [];
  for (let index = win.window.first; index < win.window.end; index += 1) {
    rows.push(renderRow(index));
  }
  function renderRow(index: number): JSX.Element {
    const key = index % win.pool;
    if (index >= shown) {
      return (
        <div
          key={key}
          data-index={index}
          className={cx(styles['sentinel'])}
          role="listitem"
          data-log-filter-footer=""
          data-log-derived-footer=""
        >
          {derivedNotes({ ...stages, complete, capped }).map((note) => (
            <span key={note} className={cx(styles['filterNote'])} data-log-derived-note="">
              {note}
            </span>
          ))}
          {tailSentinel(pager, state, onRerun)}
        </div>
      );
    }
    const o = seq.ordAt(index);
    const row = buffer.rowAt(o);
    if (row === null) {
      return (
        <div
          key={key}
          data-index={index}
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
    const hit = stages.context && seq.hitAt(index);
    const around = stages.context && !hit;
    const gap = seq.gapBefore(index);
    const prettyMark = prettyAttr(pretty);
    return (
      <div
        key={key}
        ref={win.rowRef}
        data-index={index}
        data-ord={o}
        data-log-row=""
        data-log-measure={wrap || prettyMark !== undefined ? '' : undefined}
        data-zoom-origin=""
        data-level={level}
        data-selected={match ? '' : undefined}
        data-muted={mute ? '' : undefined}
        data-open={open ? '' : undefined}
        data-pretty={prettyMark}
        data-log-hit={hit ? '' : undefined}
        data-log-context={around ? '' : undefined}
        data-log-gap={gap > 0 ? gap : undefined}
        className={cx(
          styles['row'],
          open && styles['rowOpen'],
          onInspect !== undefined && styles['inspectable'],
        )}
        role="listitem"
        aria-posinset={index + 1}
        aria-setsize={complete && !capped ? shown : -1}
        {...{
          // Rows are focusable whether or not an Inspector host is present (T26-008).
          tabIndex: -1,
          onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => {
            onRowKey(e, index, row);
          },
          onFocus: () => {
            focusedIndex.current = index;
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
          dupes={seq.countAt(index)}
          dupesSimilar={dedupe !== 'exact'}
          nested={(wrap && compact !== 'cut') || prettyMark === 'long'}
          rangeMs={pager.input.toMs - pager.input.fromMs}
          isShort={compact !== null}
        />
      </div>
    );
  }

  return (
    // Enter on the region focuses its first visible match (T25 §4.2).
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={viewportRef}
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
        data-log-rows=""
        // A stage still scanning: the rows are not final yet (the footer says so).
        aria-busy={!complete}
      >
        <div ref={layerRef} className={cx(styles['layer'])} data-log-layer="">
          {rows}
        </div>
      </div>
    </div>
  );
}
