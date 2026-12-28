/**
 * unit:table-model (#888 A3b, T22-024): a panel's table goes by its queries, not by the answers it has so
 * far, so a column has its id, and what is set on it, from the first answer on.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../api/types';
import { R_A } from '../test/rangeFixtures';
import { fromRange } from '../vis/autovis';
import { columnInfos, withFormats } from '../vis/table/columns';
import { tableData, type TableRef } from './tableData';

const panel = (joinBy?: string[]): DataPanelSpec => ({
  id: 'p-1',
  title: 'Hosts',
  grid: { x: 0, y: 0, w: 6, h: 6 },
  queries: [
    { ref: 'A', lang: 'promql', text: 'up' },
    { ref: 'B', lang: 'promql', text: 'down' },
  ],
  vis: {
    kind: 'table',
    fields: {
      overrides: [{ match: { by: 'name', name: 'Last #A' }, set: { displayName: 'CPU' } }],
    },
    ...(joinBy === undefined ? {} : { options: { joinBy } }),
  },
});
const ref = (r: 'A' | 'B', answered: boolean): TableRef => ({
  ref: r,
  run: {
    outcome: answered ? { key: [], planned: R_A.planned, result: fromRange(R_A) } : null,
  } as unknown as TableRef['run'],
});

describe('unit:table-model, before every query has answered', () => {
  it('a joined column has its id and its name while the other query is out', () => {
    const p = panel(['instance']);
    const names = (refs: TableRef[]) => {
      const d = tableData(p, refs);
      return withFormats(d.model, p.vis, d.sources).fields.map((f) => [f.id, f.header]);
    };
    expect(names([ref('A', true), ref('B', false)])).toEqual([
      ['instance', 'instance'],
      ['Last #A', 'CPU'],
    ]);
    expect(names([ref('A', true), ref('B', true)])[1]).toEqual(['Last #A', 'CPU']);
  });

  it('rows one after another have their Query column, and their value is of no one query', () => {
    const d = tableData(panel(), [ref('A', true), ref('B', false)]);
    expect(d.model.fields[0]?.id).toBe('Query');
    expect(columnInfos(d.model, d.sources).at(-1)?.source.ref).toBeNull();
  });
});
