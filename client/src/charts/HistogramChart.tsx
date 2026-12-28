/**
 * A histogram panel's body (ADR-0045; T21-014 to T21-016): the run through the panel's worker
 * (`useHistogramRun`), the frame behind the `ChartFrame` seam, the notices, the legend, the
 * coverage meter with its per-group popover, the bin tooltip, and the table (Shift+T, with Export
 * CSV). A click, Enter or Space on a bin reads its series (`binMembers`, in 8 ms steps), selects
 * them and opens the Inspector with the `bin` target; Enter on an empty bin announces "empty bin";
 * a click on no bin clears the selection. The value brush sets the band (`spec.xRange`), selects
 * the series of its bins in every group and registers an Esc step that clears it first (T25-007:
 * brush → selection → Inspector). The member resolver answers the current frame's bins only, so a
 * refresh before "+k more" reads as stale (T25-011).
 */
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import type { Completeness } from '../data/decode';
import type { HistogramFrame, SeriesFrame } from '../data/frames';
import type {
  BinHoverEvent,
  FrameSummary,
  HistogramSpec,
  SelectEvent,
  XRange,
} from '../engine/api';
import { formatHourMinute } from '../i18n/format';
import { t } from '../i18n/t';
import { useInspector, useSelection } from '../inspector/host';
import type { InspectOrigin } from '../inspector/types';
import { useChartInspect } from '../inspector/useChartInspect';
import { usePoliteAnnouncer } from '../kit/announce';
import { cx } from '../kit/cx';
import { inTextField } from '../kit/inTextField';
import { NoData } from '../kit/NoData';
import { noDataDetail } from '../vis/noData';
import { BeforeDrawContext } from './beforeDraw';
import { useTimeZone } from '../state/timeZone';
import { useTimeContext } from '../state/useTimeContext';
import { binMembers, binResolver, binTarget, type BinMembers } from '../vis/transforms/binTarget';
import { binSeries, type HistogramOptions } from '../vis/transforms/histogram';
import { histogramNoticeRows, histogramRows, noticeText } from '../vis/transforms/histogramRows';
import { yieldToMain, type Slicer } from '../vis/transforms/slice';
import { ChartFrame, type FrameSize } from './ChartFrame';
import { BinTooltip, binTipLines } from './BinTooltip';
import { HistogramLegend, HistogramMeter } from './HistogramParts';
import styles from './HistogramChart.module.css';
import { PanelTable } from './PanelTable';
import { useHistogramRun } from './useHistogramRun';

export interface HistogramChartProps {
  readonly panelId: string;
  readonly spec: HistogramSpec;
  readonly options: HistogramOptions;
  readonly series: readonly SeriesFrame[];
  readonly source: 'instant' | 'range';
  readonly query: Completeness;
  /** The Inspector's origin; its query is the panel's expanded text. */
  readonly origin: Omit<InspectOrigin, 'window'>;
  readonly sizeMemo?: { current: FrameSize | null };
  /** The panel's session toggles: accepted, drawn as nothing (T21-015). */
  readonly ghost?: boolean;
  readonly anomaly?: boolean;
  readonly table?: boolean;
  /** Absent: Shift+T does nothing (the editor preview). */
  readonly onTable?: (on: boolean) => void;
}

/** A slicer for the main thread's scans (T21-016) under `signal`. */
function slicer(signal: AbortSignal): Slicer {
  return { now: () => performance.now(), signal, yieldNow: yieldToMain };
}

export function HistogramChart({
  panelId,
  spec,
  options,
  series,
  source,
  query,
  origin,
  sizeMemo,
  ghost = false,
  anomaly = false,
  table = false,
  onTable,
}: HistogramChartProps): JSX.Element {
  const run = useHistogramRun(panelId, series, source, options, query);
  const before = useContext(BeforeDrawContext);
  const rootRef = useRef<HTMLDivElement>(null);
  const cellRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const tz = useTimeZone();
  const { window: win } = useTimeContext();
  const api = useInspector();
  const { onInspect, onEmptyClick, onSelect } = useChartInspect(origin);
  const selection = useSelection();
  const selected = useMemo(() => new Set(selection?.keys ?? []), [selection]);
  const { text: live, announce } = usePoliteAnnouncer();
  const result = run.result;
  const frame: HistogramFrame | null = result?.kind === 'frame' ? result.frame : null;
  const seq = run.seq;
  // The value brush's band: a new frame drops it.
  const [band, setBand] = useState<{ readonly seq: number; readonly range: XRange } | null>(null);
  const xRange = band !== null && band.seq === seq ? band.range : null;
  // The hover of the frame shown: a new frame drops it.
  const [hoverOf, setHover] = useState<{ readonly seq: number; readonly h: BinHoverEvent } | null>(
    null,
  );
  const hover = hoverOf !== null && hoverOf.seq === seq ? hoverOf.h : null;
  const [summary, setSummary] = useState<FrameSummary | null>(null);
  // The bins this frame has resolved, by bin id (T25-011).
  const cache = useRef(new Map<string, BinMembers>());
  const scan = useRef<AbortController | null>(null);

  useEffect(() => {
    cache.current = new Map();
    scan.current?.abort();
    scan.current = null;
  }, [seq]);
  useEffect(() => () => scan.current?.abort(), []);
  // The member lists of this frame's bins (T25-011): another frame's id resolves to null.
  useEffect(
    () => api?.registerMembers(panelId, binResolver(seq, cache.current)),
    [api, panelId, seq],
  );
  // Esc clears the brush before the selection and the Inspector (T25-007).
  const bandRef = useRef(xRange);
  useLayoutEffect(() => {
    bandRef.current = xRange;
  });
  useEffect(
    () =>
      api?.registerEscape(panelId, {
        pre: () =>
          bandRef.current === null
            ? null
            : () => {
                setBand(null);
              },
        post: () => null,
      }),
    [api, panelId],
  );

  const engineSpec = useMemo<HistogramSpec>(
    () => ({ ...spec, ghost, anomaly, xRange }),
    [spec, ghost, anomaly, xRange],
  );
  const data = useMemo(
    () => (frame === null ? null : ({ kind: 'histogram', histogram: frame } as const)),
    [frame],
  );

  const onBinSelect = (e: SelectEvent, returnFocus: HTMLElement | null): void => {
    const f = frame;
    const item = e.item;
    if (f === null) return;
    if (item === null || (item.kind === 'bin' && item.count <= 0 && e.source === 'pointer')) {
      onEmptyClick?.();
      return;
    }
    scan.current?.abort();
    const ac = new AbortController();
    scan.current = ac;
    if (item.kind === 'xRange') {
      setBand({ seq, range: { from: item.from, to: item.to } });
      const all = f.groups.map((_, g) => g);
      void binSeries(f, all, item.from, item.to, slicer(ac.signal)).then(
        (keys) => {
          if (!ac.signal.aborted) onSelect?.({ keys, fromMs: null, toMs: null }, 'brush');
        },
        () => undefined,
      );
      return;
    }
    if (item.kind !== 'bin') return;
    if (item.count <= 0) {
      announce(t('hist.emptyBin'));
      return;
    }
    void binMembers(f, item.group, item.index, slicer(ac.signal)).then(
      (members) => {
        if (ac.signal.aborted) return;
        const target = binTarget(f, item, {
          panelId,
          frameSeq: seq,
          groupBy: options.groupBy,
          unit: spec.unit,
          query:
            origin.query === null ? null : { lang: origin.query.lang, expanded: origin.query.text },
          members,
        });
        cache.current.set(target.binId, members);
        onInspect?.({ type: 'bin', target }, e.source, returnFocus);
      },
      () => undefined,
    );
  };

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
      if ((e.key !== 'T' && e.key !== 't') || inTextField(e.target)) return;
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
      : (root?.querySelector<HTMLElement>('[data-bin-list]') ??
        root?.querySelector<HTMLElement>('[data-hist-notice]'));
    to?.focus();
  }, [table]);

  const rows = useMemo(() => {
    if (result === null) return null;
    return result.kind === 'frame'
      ? histogramRows(result.frame, { unit: spec.unit, cumulative: spec.cumulative })
      : histogramNoticeRows(result, spec.unit);
  }, [result, spec.unit, spec.cumulative]);
  const footer =
    source === 'instant'
      ? t('hist.tip.at', { time: formatHourMinute(win.toMs, tz) })
      : t('hist.tip.pooled', {
          range: `${formatHourMinute(win.fromMs, tz)} – ${formatHourMinute(win.toMs, tz)}`,
        });
  const lines =
    hover === null || frame === null
      ? []
      : binTipLines(frame, hover.item, {
          spec,
          grouped: options.groupBy !== null,
          footer,
          ghost,
          anomaly,
          outlier: summary?.histogram?.outliers.includes(hover.item.index) ?? false,
        });

  const notice = result !== null && result.kind !== 'frame' ? noticeText(result, spec.unit) : null;
  return (
    <div
      ref={rootRef}
      className={cx(styles['root'])}
      data-histogram=""
      data-hist-seq={seq}
      data-hist-result={result?.kind ?? 'pending'}
    >
      <div ref={cellRef} className={cx(styles['cell'])} data-hist-cell="">
        {table && (
          <PanelTable
            rows={rows}
            title={spec.title}
            selected={selected}
            onClose={() => onTable?.(false)}
          />
        )}
        {!table && data !== null && (
          <ChartFrame
            spec={engineSpec}
            data={data}
            fill
            {...(sizeMemo === undefined ? {} : { sizeMemo })}
            onBinSelect={onBinSelect}
            onSummary={setSummary}
            onHover={(h) => {
              setHover(
                h !== null && 'item' in h && h.item.kind === 'bin'
                  ? { seq, h: h as BinHoverEvent }
                  : null,
              );
            }}
          />
        )}
        {!table && notice !== null && (
          <div
            className={cx(styles['notice'])}
            // "No data" is no live region (#888): every refresh would read it out again.
            role={result?.kind === 'empty' ? 'group' : 'status'}
            aria-label={result?.kind === 'empty' ? spec.title : undefined}
            // The table is one Shift+T away (T22-013): the notice is the chart's focus target.
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            data-hist-notice=""
          >
            {result?.kind === 'empty' ? <NoData detail={noDataDetail('values')} /> : notice}
          </div>
        )}
        {!table && result === null && run.error === null && (
          <div className={cx(styles['notice'])} data-hist-pending="">
            {before === null ? t('panel.loading') : before.node}
          </div>
        )}
        {run.error !== null && (
          <p className={cx(styles['notice'])} role="alert">
            {t('hist.error', { detail: run.error })}
          </p>
        )}
        <BinTooltip
          ref={tipRef}
          host={cellRef}
          hover={table ? null : hover}
          plot={summary?.plot ?? null}
          lines={lines}
        />
      </div>
      {result !== null && (
        <div className={cx(styles['under'])}>
          <HistogramMeter result={result} unit={spec.unit} />
          <HistogramLegend result={result} groupBy={options.groupBy} mode={spec.groupMode} />
        </div>
      )}
      <p className={cx(styles['srOnly'])} aria-live="polite" data-hist-live="">
        {live}
      </p>
    </div>
  );
}
