/**
 * The sharded simulation (#673 §3.1; ALR-011): the parts of 1–4 shards merge to the figures of
 * one whole simulation, and a cached shard after a threshold drag equals an uncached one.
 */
import { describe, expect, it } from 'vitest';
import {
  burnCase,
  burnRule,
  coreRule,
  int,
  mulberry32,
  oneSeries,
  pick,
  randomData,
  randomRule,
  synthBacktest,
  type Rng,
} from '../../test/backtestSynth';
import { burnData, windowOf } from '../core/burn';
import { figures, type FiguresContext } from '../core/figures';
import { prepare, simulate, withPresence, type BacktestData } from '../core/simulate';
import type { CoreRule } from '../core/types';
import { handleMessage, newWorkerState } from './backtest.worker';
import { mergeFigures, ShardCache, simulateShard } from './shard';
import { ShardSource } from './source';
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
      const some = randomData(rng);
      const d = c % 3 === 0 ? { ...some, counts: true as const } : some;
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

  it('a count of log lines: a threshold moved past 0 steps the series with gaps again', () => {
    const d: BacktestData = {
      ...oneSeries([9, 9, NaN, NaN, 9]),
      counts: true,
    };
    const range = { from: 0, to: 1, placeholder: true };
    const p = prepare(d, range);
    const cache = new ShardCache();
    for (const value of [-1, 1, 2]) {
      const rule = coreRule({ cond: { ...coreRule({}).cond, value } });
      const part = simulateShard(p, { id: 'draft', rule }, range, cache);
      sameParts(part, simulateShard(p, { id: 'draft', rule }, range, new ShardCache()));
      expect(part.markers.length / 2, `above ${String(value)}`).toBe(value < 0 ? 1 : 2);
    }
  });

  it('the worker knows a count of log lines', () => {
    const d = oneSeries([9, NaN, 9]);
    const range = { from: 0, to: 1, placeholder: true };
    const firings = (counts: boolean): number => {
      const s = newWorkerState();
      const { startMs, stepMs, n } = d;
      const values = d.series.map((x) => x.values);
      handleMessage(s, {
        t: 'load',
        gen: 1,
        range,
        startMs,
        stepMs,
        n,
        lead: 0,
        counts,
        values,
        past: [null],
      });
      const r = handleMessage(s, {
        t: 'run',
        gen: 1,
        seq: 1,
        rules: [{ id: 'a', rule: coreRule({}) }],
      });
      if (r?.reply.t !== 'part') throw new Error('no part');
      return (r.reply.parts[0]?.[1].markers.length ?? 0) / 2;
    };
    expect([firings(false), firings(true)]).toEqual([1, 2]);
  });

  it('shard burn parity (#684 §4.4)', () => {
    const rng = mulberry32(684);
    let compared = 0;
    let fired = 0;
    for (let c = 0; c < 100; c++) {
      const r = burnRule(rng);
      const d = burnCase(rng, r, { maxLead: 500, maxSeries: 6, infinite: true });
      const w = windowOf(d);
      const ctx = randomCtx(rng, w);
      // A second policy: every factor halved (more firing), the same windows.
      const r2: CoreRule = {
        ...r,
        cond: {
          ...r.cond,
          windows: (r.cond.windows ?? []).map((x) => ({
            ...x,
            factorQ: Math.max(1, Math.round(x.factorQ / 2)),
          })),
        },
      };
      const want = figures(simulate(prepare(burnData(d, r.cond)), r), w, ctx);
      const want2 = figures(simulate(prepare(burnData(d, r2.cond)), r2), w, ctx);
      if (want.fired > 0) fired++;
      for (let k = 1; k <= Math.min(4, d.series.length); k++) {
        const rs = ranges(d, k);
        const srcs = rs.map((range) => new ShardSource(d, range));
        const any = new Uint8Array(w.n);
        const finite = new Uint8Array(w.n);
        for (const s of srcs) {
          for (let i = 0; i < w.n; i++) {
            any[i] = (any[i] ?? 0) | (s.present[i] ?? 0);
            finite[i] = (finite[i] ?? 0) | (s.finite[i] ?? 0);
          }
        }
        srcs[0]?.setPresence(any, finite);
        const caches = rs.map(() => new ShardCache());
        const partsOf = (rule: CoreRule) =>
          rs.map((range, i) => {
            const src = srcs[i];
            const cache = caches[i];
            if (src === undefined || cache === undefined) throw new Error('no shard');
            return simulateShard(src.preparedFor(rule), { id: 'draft', rule }, range, cache);
          });
        const label = `case ${String(c)} shards ${String(k)}`;
        expect(mergeFigures(partsOf(r), w, ctx), label).toEqual(want);
        const buffers = srcs.map((s) => [...s.scoreBuffers]);
        expect(
          buffers.reduce((n, b) => n + b.length, 0),
          `${label}: a score buffer per series`,
        ).toBe(d.series.length);
        expect(mergeFigures(partsOf(r2), w, ctx), `${label} second policy`).toEqual(want2);
        // The second policy wrote into the first's score buffers: none allocated.
        srcs.forEach((s, i) => {
          s.scoreBuffers.forEach((b, j) => {
            expect(b, `${label} buffer ${String(i)}/${String(j)}`).toBe(buffers[i]?.[j]);
          });
        });
        // Back to the first policy, and a threshold rule over the window, from the same sources.
        expect(mergeFigures(partsOf(r), w, ctx), `${label} first again`).toEqual(want);
        const th = coreRule({});
        expect(mergeFigures(partsOf(th), w, ctx), `${label} threshold`).toEqual(
          figures(simulate(prepare(w), th), w, ctx),
        );
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(100);
    expect(fired).toBeGreaterThan(20);
  });
});
