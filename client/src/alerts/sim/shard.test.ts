/**
 * The sharded simulation (#673 §3.1; ALR-011): the parts of 1–4 shards merge to the figures of
 * one whole simulation, and a cached shard after a threshold drag equals an uncached one.
 */
import { describe, expect, it } from 'vitest';
import {
  coreRule,
  int,
  mulberry32,
  pick,
  randomData,
  randomRule,
  synthBacktest,
  type Rng,
} from '../../test/backtestSynth';
import { figures, type FiguresContext } from '../core/figures';
import { prepare, simulate, withPresence, type BacktestData } from '../core/simulate';
import type { CoreRule } from '../core/types';
import { mergeFigures, ShardCache, simulateShard } from './shard';
import type { ShardPart, ShardRange } from './types';

/** The pool's shards of d's series: k contiguous ranges, the placeholder in the first. */
function ranges(d: BacktestData, k: number): ShardRange[] {
  const s = d.series.length;
  return Array.from({ length: k }, (_, i) => ({
    from: Math.floor((i * s) / k),
    to: Math.floor(((i + 1) * s) / k),
    placeholder: i === 0,
  }));
}

/** Each shard prepared on its own; the first given the OR of every shard's presence. */
function prepared(d: BacktestData, rs: readonly ShardRange[]) {
  const ps = rs.map((r) => prepare(d, r));
  const any = new Uint8Array(d.n);
  for (const p of ps) for (let i = 0; i < d.n; i++) any[i] = (any[i] ?? 0) | (p.anyPresent[i] ?? 0);
  return ps.map((p, i) => (i === 0 ? withPresence(p, any) : p));
}

function randomCtx(rng: Rng, d: BacktestData): FiguresContext {
  const end = d.startMs + d.n * d.stepMs;
  const groups = [
    { key: 'a', waitMs: 30_000, intervalMs: 300_000, repeatMs: 3_600_000 },
    { key: 'b', waitMs: 0, intervalMs: 60_000, repeatMs: 600_000 },
  ];
  const seriesGroups = [...d.series, null].map(() => pick(rng, [[0], [1], [0, 1], []]));
  const incidents = Array.from({ length: int(rng, 0, 4) }, (_, i) => {
    const startMs = d.startMs + int(rng, 0, d.n - 1) * d.stepMs;
    return {
      id: `i${String(i)}`,
      startMs,
      endMs: rng() < 0.3 ? null : Math.min(end, startMs + int(rng, 1, 60) * d.stepMs),
      entities: [],
    };
  });
  return {
    history: rng() < 0.3 ? { available: false } : { available: true, truncated: false, incidents },
    routing: rng() < 0.2 ? null : { groups, seriesGroups },
    ruleLabels: {},
    notify: rng() < 0.8,
  };
}

const sameParts = (a: ShardPart, b: ShardPart) => {
  expect(Array.from(a.spans)).toEqual(Array.from(b.spans));
  expect(Array.from(a.markers)).toEqual(Array.from(b.markers));
  expect(Array.from(a.outbox)).toEqual(Array.from(b.outbox));
};

describe('sharded backtest (#673 §3.1)', () => {
  it('shard parity', () => {
    const rng = mulberry32(673);
    let compared = 0;
    for (let c = 0; c < 400; c++) {
      const d = randomData(rng);
      const r = randomRule(rng, d.stepMs);
      const ctx = randomCtx(rng, d);
      const want = figures(simulate(prepare(d), r), d, ctx);
      for (let k = 1; k <= Math.min(4, d.series.length); k++) {
        const rs = ranges(d, k);
        const ps = prepared(d, rs);
        const parts = rs.map((range, i) => {
          const p = ps[i];
          if (p === undefined) throw new Error('no shard');
          return simulateShard(p, { id: 'draft', rule: r }, range, new ShardCache());
        });
        expect(mergeFigures(parts, d, ctx), `case ${String(c)} shards ${String(k)}`).toEqual(want);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(400);
  });

  it('reuse parity', () => {
    // Series around different levels, so a threshold outside a series' band leaves it alone.
    const d = synthBacktest(673, 6, 600);
    const rs = ranges(d, Math.min(3, d.series.length));
    const ps = prepared(d, rs);
    const none = { value: 0, low: 0, high: 0, by: 0, percent: false, overMs: 0 };
    const rules: ((x: number) => CoreRule)[] = [
      (x) =>
        coreRule({ forMs: 120_000, cond: { ...none, type: 'threshold', op: 'above', value: x } }),
      (x) => coreRule({ cond: { ...none, type: 'threshold', op: 'below', value: x } }),
      (x) => coreRule({ cond: { ...none, type: 'range', op: 'outside', low: x / 2, high: x + 1 } }),
    ];
    let reused = 0;
    for (const make of rules) {
      const caches = rs.map(() => new ShardCache());
      for (let k = 0; k < 30; k++) {
        const rule = make(10 + k * 2.5);
        rs.forEach((range, i) => {
          const p = ps[i];
          const cache = caches[i];
          if (p === undefined || cache === undefined) throw new Error('no shard');
          const part = simulateShard(p, { id: 'draft', rule }, range, cache);
          const fresh = simulateShard(p, { id: 'draft', rule }, range, new ShardCache());
          sameParts(part, fresh);
          if (part.simulated < range.to - range.from) reused++;
        });
      }
    }
    expect(reused).toBeGreaterThan(0);

    // Series in [0, 1]: a threshold moved from 5 to 6 passes no value, so nothing is stepped.
    const flat: BacktestData = {
      ...d,
      series: d.series.map((s, i) => ({
        ...s,
        values: s.values.map((v) => (Number.isNaN(v) ? v : (v + i) % 2 === 0 ? 0 : 1)),
      })),
    };
    const range = { from: 0, to: flat.series.length, placeholder: true };
    const p = prepare(flat, range);
    const cache = new ShardCache();
    const at = (value: number, forMs = 0) =>
      coreRule({ forMs, cond: { ...none, type: 'threshold', op: 'above', value } });
    expect(simulateShard(p, { id: 'draft', rule: at(5) }, range, cache).simulated).toBe(
      flat.series.length,
    );
    expect(simulateShard(p, { id: 'draft', rule: at(6) }, range, cache).simulated).toBe(0);
    expect(simulateShard(p, { id: 'draft', rule: at(6, 60_000) }, range, cache).simulated).toBe(
      flat.series.length,
    );
  });
});
