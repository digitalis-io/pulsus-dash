/**
 * T03-026 (ADR-0042): the histogram's default environment starts its worker through the
 * application worker policy, by name.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Completeness } from '../../data/decode';
import type { SeriesFrame } from '../../data/frames';
import { keyHash } from '../../dev/keyHash';
import type { HistogramOptions } from './histogram';
import { disposeHistogram, runHistogram, setHistogramEnv } from './histogramClient';

const spawned = vi.hoisted(() => [] as string[]);

vi.mock('../../workers/policy', () => ({
  spawnAppWorker: (name: string) => {
    spawned.push(name);
    return {
      postMessage: () => undefined,
      onmessage: null,
      onerror: null,
      terminate: () => undefined,
    };
  },
}));

const Q: Completeness = {
  truncated: false,
  warnings: [],
  infos: [],
  queryId: null,
  dataAgeMs: null,
  readCache: null,
  readCacheThroughMs: null,
};
const O: HistogramOptions = {
  binMode: 'auto',
  binCount: 20,
  binWidth: null,
  scale: 'linear',
  groupBy: null,
  groupMode: 'stack',
  cumulative: 'none',
  unit: { kind: 'none' },
};
const labels = { s: 'a' };
const SERIES: SeriesFrame[] = [
  {
    key: keyHash(labels),
    labels,
    timestamps: Float64Array.of(1, 2, 3),
    values: Float64Array.of(1, 2, 3),
  },
];

afterEach(() => {
  disposeHistogram('p');
  setHistogramEnv(null);
});

describe('histogram worker (T03-026)', () => {
  it('the default environment spawns the histogram worker by name', async () => {
    setHistogramEnv(null);
    void runHistogram('p', 1, SERIES, 'range', O, Q, new AbortController().signal).catch(
      () => undefined,
    );
    await vi.waitFor(() => {
      expect(spawned).toEqual(['histogram']);
    });
  });
});
