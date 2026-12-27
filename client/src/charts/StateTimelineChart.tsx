/**
 * A state timeline in its cell (T21 §4.2, T21-005, T21-008; #170): the `ChartFrame` over the data
 * with the key memory's vanished series appended, then one line with the legend, the info button
 * and the pager, and, when there is anything to disclose, the coverage meter's line: "k reduced
 * marks (n parts): hover or zoom to identify" and "N series no longer returned" (the frame's own
 * notice reads "Showing 500 of N series" past the cap).
 * A page with watch, degraded or failing rows shows that state's glyph on the pager, so a breach
 * on another page is never out of sight.
 *
 * Shift+T anywhere in the chart (not in a text field) swaps the chart for the table of every part,
 * with Export CSV (VIZ-066); the panel's menu does the same through `table`/`onTable`.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import type { Completeness } from '../data/decode';
import type { FrameData, SeriesFrame } from '../data/frames';
import type { EventMarker, FrameSummary, StateTimelineSpec } from '../engine/api';
import { t } from '../i18n/t';
import { useSelection } from '../inspector/host';
import { size } from '../styles/tokens';
import { cx } from '../kit/cx';
import { IconButton } from '../kit/IconButton';
import { inTextField } from '../kit/inTextField';
import { Tooltip } from '../kit/Tooltip';
import { useTimeContext } from '../state/useTimeContext';
import { StateEncoding } from '../theme/stateEncoding';
import { VanishedKeys } from '../boards/vanished';
import { namedSeries } from '../vis/legendFormat';
import { gapStep, newestAt } from '../vis/transforms/stateRuns';
import { stateLegend, stateTable } from '../vis/transforms/stateTable';
import { ChartFrame, type ChartFrameProps, type FrameSize } from './ChartFrame';
import { PanelTable } from './PanelTable';
import { StateLegend } from './StateLegend';
import { px } from './valueY';
import styles from './StateTimelineChart.module.css';

export interface StateTimelineChartProps extends Pick<
  ChartFrameProps,
  'onInspect' | 'onEmptyClick' | 'pending' | 'fetching' | 'overlay'
> {
  readonly spec: StateTimelineSpec;
  readonly data: FrameData;
  /** The run's completeness: only a complete refresh marks keys vanished (T21-008 (b)). */
  readonly completeness: Completeness;
  /** The board panel; absent on Explore. */
  readonly panelId?: string;
  /** The expanded query text: with the panel and the window span, the key memory's context. */
  readonly query: string;
  readonly fill?: boolean;
  readonly sizeMemo?: { current: FrameSize | null };
  readonly events?: readonly EventMarker[];
  readonly legendFormat?: string | null;
  /** The table view, held by the caller (the panel menu); absent: this chart holds it. */
  readonly table?: boolean;
  readonly onTable?: (on: boolean) => void;
}

const NONE: readonly SeriesFrame[] = [];

export function StateTimelineChart(p: StateTimelineChartProps): JSX.Element {
  const { spec, data, completeness, panelId, query } = p;
  const rootRef = useRef<HTMLDivElement>(null);
  const { window: win } = useTimeContext();
  const span = win.toMs - win.fromMs;
  // In memory only, for this chart's life (T21-008 (b)).
  const [keys] = useState(() => new VanishedKeys());
  const series = data.kind === 'series' ? data.series : NONE;
  // T21-008 (b): the key memory's context is (panel, expanded query, window span).
  const context = JSON.stringify([panelId ?? '', query, span]);
  const legendFormat = p.legendFormat ?? null;
  // Rows are named as the line legend names series (#204): the panel's template, a series' own
  // name (a per-ref template) first.
  const shown = useMemo(
    () => namedSeries(keys.apply(context, series, completeness), legendFormat),
    [keys, context, series, completeness, legendFormat],
  );
  const frameData = useMemo<FrameData>(
    () => (data.kind === 'series' && shown !== data.series ? { ...data, series: shown } : data),
    [data, shown],
  );
  const [page, setPage] = useState(0);
  const [summary, setSummary] = useState<FrameSummary | null>(null);
  const states = summary?.states ?? null;
  const pages = states?.pages ?? 1;
  const at = Math.min(page, pages - 1);
  const engineSpec = useMemo<StateTimelineSpec>(() => ({ ...spec, page: at }), [spec, at]);
  const legend = useMemo(() => stateLegend(shown, spec.mappings, spec.unit), [shown, spec]);
  const [ownTable, setOwnTable] = useState(false);
  const table = p.table ?? ownTable;
  const onTable = p.onTable ?? setOwnTable;
  const selection = useSelection();
  const selected = useMemo(() => new Set(selection?.keys ?? []), [selection]);
  const step = data.kind === 'series' ? data.stepMs : undefined;
  const asOfMs = data.kind === 'series' ? data.asOfMs : undefined;
  const rows = useMemo(
    () =>
      table
        ? stateTable(
            panelId ?? '',
            shown.slice(0, 500),
            spec.mappings,
            gapStep(step, shown),
            win,
            spec.unit,
            newestAt(asOfMs, win.toMs, win.toMs),
          )
        : null,
    [table, panelId, shown, spec, step, win, asOfMs],
  );

  // Shift+T flips the table (a native listener: the root is no control of its own).
  const tableRef = useRef({ table, onTable });
  useLayoutEffect(() => {
    tableRef.current = { table, onTable };
  });
  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (!e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.key !== 'T' && e.key !== 't') || inTextField(e.target)) return;
      e.preventDefault();
      tableRef.current.onTable(!tableRef.current.table);
    };
    root.addEventListener('keydown', onKey);
    return () => {
      root.removeEventListener('keydown', onKey);
    };
  }, []);
  // Focus follows the swap: the grid when it opens, the chart's slider when it closes.
  const was = useRef(table);
  useEffect(() => {
    if (was.current === table) return;
    was.current = table;
    const root = rootRef.current;
    (table
      ? root?.querySelector<HTMLElement>('[role=grid]')
      : root?.querySelector<HTMLElement>('[role=slider]')
    )?.focus();
  }, [table]);

  const meter: string[] = [];
  if (states !== null) {
    // First, as a narrow panel cuts the end (#857).
    if (states.widened === true) meter.push(t('state.widenedMeter'));
    if (states.reduced > 0) {
      meter.push(t('state.reducedMeter', { k: states.reduced, n: states.reducedParts }));
    }
    if (states.vanished > 0) meter.push(t('state.vanishedMeter', { n: states.vanished }));
  }
  const meterText = meter.join(' · ');
  // The line takes height from the rows, so it can push the very row it is about to the next page. Once it was there
  // for this size and query its room stays, until a page has every row and none needs it: else the two layouts
  // would follow each other without end (CSSOM; no state, so no draw of its own).
  const lineRef = useRef<HTMLDivElement>(null);
  const room = useRef({ of: '', px: 0 });
  useLayoutEffect(() => {
    const [root, line] = [rootRef.current, lineRef.current];
    if (root === null || line === null) return;
    const of = `${String(root.offsetWidth)} ${String(root.offsetHeight)} ${context}`;
    if (room.current.of !== of || (meterText === '' && pages === 1)) room.current = { of, px: 0 };
    line.style.minHeight = '';
    line.style.display = '';
    if (meterText !== '') {
      room.current.px = Math.max(room.current.px, line.offsetHeight, size['control']);
    }
    const { px: kept } = room.current;
    if (kept === 0) line.style.display = 'none';
    else line.style.minHeight = px(kept);
  });
  const alerts = (states?.pageWorst ?? [])
    .map((s, i) => ({ s, i }))
    .filter((x) => x.s !== null && x.i !== at);
  return (
    <div ref={rootRef} className={cx(styles['root'])} data-state-chart="">
      <div className={cx(styles['cell'], p.fill === true ? undefined : styles['fixed'])}>
        {table ? (
          <PanelTable
            rows={rows}
            title={spec.title}
            caption={t('state.table.caption', { n: rows?.rows.length ?? 0 })}
            selected={selected}
            onClose={() => {
              onTable(false);
            }}
          />
        ) : (
          <ChartFrame
            spec={engineSpec}
            data={frameData}
            fill
            {...(p.sizeMemo === undefined ? {} : { sizeMemo: p.sizeMemo })}
            {...(p.pending === undefined ? {} : { pending: p.pending })}
            {...(p.events === undefined ? {} : { events: p.events })}
            {...(p.fetching === undefined ? {} : { fetching: p.fetching })}
            {...(p.legendFormat === undefined ? {} : { legendFormat: p.legendFormat })}
            {...(panelId === undefined ? {} : { panelId })}
            {...(p.overlay === undefined ? {} : { overlay: p.overlay })}
            {...(p.onInspect === undefined ? {} : { onInspect: p.onInspect })}
            {...(p.onEmptyClick === undefined ? {} : { onEmptyClick: p.onEmptyClick })}
            onSummary={setSummary}
          />
        )}
      </div>
      <div className={cx(styles['under'])}>
        <StateLegend entries={legend} />
        <Tooltip
          label={
            states?.widened === true
              ? `${t('state.info')}. ${t('state.widenedMeter')}`
              : t('state.info')
          }
        >
          <IconButton icon="info" aria-label={t('state.infoLabel')} data-state-info="" />
        </Tooltip>
        {pages > 1 && (
          <span className={cx(styles['pager'])} data-state-pager="">
            {alerts.slice(0, 3).map(({ s, i }) =>
              s === null ? null : (
                <span
                  key={i}
                  className={cx(styles['pageAlert'], StateEncoding[s].className)}
                  title={t('state.pageAlert', { state: t(StateEncoding[s].label), page: i + 1 })}
                >
                  {StateEncoding[s].glyph}
                  {i + 1}
                </span>
              ),
            )}
            <IconButton
              icon="chevron-right"
              className={cx(styles['prev'])}
              aria-label={t('state.pagePrev')}
              isDisabled={at === 0}
              onPress={() => {
                setPage(Math.max(0, at - 1));
              }}
            />
            <span data-state-page="">{t('state.page', { page: at + 1, pages })}</span>
            <IconButton
              icon="chevron-right"
              aria-label={t('state.pageNext')}
              isDisabled={at >= pages - 1}
              onPress={() => {
                setPage(Math.min(pages - 1, at + 1));
              }}
            />
          </span>
        )}
      </div>
      <div
        ref={lineRef}
        className={cx(styles['under'], styles['meterLine'])}
        data-state-meter-line=""
      >
        {meterText !== '' && (
          <p className={cx(styles['meter'])} role="status" title={meterText} data-state-meter="">
            {meterText}
          </p>
        )}
      </div>
    </div>
  );
}
