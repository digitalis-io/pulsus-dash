/**
 * The gallery's 3D set (`?set=3d`, #69 Part 1 §5): the line pages of the 3D forms and the T27
 * overlay keys (fixtures until #408 and #409 emit them), the 2 000-lane fleet, the engine's labels,
 * the fallback label and a kind swap. A single series' comparison layers are simulated here
 * (`&compare=ok` | `7d-slow-fail` | `fail`): −1d after 300 ms, −7d after 600 ms, failing as asked.
 * `&tooltip=single|all|hidden` sets the line pages' tooltip mode (T27-016, `e2e:panel-tooltip`);
 * `&rightFirst=1` puts `line-multi`'s first series on a right axis with every 2nd sample dropped
 * (the reference times are a right-axis series' own, #583 H5), and a click on a line selects its
 * series (`data-selection-keys`). `&styles=1` shows the line style's pages instead (#410, T27
 * §4.3: smooth and step joins, a dash, a gradient fill, a stack; points, a line with points, bars
 * and stacked bars). Absent: the pages as they are.
 */
import { useMemo, useState } from 'react';
import { useLocation } from 'react-router';
import { ChartFrame } from '../charts/ChartFrame';
import type {
  EventMarker,
  FrameData,
  FrameSummary,
  LineStyle,
  TooltipMode,
  View3dState,
  VisSpec,
} from '../engine/api';
import type { SeriesFrame } from '../data/frames';
import { SelectionContext } from '../inspector/host';
import type { Selection } from '../inspector/types';
import { Card } from '../kit/Card';
import { cx } from '../kit/cx';
import { useTimeContext } from '../state/useTimeContext';
import { useComparisonLayers, type RunAt } from '../vis/useComparisonLayers';
import styles from './GalleryPage.module.css';
import { synthLines } from './synth';

interface Entry3d {
  readonly id: string;
  readonly title: string;
  readonly spec: VisSpec;
  readonly data: FrameData;
  readonly events?: readonly EventMarker[];
}

const SEED = 6900;

export function gallery3dEntries(w: { fromMs: number; toMs: number }): Entry3d[] {
  const at = (f: number): number => Math.round(w.fromMs + f * (w.toMs - w.fromMs));
  const lines = (i: number, n: number, points: number, base: number, amp: number): FrameData => ({
    kind: 'series',
    series: synthLines({
      seed: SEED + i,
      series: n,
      points,
      ...w,
      name: `metric_${String(i)}`,
      base,
      amp,
    }),
  });
  const rps = { kind: 'suffix', suffix: 'rps' } as const;
  const two = lines(7, 4, 240, 120, 40);
  const right = two.kind === 'series' ? two.series[3] : undefined;
  const twoAxes: FrameData =
    two.kind === 'series' && right !== undefined
      ? {
          kind: 'series',
          series: [
            ...two.series.slice(0, 3),
            { ...right, values: right.values.map((v) => v * 20) },
          ],
        }
      : two;
  const rightKey = right?.key ?? '';
  return [
    {
      id: 'line-multi',
      title: 'Four lanes',
      spec: { kind: 'line', title: 'Four lanes', unit: rps },
      data: lines(0, 4, 240, 120, 40),
    },
    {
      id: 'line-single',
      title: 'One series',
      spec: { kind: 'line', title: 'One series', unit: rps },
      data: lines(1, 1, 240, 120, 40),
    },
    {
      id: 'line-2000',
      title: 'Fleet',
      spec: { kind: 'line', title: 'Fleet', unit: { kind: 'none' } },
      data: lines(2, 2000, 60, 50, 30),
    },
    {
      id: 'line-regions',
      title: 'Regions',
      spec: {
        kind: 'line',
        title: 'Regions',
        unit: rps,
        regions: [
          { id: 'batch', label: 'Batch', fromMs: at(0.15), toMs: at(0.35) },
          { id: 'backup', label: 'Backup', fromMs: at(0.6), toMs: at(0.8) },
        ],
      },
      data: lines(3, 3, 240, 120, 40),
    },
    {
      id: 'line-threshold-areas',
      title: 'Threshold areas',
      spec: {
        kind: 'line',
        title: 'Threshold areas',
        unit: { kind: 'none' },
        thresholdDisplay: 'areas',
        thresholdDirection: 'above',
        thresholds: [
          { value: 10, state: 'watch', label: '10' },
          { value: 20, state: 'failing', label: '20' },
        ],
      },
      data: lines(4, 3, 240, 14, 9),
    },
    // #485 (T30-004): `auto` with thresholds, series colours in 2D and the bands in 3D.
    {
      id: 'line-colour-auto',
      title: 'Series + thresholds in 3D',
      spec: {
        kind: 'line',
        title: 'Series + thresholds in 3D',
        unit: { kind: 'none' },
        thresholds: [
          { value: 10, state: 'watch', label: '10' },
          { value: 20, state: 'failing', label: '20' },
        ],
        colourBy: { d2: 'series', d3: 'seriesThresholds', axis: 'left' },
      },
      data: lines(4, 6, 240, 14, 9),
    },
    {
      id: 'line-ranged-events',
      title: 'Ranged events',
      spec: { kind: 'line', title: 'Ranged events', unit: rps },
      data: lines(5, 3, 240, 120, 40),
      events: [
        { id: 'r1', atMs: at(0.25), endMs: at(0.4), kind: 'deploy', title: 'rollout' },
        { id: 'r2', atMs: at(0.6), endMs: at(0.68), kind: 'annotation', title: 'incident' },
      ],
    },
    {
      id: 'line-two-axes',
      title: 'Two axes',
      spec: {
        kind: 'line',
        title: 'Two axes',
        unit: rps,
        axes: [{ side: 'left' }, { side: 'right' }],
        seriesStyle: { [rightKey]: { axis: 'right' } },
      },
      data: twoAxes,
    },
    {
      id: 'axes-3l1r',
      title: 'Three left, one right',
      spec: {
        kind: 'line',
        title: 'Three left, one right',
        unit: rps,
        axes: [{ side: 'left' }, { side: 'right' }],
        seriesStyle: { [rightKey]: { axis: 'right' } },
      },
      data: twoAxes,
    },
    {
      id: 'line-labels',
      title: 'Labels',
      spec: {
        kind: 'line',
        title: 'Labels',
        unit: rps,
        thresholds: [
          { value: 150, state: 'watch', label: '≥ 150 rps' },
          { value: 170, state: 'failing', label: 'SLO 170 rps' },
        ],
      },
      data: lines(8, 2, 240, 120, 40),
      events: [
        { id: 'e1', atMs: at(0.3), endMs: null, kind: 'deploy', title: 'v2.31' },
        { id: 'e2', atMs: at(0.7), endMs: null, kind: 'config', title: 'pool size 64' },
        { id: 'e3', atMs: at(0.7) + 30_000, endMs: null, kind: 'flag', title: 'checkout-v2' },
      ],
    },
    {
      id: 'text-fallback',
      title: 'Fallback text',
      spec: {
        kind: 'line',
        title: 'Fallback text',
        unit: rps,
        thresholds: [{ value: 150, state: 'watch', label: 'Ωмир 東京 ✓ \u{F8FF}' }],
      },
      data: lines(9, 1, 240, 120, 40),
    },
  ];
}

/** The line style's pages (`&styles=1`, #410): each style on four sparse lanes. */
export function galleryStyleEntries(w: { fromMs: number; toMs: number }): Entry3d[] {
  const rps = { kind: 'suffix', suffix: 'rps' } as const;
  const lines = (i: number, base: number, amp: number): FrameData => ({
    kind: 'series',
    series: synthLines({
      seed: SEED + 40 + i,
      series: 4,
      points: 48,
      ...w,
      name: `metric_s${String(i)}`,
      base,
      amp,
    }),
  });
  const page = (id: string, title: string, style: LineStyle, data: FrameData): Entry3d => ({
    id,
    title,
    spec: { kind: 'line', title, unit: rps, style },
    data,
  });
  const none = { fill: null, stack: null } as const;
  return [
    page(
      'line-smooth',
      'Smooth',
      { ...none, interpolation: 'smooth', width: 2 },
      lines(0, 120, 40),
    ),
    page(
      'line-step',
      'Step',
      { ...none, interpolation: 'stepAfter', width: 1.5 },
      lines(1, 120, 40),
    ),
    page('line-dash', 'Dashed', { ...none, dash: [8, 4], width: 1.5 }, lines(2, 120, 40)),
    page(
      'line-fill-gradient',
      'Filled, gradient',
      {
        fill: { opacity: 35, gradient: 'opacity' },
        stack: null,
        interpolation: 'smooth',
      },
      lines(3, 120, 40),
    ),
    page(
      'line-stacked',
      'Stacked',
      { fill: { opacity: 45, gradient: 'none' }, stack: { mode: 'normal', group: 'A' } },
      lines(4, 30, 10),
    ),
    // #410 part 2: points' sprites, bars' boxes and a stack of bars with its group total.
    page('line-points', 'Points', { ...none, draw: 'points', pointSize: 7 }, lines(5, 120, 40)),
    page(
      'line-line-points',
      'Line and points',
      { ...none, points: 'always', pointSize: 6, width: 1.5 },
      lines(6, 120, 40),
    ),
    page(
      'line-bars',
      'Bars',
      { ...none, draw: 'bars', bar: { width: 0.7, align: 'centre' } },
      lines(7, 120, 40),
    ),
    page(
      'line-bars-stacked',
      'Stacked bars',
      {
        draw: 'bars',
        fill: { opacity: 85, gradient: 'none' },
        stack: { mode: 'normal', group: 'A' },
      },
      lines(8, 30, 10),
    ),
  ];
}

const TOOLTIP_MODES: readonly TooltipMode[] = ['single', 'all', 'hidden'];

/**
 * The dev options of `e2e:panel-tooltip`'s engine leg (#583): `tooltip` a mode for every line
 * page's spec; `rightFirst` `line-multi`'s series 0 on a right axis, its every 2nd sample dropped.
 * Null options leave the entries as they are.
 */
export function withTooltipOptions(
  entries: readonly Entry3d[],
  tooltip: string | null,
  rightFirst: boolean,
): Entry3d[] {
  const mode = TOOLTIP_MODES.find((m) => m === tooltip);
  return entries.map((e) => {
    let next = e;
    if (rightFirst && e.id === 'line-multi' && e.data.kind === 'series' && e.spec.kind === 'line') {
      const [first, ...rest] = e.data.series;
      if (first !== undefined) {
        const keep = (_: number, i: number): boolean => i % 2 === 0;
        next = {
          ...next,
          spec: {
            ...e.spec,
            axes: [{ side: 'left' }, { side: 'right' }],
            seriesStyle: { [first.key]: { axis: 'right' } },
          },
          data: {
            ...e.data,
            series: [
              {
                ...first,
                timestamps: first.timestamps.filter(keep),
                values: first.values.filter(keep),
              },
              ...rest,
            ],
          },
        };
      }
    }
    if (mode !== undefined && next.spec.kind === 'line') {
      next = { ...next, spec: { ...next.spec, tooltip: { mode, sort: 'desc' } } };
    }
    return next;
  });
}

/** The simulated comparison runs (`&compare=`). */
/** `&workspace=1`: the cards open the 3D workspace as product charts do (`e2e:workspace-3d`). */
const WORKSPACE = new URLSearchParams(window.location.search).get('workspace') === '1';

function comparisonRun(mode: string, w: { fromMs: number; toMs: number }): RunAt {
  return (shifted, signal) =>
    new Promise<readonly SeriesFrame[]>((resolve, reject) => {
      const back = w.fromMs - shifted.fromMs;
      const day = back <= 86_400_000;
      const fail = mode === 'fail' || (mode === '7d-slow-fail' && !day);
      const delay = mode === '7d-slow-fail' && !day ? 2_500 : day ? 300 : 600;
      const timer = setTimeout(() => {
        if (fail) {
          reject(new Error('upstream timeout'));
          return;
        }
        resolve(
          synthLines({
            seed: SEED + (day ? 11 : 17),
            series: 1,
            points: 240,
            ...shifted,
            name: 'metric_1',
            base: day ? 110 : 100,
            amp: 35,
          }),
        );
      }, delay);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
}

function Chart3d({ e, compare, select }: { e: Entry3d; compare: string; select: boolean }) {
  const { fromMs, toMs } = useTimeContext().window;
  const [view, setView] = useState<View3dState | null>(null);
  // `&rightFirst=1` (#583): a click on a line selects its series, as a board's Inspector does.
  const [sel, setSel] = useState<Selection | null>(null);
  const [summary, setSummary] = useState<FrameSummary | null>(null);
  const series = e.data.kind === 'series' ? e.data.series.length : 0;
  const run = useMemo(() => comparisonRun(compare, { fromMs, toMs }), [compare, fromMs, toMs]);
  const layers = useComparisonLayers(e.id === 'line-single' ? run : null, {
    active: view !== null && view.p > 0,
    seriesCount: series,
    window: { fromMs, toMs },
    key: e.id,
  });
  const data: FrameData =
    e.data.kind === 'series' && layers.length > 0 ? { ...e.data, comparison: layers } : e.data;
  const chartFrame = (
    <ChartFrame
      view3dMode={WORKSPACE ? 'modal' : 'inline'}
      spec={e.spec}
      data={data}
      onView3d={setView}
      onSummary={setSummary}
      {...(e.events === undefined ? {} : { events: e.events })}
      {...(select
        ? {
            onInspect: (t) => {
              if (t.type === 'point') setSel({ keys: [t.key], fromMs: null, toMs: null });
            },
            onEmptyClick: () => {
              setSel(null);
            },
          }
        : {})}
    />
  );
  return (
    <Card title={e.title}>
      <div
        data-gallery-id={e.id}
        data-summary={summary === null ? undefined : JSON.stringify(summary)}
      >
        {select ? (
          <SelectionContext.Provider value={sel}>{chartFrame}</SelectionContext.Provider>
        ) : (
          chartFrame
        )}
      </div>
    </Card>
  );
}

/** A frame whose kind swaps between line and geomap (`e2e:engine-kind-swap`). */
function KindSwap({ base }: { base: Entry3d }) {
  const [kind, setKind] = useState<'line' | 'geomap'>('line');
  const [sel, setSel] = useState<Selection | null>(null);
  const first = base.data.kind === 'series' ? base.data.series[0] : undefined;
  const spec: VisSpec =
    kind === 'line'
      ? base.spec
      : {
          kind: 'geomap',
          title: base.title,
          unit: { kind: 'none' },
          view: null,
          motion: 'cut',
          size: { by: 'fixed', min: 6, max: 6 },
          colour: 'group',
          symbol: 'circle',
          labels: 'none',
          cluster: false,
          wheelZoom: false,
        };
  return (
    <Card title="Kind swap">
      <div data-gallery-id="kind-swap">
        <button
          type="button"
          onClick={() => {
            setKind('geomap');
          }}
        >
          Show as geomap
        </button>
        <button
          type="button"
          onClick={() => {
            setKind('line');
          }}
        >
          Show as line
        </button>
        <button
          type="button"
          onClick={() => {
            if (first !== undefined) setSel({ keys: [first.key], fromMs: null, toMs: null });
          }}
        >
          Select pod a
        </button>
        <SelectionContext.Provider value={sel}>
          <ChartFrame
            view3dMode="inline"
            spec={spec}
            data={kind === 'line' ? base.data : { kind: 'series', series: [] }}
          />
        </SelectionContext.Provider>
      </div>
    </Card>
  );
}

export function Gallery3d() {
  const { fromMs, toMs } = useTimeContext().window;
  const params = new URLSearchParams(useLocation().search);
  const compare = params.get('compare') ?? 'ok';
  const tooltip = params.get('tooltip');
  const rightFirst = params.get('rightFirst') === '1';
  const stylePages = params.get('styles') === '1';
  const entries = useMemo(
    () =>
      stylePages
        ? galleryStyleEntries({ fromMs, toMs })
        : withTooltipOptions(gallery3dEntries({ fromMs, toMs }), tooltip, rightFirst),
    [fromMs, toMs, tooltip, rightFirst, stylePages],
  );
  const swap = entries[0];
  return (
    <div className={cx(styles['charts'])}>
      {entries.map((e) => (
        <Chart3d key={e.id} e={e} compare={compare} select={rightFirst} />
      ))}
      {swap !== undefined && <KindSwap base={swap} />}
    </div>
  );
}
