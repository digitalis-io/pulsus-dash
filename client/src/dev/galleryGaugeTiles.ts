/**
 * The gauge and bullet gallery (#431; T22 §4.8.5, VIZ-069): `gauge` (one disk at 87 % against watch
 * 80 and failing 90, with its value a day before), `gauge-grid` (nine hosts' disks on one scale),
 * `bullet` (one throughput against its target and a watch floor, with the 5-tick axis),
 * `bullet-grid` (six services' p99 latency against a 250 ms target) and `gauge-64` (64 hosts, the
 * T22 §4.8.4 row of `bench:frame-gallery`). Instant answers, so every page is deterministic.
 */
import type { BulletSpec, FrameData, GaugeSpec } from '../engine/api';
import { t } from '../i18n/t';
import type { ExploreResult } from '../vis/autovis';
import { bulletPlan, gaugePlan } from '../vis/gauge';
import type { Thresholds } from '../vis/thresholds';
import { COMPLETE } from './categorySynth';
import { keyHash } from './keyHash';

export type GaugeTilePage = 'gauge' | 'gauge-grid' | 'bullet' | 'bullet-grid' | 'gauge-64';
export const GAUGE_TILE_PAGES: readonly GaugeTilePage[] = [
  'gauge',
  'gauge-grid',
  'bullet',
  'bullet-grid',
  'gauge-64',
];

export interface GaugeTileEntry {
  readonly id: string;
  readonly title: string;
  readonly spec: GaugeSpec | BulletSpec;
  readonly data: FrameData;
  /** The cell's size class. */
  readonly size: 'one' | 'tiles' | 'wide';
}

type NonString = Exclude<ExploreResult, { kind: 'string' }>;

const AT = 1_800_000_000_000;

/** An instant answer of `{label=name}` = value for each pair. */
function answer(metric: string, label: string, pairs: readonly (readonly [string, number])[]) {
  const r: NonString = {
    kind: 'series',
    source: 'instant',
    series: pairs.map(([name, value]) => {
      const labels = { __name__: metric, [label]: name };
      return {
        key: keyHash(labels),
        labels,
        timestamps: Float64Array.of(AT),
        values: Float64Array.of(value),
      };
    }),
    stepMs: null,
    completeness: COMPLETE,
  };
  return r;
}

const DISK: Thresholds = {
  direction: 'above',
  steps: [
    { value: 80, state: 'watch', label: '' },
    { value: 90, state: 'failing', label: '' },
  ],
};
const LATENCY: Thresholds = {
  direction: 'above',
  steps: [
    { value: 250, state: 'watch', label: '' },
    { value: 400, state: 'failing', label: '' },
  ],
};
const FLOOR: Thresholds = {
  direction: 'below',
  steps: [{ value: 600, state: 'watch', label: '' }],
};
const PCT = { kind: 'percent' } as const;

export function galleryGaugeTiles(page: GaugeTilePage): GaugeTileEntry[] {
  switch (page) {
    case 'gauge': {
      const title = t('gaugeTiles.disk');
      const p = gaugePlan(answer('disk_used_percent', 'host', [['db-1', 87]]), {
        title,
        unit: PCT,
        options: { baselineOffset: '1d' },
        thresholds: DISK,
        legendFormat: '{{host}}',
        base: answer('disk_used_percent', 'host', [['db-1', 72]]),
      });
      return [{ id: 'gauge', title, spec: p.spec, data: p.data, size: 'one' }];
    }
    case 'gauge-grid': {
      const title = t('gaugeTiles.disks');
      const hosts: [string, number][] = [
        ['db-1', 93],
        ['db-2', 41],
        ['web-1', 66],
        ['web-2', 84],
        ['web-3', 12],
        ['cache-1', 58],
        ['cache-2', 77],
        ['queue-1', 88],
        ['queue-2', 35],
      ];
      const p = gaugePlan(answer('disk_used_percent', 'host', hosts), {
        title,
        unit: PCT,
        options: { layout: 'grid', sort: 'label' },
        thresholds: DISK,
        legendFormat: '{{host}}',
        base: null,
      });
      return [{ id: 'gauge-grid', title, spec: p.spec, data: p.data, size: 'tiles' }];
    }
    case 'bullet': {
      const title = t('gaugeTiles.throughput');
      const p = bulletPlan(answer('http_requests_per_s', 'service', [['api', 540]]), {
        title,
        unit: { kind: 'suffix', suffix: '/s' },
        options: { target: 800 },
        thresholds: FLOOR,
        legendFormat: '{{service}}',
        base: null,
      });
      return [{ id: 'bullet', title, spec: p.spec, data: p.data, size: 'wide' }];
    }
    case 'bullet-grid': {
      const title = t('gaugeTiles.latency');
      const services: [string, number][] = [
        ['checkout', 440],
        ['cart', 290],
        ['search', 180],
        ['catalogue', 120],
        ['auth', 90],
        ['payments', 210],
      ];
      const p = bulletPlan(answer('http_request_duration_p99_ms', 'service', services), {
        title,
        unit: { kind: 'time', base: 'ms' },
        options: { target: 250, layout: 'grid', sort: 'valueDesc' },
        thresholds: LATENCY,
        legendFormat: '{{service}}',
        base: null,
      });
      return [{ id: 'bullet-grid', title, spec: p.spec, data: p.data, size: 'tiles' }];
    }
    case 'gauge-64': {
      const title = t('gaugeTiles.disks64');
      const hosts = Array.from(
        { length: 64 },
        (_, i) => [`host-${String(i + 1).padStart(2, '0')}`, (i * 37) % 100] as const,
      );
      const p = gaugePlan(answer('disk_used_percent', 'host', hosts), {
        title,
        unit: PCT,
        options: { layout: 'grid', sort: 'label' },
        thresholds: DISK,
        legendFormat: '{{host}}',
        base: null,
      });
      return [{ id: 'gauge-64', title, spec: p.spec, data: p.data, size: 'wide' }];
    }
  }
}
