/**
 * The event-driven simulation against stepping every tick (`prop:backtest-sim-equivalence`,
 * ALR-011; #578 §4.3), and its edge cases.
 */
import { describe, expect, it } from 'vitest';
import {
  coreRule as rule,
  int,
  mulberry32,
  pick,
  oneSeries as data,
  randomData,
  randomRule,
  statesOf,
  T0,
} from '../../test/backtestSynth';
import { burnData } from './burn';
import { prepare, simulate, simulateNaive, type BacktestData } from './simulate';
import type { CoreRule } from './types';

const MIN = 60_000;
const NONE = { value: 0, low: 0, high: 0, by: 0, percent: false, overMs: 0 };

describe('backtest simulation (ALR-011, #578 §4.3)', () => {
  it('prop:backtest-sim-equivalence', () => {
    const rng = mulberry32(578);
    for (let c = 0; c < 400; c++) {
      const d = randomData(rng);
      const r = randomRule(rng, d.stepMs);
      const p = prepare(d);
      const naive = simulateNaive(d, r);
      expect(naive.runs.length, `case ${String(c)} has instances`).toBeGreaterThan(0);
      expect(simulate(p, r), `case ${String(c)}`).toEqual(naive);
    }
  });

  it('skipped ticks keep lastEval', () => {
    const r = rule({ forMs: 10 * MIN, noData: 'ignore' });
    const values = [9, 9, 9, 9, 9, 9, NaN, 9, 9, 9, 9, 9, 9];
    const d = data(values);
    const sim = simulate(prepare(d), r);
    expect(sim).toEqual(simulateNaive(d, r));
    // The absent tick shifts activeAt by 1 m (from the tick before it), so for 10 m fires at 11 m.
    const firing = sim.runs[0]?.records.find((x) => x.history && x.to === 'firing');
    expect(firing?.t).toBe(T0 + 11 * MIN);
  });

  it('percent past 0 / missing', () => {
    const cases: [string, number, number, number][] = [
      ['increase', 50, 20, 10],
      ['increase', -50, 10, 10],
      ['decrease', 50, 5, 20],
      ['decrease', -50, 10, 10],
    ];
    let runs = 0;
    for (const [op, by, v, p] of cases) {
      const r = rule({ cond: { ...NONE, type: 'change', op, by, percent: true, overMs: 5 * MIN } });
      const past = [p, p, 0, 0, p, NaN, NaN, p, p];
      const d = data(
        past.map(() => v),
        past,
      );
      const sim = simulate(prepare(d), r);
      expect(sim, `${op} ${String(by)}`).toEqual(simulateNaive(d, r));
      const states = statesOf(sim, 0, d);
      expect(states[0], `${op} ${String(by)} holds elsewhere`).toBe('firing');
      for (const i of [2, 3, 5, 6])
        expect(states[i], `${op} ${String(by)} tick ${String(i)}`).not.toBe('firing');
      runs++;
    }
    expect(runs).toBe(4);
  });

  it('sim equivalence: burn', () => {
    const rng = mulberry32(684);
    let fired = 0;
    for (let c = 0; c < 400; c++) {
      const r = burnRule(rng);
      const d = burnCase(rng, r);
      const scored = burnData(d, r.cond);
      expect(scored.n, `burn case ${String(c)} window`).toBe(d.n - (d.lead ?? 0));
      const naive = simulateNaive(scored, r);
      expect(simulate(prepare(scored), r), `burn case ${String(c)}`).toEqual(naive);
      if (naive.runs.some((x) => x.records.some((t) => t.to === 'firing'))) fired++;
    }
    // The cases burn: most of them fire somewhere, so the equivalence covers the burn mode.
    expect(fired).toBeGreaterThan(100);
  });
});

/** A random SLO burn rule: 1–4 pairs on a 0.1 % or 1 % budget, every minute. */
function burnRule(rng: () => number): CoreRule {
  const windows = [];
  for (let k = int(rng, 1, 4); k > 0; k--) {
    const longTicks = int(rng, 2, 120);
    windows.push({
      longTicks,
      shortTicks: int(rng, 1, longTicks - 1),
      factorQ: pick(rng, [14_400, 6_000, 3_000, 1_000, 500]),
    });
  }
  return rule({
    kind: 'sloBurn',
    cond: { ...NONE, type: 'sloBurn', op: '', budgetQ: pick(rng, [100_000, 1_000_000]), windows },
    forMs: pick(rng, [0, 0, 2 * MIN, 5 * MIN]),
    keepFiringMs: pick(rng, [0, 0, 3 * MIN]),
    noData: pick(rng, ['alert', 'ignore', 'keepLast', 'ok'] as const),
    damping: rng() < 0.3,
  });
}

/** Random ratios around the rule's first factor, with gaps, a lead of 0–150 ticks and 1–3 series. */
function burnCase(rng: () => number, r: CoreRule): BacktestData {
  const lead = int(rng, 0, 150);
  const n = lead + int(rng, 50, 400);
  const w = r.cond.windows?.[0];
  const scale = ((w?.factorQ ?? 1000) / 1000) * (r.cond.budgetQ ?? 100_000) * 1e-8;
  const series = [];
  for (let k = int(rng, 1, 3); k > 0; k--) {
    const values = new Float64Array(n);
    let v = 0;
    for (let i = 0; i < n; i++) {
      if (rng() < 0.15) v = rng() < 0.08 ? NaN : Math.round(rng() * 2.5 * scale * 1e9) / 1e9;
      values[i] = v;
    }
    series.push({ key: `k${String(k)}`, labels: { s: String(k) }, values, past: null });
  }
  return { startMs: T0, stepMs: MIN, n, lead, series, truncated: false };
}
