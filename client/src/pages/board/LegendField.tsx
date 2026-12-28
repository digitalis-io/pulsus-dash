/**
 * The panel editor's Legend (plan #64 Part B §3.10; the list by #295, a table's place and values and the sort by
 * #888): Table, List or Hidden. A table has its placement, its values and a sort, a list its placement, Last value
 * and a sort; a kind that draws no such legend is offered what it had before. The stored legend keeps only what
 * differs from the defaults: no legend for a table below with mean, max and last, `{ mode: 'list' }` for a list at
 * the bottom with the last value.
 */
import { useId, useState, type JSX } from 'react';
import type { DataPanelSpec } from '../../api/types';
import {
  DEFAULT_COLUMNS,
  panelLegend,
  type LegendColumn,
  type LegendPlacement,
  type PanelLegend,
} from '../../boards/legend';
import { LEGEND_COLUMNS } from '../../boards/spec';
import { tp } from '../../boards/t';
import { columnLabel } from '../../charts/SeriesTable';
import { nextSort, type SortColumn, type SortState } from '../../explore/seriesRows';
import { t, type MessageId } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import styles from './Board.module.css';

type Vis = DataPanelSpec['vis'];
type Mode = 'table' | 'list' | 'hidden';
type Legend = NonNullable<Vis['legend']>;
type Shown = Exclude<PanelLegend, { mode: 'hidden' }>;

const MODES: readonly { id: Mode; label: MessageId }[] = [
  { id: 'table', label: 'editor.legend.table' },
  { id: 'list', label: 'editor.legend.list' },
  { id: 'hidden', label: 'editor.legend.hidden' },
];

const PLACEMENTS: readonly { id: LegendPlacement; label: MessageId }[] = [
  { id: 'bottom', label: 'editor.legend.placement.bottom' },
  { id: 'right', label: 'editor.legend.placement.right' },
];

const SORTS: readonly (SortColumn | 'none')[] = ['none', 'series', ...LEGEND_COLUMNS];

/** The kinds whose legend is the table or the list; auto draws one of them. The others have legends of their own. */
const CHARTS: readonly string[] = ['auto', 'line', 'bars'];

/** `vis` with `legend`, or without the member when it is null (the table). */
function withLegend(vis: Vis, legend: Legend | null): Vis {
  if (legend !== null) return { ...vis, legend };
  return Object.fromEntries(Object.entries(vis).filter(([k]) => k !== 'legend')) as Vis;
}

/** `l` as a board stores it: only what isn't the default; null for the plain table. */
export function storedLegend(l: PanelLegend): Legend | null {
  if (l.mode === 'hidden') return { mode: 'hidden' };
  const own = {
    ...(l.placement === 'bottom' ? {} : { placement: l.placement }),
    ...(l.sort === null
      ? {}
      : {
          sort: {
            by: l.sort.column,
            order: l.sort.direction === 'ascending' ? ('asc' as const) : ('desc' as const),
          },
        }),
  };
  if (l.mode === 'list')
    return { mode: 'list', ...own, ...(l.value === 'last' ? {} : { value: 'none' }) };
  const columns = LEGEND_COLUMNS.filter((c) => l.columns.includes(c));
  if (columns.join() !== DEFAULT_COLUMNS.join()) return { mode: 'table', ...own, columns };
  return Object.keys(own).length === 0 ? null : { mode: 'table', ...own };
}

/** The values of a table: any of the four, and one at least. */
function ValuesField({
  columns,
  readOnly,
  onChange,
}: {
  readonly columns: readonly LegendColumn[];
  readonly readOnly: boolean;
  readonly onChange: (columns: readonly LegendColumn[]) => void;
}): JSX.Element {
  const id = useId();
  const one = columns.length === 1;
  return (
    <div role="group" aria-labelledby={id} className={cx(styles['legendValues'])}>
      <span id={id} className={cx(styles['optionsLegend'])}>
        {tp('editor.legend.values')}
      </span>
      <div className={cx(styles['logDisplayChecks'])}>
        {LEGEND_COLUMNS.map((c) => {
          const on = columns.includes(c);
          return (
            <Checkbox
              key={c}
              isSelected={on}
              isDisabled={readOnly || (one && on)}
              {...(one && on ? { 'aria-describedby': `${id}-one` } : {})}
              onChange={(next) => {
                onChange(LEGEND_COLUMNS.filter((x) => (x === c ? next : columns.includes(x))));
              }}
            >
              {columnLabel(c)}
            </Checkbox>
          );
        })}
      </div>
      {one && (
        <p id={`${id}-one`} className={cx(styles['unitHint'])}>
          {tp('editor.legend.values.one')}
        </p>
      )}
    </div>
  );
}

/** What the legend is first sorted by, and, once it is sorted, which way. */
function SortField({
  sort,
  readOnly,
  onChange,
}: {
  readonly sort: SortState | null;
  readonly readOnly: boolean;
  readonly onChange: (sort: SortState | null) => void;
}): JSX.Element {
  const names = sort?.column === 'series';
  return (
    <div className={cx(styles['legendListOptions'])}>
      <Select
        label={tp('editor.legend.sort')}
        value={sort?.column ?? 'none'}
        options={SORTS.map((id) => ({
          id,
          label:
            id === 'none' || id === 'series' ? tp(`editor.legend.sort.${id}`) : columnLabel(id),
        }))}
        onChange={(by) => {
          onChange(by === 'none' ? null : nextSort(null, by));
        }}
        isDisabled={readOnly}
      />
      {sort !== null && (
        <SegmentedControl
          label={tp('editor.legend.order')}
          options={
            names
              ? [
                  { id: 'ascending', label: tp('editor.legend.order.az') },
                  { id: 'descending', label: tp('editor.legend.order.za') },
                ]
              : [
                  { id: 'descending', label: tp('editor.legend.order.high') },
                  { id: 'ascending', label: tp('editor.legend.order.low') },
                ]
          }
          value={sort.direction}
          onChange={(direction) => {
            onChange({ column: sort.column, direction });
          }}
          isDisabled={readOnly}
        />
      )}
    </div>
  );
}

export function LegendField({
  vis,
  errorAt,
  readOnly,
  below,
  onVis,
}: {
  readonly vis: Vis;
  /** The error under `…/vis/legend<suffix>`, or null. */
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  /** Why this legend, set to the right, is below on the board; null: it isn't. */
  readonly below: 'width' | 'height' | null;
  readonly onVis: (next: Vis) => void;
}): JSX.Element {
  const l = panelLegend(vis);
  const chart = CHARTS.includes(vis.kind);
  // The values chosen here, for a table that comes back after a look at the list.
  const [chosen, setChosen] = useState(l.mode === 'table' ? l.columns : DEFAULT_COLUMNS);
  const set = (next: PanelLegend): void => {
    if (next.mode === 'table') setChosen(next.columns);
    onVis(withLegend(vis, storedLegend(next)));
  };
  /** The other mode with the place and the sort that this one had. */
  const toMode = (mode: Mode): PanelLegend => {
    if (mode === 'hidden') return { mode };
    const kept =
      l.mode === 'hidden' || !chart
        ? { placement: 'bottom' as const, sort: null }
        : { placement: l.placement, sort: l.sort };
    return mode === 'list'
      ? { mode, ...kept, value: 'last' }
      : { mode, ...kept, columns: chart ? chosen : DEFAULT_COLUMNS };
  };
  const placement = (shown: Shown): JSX.Element => (
    <SegmentedControl
      label={t('editor.legend.placement')}
      options={PLACEMENTS.map((p) => ({ id: p.id, label: t(p.label) }))}
      value={shown.placement}
      onChange={(at) => {
        set({ ...shown, placement: at });
      }}
      isDisabled={readOnly}
    />
  );
  const extra = ['/placement', '/value', '/columns', '/sort'].map(errorAt).find((e) => e !== null);
  return (
    <div className={cx(styles['legendField'])}>
      <Select
        label={t('editor.legend')}
        value={l.mode}
        options={MODES.map((m) => ({ id: m.id, label: t(m.label) }))}
        onChange={(mode) => {
          if (mode !== l.mode) set(toMode(mode));
        }}
        error={errorAt('/mode')}
        isDisabled={readOnly}
      />
      {l.mode === 'table' && chart && (
        <>
          {placement(l)}
          <ValuesField
            columns={l.columns}
            readOnly={readOnly}
            onChange={(columns) => {
              set({ ...l, columns });
            }}
          />
        </>
      )}
      {l.mode === 'list' && (
        <div className={cx(styles['legendListOptions'])}>
          {placement(l)}
          <Checkbox
            isSelected={l.value === 'last'}
            isDisabled={readOnly}
            onChange={(on) => {
              set({ ...l, value: on ? 'last' : 'none' });
            }}
          >
            {t('editor.legend.value')}
          </Checkbox>
        </div>
      )}
      {l.mode !== 'hidden' && chart && l.placement === 'right' && below !== null && (
        <p role="status" className={cx(styles['unitHint'])} data-legend-below="">
          {tp(`editor.legend.below.${below}`)}
        </p>
      )}
      {l.mode !== 'hidden' && chart && (
        <SortField
          sort={l.sort}
          readOnly={readOnly}
          onChange={(sort) => {
            set({ ...l, sort });
          }}
        />
      )}
      {extra !== undefined && <p className={cx(styles['optionsError'])}>{extra}</p>}
    </div>
  );
}
