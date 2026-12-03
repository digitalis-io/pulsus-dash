/**
 * The chart tooltip (DOM, not canvas; plan #58 §3.5): the time and a 20-row window of the sorted
 * rows. Hidden from assistive technology: the crosshair slider's value text reads the same data.
 * A manual popover in the top layer, placed outside the panel so it never covers the plot
 * (`readout.ts`).
 */
import type { Ref } from 'react';
import type {
  FieldFormats,
  HoverEvent,
  PlotRect,
  TooltipMode,
  TooltipSort,
  Unit,
} from '../engine/api';
import { formatDate, formatTime, formatValue, formatZoneShort } from '../i18n/format';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import styles from './ChartFrame.module.css';
import {
  nearestLanes,
  pointerWindowStart,
  rowValueText,
  rowWindow,
  sortedRows,
  TOOLTIP_ROWS,
} from './chartText';
import { StateLines } from './StateTooltip';
import { StateEncoding } from '../theme/stateEncoding';
import { swatchPaint, type ColourScale } from './colourScale';

export interface ChartTooltipProps {
  readonly hover: HoverEvent | null;
  readonly selected: number;
  readonly plot: PlotRect | null;
  readonly unit: Unit;
  /** Each row's field format by key (#421, ADR-0071); absent or null = `unit` for every row. */
  readonly formats?: FieldFormats | null;
  readonly timeZone: string;
  /** The rows are a stack's (T27-004): a "Stacked total" row follows them. */
  readonly stacked?: boolean;
  /**
   * The frame's colour scale (T30-007): each swatch takes the colour at its row's value, and with
   * thresholds the row names its band; null or absent = the series colours.
   */
  readonly scale?: ColourScale | null;
  /**
   * In 3D (owner decision 2026-11-30): the hovered lane first (or the keyboard's row), its value
   * and time, then the nearest few lanes at that time.
   */
  readonly lanes3d?: boolean;
  /**
   * The emphasised series (#535): the line under the pointer or the keyboard's row; its row is
   * marked `data-hovered` (the pointer's 20-row window still follows the pointer's height, which is
   * where the hovered line is). Absent or null = none.
   */
  readonly emphasis?: string | null;
  /** T27-016: the card's mode; absent = `all`. */
  readonly mode?: TooltipMode;
  /** T27-016: the rows' order; absent = `desc`. */
  readonly sort?: TooltipSort;
  readonly ref?: Ref<HTMLDivElement>;
}

/** The stacked total of a hover's rows (T27-004): the sum of their own values (a missing one adds 0). */
export function stackedTotal(rows: readonly { readonly value: number }[]): number {
  return rows.reduce((s, r) => (Number.isNaN(r.value) ? s : s + r.value), 0);
}

export function ChartTooltip({
  hover,
  selected,
  plot,
  unit,
  formats = null,
  timeZone,
  stacked = false,
  scale = null,
  lanes3d = false,
  emphasis = null,
  ref,
}: ChartTooltipProps) {
  const rows = hover === null ? [] : sortedRows(hover.rows);
  const n = rows.length;
  const keyboard = hover?.source === 'keyboard';
  // The 3D lane: the hovered lane's row, or the keyboard's selected row.
  const laneKey =
    !lanes3d || hover === null || !('rows' in hover)
      ? undefined
      : keyboard
        ? rows[selected]?.key
        : 'lane' in hover
          ? hover.lane
          : undefined;
  const nearby = laneKey === undefined ? null : nearestLanes(rows, laneKey);
  let start: number;
  let end: number;
  if (keyboard) [start, end] = rowWindow(n, selected);
  else {
    start = plot === null || hover === null ? 0 : pointerWindowStart(n, hover.yCss, plot);
    end = Math.min(n, start + TOOLTIP_ROWS);
  }
  return (
    <div
      ref={ref}
      className={cx(styles['tooltip'], styles['readout'])}
      data-chart-tooltip=""
      popover="manual"
      aria-hidden="true"
      hidden={hover === null}
    >
      {hover !== null && 'item' in hover && hover.item.kind === 'segment' && (
        <StateLines item={hover.item} unit={unit} timeZone={timeZone} />
      )}
      {hover !== null && nearby !== null && (
        <>
          <div className={cx(styles['row'], styles['laneRow'])} data-lane-row="">
            <span
              className={cx(
                styles['swatch'],
                nearby.lane.colourIndex === null
                  ? undefined
                  : styles[`s${String(nearby.lane.colourIndex + 1)}`],
              )}
            />
            <span className={cx(styles['name'])} data-name="">
              {nearby.lane.name}
            </span>
            <span className={cx(styles['value'])} data-value="">
              {rowValueText(nearby.lane.value, unit, formats?.[nearby.lane.key])}
            </span>
          </div>
          <div className={cx(styles['time'])} data-time="">
            {hover.tMs === null
              ? ''
              : `${formatDate(hover.tMs, timeZone)}, ${formatTime(hover.tMs, timeZone)} ${formatZoneShort(timeZone, hover.tMs)}`}
          </div>
          {nearby.near.map((r) => (
            <div key={r.key} className={cx(styles['row'])} data-row="">
              <span
                className={cx(
                  styles['swatch'],
                  r.colourIndex === null ? undefined : styles[`s${String(r.colourIndex + 1)}`],
                )}
              />
              <span className={cx(styles['name'])} data-name="">
                {r.name}
              </span>
              <span className={cx(styles['value'])} data-value="">
                {rowValueText(r.value, unit, formats?.[r.key])}
              </span>
            </div>
          ))}
          {nearby.more > 0 && (
            <div className={cx(styles['range'])} data-more="">
              {t('chart.tooltip.more', { count: nearby.more })}
            </div>
          )}
        </>
      )}
      {hover !== null && nearby === null && !('item' in hover && hover.item.kind === 'segment') && (
        <>
          <div className={cx(styles['time'])} data-time="">
            {hover.tMs === null
              ? ''
              : `${formatDate(hover.tMs, timeZone)}, ${formatTime(hover.tMs, timeZone)} ${formatZoneShort(timeZone, hover.tMs)}`}
          </div>
          {rows.slice(start, end).map((r, k) => {
            const paint = swatchPaint(scale, r.value);
            return (
              <div
                key={r.key}
                className={cx(styles['row'])}
                data-row=""
                data-selected={keyboard && start + k === selected ? '' : undefined}
                data-hovered={emphasis !== null && r.key === emphasis ? '' : undefined}
              >
                <span
                  className={cx(
                    styles['swatch'],
                    paint === null && r.colourIndex !== null
                      ? styles[`s${String(r.colourIndex + 1)}`]
                      : undefined,
                    paint?.kind === 'state' ? styles['swatchState'] : undefined,
                    paint?.kind === 'state' ? StateEncoding[paint.state].className : undefined,
                  )}
                  data-band={paint?.kind === 'state' ? paint.state : undefined}
                  ref={(el) => {
                    // The ramp's colour at the value, through CSSOM (T01-010).
                    if (el !== null) {
                      el.style.backgroundColor = paint?.kind === 'colour' ? paint.colour : '';
                    }
                  }}
                />
                <span className={cx(styles['name'])} data-name="">
                  {r.name}
                  {paint?.kind === 'state' && (
                    <span
                      className={cx(styles['band'], StateEncoding[paint.state].className)}
                      data-band-name=""
                    >
                      {' '}
                      {paint.text}
                    </span>
                  )}
                </span>
                <span className={cx(styles['value'])} data-value="">
                  {rowValueText(r.value, unit, formats?.[r.key])}
                </span>
              </div>
            );
          })}
          {stacked && n > 0 && (
            <div className={cx(styles['row'])} data-stacked-total="">
              <span className={cx(styles['swatch'])} />
              <span className={cx(styles['name'])}>{t('chart.tooltip.stackedTotal')}</span>
              <span className={cx(styles['value'])}>{formatValue(stackedTotal(rows), unit)}</span>
            </div>
          )}
          {n > TOOLTIP_ROWS && (
            <div className={cx(styles['range'])} data-range="">
              {t('chart.tooltip.range', { from: start + 1, to: end, total: n })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
