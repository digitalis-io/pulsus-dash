/**
 * The histogram gallery's entries (#208, T21 §10 H9, H22, H25): seeded series, pure functions of
 * the seed and the window, drawn by `HistogramChart` through the panel worker.
 *
 * - `histogram-groups-other` (H9): `version` v1…v9 with drawable 10…2 per step plus one series
 *   without it, stacked: v1…v7 with their patterns and `other (3)` = v8, v9, "version absent".
 * - `histogram-log-tiny` (H25): values from 1e−290 to 1e−289 on a log axis, auto bins.
 * - `histogram-latency-ecdf` (H22): three services' latencies (log-normal, one with a slow tail
 *   cut off from the body), overlaid on a log axis with each group's ECDF.
 * - `histogram-cdf`: one service's latency with the panel's CDF, stacked, and a lone outlier.
 */
import type { SeriesFrame } from '../data/frames';
import type { HistogramSpec, TimeWindow, Unit } from '../engine/api';
import type { HistogramOptions } from '../vis/transforms/histogram';
import { keyHash } from './keyHash';
import { hash01 } from './synth';

export type HistogramGalleryId =
  'histogram-groups-other' | 'histogram-log-tiny' | 'histogram-latency-ecdf' | 'histogram-cdf';

export interface HistogramGalleryEntry {
  readonly id: HistogramGalleryId;
  readonly spec: HistogramSpec;
  readonly options: HistogramOptions;
  readonly series: readonly SeriesFrame[];
}

/** Each gallery chart is this wide (CSS px). */
export const HISTOGRAM_GALLERY_W = 560;

const NONE: Unit = { kind: 'none' };
const MS: Unit = { kind: 'time', base: 'ms' };
const STEPS = 60;

function seriesOf(
  labels: Readonly<Record<string, string>>,
  w: TimeWindow,
  value: (i: number) => number,
  steps = STEPS,
): SeriesFrame {
  const step = (w.toMs - w.fromMs) / steps;
  const timestamps = new Float64Array(steps);
  const values = new Float64Array(steps);
  for (let i = 0; i < steps; i++) {
    timestamps[i] = Math.round(w.fromMs + i * step);
    values[i] = value(i);
  }
  return { key: keyHash(labels), labels, timestamps, values };
}

/** A standard normal from two hashes (Box–Muller). */
function normal(seed: number, a: number, b: number): number {
  const u = Math.max(1e-12, hash01(seed, a, b, 1));
  const v = hash01(seed, a, b, 2);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function options(o: Partial<HistogramOptions>): HistogramOptions {
  return {
    binMode: 'auto',
    binCount: 20,
    binWidth: null,
    scale: 'linear',
    groupBy: null,
    groupMode: 'stack',
    cumulative: 'none',
    unit: NONE,
    ...o,
  };
}

function spec(title: string, o: HistogramOptions): HistogramSpec {
  return {
    kind: 'histogram',
    title,
    unit: o.unit,
    scale: o.scale,
    groupMode: o.groupMode,
    cumulative: o.cumulative,
  };
}

export function histogramGalleryEntries(w: TimeWindow, seed: number): HistogramGalleryEntry[] {
  // H9: v1…v9 with 10…2 series each, plus one series without `version`.
  const versions: SeriesFrame[] = [];
  for (let v = 1; v <= 9; v++) {
    for (let j = 0; j < 11 - v; j++) {
      versions.push(
        seriesOf({ version: `v${String(v)}`, pod: `p${String(j)}` }, w, (i) =>
          Math.max(1, 120 + 10 * v + 18 * normal(seed, v * 100 + j, i)),
        ),
      );
    }
  }
  versions.push(seriesOf({ pod: 'canary' }, w, (i) => 200 + 10 * normal(seed, 999, i)));
  const groups = options({ binMode: 'count', binCount: 24, groupBy: 'version', unit: MS });

  const tiny = [seriesOf({ probe: 'tiny' }, w, (i) => 1e-290 * (1 + 9 * hash01(seed, 7, i)))];
  const tinyOptions = options({ scale: 'log' });

  // H22: three services, log-normal latencies; checkout has a slow tail cut off from its body.
  const services = ['cart', 'checkout', 'search'];
  const latency: SeriesFrame[] = [];
  services.forEach((svc, s) => {
    for (let j = 0; j < 6; j++) {
      latency.push(
        seriesOf({ service: svc, pod: `${svc}-${String(j)}` }, w, (i) => {
          const slow = svc === 'checkout' && hash01(seed, s, j, i) < 0.01;
          const mu = slow ? Math.log(4000) : Math.log(40 + 30 * s);
          return Math.exp(mu + 0.45 * normal(seed, s * 10 + j, i));
        }),
      );
    }
  });
  const ecdf = options({
    scale: 'log',
    binMode: 'count',
    binCount: 40,
    groupBy: 'service',
    groupMode: 'overlay',
    cumulative: 'ecdf',
    unit: MS,
  });

  const one: SeriesFrame[] = [];
  for (let j = 0; j < 8; j++) {
    one.push(
      seriesOf({ service: 'api', pod: `api-${String(j)}` }, w, (i) =>
        Math.max(0.5, 80 + 25 * normal(seed, 500 + j, i)),
      ),
    );
  }
  // A lone outlier far right of the body: it keeps its caret and its 2 px bar.
  one.push(seriesOf({ service: 'api', pod: 'api-stuck' }, w, (i) => (i === 30 ? 900 : NaN)));
  const cdfOptions = options({ binMode: 'count', binCount: 30, cumulative: 'cdf', unit: MS });

  return [
    {
      id: 'histogram-groups-other',
      spec: spec('Request latency by version', groups),
      options: groups,
      series: versions,
    },
    {
      id: 'histogram-log-tiny',
      spec: spec('Tiny probe values', tinyOptions),
      options: tinyOptions,
      series: tiny,
    },
    {
      id: 'histogram-latency-ecdf',
      spec: spec('Latency by service', ecdf),
      options: ecdf,
      series: latency,
    },
    {
      id: 'histogram-cdf',
      spec: spec('API latency', cdfOptions),
      options: cdfOptions,
      series: one,
    },
  ];
}
