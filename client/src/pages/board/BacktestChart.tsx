/**
 * The backtest chart (#673 §4.2; ALR-095, ALR-090, ALR-011, VIZ-059, T16 §4.17): the rule's
 * series over the backtest window, drawn as the panel draws them (§4.2a, `backtestFrame`), with a
 * DOM edit layer over the plot (`ChartFrame`'s `overlay`, no engine change): per rule its alert
 * line and `ValueHandle` (a range: two, and the band between), and under the plot a lane per rule
 * of when it would have fired (and, for a saved rule, when it did).
 *
 * The handles run the simulation live (`LiveSim`): a move reruns the rules with no React state,
 * and the lanes and their text table show the shown result as current only when it was computed
 * for the handle's value, else as updating (§4.1a). One polite announcement says the figures 500 ms
 * after the last change, once they are current; none during a drag.
 *
 * Lanes: 12 px rows, labelled; **Fired** the rule's own firing spans of the window (firing solid,
 * unknown hatched; the read failing says so), **Would fire** each rule's spans unioned and merged
 * per pixel, hatched, with a ⚠ notch at most once a pixel at each onset. A hidden table "Alert
 * lane" lists each row's spans in the board's zone (at most 50 a row, then "and n more").
 */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import type { AlertOverlaySpan, DataPanelSpec } from '../../api/types';
import { Button } from '../../kit/Button';
import { averagedNote, MAX_SERIES, type Averaged, type Progress } from '../../alerts/backtest';
import type { Figures } from '../../alerts/core/figures';
import type { CoreRule } from '../../alerts/core/types';
import { ta } from '../../alerts/t';
import { ChartFrame } from '../../charts/ChartFrame';
import { StaticValueLine, ValueHandle } from '../../charts/ValueHandle';
import { px, timeToX, valueToY } from '../../charts/valueY';
import type { SeriesFrame } from '../../data/frames';
import type {
  AxisScale,
  FrameSummary,
  ThresholdState,
  TimeWindow,
  VisKind,
  VisSpec,
} from '../../engine/api';
import { formatHourMinute } from '../../i18n/format';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { useTimeZone } from '../../state/timeZone';
import { StateEncoding } from '../../theme/stateEncoding';
import { space } from '../../styles/tokens';
import { LINEAR } from '../../vis/axes';
import styles from './Backtest.module.css';
import { backtestFrame } from './backtestView';
import type { LiveSim, LiveSnapshot } from './backtestLive';

export type BacktestSpan = '1d' | '7d' | '30d';
export type BoundKey = 'value' | 'low' | 'high';

/** A rule the chart edits: its line, handle and lane. */
export interface BacktestEdit {
  /** The simulation's rule id (`draft`, `step:<i>`). */
  readonly id: string;
  /** The committed core rule. */
  readonly rule: CoreRule;
  /** The lane's label. */
  readonly label: string;
  /** The handle's accessible name. */
  readonly handleLabel: string;
  readonly health: ThresholdState;
  /** The draggable bounds: a threshold's value, a range's low and high; none for the others. */
  readonly bounds: readonly { readonly key: BoundKey; readonly value: number }[];
  /** The chip of a bound at a value ("⚠ SEV2 > 1.8 s · 5m"). */
  readonly chip: (key: BoundKey, v: number) => string;
  readonly onCommit: (key: BoundKey, v: number) => void;
}

export interface BacktestChartProps {
  readonly panel: DataPanelSpec;
  /** An `auto` panel's resolved kind. */
  readonly resolved: VisKind | null;
  /** Null while the data loads. */
  readonly live: LiveSim | null;
  readonly edits: readonly BacktestEdit[];
  /** A saved rule's firing spans of the window; 'failed' when unread; absent: no Fired row. */
  readonly fired?: readonly AlertOverlaySpan[] | 'failed';
  /** The backtest's window: the chart's own time axis, not the page's. */
  readonly window: TimeWindow;
  readonly span: BacktestSpan;
  readonly onSpan: (s: BacktestSpan) => void;
  /** The spans over the tick limit at this interval (disabled). */
  readonly tooMany: readonly BacktestSpan[];
  /** What the backtest says instead of its figures (loading, failed…); null for none. */
  readonly notice: string | null;
  readonly truncated: boolean;
  /** The data may be coarser than what the evaluator reads (#814). */
  readonly averaged: Averaged;
  /** How many of its requests are answered, shown while it loads (`live` null, not failed). */
  readonly progress?: Progress | null;
  /** Retry of a failed read. */
  readonly onRetry?: (() => void) | null;
  /** Shown while the data loads (the panel's chart). */
  readonly loading?: ReactNode;
  /**
   * Each bound draws its line and chip with no handle (no slider, nothing focusable): a rule the
   * viewer cannot change (#627 §3.5). Lanes and figures are unchanged.
   */
  readonly readOnly?: boolean;
}

const SPANS: readonly BacktestSpan[] = ['1d', '7d', '30d'];
/** A lane's row: 12 px. */
const LANE_PX = space['3'];
const TABLE_ROWS = 50;

/** The rule with one bound at `v`. */
export function withBound(rule: CoreRule, key: BoundKey, v: number): CoreRule {
  return { ...rule, cond: { ...rule.cond, [key]: v } };
}

/** The spans' union in time order. */
function union(spans: readonly (readonly [number, number])[]): [number, number][] {
  const s = [...spans].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [from, to] of s) {
    const last = out.at(-1);
    if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

const NO_SUBSCRIBE = (): (() => void) => () => undefined;

function useLive(live: LiveSim | null): LiveSnapshot | null {
  const subscribe = useCallback(
    (cb: () => void) => (live === null ? NO_SUBSCRIBE() : live.subscribe(cb)),
    [live],
  );
  const get = useCallback(() => (live === null ? null : live.snapshot()), [live]);
  return useSyncExternalStore(subscribe, get, get);
}

/** The left axis's scale of a spec (bars: linear). */
function leftScale(spec: VisSpec): AxisScale {
  if (spec.kind !== 'line') return LINEAR;
  return spec.axes?.find((a) => a.side === 'left')?.scale ?? LINEAR;
}

export function BacktestChart(p: BacktestChartProps): JSX.Element {
  const { live, edits } = p;
  const readOnly = p.readOnly === true;
  // The chart's series of an engine: shown only while it is still that engine's.
  const [loaded, setLoaded] = useState<{
    readonly live: LiveSim;
    readonly series: readonly SeriesFrame[];
  } | null>(null);
  const series = loaded !== null && loaded.live === live ? loaded.series : null;
  const [summary, setSummary] = useState<FrameSummary | null>(null);

  // The chart's series: decimated once per engine.
  useEffect(() => {
    if (live === null) return undefined;
    let on = true;
    live.engine.frame().then(
      (s) => {
        if (on) setLoaded({ live, series: s });
      },
      () => {
        // A failed pool shows its error through the status; the chart stays the panel's.
      },
    );
    return () => {
      on = false;
    };
  }, [live]);

  // The committed rules, once per change of their keys.
  const rulesKey = JSON.stringify(edits.map((e) => [e.id, e.rule]));
  const editsRef = useRef(edits);
  useLayoutEffect(() => {
    editsRef.current = edits;
  });
  useEffect(() => {
    live?.commit(editsRef.current.map((e) => ({ id: e.id, rule: e.rule })));
  }, [live, rulesKey]);

  const stepMs = edits[0]?.rule.intervalMs ?? 60_000;
  const frame = useMemo(
    () => (series === null ? null : backtestFrame(p.panel, p.resolved, series, stepMs)),
    [series, p.panel, p.resolved, stepMs],
  );
  const scale = frame === null ? LINEAR : leftScale(frame.spec);

  // Stable while the rules and the axis are: a result re-renders neither the chart nor its layer
  // (only the lanes, the table and the figures read the results).
  const layer = useCallback(
    (s: FrameSummary): ReactNode => (
      <EditLayer
        summary={s}
        scale={scale}
        live={live}
        edits={editsRef.current}
        readOnly={readOnly}
      />
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the edits are read when their rules change
    [scale, live, rulesKey, readOnly],
  );

  return (
    <section className={cx(styles['chart'])} data-backtest-chart="" aria-busy={live === null}>
      <div className={cx(styles['header'])}>
        <SegmentedControl
          label={ta('alerts.backtest.window')}
          value={p.span}
          options={SPANS.map((id) => ({
            id,
            label: ta(`alerts.backtest.span.${id}`),
            isDisabled: p.tooMany.includes(id),
          }))}
          onChange={p.onSpan}
        />
        {p.truncated && (
          <span className={cx(styles['note'])}>
            {ta('alerts.backtest.seriesCap', { n: MAX_SERIES })}
          </span>
        )}
        {p.tooMany.length > 0 && (
          <span className={cx(styles['note'])}>{ta('alerts.backtest.tooMany')}</span>
        )}
      </div>
      {frame?.overTime === true && (
        <p className={cx(styles['caption'])} data-backtest-caption="">
          {ta('alerts.backtest.overTime')}
        </p>
      )}
      {p.notice === null && averagedNote(p.averaged) !== null && (
        <p className={cx(styles['note'], styles['averaged'])} data-backtest-averaged="">
          {averagedNote(p.averaged)}
        </p>
      )}
      {p.notice !== null && (
        <div className={cx(styles['noticeRow'])}>
          <p className={cx(styles['notice'])} role="status">
            {p.notice}
          </p>
          {p.onRetry !== undefined && p.onRetry !== null ? (
            <Button variant="ghost" onPress={p.onRetry}>
              {ta('alerts.backtest.retry')}
            </Button>
          ) : (
            p.progress !== undefined && p.progress !== null && <Count of={p.progress} />
          )}
        </div>
      )}
      <div className={cx(styles['plot'])}>
        {live === null || frame === null ? (
          <div className={cx(styles['loading'])} aria-busy="true">
            {p.loading}
          </div>
        ) : (
          <ChartFrame
            fill
            spec={frame.spec}
            data={frame.data}
            window={p.window}
            onSummary={setSummary}
            overlay={layer}
            pending={<p className={cx(styles['notice'])}>{ta('alerts.backtest.loading')}</p>}
          />
        )}
      </div>
      {live !== null && (
        <Lanes
          summary={summary}
          live={live}
          edits={edits}
          {...(p.fired === undefined ? {} : { fired: p.fired })}
        />
      )}
      <Announcer live={live} edits={edits} />
    </section>
  );
}

/** "12 of 29" beside the loading notice: outside its live region, which would read every count. */
function Count({ of }: { readonly of: Progress }): JSX.Element | null {
  const c = useSyncExternalStore(of.subscribe, of.counts);
  if (c === null) return null;
  return (
    <span className={cx(styles['count'])} data-backtest-count="">
      {ta('alerts.backtest.count', { done: c.done, total: c.total })}
    </span>
  );
}

/** The alert lines and handles over the plot, and the plot's box (`data-backtest-layer`). */
function EditLayer(p: {
  readonly summary: FrameSummary;
  readonly scale: AxisScale;
  readonly live: LiveSim | null;
  readonly edits: readonly BacktestEdit[];
  readonly readOnly: boolean;
}): JSX.Element {
  const box = useRef<HTMLDivElement>(null);
  const { summary } = p;
  useLayoutEffect(() => {
    const el = box.current;
    if (el === null) return;
    el.style.left = px(summary.plot.x);
    el.style.top = px(summary.plot.y);
    el.style.width = px(summary.plot.width);
    el.style.height = px(summary.plot.height);
  }, [summary]);
  return (
    <div className={cx(styles['layer'])}>
      <div ref={box} className={cx(styles['plotBox'])} data-backtest-layer="" aria-hidden="true" />
      {p.edits.map((e) => {
        const low = e.bounds.find((b) => b.key === 'low');
        const high = e.bounds.find((b) => b.key === 'high');
        return (
          <div key={e.id} className={cx(StateEncoding[e.health].className)}>
            {low !== undefined && high !== undefined && (
              <Band summary={summary} scale={p.scale} low={low.value} high={high.value} />
            )}
            {e.bounds.map((b) =>
              p.readOnly ? (
                <StaticValueLine
                  key={b.key}
                  health={e.health}
                  value={b.value}
                  summary={summary}
                  scale={p.scale}
                  text={e.chip(b.key, b.value)}
                />
              ) : (
                <ValueHandle
                  key={b.key}
                  kind="alert"
                  health={e.health}
                  value={b.value}
                  summary={summary}
                  scale={p.scale}
                  label={e.bounds.length > 1 ? `${e.handleLabel} (${b.key})` : e.handleLabel}
                  text={(v) => e.chip(b.key, v)}
                  onLive={(v) => {
                    p.live?.move(e.id, withBound(e.rule, b.key, v), true);
                  }}
                  onCommit={(v) => {
                    p.live?.settle();
                    e.onCommit(b.key, v);
                  }}
                  onCancel={() => {
                    p.live?.cancel(e.id);
                  }}
                />
              ),
            )}
          </div>
        );
      })}
    </div>
  );
}

/** A range's band between its committed low and high. */
function Band(p: {
  readonly summary: FrameSummary;
  readonly scale: AxisScale;
  readonly low: number;
  readonly high: number;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const { summary, scale, low, high } = p;
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const { plot } = summary;
    const yHigh = valueToY(high, summary, scale) ?? plot.y;
    const yLow = valueToY(low, summary, scale) ?? plot.y + plot.height;
    el.style.left = px(plot.x);
    el.style.width = px(plot.width);
    el.style.top = px(Math.min(yHigh, yLow));
    el.style.height = px(Math.abs(yLow - yHigh));
  }, [summary, scale, low, high]);
  return <div ref={ref} className={cx(styles['band'])} aria-hidden="true" />;
}

interface LaneRow {
  readonly id: string;
  readonly label: string;
  readonly kind: 'fired' | 'would';
  /** The row's colour: failing for Fired, the rule's health for Would fire. */
  readonly state: ThresholdState;
  /** Unioned [from, to) spans. */
  readonly spans: readonly (readonly [number, number])[];
  /** Fired: the unknown spans, hatched. */
  readonly unknown?: readonly (readonly [number, number])[];
  /** Would fire: the onsets. */
  readonly onsets?: readonly number[];
}

function wouldRow(e: BacktestEdit, f: Figures | undefined): LaneRow {
  return {
    id: e.id,
    label: e.label,
    kind: 'would',
    state: e.health,
    spans: union((f?.spans ?? []).map((s) => [s.from, s.to] as const)),
    onsets: (f?.markers ?? []).map((m) => m.t),
  };
}

/**
 * One polite announcement of the first rule's figures 500 ms after the last change, once they are
 * current; none during a drag. Its own component: a result renders only it, the lanes and the
 * figures.
 */
function Announcer(p: {
  readonly live: LiveSim | null;
  readonly edits: readonly BacktestEdit[];
}): JSX.Element {
  const { live, edits } = p;
  const snap = useLive(live);
  const [announce, setAnnounce] = useState('');
  const announced = useRef(0);
  const first = edits[0];
  const figures = first === undefined ? null : (snap?.result?.figures.get(first.id) ?? null);
  const text = figures === null ? null : ta('alerts.backtest.fired', { n: figures.fired });
  useEffect(() => {
    if (live === null || snap === null || !snap.allCurrent || snap.dragging || text === null) {
      return undefined;
    }
    const at = live.lastChange();
    if (at === 0 || at === announced.current) return undefined;
    const id = setTimeout(
      () => {
        announced.current = at;
        setAnnounce(text);
      },
      Math.max(0, at + 500 - performance.now()),
    );
    return () => {
      clearTimeout(id);
    };
  }, [live, snap, text]);
  return (
    <span
      className={cx(styles['srOnly'])}
      role="status"
      aria-live="polite"
      data-backtest-announce=""
    >
      {announce}
    </span>
  );
}

/** The lanes under the plot and their text table. */
function Lanes(p: {
  readonly summary: FrameSummary | null;
  readonly live: LiveSim;
  readonly edits: readonly BacktestEdit[];
  readonly fired?: readonly AlertOverlaySpan[] | 'failed';
}): JSX.Element {
  const { summary, edits, fired } = p;
  const snap = useLive(p.live);
  const tz = useTimeZone();
  const hatch = `bt-hatch-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const host = useRef<HTMLDivElement>(null);
  const result = snap?.result ?? null;
  // Once per result (a freshness flip renders again with the same rows).
  const rows = useMemo((): LaneRow[] => {
    const out: LaneRow[] = [];
    if (fired !== undefined && fired !== 'failed') {
      out.push({
        id: 'fired',
        label: ta('alerts.backtest.firedRow'),
        kind: 'fired',
        state: 'failing',
        spans: fired
          .filter((s) => s.state === 'firing')
          .map((s) => [s.from, s.to ?? Infinity] as const),
        unknown: fired
          .filter((s) => s.state === 'unknown')
          .map((s) => [s.from, s.to ?? Infinity] as const),
      });
    }
    for (const e of edits) out.push(wouldRow(e, result?.figures.get(e.id)));
    return out;
  }, [fired, edits, result]);
  const current = snap?.allCurrent === true;
  useLayoutEffect(() => {
    if (host.current !== null) host.current.style.height = px(rows.length * LANE_PX);
  });
  const x = (t: number): number =>
    summary === null || !(summary.toMs > summary.fromMs)
      ? 0
      : summary.plot.x +
        ((Math.min(Math.max(t, summary.fromMs), summary.toMs) - summary.fromMs) /
          (summary.toMs - summary.fromMs)) *
          summary.plot.width;
  return (
    <div className={cx(styles['laneBlock'])}>
      {fired === 'failed' && <p className={cx(styles['note'])}>{ta('alerts.backtest.firedOff')}</p>}
      <div
        ref={host}
        className={cx(styles['lanes'], !current && styles['updating'])}
        data-backtest-lanes=""
        data-fresh={current ? 'current' : 'updating'}
        aria-busy={!current}
      >
        <svg className={cx(styles['laneSvg'])} aria-hidden="true">
          <defs>
            <pattern
              id={hatch}
              width="4"
              height="4"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect className={cx(styles['hatchStroke'])} width="1.5" height="4" />
            </pattern>
          </defs>
          {rows.map((r, i) => (
            <g
              key={r.id}
              className={cx(StateEncoding[r.state].className)}
              data-lane={r.kind === 'fired' ? 'fired' : r.id}
              transform={`translate(0 ${String(i * LANE_PX)})`}
            >
              {r.kind === 'fired' ? (
                <>
                  {r.spans.map(([a, b]) => (
                    <rect
                      key={`f${String(a)}`}
                      data-fired-span=""
                      className={cx(styles['firedSpan'])}
                      x={x(a)}
                      y={2}
                      width={Math.max(1, x(b) - x(a))}
                      height={LANE_PX - 4}
                    />
                  ))}
                  {(r.unknown ?? []).map(([a, b]) => (
                    <rect
                      key={`u${String(a)}`}
                      data-unknown-span=""
                      fill={`url(#${hatch})`}
                      x={x(a)}
                      y={2}
                      width={Math.max(1, x(b) - x(a))}
                      height={LANE_PX - 4}
                    />
                  ))}
                </>
              ) : (
                <WouldPath row={r} summary={summary} hatch={hatch} />
              )}
            </g>
          ))}
        </svg>
        <div className={cx(styles['laneLabels'])}>
          {rows.map((r) => (
            <span key={r.id} className={cx(styles['laneLabel'])} data-lane-label="">
              {r.label}
            </span>
          ))}
        </div>
      </div>
      {/* Read only while current; built once per result, not per freshness flip. Out of the flow
          (srOnly): toggling it must not change the block's height, or the chart resizes. */}
      <div hidden={!current} className={cx(styles['srOnly'])}>
        <LaneTable rows={rows} tz={tz} />
      </div>
    </div>
  );
}

/** The lanes' text table "Alert lane": each row's spans (at most 50, then "and n more"). */
const LaneTable = memo(function LaneTable(p: {
  readonly rows: readonly LaneRow[];
  readonly tz: string;
}): JSX.Element {
  const hm = (t: number): string => formatHourMinute(t, p.tz);
  return (
    <table className={cx(styles['srOnly'])} aria-label={ta('alerts.backtest.laneTable')}>
      <caption>{ta('alerts.backtest.laneTable')}</caption>
      <thead>
        <tr>
          <th scope="col">{ta('alerts.backtest.laneRow')}</th>
          <th scope="col">{ta('alerts.backtest.laneFrom')}</th>
          <th scope="col">{ta('alerts.backtest.laneTo')}</th>
        </tr>
      </thead>
      <tbody>
        {p.rows.flatMap((r) => {
          const spans = [...r.spans, ...(r.unknown ?? [])];
          const shown = spans.slice(0, TABLE_ROWS).map(([a, b]) => (
            <tr key={`${r.id}:${String(a)}`}>
              <td>{r.label}</td>
              <td>{hm(a)}</td>
              <td>{Number.isFinite(b) ? hm(b) : ''}</td>
            </tr>
          ));
          if (spans.length > TABLE_ROWS) {
            shown.push(
              <tr key={`${r.id}:more`}>
                <td colSpan={3}>{ta('alerts.backtest.more', { n: spans.length - TABLE_ROWS })}</td>
              </tr>,
            );
          }
          return shown;
        })}
      </tbody>
    </table>
  );
});

/** A would-fire row: its spans merged per pixel and its onsets at most once a pixel, via ref. */
const WouldPath = memo(function WouldPath(p: {
  readonly row: LaneRow;
  readonly summary: FrameSummary | null;
  readonly hatch: string;
}): JSX.Element {
  const spans = useRef<SVGPathElement>(null);
  const onsets = useRef<SVGPathElement>(null);
  const { row, summary } = p;
  useLayoutEffect(() => {
    const x = (t: number): number => timeToX(summary, t);
    const h = LANE_PX - 4;
    let d = '';
    let open: [number, number] | null = null;
    const flush = (): void => {
      if (open === null) return;
      const w = Math.max(1, open[1] - open[0]);
      d += `M${open[0].toFixed(1)} 2h${w.toFixed(1)}v${String(h)}h${(-w).toFixed(1)}Z`;
    };
    for (const [a, b] of row.spans) {
      const x0 = x(a);
      const x1 = x(b);
      if (open !== null && x0 - open[1] < 1) open[1] = Math.max(open[1], x1);
      else {
        flush();
        open = [x0, x1];
      }
    }
    flush();
    spans.current?.setAttribute('d', d);
    let m = '';
    let last = -Infinity;
    for (const t of [...(row.onsets ?? [])].sort((a, b) => a - b)) {
      const at = Math.round(x(t));
      if (at === last) continue;
      last = at;
      m += `M${String(at - 2)} 0h4l-2 3Z`;
    }
    onsets.current?.setAttribute('d', m);
  }, [row, summary]);
  return (
    <>
      <path
        ref={spans}
        className={cx(styles['wouldSpan'])}
        fill={`url(#${p.hatch})`}
        data-would-spans=""
      />
      <path ref={onsets} className={cx(styles['onset'])} data-onsets="" />
    </>
  );
});
