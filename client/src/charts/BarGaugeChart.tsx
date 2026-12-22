/**
 * A bar gauge in a measured cell (ADR-0047; T22-023, T22-028 to T22-030; VIZ-101, VIZ-102). The
 * cell's size (whole CSS px; the caller's `sizeMemo` first) goes through `fitBargauge` with the
 * bar font's offscreen measure; the fit mounts one `bargauge` `ChartFrame` with every row up to
 * 2 000 (the engine virtualises and scrolls them), or the focusable `tooSmall` notice. A resize
 * that keeps the cap and the stage keeps the fit, so the frame does not redraw for it.
 *
 * Problems stand out (T22-023): with thresholds and any non-OK row before the cap, a strip above
 * the cell holds the issue chip (`■ 3 failing · ◐ 2 watch`, worst first), which focuses the first
 * row of the worst state (`setFocusMark` and the mirror listbox, scrolled into view), and `Show
 * issues only`, a session filter that keeps the non-OK rows on the same scale.
 *
 * The rows are the bar chart's (ADR-0029): the mirror listbox, `mark` with its tooltip, `pick`
 * (the caller's `barAction`: select, inspect, filter) and the brush. Shift+T flips the table view
 * (`name, value, min, max, state, drawn`, T22-030) as the bar chart's does; under the cell, the
 * coverage meter and the note when the names are hidden.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import type {
  BargaugeSpec,
  CategoryRow,
  ChartFrame as EngineFrame,
  PickEvent,
  ThresholdState,
} from '../engine/api';
import { formatHourMinute } from '../i18n/format';
import { t } from '../i18n/t';
import { useSelection } from '../inspector/host';
import { cx } from '../kit/cx';
import { inTextField } from '../kit/inTextField';
import { useTimeZone } from '../state/timeZone';
import { useTimeContext } from '../state/useTimeContext';
import { barHint, type BarContext } from '../vis/barAction';
import { fitBargauge, type BargaugeFit, type BargaugeModel } from '../vis/bargauge';
import { issueCounts } from '../vis/issues';
import styles from './BarGaugeChart.module.css';
import { gaugeLayout } from '../engine/canvas2d/gaugeLayout';
import { axisMeasure } from './CategoryChart';
import { ChartFrame, type FrameSize } from './ChartFrame';
import { coverageText } from '../vis/reduce';
import { CoverageMeter } from './CoverageMeter';
import { IssueChip } from './IssueChip';
import { PanelTable } from './PanelTable';

export interface BarGaugeChartProps {
  readonly model: BargaugeModel;
  readonly title: string;
  readonly onNarrow: () => void;
  readonly sizeMemo?: { current: FrameSize | null };
  readonly onPick?: (e: PickEvent, returnFocus: HTMLElement | null) => void;
  /** For the tooltip's filter hint; absent: none. */
  readonly context?: Omit<BarContext, 'model'>;
  readonly table?: boolean;
  readonly onTable?: (on: boolean) => void;
  /** 20 px rows (the board's compact density). */
  readonly density?: 'comfortable' | 'compact';
}

const isIssue = (r: CategoryRow): boolean =>
  r.state === 'watch' || r.state === 'degraded' || r.state === 'failing';

const stageOf = (f: BargaugeFit): string =>
  f.notice === null ? (f.spec.names === 'hidden' ? 'names' : 'none') : f.notice;

interface Fitted {
  readonly model: BargaugeModel;
  readonly size: FrameSize | null;
  readonly fit: BargaugeFit | null;
}

/** The fit of `model` at `size`; `prev`'s when the cap and the stage are unchanged. */
function refit(model: BargaugeModel, size: FrameSize | null, prev: Fitted | null): Fitted {
  if (size === null) return { model, size, fit: prev?.model === model ? prev.fit : null };
  const fit = fitBargauge(model, size, axisMeasure());
  const old = prev?.model === model ? prev.fit : null;
  const same = old !== null && old.cap === fit.cap && stageOf(old) === stageOf(fit);
  return { model, size, fit: same ? old : fit };
}

/** `model` with only its non-OK rows (`Show issues only`): the same scale, spec and counts. */
function issuesOf(model: BargaugeModel): BargaugeModel {
  return { ...model, all: model.all.filter(isIssue) };
}

export function BarGaugeChart({
  model,
  title,
  onNarrow,
  sizeMemo,
  onPick,
  context,
  table = false,
  onTable,
  density = 'comfortable',
}: BarGaugeChartProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const cellRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<EngineFrame | null>(null);
  const { window: ctxWindow } = useTimeContext();
  const timeZone = useTimeZone();
  const selection = useSelection();
  const selected = useMemo(() => new Set(selection?.keys ?? []), [selection]);
  const own = useRef<FrameSize | null>(null);
  const memo = sizeMemo ?? own;
  // T22-023: counted over every row before the cap and before the session filter.
  const counts = useMemo(() => issueCounts(model.all.map((r) => r.state)), [model]);
  const [issuesOnly, setIssuesOnly] = useState(false);
  const shownModel = useMemo(
    () => (issuesOnly && counts !== null ? issuesOf(model) : model),
    [issuesOnly, counts, model],
  );
  const [state, setState] = useState<Fitted>(() => refit(shownModel, null, null));
  // A new model refits at the current size before any paint (React's "adjust state during render").
  let current = state;
  if (state.model !== shownModel) {
    current = refit(shownModel, state.size, state);
    setState(current);
  }
  // eslint-disable-next-line react-hooks/immutability -- the memo is the caller's ref, kept for the pre-size (#90)
  useEffect(() => {
    const el = cellRef.current;
    if (el === null) return;
    const apply = (w: number, h: number): void => {
      const width = Math.floor(w);
      const height = Math.floor(h);
      // A hidden cell (0 × 0) keeps the last fit.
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
  }, [memo]);
  const { fit } = current;
  const spec = useMemo<BargaugeSpec | null>(
    () =>
      fit?.notice === null
        ? { ...fit.spec, title, ...(density === 'compact' ? { density: 'compact' } : {}) }
        : null,
    [fit, title, density],
  );
  const lines = useMemo(
    () =>
      (row: CategoryRow): readonly string[] => {
        const out: string[] = [];
        if (context !== undefined) {
          const hint = barHint(row, { model, surface: context.surface });
          if (hint !== null) out.push(hint);
        }
        const w = context?.window ?? ctxWindow;
        out.push(
          t('bar.reducedOver', {
            range: `${formatHourMinute(w.fromMs, timeZone)} – ${formatHourMinute(w.toMs, timeZone)}`,
          }),
        );
        return out;
      },
    [model, context, ctxWindow, timeZone],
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
  // Focus follows the swap: the grid when it opens, the listbox (else the notice) when it closes.
  const shown = useRef(table);
  useEffect(() => {
    if (shown.current === table) return;
    shown.current = table;
    const root = rootRef.current;
    const to = table
      ? root?.querySelector<HTMLElement>('[role=grid]')
      : (root?.querySelector<HTMLElement>('[data-bar-list]') ??
        root?.querySelector<HTMLElement>('[data-too-small]'));
    to?.focus();
  }, [table]);
  const onRow =
    onPick === undefined
      ? undefined
      : (key: string, source: 'pointer' | 'keyboard', el: HTMLElement): void => {
          onPick({ keys: [key], gesture: 'click', source }, el);
        };
  const onFrame = useCallback((f: EngineFrame | null) => {
    frameRef.current = f;
  }, []);
  // The chip (T22-023): the first drawn row of the worst state, focused and scrolled into view.
  const onFocusWorst = useCallback(
    (s: ThresholdState) => {
      if (fit === null || fit.notice !== null) return;
      const row = fit.data.categories.find((r) => r.state === s);
      if (row === undefined) return;
      if (table) onTable?.(false);
      frameRef.current?.setFocusMark(row.key);
      rootRef.current?.querySelector<HTMLElement>('[data-bar-list]')?.focus();
    },
    [fit, table, onTable],
  );
  // Names the layout itself hides (no room for distinct names) count as hidden too (T22-004).
  const namesHidden = useMemo(() => {
    if (fit === null || fit.notice !== null || current.size === null) return false;
    if (fit.spec.names === 'hidden') return true;
    const { width, height } = current.size;
    return gaugeLayout(fit.spec, fit.data.categories, width, height, axisMeasure()).names === null;
  }, [fit, current.size]);
  return (
    <div ref={rootRef} className={cx(styles['root'])} data-bargauge-chart="">
      {counts !== null && (counts.failing > 0 || counts.degraded > 0 || counts.watch > 0) && (
        <div className={cx(styles['issues'])} data-bargauge-issues="">
          <IssueChip
            counts={counts}
            onFocusWorst={onFocusWorst}
            issuesOnly={issuesOnly}
            onIssuesOnly={setIssuesOnly}
          />
        </div>
      )}
      <div ref={cellRef} className={cx(styles['cell'])} data-bargauge-cell="">
        {table && fit !== null && (
          <PanelTable
            rows={fit.rows}
            title={title}
            selected={selected}
            {...(onRow === undefined ? {} : { onRow })}
            onClose={() => onTable?.(false)}
          />
        )}
        {!table && fit?.notice === null && spec !== null && (
          <ChartFrame
            spec={spec}
            data={fit.data}
            fill
            sizeMemo={memo}
            markLines={lines}
            onFrame={onFrame}
            {...(onPick === undefined ? {} : { onPick })}
          />
        )}
        {!table && fit?.notice === 'tooSmall' && (
          <p
            className={cx(styles['tooSmall'])}
            role="group"
            // The table is one Shift+T away (T22-013): the notice is the chart's focus target.
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            aria-label={t('chart.bar.tooSmallLabel', { title })}
            data-too-small=""
          >
            {fit.text}
          </p>
        )}
      </div>
      <div className={cx(styles['under'])}>
        {fit !== null && coverageText(fit.coverage) !== t('coverage.complete') && (
          <CoverageMeter coverage={fit.coverage} onNarrow={onNarrow} />
        )}
        {namesHidden && (
          <p className={cx(styles['note'])} data-hidden-note="">
            {t('chart.bar.namesHidden')}
          </p>
        )}
      </div>
    </div>
  );
}
