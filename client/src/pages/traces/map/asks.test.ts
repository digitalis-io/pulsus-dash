/** `unit:map-ways` (SRF-087): the queries that a box or a line of the map leads to, judged by the requests that each finds (`test/traceqlMeaning.ts`). */
import { describe, expect, it } from 'vitest';
import type { TraceAttribute } from '../../../api/traces';
import { mulberry32 } from '../../../test/random';
import { firstQuery, pick, typedQuery } from '../../../test/traceqlTexts';
import { holds, meaningOf, STEPS, TRACES } from '../../../test/traceqlMeaning';
import type { Field } from '../../../traces/query/field';
import { readQuery, type Condition } from '../../../traces/query/read';
import type { Value } from '../../../traces/query/value';
import { asked, uncounted } from '../find/asks';
import { onlyThrough, through, throughBoth } from './asks';

const PLACE: TraceAttribute = { scope: 'resource', key: 'service.name' };
const at = (value: string, field: Field = PLACE): Condition => ({
  kind: 'is',
  field,
  not: false,
  values: [{ type: 'string', value }],
});
const fraud = at('fraud');
const F = '{ resource.service.name = "fraud" }';
const BAD = 'resource.service.name = "fraud" && status = error';

describe('unit:map-ways', () => {
  it.each([
    ['', F, `{ ${BAD} }`],
    ['{ nestedSetParent < 0 }', F, `{ ${BAD} }`],
    [
      '{ nestedSetParent < 0 && duration > 2s }',
      '{ resource.service.name = "fraud" && trace:duration > 2s }',
      `{ resource.service.name = "fraud" && trace:duration > 2s && status = error }`,
    ],
    [F, F, `{ ${BAD} }`],
    [
      '{ resource.service.name = "payments" }',
      `{ resource.service.name = "payments" } && ${F}`,
      `{ resource.service.name = "payments" } && { ${BAD} }`,
    ],
    [
      '{ resource.region = "eu" }',
      `{ resource.region = "eu" } && ${F}`,
      `{ resource.region = "eu" } && { ${BAD} }`,
    ],
    [
      '{ status = error }',
      `{ status = error } && ${F}`,
      '{ status = error && resource.service.name = "fraud" }',
    ],
    [`${F} | rate()`, F, `{ ${BAD} }`],
  ])('%s: the traces of a box, and those that failed', (q, all, failed) => {
    expect(through(q, fraud, false)).toBe(all);
    expect(through(q, fraud, true)).toBe(failed);
  });

  it.each([
    ['', { q: F }],
    [
      '{ nestedSetParent < 0 && duration > 2s }',
      { q: '{ trace:duration > 2s && resource.service.name = "fraud" }' },
    ],
    // One thing isn't at two places.
    ['{ resource.service.name = "payments" }', { q: F }],
    [
      '{ rootName = "GET /" && resource.service.name = "payments" }',
      { q: '{ rootName = "GET /" && resource.service.name = "fraud" }' },
    ],
    [F, { why: 'here' }],
    ['{ resource.region = "eu" }', { why: 'two-steps' }],
    ['{ nestedSetParent < 0 && resource.region = "eu" }', { why: 'two-steps' }],
    ['{ status = error }', { why: 'two-steps' }],
    ['{ resource.service.name != "payments" }', { why: 'two-steps' }],
  ])('%s: the map of the requests through a box', (q, to) => {
    expect(onlyThrough(q, fraud)).toEqual(to);
  });

  it('whatever the map is of: just those of its requests that go through the box', () => {
    const r = mulberry32(5);
    /** The requests, and of each which steps meet something. */
    const requests = (sets: readonly (readonly number[])[]): string[] =>
      TRACES.filter((t) => sets.every((s) => s.some((i) => STEPS[i]?.trace === t))).map(
        (t) => t.id,
      );
    const of = (text: string): string[] => {
      const m = meaningOf(text);
      if (m === null) throw new Error(`refused: ${text}`);
      return requests(m.sets);
    };
    const having = (...all: Condition[]): string[] =>
      requests([STEPS.flatMap((s, i) => (all.every((c) => holds(c, s)) ? [i] : []))]);
    const both = (a: readonly string[], b: readonly string[]): string[] =>
      a.filter((x) => b.includes(x));
    const fields: Field[] = [
      { scope: 'resource', key: 'region' },
      { scope: 'span', key: 'attempt' },
      { intrinsic: 'name' },
    ];
    const values: Value[] = ['north', 'south', '', 'GET /a.b', 'read', '1'].map((value) => ({
      type: 'string',
      value,
    }));
    const any = (): Condition => ({
      kind: 'is',
      field: pick(r, fields),
      not: false,
      values: [pick(r, values)],
    });
    const failed: Condition = {
      kind: 'is',
      field: { intrinsic: 'status' },
      not: false,
      values: [{ type: 'keyword', value: 'error' }],
    };
    let maps = 0;
    let found = 0;
    for (let n = 0; n < 6000; n++) {
      const q = pick(r, [() => '', () => firstQuery(r), () => typedQuery(r)])();
      const reading = readQuery(asked(q));
      const m = meaningOf(asked(q));
      if (m === null || uncounted(reading) !== null) continue;
      // The duration of a first step is told as that of its request, which here may differ.
      if (q.includes('nestedSetParent') && q.includes('duration')) continue;
      const [a, b] = [any(), any()];
      const shown = requests(m.sets);
      const through1 = both(shown, having(a));
      expect(of(through(q, a, false)), q).toEqual(through1);
      expect(of(through(q, a, true)), q).toEqual(both(shown, having(a, failed)));
      expect(of(throughBoth(q, a, b)), q).toEqual(both(through1, having(b)));
      found += through1.length;
      const only = onlyThrough(q, a);
      if ('why' in only) continue;
      maps++;
      // It can be counted, and every request on the map goes through the box.
      expect(uncounted(readQuery(only.q)), q).toBeNull();
      expect(both(of(only.q), having(a)), q).toEqual(of(only.q));
      if (q === '') expect(of(only.q)).toEqual(having(a));
    }
    expect(found).toBeGreaterThan(500);
    expect(maps).toBeGreaterThan(500);
  });
});
