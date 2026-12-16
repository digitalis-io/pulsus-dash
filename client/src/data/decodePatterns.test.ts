// unit:log-patterns-view (#376 §5.1): `decodePatterns`, the patterns route's body (T26-041, T26 §5.5).
import { describe, expect, it } from 'vitest';
import { patternsBody, patternsR } from '../test/patternsFixture';
import { DecodeError } from './decode';
import { decodePatterns } from './decodePatterns';

const planned = { query: '{app="x"} |= "a"', expanded: '{app="x"} |= "a"', bytes: 16, step_ms: 0 };
const completeness = { truncated: false, warnings: [], infos: [] };

function refusal(body: unknown): DecodeError {
  try {
    decodePatterns(body);
  } catch (e) {
    if (e instanceof DecodeError) return e;
    throw e;
  }
  throw new Error('decoded');
}

describe('unit:log-patterns-view (decodePatterns)', () => {
  it('a patterns body: camelCase, approximation and coverage mapped', () => {
    expect(decodePatterns(patternsBody())).toEqual(patternsR());
  });

  it('approximation and coverage are null when absent; unknown members are ignored', () => {
    const b = patternsBody();
    const r = decodePatterns({ ...b, completeness, extra: 1 });
    expect(r).toMatchObject({ kind: 'patterns', approximation: null, coverage: null });
  });

  it('a statuses body and a pipeline body', () => {
    expect(
      decodePatterns({
        kind: 'statuses',
        planned,
        baseline_empty: true,
        truncated: false,
        statuses: ['seen', 'new', 'unverified'],
        completeness,
      }),
    ).toEqual({
      kind: 'statuses',
      planned: { query: planned.query, expanded: planned.expanded, bytes: 16, stepMs: 0 },
      baselineEmpty: true,
      truncated: false,
      statuses: ['seen', 'new', 'unverified'],
      completeness: {
        truncated: false,
        warnings: [],
        infos: [],
        queryId: null,
        dataAgeMs: null,
        readCache: null,
        readCacheThroughMs: null,
      },
      approximation: null,
      coverage: null,
    });
    expect(decodePatterns({ kind: 'pipeline', planned })).toEqual({
      kind: 'pipeline',
      planned: { query: planned.query, expanded: planned.expanded, bytes: 16, stepMs: 0 },
    });
  });

  it('refuses 59 bins, an unknown status and an unknown kind at their pointers', () => {
    const b = patternsBody();
    const rows = b['patterns'] as Record<string, unknown>[];
    const first = rows[0] ?? {};
    const bins = first['bins'] as number[];
    const withRow = (row: Record<string, unknown>) => ({ ...b, patterns: [row, ...rows.slice(1)] });
    expect(refusal(withRow({ ...first, bins: bins.slice(1) })).path).toBe('/patterns/0/bins');
    expect(refusal(withRow({ ...first, status: 'gone' })).path).toBe('/patterns/0/status');
    expect(refusal({ ...b, kind: 'x' }).path).toBe('/kind');
  });

  it('a total of 2⁶³ − 1 decodes to the nearest double', () => {
    const b = patternsBody();
    const rows = b['patterns'] as Record<string, unknown>[];
    const body = JSON.parse(
      JSON.stringify({ ...b, patterns: [{ ...rows[0], total: 1 }, ...rows.slice(1)] }).replace(
        '"total":1,',
        '"total":9223372036854775807,',
      ),
    ) as unknown;
    const r = decodePatterns(body);
    if (r.kind !== 'patterns') throw new Error(r.kind);
    // 2⁶³ − 1 is not a double: the nearest is 2⁶³.
    expect(r.patterns[0]?.total).toBe(2 ** 63);
  });
});
