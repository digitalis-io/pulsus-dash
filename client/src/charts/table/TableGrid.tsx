/**
 * The table's DOM grid (T22-026, T08; #414): `role="grid"` with every row and column counted, a
 * sticky header and the rows virtualised by `@tanstack/react-virtual` (28 px, 24 px compact,
 * overscan 10). One cell holds the focus (a roving tab stop); `gridKeys` decides each key.
 *
 * - **Header.** A click on the name sorts (asc → desc → none; Shift adds a key); the menu
 *   (its button, or Enter on the header) sorts, filters, hides, freezes and moves, and where the
 *   table is edited renames the column and sets its unit, decimals and value mappings (`formatEditor`); a filtered
 *   column shows a funnel; Alt+Shift+←/→ moves the column; a header drags onto another.
 * - **Resize.** A 4 px `role="separator"` per column: drag, ±8 px by arrow, ±32 px with Shift,
 *   a double click fits the header and the shown rows (at most 480 px).
 * - **Frozen.** The first `frozen` shown columns are sticky.
 * - **Rows.** A click or Enter picks the row; Shift+click or Shift+↑/↓ selects a range,
 *   Ctrl/Cmd+click toggles one row; Ctrl/Cmd+C copies the selected rows (or the focused cell) as
 *   TSV. Rows matching the page selection get the `selection` background and a 2 px leading bar;
 *   the others are not dimmed.
 *
 * Positions and widths are set through CSSOM (no inline styles: CSP style-src, T01-010).
 */
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import {
  forwardRef,
  memo,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from 'react';
import { MenuTrigger } from 'react-aria-components';
import { TABLE_LIMITS } from '../../boards/options';
import { tp } from '../../boards/t';
import type { TimeWindow } from '../../engine/api';
import type { Selection } from '../../inspector/types';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem, MenuSection } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { Tooltip } from '../../kit/Tooltip';
import { size, space } from '../../styles/tokens';
import { StateEncoding, stateRampClass } from '../../theme/stateEncoding';
import { cellNumber, type TableField, type TableModel } from '../../vis/table/model';
import { cellContent, rowTint } from '../../vis/table/cells';
import {
  cycleSort,
  dropColumn,
  setFilter,
  setFrozen,
  setHidden,
  setWidth,
  visibleColumns,
  type ColumnState,
  type TableState,
} from '../../vis/table/tableState';
import type { View } from '../../vis/table/view';
import type { CellRenderer } from './cells';
import { FilterPopover } from './FilterPopover';
import { gridKey, separatorKey, type GridPos } from './gridKeys';
import styles from './TablePanel.module.css';

const ROW_PX = size['table-row'];
const COMPACT_PX = size['table-row'] - space['1'];
const OVERSCAN = 10;
/** A double click's fit is at most this wide (T22-026). */
const FIT_MAX = 480;
const MIN_WIDTH = TABLE_LIMITS.minWidth;
/** The default widths by type, before a resize. */
const DEFAULT_TEXT = 160;
const DEFAULT_NUMBER = 128;
const px = (n: number): string => `${String(n)}px`;
/** A column's grid track: a width the user set is kept; the others share the room left over. */
const track = (s: Shown): string =>
  s.col.width === null ? `minmax(${px(s.width)}, ${String(s.width)}fr)` : px(s.width);

export interface TableGridHandle {
  /** Focuses (and scrolls to) the row at `index` of the view's order, in its first column. */
  focusRow(index: number): void;
}

/** What a header's menu asks the editor of its column for. */
export type FormatPart = 'displayName' | 'unit' | 'decimals' | 'mappings';
/** The editor of a column's name and format, at its header; null for a column without one. */
export type ColumnEditor = (p: {
  readonly field: TableField;
  readonly part: FormatPart;
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly onClose: () => void;
}) => JSX.Element | null;

export interface TableGridProps {
  readonly model: TableModel;
  readonly view: View;
  /** The filters aren't in `view` yet. */
  readonly isFiltering: boolean;
  readonly state: TableState;
  readonly onState: (s: TableState) => void;
  readonly title: string;
  readonly timeZone: string;
  readonly window: TimeWindow | null;
  readonly density: 'comfortable' | 'compact';
  readonly selection: Selection | null;
  readonly renderCell: CellRenderer;
  readonly onPick?: (row: number, source: 'pointer' | 'keyboard', el: HTMLElement) => void;
  readonly onSelectRows?: (rows: readonly number[]) => void;
  readonly onCopy: (rows: readonly number[]) => void;
  readonly onMoveColumn: (field: string, by: -1 | 1) => void;
  /** Shift+T (T22-011): the table view's key, on a panel that is its own table. */
  readonly onOwnTable?: () => void;
  /** Where the table is edited: the menu has Rename, Unit and Decimals, which open it (#888). */
  readonly formatEditor?: ColumnEditor;
}

interface Shown {
  readonly col: ColumnState;
  readonly field: TableField;
  readonly width: number;
}

function defaultWidth(f: TableField): number {
  // A date is as long as a name.
  if ((f.format?.date ?? null) !== null) return DEFAULT_TEXT;
  return f.type === 'number' || f.type === 'time' ? DEFAULT_NUMBER : DEFAULT_TEXT;
}

/** Whether model row `r` matches the page selection: a key or a member, or a time row's instant. */
function matches(m: TableModel, r: number, sel: Selection | null): boolean {
  if (sel === null) return false;
  const key = m.keys[r] ?? '';
  if (key.startsWith('t:')) {
    if (sel.fromMs === null || sel.toMs === null) return false;
    const at = cellNumber(m, 'Time', r);
    return at >= sel.fromMs && at < sel.toMs;
  }
  if (sel.keys.length === 0) return false;
  const keys = new Set(sel.keys);
  if (keys.has(key)) return true;
  return (m.members[r] ?? []).some((k) => keys.has(k));
}

/**
 * One body row, memoised: a scroll mounts the rows that come into view and leaves the others as
 * they are. The focused column is −1 on every row but the focused one.
 */
const BodyRow = memo(function BodyRow({
  model,
  row,
  at,
  shown,
  focusCol,
  selected,
  picked,
  frozen,
  renderCell,
  timeZone,
  window,
  onClick,
}: {
  model: TableModel;
  row: number;
  at: number;
  shown: readonly Shown[];
  focusCol: number;
  selected: boolean;
  picked: boolean;
  frozen: number;
  renderCell: CellRenderer;
  timeZone: string;
  window: TimeWindow | null;
  onClick: (e: MouseEvent<HTMLElement>, at: number) => void;
}): JSX.Element {
  const fill = rowTint(
    model,
    shown.map((s) => ({ field: s.field, cell: s.col.cell })),
    row,
  );
  return (
    // A row's keys are the grid's (Enter, Shift+↑/↓); the click is the pointer's pick.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus
    <div
      role="row"
      aria-rowindex={at + 2}
      aria-selected={selected}
      data-index={at}
      data-row-key={model.keys[row]}
      className={cx(styles['row'], styles['bodyRow'], picked ? styles['picked'] : undefined)}
      onClick={(e) => {
        onClick(e, at);
      }}
    >
      {shown.map((s, col) => {
        const c = cellContent(model, s.field, row, s.col.cell, s.col.align, { timeZone, window });
        // T22-025 `colorBackground`: the cell's own fill, else its row's.
        const tint = (c.kind === 'text' ? c.tint : null) ?? fill;
        return (
          <div
            key={s.col.field}
            role="gridcell"
            aria-colindex={col + 1}
            tabIndex={focusCol === col ? 0 : -1}
            data-cell=""
            data-row={at}
            data-col={col}
            {...(tint === null ? {} : { 'data-tint': tint.state, 'data-tint-mode': tint.mode })}
            className={cx(
              styles['cell'],
              styles[c.align],
              c.kind === 'text' && c.numeric ? styles['numeric'] : undefined,
              col < frozen ? styles[`frozen${String(col)}`] : undefined,
              tint === null ? undefined : styles['tint'],
              tint === null ? undefined : StateEncoding[tint.state].className,
              tint?.mode === 'gradient' ? styles['tintGradient'] : undefined,
              tint?.mode === 'gradient' ? stateRampClass(tint.state) : undefined,
            )}
          >
            <span className={cx(styles['cellText'])} data-text="">
              {renderCell(c)}
            </span>
          </div>
        );
      })}
    </div>
  );
});

/** Whether the column's values, and so its header, sit at the end: its alignment, else a number. */
const isEnd = (s: Shown): boolean =>
  s.col.align === 'right' || (s.col.align === 'auto' && s.field.type === 'number');

interface GridBodyHandle {
  scrollToIndex(i: number): void;
}

/**
 * The virtualised rows (overscan 10), the only part of the grid a scroll renders again. The
 * focused row stays mounted when it is scrolled away; `onLayout` tells the grid each commit, so
 * a focus waiting for its row takes it once the row is there.
 */
const GridBody = memo(
  forwardRef<
    GridBodyHandle,
    {
      /** The grid, the scroll element: state, so the body renders again once it is mounted. */
      scrollEl: HTMLDivElement | null;
      rowPx: number;
      view: View;
      model: TableModel;
      shown: readonly Shown[];
      focus: GridPos;
      selection: Selection | null;
      picked: readonly number[];
      frozen: number;
      renderCell: CellRenderer;
      timeZone: string;
      window: TimeWindow | null;
      onClick: (e: MouseEvent<HTMLElement>, at: number) => void;
      onLayout: () => void;
    }
  >(function GridBody(
    {
      scrollEl,
      rowPx,
      view,
      model,
      shown,
      focus,
      selection,
      picked,
      frozen,
      renderCell,
      timeZone,
      window,
      onClick,
      onLayout,
    },
    ref,
  ): JSX.Element {
    const bodyRef = useRef<HTMLDivElement>(null);
    const n = view.order.length;
    const focusRow = focus.row;
    const rangeExtractor = useCallback(
      (range: Range): number[] => {
        const out = defaultRangeExtractor(range);
        if (focusRow < 0 || out.includes(focusRow)) return out;
        return [...out, focusRow].sort((a, b) => a - b);
      },
      [focusRow],
    );
    const virtualizer = useVirtualizer({
      count: n,
      getScrollElement: () => scrollEl,
      estimateSize: () => rowPx,
      overscan: OVERSCAN,
      rangeExtractor,
      scrollMargin: rowPx,
      scrollPaddingStart: rowPx,
    });
    useImperativeHandle(ref, () => ({
      scrollToIndex(i: number) {
        virtualizer.scrollToIndex(i, { align: 'auto' });
      },
    }));
    const items = virtualizer.getVirtualItems();
    const totalPx = virtualizer.getTotalSize();
    useLayoutEffect(() => {
      const body = bodyRef.current;
      if (body === null) return;
      body.style.height = px(totalPx);
      const byIndex = new Map(items.map((it) => [it.index, it]));
      for (const el of body.children) {
        if (!(el instanceof HTMLElement)) continue;
        const it = byIndex.get(Number(el.dataset['index']));
        if (it !== undefined) el.style.transform = `translateY(${px(it.start - rowPx)})`;
      }
      onLayout();
    });
    return (
      <div ref={bodyRef} role="rowgroup" className={cx(styles['body'])}>
        {items.map((it) => {
          const at = it.index;
          const row = view.order[at] ?? 0;
          return (
            <BodyRow
              key={model.keys[row] ?? at}
              model={model}
              row={row}
              at={at}
              shown={shown}
              focusCol={focus.row === at ? focus.col : -1}
              selected={matches(model, row, selection)}
              picked={picked.includes(row)}
              frozen={frozen}
              renderCell={renderCell}
              timeZone={timeZone}
              window={window}
              onClick={onClick}
            />
          );
        })}
      </div>
    );
  }),
);

export const TableGrid = forwardRef<TableGridHandle, TableGridProps>(function TableGrid(
  {
    model,
    view,
    isFiltering,
    state,
    onState,
    title,
    timeZone,
    window,
    density,
    selection,
    renderCell,
    onPick,
    onSelectRows,
    onCopy,
    onMoveColumn,
    onOwnTable,
    formatEditor,
  },
  ref,
): JSX.Element {
  const gridRef = useRef<HTMLDivElement>(null);
  const rowPx = density === 'compact' ? COMPACT_PX : ROW_PX;
  const shown: Shown[] = useMemo(() => {
    const byId = new Map(model.fields.map((f) => [f.id, f]));
    return visibleColumns(state).flatMap((col) => {
      const field = byId.get(col.field);
      return field === undefined ? [] : [{ col, field, width: col.width ?? defaultWidth(field) }];
    });
  }, [model, state]);
  const n = view.order.length;
  const cols = shown.length;
  // The focused cell, kept in range of the shown rows and columns.
  const [focusRaw, setFocusRaw] = useState<GridPos>({ row: -1, col: 0 });
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const gridCallback = useCallback((el: HTMLDivElement | null) => {
    gridRef.current = el;
    setScrollEl(el);
  }, []);
  const wantRef = useRef(false);
  const focusRow = Math.min(focusRaw.row, n - 1);
  const focusCol = Math.max(0, Math.min(focusRaw.col, cols - 1));
  const focus: GridPos = useMemo(() => ({ row: focusRow, col: focusCol }), [focusRow, focusCol]);
  const [wantFocus, setWantFocus] = useState(false);
  useLayoutEffect(() => {
    wantRef.current = wantFocus;
  });
  const [menuCol, setMenuCol] = useState<number | null>(null);
  const [filterCol, setFilterCol] = useState<number | null>(null);
  const [format, setFormat] = useState<{ field: string; part: FormatPart } | null>(null);
  const [dropAt, setDropAt] = useState<{ col: number; after: boolean } | null>(null);
  const drag = useRef<string | null>(null);
  // The local row selection (model rows) and the range anchor (a position in the order).
  const [picked, setPicked] = useState<readonly number[]>([]);
  const anchor = useRef<number | null>(null);
  const headerRefs = useRef(new Map<number, HTMLDivElement>());
  /** A popover opens on the header next: the menu gives it no focus back. */
  const opening = useRef(false);

  // The body (its virtualiser) scrolls; the header does not render again on a scroll.
  const body = useRef<GridBodyHandle>(null);
  const [mounted, setMounted] = useState(0);
  const onBodyLayout = useCallback(() => {
    // Only a focus waiting for its row needs another try.
    if (wantRef.current) setMounted((k) => k + 1);
  }, []);

  // Widths, frozen offsets and row positions through CSSOM.
  const template = shown.map(track).join(' ');
  const totalWidth = shown.reduce((a, s) => a + s.width, 0);
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (grid === null) return;
    grid.style.setProperty('--table-template', template);
    grid.style.setProperty('--table-width', px(totalWidth));
    grid.style.setProperty('--table-row', px(rowPx));
    let left = 0;
    for (let i = 0; i < 3; i++) {
      grid.style.setProperty(`--table-left-${String(i)}`, px(left));
      left += shown[i]?.width ?? 0;
    }
  }, [template, totalWidth, rowPx, shown]);
  // The focused cell takes the DOM focus once it is mounted, after a key or a chip press.
  useLayoutEffect(() => {
    if (!wantFocus) return;
    const grid = gridRef.current;
    const el =
      focus.row < 0
        ? headerRefs.current.get(focus.col)
        : grid?.querySelector<HTMLElement>(
            `[data-row="${String(focus.row)}"][data-col="${String(focus.col)}"]`,
          );
    if (el !== null && el !== undefined) {
      el.focus({ preventScroll: true });
      setWantFocus(false);
    }
  }, [wantFocus, focus.row, focus.col, mounted]);

  const moveTo = (to: GridPos): void => {
    setFocusRaw(to);
    setWantFocus(true);
    if (to.row >= 0) body.current?.scrollToIndex(to.row);
  };

  useImperativeHandle(ref, () => ({
    focusRow(index: number) {
      moveTo({ row: index, col: 0 });
    },
  }));

  const select = (rows: readonly number[]): void => {
    setPicked(rows);
    onSelectRows?.(rows);
  };
  /** The model rows from order position `a` to `b`, in order. */
  const range = (a: number, b: number): number[] => {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return Array.from(view.order.subarray(lo, hi + 1));
  };
  const pick = (at: number, source: 'pointer' | 'keyboard', el: HTMLElement): void => {
    const row = view.order[at];
    if (row === undefined) return;
    anchor.current = at;
    setPicked([row]);
    onPick?.(row, source, el);
  };

  const sortBy = (field: string, add: boolean): void => {
    onState({ ...state, sort: cycleSort(state.sort, field, add) });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement;
    // Only the cells' own keys: a header's buttons, a separator and a link keep theirs.
    if (target.dataset['cell'] === undefined) return;
    if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'T' || e.key === 't')) {
      e.preventDefault();
      onOwnTable?.();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
      e.preventDefault();
      const row = focus.row >= 0 ? view.order[focus.row] : undefined;
      onCopy(picked.length > 0 ? picked : row === undefined ? [] : [row]);
      return;
    }
    const page = Math.max(1, Math.floor((gridRef.current?.clientHeight ?? 0) / rowPx) - 1);
    const a = gridKey(e, focus, { rows: n, cols, page });
    if (a === null) return;
    e.preventDefault();
    switch (a.kind) {
      case 'move':
        if (a.extend && a.to.row >= 0) {
          anchor.current ??= focus.row;
          select(range(anchor.current, a.to.row));
        } else if (!a.extend) {
          anchor.current = a.to.row >= 0 ? a.to.row : anchor.current;
        }
        moveTo(a.to);
        return;
      case 'pick':
        pick(a.row, 'keyboard', target);
        return;
      case 'menu':
        setMenuCol(a.col);
        return;
      case 'moveColumn': {
        const s = shown[a.col];
        if (s === undefined) return;
        onMoveColumn(s.col.field, a.by);
        moveTo({ row: -1, col: a.col + a.by });
        return;
      }
    }
  };

  const onRowClick = (e: MouseEvent<HTMLElement>, at: number): void => {
    if ((e.target as HTMLElement).closest('a') !== null) return;
    const row = view.order[at];
    if (row === undefined) return;
    setFocusRaw({ row: at, col: focus.col });
    if (e.shiftKey) {
      anchor.current ??= at;
      select(range(anchor.current, at));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      anchor.current = at;
      select(picked.includes(row) ? picked.filter((r) => r !== row) : [...picked, row]);
      return;
    }
    pick(at, 'pointer', e.currentTarget);
  };

  // The rows are memoised: they call the latest click handler through a ref.
  const clickRef = useRef(onRowClick);
  useLayoutEffect(() => {
    clickRef.current = onRowClick;
  });
  const onRowClickRef = useCallback((e: MouseEvent<HTMLElement>, at: number) => {
    clickRef.current(e, at);
  }, []);

  /** The column whose separator has the focus, and its width on screen: what its keys start from. */
  const [splitter, setSplitter] = useState<{ col: number; width: number } | null>(null);
  const widthOnScreen = (s: Shown, col: number): number => {
    const w = headerRefs.current.get(col)?.getBoundingClientRect().width ?? 0;
    return w > 0 ? Math.round(w) : s.width;
  };

  // Resize: pointer drag on the separator writes the width through CSSOM, then commits it.
  const resizing = useRef<{ field: string; start: number; x: number; col: number } | null>(null);
  const onSepDown = (e: PointerEvent<HTMLDivElement>, s: Shown, col: number): void => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    // From the width on screen: a column that had taken spare room does not jump.
    resizing.current = {
      field: s.col.field,
      start: widthOnScreen(s, col),
      x: e.clientX,
      col,
    };
  };
  const dragWidth = (e: PointerEvent<HTMLDivElement>): number | null => {
    const r = resizing.current;
    return r === null ? null : r.start + e.clientX - r.x;
  };
  const onSepMove = (e: PointerEvent<HTMLDivElement>): void => {
    const w = dragWidth(e);
    const r = resizing.current;
    const grid = gridRef.current;
    if (w === null || r === null || grid === null) return;
    const tracks = shown.map((s, i) =>
      i === r.col ? px(Math.min(800, Math.max(48, w))) : track(s),
    );
    grid.style.setProperty('--table-template', tracks.join(' '));
  };
  const onSepUp = (e: PointerEvent<HTMLDivElement>): void => {
    const w = dragWidth(e);
    const r = resizing.current;
    resizing.current = null;
    if (w === null || r === null || Math.abs(e.clientX - r.x) < 1) return;
    onState(setWidth(state, r.field, w));
  };
  const fit = (s: Shown, col: number): void => {
    const grid = gridRef.current;
    if (grid === null) return;
    // Measured with the column at its narrowest: a wider one reports its own width, not its content's.
    grid.style.setProperty(
      '--table-template',
      shown.map((x, i) => (i === col ? px(MIN_WIDTH) : track(x))).join(' '),
    );
    const head = headerRefs.current.get(col);
    const name = head?.querySelector<HTMLElement>('[data-text]');
    let w = name?.scrollWidth ?? 0;
    // What stands beside the header's name: the sort mark, the funnel and the menu button.
    for (const el of head?.querySelectorAll<HTMLElement>('[data-text] ~ *, button ~ button') ?? [])
      w += el.offsetWidth;
    for (const el of grid.querySelectorAll<HTMLElement>(
      `[data-col="${String(col)}"] [data-text]`,
    )) {
      w = Math.max(w, el.scrollWidth);
    }
    grid.style.setProperty('--table-template', template);
    const pad = space['2'] * 2 + space['1'];
    onState(setWidth(state, s.col.field, Math.min(FIT_MAX, w + pad)));
  };

  const onHeaderDrop = (e: DragEvent<HTMLDivElement>, col: number): void => {
    e.preventDefault();
    const from = drag.current;
    const to = shown[col];
    drag.current = null;
    setDropAt(null);
    if (from === null || to === undefined) return;
    const box = e.currentTarget.getBoundingClientRect();
    onState(dropColumn(state, from, to.col.field, e.clientX > box.left + box.width / 2));
  };

  /** Opens a popover on the header once its menu has closed. */
  const openNext = (open: () => void): void => {
    opening.current = true;
    setTimeout(() => {
      opening.current = false;
      open();
    }, 0);
  };

  const filtered = new Set(state.filters.map((f) => f.field));
  /** The columns whose filter does nothing, and why. */
  const unused = new Map(
    (isFiltering ? [] : view.errors).map((e) => [state.filters[e.index]?.field, e.message]),
  );
  const primary = state.sort[0];
  const tabbable = (row: number, col: number): 0 | -1 =>
    focus.row === row && focus.col === col ? 0 : -1;
  const frozenClass = (col: number): string | undefined =>
    col < state.frozen ? styles[`frozen${String(col)}`] : undefined;

  const filterField = filterCol === null ? undefined : shown[filterCol];
  const filterHeader = filterCol === null ? undefined : headerRefs.current.get(filterCol);
  const formatCol = format === null ? -1 : shown.findIndex((s) => s.col.field === format.field);
  const formatField = shown[formatCol];
  const formatHeader = headerRefs.current.get(formatCol);

  return (
    <div
      ref={gridCallback}
      role="grid"
      aria-label={title}
      aria-rowcount={n + 1}
      aria-colcount={cols}
      aria-multiselectable="true"
      tabIndex={-1}
      className={cx(styles['grid'], density === 'compact' ? styles['compact'] : undefined)}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        // A body cell took the focus (a click, the roving tab stop): it is the focused cell.
        const el = e.target as HTMLElement;
        const row = el.dataset['row'];
        const col = el.dataset['col'];
        if (row !== undefined && col !== undefined)
          setFocusRaw({ row: Number(row), col: Number(col) });
      }}
      data-table-grid=""
    >
      <div role="rowgroup" className={cx(styles['head'])}>
        <div role="row" aria-rowindex={1} className={cx(styles['row'], styles['headRow'])}>
          {shown.map((s, col) => {
            const k = state.sort.findIndex((x) => x.field === s.col.field);
            const dir = state.sort[k]?.dir;
            const sorted =
              primary?.field === s.col.field
                ? primary.dir === 'asc'
                  ? 'ascending'
                  : 'descending'
                : 'none';
            const header = s.field.header;
            const why = unused.get(s.col.field);
            const reason = why === undefined ? undefined : t('table.unused', { reason: why });
            return (
              <div
                key={s.col.field}
                ref={(el) => {
                  if (el === null) headerRefs.current.delete(col);
                  else headerRefs.current.set(col, el);
                }}
                role="columnheader"
                aria-colindex={col + 1}
                aria-sort={sorted}
                tabIndex={tabbable(-1, col)}
                data-cell=""
                data-field={s.col.field}
                data-header-col={col}
                draggable
                className={cx(
                  styles['cell'],
                  styles['headCell'],
                  isEnd(s) ? styles['headEnd'] : undefined,
                  frozenClass(col),
                  dropAt?.col === col
                    ? dropAt.after
                      ? styles['dropAfter']
                      : styles['dropBefore']
                    : undefined,
                )}
                onFocus={() => {
                  setFocusRaw({ row: -1, col });
                }}
                onDragStart={(e) => {
                  drag.current = s.col.field;
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', s.col.field);
                }}
                onDragOver={(e) => {
                  if (drag.current === null) return;
                  e.preventDefault();
                  const box = e.currentTarget.getBoundingClientRect();
                  setDropAt({ col, after: e.clientX > box.left + box.width / 2 });
                }}
                onDragLeave={() => {
                  setDropAt(null);
                }}
                onDrop={(e) => {
                  onHeaderDrop(e, col);
                }}
                onDragEnd={() => {
                  drag.current = null;
                  setDropAt(null);
                }}
              >
                <button
                  type="button"
                  tabIndex={-1}
                  className={cx(styles['sortButton'])}
                  aria-label={t('table.sortBy', { header })}
                  onClick={(e) => {
                    sortBy(s.col.field, e.shiftKey);
                  }}
                >
                  <span
                    className={cx(styles['headText'])}
                    data-text=""
                    // A renamed column says what it is of.
                    {...(header === s.field.name ? {} : { title: `${header} (${s.field.name})` })}
                  >
                    {header}
                  </span>
                  {dir !== undefined && (
                    <span className={cx(styles['sortMark'])} aria-hidden="true">
                      <Icon name={dir === 'asc' ? 'chevron-up' : 'chevron-down'} />
                      {state.sort.length > 1 && <span>{k + 1}</span>}
                    </span>
                  )}
                  {filtered.has(s.col.field) && reason === undefined && (
                    <span className={cx(styles['funnel'])} data-funnel="">
                      <Icon name="filter" />
                      {!isFiltering && (
                        <span className={cx(styles['srOnly'])}>{t('table.filtered')}</span>
                      )}
                    </span>
                  )}
                </button>
                {reason !== undefined && (
                  <Tooltip label={reason} placement="bottom end" wide>
                    <Button
                      variant="ghost"
                      aria-label={reason}
                      excludeFromTabOrder
                      className={cx(styles['unused'], StateEncoding.watch.className)}
                      onPress={() => {
                        setFilterCol(col);
                      }}
                    >
                      <span className={cx(styles['glyph'])} aria-hidden="true">
                        {StateEncoding.watch.glyph}
                      </span>
                      <Icon name="filter" />
                    </Button>
                  </Tooltip>
                )}
                <MenuTrigger
                  isOpen={menuCol === col}
                  onOpenChange={(open) => {
                    setMenuCol(open ? col : null);
                    if (!open && !opening.current) {
                      requestAnimationFrame(() => headerRefs.current.get(col)?.focus());
                    }
                  }}
                >
                  <IconButton
                    icon="chevron-down"
                    aria-label={t('table.columnMenu', { header })}
                    excludeFromTabOrder
                    className={cx(styles['menuButton'])}
                  />
                  <Popover placement="bottom start">
                    <Menu
                      onAction={(id) => {
                        switch (id) {
                          case 'asc':
                          case 'desc':
                            onState({ ...state, sort: [{ field: s.col.field, dir: id }] });
                            return;
                          case 'clear':
                            onState({
                              ...state,
                              sort: state.sort.filter((x) => x.field !== s.col.field),
                            });
                            return;
                          case 'filter':
                            openNext(() => {
                              setFilterCol(col);
                            });
                            return;
                          case 'displayName':
                          case 'unit':
                          case 'decimals':
                          case 'mappings':
                            openNext(() => {
                              setFormat({ field: s.col.field, part: id });
                            });
                            return;
                          case 'hide':
                            onState(setHidden(state, s.col.field, true));
                            return;
                          case 'freeze':
                            onState(setFrozen(state, state.frozen > col ? col : col + 1));
                            return;
                          case 'left':
                            onMoveColumn(s.col.field, -1);
                            return;
                          case 'right':
                            onMoveColumn(s.col.field, 1);
                            return;
                        }
                      }}
                    >
                      {formatEditor !== undefined && (
                        <MenuSection aria-label={tp('column.format', { column: header })}>
                          <MenuItem id="displayName">{tp('column.rename')}</MenuItem>
                          {s.field.type === 'number' && (
                            <>
                              <MenuItem id="unit">{tp('column.unit')}</MenuItem>
                              <MenuItem id="decimals">{tp('column.decimals')}</MenuItem>
                            </>
                          )}
                          {s.field.type !== 'time' && (
                            <MenuItem id="mappings">{tp('column.values')}</MenuItem>
                          )}
                        </MenuSection>
                      )}
                      <MenuItem id="asc">{t('table.sortAsc')}</MenuItem>
                      <MenuItem id="desc">{t('table.sortDesc')}</MenuItem>
                      <MenuItem id="clear" isDisabled={k === -1}>
                        {t('table.sortClear')}
                      </MenuItem>
                      <MenuItem id="filter">{t('table.filter')}</MenuItem>
                      <MenuItem id="hide" isDisabled={cols <= 1}>
                        {t('table.hide')}
                      </MenuItem>
                      <MenuItem id="freeze" isDisabled={state.frozen <= col && col >= 3}>
                        {state.frozen > col ? t('table.unfreeze') : t('table.freeze')}
                      </MenuItem>
                      <MenuItem id="left" isDisabled={col === 0}>
                        {t('table.moveLeft')}
                      </MenuItem>
                      <MenuItem id="right" isDisabled={col === cols - 1}>
                        {t('table.moveRight')}
                      </MenuItem>
                    </Menu>
                  </Popover>
                </MenuTrigger>
                {/* A focusable separator (APG window splitter): its keys resize. */}
                {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('table.resize', { header })}
                  aria-valuenow={
                    s.col.width === null && splitter?.col === col ? splitter.width : s.width
                  }
                  aria-valuemin={48}
                  aria-valuemax={800}
                  tabIndex={tabbable(-1, col)}
                  className={cx(styles['separator'])}
                  onFocus={() => {
                    setSplitter({ col, width: widthOnScreen(s, col) });
                  }}
                  onPointerDown={(e) => {
                    onSepDown(e, s, col);
                  }}
                  onPointerMove={onSepMove}
                  onPointerUp={onSepUp}
                  onDoubleClick={() => {
                    fit(s, col);
                  }}
                  onKeyDown={(e) => {
                    // From the width on screen, as a drag.
                    const w = separatorKey(e, widthOnScreen(s, col));
                    if (w === null) return;
                    e.preventDefault();
                    e.stopPropagation();
                    onState(setWidth(state, s.col.field, w));
                  }}
                />
              </div>
            );
          })}
        </div>
      </div>
      <GridBody
        ref={body}
        scrollEl={scrollEl}
        rowPx={rowPx}
        view={view}
        model={model}
        shown={shown}
        focus={focus}
        selection={selection}
        picked={picked}
        frozen={state.frozen}
        renderCell={renderCell}
        timeZone={timeZone}
        window={window}
        onClick={onRowClickRef}
        onLayout={onBodyLayout}
      />
      {format !== null &&
        formatField !== undefined &&
        formatHeader !== undefined &&
        formatEditor?.({
          field: formatField.field,
          part: format.part,
          triggerRef: { current: formatHeader },
          onClose: () => {
            setFormat(null);
            requestAnimationFrame(() => headerRefs.current.get(formatCol)?.focus());
          },
        })}
      {filterField !== undefined && filterHeader !== undefined && (
        <FilterPopover
          triggerRef={{ current: filterHeader }}
          field={filterField.field}
          renamed={model.fields.filter((f) => f.header !== f.name)}
          current={state.filters.find((f) => f.field === filterField.col.field) ?? null}
          error={
            view.errors.find((e) => state.filters[e.index]?.field === filterField.col.field)
              ?.message ?? null
          }
          onApply={(f) => {
            onState(setFilter(state, filterField.col.field, f));
            setFilterCol(null);
          }}
          onClose={() => {
            const col = filterCol;
            setFilterCol(null);
            if (col !== null) requestAnimationFrame(() => headerRefs.current.get(col)?.focus());
          }}
        />
      )}
    </div>
  );
});
