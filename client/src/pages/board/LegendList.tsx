/**
 * The list legend of a line or bars panel (#295; VIZ-057): one dense item per series (swatch,
 * name and, unless the panel stores `value: 'none'`, the last value), at the bottom of the plot in
 * wrapping lines (at most two, then the list scrolls) or in one column at its right, whose width
 * the panel gives (#888, `besideWidth`). It is the
 * same at every panel height: no table layout and no Legend table popover. An item isolates its
 * series as a table row does; while the crosshair hovers, the values are the hovered ones.
 */
import type { JSX, Ref } from 'react';
import { rowHover, type SeriesTableProps } from '../../charts/SeriesTable';
import { RowSwatch } from '../../charts/Swatch';
import type { LegendValue } from '../../boards/legend';
import { cx } from '../../kit/cx';
import { LastValue } from './LegendCompact';
import styles from './LegendList.module.css';

export function LegendList({
  table,
  width,
  value,
  ref,
}: {
  readonly table: SeriesTableProps;
  /** Its width in px at the right of the plot; null: at the bottom. */
  readonly width: number | null;
  readonly value: LegendValue;
  readonly ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  const rows = table.rows.slice(0, table.maxRows);
  const hovered = table.hovered ?? null;
  return (
    <div
      ref={ref}
      className={cx(styles['list'])}
      data-panel-legend="list"
      data-placement={width === null ? 'bottom' : 'right'}
      style={width === null ? undefined : { width }}
    >
      <ul className={cx(styles['items'])} aria-label={table.caption}>
        {rows.map((r) => {
          const content = (
            <>
              <RowSwatch table={table} row={r} className={cx(styles['swatch'])} />
              <span className={cx(styles['name'])}>{r.name}</span>
              {value === 'last' && (
                <LastValue
                  table={table}
                  v={hovered === null ? r.last : (hovered.values.get(r.key) ?? null)}
                  k={r.key}
                />
              )}
            </>
          );
          return (
            <li key={r.key} className={cx(styles['entry'])} {...rowHover(table, r.key)}>
              {table.onIsolate === null ? (
                <span className={cx(styles['item'])} title={r.name}>
                  {content}
                </span>
              ) : (
                <button
                  type="button"
                  className={cx(styles['item'])}
                  data-legend-item=""
                  aria-pressed={r.key === table.isolatedKey}
                  title={r.name}
                  onClick={() => {
                    table.onIsolate?.(r.key);
                  }}
                >
                  {content}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
