/**
 * The gallery's stat tiles (#174; T22 §10.4, VIZ-069): `stat-grid`, six services' p99 latency in a
 * grid with watch and failing thresholds, every tile named; and `stat-delta`, one request rate
 * against its value a day before (`▲ 20 %`). Deterministic waves; kept apart from
 * `gallery.ts`, whose entries the engine-fixture generator loads.
 */
import type { FrameData, SeriesFrame, StatSpec, TimeWindow } from '../engine/api';
import { t } from '../i18n/t';
import type { ExploreResult } from '../vis/autovis';
import { statPlan } from '../vis/stat';
import type { Thresholds } from '../vis/thresholds';
import { COMPLETE } from './categorySynth';
import { keyHash } from './keyHash';

export type StatGalleryId = 'stat-grid' | 'stat-delta';

export interface StatGalleryEntry {
  readonly id: StatGalleryId;
  readonly spec: StatSpec;
  readonly data: FrameData;
}

const POINTS = 60;

/** One series `{service=name}` over `w`: `base` ± `amp` in `1 + j mod 3` waves, phase `j`. */
function series(w: TimeWindow, j: number, name: string, base: number, amp: number): SeriesFrame {
  const labels = { __name__: 'http_request_duration_p99_ms', service: name };
  const step = Math.floor((w.toMs - w.fromMs) / (POINTS - 1));
  const timestamps = new Float64Array(POINTS);
  const values = new Float64Array(POINTS);
  for (let k = 0; k < POINTS; k++) {
    timestamps[k] = w.fromMs + k * step;
    const turn = (2 * Math.PI * k * (1 + (j % 3))) / (POINTS - 1);
    values[k] = Math.round(base + amp * Math.sin(turn + j));
  }
  return { key: keyHash(labels), labels, timestamps, values };
}

const rangeOf = (s: readonly SeriesFrame[]): Exclude<ExploreResult, { kind: 'string' }> => ({
  kind: 'series',
  source: 'range',
  series: s,
  stepMs: 60_000,
  completeness: COMPLETE,
});

/** p99 latency: watch from 250 ms, failing from 400 ms. */
const LATENCY: Thresholds = {
  direction: 'above',
  steps: [
    { value: 250, state: 'watch', label: '' },
    { value: 400, state: 'failing', label: '' },
  ],
};

export function galleryStats(w: TimeWindow): StatGalleryEntry[] {
  const services: [string, number, number][] = [
    ['checkout', 440, 30],
    ['cart', 290, 25],
    ['search', 180, 30],
    ['catalogue', 120, 20],
    ['auth', 90, 15],
    ['payments', 210, 25],
  ];
  const grid = statPlan(
    rangeOf(services.map(([name, base, amp], j) => series(w, j, name, base, amp))),
    {
      title: t('gallery.statGrid'),
      unit: { kind: 'time', base: 'ms' },
      options: { layout: 'grid' },
      thresholds: LATENCY,
      legendFormat: '{{service}}',
      base: null,
    },
  );
  const now = series(w, 7, 'api', 120, 6);
  const day = 86_400_000;
  const before: SeriesFrame = {
    ...now,
    timestamps: now.timestamps.map((x) => x - day),
    values: now.values.map(() => 100),
  };
  // The value is the last sample: 120 against a baseline of 100 → ▲ 20 %.
  const values = Float64Array.from(now.values);
  values[values.length - 1] = 120;
  const delta = statPlan(rangeOf([{ ...now, values }]), {
    title: t('gallery.statDelta'),
    unit: { kind: 'none' },
    options: { baselineOffset: '1d', textMode: 'valueAndName' },
    thresholds: null,
    legendFormat: '{{service}}',
    base: rangeOf([before]),
  });
  return [
    { id: 'stat-grid', spec: grid.spec, data: grid.data },
    { id: 'stat-delta', spec: delta.spec, data: delta.data },
  ];
}
