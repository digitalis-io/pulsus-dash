/**
 * unit:logql-count (T09-027): the counts that `itest:logql-count` (`server/internal/pulsusdb/logcount_itest_test.go`) asks a real
 * source are those that presses write. `n` is a number in some lines, a text in others, and not in all.
 * After a change: `npx vitest run src/editor/lang/logql/count.fixture.test.ts -u`.
 */
import { expect, it } from 'vitest';
import { editCount, type CountEdit } from './countEdit';
import type { Measure } from './counting';

const UNREADABLE = '{svc="shop"} | line_format "x" | json';
const MIXED = '{svc="shop"} | regexp "(?P<n>[0-9]+[a-z]?)"';
const field = { name: 'n', source: 'query', parsers: [] } as const;
const number = (of: 'avg' | 'max' | 'sum'): CountEdit => ({
  do: 'measure',
  measure: { of, field: 'n', as: 'number' } satisfies Measure,
  field,
});

const COUNTS: Readonly<Record<string, [string, CountEdit[]]>> = {
  lines: [UNREADABLE, [{ do: 'measure', measure: { of: 'lines' } }]],
  avg: [MIXED, [number('avg')]],
  max: [MIXED, [number('max')]],
  sum: [MIXED, [number('sum')]],
  grouped: [
    MIXED,
    [
      { do: 'measure', measure: { of: 'quantile', at: 0.95, field: 'n', as: 'number' }, field },
      { do: 'group', field: { name: 'svc', source: 'label', parsers: [] }, many: true },
    ],
  ],
};

it('unit:logql-count is what the real source is asked', async () => {
  const fixture: Record<string, string> = { refused: `avg_over_time(${MIXED} | unwrap n [1m])` };
  for (const [what, [text, edits]] of Object.entries(COUNTS)) {
    const r = editCount(text, edits, { range: '1m' });
    if (!r.ok) throw new Error(r.reason);
    fixture[what] = r.text;
  }
  await expect(`${JSON.stringify(fixture, null, 2)}\n`).toMatchFileSnapshot(
    '../../../../../wire/fixtures/logql/counts.json',
  );
});
