/**
 * unit:traceql-meaning (T09-024): the language as the tests of the client have it is the one that the made-up source reads.
 * The fixture has the steps, made-up texts and which steps each finds; `TestMeaning` (`server/internal/pulsusfake/tracegen`)
 * asks the source the same. After a change: `npx vitest run src/traces/query/meaning.test.ts -u`, then the Go test.
 */
import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../test/random';
import { meaningOf, TRACES } from '../../test/traceqlMeaning';
import { anyCondition, anyCount, some, typedQuery } from '../../test/traceqlTexts';
import { apply } from './edit';
import { readQuery } from './read';

function byControls(r: () => number): string {
  const q = readQuery('');
  const [first, ...more] = some(r, 1, r() < 0.3 ? 2 : 1, () =>
    some(r, 1, 3, () => anyCondition(r)),
  );
  let text = apply(q, { do: 'addStep', conditions: first ?? [] });
  for (const conditions of more) text = apply(readQuery(text), { do: 'addStep', conditions });
  return more.length === 0 && r() < 0.5
    ? apply(readQuery(text), { do: 'count', count: anyCount(r) })
    : text;
}

describe('unit:traceql-meaning', () => {
  it('is what the fixture says', async () => {
    const r = mulberry32(7);
    const texts = [
      ...some(r, 160, 160, () => byControls(r)),
      ...some(r, 240, 240, () => typedQuery(r)),
      '{ .a = "x" }} ',
      '{ status = "error" }',
      '{ span.attempt = 5ms }',
      '{ duration > 5 }',
      '{ name = nil }',
      '{ .a = "\\q" }',
      '{ } && { } | rate()',
      '{ } | histogram_over_time(trace:duration)',
    ];
    // The fake of this branch doesn't know `instrumentation.x` yet; the source takes it.
    const asked = texts.filter((text) => !text.includes('instrumentation.'));
    const lines = asked.map((text) =>
      JSON.stringify({ text, ...(meaningOf(text) ?? { refused: true }) }),
    );
    expect(lines.filter((l) => l.includes('"refused"')).length).toBeLessThan(120);
    const traces = TRACES.map((t) => JSON.stringify(t)).join(',\n    ');
    await expect(
      `{\n  "traces": [\n    ${traces}\n  ],\n  "texts": [\n    ${lines.join(',\n    ')}\n  ]\n}\n`,
    ).toMatchFileSnapshot('../../../../wire/fixtures/traceql/meaning.json');
  });
});
