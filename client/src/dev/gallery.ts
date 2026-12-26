/** The chart gallery's entries (plan #58 Appendix A §A.1): one per chart kind and stress case. */
import type {
  AxisSpec,
  EventMarker,
  FrameData,
  LineStyle,
  SeriesFrame,
  SeriesStyle,
  TimeWindow,
  VisSpec,
} from '../engine/api';
import { t } from './t';
import { LEVELS, synthHeatmap, synthLevels, synthLines } from './synth';

export const GALLERY_SEED = 20261120;
export type GalleryId =
  | 'line-1'
  | 'line-50'
  | 'line-gaps'
  | 'line-600'
  | 'heatmap'
  | 'bars'
  | 'stat'
  | 'line-thresholds'
  | 'stat-sparkline'
  | 'line-extreme'
  | 'line-events'
  | 'line-bytes-rate'
  | 'stat-uptime'
  | 'line-area'
  | 'line-area-manual'
  | 'line-fill'
  | 'line-stacked'
  | 'line-percent'
  | 'line-breach'
  | 'line-styles'
  | 'line-dots'
  | 'line-points'
  | 'line-bars'
  | 'line-negative'
  | 'line-step'
  | 'line-smooth'
  | 'line-missing'
  | 'line-log'
  | 'line-two-axes'
  | 'line-colour-value'
  | 'line-colour-value-log'
  | 'line-colour-thresholds'
  | 'line-colour-thresholds-fill'
  | 'line-colour-forced'
  | 'line-alerts'
  | 'line-mixed';
export interface GalleryEntry {
  readonly id: GalleryId;
  readonly spec: VisSpec;
  readonly data: FrameData;
  /** Event markers (ADR-0023); absent = none. */
  readonly events?: readonly EventMarker[];
}

/** The colour-by pages' steps (#484): watch at 80 %, failing at 95 %. */
const COLOUR_STEPS = [
  { value: 0.8, state: 'watch', label: '≥ 80 %' },
  { value: 0.95, state: 'failing', label: '≥ 95 %' },
] as const;

const MIB = 1_048_576;
const HEATMAP_BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, Infinity];

/** Each series' finite values mapped onto [−MAX, MAX]: q = (v − lo)/(hi − lo), MAX·(2q − 1); NaN stays; hi === lo → 0. */
function nearLimit(d: FrameData): FrameData {
  if (d.kind !== 'series') return d;
  const series = d.series.map((s) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of s.values) {
      if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const values = s.values.map((v) => {
      if (!Number.isFinite(v)) return v;
      if (hi === lo) return 0;
      const q = (v - lo) / (hi - lo);
      return Number.MAX_VALUE * (2 * q - 1);
    });
    return { ...s, values };
  });
  return { kind: 'series', series };
}

/** The `line-events` markers: a deploy at 30 % of the window, a config and a flag change 30 s apart at 70 %. */
function galleryEvents(w: TimeWindow): EventMarker[] {
  const at = (f: number): number => Math.round(w.fromMs + f * (w.toMs - w.fromMs));
  return [
    { id: 'gallery-deploy', atMs: at(0.3), endMs: null, kind: 'deploy', title: 'v2.31' },
    { id: 'gallery-config', atMs: at(0.7), endMs: null, kind: 'config', title: 'pool size 64' },
    { id: 'gallery-flag', atMs: at(0.7) + 30_000, endMs: null, kind: 'flag', title: 'checkout-v2' },
  ];
}

/**
 * `line-area` (#282 Part 2b, ADR-0036): series 1 over the whole window, series 2 at 20–80 % of
 * it, series 3 with a NaN run at 45–55 %.
 */
function areaSeries(w: TimeWindow, seed: number): FrameData {
  const [a, b, c] = synthLines({
    seed,
    series: 3,
    points: 1_440,
    ...w,
    name: 'checkout_latency_ms',
    base: 120,
    amp: 40,
  });
  if (a === undefined || b === undefined || c === undefined) return { kind: 'series', series: [] };
  const span = w.toMs - w.fromMs;
  const at = (t: number): number => (t - w.fromMs) / span;
  const keep = b.timestamps.map((t) => (at(t) >= 0.2 && at(t) <= 0.8 ? 1 : 0));
  const middle = {
    ...b,
    timestamps: b.timestamps.filter((_, k) => keep[k] === 1),
    values: b.values.filter((_, k) => keep[k] === 1),
  };
  const gap = {
    ...c,
    values: c.values.map((v, k) => {
      const f = at(c.timestamps[k] ?? w.fromMs);
      return f >= 0.45 && f <= 0.55 ? NaN : v;
    }),
  };
  return { kind: 'series', series: [a, middle, gap] };
}

/**
 * `line-area-manual` (#282 Part 2b): a pinned axis [40, 80]; series 1 swings from below it to
 * above it (joins crossing the plot's bottom and top), series 2 has samples at 20 %, 80 % and a
 * finite, NaN, finite triple within 2 ms at 50 % (one column, the line breaking inside it).
 */
function areaManualSeries(w: TimeWindow): FrameData {
  const span = w.toMs - w.fromMs;
  const n = 120;
  const ts = Float64Array.from({ length: n + 1 }, (_, k) => w.fromMs + Math.round((k * span) / n));
  const swing = ts.map((_, k) => 60 + 45 * Math.sin((k / n) * 4 * Math.PI));
  const at = (f: number): number => w.fromMs + Math.round(f * span);
  const mid = at(0.5);
  return {
    kind: 'series',
    series: [
      {
        key: '00000000000a7e01',
        labels: { __name__: 'swing' },
        timestamps: ts,
        values: swing,
      },
      {
        key: '00000000000a7e02',
        labels: { __name__: 'inner_gap' },
        timestamps: new Float64Array([at(0.2), mid - 1, mid, mid + 1, at(0.8)]),
        values: new Float64Array([50, 70, NaN, 45, 55]),
      },
    ],
  };
}

/**
 * `line-stacked` (#405, T27-004): four series stacked; series 2 has samples only over 25–75 % of
 * the window (it adds 0 elsewhere), series 3 a NaN run at 40–50 % (its band shows the gap).
 */
function stackedSeries(w: TimeWindow, seed: number): FrameData {
  const all = synthLines({
    seed,
    series: 4,
    points: 240,
    ...w,
    name: 'http_requests_by_route',
    base: 300,
    amp: 120,
  });
  const span = w.toMs - w.fromMs;
  const at = (t: number): number => (t - w.fromMs) / span;
  const series = all.map((s, j) => {
    if (j === 1) {
      const keep = (t: number): boolean => at(t) >= 0.25 && at(t) <= 0.75;
      return {
        ...s,
        timestamps: s.timestamps.filter(keep),
        values: s.values.filter((_, k) => keep(s.timestamps[k] ?? NaN)),
      };
    }
    if (j === 2) {
      return {
        ...s,
        values: s.values.map((v, k) => {
          const f = at(s.timestamps[k] ?? w.fromMs);
          return f >= 0.4 && f <= 0.5 ? NaN : v;
        }),
      };
    }
    return s;
  });
  return { kind: 'series', series };
}

/**
 * `line-missing` (#407, T27-002): three series at 1 min over the window, connected below 5 min and
 * broken above 5 min: series 1 has a 3 min NaN run at 30 % (bridged), series 2 a 12 min NaN run at
 * 55 % (a gap), series 3 no samples over 12 min at 75 % (broken by `gapAboveMs`).
 */
function missingSeries(w: TimeWindow, seed: number): FrameData {
  const all = synthLines({
    seed,
    series: 3,
    points: 60,
    ...w,
    name: 'queue_consumer_lag',
    base: 400,
    amp: 150,
  });
  const span = w.toMs - w.fromMs;
  const at = (t: number): number => (t - w.fromMs) / span;
  const series = all.map((s, j) => {
    const f = (k: number): number => at(s.timestamps[k] ?? w.fromMs);
    if (j === 0) {
      return { ...s, values: s.values.map((v, k) => (f(k) > 0.29 && f(k) < 0.33 ? NaN : v)) };
    }
    if (j === 1) {
      return { ...s, values: s.values.map((v, k) => (f(k) > 0.54 && f(k) < 0.74 ? NaN : v)) };
    }
    const keep = s.timestamps.map((_, k) => (f(k) > 0.74 && f(k) < 0.94 ? 0 : 1));
    return {
      ...s,
      timestamps: s.timestamps.filter((_, k) => keep[k] === 1),
      values: s.values.filter((_, k) => keep[k] === 1),
    };
  });
  return { kind: 'series', series };
}

/**
 * `line-log` (#408, T27-006): three request rates two decades apart (×1, ×100, ×10 000), the
 * first with two samples at 0 (a log axis does not draw them: "2 ≤ 0 not shown").
 */
function logSeries(w: TimeWindow, seed: number, name = 'route_requests_per_second'): FrameData {
  const all = synthLines({
    seed,
    series: 3,
    points: 120,
    ...w,
    name,
    base: 40,
    amp: 25,
  });
  const series = all.map((s, j) => ({
    ...s,
    values: s.values.map((v, k) => (j === 0 && (k === 30 || k === 31) ? 0 : v * 100 ** j)),
  }));
  return { kind: 'series', series };
}

/**
 * `line-two-axes` (#408, T27-006, VIZ-019): a request rate on the left and a latency on the right
 * (the second series bound right by `seriesStyle`), each axis in its first series' colour.
 */
function twoAxesEntry(w: TimeWindow, seed: number, title: string): GalleryEntry {
  const [rate] = synthLines({
    seed,
    series: 1,
    points: 240,
    ...w,
    name: 'edge_requests_per_second',
    base: 1200,
    amp: 300,
  });
  const [latency] = synthLines({
    seed: seed + 1,
    series: 1,
    points: 240,
    ...w,
    name: 'http_latency_p99_ms',
    base: 240,
    amp: 90,
  });
  const series = [rate, latency].filter((s) => s !== undefined);
  const style: LineStyle = { fill: 'auto', stack: null };
  const axis: AxisSpec = {
    side: 'left',
    scale: { kind: 'linear' },
    softMin: null,
    softMax: null,
    min: null,
    max: null,
    label: 'Requests per second',
    decimals: null,
  };
  return {
    id: 'line-two-axes',
    spec: {
      kind: 'line',
      title,
      unit: { kind: 'none' },
      style,
      axes: [axis, { ...axis, side: 'right', label: 'p99 latency, ms', decimals: 0 }],
      seriesStyle: Object.fromEntries(
        series.slice(1).map((s) => [s.key, { ...style, axis: 'right' as const }]),
      ),
    },
    data: { kind: 'series', series },
  };
}

/**
 * `line-mixed` (#565, T27-010, T28-001): each series in a style of its own over the panel's: the
 * request rate as the panel draws it (a line over its area), last week's dashed, the errors as
 * bars, and the latency on the right, smooth over a fill. Four series: the most with an area.
 */
function mixedEntry(w: TimeWindow, seed: number, title: string): GalleryEntry {
  const one = (i: number, name: string, base: number, amp: number): readonly SeriesFrame[] =>
    synthLines({ seed: seed + i, series: 1, points: 60, ...w, name, base, amp });
  const series = [
    ...one(0, 'edge_requests_per_second', 1200, 260),
    ...one(1, 'edge_requests_last_week', 1050, 220),
    ...one(2, 'edge_errors_per_second', 240, 200),
    ...one(3, 'http_latency_p99_ms', 240, 90),
  ];
  const plain: LineStyle = { fill: null, stack: null, points: 'never' };
  const own: readonly (SeriesStyle | null)[] = [
    null,
    { own: { ...plain, dash: [6, 4] } },
    { own: { ...plain, draw: 'bars', fill: { opacity: 70, gradient: 'none' } } },
    {
      axis: 'right',
      own: {
        ...plain,
        fill: { opacity: 30, gradient: 'opacity' },
        width: 2,
        interpolation: 'smooth',
      },
    },
  ];
  const axis: AxisSpec = {
    side: 'left',
    scale: { kind: 'linear' },
    softMin: 0,
    softMax: null,
    min: null,
    max: null,
    label: 'Requests per second',
    decimals: 0,
  };
  return {
    id: 'line-mixed',
    spec: {
      kind: 'line',
      title,
      unit: { kind: 'none' },
      area: true,
      style: { fill: 'auto', stack: null, points: 'auto' },
      axes: [axis, { ...axis, side: 'right', label: 'p99 latency, ms' }],
      seriesStyle: Object.fromEntries(
        series.flatMap((s, i) => {
          const o = own[i] ?? null;
          return o === null ? [] : [[s.key, o] as const];
        }),
      ),
    },
    data: { kind: 'series', series },
  };
}

/**
 * The entries in table order; entry `i` uses seed `(seed ?? GALLERY_SEED) + i`. Entries 7
 * and 8 show threshold lines and a stat sparkline (#64 Part B, ADR-0022); entry 9 spans values near
 * the largest finite number (#97); entry 10 has three event markers, two of them gathered into a
 * `+2` chip (#64 Part C, ADR-0023); entries 11 and 12 are in the panel units of #290 (bytes per second
 * on IEC ticks, and an uptime in days); the last two are shaded (#282 Part 2b, ADR-0036). None
 * after the first four is a parity entry.
 */
export function galleryEntries(w: TimeWindow, seed?: number): GalleryEntry[] {
  const s0 = seed ?? GALLERY_SEED;
  const win = { fromMs: w.fromMs, toMs: w.toMs };
  const lines = (
    i: number,
    series: number,
    points: number,
    name: string,
    base: number,
    amp: number,
    gaps = false,
  ): FrameData => ({
    kind: 'series',
    series: synthLines({ seed: s0 + i, series, points, ...win, name, base, amp, gaps }),
  });
  return [
    {
      id: 'line-1',
      spec: { kind: 'line', title: t('gallery.line1'), unit: { kind: 'suffix', suffix: 'rps' } },
      data: lines(0, 1, 1_440, 'http_requests_per_second', 1200, 300),
    },
    {
      id: 'line-50',
      spec: { kind: 'line', title: t('gallery.line50'), unit: { kind: 'time', base: 'ms' } },
      data: lines(1, 50, 1_440, 'http_request_duration_ms', 180, 40),
    },
    {
      id: 'line-gaps',
      spec: { kind: 'line', title: t('gallery.gaps'), unit: { kind: 'none' } },
      data: lines(2, 3, 1_440, 'queue_depth', 40, 15, true),
    },
    {
      id: 'line-600',
      spec: { kind: 'line', title: t('gallery.line600'), unit: { kind: 'bytes' } },
      data: lines(3, 600, 60, 'container_memory_bytes', 8e8, 2e8),
    },
    {
      id: 'heatmap',
      spec: {
        kind: 'heatmap',
        title: t('gallery.heatmap'),
        unit: { kind: 'time', base: 's' },
        countUnit: { kind: 'none' },
      },
      data: {
        kind: 'heatmap',
        heatmap: synthHeatmap({ seed: s0 + 4, ...win, columns: 60, bounds: HEATMAP_BOUNDS }),
      },
    },
    {
      id: 'bars',
      spec: {
        kind: 'bars',
        title: t('gallery.bars'),
        unit: { kind: 'suffix', suffix: 'lines' },
        stacking: 'normal',
        categoryLabel: 'level',
        categoryOrder: LEVELS,
      },
      data: {
        kind: 'series',
        series: synthLevels({ seed: s0 + 5, ...win, buckets: 60, levels: LEVELS }),
      },
    },
    {
      id: 'stat',
      spec: { kind: 'stat', title: t('gallery.stat'), unit: { kind: 'time', base: 'ms' } },
      data: { kind: 'scalar', scalar: { value: 2843, timestampMs: w.toMs } },
    },
    {
      id: 'line-thresholds',
      spec: {
        kind: 'line',
        title: t('gallery.lineThresholds'),
        unit: { kind: 'time', base: 's' },
        thresholds: [
          { value: 0.25, state: 'watch', label: '≥ 250 ms' },
          { value: 0.3, state: 'failing', label: 'SLO p99 ≤ 300 ms' },
        ],
      },
      data: lines(7, 3, 1_440, 'http_request_duration_seconds', 0.2, 0.06),
    },
    {
      id: 'stat-sparkline',
      spec: { kind: 'stat', title: t('gallery.statSparkline'), unit: { kind: 'time', base: 'ms' } },
      data: lines(8, 1, 120, 'http_request_duration_p99_ms', 280, 60),
    },
    {
      id: 'line-extreme',
      spec: { kind: 'line', title: t('gallery.lineExtreme'), unit: { kind: 'none' } },
      data: nearLimit(lines(9, 1, 1_440, 'near_limit_values', 0, 1)),
    },
    {
      id: 'line-events',
      spec: {
        kind: 'line',
        title: t('gallery.lineEvents'),
        unit: { kind: 'suffix', suffix: 'rps' },
      },
      data: lines(10, 1, 1_440, 'checkout_requests_per_second', 1200, 300),
      events: galleryEvents(win),
    },
    {
      id: 'line-bytes-rate',
      spec: {
        kind: 'line',
        title: t('gallery.lineBytesRate'),
        unit: { kind: 'bytes', perSecond: true },
      },
      data: lines(11, 1, 1_440, 'node_network_receive_bytes_per_second', 2.5 * MIB, 0.8 * MIB),
    },
    {
      id: 'stat-uptime',
      spec: { kind: 'stat', title: t('gallery.statUptime'), unit: { kind: 'time', base: 's' } },
      data: { kind: 'scalar', scalar: { value: 671000, timestampMs: w.toMs } },
    },
    {
      id: 'line-area',
      spec: { kind: 'line', title: t('gallery.lineArea'), unit: { kind: 'none' }, area: true },
      data: areaSeries(win, s0 + 13),
    },
    {
      id: 'line-area-manual',
      spec: {
        kind: 'line',
        title: t('gallery.lineAreaManual'),
        unit: { kind: 'none' },
        valueRange: { min: 40, max: 80 },
        area: true,
      },
      data: areaManualSeries(win),
    },
    // #405 (T27-003, T27-004): the styled fills and the stacks.
    {
      id: 'line-fill',
      spec: {
        kind: 'line',
        title: t('gallery.lineFill'),
        unit: { kind: 'time', base: 'ms' },
        style: { fill: { opacity: 35, gradient: 'hue' }, stack: null },
      },
      data: lines(19, 2, 240, 'payment_latency_ms', 120, 50),
    },
    {
      id: 'line-stacked',
      spec: {
        kind: 'line',
        title: t('gallery.lineStacked'),
        unit: { kind: 'suffix', suffix: 'rps' },
        style: {
          fill: { opacity: 60, gradient: 'opacity' },
          stack: { mode: 'normal', group: 'A' },
        },
      },
      data: stackedSeries(win, s0 + 20),
    },
    {
      id: 'line-percent',
      spec: {
        kind: 'line',
        title: t('gallery.linePercent'),
        unit: { kind: 'suffix', suffix: 'rps' },
        style: { fill: { opacity: 70, gradient: 'none' }, stack: { mode: 'percent', group: 'A' } },
      },
      data: lines(21, 3, 240, 'http_requests_by_code', 400, 200),
    },
    {
      id: 'line-breach',
      spec: {
        kind: 'line',
        title: t('gallery.lineBreach'),
        unit: { kind: 'percentunit' },
        thresholds: [
          { value: 0.8, state: 'watch', label: '≥ 80 %' },
          { value: 0.95, state: 'failing', label: '≥ 95 %' },
        ],
        style: { fill: { opacity: 40, gradient: 'scheme' }, stack: null },
      },
      data: lines(22, 1, 240, 'node_cpu_utilisation', 0.78, 0.2),
    },
    // #406 (T27-001, T27-005): the draw styles.
    {
      id: 'line-styles',
      spec: {
        kind: 'line',
        title: t('gallery.lineStyles'),
        unit: { kind: 'time', base: 'ms' },
        style: { fill: 'auto', stack: null, width: 2, dash: [8, 4], points: 'always' },
      },
      data: lines(23, 2, 24, 'checkout_step_latency_ms', 180, 60),
    },
    {
      id: 'line-dots',
      spec: {
        kind: 'line',
        title: t('gallery.lineDots'),
        unit: { kind: 'suffix', suffix: 'rps' },
        style: { fill: 'auto', stack: null, width: 2, dash: 'dot' },
      },
      data: lines(24, 2, 240, 'http_requests_baseline', 600, 150),
    },
    {
      id: 'line-points',
      spec: {
        kind: 'line',
        title: t('gallery.linePoints'),
        unit: { kind: 'time', base: 'ms' },
        style: { fill: 'auto', stack: null, draw: 'points', pointSize: 4 },
      },
      data: lines(25, 3, 60, 'gc_pause_ms', 40, 25),
    },
    {
      id: 'line-bars',
      spec: {
        kind: 'line',
        title: t('gallery.lineBars'),
        unit: { kind: 'suffix', suffix: 'req' },
        style: {
          fill: { opacity: 85, gradient: 'none' },
          stack: { mode: 'normal', group: 'A' },
          draw: 'bars',
          bar: { width: 0.8, align: 'centre' },
        },
      },
      data: lines(26, 2, 30, 'http_requests_per_2m', 900, 300),
    },
    {
      id: 'line-negative',
      spec: {
        kind: 'line',
        title: t('gallery.lineNegative'),
        unit: { kind: 'bytes', perSecond: true },
        style: {
          fill: { opacity: 30, gradient: 'opacity' },
          stack: { mode: 'normal', group: 'A' },
          negateY: true,
        },
      },
      data: lines(27, 1, 240, 'node_network_transmit_bytes', 4e6, 2e6),
    },
    // #407 (T27-002): interpolation and missing data.
    {
      id: 'line-step',
      spec: {
        kind: 'line',
        title: t('gallery.lineStep'),
        unit: { kind: 'none' },
        style: {
          fill: { opacity: 20, gradient: 'none' },
          stack: null,
          interpolation: 'stepAfter',
        },
      },
      data: lines(28, 2, 24, 'worker_queue_depth', 40, 20),
    },
    {
      id: 'line-smooth',
      spec: {
        kind: 'line',
        title: t('gallery.lineSmooth'),
        unit: { kind: 'time', base: 'ms' },
        style: { fill: 'auto', stack: null, interpolation: 'smooth', points: 'always' },
      },
      data: lines(29, 2, 30, 'checkout_latency_p99_ms', 220, 80),
    },
    {
      id: 'line-missing',
      spec: {
        kind: 'line',
        title: t('gallery.lineMissing'),
        unit: { kind: 'none' },
        style: {
          fill: 'auto',
          stack: null,
          nulls: { mode: 'connect', belowMs: 300_000 },
          gapAboveMs: 300_000,
        },
      },
      data: missingSeries(win, s0 + 30),
    },
    // #408 (T27-006): value axes.
    {
      id: 'line-log',
      spec: {
        kind: 'line',
        title: t('gallery.lineLog'),
        unit: { kind: 'none' },
        style: { fill: 'auto', stack: null },
        axes: [
          {
            side: 'left',
            scale: { kind: 'log', base: 10 },
            softMin: null,
            softMax: null,
            min: null,
            max: null,
            label: '',
            decimals: null,
          },
        ],
      },
      data: logSeries(win, s0 + 31),
    },
    twoAxesEntry(win, s0 + 32, t('gallery.lineTwoAxes')),
    // #484 (T30-004 to T30-006): colour by value and by the threshold bands, and forced colours.
    {
      id: 'line-colour-value',
      spec: {
        kind: 'line',
        title: t('gallery.lineColourValue'),
        unit: { kind: 'percentunit' },
        style: { fill: { opacity: 25, gradient: 'opacity' }, stack: null },
        colourBy: { d2: 'value', d3: 'value', axis: 'left' },
        colourDomain: { lo: 0, hi: 1 },
      },
      data: lines(28, 3, 240, 'node_cpu_by_value', 0.55, 0.35),
    },
    // T30-002 on T27-006: the ramp follows a log 10 axis, decades apart.
    {
      id: 'line-colour-value-log',
      spec: {
        kind: 'line',
        title: t('gallery.lineColourValueLog'),
        unit: { kind: 'none' },
        style: { fill: 'auto', stack: null },
        axes: [
          {
            side: 'left',
            scale: { kind: 'log', base: 10 },
            softMin: null,
            softMax: null,
            min: null,
            max: null,
            label: '',
            decimals: null,
          },
        ],
        colourBy: { d2: 'value', d3: 'value', axis: 'left' },
      },
      data: logSeries(win, s0 + 33, 'route_requests_by_value'),
    },
    {
      id: 'line-colour-thresholds',
      spec: {
        kind: 'line',
        title: t('gallery.lineColourThresholds'),
        unit: { kind: 'percentunit' },
        thresholds: COLOUR_STEPS,
        colourBy: { d2: 'thresholds', d3: 'thresholds', axis: 'left' },
      },
      data: lines(29, 2, 240, 'node_cpu_banded', 0.78, 0.2),
    },
    {
      id: 'line-colour-thresholds-fill',
      spec: {
        kind: 'line',
        title: t('gallery.lineColourThresholdsFill'),
        unit: { kind: 'percentunit' },
        thresholds: COLOUR_STEPS,
        style: { fill: { opacity: 40, gradient: 'opacity' }, stack: null },
        colourBy: { d2: 'thresholds', d3: 'thresholds', axis: 'left' },
      },
      data: lines(30, 1, 240, 'node_cpu_filled', 0.78, 0.2),
    },
    {
      id: 'line-colour-forced',
      spec: {
        kind: 'line',
        title: t('gallery.lineColourForced'),
        unit: { kind: 'percentunit' },
        thresholds: COLOUR_STEPS,
        colourBy: { d2: 'series', d3: 'series', axis: 'left' },
        bandPatterns: true,
        glow: false,
      },
      data: lines(31, 1, 240, 'node_cpu_patterned', 0.78, 0.2),
    },
    alertsEntry(win, lines(32, 3, 240, 'checkout_latency_seconds', 1.1, 0.5)),
    mixedEntry(win, s0 + 33, t('gallery.lineMixed')),
  ];
}

/**
 * `line-alerts` (#526 part B, T27-013 (b), (c), T27-009 (c)): a board panel's alerts as the renderer
 * draws them: a degraded firing tint over 20–35 % of the window and a failing one from 70 % to the
 * right edge, a watch range area over 0.8–1.4 s, three lanes reserved under the plot, and the
 * first series a problem series stroked last.
 */
function alertsEntry(w: TimeWindow, data: FrameData): GalleryEntry {
  const at = (f: number): number => w.fromMs + f * (w.toMs - w.fromMs);
  const first = data.kind === 'series' ? data.series[0]?.key : undefined;
  return {
    id: 'line-alerts',
    spec: {
      kind: 'line',
      title: t('gallery.lineAlerts'),
      unit: { kind: 'time', base: 's' },
      alerts: {
        tint: [
          { fromMs: at(0.2), toMs: at(0.35), state: 'degraded' },
          { fromMs: at(0.7), toMs: null, state: 'failing' },
        ],
        areas: [{ lo: 0.8, hi: 1.4, state: 'watch' }],
        laneRows: 3,
        problem: first === undefined ? [] : [first],
      },
    },
    data,
  };
}
