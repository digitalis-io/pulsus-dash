/**
 * The compact legend of a short board panel (plan #64 Part B §3.9, §4.5): one item per series
 * (swatch, name, last value) that isolates it like a table row, and "Legend table", which opens the
 * full table (mean, max, last, sort, isolation, highlights) in a popover dialog. Escape closes it and
 * focus returns to the button. Each item is a chip tinted with its series colour (#282 Part 2a
 * §4.5, `data-series`); a threshold state's value is `text` with its glyph and label, never
 * state-coloured text on the tint.
 */
import type { JSX, Ref } from 'react';
import { DialogTrigger } from 'react-aria-components';
import { rowHover, SeriesTable, type SeriesTableProps } from '../../charts/SeriesTable';
import { RowSwatch } from '../../charts/Swatch';
import tableStyles from '../../charts/SeriesTable.module.css';
import { formatField, formatOf } from '../../vis/fieldFormat';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { Popover } from '../../kit/Popover';
import { StateEncoding } from '../../theme/stateEncoding';
import type { HoldOrder } from './useHeldOrder';
import styles from './Board.module.css';

/**
 * A legend item's value, in its series' field format (`k`, #421): mono and muted, or `text` with a
 * threshold state's glyph and label.
 */
export function LastValue({
  table,
  v,
  k,
}: {
  table: SeriesTableProps;
  v: number | null;
  k: string;
}) {
  const text = formatField(v, formatOf(table.formats, k, table.unit));
  const state = table.cellState?.(v) ?? null;
  if (state === null) {
    return (
      <span className={cx(tableStyles['num'], styles['legendValue'])} data-legend-value="">
        {text}
      </span>
    );
  }
  const e = StateEncoding[state];
  return (
    <span
      className={cx(tableStyles['num'], styles['legendValue'], e.className)}
      data-state={state}
      data-legend-value=""
    >
      <span aria-hidden="true" className={cx(styles['legendGlyph'])}>
        {e.glyph}
      </span>{' '}
      {text} <span className={cx(tableStyles['srOnly'])}>{t(e.label)}</span>
    </span>
  );
}

export function LegendCompact({
  table,
  hold,
  ref,
}: {
  readonly table: SeriesTableProps;
  /** Keeps the rows in their places while the legend is used. */
  readonly hold: HoldOrder;
  readonly ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  const rows = table.rows.slice(0, table.maxRows);
  const hovered = table.hovered ?? null;
  return (
    <div ref={ref} className={cx(styles['legendCompact'])} data-panel-legend="compact" {...hold}>
      {hovered !== null && (
        <span className={cx(styles['legendAt'])} data-hovered-label="">
          {hovered.label}
        </span>
      )}
      <ul className={cx(styles['legendList'])} aria-label={table.caption}>
        {rows.map((r) => {
          const content = (
            <>
              <RowSwatch table={table} row={r} />
              <span className={cx(styles['legendName'])}>{r.name}</span>
              <LastValue
                table={table}
                v={hovered === null ? r.last : (hovered.values.get(r.key) ?? null)}
                k={r.key}
              />
            </>
          );
          return (
            <li key={r.key} className={cx(styles['legendEntry'])} {...rowHover(table, r.key)}>
              {table.onIsolate !== null && table.swatchEdit?.button(r)}
              {table.onIsolate === null ? (
                <span
                  className={cx(styles['legendItem'])}
                  title={r.name}
                  data-series={r.colourIndex === null ? undefined : r.colourIndex + 1}
                >
                  {content}
                </span>
              ) : (
                <button
                  type="button"
                  className={cx(styles['legendItem'])}
                  {...table.swatchEdit?.rowKeys}
                  data-row-button=""
                  data-legend-item=""
                  data-series={r.colourIndex === null ? undefined : r.colourIndex + 1}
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
      <DialogTrigger
        onOpenChange={(open) => {
          // Closed by a key, the popover sends no leave of the pointer that was over it.
          if (!open) hold.onPointerLeave();
        }}
      >
        <Button variant="ghost" data-legend-table="">
          {t('panel.legend.table')}
        </Button>
        <Popover placement="bottom end">
          <Dialog aria-label={table.caption} className={cx(styles['legendPopover'])}>
            <SeriesTable {...table} />
          </Dialog>
        </Popover>
      </DialogTrigger>
    </div>
  );
}
