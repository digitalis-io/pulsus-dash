/**
 * Minimum steps of a file on the board (#888 A3e, ADR-0092): a query's own is its data interval, the panel's its
 * minimum step. A panel is exact when its queries have one effective minimum and it is a step of the ladder.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../api/types';
import { checkBoardSpec } from '../boards/spec';
import { convertBoard } from './convert';
import { readSource } from './read';

type Json = Record<string, unknown>;
const RATE = 'rate(x[$__rate_interval])';
const STEP = 'increase(x[$__interval])';
/** A query: its text and its own minimum. */
type Q = readonly [expr: string, interval?: string];

async function convert(
  queries: readonly Q[],
  minimum?: string,
  more: Json = {},
  list: Json[] = [],
) {
  const source = {
    title: 'T',
    schemaVersion: 39,
    templating: { list },
    panels: [
      {
        id: 1,
        title: 'P',
        type: 'timeseries',
        gridPos: { x: 0, y: 0, w: 12, h: 8 },
        datasource: { type: 'prometheus', uid: 'm' },
        targets: queries.map(([expr, interval], i) => ({
          refId: String.fromCharCode(65 + i),
          expr,
          ...(interval === undefined ? {} : { interval }),
          legendFormat: `q${String(i)}`,
        })),
        ...(minimum === undefined ? {} : { interval: minimum }),
        ...more,
      },
    ],
  };
  const r = await readSource(JSON.stringify(source));
  if (!r.ok) throw new Error(r.code);
  const [b] = convertBoard(r.board, new Map());
  if (b === undefined) throw new Error('no board');
  expect(checkBoardSpec(b.spec)).toEqual([]);
  const p = b.spec.panels[0] as DataPanelSpec;
  const report = b.report.panels[0];
  return {
    spec: b.spec,
    minStep: p.minStep,
    intervals: p.queries?.map((q) => q.dataInterval) ?? [p.query?.dataInterval],
    texts: p.queries?.map((q) => q.text) ?? [p.query?.text],
    verdict: report?.verdict,
    notes: (report?.notes ?? [])
      .filter((n) => n.code.startsWith('minStep'))
      .map((n) => [n.code, n.args]),
  };
}
const res = (value: string): Json => ({
  name: 'res',
  type: 'interval',
  query: '30s,1m,5m',
  current: { value },
});

describe('unit:import-min-step', () => {
  it.each<[string, readonly Q[], string | undefined, string | undefined, (string | undefined)[]]>([
    ['a query', [[RATE, '1m']], undefined, undefined, ['1m']],
    ['a query, as the step', [[STEP, '>=10m']], undefined, undefined, ['10m']],
    ['a panel', [[RATE]], '1m', '1m', [undefined]],
    ['a panel, as the step', [[STEP]], '90', undefined, []],
    ["both: the query's own counts", [[RATE, '1m']], '5m', undefined, ['1m']],
    [
      'two alike',
      [
        [RATE, '1m'],
        [STEP, '1m'],
      ],
      undefined,
      undefined,
      ['1m', '1m'],
    ],
    ['one own, the panel for the other', [[RATE, '2m'], [RATE]], '2m', '2m', ['2m', undefined]],
    ['a scrape', [[RATE, '15s']], undefined, undefined, ['15s']],
  ])('%s: exact, its text as it is', async (name, queries, minimum, minStep, intervals) => {
    const got = await convert(queries, minimum);
    expect(got.texts).toEqual(queries.map((q) => q[0]));
    if (name === 'a panel, as the step') {
      // 90 s is no step of the ladder: kept, and said.
      expect([got.minStep, got.verdict]).toEqual(['90s', 'approximated']);
      expect(got.notes).toEqual([['minStepUsed', { ref: 'A', used: '2m' }]]);
      return;
    }
    expect(got).toMatchObject({ minStep, intervals, verdict: 'exact', notes: [] });
  });

  it('45s runs at 60 s; without a macro of the step nothing differs but the points', async () => {
    expect(await convert([[RATE, '45s']])).toMatchObject({
      intervals: ['45s'],
      verdict: 'approximated',
      notes: [['minStepUsed', { ref: 'A', used: '1m' }]],
    });
    expect(await convert([['sum(x)', '45s']])).toMatchObject({
      intervals: ['45s'],
      verdict: 'exact',
      notes: [],
    });
  });

  it('mixed: said of the queries that would run at a shorter step', async () => {
    const got = await convert([[RATE, '1m'], [RATE], ['sum(x)']]);
    expect(got).toMatchObject({ intervals: ['1m', undefined, undefined], verdict: 'approximated' });
    expect(got.notes).toEqual([['minStepUsed', { ref: 'B', used: '1m' }]]);
  });

  it('under 15 s or over a day: left out and said', async () => {
    expect(await convert([[RATE, '10s']])).toMatchObject({
      intervals: [undefined],
      verdict: 'approximated',
      notes: [['minStepRange', { step: '10s' }]],
    });
    expect((await convert([[STEP]], '2d')).notes).toEqual([['minStepRange', { step: '2d' }]]);
    // The source's window is four scrapes there too.
    expect(await convert([[RATE]], '10s')).toMatchObject({ minStep: undefined, verdict: 'exact' });
    expect((await convert([['sum(x)', '10s']])).verdict).toBe('exact');
  });

  it('a panel minimum that is left out hides no other difference', async () => {
    // Over a day: the source's window is of that step.
    expect(await convert([[RATE]], '2d')).toMatchObject({
      minStep: undefined,
      verdict: 'approximated',
      notes: [['minStepRange', { step: '2d' }]],
    });
    // Under 15 s it is no matter by itself, but B has the step of A here.
    expect(await convert([[RATE, '1m'], [RATE]], '10s')).toMatchObject({
      intervals: ['1m', undefined],
      verdict: 'approximated',
      notes: [['minStepUsed', { ref: 'B', used: '1m' }]],
    });
  });

  it('a variable stays one, and the board has it for that alone', async () => {
    for (const s of ['$res', '${res}', '[[res]]']) {
      const got = await convert([[RATE, s]], undefined, {}, [res('5m')]);
      expect(got).toMatchObject({ intervals: ['$res'], verdict: 'exact', notes: [] });
      expect(got.spec.variables?.map((v) => v.name)).toEqual(['res']);
    }
    expect((await convert([[STEP]], '$res', {}, [res('1m')])).minStep).toBe('$res');
    // No variable of the board: nobody knows it.
    expect((await convert([[STEP]], '$nope')).notes.map((n) => n[0])).toEqual(['minStepUnsure']);
    // A duration that the setting doesn't take is written in.
    const odd = await convert([[RATE]], '$res', {}, [{ ...res('1m30s'), query: '1m30s' }]);
    expect(odd.minStep).toBe('90s');
  });

  it('packed queries have the longest of their intervals, said where a window differs', async () => {
    const got = await convert([[RATE, '1m'], [RATE], [RATE, '1m'], [RATE, '1m'], [RATE, '1m']]);
    expect(got.intervals).toEqual(['1m', '1m', '1m']);
    expect(got.notes).toEqual([['minStepUsed', { ref: 'B', used: '1m' }]]);
  });

  it('log lines have none; a log metric has the ladder of logs', async () => {
    const logs = { type: 'logs', datasource: { type: 'loki', uid: 'l' } };
    const lines = await convert([['{a="b"}', '1m']], '1m', logs);
    expect([lines.minStep, lines.intervals]).toEqual([undefined, [undefined]]);
    const loki = { datasource: { type: 'loki', uid: 'l' } };
    const count = 'sum(count_over_time({a="b"}[$__interval]))';
    expect((await convert([[count, '1m']], undefined, loki)).notes).toEqual([]);
    expect((await convert([[count, '2m']], undefined, loki)).notes).toEqual([
      ['minStepUsed', { ref: 'A', used: '5m' }],
    ]);
  });
});
