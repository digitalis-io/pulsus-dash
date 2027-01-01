/** The backtest's figures (ALR-011; #578 §4.4): firings, incidents, lead time and pages. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreRule, T0 } from '../../test/backtestSynth';
import { contextSeries } from '../backtest';
import { figures, type FiguresContext, type Group, type IncidentHistory } from './figures';
import { prepare, simulate, type BacktestData, type Simulation } from './simulate';
import type { State, Transition } from './types';

const MIN = 60_000;
const at = (h: number, m: number): number => T0 + (h * 60 + m) * MIN;

/** A history and outbox record. */
function rec(t: number, from: State, to: State): Transition {
  return { t, from, to, flags: 0, data: 'ok', history: true, outbox: true };
}

/** A firing from `a` to `b` and Normal 15 min later. */
function firing(a: number, b: number): Transition[] {
  return [
    rec(a, 'normal', 'firing'),
    rec(b, 'firing', 'resolved'),
    rec(b + 15 * MIN, 'resolved', 'normal'),
  ];
}

/** A day at 1 m with series of the given labels and no values (figures read only labels). */
function day(labels: readonly Record<string, string>[]): BacktestData {
  return {
    startMs: T0,
    stepMs: MIN,
    n: 1_440,
    series: labels.map((l, i) => ({
      key: `k${String(i)}`,
      labels: l,
      values: new Float64Array(1_440).fill(NaN),
      past: null,
    })),
    truncated: false,
  };
}

const G: Group = { key: 'g', waitMs: 30_000, intervalMs: 5 * MIN, repeatMs: 4 * 60 * MIN };

function ctx(over: Partial<FiguresContext>): FiguresContext {
  return {
    history: { available: false },
    routing: { groups: [], seriesGroups: [] },
    ruleLabels: {},
    notify: true,
    ...over,
  };
}

describe('backtest figures (ALR-011)', () => {
  it('figures: history states', () => {
    const d = day([{ entity_id: 'a' }, { entity_id: 'b' }]);
    const sim: Simulation = {
      runs: [
        { series: 0, records: firing(at(10, 0), at(10, 20)) },
        { series: 1, records: firing(at(14, 0), at(14, 5)) },
      ],
    };
    const available = figures(
      sim,
      d,
      ctx({
        history: {
          available: true,
          truncated: false,
          incidents: [
            { id: 'i1', startMs: at(10, 25), endMs: at(11, 0), entities: ['a'] },
            { id: 'i2', startMs: at(13, 0), endMs: at(13, 30), entities: ['a'] },
          ],
        },
      }),
    );
    expect(available.fired).toBe(2);
    expect(available.markers).toEqual([
      { series: 0, t: at(10, 0) },
      { series: 1, t: at(14, 0) },
    ]);
    expect(available.spans).toEqual([
      { series: 0, from: at(10, 0), to: at(10, 20) },
      { series: 1, from: at(14, 0), to: at(14, 5) },
    ]);
    expect([available.matched, available.incidents]).toEqual([1, 2]);
    expect(available.unmatchedFirings).toBe(1);
    expect(available.medianLeadMs).toBe(1_500_000);

    const empty = figures(
      sim,
      d,
      ctx({ history: { available: true, truncated: false, incidents: [] } }),
    );
    expect([empty.matched, empty.incidents, empty.unmatchedFirings, empty.medianLeadMs]).toEqual([
      0,
      0,
      2,
      null,
    ]);

    const none = figures(sim, d, ctx({ history: { available: false } }));
    expect([none.matched, none.incidents, none.unmatchedFirings, none.medianLeadMs]).toEqual([
      null,
      null,
      2,
      null,
    ]);
  });

  it('pages', () => {
    const d = day([{ s: 'A' }, { s: 'B' }]);
    const sim: Simulation = {
      runs: [
        { series: 0, records: firing(at(10, 0), at(10, 40)) },
        { series: 1, records: firing(at(10, 2), at(10, 10)) },
      ],
    };
    const c = ctx({ routing: { groups: [G], seriesGroups: [[0], [0], [0]] } });
    // Pages at 10:00:30, 10:05:30 (B joined) and 10:10:30 (B left): 3 a day.
    expect(figures(sim, d, c).pagesPerMonth).toBe(90);
    expect(figures(sim, d, { ...c, notify: false }).pagesPerMonth).toBe(0);
  });

  it('pages: an alert that is gone ends without one', () => {
    const values = new Float64Array(1_440).fill(10);
    values.fill(NaN, 60);
    const other = new Float64Array(1_440).fill(10);
    const d: BacktestData = {
      startMs: T0,
      stepMs: MIN,
      n: 1_440,
      series: [
        { key: 'a', labels: { s: 'a' }, values, past: null },
        { key: 'b', labels: { s: 'b' }, values: other, past: null },
      ],
      truncated: false,
    };
    const sim = simulate(prepare(d), coreRule({}));
    expect(sim.runs[0]?.records.at(-1)).toMatchObject({
      t: at(2, 0),
      to: 'normal',
      unseen: 'firing',
    });
    const c = ctx({ routing: { groups: [G], seriesGroups: [[0], [0], [0]] } });
    // Both from 00:00:30, and the repeats every 4 h: no page when a goes at 02:00.
    expect(figures(sim, d, c).pagesPerMonth).toBe(180);
  });

  it('pages: placeholder only', () => {
    const d = day([]);
    expect(contextSeries(d)).toEqual([{}]);
    const sim = simulate(prepare(d), coreRule({ noDataAlert: true }));
    // NoData from 00:02: a page at 00:02:30, then every 4 h to 20:02:30: 6 a day.
    expect(
      figures(sim, d, ctx({ routing: { groups: [G], seriesGroups: [[0]] } })).pagesPerMonth,
    ).toBe(180);
  });

  it('pages: placeholder then series', () => {
    const values = new Float64Array(1_440).fill(0);
    values.fill(NaN, 0, 10);
    values.fill(10, 30, 40);
    const d: BacktestData = {
      startMs: T0,
      stepMs: MIN,
      n: 1_440,
      series: [{ key: 'a', labels: { team: 'a' }, values, past: null }],
      truncated: false,
    };
    expect(contextSeries(d)).toEqual([{ team: 'a' }, {}]);
    const sim = simulate(prepare(d), coreRule({ noDataAlert: true }));
    // Group 1 (the placeholder): NoData 00:02 to 00:10, one page; group 0: A 00:30 to 00:40, one.
    const f = figures(
      sim,
      d,
      ctx({ routing: { groups: [G, { ...G, key: 'h' }], seriesGroups: [[0], [1]] } }),
    );
    expect(f.pagesPerMonth).toBe(60);
  });

  it('figures: rule entity_id adds and overrides (review r1 #2)', () => {
    // The instances' entities are the context route's: the rule's labels over the series'.
    const d = day([{ entity_id: 'a' }, {}]);
    const sim: Simulation = {
      runs: [
        { series: -1, records: firing(at(2, 0), at(2, 10)) },
        { series: 0, records: firing(at(10, 0), at(10, 20)) },
        { series: 1, records: firing(at(14, 0), at(14, 5)) },
      ],
    };
    const inc = (id: string, h: number, entities: string[]) => ({
      id,
      startMs: at(h, 25),
      endMs: at(h, 50),
      entities,
    });
    const history = (incidents: ReturnType<typeof inc>[]) =>
      ({ available: true, truncated: false, incidents }) as const;
    // No rule entity: series 1 and the placeholder have none, so they match any incident.
    const plain = figures(sim, d, ctx({ history: history([inc('i', 14, ['y'])]) }));
    expect([plain.matched, plain.unmatchedFirings]).toEqual([1, 2]);
    // Added: the rule's entity_id x is series 1's and the placeholder's; y no longer matches.
    const added = figures(
      sim,
      d,
      ctx({
        ruleLabels: { entity_id: 'x' },
        history: history([inc('i', 14, ['y']), inc('j', 2, ['x'])]),
      }),
    );
    expect([added.matched, added.incidents, added.unmatchedFirings]).toEqual([1, 2, 2]);
    // Overridden: series 0's entity a becomes x.
    const over = figures(
      sim,
      d,
      ctx({ ruleLabels: { entity_id: 'x' }, history: history([inc('i', 10, ['a'])]) }),
    );
    expect([over.matched, over.unmatchedFirings]).toEqual([0, 3]);
    const overX = figures(
      sim,
      d,
      ctx({ ruleLabels: { entity_id: 'x' }, history: history([inc('i', 10, ['x'])]) }),
    );
    expect([overX.matched, overX.medianLeadMs]).toEqual([1, 25 * MIN]);
  });

  it('figures: no routing (review r1 #1)', () => {
    const d = day([{ s: 'A' }]);
    const sim: Simulation = { runs: [{ series: 0, records: firing(at(10, 0), at(10, 40)) }] };
    const f = figures(sim, d, ctx({ routing: null }));
    expect(f.fired).toBe(1);
    expect(f.pagesPerMonth).toBeNull();
    expect(figures(sim, d, ctx({ routing: null, notify: false })).pagesPerMonth).toBe(0);
  });
  // ALR-011, #678: the history the context route answers over incidents grouped in Postgres
  // (`wire/fixtures/backtest-context/history.json`, written by the server's itest).
  it('figures: real incident history', () => {
    const fx = JSON.parse(
      readFileSync(
        join(process.cwd(), '..', 'wire', 'fixtures', 'backtest-context', 'history.json'),
        'utf8',
      ),
    ) as { t0Ms: number; history: IncidentHistory };
    const t0 = fx.t0Ms;
    const d: BacktestData = {
      startMs: t0 - 30 * MIN,
      stepMs: MIN,
      n: 90,
      series: [{ entity_id: 'e1' }, { entity_id: 'e3' }].map((l, i) => ({
        key: `k${String(i)}`,
        labels: l,
        values: new Float64Array(90).fill(NaN),
        past: null,
      })),
      truncated: false,
    };
    const sim: Simulation = {
      runs: [
        { series: 0, records: firing(t0 + 2 * MIN, t0 + 20 * MIN) },
        { series: 1, records: firing(t0 + 50 * MIN, t0 + 55 * MIN) },
      ],
    };
    const f = figures(sim, d, ctx({ history: fx.history }));
    expect([f.matched, f.incidents, f.unmatchedFirings, f.medianLeadMs]).toEqual([
      1, 2, 1, 480_000,
    ]);
  });
});
