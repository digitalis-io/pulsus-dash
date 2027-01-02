/**
 * The log list (plan #66 Part B §3.7; VIZ-034, VIZ-067, PRF-020; from #379 T26 L4): a DOM list
 * (ADR-0007) over every held row, with its own position (`useLogWindow`, T26-060): no slice and no
 * native vertical scrolling, a pool of row elements painted through CSSOM, wheel, touch, keys and
 * the scrollbar moving the position one frame at a time, and eviction, re-fetch, wrap and prettify
 * keeping the top row (T26-066, T26-067). Rows are a fixed `size.log-row` without wrap and measured
 * with wrap (at most 100 lines; a longer line scrolls inside its row). The gutter shows the level
 * as a tag (#282 Part 2a §4.7): the three-letter glyph on a tint of the level's colour, and the
 * level name for screen readers. With the minimap on (T26-001) the body ends in the minimap column,
 * which maps the whole shown list and is its scrollbar; with it off, `LogScrollbar` (T26-065). With
 * Prettify JSON (T26-009) a JSON row shows its printed text and is measured as a wrapped row is.
 * With the patterns route (T26-040, #376) Show › Patterns lays `PatternLayer` over the body; the
 * lists and the minimap stay mounted, inert, hidden and idle, so Lines shows the same top row
 * again without a request.
 */
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
} from 'react';
import type { Api } from '../api/Api';
import type { PatternBaseline } from '../api/types';
import { LOG_LEVELS } from '../data/logFrame';
import { t } from '../i18n/t';
import { useSelection } from '../inspector/host';
import type { InspectorTarget } from '../inspector/types';
import { cx } from '../kit/cx';
import { NoData } from '../kit/NoData';
import { nothingIn } from './useKeptEmpty';
import { formatClockMs } from '../i18n/format';
import { useTimeZone } from '../state/timeZone';
import { font, size, space } from '../styles/tokens';
import { RowEstimates } from './estimates';
import { useListAnnouncer } from '../widgets/lists/announce';
import { expandOf } from './expand';
import type { ContextLines } from './context';
import { matchSequence, type DedupeMode } from './dedupe';
import { compactRowPx } from './compactRow';
import { DerivedLogList, type DerivedLogListHandle } from './DerivedLogList';
import { lineRowsOf, type LogRow } from './logBuffer';
import { LogToolbar } from './LogToolbar';
import { LineRoomContext, TimeRoomContext, type TimeRoom } from './lineParts';
import { LogMinimap, type ErrorStep, type LogMinimapHandle } from './LogMinimap';
import { LogScrollbar, type LogScrollbarHandle } from './LogScrollbar';
import { heldSource, sequenceSource } from './minimap';
import {
  NO_LABELS,
  headSentinel,
  logRowMatch,
  logTarget,
  prettyAttr,
  rowStep,
  selectingIn,
  tailSentinel,
} from './logRow';
import type { LogPager } from './logPager';
import { PatternLayer } from './PatternLayer';
import type { LogMode, PatternSort } from './patternMode';
import { RowBody, rowArrowKey, treeExtraPx } from './LogTree';
import { useShownList } from './useShownList';
import type { FrameSample } from './useLogScroll';
import { useLogWindow, type LogView } from './useLogWindow';
import { OVERSCAN, type RowHeights } from './viewport';
import styles from './LogStream.module.css';

export { logRowMatch } from './logRow';
export { OVERSCAN } from './viewport';

export const PREFETCH_ROWS = 2_000;

const ROW_PX = size['log-row'];
const SENTINEL_PX = size['log-sentinel'];
/** A monospace column at `font.size.sm`. */
const COLUMN_PX = font.size.sm * font.advance.mono;
const COUNT = new Intl.NumberFormat('en-GB');
const NO_ROWS = matchSequence([], 0);
const noBaselineChange = (): void => undefined;
/** The gutter and timestamp, before any line is mounted to measure. */
const LINE_INSET_PX = 240;
/* The room for a line's own time goes by steps, so that a list that is resized isn't drawn anew for each letter, and no further
   than any row needs with its labels. */
const STEP_LETTERS = 4;
const MOST_LETTERS = 400;
/** What a word that doesn't fit may leave free at the end of a row. */
const BROKEN_LETTERS = 20;
/** The stored time before a line (`formatLogTime`) and the gap behind it. */
const TIME_PX = '2026-01-01 00:58:20.000'.length * COLUMN_PX + space['2'];

/** The shown list's position (#379): its top row's index, the px of it above the top, and its
 *  ordinal (the head sentinel stands for the row before the first held one; null on the derived
 *  list's footer). */
export interface LogPosition {
  readonly index: number;
  readonly offset: number;
  readonly ord: number | null;
}

export interface LogStreamHandle {
  /** Clamped to the held range: row `ord` at the top. */
  scrollToOrd(ord: number): void;
  /** Aligns row `i` of the shown list to the top: `scrollToOrd(firstOrd + i)` on the unfiltered
   *  list, the derived list's `scrollToIndex` while a stage narrows it (T26-003). */
  scrollToIndex(i: number): void;
  /** Moves the shown list `dy` px at once. */
  scrollBy(dy: number): void;
  position(): LogPosition;
}

/** `LogStreamProps.initialFilter`: Filter lines text and its Context lines (T26-023). */
export interface InitialFilter {
  readonly text: string;
  readonly context?: ContextLines;
}

export interface LogStreamProps {
  readonly pager: LogPager;
  /** The list's accessible name. */
  readonly label: string;
  readonly wrap: boolean;
  /** The stream labels shown on each row as `name=value`, in order (#298); default none. */
  readonly rowLabels?: readonly string[];
  /** `tag` (default): the level tag in the gutter; `none`: no tag, the level read only (#298). */
  readonly level?: 'tag' | 'none';
  readonly onWrapChange: (wrap: boolean) => void;
  /** On a phone the tools take two rows (`LogToolbar`). */
  readonly compact?: boolean;
  /** Where the tools stand instead of over the lines: the head of a page's box. */
  readonly toolsIn?: HTMLElement | null;
  /** The minimap column (T26-001); default true. */
  readonly minimap?: boolean;
  /** The Display menu's Minimap item (T26-010); absent: no Minimap item. */
  readonly onMinimapChange?: (on: boolean) => void;
  /** Prettify JSON (T26-009); default false. */
  readonly prettify?: boolean;
  /** The Display menu's Prettify JSON item (T26-010); absent: no Prettify JSON item. */
  readonly onPrettifyChange?: (on: boolean) => void;
  /** Dedupe (T26-021): `off` (default), `exact`, `numbers` or `signature`. */
  readonly dedupe?: DedupeMode;
  /** The Display menu's Dedupe section (T26-025); absent: no Dedupe section. */
  readonly onDedupeChange?: (m: DedupeMode) => void;
  /** Show (T26-040): `lines` (default) or `patterns`. */
  readonly mode?: LogMode;
  /** The Show control; with `patternsApi`, else the stream is `lines` (T26-040). */
  readonly onModeChange?: (m: LogMode) => void;
  /** The patterns baseline (T26-051); default `7d`. */
  readonly patternBaseline?: PatternBaseline;
  readonly onPatternBaselineChange?: (b: PatternBaseline) => void;
  /** The patterns route (T26-041); absent: no Show control. */
  readonly patternsApi?: Pick<Api, 'queryPatterns'>;
  /** The Filter lines text and Context lines the list starts with (the log harness's golden page,
   *  #729); default none. Both stay the list's own state afterwards; Context needs text. */
  readonly initialFilter?: InitialFilter;
  /** The order control shows `pager.input.direction`. */
  readonly onDirectionChange: (d: 'backward' | 'forward') => void;
  /** Drift's "Run again": the caller makes a new pager. */
  readonly onRerun: () => void;
  /** Rows from either end of the held range at which that end loads (default PREFETCH_ROWS). */
  readonly prefetchRows?: number;
  /** 'bound' (default): `wrapLines`; 'row': every wrapped row estimated 24 px (the harness's E7). */
  readonly wrapEstimate?: 'bound' | 'row';
  readonly ref?: Ref<LogStreamHandle>;
  /** What an empty list shows instead of "No data". */
  readonly empty?: ReactNode;
  /** Each frame of the shown list's loop (#379: the harness's frames, #380's stalls). */
  readonly onFrame?: (s: FrameSample) => void;
  /** A row click or Enter/Space on a focused row (T25-005); absent without an Inspector host. */
  readonly onInspect?: (
    t: InspectorTarget,
    source: 'pointer' | 'keyboard',
    returnFocus: HTMLElement | null,
  ) => void;
}

export function LogStream(props: LogStreamProps): JSX.Element | null {
  const {
    pager,
    label,
    wrap: wrapLines,
    rowLabels = NO_LABELS,
    level: levelDisplay = 'tag',
    onWrapChange,
    compact = false,
    toolsIn = null,
    minimap = true,
    onMinimapChange,
    prettify = false,
    onPrettifyChange,
    dedupe = 'off',
    onDedupeChange,
    mode = 'lines',
    onModeChange,
    patternBaseline = '7d',
    onPatternBaselineChange,
    patternsApi,
    initialFilter,
    onDirectionChange,
    onRerun,
    prefetchRows = PREFETCH_ROWS,
    wrapEstimate = 'bound',
    ref,
    empty,
    onFrame,
    onInspect,
  } = props;
  // On a phone every row wraps; without Wrap lines two rows of the text show.
  const wrap = wrapLines || compact;
  const selection = useSelection();
  /** The ordinal of the focused row: when its slot shows another row, focus goes to the viewport
   *  (T25 §4.2). */
  const focusedOrd = useRef<number | null>(null);
  const state = useSyncExternalStore(pager.subscribe, pager.getState);
  const tz = useTimeZone();
  /** The Filter lines text (#288): client-side only, kept across runs of this list. */
  const [filterText, setFilterText] = useState(initialFilter?.text ?? '');
  /** Context lines (T26-023): the list's own, like the filter text; None again when it clears. */
  const [context, setContext] = useState<ContextLines>(() =>
    initialFilter === undefined || initialFilter.text === '' ? 0 : (initialFilter.context ?? 0),
  );
  const onFilterText = useCallback((text: string) => {
    setFilterText(text);
    if (text === '') setContext(0);
  }, []);
  const { text: filterLive, announce } = useListAnnouncer();
  // The shown list (T26-020): held rows, then Filter lines, context, dedupe; any stage: derived.
  const shown = useShownList(pager, state, filterText, dedupe, context, announce);
  const { filter, filtering, derived, seq } = shown;
  const matchCount = filter?.index.ords.length ?? 0;
  const filterDone = filter?.index.complete ?? false;
  const heldCount = filter?.held ?? 0;
  const buffer = pager.buffer;
  const rangeMs = pager.input.toMs - pager.input.fromMs;
  const minimapRef = useRef<LogMinimapHandle | null>(null);
  const scrollbarRef = useRef<LogScrollbarHandle | null>(null);
  const derivedRef = useRef<DerivedLogListHandle | null>(null);
  /** The shown list's first visible row (the minimap's box), for Previous and Next error. */
  const shownTopRef = useRef(0);
  /** The held ordinal at the top of the list on screen: a stage change keeps it (T26-020). */
  const topOrdRef = useRef<number | null>(null);
  /** The unfiltered list's own top row (kept while it is hidden under the derived list). */
  const plainTopRef = useRef<number | null>(null);
  /** The rows the derived list lists (its cap applied): the minimap maps those. */
  const [derivedShown, setDerivedShown] = useState(0);
  /** The derived list's key: a stage change (dedupe or context) carries the top row; a new filter
   *  text starts at the top (#288); clearing the filter returns to the top row it was typed over
   *  (`unfiltered`: the derived list's, while dedupe keeps it shown). */
  const stageKey = `${filterText}|${dedupe}|${String(context)}`;
  const [stage, setStage] = useState({
    key: stageKey,
    text: filterText,
    anchor: null as number | null,
    unfiltered: null as number | null,
  });
  if (stage.key !== stageKey) {
    // eslint-disable-next-line react-hooks/refs -- the top row of the last commit, read once per stage change
    const top = topOrdRef.current;
    const unfiltered = stage.text === '' ? top : stage.unfiltered;
    const kept = stage.text === filterText ? top : filterText === '' ? unfiltered : null;
    setStage({ key: stageKey, text: filterText, anchor: kept, unfiltered });
  }
  // The column fades in when the minimap is turned on, not when it mounts with the list.
  const [minimapSeen, setMinimapSeen] = useState(minimap);
  const [minimapFade, setMinimapFade] = useState(false);
  if (minimapSeen !== minimap) {
    setMinimapSeen(minimap);
    setMinimapFade(minimap);
  }
  // Show (T26-040): Patterns needs the control and the route; else the stream is Lines.
  const shownMode: LogMode =
    onModeChange !== undefined && patternsApi !== undefined ? mode : 'lines';
  /** Sort (T26-048): the session's own, never saved; a remount is Care (AUD-010). */
  const [sort, setSort] = useState<PatternSort>('care');
  // The shown layer fades in after a switch, not when the stream mounts with it.
  const [modeSeen, setModeSeen] = useState(shownMode);
  const [modeFade, setModeFade] = useState(false);
  if (modeSeen !== shownMode) {
    setModeSeen(shownMode);
    setModeFade(true);
  }
  const patterns = shownMode === 'patterns';
  const minimapSource = useMemo(
    () => (derived ? sequenceSource(buffer, seq ?? NO_ROWS, derivedShown) : heldSource(buffer)),
    // firstOrd and endOrd: a page in or out is a new held source; `version`: a published step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [buffer, state.firstOrd, state.endOrd, derived, seq, shown.version, derivedShown],
  );
  const listRef = useRef<HTMLDivElement | null>(null);
  const [perLine, setPerLine] = useState(80);
  /** The letters from where a row's time begins to the edge, by steps; 0 until it is measured (T26-012). */
  const [rowLetters, setRowLetters] = useState(0);
  const timeRoom = useMemo<TimeRoom>(() => {
    if (rowLetters === 0) return { letters: 0, isShared: false };
    // All of a wrapped line is drawn. Of two rows on a phone the first may end where a word doesn't fit.
    if (wrapLines) return { letters: Infinity, isShared: false };
    if (compact) return { letters: 2 * rowLetters - BROKEN_LETTERS, isShared: false };
    return { letters: rowLetters, isShared: true };
  }, [rowLetters, wrapLines, compact]);
  /** Rows are measured with wrap, and prettified rows with Prettify JSON (T26-009). */
  const measured = wrap || prettify;
  /** A new pager starts at its first row; its rows' measurements are another list's. */
  const [run, setRun] = useState({ pager, n: 0 });
  if (run.pager !== pager) setRun({ pager, n: run.n + 1 });
  /** The reader's last direction (per pager), as state: a change runs the load decision of §4.4
   *  even when nothing moves (a wheel at an end). */
  const [dirState, setDirState] = useState<{ pager: LogPager; dir: 'down' | 'up' | null }>({
    pager,
    dir: null,
  });
  const direction = dirState.pager === pager ? dirState.dir : null;
  const setDirection = useCallback(
    (dir: 'down' | 'up') => {
      setDirState((d) => (d.pager === pager && d.dir === dir ? d : { pager, dir }));
    },
    [pager],
  );

  // A row's estimate is kept once made; the cache is bounded by the held rows (the effect below).
  const estimates = useMemo(
    () => new RowEstimates(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new cache whenever the estimate rule changes
    [buffer, wrap, wrapLines, compact, prettify, wrapEstimate, perLine],
  );
  /** The pager's open rows (T26-007), shared with the derived list; a change re-renders. */
  const expand = expandOf(pager);
  const expandVersion = useSyncExternalStore(expand.subscribe, expand.getVersion);
  const estimateOrd = useCallback(
    (ord: number): number => {
      // An open row without wrap is exactly its tree's height, never measured (T26-007).
      // A prettified row's printed lines (T26-009), from the accept pass: no row is read.
      if (!wrap) {
        const lines = prettify ? Math.max(1, buffer.prettyLinesAt(ord)) : 1;
        return expand.isOpen(ord)
          ? ROW_PX * lines + treeExtraPx(expand, pager, buffer.rowAt(ord))
          : ROW_PX * lines;
      }
      if (wrapEstimate === 'row') return ROW_PX;
      const known = estimates.get(ord);
      if (known !== undefined) return known;
      const row = buffer.rowAt(ord);
      if (row === null) return ROW_PX;
      const pretty = prettify ? buffer.prettyLinesAt(ord) : 0;
      const lines = lineRowsOf(row, pretty, true, perLine);
      const px =
        (compact ? compactRowPx(lines, wrapLines || pretty > 0) : ROW_PX * lines) +
        treeExtraPx(expand, pager, row);
      estimates.set(ord, px);
      return px;
    },
    [buffer, wrap, wrapLines, compact, prettify, wrapEstimate, perLine, estimates, expand, pager],
  );

  // The index space (T26-060): the head sentinel while earlier rows can load, every held row, then
  // the tail sentinel at `length`.
  const head = state.atStart ? 0 : 1;
  const firstOrd = state.firstOrd;
  const length = Math.max(0, state.endOrd - state.firstOrd) + head;
  const ordAt = useCallback(
    (i: number): number | 'head' | 'tail' =>
      i >= length ? 'tail' : i < head ? 'head' : firstOrd + i - head,
    [length, head, firstOrd],
  );
  const heights = useMemo<RowHeights>(
    () => ({
      length,
      uniformPx: !wrap && !prettify && head === 0 && expand.openCount === 0 ? ROW_PX : undefined,
      heightAt: (i) => (i >= length || i < head ? SENTINEL_PX : estimateOrd(firstOrd + i - head)),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `expandVersion`: a row opened or closed
    [length, head, firstOrd, wrap, prettify, estimateOrd, expand, expandVersion],
  );
  /** The last view of the unfiltered list: the load decision and the handle read it. */
  const viewRef = useRef<LogView | null>(null);
  /** The ordinal-space top of the last view: its change is the reader's direction (T26-066). */
  const lastTopRef = useRef<{ run: number; top: number } | null>(null);
  const placeShown = (v: LogView, rows: number): void => {
    const top = Math.min(Math.max(v.top, 0), Math.max(0, rows - 1));
    minimapRef.current?.place(top, v.visible);
    scrollbarRef.current?.place(v);
  };
  const onPlainView = (v: LogView): void => {
    viewRef.current = v;
    const n = state.endOrd - state.firstOrd;
    const topOrd = firstOrd + v.top - head;
    const last = lastTopRef.current;
    lastTopRef.current = { run: run.n, top: topOrd };
    if (last !== null && last.run === run.n && Math.abs(topOrd - last.top) > 1e-6) {
      setDirection(topOrd > last.top ? 'down' : 'up');
    }
    if (derived) return;
    if (n <= 0) {
      shownTopRef.current = 0;
      plainTopRef.current = null;
      minimapRef.current?.place(0, 0);
      return;
    }
    const top = Math.min(Math.max(v.first - head, 0), n - 1);
    shownTopRef.current = top;
    topOrdRef.current = firstOrd + top;
    plainTopRef.current = firstOrd + top;
    placeShown({ ...v, top: v.top - head }, n);
  };
  const enabled = state.phase === 'streams' && !derived && !patterns;
  // Rows evicted or loaded at the head: the same top row, so nothing on screen moves (T26-066),
  // and motion keeps running; a new pager: its first row.
  const [held, setHeld] = useState({ run: run.n, firstOrd, head, removed: 0, resets: 0 });
  if (held.run !== run.n) {
    setHeld({ run: run.n, firstOrd, head, removed: held.removed, resets: held.resets + 1 });
  } else if (held.firstOrd !== firstOrd || held.head !== head) {
    const removed = held.removed + (firstOrd - held.firstOrd) + (held.head - head);
    setHeld({ ...held, firstOrd, head, removed });
  }
  const win = useLogWindow({
    heights,
    ordAt,
    measured,
    measureKey: `${String(run.n)}|${String(compact)}${String(wrapLines)}|${String(prettify)}|${String(perLine)}|${wrapEstimate}`,
    enabled,
    shift: held,
    onView: onPlainView,
    ...(onFrame === undefined ? {} : { onFrame }),
  });

  // A row opened or closed (here, in the derived list, or by EXPAND_MAX): its estimate and its
  // measurement go; the commit lays the list out again.
  const onTreeChange = useRef<(changed: readonly number[]) => void>(() => undefined);
  useLayoutEffect(() => {
    onTreeChange.current = (changed) => {
      for (const ord of changed) {
        estimates.delete(ord);
        win.forget(ord);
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
  // An evicted row's open state is dropped: re-fetched, it shows closed.
  useEffect(() => {
    expand.retain(state.firstOrd, state.endOrd);
  }, [expand, state.firstOrd, state.endOrd]);
  // Only held rows are estimated: every other estimate goes, so the cache is bounded by the buffer.
  useEffect(() => {
    estimates.retain(state.firstOrd, state.endOrd);
  }, [estimates, state.firstOrd, state.endOrd]);

  // The columns per line (§3.7): the viewport's width less the first mounted line's inset in its
  // row (the gutter and the timestamp), the same with or without wrap, so a wrap change starts
  // from the right estimate. It counts the timestamp also where the line has its own (T26-012): one
  // width for all rows, whichever is the first, and never too wide.
  const viewportEl = useRef<HTMLDivElement | null>(null);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const attach = win.viewportRef;
  const viewportRef = useCallback(
    (node: HTMLDivElement | null) => {
      viewportEl.current = node;
      setEl(node);
      attach(node);
    },
    [attach],
  );
  useLayoutEffect(() => {
    const line = listRef.current?.querySelector<HTMLElement>('[data-log-line]');
    const inset =
      line !== null && line !== undefined && line.offsetLeft > 0 ? line.offsetLeft : LINE_INSET_PX;
    const isTimed = line?.parentElement?.querySelector('[data-log-time]') === null;
    const width =
      (viewportEl.current?.clientWidth ?? 0) - inset - (isTimed && !compact ? TIME_PX : 0);
    const next = Math.max(1, Math.floor(width / COLUMN_PX));
    if (next !== perLine) setPerLine(next);
  }, [wrap, compact, perLine, win.window.first, win.window.end]);

  // The room for a line's own time follows the width, and the level's place.
  const readRoom = useCallback((): void => {
    const slot = listRef.current?.querySelector<HTMLElement>('[data-log-disclosure-slot]');
    const width = viewportEl.current?.clientWidth ?? 0;
    if (slot == null) return;
    const from = compact ? space['1'] : slot.offsetLeft + slot.offsetWidth;
    const steps = Math.floor((width - from - space['1']) / COLUMN_PX / STEP_LETTERS);
    setRowLetters(Math.min(MOST_LETTERS, Math.max(0, steps) * STEP_LETTERS));
  }, [compact]);
  useLayoutEffect(() => {
    if (el === null) return undefined;
    readRoom();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(readRoom);
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [el, readRoom, levelDisplay]);
  // No row may have been there to measure before.
  useLayoutEffect(() => {
    if (rowLetters === 0) readRoom();
  }, [rowLetters, readRoom, win.window.first, win.window.end, state]);

  // The reader's direction also from wheel and key input, which counts at an end where nothing
  // moves: the tail prefetches unless the reader last moved up, the head only after the reader
  // moved up, so the two ends never evict each other's pages in turn (§4.4).
  useEffect(() => {
    if (el === null) return undefined;
    const onWheel = (e: WheelEvent): void => {
      if (e.deltaY !== 0 && !e.ctrlKey) setDirection(e.deltaY > 0 ? 'down' : 'up');
    };
    const onKey = (e: KeyboardEvent): void => {
      if (['ArrowDown', 'PageDown', 'End'].includes(e.key)) setDirection('down');
      else if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) setDirection('up');
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('keydown', onKey, { passive: true });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('keydown', onKey);
    };
  }, [el, setDirection]);

  // After each window change: protect the rows shown and load near the ends (§4.4).
  useEffect(() => {
    // While the derived list is shown, the hidden list neither loads nor protects (#288); nor
    // while Patterns lies over both (T26-052: switching rebuilds neither list).
    if (state.phase !== 'streams' || derived || patterns) return;
    const v = viewRef.current;
    if (v === null || state.endOrd <= state.firstOrd) return;
    const ord = (i: number): number =>
      Math.min(Math.max(state.firstOrd + i - head, state.firstOrd), state.endOrd - 1);
    const a = ord(v.first);
    const b = ord(v.last);
    pager.protect({ from: a - OVERSCAN, to: b + OVERSCAN + 1 });
    if (state.endOrd - b <= prefetchRows && direction !== 'up') void pager.loadTail();
    if (!state.atStart && a - state.firstOrd <= prefetchRows && direction === 'up') {
      void pager.loadHead();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- §4.4: runs when the window, the state or the direction changes
  }, [win.window.first, win.window.end, state, direction, derived, patterns]);

  const position = (): LogPosition => {
    const p = win.pos();
    const o = ordAt(p.index);
    return {
      index: p.index,
      offset: p.offset,
      ord: o === 'head' ? firstOrd - 1 : o === 'tail' ? state.endOrd - 1 : o,
    };
  };
  const scrollToOrd = (ord: number): void => {
    const b = pager.buffer;
    if (b.endOrd <= b.firstOrd) return;
    const o = Math.min(Math.max(Math.round(ord), b.firstOrd), b.endOrd - 1);
    const at = position().ord;
    if (at !== null && o !== at) setDirection(o < at ? 'up' : 'down');
    win.stop();
    win.setPos({ index: o - b.firstOrd + head, offset: 0 });
  };
  /** Row `i` of the shown list to the top (the minimap's jumps, T26-003). */
  const scrollToIndex = (i: number): void => {
    if (derived) derivedRef.current?.scrollToIndex(i);
    else scrollToOrd(pager.buffer.firstOrd + i);
  };

  // Back from the derived list to the unfiltered one (T26-020): it shows the stage's anchor, the
  // row the derived list would keep. Dedupe turned off keeps the derived list's top row; clearing
  // the filter returns to the row it was typed over, whatever dedupe did meanwhile. The derived
  // list places the same anchor when it stays shown, so every path has one target. An unfiltered
  // list already there keeps its exact position (#288).
  const wasDerived = useRef(derived);
  useLayoutEffect(() => {
    const was = wasDerived.current;
    wasDerived.current = derived;
    if (!was || derived) return;
    const target = stage.anchor;
    if (target !== null && target !== plainTopRef.current) scrollToOrd(target);
    else if (viewRef.current !== null) onPlainView(viewRef.current);
  });

  useImperativeHandle(ref, () => ({
    scrollToOrd,
    scrollToIndex,
    scrollBy(dy) {
      if (derived) derivedRef.current?.scrollBy(dy);
      else win.scrollBy(dy);
    },
    position: () =>
      derived ? (derivedRef.current?.position() ?? { index: 0, offset: 0, ord: null }) : position(),
  }));

  /** The latest jump and step handlers, behind stable callbacks: the memoised minimap and
   *  scrollbar re-render only when the shown list changes. */
  const acts = useRef<{
    scrollToIndex: (i: number) => void;
    step: (dir: 1 | -1, step: ErrorStep | null) => void;
    seek: (f: number) => void;
    page: (dir: 1 | -1) => void;
    stop: () => void;
  }>({
    scrollToIndex,
    step: () => undefined,
    seek: () => undefined,
    page: () => undefined,
    stop: () => undefined,
  });
  useLayoutEffect(() => {
    acts.current = {
      scrollToIndex,
      step: (dir, step) => {
        if (step === null) {
          announce(t(dir === 1 ? 'logs.minimap.noLater' : 'logs.minimap.noEarlier'));
          return;
        }
        // The target on the viewport's second row (T26-004).
        const top = Math.max(0, step.row - 1);
        if (top !== shownTopRef.current) scrollToIndex(top);
        const ord = derived ? (seq?.ordAt(step.row) ?? -1) : pager.buffer.firstOrd + step.row;
        const row = pager.buffer.rowAt(ord);
        const time = row === null ? '' : formatClockMs(Number(row.tsNs / 1_000_000n), tz);
        announce(
          t('logs.minimap.announce', {
            rank: COUNT.format(step.rank),
            total: COUNT.format(step.total),
            time,
          }),
        );
      },
      seek: (f) => {
        if (derived) derivedRef.current?.scrollToFraction(f);
        else win.scrollToFraction(f);
      },
      page: (dir) => {
        if (derived) derivedRef.current?.pageBy(dir);
        else win.pageBy(dir);
      },
      stop: () => {
        win.stop();
        derivedRef.current?.stop();
      },
    };
  });
  const onMinimapJump = useCallback((i: number) => {
    acts.current.scrollToIndex(i);
  }, []);
  const onMinimapStep = useCallback((dir: 1 | -1, step: ErrorStep | null) => {
    acts.current.step(dir, step);
  }, []);
  /** A press on the minimap or the scrollbar stops the list's motion. */
  const onPress = useCallback(() => {
    acts.current.stop();
  }, []);
  const onSeek = useCallback((f: number) => {
    acts.current.seek(f);
  }, []);
  const onPage = useCallback((dir: 1 | -1) => {
    acts.current.page(dir);
  }, []);
  const onDerivedView = useCallback(
    (v: LogView, topOrd: number | null) => {
      if (!derived) return;
      shownTopRef.current = Math.max(0, Math.min(v.first, Math.max(0, v.n - 1)));
      topOrdRef.current = topOrd;
      placeShown(v, v.n);
    },
    [derived],
  );

  // The focused row's slot shows another row now (or it unmounted): focus goes to the viewport.
  useLayoutEffect(() => {
    const o = focusedOrd.current;
    if (o === null) return;
    const a = document.activeElement;
    const list = listRef.current;
    const inList = a instanceof HTMLElement && list !== null && list.contains(a);
    // Focus in the row (or its tree) still showing that ordinal stays.
    if (inList && a.closest<HTMLElement>('[data-log-row]')?.dataset['ord'] === String(o)) return;
    focusedOrd.current = null;
    if (a === null || a === document.body || inList) {
      viewportEl.current?.focus({ preventScroll: true });
    }
  });

  // An open unwrapped row's exact height (T26-007); every other row keeps its CSS height (a
  // prettified row is measured). Written only when it changes.
  useLayoutEffect(() => {
    const layer = listRef.current?.firstElementChild;
    if (layer == null) return;
    for (const el of layer.children) {
      if (!(el instanceof HTMLElement) || el.dataset['logRow'] === undefined) continue;
      const exact = !wrap && el.dataset['open'] !== undefined && el.dataset['pretty'] === undefined;
      const h = exact ? `${String(heights.heightAt(Number(el.dataset['index'])))}px` : '';
      // eslint-disable-next-line react-hooks/immutability -- a row element of the list's ref (CSSOM, T08-023)
      if (el.style.height !== h) el.style.height = h;
    }
  });

  /** Keyboard row navigation (T25 §4.2): ↑/↓ by one row (kept in view); → and ← open and close a
   *  structured row (T26-008); Enter or Space inspects, with an Inspector host. */
  const onRowKey = (e: ReactKeyboardEvent<HTMLDivElement>, row: LogRow, index: number): void => {
    if (e.target !== e.currentTarget) return;
    if (rowArrowKey(e, expand, pager, row)) return;
    const step = rowStep(e);
    if (step !== 0) {
      const next = listRef.current?.querySelector<HTMLElement>(
        `[data-ord="${String(row.ord + step)}"][data-log-row]`,
      );
      e.preventDefault();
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

  /** Enter on the viewport focuses the first visible row (rows are focusable with or without an
   *  Inspector host, T26-008); the arrow, Page, Space, Home and End keys move the list (T26-064). */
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

  if (state.phase === 'series') return null;

  const { layerRef } = win;
  const total = state.total;
  const loaded = (key: string): boolean => buffer.hasStream(key);
  const rows: JSX.Element[] = [];
  for (let i = win.window.first; i < win.window.end; i += 1) {
    const key = i % win.pool;
    const o = ordAt(i);
    if (o === 'head' || o === 'tail') {
      rows.push(
        <div key={key} data-index={i} className={cx(styles['sentinel'])} role="listitem">
          {o === 'head' ? headSentinel(pager, state, onRerun) : tailSentinel(pager, state, onRerun)}
        </div>,
      );
      continue;
    }
    const row = buffer.rowAt(o);
    if (row === null) {
      rows.push(
        <div
          key={key}
          data-index={i}
          data-ord={o}
          data-placeholder=""
          className={cx(styles['row'])}
          aria-hidden="true"
        />,
      );
      continue;
    }
    const level = LOG_LEVELS[row.level] ?? 'unknown';
    const { match, mute } = logRowMatch(row, selection, loaded);
    const open = treeExtraPx(expand, pager, row) > 0;
    const pretty = prettify ? buffer.prettyLinesAt(o) : 0;
    const prettyMark = prettyAttr(pretty);
    rows.push(
      <div
        key={key}
        ref={win.rowRef}
        data-index={i}
        data-ord={o}
        data-log-row=""
        data-log-measure={wrap || prettyMark !== undefined ? '' : undefined}
        data-zoom-origin=""
        data-level={level}
        data-selected={match ? '' : undefined}
        data-muted={mute ? '' : undefined}
        data-open={open ? '' : undefined}
        data-pretty={prettyMark}
        className={cx(
          styles['row'],
          open && styles['rowOpen'],
          onInspect !== undefined && styles['inspectable'],
        )}
        role="listitem"
        aria-posinset={o + 1}
        aria-setsize={total ?? -1}
        {...{
          // Rows are focusable whether or not an Inspector host is present (T26-008).
          tabIndex: -1,
          onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => {
            onRowKey(e, row, i);
          },
          onFocus: () => {
            focusedOrd.current = o;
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
          nested={wrapLines || prettyMark === 'long'}
          rangeMs={rangeMs}
          isShort={compact}
        />
      </div>,
    );
  }

  const nothing = nothingIn(state) && !patterns;
  return (
    <LineRoomContext.Provider value={wrap ? null : perLine}>
      <TimeRoomContext.Provider value={timeRoom}>
        <div
          className={cx(styles['root'])}
          data-wrap={wrap ? 'true' : 'false'}
          data-compact={compact ? (wrapLines ? 'whole' : 'cut') : undefined}
          data-log-stream=""
          data-empty={nothing ? '' : undefined}
        >
          <LogToolbar
            place={toolsIn}
            filterText={filterText}
            onFilterText={onFilterText}
            count={
              filter === null
                ? null
                : t('logs.filter.count', {
                    n: COUNT.format(matchCount),
                    total: COUNT.format(heldCount),
                  })
            }
            scanning={filtering && !filterDone}
            direction={pager.input.direction}
            onDirectionChange={onDirectionChange}
            wrap={wrapLines}
            onWrapChange={onWrapChange}
            compact={compact}
            display={{
              minimap,
              prettify,
              dedupe,
              context,
              onContextChange: setContext,
              contextDisabled: !filtering,
              ...(onMinimapChange === undefined ? {} : { onMinimapChange }),
              ...(onPrettifyChange === undefined ? {} : { onPrettifyChange }),
              ...(onDedupeChange === undefined ? {} : { onDedupeChange }),
            }}
            {...(onModeChange === undefined || patternsApi === undefined
              ? {}
              : {
                  patterns: {
                    mode: shownMode,
                    onModeChange,
                    baseline: patternBaseline,
                    onBaselineChange: onPatternBaselineChange ?? noBaselineChange,
                    sort,
                    onSortChange: setSort,
                  },
                })}
          />
          <div className={cx(styles['body'])}>
            <div
              className={cx(styles['lists'])}
              data-log-lists=""
              inert={patterns}
              data-fade={!patterns && modeFade ? '' : undefined}
            >
              {/* Enter on the region focuses its first visible row (T25 §4.2). */}
              {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
              <div
                ref={viewportRef}
                className={cx(styles['scroller'])}
                data-log-scroller=""
                inert={derived}
                role="region"
                aria-label={label}
                // A scrollable region is a tab stop (as SeriesTable).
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
                >
                  <div ref={layerRef} className={cx(styles['layer'])} data-log-layer="">
                    {rows}
                  </div>
                </div>
              </div>
              {derived && (
                <DerivedLogList
                  pager={pager}
                  state={state}
                  seq={seq}
                  version={shown.version}
                  stages={shown.stages}
                  dedupe={dedupe}
                  resetKey={stage.key}
                  anchorOrd={stage.anchor}
                  label={filtering ? t('logs.filter.listLabel', { label, q: filterText }) : label}
                  wrap={wrap}
                  compact={!compact ? null : wrapLines ? 'whole' : 'cut'}
                  prettify={prettify}
                  perLine={perLine}
                  tz={tz}
                  selection={selection}
                  onRerun={onRerun}
                  level={levelDisplay}
                  rowLabels={rowLabels}
                  enabled={!patterns}
                  onView={onDerivedView}
                  onShown={setDerivedShown}
                  ref={derivedRef}
                  {...(onFrame === undefined ? {} : { onFrame })}
                  {...(onInspect === undefined ? {} : { onInspect })}
                />
              )}
            </div>
            {nothing && (
              <div className={cx(styles['noData'])}>
                {empty ?? <NoData detail={t('logs.empty')} />}
              </div>
            )}
            {minimap ? (
              <LogMinimap
                ref={minimapRef}
                source={minimapSource}
                onJump={onMinimapJump}
                onPress={onPress}
                onErrorStep={onMinimapStep}
                fadeIn={minimapFade}
                inert={patterns}
              />
            ) : (
              <LogScrollbar
                ref={scrollbarRef}
                onSeek={onSeek}
                onPage={onPage}
                onPress={onPress}
                inert={patterns}
              />
            )}
            {patterns && patternsApi !== undefined && (
              <PatternLayer
                pager={pager}
                api={patternsApi}
                baseline={patternBaseline}
                sort={sort}
                fade={modeFade}
                compact={compact}
              />
            )}
          </div>
          <span className={cx(styles['srOnly'])} aria-live="polite" data-log-filter-live="">
            {filterLive}
          </span>
        </div>
      </TimeRoomContext.Provider>
    </LineRoomContext.Provider>
  );
}
