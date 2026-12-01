/**
 * A pie or donut in a measured cell (T22 §4.1–§4.3, T22-004, T22-007, T22-013; #175): the pie
 * area's size (whole CSS px; the caller's `sizeMemo` first) goes through `fitPie`, which merges the
 * wedges too thin to see into `other (n)`. The area holds the `ChartFrame` and the wedges' DOM layer
 * (`PieWedges`); beside it (under it in a narrow cell) the legend lists every wedge with its
 * patterned swatch, value and percent, and the aggregate's members as their own buttons, each acting
 * as that member's click. Under the cell, one line holds the coverage meter and the caller's notice.
 * Shift+T swaps the pie for the table view (`PanelTable` over the fit's rows), as the bar chart's.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import type { CategoryRow, PickEvent, PieSpec } from '../engine/api';
import {
  pieLayout,
  pieRowWhole,
  pieValueText,
  pieWhole,
  type PieWhole,
} from '../engine/canvas2d/pieLayout';
import { seriesColourIndex } from '../engine/canvas2d/seriesColour';
import { formatHourMinute, formatValue } from '../i18n/format';
import { t } from '../i18n/t';
import { useSelection } from '../inspector/host';
import { cx } from '../kit/cx';
import { inTextField } from '../kit/inTextField';
import { useTimeZone } from '../state/timeZone';
import { useTimeContext } from '../state/useTimeContext';
import { StateEncoding } from '../theme/stateEncoding';
import { useChartPatterns } from '../theme/useChartPatterns';
import { barHint, type BarContext } from '../vis/barAction';
import { fitPie, type PieFit, type PieModel } from '../vis/pie';
import categoryStyles from './CategoryChart.module.css';
import { ChartFrame, type FrameSize } from './ChartFrame';
import { CoverageMeter } from './CoverageMeter';
import { PanelTable } from './PanelTable';
import styles from './PieChart.module.css';
import { PieWedges, percentText, type PieWedgesHandle } from './PieWedges';

interface Fitted {
  readonly model: PieModel;
  readonly size: FrameSize | null;
  readonly fit: PieFit | null;
}

function refit(model: PieModel, size: FrameSize | null, prev: Fitted | null): Fitted {
  if (size === null) return { model, size, fit: prev?.model === model ? prev.fit : null };
  return { model, size, fit: fitPie(model, size) };
}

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
  const out = [percentText(row, o.whole)];
  for (const m of row.members ?? [])
    out.push(`${m.name} ${formatValue(m.value, o.model.spec.unit)}`);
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

const SWATCHES = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'] as const;

/**
 * A wedge's swatch classes: its colour (state, series or the aggregate's) and, under the "Patterns
 * on charts" preference (T21-003 as amended 2026-11-30), its pattern.
 */
function swatchOf(row: CategoryRow, pattern: string | undefined): string {
  const colour =
    row.members !== null
      ? styles['other']
      : row.state !== null
        ? cx(styles['state'], StateEncoding[row.state].className)
        : styles[SWATCHES[seriesColourIndex(row) % 8] ?? 's1'];
  return cx(styles['swatch'], colour, pattern === undefined ? undefined : styles[pattern]);
}

function Legend({
  title,
  spec,
  rows,
  selected,
  onPick,
}: {
  title: string;
  spec: PieSpec;
  rows: readonly CategoryRow[];
  selected: ReadonlySet<string>;
  onPick?: (e: PickEvent, returnFocus: HTMLElement | null) => void;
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
    >
      {rows.map((r, i) => {
        const keys = r.members === null ? [r.key] : r.members.map((m) => m.key);
        return (
          <li key={r.key}>
            <button
              type="button"
              className={cx(styles['entry'])}
              aria-pressed={keys.some((k) => selected.has(k))}
              data-legend-key={r.key}
              data-pattern={l.wedges[i]?.pattern}
              onClick={(e) => {
                click(r.key, e.currentTarget, e.detail);
              }}
            >
              <span
                className={swatchOf(r, patterns ? l.wedges[i]?.pattern : undefined)}
                aria-hidden="true"
              />
              {r.state !== null && r.state !== 'ok' && (
                <span
                  className={cx(styles['glyph'], StateEncoding[r.state].className)}
                  aria-hidden="true"
                >
                  {StateEncoding[r.state].glyph}
                </span>
              )}
              <span className={cx(styles['name'])}>
                {r.members === null ? r.name : t('pie.legend.other', { names: '' }).trim()}
              </span>
              <span className={cx(styles['figures'])}>
                {`${pieValueText(r, spec.unit)} · ${percentText(r, whole)}`}
              </span>
            </button>
            {r.members !== null && (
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
}): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const wedgesRef = useRef<PieWedgesHandle>(null);
  const listId = useId();
  const { window: ctxWindow } = useTimeContext();
  const timeZone = useTimeZone();
  const selection = useSelection();
  const selected = useMemo(() => new Set(selection?.keys ?? []), [selection]);
  const own = useRef<FrameSize | null>(null);
  const memo = sizeMemo ?? own;
  const [state, setState] = useState<Fitted>(() => refit(model, null, null));
  let current = state;
  if (state.model !== model) {
    current = refit(model, state.size, state);
    setState(current);
  }
  // eslint-disable-next-line react-hooks/immutability -- the memo is the caller's ref, kept for the pre-size (#90)
  useEffect(() => {
    const el = areaRef.current;
    if (el === null) return;
    const apply = (w: number, h: number): void => {
      const width = Math.floor(w);
      const height = Math.floor(h);
      if (!(width > 0) || !(height > 0)) return;
      memo.current = { width, height };
      setState((s) =>
        s.size?.width === width && s.size.height === height
          ? s
          : refit(s.model, { width, height }, s),
      );
    };
    const last = memo.current;
    if (last !== null) apply(last.width, last.height);
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r !== undefined) apply(r.width, r.height);
    });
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
  const spec = useMemo<PieSpec | null>(
    () => (fit === null ? null : { ...fit.spec, title }),
    [fit, title],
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
          <div className={cx(styles['container'])}>
            <div className={cx(styles['body'])}>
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
                      {...(pick === undefined ? {} : { onPick: pick })}
                    />
                  </div>
                )}
              </div>
              {fit !== null && spec !== null && (
                <Legend
                  title={title}
                  spec={spec}
                  rows={fit.data.categories}
                  selected={selected}
                  {...(pick === undefined ? {} : { onPick: pick })}
                />
              )}
            </div>
          </div>
        )}
      </div>
      <div className={cx(categoryStyles['under'])}>
        {fit !== null && <CoverageMeter coverage={fit.coverage} onNarrow={onNarrow} />}
        {notice !== null && (
          <p className={cx(styles['notice'])} role="status" data-pie-notice="">
            {notice}
          </p>
        )}
      </div>
    </div>
  );
}
