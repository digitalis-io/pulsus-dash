/**
 * bench:field-resolve (#421; T28 §7): 1 000 fields against 32 overrides (4 by regex), warm, at
 * most 2 ms median on the main thread; the regexes compile once per field configuration.
 *
 * The budget is the main thread's CPU time in the steady state (`src/test/steady.ts`; #598, #774):
 * neither a wait for a core nor code still to be optimised counts, and a slower resolver still fails.
 */
import { describe, expect, it } from 'vitest';
import type { PanelVis } from '../api/types';
import { steadyMs } from '../test/steady';
import { EMPTY_COVERAGE } from '../data/frames';
import { resolveFields, type FieldInfo } from './fields';
import { withFormats } from './table/columns';
import type { TableModel } from './table/model';

type Override = NonNullable<NonNullable<PanelVis['fields']>['overrides']>[number];

/** T28 §7: the main thread's time for one resolve, unchanged by #598. */
const BUDGET_MS = 2;
/** T28 §7: the mapped cells of a table of 10⁵. */
const CELLS_MS = 4;
describe('bench:field-resolve', () => {
  // #565: `styled` gives every third override a style per series, which merges key by key.
  it.each([
    ['', false],
    [', a third of them with a style', true],
  ])('1 000 fields × 32 overrides%s in ≤ 2 ms (median, warm)', async (_, styled) => {
    const fields: FieldInfo[] = Array.from({ length: 1000 }, (_, i) => ({
      key: i.toString(16).padStart(16, '0'),
      shownName: `${i % 2 === 0 ? 'rx' : 'tx'}${String(i)}`,
      labelText: `net{iface="${String(i)}"}`,
      labels: { iface: String(i) },
      type: 'number',
      source: { ref: i % 3 === 0 ? 'B' : 'A', rateApplied: i % 5 === 0 },
    }));
    const overrides: Override[] = Array.from({ length: 32 }, (_, i): Override => {
      if (i < 4) {
        const patterns = ['^rx.*', 'tx[0-9]+', '(rx|tx)1\\d{2}', '.*9$'];
        return { match: { by: 'regex', pattern: patterns[i] ?? '' }, set: { decimals: i } };
      }
      if (i < 20)
        return { match: { by: 'name', name: `rx${String(i * 7)}` }, set: { noValue: 'n/a' } };
      if (i < 26) return { match: { by: 'query', ref: 'B' }, set: { unit: { id: 'bytes' } } };
      return { match: { by: 'type', type: 'number' }, set: { min: 0, max: 100 + i } };
    });
    const styles = [
      { drawStyle: 'bars' },
      { lineWidth: 3, fillOpacity: 20 },
      { lineStyle: 'dot' },
    ] as const;
    if (styled)
      overrides.forEach((o, i) => {
        const s = styles[(i / 3) % styles.length];
        if (s !== undefined) o.set.style = s;
      });
    const vis: PanelVis = { kind: 'line', unit: { id: 'bits' }, fields: { overrides } };
    const r = resolveFields(vis, 'line', fields);
    expect(r).toHaveLength(1000);
    expect(r[0]?.decimals).toBe(0);
    const median = await steadyMs(() => resolveFields(vis, 'line', fields), {
      budgetMs: BUDGET_MS,
      batch: 10,
    });
    console.info(
      `bench:field-resolve${styled ? ' (styles)' : ''} median ${median.toFixed(3)} ms per call`,
    );
    expect(median).toBeLessThanOrEqual(BUDGET_MS);
  });

  // #423: the numbers of one column and the texts of another, once each.
  it('five mappings on a table of 10⁵ cells in ≤ 4 ms (median, warm)', async () => {
    const n = 50_000;
    const dict = Array.from({ length: 50 }, (_, i) => String(200 + i));
    const field = (id: string, type: 'number' | 'string') =>
      ({ id, name: id, header: id, type, unit: null, ref: null, reducer: null }) as const;
    const base: TableModel = {
      fields: [field('Value', 'number'), field('code', 'string')],
      n,
      keys: [],
      members: [],
      num: new Map([['Value', Float64Array.from({ length: n }, (_, i) => i % 97)]]),
      str: new Map([['code', Uint32Array.from({ length: n }, (_, i) => i % dict.length)]]),
      dict,
      states: new Map(),
      spark: null,
      coverage: EMPTY_COVERAGE,
    };
    const state = (s: 'ok' | 'watch' | 'failing') => ({ role: 'state', state: s }) as const;
    const mappings: NonNullable<Override['set']['mappings']> = [
      { match: { kind: 'value', value: 0 }, text: 'DOWN', colour: state('failing') },
      { match: { kind: 'range', gte: 80 }, text: 'high', colour: state('watch') },
      { match: { kind: 'range', gt: 10, lt: 20 }, text: 'low' },
      { match: { kind: 'regex', pattern: '2[0-3]\\d' }, text: 'OK', colour: state('ok') },
      { match: { kind: 'text', text: '249' }, text: 'last' },
    ];
    const vis: PanelVis = { kind: 'table', fields: { defaults: { mappings } } };
    // Another model each time: the cells of one are kept.
    const run = () => withFormats({ ...base }, vis, [{ ref: 'A', rateApplied: false }]);
    expect(run().states.size).toBe(2);
    const median = await steadyMs(run, { budgetMs: CELLS_MS, batch: 10 });
    console.info(`bench:field-resolve (mapped cells) median ${median.toFixed(3)} ms per table`);
    expect(median).toBeLessThanOrEqual(CELLS_MS);
  });
});
