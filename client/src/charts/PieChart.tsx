/**
 * A pie or donut in a measured cell (T22 §4.1–§4.3, T22-004, T22-007, T22-013; #175): the pie
 * cell's size goes through `pieRoom` and `fitPie`, which merges the wedges too thin to see into `other (n)`;
 * the area's own size (whole CSS px; the caller's `sizeMemo` first) is what they are drawn in, and decides nothing. The area holds the `ChartFrame` and the wedges' DOM layer
 * (`PieWedges`); beside it (under it in a narrow cell) the legend lists every wedge with its
 * patterned swatch, value and percent, and the aggregate's members as their own buttons, each acting
 * as that member's click. Under the cell, one line holds the coverage meter and the caller's notice.
 * Shift+T swaps the pie for the table view (`PanelTable` over the fit's rows), as the bar chart's.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import type { CategoryRow, PickEvent, PieSpec } from '../engine/api';
import {
  pieLayout,
  pieRowShare,
  pieRowWhole,
  pieValueText,
  pieWhole,
  type PieWhole,
} from '../engine/canvas2d/pieLayout';
import { formatHourMinute } from '../i18n/format';
import { t } from '../i18n/t';
import { useSelection } from '../inspector/host';
import { cx } from '../kit/cx';
import { inTextField } from '../kit/inTextField';
import { useTimeZone } from '../state/timeZone';
import { useTimeContext } from '../state/useTimeContext';
import { StateEncoding } from '../theme/stateEncoding';
import { useChartPatterns } from '../theme/useChartPatterns';
import { barHint, type BarContext } from '../vis/barAction';
import { formatField, formatOf, mappedText } from '../vis/fieldFormat';
import { fitPie, hasLongTexts, isLongText, pieRoom, type PieFit, type PieModel } from '../vis/pie';
import { coverageText } from '../vis/reduce';
import categoryStyles from './CategoryChart.module.css';
import { ChartFrame, type FrameSize } from './ChartFrame';
import { CoverageMeter } from './CoverageMeter';
import { PanelTable } from './PanelTable';
import styles from './PieChart.module.css';
import type { SwatchEdit } from './SeriesTable';
import { useGlowAllowed } from './useAreaAllowed';
import { PieWedges, percentText, wedgeColour, type PieWedgesHandle } from './PieWedges';

interface Fitted {
  readonly model: PieModel;
  /** The pie area's size: what the pie and its hit areas are drawn in. */
  readonly size: FrameSize | null;
  /** The size of the cell that holds the pie and its legend: what merges goes by it alone (`pieRoom`). */
  readonly cell: FrameSize | null;
  readonly fit: PieFit | null;
}

function refit(model: PieModel, cell: FrameSize | null): PieFit | null {
  if (cell === null) return null;
  return fitPie(model, pieRoom(cell, model.all.length, hasLongTexts(model.spec)));
}

const sameSize = (a: FrameSize | null, b: FrameSize | null): boolean =>
  a?.width === b?.width && a?.height === b?.height;

/**
 * A wedge's tooltip lines after its name, value and state: its percent; for `other (n)` each
 * member's name and value; the filter hint (with a `context`); the window the parts are reduced
 * over (T22-011: a pie has no time axis).
 */
export function wedgeLines(
  row: CategoryRow,
  o: {
    readonly model: PieModel;
    readonly whole: PieWhole;
    readonly context?: Omit<BarContext, 'model'>;
    readonly window: { readonly fromMs: number; readonly toMs: number };
    readonly timeZone: string;
  },
): string[] {
  const { fieldFormat, unit } = o.model.spec;
  const out = [percentText(row, o.whole)];
  for (const m of row.members ?? [])
    out.push(`${m.name} ${formatField(m.value, formatOf(fieldFormat, m.key, unit))}`);
  if (o.context !== undefined) {
    const hint = barHint(row, { model: o.model, surface: o.context.surface });
    if (hint !== null) out.push(hint);
  }
  const w = o.context?.window ?? o.window;
  out.push(
    t('bar.reducedOver', {
      range: `${formatHourMinute(w.fromMs, o.timeZone)} – ${formatHourMinute(w.toMs, o.timeZone)}`,
    }),
  );
  return out;
}

/**
 * A wedge's swatch classes: its colour (`wedgeColour`) and, under the "Patterns on charts"
 * preference (T21-003 as amended 2026-11-30), its pattern.
 */
function swatchOf(row: CategoryRow, pattern: string | undefined): string {
  return cx(
    styles['swatch'],
    wedgeColour(row),
    pattern === undefined ? undefined : styles[pattern],
  );
}

function Legend({
  title,
  spec,
  rows,
  selected,
  hot,
  onHot,
  onPick,
  swatchEdit,
}: {
  title: string;
  spec: PieSpec;
  rows: readonly CategoryRow[];
  selected: ReadonlySet<string>;
  /** The lit wedge's key (the pointer over a wedge or an entry); null: none. */
  hot: string | null;
  onHot: (key: string | null) => void;
  onPick?: (e: PickEvent, returnFocus: HTMLElement | null) => void;
  /** In Edit mode: the button over an entry's swatch that sets its colour (T28-004); `other (n)` has none. */
  swatchEdit: SwatchEdit | undefined;
}) {
  const l = pieLayout(rows, 1, 1, false);
  const patterns = useChartPatterns();
  const whole = pieRowWhole(rows);
  const click = (key: string, el: HTMLElement, detail: number): void => {
    onPick?.({ keys: [key], gesture: 'click', source: detail === 0 ? 'keyboard' : 'pointer' }, el);
  };
  return (
    <ul
      className={cx(styles['legend'])}
      aria-label={t('pie.legend.label', { title })}
      data-pie-legend=""
      onPointerLeave={() => {
        onHot(null);
      }}
    >
      {rows.map((r, i) => {
        const keys = r.members === null ? [r.key] : r.members.map((m) => m.key);
        return (
          <li
            key={r.key}
            className={cx(styles['item'])}
            data-hot={hot === r.key ? '' : undefined}
            data-zero={pieRowShare(r, whole) > 0 ? undefined : ''}
          >
            {r.members === null && swatchEdit?.button(r)}
            <button
              type="button"
              className={cx(styles['entry'])}
              {...(r.members === null ? swatchEdit?.rowKeys : {})}
              data-row-button=""
              aria-pressed={keys.some((k) => selected.has(k))}
              data-legend-key={r.key}
              data-pattern={l.wedges[i]?.pattern}
              onPointerEnter={() => {
                onHot(r.key);
              }}
              onFocus={() => {
                onHot(r.key);
              }}
              onBlur={() => {
                onHot(null);
              }}
              onClick={(e) => {
                click(r.key, e.currentTarget, e.detail);
              }}
            >
              <span
                className={swatchOf(r, patterns ? l.wedges[i]?.pattern : undefined)}
                aria-hidden="true"
              />
              <span className={cx(styles['name'])}>
                {r.state !== null && r.state !== 'ok' && (
                  <span
                    className={cx(styles['glyph'], StateEncoding[r.state].className)}
                    aria-hidden="true"
                  >
                    {`${StateEncoding[r.state].glyph} `}
                  </span>
                )}
                {r.members === null
                  ? r.name
                  : t('pie.legend.otherOf', { names: r.members.map((m) => m.name).join(', ') })}
              </span>
              <span
                className={cx(
                  styles['value'],
                  r.members === null &&
                    isLongText(mappedText(r.value, formatOf(spec.fieldFormat, r.key, spec.unit))) &&
                    styles['mapped'],
                )}
              >
                {pieValueText(r, formatOf(spec.fieldFormat, r.key, spec.unit))}
              </span>
              <span className={cx(styles['percent'])}>{percentText(r, whole)}</span>
            </button>
            {/* The aggregate's members as their own buttons, while it holds a share. */}
            {r.members !== null && pieRowShare(r, whole) > 0 && (
              <div className={cx(styles['members'])} data-pie-members="">
                {r.members.map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    className={cx(styles['member'])}
                    aria-pressed={selected.has(m.key)}
                    data-member-key={m.key}
                    onClick={(e) => {
                      click(m.key, e.currentTarget, e.detail);
                    }}
                  >
                    {m.name}
                  </button>
                ))}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function PieChart({
  model,
  title,
  onNarrow,
  sizeMemo,
  onPick,
  context,
  table = false,
  onTable,
  notice = null,
  swatchEdit,
}: {
  model: PieModel;
  title: string;
  onNarrow: () => void;
  sizeMemo?: { current: FrameSize | null };
  /** A wedge, legend entry or row pick, with the drawn wedges (`other (n)` among them). */
  onPick?: (e: PickEvent, returnFocus: HTMLElement | null, drawn: readonly CategoryRow[]) => void;
  /** For the tooltip's filter hint; absent: none. */
  context?: Omit<BarContext, 'model'>;
  table?: boolean;
  onTable?: (on: boolean) => void;
  /** A line under the pie (the caller's); null for none. */
  notice?: string | null;
  /** The legend's swatches as buttons that set their slices' colours; absent: plain swatches. */
  swatchEdit?: SwatchEdit | undefined;
}): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const cellRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const wedgesRef = useRef<PieWedgesHandle>(null);
  const listId = useId();
  const { window: ctxWindow } = useTimeContext();
  const timeZone = useTimeZone();
  const selection = useSelection();
  const selected = useMemo(() => new Set(selection?.keys ?? []), [selection]);
  const own = useRef<FrameSize | null>(null);
  const memo = sizeMemo ?? own;
  const [state, setState] = useState<Fitted>({ model, size: null, cell: null, fit: null });
  // The lit wedge's key: the pointer over a wedge or a legend entry, or a focused entry.
  const [hot, setHot] = useState<string | null>(null);
  let current = state;
  if (state.model !== model) {
    current = { ...state, model, fit: refit(model, state.cell) };
    setState(current);
  }
  // eslint-disable-next-line react-hooks/immutability -- the memo is the caller's ref, kept for the pre-size (#90)
  useEffect(() => {
    const el = areaRef.current;
    const cellEl = cellRef.current;
    if (el === null || cellEl === null) return;
    const apply = (w: number, h: number): void => {
      const width = Math.floor(w);
      const height = Math.floor(h);
      if (!(width > 0) || !(height > 0)) return;
      const next = { width, height };
      memo.current = next;
      setState((s) => (sameSize(s.size, next) ? s : { ...s, size: next }));
    };
    const last = memo.current;
    if (last !== null) apply(last.width, last.height);
    const ro = new ResizeObserver((entries) => {
      for (const { target, contentRect: r } of entries) {
        if (target === el) apply(r.width, r.height);
        else if (r.width > 0 && r.height > 0) {
          const cell = { width: r.width, height: r.height };
          setState((s) => (sameSize(s.cell, cell) ? s : { ...s, cell, fit: refit(s.model, cell) }));
        }
      }
    });
    ro.observe(cellEl);
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [memo, table]);
  const { fit, size } = current;
  const drawn = fit?.data.categories;
  const pick = useMemo(
    () =>
      onPick === undefined || drawn === undefined
        ? undefined
        : (e: PickEvent, returnFocus: HTMLElement | null): void => {
            onPick(e, returnFocus, drawn);
          },
    [onPick, drawn],
  );
  // Forced colours: the engine draws every style as a plain, level `clean`, and so lie the hit areas.
  const plain = !useGlowAllowed();
  const spec = useMemo<PieSpec | null>(
    () => (fit === null ? null : { ...fit.spec, title, ...(plain ? { style: 'clean' } : {}) }),
    [fit, title, plain],
  );
  const whole = useMemo(() => pieWhole(model.all.map((x) => x.value)), [model]);
  const lines = useMemo(
    () =>
      (row: CategoryRow): readonly string[] =>
        wedgeLines(row, {
          model,
          whole,
          ...(context === undefined ? {} : { context }),
          window: ctxWindow,
          timeZone,
        }),
    [model, whole, context, ctxWindow, timeZone],
  );
  // Shift+T flips the table (native listener: the root is no control of its own).
  const tableRef = useRef({ table, onTable });
  useLayoutEffect(() => {
    tableRef.current = { table, onTable };
  });
  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    const onKey = (e: KeyboardEvent): void => {
      const cur = tableRef.current;
      if (cur.onTable === undefined || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key !== 'T' && e.key !== 't') return;
      if (inTextField(e.target)) return;
      e.preventDefault();
      cur.onTable(!cur.table);
    };
    root.addEventListener('keydown', onKey);
    return () => {
      root.removeEventListener('keydown', onKey);
    };
  }, []);
  const shown = useRef(table);
  useEffect(() => {
    if (shown.current === table) return;
    shown.current = table;
    const root = rootRef.current;
    const to = table
      ? root?.querySelector<HTMLElement>('[role=grid]')
      : root?.querySelector<HTMLElement>('[data-pie-list]');
    to?.focus();
  }, [table]);
  const onRow =
    pick === undefined
      ? undefined
      : (key: string, source: 'pointer' | 'keyboard', el: HTMLElement): void => {
          pick({ keys: [key], gesture: 'click', source }, el);
        };
  return (
    <div
      ref={rootRef}
      className={cx(categoryStyles['root'])}
      data-category-chart=""
      data-pie-chart=""
    >
      <div className={cx(categoryStyles['cell'])} data-category-cell="">
        {table && fit !== null && (
          <PanelTable
            rows={fit.rows}
            title={title}
            selected={selected}
            {...(onRow === undefined ? {} : { onRow })}
            onClose={() => onTable?.(false)}
          />
        )}
        {!table && (
          <div ref={cellRef} className={cx(styles['container'])} data-pie-cell="">
            <div
              className={cx(styles['body'])}
              data-long-texts={spec !== null && hasLongTexts(spec) ? '' : undefined}
            >
              <div ref={areaRef} className={cx(styles['area'])} data-pie-area="">
                {fit !== null && spec !== null && size !== null && (
                  <div ref={hostRef} className={cx(styles['host'])}>
                    <ChartFrame spec={spec} data={fit.data} fill sizeMemo={memo} />
                    <PieWedges
                      ref={wedgesRef}
                      id={listId}
                      spec={spec}
                      rows={fit.data.categories}
                      size={size}
                      hostRef={hostRef}
                      selected={selected}
                      lines={lines}
                      hot={hot}
                      onHot={setHot}
                      {...(pick === undefined ? {} : { onPick: pick })}
                    />
                  </div>
                )}
              </div>
              {fit !== null && spec !== null && (
                <Legend
                  swatchEdit={swatchEdit}
                  title={title}
                  spec={spec}
                  rows={fit.data.categories}
                  selected={selected}
                  hot={hot}
                  onHot={setHot}
                  {...(pick === undefined ? {} : { onPick: pick })}
                />
              )}
            </div>
          </div>
        )}
      </div>
      <div className={cx(categoryStyles['under'])}>
        {/* A pie's meter shows only what it discloses: a whole of every part needs no `100 %`
            (T22 §4.2, the pie and donut finish); the table view still has every part. */}
        {fit !== null && coverageText(fit.coverage) !== t('coverage.complete') && (
          <CoverageMeter coverage={fit.coverage} onNarrow={onNarrow} />
        )}
        {notice !== null && (
          <p className={cx(styles['notice'])} role="status" data-pie-notice="">
            {notice}
          </p>
        )}
      </div>
    </div>
  );
}
