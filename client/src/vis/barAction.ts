/**
 * The bar chart's pick decision (plan #173 Part 3a §3.4; T22-005, T22-007, VIZ-037, T25 §4.2): one
 * pure function turns an engine `pick` into what the caller does: nothing, clear the selection,
 * select a brush, or inspect a bar with its selection and the board filter toggle. `barHint` is the
 * tooltip line saying why a click does not filter. The board panel and Explore apply the action
 * (#173 Part 3b).
 */
import { selectionOf } from '../charts/inspectTarget';
import type { CategoryRow, Mark } from '../data/frames';
import type { PickEvent, ThresholdLine, TileScales, TimeWindow } from '../engine/api';
import { unjudgedText } from '../engine/canvas2d/gaugeTiles';
import { rampedBar } from '../engine/canvas2d/seriesColour';
import { t } from '../i18n/t';
import type { InspectOrigin, InspectorTarget, Selection } from '../inspector/types';
import type { BoardFilter } from '../state/boardParams';
import type { BarchartModel } from './barchart';
import type { PieModel } from './pie';
import { filterBlockText, filterPair } from './reduce';

/** A board filter change: set `key` to `value`, or remove it (null). */
export type FilterOp = { readonly key: string; readonly value: string | null };

export type BarAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'brush'; readonly selection: Selection }
  | {
      readonly kind: 'click';
      readonly target: Extract<InspectorTarget, { type: 'mark' }>;
      readonly selection: Selection;
      readonly filter: FilterOp | null;
    };

/**
 * What the pick reads of its model: the rows, the effective label and the unit; a bar chart's
 * `BarchartModel` or a bar gauge's `BargaugeModel` (ADR-0047: the same interactions).
 */
export type BarModel = Pick<BarchartModel, 'all' | 'label'> & {
  readonly spec: Pick<BarchartModel['spec'], 'unit' | 'fieldFormat'> & {
    readonly kind?: string;
    readonly tileScale?: TileScales;
    readonly thresholds?: readonly ThresholdLine[];
  };
};

export interface BarContext {
  readonly model: BarModel | PieModel;
  /** The drawn rows when they hold aggregates (a pie's `other (n)`); absent: none. */
  readonly drawn?: readonly CategoryRow[];
  readonly surface: 'board' | 'explore';
  /** Board `f=`, in URL order; [] on Explore. */
  readonly filters: readonly BoardFilter[];
  readonly origin: Omit<InspectOrigin, 'window'>;
  /** The window the rows were reduced over. */
  readonly window: TimeWindow;
}

/**
 * `[]` → `clear`; a brush → its keys as the selection; a click on a key not in `model.all` (nor
 * a drawn aggregate) → `none`. Any other click inspects the row: its `mark` target, `selectionOf`
 * it (an aggregate's members), and on a board with a filter pair {k, v} the toggle: remove k when
 * the filters hold {k, v}, else set it to v. A pie's `other (n)` never filters (T22-007).
 */
export function barAction(e: PickEvent, c: BarContext): BarAction {
  if (e.keys.length === 0) return { kind: 'clear' };
  if (e.gesture === 'brush') {
    return { kind: 'brush', selection: { keys: [...e.keys], fromMs: null, toMs: null } };
  }
  const key = e.keys[0];
  // A pie's `other (n)` is a drawn row only (T22-004): it inspects with its members, filters nothing.
  const row =
    c.model.all.find((r) => r.key === key) ?? c.drawn?.find((r) => r.key === key && r.members);
  if (row === undefined) return { kind: 'none' };
  const spec: BarModel['spec'] = c.model.spec;
  const format = spec.fieldFormat?.[row.key];
  const target: Extract<InspectorTarget, { type: 'mark' }> = {
    type: 'mark',
    target: {
      panelId: c.origin.panelId,
      kind: c.model.spec.kind === 'pie' ? 'pie' : 'barchart',
      title: c.origin.title,
      mark: {
        key: row.key,
        labels: row.labels,
        name: row.name,
        value: row.value,
        state: row.state,
        baseline: row.baseline,
        anomaly: row.anomaly,
        ...(row.colourIndex === undefined ? {} : { colourIndex: row.colourIndex }),
        ...(rampedBar(row) ? { byValue: true } : {}),
      },
      members: row.members,
      unit: format?.unit ?? spec.unit,
      ...(format === undefined ? {} : { format }),
      ...('tileScale' in spec ? { unjudged: unjudgedText(spec, row.key) } : {}),
      window: c.window,
      query: c.origin.query,
    },
  };
  let filter: FilterOp | null = null;
  if (c.surface === 'board' && row.members === null) {
    const pair = filterPair(row, c.model.label);
    if ('key' in pair) {
      const on = c.filters.some((f) => f.key === pair.key && f.value === pair.value);
      filter = { key: pair.key, value: on ? null : pair.value };
    }
  }
  return { kind: 'click', target, selection: selectionOf(target), filter };
}

/** Why a click on `row` does not filter: on Explore always; on a board without a pair. */
export function barHint(row: Mark, c: Pick<BarContext, 'model' | 'surface'>): string | null {
  // T22-007: an aggregate never filters, on any surface.
  if ('members' in row && (row as CategoryRow).members !== null) {
    return t('category.filter.aggregate', { name: row.name });
  }
  if (c.surface === 'explore') return t('bar.filtersOnBoards');
  const pair = filterPair(row, c.model.label);
  return 'key' in pair ? null : filterBlockText(pair);
}
