/**
 * The virtualised log list (plan #66 Part B §3.7, §4.5; VIZ-034 subset, VIZ-067, PRF-020): a DOM
 * list (ADR-0007) virtualised by `@tanstack/react-virtual` over a slice of the pager's buffer of
 * at most `view.cap` rows and `view.maxPx` pixels. The slice moves only at rest (no scroll and no
 * touch down), and every move restores the viewport by an explicit anchor, so eviction, re-fetch,
 * re-slicing and wrap never move what the reader sees. Rows are a fixed `size.log-row` without
 * wrap and measured with wrap (at most 100 lines; a longer line scrolls inside its row). The gutter
 * shows the level as a tag (#282 Part 2a §4.7): the three-letter glyph on a tint of the level's
 * colour, and the level name for screen readers. With the minimap on (T26-001), the body ends in
 * the minimap column, which maps the whole shown list (every held row, or the matches of Filter
 * lines) and jumps the list on a press, a drag and Previous or Next error. With Prettify JSON
 * (T26-009) a JSON row shows its printed text and is measured as a wrapped row is, estimated from
 * the buffer's pretty-line count. With the patterns route (T26-040, #376) Show › Patterns lays
 * `PatternLayer` over the body; the lists and the minimap stay mounted, inert and hidden, so Lines
 * shows the same top row again without a request.
 */
import { elementScroll, useVirtualizer, type VirtualItem } from '@tanstack/react-virtual';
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
  type Ref,
} from 'react';
import type { Api } from '../api/Api';
import type { PatternBaseline } from '../api/types';
import { LOG_LEVELS } from '../data/logFrame';
import { t } from '../i18n/t';
import { useSelection } from '../inspector/host';
import type { InspectorTarget } from '../inspector/types';
import { cx } from '../kit/cx';
import { formatClockMs } from '../i18n/format';
import { useTimeZone } from '../state/timeZone';
import { font, size } from '../styles/tokens';
import { RowEstimates } from './estimates';
import { useListAnnouncer } from '../widgets/lists/announce';
import { expandOf } from './expand';
import type { ContextLines } from './context';
import { matchSequence, type DedupeMode } from './dedupe';
import { DerivedLogList, type DerivedLogListHandle } from './DerivedLogList';
import { lineRowsOf, type LogRow } from './logBuffer';
import { LogToolbar } from './LogToolbar';
import { LogMinimap, type ErrorStep, type LogMinimapHandle } from './LogMinimap';
import { heldSource, sequenceSource } from './minimap';
import {
  NO_LABELS,
  headSentinel,
  logRowMatch,
  logTarget,
  prettyAttr,
  selectingIn,
  tailSentinel,
} from './logRow';
import type { LogPager } from './logPager';
import { PatternLayer } from './PatternLayer';
import type { LogMode, PatternSort } from './patternMode';
import { RowBody, rowArrowKey, treeExtraPx } from './LogTree';
import { useScrollerInput } from './useScrollerInput';
import { useShownList } from './useShownList';
import type { FrameSample } from './useLogScroll';
import {
  DEFAULT_VIEW,
  anchorOf,
  growSlice,
  indexOf,
  layoutOf,
  ordAt,
  restoreOffset,
  sliceAround,
  startOf,
  wantsRecentre,
  type Anchor,
  type Layout,
  type Slice,
  type ViewLimits,
} from './slice';
import styles from './LogStream.module.css';

export { logRowMatch } from './logRow';

export const PREFETCH_ROWS = 2_000;
export const OVERSCAN = 10;

const ROW_PX = size['log-row'];
const SENTINEL_PX = size['log-sentinel'];
/** A monospace column at `font.size.sm`. */
const COLUMN_PX = font.size.sm * font.advance.mono;
const COUNT = new Intl.NumberFormat('en-GB');
const NO_ROWS = matchSequence([], 0);
const noBaselineChange = (): void => undefined;
/** The gutter and timestamp, before any line is mounted to measure. */
const LINE_INSET_PX = 240;
/** Frames the wrapped re-slice re-applies its anchor while rows measure (§4.5 step 4). */
const RESTORE_FRAMES = 10;

export interface LogStreamHandle {
  /** Clamped to the held range; re-slices around `ord`, then aligns it to the top. */
  scrollToOrd(ord: number): void;
  /** Aligns row `i` of the shown list to the top: `scrollToOrd(firstOrd + i)` on the unfiltered
   *  list, the filtered list's `scrollToIndex` while Filter lines narrows it (T26-003). */
  scrollToIndex(i: number): void;
  /** Stub (tests first, #379). */
  scrollBy(dy: number): void;
  /** Stub (tests first, #379). */
  position(): { index: number; offset: number; ord: number | null };
}

/** Why a re-slice wrote `scrollTop` (B.4): `edge`, `extent` and `hard` are §4.5's triggers. */
export type ResliceCause = 'edge' | 'extent' | 'hard' | 'wrap' | 'scrollTo';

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
  /** DEFAULT_VIEW unless a test or the harness narrows it. */
  readonly view?: ViewLimits;
  /** Called after each `scrollTop` write `LogStream` makes (the harness counts them, E6). */
  readonly onScrollWrite?: () => void;
  /** Called when a re-slice decides to write, before its commit (the harness records it, B.4). */
  readonly onReslice?: (cause: ResliceCause, isScrolling: boolean) => void;
  /** 'bound' (default): `wrapLines`; 'row': every wrapped row estimated 20 px (the harness's E7 only). */
  readonly wrapEstimate?: 'bound' | 'row';
  readonly ref?: Ref<LogStreamHandle>;
  /** Stub (tests first, #379). */
  readonly onFrame?: (s: FrameSample) => void;
  /** A row click or Enter/Space on a focused row (T25-005); absent without an Inspector host. */
  readonly onInspect?: (
    t: InspectorTarget,
    source: 'pointer' | 'keyboard',
    returnFocus: HTMLElement | null,
  ) => void;
}

interface Restore {
  readonly anchor: Anchor;
  readonly cause: ResliceCause;
}

interface ViewState {
  readonly pager: LogPager;
  readonly slice: Slice;
  /** Set with a re-slice; its layout effect writes `scrollTop`, then clears it. */
  readonly restore: Restore | null;
}

/** The committed positions the anchor of a wrap change is taken from. */
interface Committed {
  readonly items: readonly { index: number; start: number; end: number }[];
  /** `scrollTop` at that commit: the virtualiser's measurements of the next commit can move it. */
  readonly scrollTop: number;
  readonly slice: Slice;
  readonly layout: Layout;
}

/** A wrapped row's border-box height; never less than one line. */
function measureRow(el: Element, entry: ResizeObserverEntry | undefined): number {
  const box = entry?.borderBoxSize[0];
  const px = box === undefined ? el.getBoundingClientRect().height : box.blockSize;
  return Math.max(ROW_PX, Math.round(px));
}

const sameSlice = (a: Slice, b: Slice): boolean => a.start === b.start && a.end === b.end;

function initialSlice(pager: LogPager, view: ViewLimits): Slice {
  const b = pager.buffer;
  return sliceAround(b.firstOrd, b.firstOrd, b.endOrd, view, () => ROW_PX);
}

/** First and last visible ordinal, clamped into the slice (sentinels map to its edges). */
function visibleOrds(
  range: { startIndex: number; endIndex: number } | null,
  s: Slice,
  l: Layout,
): { a: number; b: number } {
  if (s.end <= s.start || range === null) return { a: s.start, b: s.start };
  const ord = (i: number, edge: number): number => {
    const o = ordAt(i, s, l);
    return o === 'head' ? s.start : o === 'tail' ? s.end - 1 : Math.min(Math.max(o, s.start), edge);
  };
  return { a: ord(range.startIndex, s.end - 1), b: ord(range.endIndex, s.end - 1) };
}

export function LogStream(props: LogStreamProps): JSX.Element | null {
  const {
    pager,
    label,
    wrap,
    rowLabels = NO_LABELS,
    level: levelDisplay = 'tag',
    onWrapChange,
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
    view: limits = DEFAULT_VIEW,
    onScrollWrite,
    onReslice,
    wrapEstimate = 'bound',
    ref,
    onInspect,
  } = props;
  const selection = useSelection();
  /** The ordinal of the focused row: when it unmounts, focus goes to the scroller (T25 §4.2). */
  const focusedOrd = useRef<number | null>(null);
  const state = useSyncExternalStore(pager.subscribe, pager.getState);
  // The pixel bounds are the list's: the rows get them less the room of both sentinels.
  const view = useMemo(
    () => ({
      ...limits,
      maxPx: limits.maxPx - 2 * SENTINEL_PX,
      hardPx: limits.hardPx - 2 * SENTINEL_PX,
    }),
    [limits],
  );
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
  const minimapRef = useRef<LogMinimapHandle | null>(null);
  const derivedRef = useRef<DerivedLogListHandle | null>(null);
  /** The shown list's first visible row (the minimap's box), for Previous and Next error. */
  const shownTopRef = useRef(0);
  /** The held ordinal at the top of the list on screen: a stage change keeps it (T26-020). */
  const topOrdRef = useRef<number | null>(null);
  /** The unfiltered list's own top row (kept while it is hidden under the derived list). */
  const plainTopRef = useRef<number | null>(null);
  /** The rows the derived list lists (its caps applied): the minimap maps those. */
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
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  /** The mounted scroller, as state: its input listeners follow the element (a series result
   *  removes it, a later stream mounts another). */
  const [scrollerEl, setScrollerEl] = useState<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const committedRef = useRef<Committed | null>(null);
  const cancelRestoreRef = useRef<(() => void) | null>(null);
  const [perLine, setPerLine] = useState(80);
  const [touching, setTouching] = useState(false);
  const scrollerCallback = useCallback((el: HTMLDivElement | null) => {
    scrollerRef.current = el;
    setScrollerEl(el);
    // A removed scroller ends any touch on it: no touchend will come.
    if (el === null) setTouching(false);
  }, []);
  /** Rows are measured with wrap, and prettified rows with Prettify JSON (T26-009). */
  const measured = wrap || prettify;
  /** The display the committed positions were laid out for: a change re-anchors (wrap, prettify). */
  const display = `${String(wrap)}|${String(prettify)}`;
  const [displaySeen, setDisplaySeen] = useState(display);
  /** The reader's last scroll direction (per pager), as state: a change runs the load decision
   *  of §4.5 even when nothing scrolls (a wheel at an edge). */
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
  /** The offset of the last programmatic write (LogStream's or the virtualiser's): its scroll
   *  event is not the reader's. */
  const programmaticRef = useRef<number | null>(null);

  // A new pager starts at its first row (§4.5).
  const [vs, setVs] = useState<ViewState>(() => ({
    pager,
    slice: initialSlice(pager, view),
    restore: null,
  }));
  let current = vs;
  if (vs.pager !== pager) {
    current = { pager, slice: initialSlice(pager, view), restore: null };
    setVs(current);
  }
  const slice = current.slice;
  const layout = layoutOf(slice, state.firstOrd, state.endOrd, state.atStart);

  // A row's estimate is kept once made, so a row evicted while the list scrolls keeps its last
  // known height as a placeholder and nothing below it moves (§3.5); it is dropped once the row is
  // neither held nor in the slice (the effect below).
  const estimates = useMemo(
    () => new RowEstimates(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new cache whenever the estimate rule changes
    [buffer, wrap, prettify, wrapEstimate, perLine],
  );
  /** The pager's open rows (T26-007), shared with the filtered list; a change re-renders. */
  const expand = expandOf(pager);
  useSyncExternalStore(expand.subscribe, expand.getVersion);
  const estimateOrd = useCallback(
    (ord: number): number => {
      // An open row without wrap is exactly its tree's height, never measured (T26-007).
      // (Called for every row of the slice: a Map lookup before any row is read.)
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
      const px = ROW_PX * lineRowsOf(row, pretty, true, perLine) + treeExtraPx(expand, pager, row);
      estimates.set(ord, px);
      return px;
    },
    [buffer, wrap, prettify, wrapEstimate, perLine, estimates, expand, pager],
  );
  const getItemKey = useCallback(
    (i: number): number | string => ordAt(i, slice, layout),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the layout is a function of these
    [slice.start, slice.end, layout.head, layout.tail],
  );
  const estimateSize = useCallback(
    (i: number): number => {
      const o = getItemKey(i);
      return typeof o === 'number' ? estimateOrd(o) : SENTINEL_PX;
    },
    [getItemKey, estimateOrd],
  );

  // eslint-disable-next-line react-hooks/incompatible-library -- the build has no React Compiler; nothing memoises the virtualiser's functions
  const virtualizer = useVirtualizer({
    count: layout.count,
    getScrollElement: () => scrollerRef.current,
    estimateSize,
    getItemKey,
    overscan: OVERSCAN,
    anchorTo: 'start',
    followOnAppend: false,
    isScrollingResetDelay: 150,
    measureElement: measureRow,
    scrollToFn: (offset, options, instance) => {
      programmaticRef.current = offset + (options.adjustments ?? 0);
      elementScroll(offset, options, instance);
    },
  });
  const items: VirtualItem[] = virtualizer.getVirtualItems();
  const totalPx = virtualizer.getTotalSize();
  const sentinelsPx = (layout.head ? SENTINEL_PX : 0) + (layout.tail ? SENTINEL_PX : 0);
  /** The slice's rows only: what `maxPx` and `hardPx` bound. */
  const extentPx = totalPx - sentinelsPx;
  const isScrolling = virtualizer.isScrolling;
  const range = virtualizer.range;
  const rangeStart = range?.startIndex ?? -1;
  const rangeEnd = range?.endIndex ?? -1;

  const heightOf = (ord: number): number =>
    measured ? (virtualizer.itemSizeCache.get(ord) ?? estimateOrd(ord)) : estimateOrd(ord);

  // A row opened or closed (here, in the filtered list, or by EXPAND_MAX): its new height. Without
  // wrap it is set, exact, and never measured; with wrap (or a prettified row) a mounted row is
  // measured as it changes, and another gets its estimate.
  const onTreeChange = useRef<(changed: readonly number[]) => void>(() => undefined);
  useLayoutEffect(() => {
    onTreeChange.current = (changed) => {
      for (const ord of changed) {
        estimates.delete(ord);
        const i = indexOf(ord, slice, layout);
        if (i === null) continue;
        const mounted = listRef.current?.querySelector(`[data-log-row][data-ord="${String(ord)}"]`);
        if (mounted != null && (wrap || mounted.hasAttribute('data-pretty'))) continue;
        virtualizer.resizeItem(i, estimateOrd(ord));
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

  const write = (scroller: HTMLElement, top: number): void => {
    scroller.scrollTop = top;
    programmaticRef.current = scroller.scrollTop;
    onScrollWrite?.();
  };

  /** §4.5 re-slice: steps 1–3 (step 3's write is the layout effect below). */
  const reslice = (cause: ResliceCause, anchor?: Anchor): void => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    const a =
      anchor ?? anchorOf(items, scroller.scrollTop, slice, layout, state.firstOrd, state.endOrd);
    const next = sliceAround(a.ord, state.firstOrd, state.endOrd, view, heightOf);
    const forced = cause === 'wrap' || cause === 'scrollTo';
    if (!forced && sameSlice(next, slice) && extentPx <= view.maxPx) return;
    onReslice?.(cause, isScrolling || touching);
    // Until the virtualiser has seen the restored offset, the anchor's rows are what is shown.
    const rows = Math.ceil(scroller.clientHeight / ROW_PX);
    pager.protect({ from: a.ord - OVERSCAN, to: a.ord + rows + OVERSCAN + 1 });
    const restore = { anchor: a, cause };
    // A re-slice decided in an effect applies only to the state it was decided on; an explicit
    // one (scrollToOrd, wrap) always applies.
    setVs((v) =>
      forced || (v.pager === pager && sameSlice(v.slice, slice) && v.restore === null)
        ? { pager, slice: next, restore }
        : v,
    );
  };

  // Only held rows and the slice's rows (placeholders included) are ever estimated or anchored to:
  // every other estimate goes, so the cache is bounded by the buffer and the slice.
  useEffect(() => {
    estimates.retain(Math.min(state.firstOrd, slice.start), Math.max(state.endOrd, slice.end));
  }, [estimates, state.firstOrd, state.endOrd, slice.start, slice.end]);

  // The columns per line (§3.7 estimateSize): the scroller's width less the first mounted line's
  // inset in its row (the gutter and the timestamp), the same with or without wrap (an unwrapped
  // row is as wide as its line), so a wrap change starts from the right estimate.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const line = listRef.current?.querySelector<HTMLElement>('[data-log-line]');
    const inset =
      line !== null && line !== undefined && line.offsetLeft > 0 ? line.offsetLeft : LINE_INSET_PX;
    const width = (scroller?.clientWidth ?? 0) - inset;
    const next = Math.max(1, Math.floor(width / COLUMN_PX));
    if (next !== perLine) {
      setPerLine(next);
      if (wrap) virtualizer.measure();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when wrap or the mounted rows change
  }, [wrap, perLine, rangeStart, rangeEnd]);

  // A wrap or prettify change: the anchor of the committed positions, every measurement dropped, a
  // re-slice.
  useLayoutEffect(() => {
    if (display === displaySeen) return;
    setDisplaySeen(display);
    const scroller = scrollerRef.current;
    const c = committedRef.current;
    if (scroller === null || c === null) return;
    const a = anchorOf(c.items, c.scrollTop, c.slice, c.layout, state.firstOrd, state.endOrd);
    virtualizer.measure();
    reslice('wrap', a);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs on a wrap or prettify change only
  }, [display, displaySeen]);

  // Rows and the list's height through CSSOM (T08-023); the committed positions are kept.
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
      if (el.dataset['placeholder'] !== undefined) el.style.height = `${String(it.size)}px`;
      else {
        // An open unwrapped row's exact height (T26-007); every other row keeps its CSS height
        // (a prettified row is measured). Written only when it changes: every commit of a scroll
        // runs this for every row.
        const exact =
          !wrap && el.dataset['open'] !== undefined && el.dataset['pretty'] === undefined;
        const h = exact ? `${String(it.size)}px` : '';
        if (el.style.height !== h) el.style.height = h;
      }
    }
    committedRef.current = {
      items: items.map((it) => ({ index: it.index, start: it.start, end: it.end })),
      scrollTop: scrollerRef.current?.scrollTop ?? 0,
      slice,
      layout,
    };
  });

  // §4.5 step 3 (and step 4 with wrap): restore the anchor after the re-slice's commit.
  useLayoutEffect(() => {
    const r = current.restore;
    const scroller = scrollerRef.current;
    if (r === null || scroller === null) return;
    const maxScroll = (): number => virtualizer.getTotalSize() - scroller.clientHeight;
    // Step 3: the virtualiser's offsets after the commit.
    const target = (): number => {
      virtualizer.getVirtualItems();
      const measured = (i: number): number | undefined => virtualizer.measurementsCache[i]?.start;
      return restoreOffset(
        r.anchor,
        (i) => startOf(i, measured, slice, layout, heightOf, SENTINEL_PX),
        slice,
        layout,
        maxScroll(),
      );
    };
    // Step 4 (wrap): from the laid-out rows, since rows measured before the virtualiser saw the
    // write moved them without a correction. The mounted row nearest the anchor, plus the heights
    // between; `exact` once the anchor row itself is mounted.
    const laidOut = (): { px: number; exact: boolean } => {
      virtualizer.getVirtualItems();
      const list = listRef.current;
      const a = r.anchor.ord;
      let best: { ord: number; top: number } | null = null;
      if (list !== null) {
        const listTop = list.getBoundingClientRect().top;
        for (const el of list.querySelectorAll<HTMLElement>('[data-ord]')) {
          const o = Number(el.dataset['ord']);
          if (best === null || Math.abs(o - a) < Math.abs(best.ord - a)) {
            best = { ord: o, top: el.getBoundingClientRect().top - listTop };
          }
        }
      }
      if (best === null || a < slice.start || a >= slice.end) {
        return { px: target(), exact: false };
      }
      let start = best.top;
      for (let o = best.ord; o < a; o += 1) start += heightOf(o);
      for (let o = a; o < best.ord; o += 1) start -= heightOf(o);
      const px = Math.min(Math.max(start + r.anchor.offsetPx, 0), Math.max(0, maxScroll()));
      return { px, exact: best.ord === a };
    };
    let last = target();
    write(scroller, last);
    setVs((v) => (v.restore === r ? { ...v, restore: null } : v));
    cancelRestoreRef.current?.();
    if (!measured) return;
    let frames = 0;
    let raf = 0;
    const stop = () => {
      cancelAnimationFrame(raf);
      for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) {
        scroller.removeEventListener(type, stop);
      }
      if (cancelRestoreRef.current === stop) cancelRestoreRef.current = null;
    };
    const tick = () => {
      const next = laidOut();
      frames += 1;
      if ((next.exact && Math.abs(next.px - last) < 1) || frames >= RESTORE_FRAMES) {
        stop();
        return;
      }
      last = next.px;
      if (Math.abs(next.px - scroller.scrollTop) >= 1) write(scroller, next.px);
      raf = requestAnimationFrame(tick);
    };
    for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) {
      scroller.addEventListener(type, stop, { passive: true });
    }
    cancelRestoreRef.current = stop;
    raf = requestAnimationFrame(tick);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when a re-slice sets a restore
  }, [current.restore]);

  useEffect(
    () => () => {
      cancelRestoreRef.current?.();
    },
    [],
  );

  // A new pager: back to the top.
  const pagerSeen = useRef(pager);
  useLayoutEffect(() => {
    if (pagerSeen.current === pager) return;
    pagerSeen.current = pager;
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    write(scroller, 0);
  });

  // The reader's scroll direction and whether a touch is down (§4.5), on the mounted scroller.
  useScrollerInput(scrollerEl, programmaticRef, setDirection, setTouching);

  // After a render whose visible range or state changed: protect, grow, load, re-slice (§4.5).
  useEffect(() => {
    // While the derived list is shown, the hidden list neither loads nor re-slices (#288).
    // Nor while Patterns lies over both (T26-052: switching rebuilds neither list).
    if (state.phase !== 'streams' || current.restore !== null || derived || patterns) return;
    // Until the virtualiser has seen the scroller's offset (a write's scroll event is async), its
    // items describe another position than `scrollTop`: wait for the scroll event's render.
    const scroller = scrollerRef.current;
    const seen = virtualizer.scrollOffset;
    if (scroller === null || seen === null || Math.abs(seen - scroller.scrollTop) > 1) return;
    const { a, b } = visibleOrds(range, slice, layout);
    pager.protect({ from: a - OVERSCAN, to: b + OVERSCAN + 1 });
    const dir = direction;
    if (layout.tail && state.endOrd - b <= prefetchRows && dir !== 'up') void pager.loadTail();
    if (layout.head && a - state.firstOrd <= prefetchRows && dir === 'up') {
      void pager.loadHead();
    }
    const scrolling = isScrolling || touching;
    if (scrolling) {
      if (extentPx > view.hardPx) {
        reslice('hard');
        return;
      }
    } else if (wantsRecentre(slice, a, b, state.firstOrd, state.endOrd, extentPx, view)) {
      const edge = wantsRecentre(slice, a, b, state.firstOrd, state.endOrd, 0, view);
      reslice(edge ? 'edge' : 'extent');
      return;
    }
    // growSlice is the while-scrolling rule (cap + margin); at rest the slice grows to cap only,
    // else wantsRecentre's `s.end − s.start > cap` would re-slice it back after every growth.
    const grown = growSlice(
      slice,
      state.endOrd,
      scrolling ? view : { ...view, margin: 0 },
      extentPx,
      heightOf,
    );
    if (!sameSlice(grown, slice)) {
      setVs((v) =>
        v.pager === pager && sameSlice(v.slice, slice) && v.restore === null
          ? { pager, slice: grown, restore: null }
          : v,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- §4.5: runs when the visible range, the state or the extent changes
  }, [
    rangeStart,
    rangeEnd,
    state,
    slice,
    isScrolling,
    touching,
    extentPx,
    current.restore,
    direction,
    derived,
    patterns,
  ]);

  const scrollToOrd = (ord: number): void => {
    const b = pager.buffer;
    if (b.endOrd <= b.firstOrd) return;
    const o = Math.min(Math.max(Math.round(ord), b.firstOrd), b.endOrd - 1);
    const scroller = scrollerRef.current;
    if (scroller !== null) {
      const at = anchorOf(items, scroller.scrollTop, slice, layout, state.firstOrd, state.endOrd);
      if (o !== at.ord) setDirection(o < at.ord ? 'up' : 'down');
    }
    reslice('scrollTo', { ord: o, offsetPx: 0 });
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
  });

  useImperativeHandle(ref, () => ({
    scrollToOrd,
    scrollToIndex,
    scrollBy: () => undefined,
    position: () => ({ index: NaN, offset: NaN, ord: null }),
  }));

  // The minimap's box over the unfiltered list's visible rows, in this render's commit (scrolling
  // moves only the box, T26-005); the derived list places it from its own commit.
  useLayoutEffect(() => {
    if (derived) return;
    const n = state.endOrd - state.firstOrd;
    if (range === null || n <= 0) {
      shownTopRef.current = 0;
      plainTopRef.current = null;
      minimapRef.current?.place(0, 0);
      return;
    }
    const { a, b } = visibleOrds(range, slice, layout);
    const top = Math.min(Math.max(a - state.firstOrd, 0), n - 1);
    const end = Math.min(Math.max(b - state.firstOrd, top), n - 1);
    shownTopRef.current = top;
    topOrdRef.current = state.firstOrd + top;
    plainTopRef.current = state.firstOrd + top;
    minimapRef.current?.place(top, end - top + 1);
  });

  /** The latest jump and step handlers, behind stable callbacks: the memoised minimap re-renders
   *  only when the shown list changes. */
  const minimapActs = useRef<{
    scrollToIndex: (i: number) => void;
    step: (dir: 1 | -1, step: ErrorStep | null) => void;
  }>({ scrollToIndex, step: () => undefined });
  useLayoutEffect(() => {
    minimapActs.current = {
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
    };
  });
  const onMinimapJump = useCallback((i: number) => {
    minimapActs.current.scrollToIndex(i);
  }, []);
  const onMinimapStep = useCallback((dir: 1 | -1, step: ErrorStep | null) => {
    minimapActs.current.step(dir, step);
  }, []);
  const onMinimapPress = useCallback(() => {
    // A pointer press stops the wrap re-anchor (§4.5 step 4).
    cancelRestoreRef.current?.();
  }, []);
  const onDerivedView = useCallback(
    (top: number, visible: number, topOrd: number | null) => {
      if (!derived) return;
      shownTopRef.current = top;
      topOrdRef.current = topOrd;
      minimapRef.current?.place(top, visible);
    },
    [derived],
  );

  // The focused row unmounted (scrolled out, evicted): focus goes to the scroller.
  useLayoutEffect(() => {
    const o = focusedOrd.current;
    if (o === null) return;
    if (listRef.current?.querySelector(`[data-ord="${String(o)}"]`) != null) return;
    focusedOrd.current = null;
    const a = document.activeElement;
    if (a === null || a === document.body) scrollerRef.current?.focus();
  });

  /** Keyboard row navigation (T25 §4.2): ↑/↓ by one mounted row; → and ← open and close a
   *  structured row (T26-008); Enter or Space inspects, with an Inspector host. */
  const onRowKey = (e: ReactKeyboardEvent<HTMLDivElement>, row: LogRow): void => {
    if (e.target !== e.currentTarget) return;
    if (rowArrowKey(e, expand, pager, row)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next = listRef.current?.querySelector<HTMLElement>(
        `[data-ord="${String(row.ord + step)}"][data-log-row]`,
      );
      e.preventDefault();
      next?.focus();
      return;
    }
    if (onInspect !== undefined && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      e.stopPropagation();
      onInspect(logTarget(row), 'keyboard', e.currentTarget);
    }
  };

  /** Enter on the scroller focuses the first visible row (rows are focusable with or without an
   *  Inspector host, T26-008). */
  const onScrollerKey = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'Enter' || e.target !== e.currentTarget) return;
    const scroller = e.currentTarget;
    const top = scroller.getBoundingClientRect().top;
    const rowsNow = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-log-row]') ?? [])];
    const first = rowsNow.find((r) => r.getBoundingClientRect().bottom > top) ?? rowsNow[0];
    if (first === undefined) return;
    e.preventDefault();
    first.focus();
  };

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

  if (state.phase === 'series') return null;

  const total = state.total;
  const loaded = (key: string): boolean => buffer.hasStream(key);
  const rows = items.map((it) => {
    const o = ordAt(it.index, slice, layout);
    if (o === 'head' || o === 'tail') {
      return (
        <div key={o} data-index={it.index} className={cx(styles['sentinel'])} role="listitem">
          {o === 'head' ? headSentinel(pager, state, onRerun) : tailSentinel(pager, state, onRerun)}
        </div>
      );
    }
    const row = buffer.rowAt(o);
    if (row === null) {
      return (
        <div
          key={o}
          data-index={it.index}
          data-ord={o}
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
        aria-posinset={o + 1}
        aria-setsize={total ?? -1}
        {...{
          // Rows are focusable whether or not an Inspector host is present (T26-008).
          tabIndex: -1,
          onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => {
            onRowKey(e, row);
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
        />
      </div>
    );
  });

  return (
    <div className={cx(styles['root'])} data-wrap={wrap ? 'true' : 'false'} data-log-stream="">
      <LogToolbar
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
        wrap={wrap}
        onWrapChange={onWrapChange}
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
            ref={scrollerCallback}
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
              data-slice-start={slice.start}
            >
              {rows}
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
              prettify={prettify}
              perLine={perLine}
              tz={tz}
              selection={selection}
              onRerun={onRerun}
              level={levelDisplay}
              rowLabels={rowLabels}
              onView={onDerivedView}
              onShown={setDerivedShown}
              ref={derivedRef}
              {...(onInspect === undefined ? {} : { onInspect })}
            />
          )}
        </div>
        {minimap && (
          <LogMinimap
            ref={minimapRef}
            source={minimapSource}
            onJump={onMinimapJump}
            onPress={onMinimapPress}
            onErrorStep={onMinimapStep}
            fadeIn={minimapFade}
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
          />
        )}
      </div>
      <span className={cx(styles['srOnly'])} aria-live="polite" data-log-filter-live="">
        {filterLive}
      </span>
    </div>
  );
}
