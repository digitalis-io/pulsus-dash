import { describe, expect, it } from 'vitest';
import type { InspectRequest } from '../inspector/types';
import { seedFromInspect } from './seed';

const K = '00000000000000b1';
const WINDOW = { fromMs: Date.UTC(2026, 10, 19, 12), toMs: Date.UTC(2026, 10, 19, 13) };
const LABELS = { pod: 'a', entity_id: 'checkout-api' };

function request(target: InspectRequest['target']): InspectRequest {
  return {
    origin: {
      surface: 'board',
      panelId: 'p-1',
      title: 'p99 latency',
      query: { lang: 'promql', text: 'x' },
      window: WINDOW,
      unit: null,
    },
    target,
    selection: { keys: [K], fromMs: null, toMs: null },
    source: 'pointer',
    returnFocus: null,
  };
}

describe('seedFromInspect (ALR-010)', () => {
  it("a point: its series, ref and entity, and the threshold over the series' values", () => {
    const asked: [string, string | undefined][] = [];
    const s = seedFromInspect(
      request({
        type: 'point',
        vis: 'line',
        key: K,
        labels: LABELS,
        name: 'a',
        tMs: WINDOW.fromMs + 60_000,
        value: 0.8,
      }),
      (ref, key) => {
        asked.push([ref, key]);
        return ref === 'B' && key === K ? [0.8, 1.2] : [];
      },
      () => 'B',
    );
    expect(s).toEqual({
      series: { key: K, labels: LABELS, ref: 'B' },
      entityId: 'checkout-api',
      window: WINDOW,
      threshold: 1.2,
    });
    expect(asked).toEqual([['B', K]]);
  });

  it('a target without a series: the window only', () => {
    const s = seedFromInspect(
      request({
        type: 'bucket',
        index: 0,
        tMs: 0,
        toMs: 1,
        lower: null,
        upper: 1,
        count: 3,
        countUnit: { kind: 'none' },
      }),
      () => [],
      () => 'A',
    );
    expect(s).toEqual({ window: WINDOW, threshold: null });
  });
});
