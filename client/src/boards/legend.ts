/**
 * A panel's legend as its body draws it (#295, #888; VIZ-057, T22-019): the stored `vis.legend` with the defaults,
 * and where it stands. No legend is the table (board spec v2) below the chart with mean, max and last; a list
 * legend (board spec v11, the legend-list version) is at the bottom with the last value unless it stores otherwise.
 * A table's place and columns, and the first sort of both, are of board spec v41.
 */
import type { DataPanelSpec } from '../api/types';
import type { SortState } from '../explore/seriesRows';
import { size } from '../styles/tokens';
import { rowsPx } from './layout';
import { LEGEND_COLUMNS } from './spec';

type Stored = NonNullable<DataPanelSpec['vis']['legend']>;
export type LegendPlacement = 'bottom' | 'right';
export type LegendValue = 'last' | 'none';
export type LegendColumn = NonNullable<Stored['columns']>[number];

export type PanelLegend =
  | {
      readonly mode: 'table';
      readonly placement: LegendPlacement;
      readonly columns: readonly LegendColumn[];
      readonly sort: SortState | null;
    }
  | { readonly mode: 'hidden' }
  | {
      readonly mode: 'list';
      readonly placement: LegendPlacement;
      readonly value: LegendValue;
      readonly sort: SortState | null;
    };

/** The columns of a table that stores none. */
export const DEFAULT_COLUMNS: readonly LegendColumn[] = Object.freeze(['mean', 'max', 'last']);

const TABLE: PanelLegend = Object.freeze({
  mode: 'table',
  placement: 'bottom',
  columns: DEFAULT_COLUMNS,
  sort: null,
});
const HIDDEN: PanelLegend = Object.freeze({ mode: 'hidden' });

/** The stored sort as the rows' sort; null: the order of the answer. */
const sortOf = (s: Stored['sort']): SortState | null =>
  s === undefined
    ? null
    : { column: s.by, direction: s.order === 'asc' ? 'ascending' : 'descending' };

/** `vis.legend` with its defaults; the plain table and hidden results are shared, frozen objects. */
export function panelLegend(vis: DataPanelSpec['vis']): PanelLegend {
  const l = vis.legend;
  if (l === undefined) return TABLE;
  if (l.mode === 'hidden') return HIDDEN;
  const placement = l.placement ?? 'bottom';
  const sort = sortOf(l.sort);
  if (l.mode === 'list') return { mode: 'list', placement, value: l.value ?? 'last', sort };
  if (placement === 'bottom' && l.columns === undefined && sort === null) return TABLE;
  const { columns } = l;
  return {
    mode: 'table',
    placement,
    columns:
      columns === undefined ? DEFAULT_COLUMNS : LEGEND_COLUMNS.filter((c) => columns.includes(c)),
    sort,
  };
}

/** The box that a chart and its legend share, in px; a side that isn't known is null. */
export interface LegendBox {
  readonly width: number | null;
  readonly height: number | null;
  /** The page is as narrow as a phone's: a legend is always below there. */
  readonly phone?: boolean;
}

/** Beside the chart at a width of its own, or below it: a table, or, in a low panel, the chips. */
export type LegendLayout =
  | { readonly place: 'beside'; readonly width: number }
  | { readonly place: 'below'; readonly compact: boolean };

/** A name in the table beside: 120 px of text, the swatch (12) with its gap (8), and the padding (8 and 8). */
const NAME_WIDTH = 156;
/** A value: 80 px of text, some 11 characters, and the padding. `.beside .numeric` has the same. */
const VALUE_WIDTH = 96;
/** What is kept free for a thin scrollbar, so that one more series moves no column. */
const GUTTER = 12;
/** What a table gets beyond its need, for longer names. */
const NAME_ROOM = 160;
const GAP = 8;
/** What is left of the chart, at least. */
const MIN_PLOT = { width: 280, height: 128 };
const LIST_MIN = 360;

/**
 * How wide `legend` is beside the chart in a panel `width` px wide; null: it doesn't fit, or stands below anyway.
 * Only the width and the number of columns count, never a name or a value, so no refresh and no hover changes it.
 */
export function besideWidth(width: number, legend: PanelLegend): number | null {
  if (legend.mode === 'hidden' || legend.placement !== 'right') return null;
  if (legend.mode === 'list') return width < LIST_MIN ? null : Math.floor(width * 0.33);
  const content = NAME_WIDTH + VALUE_WIDTH * legend.columns.length;
  const need = content + GUTTER;
  if (content > width * 0.56 || width - GAP - need < MIN_PLOT.width) return null;
  return Math.max(need, Math.min(Math.floor(width * 0.36), need + NAME_ROOM));
}

/** Where `legend` stands in `box`; in one that isn't measured yet, below. */
export function legendLayout(box: LegendBox, legend: PanelLegend): LegendLayout {
  const { width, height, phone = false } = box;
  if (width !== null && height !== null && !phone) {
    const beside = besideWidth(width, legend);
    if (beside !== null && (legend.mode === 'list' || height >= MIN_PLOT.height))
      return { place: 'beside', width: beside };
  }
  return { place: 'below', compact: height !== null && height < size['board-legend-table-min'] };
}

/** What a panel's header and the padding of its body take of its height. */
const CHROME = 48;

/**
 * Why `legend`, set to the right, is below in a panel of the board that is `width` px wide and `rows` high; null: it
 * isn't, or the width isn't known.
 */
export function belowBy(
  width: number | null,
  rows: number,
  legend: PanelLegend,
): 'width' | 'height' | null {
  if (width === null || legend.mode === 'hidden' || legend.placement !== 'right') return null;
  if (besideWidth(width, legend) === null) return 'width';
  return legend.mode === 'table' && rowsPx(rows) - CHROME < MIN_PLOT.height ? 'height' : null;
}
