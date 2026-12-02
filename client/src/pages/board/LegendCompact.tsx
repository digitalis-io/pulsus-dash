/**
 * The compact legend of a short board panel (plan #64 Part B §3.9, §4.5): one item per series
 * (swatch, name, last value) that isolates it like a table row, and "Legend table", which opens the
 * full table (mean, max, last, sort, isolation, highlights) in a popover dialog. Escape closes it and
 * focus returns to the button. Each item is a chip tinted with its series colour (#282 Part 2a
 * §4.5, `data-series`); a threshold state's value is `text` with its glyph and label, never
 * state-coloured text on the tint.
 */
import { PaintedSwatch } from '../../charts/ColourBar';
import type { JSX, Ref } from 'react';
import { DialogTrigger } from 'react-aria-components';
import { rowHover, SeriesTable, type SeriesTableProps } from '../../charts/SeriesTable';
import tableStyles from '../../charts/SeriesTable.module.css';
import { formatField, formatOf } from '../../vis/fieldFormat';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { Popover } from '../../kit/Popover';
import { StateEncoding } from '../../theme/stateEncoding';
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
  ref,
}: {
  readonly table: SeriesTableProps;
  readonly ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  const rows = table.rows.slice(0, table.maxRows);
  const hovered = table.hovered ?? null;
  return (
    <div ref={ref} className={cx(styles['legendCompact'])} data-panel-legend="compact">
      {hovered !== null && (
        <span className={cx(styles['legendAt'])} data-hovered-label="">
          {hovered.label}
        </span>
      )}
      <ul className={cx(styles['legendList'])} aria-label={table.caption}>
        {rows.map((r) => {
          const content = (
            <>
              {table.swatches &&
              table.swatchPaint !== undefined &&
              table.swatchPaint(r) !== null ? (
                <PaintedSwatch
                  paint={table.swatchPaint(r) ?? { kind: 'colour', colour: '' }}
                  className={cx(tableStyles[`swatch${String((r.colourIndex ?? 0) + 1)}`])}
                />
              ) : null}
              {table.swatches &&
                (table.swatchPaint?.(r) ?? null) === null &&
                r.colourIndex !== null && (
                  <span
                    aria-hidden="true"
                    data-swatch=""
                    className={cx(tableStyles[`swatch${String(r.colourIndex + 1)}`])}
                  />
                )}
              <span className={cx(styles['legendName'])}>{r.name}</span>
              <LastValue
                table={table}
                v={hovered === null ? r.last : (hovered.values.get(r.key) ?? null)}
                k={r.key}
              />
            </>
          );
          return (
            <li key={r.key} {...rowHover(table, r.key)}>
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
      <DialogTrigger>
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
