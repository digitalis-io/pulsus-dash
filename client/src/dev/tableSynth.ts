/**
 * Table fixtures (T22 §4.7.11; #413): the instant `{instance, job}` set, the range pair, the join
 * refs A (3 instances) and B (2 of them), and a synthetic table of n rows for the view and its
 * budgets. Shared by the unit tests and the gallery (#414).
 */
import type { RefResult } from '../vis/table/model';
import { instant, range } from './categorySynth';

/** Three instances of two jobs: `api` 4, 9, and `web` 2. */
export const instances = () =>
  instant([
    { labels: { instance: 'i-1', job: 'api' }, value: 4 },
    { labels: { instance: 'i-2', job: 'api' }, value: 9 },
    { labels: { instance: 'i-3', job: 'web' }, value: 2 },
  ]);

/** Two series over four steps of `T`. */
export const pair = () =>
  range([
    { labels: { __name__: 'up', instance: 'i-1' }, values: [1, 3, 2, 5] },
    { labels: { __name__: 'up', instance: 'i-2' }, values: [7, Number.NaN, 4, 6] },
  ]);

/** Ref A: three instances; ref B: two of them (no `i-3`). */
export function joinRefs(): RefResult[] {
  return [
    {
      ref: 'A',
      legendFormat: null,
      result: instant([
        { labels: { instance: 'i-1', job: 'api' }, value: 10 },
        { labels: { instance: 'i-2', job: 'api' }, value: 20 },
        { labels: { instance: 'i-3', job: 'web' }, value: 30 },
      ]),
    },
    {
      ref: 'B',
      legendFormat: null,
      result: instant([
        { labels: { instance: 'i-1', mode: 'user' }, value: 0.5 },
        { labels: { instance: 'i-2', mode: 'user' }, value: 0.25 },
      ]),
    },
  ];
}

/**
 * The `table-cells` page (T22-025 `colorBackground`): refs A and B on four instances whose values
 * reach every step of watch 15 and failing 25, A rising and B falling.
 */
export function stateRefs(): RefResult[] {
  const at = (values: readonly number[]) =>
    instant(values.map((value, i) => ({ labels: { instance: `i-${String(i + 1)}` }, value })));
  return [
    { ref: 'A', legendFormat: null, result: at([5, 18, 22, 30]) },
    { ref: 'B', legendFormat: null, result: at([30, 22, 18, 5]) },
  ];
}

/** A seeded random in [0, 1) (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** `n` instant series `{host, job, zone}` with seeded values in [0, 100) and every 50th NaN. */
export function manyHosts(n: number, seed = 1): RefResult[] {
  const rnd = seeded(seed);
  const specs = Array.from({ length: n }, (_, i) => ({
    labels: {
      host: `host-${String(i).padStart(5, '0')}`,
      job: `job-${String(i % 7)}`,
      zone: `z${String(i % 3)}`,
    },
    value: i % 50 === 49 ? Number.NaN : Math.round(rnd() * 10_000) / 100,
  }));
  return [{ ref: 'A', legendFormat: null, result: instant(specs) }];
}

/**
 * `n` instant series of `labels` label keys (`l01`…), so the table has `labels + 1` columns: the
 * 10 000 × 20 table of `bench:table-dom` with `wide(10_000, 19)`.
 */
export function wide(n: number, labels: number, seed = 7): RefResult[] {
  const rnd = seeded(seed);
  const specs = Array.from({ length: n }, (_, i) => {
    const l: Record<string, string> = { host: `host-${String(i).padStart(5, '0')}` };
    for (let k = 1; k < labels; k++)
      l[`l${String(k).padStart(2, '0')}`] = `v${String((i * 7 + k) % 97)}`;
    return { labels: l, value: Math.round(rnd() * 10_000) / 100 };
  });
  return [{ ref: 'A', legendFormat: null, result: instant(specs) }];
}
