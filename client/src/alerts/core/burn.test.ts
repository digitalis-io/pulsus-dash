/**
 * The TS burn core against the shared corpora (T16-041; #684 §5): `wire/fixtures/alert-burn/`
 * cases.json (exact scores), random.json (written by the Go core, `prop:alert-burn-twin`) and
 * live.json (the backtest of the itest's data gives the evaluator's transitions).
 */
import { describe, expect, it } from 'vitest';
import type { AlertRuleSpec } from '../spec';
import { burnData, burnScores, windowOf } from './burn';
import { fromSpec } from './rule';
import { prepare, simulate, type BacktestData } from './simulate';
import { holds } from './step';
import type { Condition } from './types';

const FILES = import.meta.glob<string>('../../../../wire/fixtures/alert-burn/*.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

function file(name: string): string | undefined {
  return Object.entries(FILES).find(([p]) => p.endsWith(`/${name}`))?.[1];
}

type Num = number | 'NaN' | '+Inf' | '-Inf';

interface BurnCase {
  readonly name: string;
  readonly budgetQ: number;
  readonly windows: readonly { longTicks: number; shortTicks: number; factorQ: number }[];
  readonly values: readonly Num[];
  readonly scores: readonly Num[];
}

const num = (v: Num): number =>
  v === 'NaN' ? NaN : v === '+Inf' ? Infinity : v === '-Inf' ? -Infinity : v;

const condOf = (c: BurnCase): Condition => ({
  type: 'sloBurn',
  op: '',
  value: 0,
  low: 0,
  high: 0,
  by: 0,
  percent: false,
  overMs: 0,
  budgetQ: c.budgetQ,
  windows: c.windows,
});

/** The case's scores, compared as doubles (NaN equal to NaN). */
function checkCase(c: BurnCase): void {
  const values = Float64Array.from(c.values.map(num));
  const out = new Float64Array(values.length);
  burnScores(values, condOf(c), out);
  expect(Array.from(out), c.name).toEqual(c.scores.map(num));
}

function cases(name: string): BurnCase[] {
  const raw = file(name);
  expect(raw, `wire/fixtures/alert-burn/${name}`).toBeDefined();
  return (JSON.parse(raw ?? '{"cases":[]}') as { cases: BurnCase[] }).cases;
}

describe('burn windows (T16-041, #684)', () => {
  it('burn corpus', () => {
    const cs = cases('cases.json');
    expect(cs.length).toBeGreaterThanOrEqual(8);
    for (const c of cs) checkCase(c);
    const ep = cs[0];
    if (ep === undefined) throw new Error('no episode case');
    const out = new Float64Array(ep.values.length);
    burnScores(Float64Array.from(ep.values.map(num)), condOf(ep), out);
    expect(Array.from(out, (s) => s > 1)).toEqual(
      [0, 1, 2, 3, 4, 5, 6, 7].map((i) => i >= 4 && i <= 6),
    );
  });

  it('burn boundary', () => {
    const c = condOf({
      name: 'b',
      budgetQ: 100_000,
      windows: [{ longTicks: 5, shortTicks: 2, factorQ: 6000 }],
      values: [],
      scores: [],
    });
    let seed = 684;
    const rnd = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (const prefix of [0, 997, 9_999]) {
      for (const bump of [false, true]) {
        const v = new Float64Array(prefix + 5);
        for (let i = 0; i < prefix; i++) v[i] = rnd();
        for (let i = 0; i < 5; i++) v[prefix + i] = bump && i === 4 ? 0.006000001 : 0.006;
        const out = new Float64Array(v.length);
        burnScores(v, c, out);
        const s = out[v.length - 1] ?? NaN;
        if (bump) expect(s, `prefix ${String(prefix)} +1`).toBeGreaterThan(1);
        else expect(s, `prefix ${String(prefix)} tie`).toBeLessThanOrEqual(1);
        expect(holds(c, { kind: 'value', value: s })).toBe(bump);
      }
    }
  });

  it('burn random corpus', () => {
    const cs = cases('random.json');
    expect(cs).toHaveLength(200);
    for (const c of cs) checkCase(c);
  });

  it('live fixture backtest', () => {
    interface Live {
      interval: string;
      for: string;
      objective: number;
      windows: { long: string; short: string; factor: number }[];
      lead: number;
      ticks: number;
      series: { labels: Record<string, string>; values: Num[] }[];
      expect: [number, Record<string, string>, string, string][];
    }
    const fx = JSON.parse(file('live.json') ?? '{}') as Live;
    const spec: AlertRuleSpec = {
      title: 'checkout burn',
      ownerTeam: 'team',
      kind: 'sloBurn',
      queries: [{ ref: 'A', lang: 'promql', text: 'ratio' }],
      condition: { type: 'sloBurn', ref: 'A', objective: fx.objective, windows: fx.windows },
      interval: fx.interval,
      for: fx.for,
      severity: 'SEV1',
    };
    const rule = fromSpec(spec);
    const start = Date.UTC(2026, 0, 1);
    const d: BacktestData = {
      startMs: start,
      stepMs: 60_000,
      n: fx.ticks,
      lead: fx.lead,
      series: fx.series.map((s, k) => ({
        key: String(k),
        labels: s.labels,
        values: Float64Array.from(s.values.map(num)),
        past: null,
      })),
      truncated: false,
    };
    const scored = burnData(d, rule.cond);
    expect(scored.n).toBe(fx.ticks - fx.lead);
    expect(scored.startMs).toBe(start + fx.lead * 60_000);
    expect(windowOf(d).series[0]?.values.length).toBe(fx.ticks - fx.lead);
    const sim = simulate(prepare(scored), rule);
    const got: [number, Record<string, string>, string, string][] = [];
    for (const run of sim.runs) {
      const labels = scored.series[run.series]?.labels ?? {};
      for (const r of run.records) {
        if (r.history && r.from !== r.to) {
          got.push([(r.t - scored.startMs) / 60_000, { ...labels }, r.from, r.to]);
        }
      }
    }
    got.sort((a, b) => a[0] - b[0] || (a[1]['service'] ?? '').localeCompare(b[1]['service'] ?? ''));
    expect(got).toEqual(fx.expect);
  });
});
