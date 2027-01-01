/**
 * The event-driven simulation against stepping every tick (`prop:backtest-sim-equivalence`,
 * ALR-011; #578 §4.3), and its edge cases.
 */
import { describe, expect, it } from 'vitest';
import {
  coreRule as rule,
  mulberry32,
  oneSeries as data,
  randomData,
  randomRule,
  statesOf,
  T0,
  burnCase,
  burnRule,
} from '../../test/backtestSynth';
import { burnData } from './burn';
import { prepare, simulate, simulateNaive } from './simulate';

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

  it('prop:backtest-sim-equivalence of counts of log lines', () => {
    const rng = mulberry32(997);
    let differ = 0;
    for (let c = 0; c < 400; c++) {
      const d = { ...randomData(rng), counts: true as const };
      const r = randomRule(rng, d.stepMs);
      const naive = simulateNaive(d, r);
      expect(simulate(prepare(d), r), `case ${String(c)}`).toEqual(naive);
      if (JSON.stringify(simulateNaive({ ...d, counts: undefined }, r)) !== JSON.stringify(naive))
        differ++;
    }
    expect(differ).toBeGreaterThan(20);
  });

  it('a count of log lines: without lines the alert is over', () => {
    const d = data([NaN, 9, 9, NaN, NaN, 9]);
    const r = rule({});
    const states = (x: typeof d): (string | undefined)[] => statesOf(simulate(prepare(x), r), 0, x);
    expect(states(d)).toEqual(['normal', 'firing', 'firing', 'firing', 'firing', 'firing']);
    const counted = ['normal', 'firing', 'firing', 'resolved', 'resolved', 'firing'];
    expect(states({ ...d, counts: true })).toEqual(counted);
  });

  it('a missed tick holds nothing up', () => {
    const r = rule({ forMs: 10 * MIN });
    const values = [9, 9, 9, 9, 9, 9, NaN, 9, 9, 9, 9, 9, 9];
    const d = data(values);
    const sim = simulate(prepare(d), r);
    expect(sim).toEqual(simulateNaive(d, r));
    const firing = sim.runs[0]?.records.find((x) => x.history && x.to === 'firing');
    expect(firing?.t).toBe(T0 + 10 * MIN);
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
      // An alert that fired is held while nobody knows: no older value, or up from nothing. Up from
      // nothing is no decrease.
      const fine = op === 'decrease' ? [2, 3] : [];
      states.forEach((s, i) => {
        const at = `${op} ${String(by)} tick ${String(i)}`;
        if (fine.includes(i)) expect(s, at).not.toBe('firing');
        else expect(s, at).toBe('firing');
      });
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
