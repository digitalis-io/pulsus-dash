/**
 * The bar chart's tooltip (DOM, not canvas; plan #173 Part 2 §4.4, Part 3a §3.5): the full name of
 * the bar under the pointer or the keyboard focus, its value in the unit (`no data` when not
 * finite; the text of a value mapping with the number beside it, T28-005), its state glyph and label, then either `baseline <v>` (the ghost on and a finite
 * baseline) or, when the caller gives them, its `lines` (`CategoryChart.markLines`: the baseline or
 * what the baseline run lacks, the filter hint, the reduced window and the anomaly note), each a
 * `data-line`. Hidden from assistive technology: the listbox and the table view read the same
 * rows. `ChartFrame` places it outside the panel, level with the mark (`readout.ts`).
 */
import type { JSX, Ref } from 'react';
import type { CategoryRow, FieldFormat, MarkEvent, Unit } from '../engine/api';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { StateEncoding } from '../theme/stateEncoding';
import { formatField } from '../vis/fieldFormat';
import { formatBoth } from '../vis/mappedLooks';
import styles from './ChartFrame.module.css';
import { CopyHint } from './CopyHint';
import { storedUnit } from './grabRow';
import { useValueGrab } from './valueGrab';

export function MarkTooltip({
  mark,
  row,
  unit,
  ghost,
  lines,
  valueText,
  format = { unit, decimals: null, noValue: null },
  unjudged = null,
  ref,
}: {
  mark: MarkEvent | null;
  row: CategoryRow | undefined;
  unit: Unit;
  ghost: boolean;
  lines?: readonly string[];
  /** The value as the caller shows it elsewhere (a pie's `≥` lower bound, `pieValueText`). */
  valueText?: string;
  /** The bar's own format (#565); default: `unit` at 3 digits. */
  format?: FieldFormat;
  /** In the state's place: why the bar has none (`unjudgedText`). */
  unjudged?: string | null;
  ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  const shown = mark !== null && row !== undefined;
  const text = (v: number): string =>
    Number.isFinite(v) && valueText !== undefined
      ? valueText
      : formatBoth(v, format, t('chart.bar.noData'));
  useValueGrab(
    !shown
      ? null
      : () => ({
          title: '',
          tMs: null,
          timeZone: '',
          rows: [
            {
              name: row.name,
              value: row.value,
              shown: text(row.value),
              unit: storedUnit(format.unit),
            },
          ],
          lines: lines ?? [],
        }),
  );
  return (
    <div
      ref={ref}
      className={cx(styles['tooltip'], styles['readout'])}
      data-mark-tooltip=""
      popover="manual"
      aria-hidden="true"
      hidden={!shown}
    >
      {shown && (
        <>
          <div className={cx(styles['name'])} data-name="">
            {row.name}
          </div>
          <div className={cx(styles['value'])} data-value="">
            {text(row.value)}
          </div>
          {row.state !== null && (
            <div data-state="">
              {`${StateEncoding[row.state].glyph} ${t(StateEncoding[row.state].label)}`}
            </div>
          )}
          {row.state === null && unjudged !== null && <div data-state="">{unjudged}</div>}
          {lines === undefined &&
            ghost &&
            row.baseline !== null &&
            Number.isFinite(row.baseline) && (
              <div data-baseline="">
                {t('chart.bar.baseline', { value: formatField(row.baseline, format) })}
              </div>
            )}
          {lines?.map((l) => (
            <div key={l} data-line="">
              {l}
            </div>
          ))}
          <CopyHint />
        </>
      )}
    </div>
  );
}
