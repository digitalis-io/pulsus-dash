/**
 * The chart tooltip (DOM, not canvas; plan #58 §3.5): the time and the sorted rows, in up to
 * four columns; the list never moves with the pointer. Hidden from assistive technology: the crosshair slider's value text reads the same data.
 * A manual popover in the top layer, placed outside the panel so it never covers the plot
 * (`readout.ts`). A line's tooltip mode and sort (T27-016, #583): `all` lists the rows in `sort`
 * order, `single` only the hovered line's row (else the row nearest the pointer, `singleRow`),
 * `hidden` no card.
 */
import { useCallback, useId, useState, type Ref } from 'react';
import type {
  FieldFormats,
  FrameData,
  HoverRow,
  HoverEvent,
  PlotRect,
  StackStyle,
  TooltipMode,
  TooltipSort,
  Unit,
  TimeWindow,
  VisSpec,
} from '../engine/api';
import {
  formatClockSpan,
  formatDate,
  formatMoment,
  formatTime,
  formatValue,
  formatZoneShort,
} from '../i18n/format';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import styles from './ChartFrame.module.css';
import {
  hasCard,
  nearestLanes,
  rowValueText,
  rowWindow,
  singleRow,
  sortedRows,
  rowLabels,
  tooltipGrid,
} from './chartText';
import { StateLines } from './StateTooltip';
import { StateEncoding } from '../theme/stateEncoding';
import { shapeProps } from './Swatch';
import { hasOwnStyles, styleFor, type SwatchShape } from '../vis/style';
import { swatchPaint, type ColourScale } from './colourScale';
import { CopyHint } from './CopyHint';
import { grabRow, storedUnit } from './grabRow';
import { labelsThatFit, otherTime, seriesDetail } from './seriesDetail';
import { SeriesDetailCard } from './SeriesDetailCard';
import { useValueGrab } from './valueGrab';

export interface ChartTooltipProps {
  /** The chart's title, for its values as text (`C`). */
  readonly title?: string;
  /** What the chart's overlay says of the spot (#793): the first line, also without values. */
  readonly note?: {
    readonly text: string;
    readonly hint: string | null;
    readonly className: string;
  } | null;
  readonly hover: HoverEvent | null;
  readonly selected: number;
  /** The plot in the chart: the card's rows take the height over or under it. */
  readonly plot: PlotRect | null;
  readonly unit: Unit;
  /** Each row's field format by key (#421, ADR-0071); absent or null = `unit` for every row. */
  readonly formats?: FieldFormats | null;
  readonly timeZone: string;
  /** The span that the hover's time stands for: a bar's step (#849), a heatmap's column (#857); absent or null = an instant. */
  readonly span?: TimeWindow | null;
  /**
   * The rows are a stack's (T27-004): a "Stacked total" row follows them, of every row or of those
   * whose series are in a stack, by the stack that each is in (#565; null: none).
   */
  readonly stacked?: boolean | ((key: string) => StackStyle | null);
  /** The stack's sides on two axes (`stackSides`): a total for each; absent or null = one axis. */
  readonly sides?: StackSides | null;
  /**
   * The frame's colour scale (T30-007): each swatch takes the colour at its row's value, and with
   * thresholds the row names its band; null or absent = the series colours.
   */
  readonly scale?: ColourScale | null;
  /** The shape of a series' swatch by its style (`swatchShapes`, #565); null or absent = squares. */
  readonly shapes?: ((key: string) => SwatchShape) | null;
  /**
   * In 3D (owner decision 2026-11-30): the hovered lane first (or the keyboard's row), its value
   * and time, then the nearest few lanes at that time.
   */
  readonly lanes3d?: boolean;
  /**
   * The emphasised series (#535): the line under the pointer or the keyboard's row; its row is
   * marked `data-hovered`, and stands under the list where that hasn't room for it. Absent or null = none.
   */
  readonly emphasis?: string | null;
  /** T27-016: the card's mode; absent = `all`. */
  readonly mode?: TooltipMode;
  /** T27-016: the rows' order; absent = `desc`. */
  readonly sort?: TooltipSort;
  /** Each line's own line of another time (`TooltipSpec.pairs`): in `single` its value stands under the line's. */
  readonly pairs?: Readonly<Record<string, string>> | undefined;
  /** Of how many series the lines are a range (`TooltipSpec.of`): under the time. */
  readonly of?: string | undefined;
  /** The chart's data: in `single` the labels of the one series (`seriesDetail`). */
  readonly data?: FrameData | null;
  /** The rows are lines: in `single`, those that lie on the one shown are counted. */
  readonly lines?: boolean;
  /** No more than the time as the clock has it and the rows that are not 0: for a small chart of counts. */
  readonly plain?: boolean;
  readonly ref?: Ref<HTMLDivElement>;
}

/** The sides of a line on two axes: the right one's series, and each axis's unit. */
export interface StackSides {
  readonly right: ReadonlySet<string>;
  readonly units: { readonly left: Unit; readonly right: Unit };
}

/** The sides of `spec`'s series; null for a line on the one axis, or another kind. */
export function stackSides(spec: VisSpec): StackSides | null {
  if (spec.kind !== 'line') return null;
  const axis = (side: 'left' | 'right') => spec.axes?.find((a) => a.side === side);
  if (axis('right') === undefined) return null;
  const right = Object.entries(spec.seriesStyle ?? {}).filter(([, s]) => s.axis === 'right');
  if (right.length === 0) return null;
  return {
    right: new Set(right.map(([key]) => key)),
    units: { left: axis('left')?.unit ?? spec.unit, right: axis('right')?.unit ?? spec.unit },
  };
}

/** Which of `spec`'s series are in a stack: none, all in one, or each in its style's (#565). */
export function stackedRows(spec: VisSpec): boolean | ((key: string) => StackStyle | null) {
  if (spec.kind !== 'line') return false;
  if (!hasOwnStyles(spec)) return spec.style?.stack != null;
  return (key) => styleFor(spec, key, false).stack;
}

/**
 * The "Stacked total" rows: one per stack drawn (axis, mode and group, T27-004) of two or more series,
 * the left axis's first, by group; one series alone is no pile. The name says no more than it takes to
 * tell them apart: the axis when both have one, the group when its axis has several, and the mode when
 * two of them have one group name. It sums the values the rows show, a negated series' too, not the
 * shares: a percent stack gives its rows' unit.
 */
function stackedTotals(
  rows: readonly HoverRow[],
  stacked: boolean | ((key: string) => StackStyle | null),
  unit: Unit,
  sides: StackSides | null,
  formats: FieldFormats | null,
): readonly { readonly name: string; readonly value: number; readonly unit: Unit }[] {
  if (stacked === false) return [];
  type Pile = { side: 'left' | 'right'; mode: string; group: string; rows: HoverRow[] };
  const all = new Map<string, Pile>();
  for (const r of rows) {
    const st = stacked === true ? { mode: 'normal', group: '' } : stacked(r.key);
    // The sides of a band add up to nothing.
    if (st === null || st.mode === 'band') continue;
    const side = sides?.right.has(r.key) === true ? 'right' : 'left';
    const id = `${side}|${st.mode}|${st.group}`;
    const pile = all.get(id);
    if (pile === undefined) all.set(id, { side, mode: st.mode, group: st.group, rows: [r] });
    else pile.rows.push(r);
  }
  const order = (p: Pile): string => `${p.side}|${p.group}|${p.mode}`;
  const piles = [...all.values()]
    .filter((p) => p.rows.length >= 2)
    .sort((a, b) => (order(a) < order(b) ? -1 : 1));
  const both = new Set(piles.map((p) => p.side)).size > 1;
  return piles.map((p) => {
    const here = piles.filter((x) => x.side === p.side);
    const twins = here.filter((x) => x.group === p.group);
    const name = [
      t('chart.tooltip.stackedTotal'),
      ...(both ? [t(`chart.tooltip.stackedTotal.${p.side}`)] : []),
      ...(here.length > 1 ? [t('chart.tooltip.stackedTotal.group', { group: p.group })] : []),
      ...(twins.length > 1 && p.mode === 'percent'
        ? [t('chart.tooltip.stackedTotal.percent')]
        : []),
    ].join(', ');
    const axis = sides?.units[p.side] ?? unit;
    const shares = sides !== null && (p.mode === 'percent' || axis.kind === 'percent');
    const own = formats?.[p.rows[0]?.key ?? '']?.unit ?? unit;
    return { name, value: stackedTotal(p.rows), unit: shares ? own : axis };
  });
}

/** The stacked total of a hover's rows (T27-004): the sum of their own values (a missing one adds 0). */
export function stackedTotal(rows: readonly { readonly value: number }[]): number {
  return rows.reduce((s, r) => (Number.isNaN(r.value) ? s : s + r.value), 0);
}

/** How many other lines have the value of `one` at this time, on its axis: they lie on it. */
function sameValue(
  rows: readonly HoverRow[],
  one: HoverRow,
  pair: HoverRow | undefined,
  stacked: boolean | ((key: string) => StackStyle | null),
  sides: StackSides | null,
): number {
  const isPiled = (r: HoverRow): boolean =>
    typeof stacked === 'function' ? stacked(r.key) !== null : stacked;
  if (isPiled(one)) return 0;
  const isRight = (r: HoverRow): boolean => sides?.right.has(r.key) === true;
  const at = one.drawn ?? one.value;
  return rows.filter(
    (r) =>
      r !== one &&
      r !== pair &&
      (r.drawn ?? r.value) === at &&
      !isPiled(r) &&
      isRight(r) === isRight(one),
  ).length;
}

export function ChartTooltip({
  title = '',
  note = null,
  hover,
  selected,
  plot,
  unit,
  formats = null,
  timeZone,
  span = null,
  stacked = false,
  sides = null,
  scale = null,
  shapes = null,
  lanes3d = false,
  emphasis = null,
  mode = 'all',
  sort = 'desc',
  pairs,
  of,
  data = null,
  lines = false,
  plain = false,
  ref,
}: ChartTooltipProps) {
  // Under a colour scale a swatch is its paint, a square.
  const shapeOf = (key: string): SwatchShape | null =>
    scale === null && shapes !== null ? shapes(key) : null;
  const card = hasCard(hover, mode, sort, selected, lanes3d);
  const shown = card ? hover : null;
  const ordered = shown === null ? [] : sortedRows(shown.rows, sort);
  const keyboard = shown?.source === 'keyboard';
  // The 3D lane: the hovered lane's row, or the keyboard's selected row.
  const laneKey =
    !lanes3d || shown === null || !('rows' in shown)
      ? undefined
      : keyboard
        ? ordered[selected]?.key
        : 'lane' in shown
          ? shown.lane
          : undefined;
  const nearby =
    laneKey === undefined || shown === null ? null : nearestLanes(shown.rows, laneKey, sort);
  // `single` in 2D (T27-016): the one row, no stacked total and no row range.
  const one =
    mode !== 'single' || shown === null || shown.tMs === null || 'item' in shown
      ? null
      : lanes3d
        ? (nearby?.lane ?? null)
        : singleRow(shown, ordered, selected);
  const pairKey = one === null ? undefined : pairs?.[one.key];
  const pair = pairKey === undefined ? undefined : ordered.find((r) => r.key === pairKey);
  const rows = one === null ? ordered : pair === undefined ? [one] : [one, pair];
  const drawn =
    plain && !keyboard && rows.some((r) => r.value !== 0)
      ? rows.filter((r) => r.value !== 0)
      : rows;
  const n = drawn.length;
  const timeText = (tMs: number): string => {
    if (plain) {
      const [at, step] = span === null ? [tMs, 0] : [span.fromMs, span.toMs - span.fromMs];
      if (step < 60_000) return formatTime(at, timeZone);
      // Bars of half an hour and more are those of several days.
      return formatMoment(at, step < 30 * 60_000 ? at : 0, timeZone);
    }
    const zone = formatZoneShort(timeZone, tMs);
    const day = formatDate(tMs, timeZone);
    if (span === null) return `${day}, ${formatTime(tMs, timeZone)} ${zone}`;
    const text = formatClockSpan(span.fromMs, span.toMs, timeZone);
    // It has the days and the zones itself when its ends differ in them.
    const whole = formatDate(span.fromMs, timeZone) !== formatDate(span.toMs, timeZone);
    const zones = formatZoneShort(timeZone, span.fromMs) !== formatZoneShort(timeZone, span.toMs);
    return `${whole ? '' : `${formatDate(span.fromMs, timeZone)}, `}${text}${zones ? '' : ` ${zone}`}`;
  };
  // A heatmap's column of several steps (#857).
  const steps = shown !== null && 'steps' in shown ? shown.steps : undefined;
  const totals = one === null ? stackedTotals(rows, stacked, unit, sides, formats) : [];
  const id = useId();
  useValueGrab(
    shown === null
      ? null
      : () => ({
          title,
          tMs: shown.tMs,
          timeZone,
          // Every row, not only the 20 the card has room for.
          rows: [
            ...rows.map((r) => {
              const format = formats?.[r.key];
              return grabRow(data, r, rowValueText(r.value, unit, format), format?.unit ?? unit);
            }),
            ...totals.map((x) => ({
              ...x,
              shown: formatValue(x.value, x.unit),
              unit: storedUnit(x.unit),
              isTotal: true as const,
            })),
          ],
          // A state timeline's card has lines and no rows: its text as it stands.
          lines:
            'item' in shown
              ? // The time is above already, the key's hint is not a value.
                Array.from(
                  document
                    .getElementById(id)
                    ?.querySelectorAll(':scope > :not([data-time], [data-copy-hint])') ?? [],
                  (el) =>
                    Array.from(el.children.length === 0 ? [el] : el.children, (c) => c.textContent)
                      .filter((x) => x !== '')
                      .join('  '),
                )
              : [],
        }),
  );
  // Measured as the card opens (its time line comes into the page), not at every move: the list keeps
  // its form.
  const [height, setHeight] = useState(Infinity);
  const [plotY, plotH] = [plot?.y ?? 0, plot?.height ?? 0];
  const measure = useCallback(
    (time: HTMLDivElement | null) => {
      const host = time?.parentElement?.parentElement;
      if (!host) return;
      const top = host.getBoundingClientRect().top + plotY;
      setHeight(Math.max(top, globalThis.innerHeight - top - plotH));
    },
    [plotY, plotH],
  );
  const same = one !== null && lines ? sameValue(ordered, one, pair, stacked, sides) : 0;
  const detail = one === null ? null : seriesDetail(data, one);
  const grid = tooltipGrid(n, globalThis.innerWidth, height);
  const { columns } = grid;
  const label = one === null && nearby === null ? rowLabels(rows) : null;
  const [start, end] = rowWindow(n, columns * grid.rows, keyboard ? selected : null);
  const listed = drawn.slice(start, end);
  // The hovered line's row, where the list hasn't room for it.
  const apart =
    emphasis === null || listed.some((r) => r.key === emphasis)
      ? undefined
      : rows.find((r) => r.key === emphasis);
  const swatch = (r: HoverRow) => {
    const paint = swatchPaint(scale, r.value);
    return (
      <span
        {...shapeProps(
          shapeOf(r.key),
          cx(
            styles['swatch'],
            paint === null && r.colourIndex !== null
              ? styles[`s${String(r.colourIndex + 1)}`]
              : undefined,
            paint?.kind === 'state' ? styles['swatchState'] : undefined,
            paint?.kind === 'state' ? StateEncoding[paint.state].className : undefined,
          ),
        )}
        data-band={paint?.kind === 'state' ? paint.state : undefined}
        ref={(el) => {
          // The ramp's colour at the value, through CSSOM (T01-010).
          if (el !== null) {
            el.style.backgroundColor = paint?.kind === 'colour' ? paint.colour : '';
          }
        }}
      />
    );
  };
  const band = (r: HoverRow) => {
    const paint = swatchPaint(scale, r.value);
    return (
      paint?.kind === 'state' && (
        <span
          className={cx(styles['band'], StateEncoding[paint.state].className)}
          data-band-name=""
        >
          {' '}
          {paint.text}
        </span>
      )
    );
  };
  const text = (r: HoverRow): string => rowValueText(r.value, unit, formats?.[r.key]);
  const row = (r: HoverRow, selectedRow: boolean) => (
    <div
      key={r.key}
      className={cx(styles['row'])}
      data-row=""
      data-selected={selectedRow ? '' : undefined}
      data-hovered={emphasis !== null && r.key === emphasis ? '' : undefined}
    >
      {swatch(r)}
      <span className={cx(styles['name'])} data-name="">
        {label?.values.get(r.key) ?? r.name}
        {band(r)}
      </span>
      <span className={cx(styles['value'])} data-value="">
        {text(r)}
      </span>
    </div>
  );
  return (
    <div
      ref={ref}
      id={id}
      className={cx(styles['tooltip'], styles['readout'], plain && styles['plain'])}
      data-chart-tooltip=""
      popover="manual"
      aria-hidden="true"
      hidden={!card && note === null}
    >
      {note !== null && (
        <div className={cx(styles['note'], note.className)} data-alert-tip="">
          <span>{note.text}</span>
          {note.hint !== null && <span className={cx(styles['noteHint'])}>{note.hint}</span>}
        </div>
      )}
      {shown !== null && 'item' in shown && shown.item.kind === 'segment' && (
        <StateLines item={shown.item} unit={unit} timeZone={timeZone} />
      )}
      {shown !== null && one !== null && detail !== null && (
        <SeriesDetailCard
          time={shown.tMs === null ? '' : timeText(shown.tMs)}
          steps={steps}
          isLane={lanes3d}
          isSelected={keyboard}
          isHovered={emphasis === one.key}
          swatch={swatch(one)}
          value={text(one)}
          band={band(one)}
          detail={detail}
          pair={
            pair === undefined
              ? null
              : { swatch: swatch(pair), value: text(pair), when: otherTime(data, pair) }
          }
          same={same}
          most={labelsThatFit(
            globalThis.innerHeight,
            [pair !== undefined, detail.head !== '', same > 0, steps !== undefined].filter(Boolean)
              .length,
          )}
        />
      )}
      {shown !== null && one === null && nearby !== null && (
        <>
          <div className={cx(styles['row'], styles['laneRow'])} data-lane-row="">
            <span
              {...shapeProps(
                shapeOf(nearby.lane.key),
                cx(
                  styles['swatch'],
                  nearby.lane.colourIndex === null
                    ? undefined
                    : styles[`s${String(nearby.lane.colourIndex + 1)}`],
                ),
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
            {shown.tMs === null ? '' : timeText(shown.tMs)}
          </div>
          {nearby.near.map((r) => (
            <div key={r.key} className={cx(styles['row'])} data-row="">
              <span
                {...shapeProps(
                  shapeOf(r.key),
                  cx(
                    styles['swatch'],
                    r.colourIndex === null ? undefined : styles[`s${String(r.colourIndex + 1)}`],
                  ),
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
      {shown !== null &&
        one === null &&
        nearby === null &&
        !('item' in shown && shown.item.kind === 'segment') && (
          <>
            <div className={cx(styles['time'])} data-time="" ref={measure}>
              {shown.tMs === null ? '' : timeText(shown.tMs)}
            </div>
            {of !== undefined && (
              <div className={cx(styles['time'])} data-of="">
                {of}
              </div>
            )}
            {label !== null && label.label !== '' && (
              <div className={cx(styles['range'])} data-label="">
                {label.label}
              </div>
            )}
            {steps !== undefined && (
              <div className={cx(styles['range'])} data-steps="">
                {t('chart.highestOf', { n: steps })}
              </div>
            )}
            <div
              className={cx(styles['rows'])}
              data-columns={columns}
              ref={(el) => {
                el?.style.setProperty('--rows', String(Math.ceil(listed.length / columns)));
              }}
            >
              {listed.map((r, k) => row(r, keyboard && start + k === selected))}
            </div>
            {(plain ? [] : totals).map((x) => (
              <div key={x.name} className={cx(styles['row'])} data-stacked-total="">
                <span {...shapeProps(shapes === null ? null : 'none', styles['swatch'])} />
                <span className={cx(styles['name'])}>{x.name}</span>
                <span className={cx(styles['value'])}>{formatValue(x.value, x.unit)}</span>
              </div>
            ))}
            {listed.length < n && (
              <div className={cx(styles['rest'])}>
                <span className={cx(styles['range'])} data-range="">
                  {start === 0
                    ? t('chart.tooltip.more', { count: n - end })
                    : t('chart.tooltip.range', { from: start + 1, to: end, total: n })}
                </span>
                {apart !== undefined && (
                  <div className={cx(styles['apart'])} data-apart="">
                    {row(apart, false)}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      {card && one === null && !plain && <CopyHint />}
    </div>
  );
}
