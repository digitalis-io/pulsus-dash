// unit:log-json (T26 §10, #369, #370): `structure` (JSON, logfmt, plain with its reason), tokens
// kept as written, `treeRows` with paging, the per-pager cache (T26-006, T26-007), and `prettyJson`
// with `prettyLineCount` over fixture J and a seeded 500-value property run (T26-009).
import { describe, expect, it } from 'vitest';
import {
  JSON_MAX_DEPTH,
  JSON_MAX_UNITS,
  STRUCT_CACHE,
  TREE_PAGE,
  prettyJson,
  prettyLineCount,
  prettyOf,
  structOf,
  structure,
  treeRows,
  type JsonNode,
  type Structured,
  type TreeRow,
} from './structured';

/** Fixture J's rows 0–3 (T26 §10). */
const J0 = '{"a":1,"b":{"c":[1,2.50,{}]},"d":"x\\u00e9","e":12345678901234567890}';
const J1 = '[]';
const J2 = 'level=info msg="a b" n=3';
const J3 = 'synth line 3 plain text';

const json = (s: Structured): JsonNode => {
  if (s.kind !== 'json') throw new Error(`not json: ${s.kind}`);
  return s.root;
};
const member = (n: JsonNode, key: string): JsonNode => {
  if (n.kind !== 'object') throw new Error('not an object');
  const e = n.entries.find((x) => x.key === key);
  if (e === undefined) throw new Error(`no ${key}`);
  return e.value;
};
const brief = (rows: readonly TreeRow[]) =>
  rows.map((r) => ({ key: r.key, value: r.value, depth: r.depth, open: r.open }));

describe('unit:log-json', () => {
  it('J1 structure of fixture J rows 0–3', () => {
    expect(structure(J0).kind).toBe('json');
    expect(structure(J1).kind).toBe('json');
    const lf = structure(J2);
    expect(lf).toEqual({
      kind: 'logfmt',
      pairs: [
        { key: 'level', value: 'info' },
        { key: 'msg', value: 'a b' },
        { key: 'n', value: '3' },
      ],
    });
    expect(structure(J3)).toEqual({ kind: 'plain', reason: 'plain' });
  });

  it('J2 tokens as written: numbers and literals raw, strings decoded', () => {
    const root = json(structure(J0));
    expect(member(root, 'e')).toEqual({ kind: 'number', raw: '12345678901234567890' });
    expect(member(root, 'd')).toEqual({ kind: 'string', text: 'xé' });
    const c = member(member(root, 'b'), 'c');
    if (c.kind !== 'array') throw new Error('c');
    expect(c.items[1]).toEqual({ kind: 'number', raw: '2.50' });
    const lits = json(
      structure('[true, false, null, -0.0e+5, "\\"\\\\\\/\\b\\f\\n\\r\\t\\ud83d\\ude00"]'),
    );
    if (lits.kind !== 'array') throw new Error('lits');
    expect(lits.items.slice(0, 4)).toEqual([
      { kind: 'literal', raw: 'true' },
      { kind: 'literal', raw: 'false' },
      { kind: 'literal', raw: 'null' },
      { kind: 'number', raw: '-0.0e+5' },
    ]);
    expect(lits.items[4]).toEqual({ kind: 'string', text: '"\\/\b\f\n\r\t😀' });
  });

  it('J3 member order and duplicates are kept; surrounding ASCII white space is trimmed', () => {
    const root = json(structure(' \t{"z":1,"a":2,"z":3}\r\n'));
    if (root.kind !== 'object') throw new Error('object');
    expect(root.entries.map((e) => e.key)).toEqual(['z', 'a', 'z']);
  });

  it('J4 a 65 537-unit line is tooLong, depth 65 tooDeep, at the limits json', () => {
    const fill = (units: number) => `{"k":"${'x'.repeat(units - 8)}"}`;
    expect(fill(JSON_MAX_UNITS).length).toBe(JSON_MAX_UNITS);
    expect(structure(fill(JSON_MAX_UNITS)).kind).toBe('json');
    expect(structure(fill(JSON_MAX_UNITS + 1))).toEqual({ kind: 'plain', reason: 'tooLong' });
    const nest = (d: number) => '['.repeat(d) + ']'.repeat(d);
    expect(structure(nest(JSON_MAX_DEPTH)).kind).toBe('json');
    expect(structure(nest(JSON_MAX_DEPTH + 1))).toEqual({ kind: 'plain', reason: 'tooDeep' });
  });

  it('J5 invalid JSON is plain invalid (RFC 8259 only)', () => {
    for (const bad of [
      '{"a":1,}',
      '{"a":01}',
      '{a:1}',
      "{'a':1}",
      '[1 2]',
      '{"a":1} x',
      '["\u0001"]',
      '[1.]',
      '[.5]',
      '[+1]',
      '[NaN]',
      '["\\x"]',
      '["\\u12"]',
      '{"a"}',
      '[',
    ]) {
      expect(structure(bad), bad).toEqual({ kind: 'plain', reason: 'invalid' });
    }
  });

  it('J6 logfmt: two or more pairs, quoted values with escapes, empty values', () => {
    expect(structure('a=1')).toEqual({ kind: 'plain', reason: 'plain' });
    expect(structure('a=1 b= c="x \\"y\\" \\\\z"')).toEqual({
      kind: 'logfmt',
      pairs: [
        { key: 'a', value: '1' },
        { key: 'b', value: '' },
        { key: 'c', value: 'x "y" \\z' },
      ],
    });
    expect(structure('a=1 b').kind).toBe('plain');
    expect(structure('a=1 b="open').kind).toBe('plain');
    expect(structure('a=1 "b"=2').kind).toBe('plain');
    expect(structure('a=1 =2').kind).toBe('plain');
    expect(structure('a=1 b="x"y').kind).toBe('plain');
    // An invalid JSON candidate that is logfmt reads as logfmt.
    expect(structure('{x=1 y=2').kind).toBe('logfmt');
  });

  it('J7 tree rows of row 0 with / open, and the closed container summary', () => {
    const s = structure(J0);
    const rows = treeRows(s, new Set(['', '/b']), new Map());
    expect(brief(rows)).toEqual([
      { key: 'a', value: '1', depth: 1, open: false },
      { key: 'b', value: '', depth: 1, open: true },
      { key: 'c', value: '[…] 3 items', depth: 2, open: false },
      { key: 'd', value: '"xé"', depth: 1, open: false },
      { key: 'e', value: '12345678901234567890', depth: 1, open: false },
    ]);
    expect(rows.map((r) => r.path)).toEqual(['/a', '/b', '/b/c', '/d', '/e']);
    expect(rows.map((r) => r.container)).toEqual([null, 'object', 'array', null, null]);
    const closed = treeRows(s, new Set(['']), new Map());
    expect(closed.map((r) => r.value)).toEqual(['1', '{…} 1 key', '"xé"', '12345678901234567890']);
    // The root is open whether or not '' is in the set; opening /b/c lists its items by index.
    const deep = treeRows(s, new Set(['/b', '/b/c']), new Map());
    expect(deep.slice(2, 6).map((r) => [r.path, r.key, r.value, r.depth])).toEqual([
      ['/b/c', 'c', '', 2],
      ['/b/c/0', '0', '1', 3],
      ['/b/c/1', '1', '2.50', 3],
      ['/b/c/2', '2', '{…} 0 keys', 3],
    ]);
    expect(treeRows(structure(J1), new Set(['']), new Map())).toEqual([]);
    expect(treeRows(structure(J3), new Set(['']), new Map())).toEqual([]);
  });

  it('J8 JSON Pointer paths escape ~ and /', () => {
    const rows = treeRows(structure('{"a/b":1,"c~d":2}'), new Set(), new Map());
    expect(rows.map((r) => r.path)).toEqual(['/a~1b', '/c~0d']);
  });

  it('J9 logfmt is a flat tree of its pairs', () => {
    const rows = treeRows(structure(J2), new Set(['']), new Map());
    expect(brief(rows)).toEqual([
      { key: 'level', value: 'info', depth: 1, open: false },
      { key: 'msg', value: 'a b', depth: 1, open: false },
      { key: 'n', value: '3', depth: 1, open: false },
    ]);
  });

  it('J10 paging: 450 children → 200 + "Show 200 more (of 450)", then 400, then all', () => {
    const line = JSON.stringify(Array.from({ length: 450 }, (_, i) => i));
    const s = structure(line);
    const first = treeRows(s, new Set(['']), new Map());
    expect(first).toHaveLength(TREE_PAGE + 1);
    const more = first[TREE_PAGE];
    expect(more).toMatchObject({ path: '', depth: 1, more: 250, value: 'Show 200 more (of 450)' });
    expect(first[TREE_PAGE - 1]).toMatchObject({ key: '199', more: 0 });
    const second = treeRows(s, new Set(['']), new Map([['', 400]]));
    expect(second).toHaveLength(401);
    expect(second[400]).toMatchObject({ more: 50, value: 'Show 50 more (of 450)' });
    expect(treeRows(s, new Set(['']), new Map([['', 450]]))).toHaveLength(450);
    const counts = treeRows(structure('{"k":[1,2]}'), new Set(), new Map());
    expect(counts[0]?.value).toBe('[…] 2 items');
    const one = treeRows(structure('{"k":[1],"o":{"a":1,"b":2}}'), new Set(), new Map());
    expect(one.map((r) => r.value)).toEqual(['[…] 1 item', '{…} 2 keys']);
    const big = treeRows(
      structure(JSON.stringify({ k: Array.from({ length: 1234 }, () => 0) })),
      new Set(['/k']),
      new Map(),
    );
    expect(big.at(-1)?.value).toBe('Show 200 more (of 1,234)');
  });

  it('J11 the per-pager cache: one read per ordinal and line, at most STRUCT_CACHE entries', () => {
    const pager = {};
    const a = structOf(pager, 7, J0);
    expect(structOf(pager, 7, J0)).toBe(a);
    // Another line at the same ordinal (a re-fetch) is read again.
    expect(structOf(pager, 7, J2).kind).toBe('logfmt');
    expect(structOf({}, 7, J0)).not.toBe(a);
    const first = structOf(pager, 0, J0);
    for (let o = 1; o <= STRUCT_CACHE; o += 1) structOf(pager, 1000 + o, J0);
    expect(structOf(pager, 0, J0)).not.toBe(first);
  });

  it('J12 structure of a 65 536-unit line (reported; ≤ 2 ms on (b))', () => {
    const items: string[] = [];
    let len = 2;
    for (let i = 0; len < JSON_MAX_UNITS - 64; i += 1) {
      const item = `{"i":${String(i)},"s":"v\\u00e9${String(i)}","f":2.50,"t":true}`;
      items.push(item);
      len += item.length + 1;
    }
    const line = `[${items.join(',')}]`;
    expect(line.length).toBeLessThanOrEqual(JSON_MAX_UNITS);
    for (let i = 0; i < 50; i += 1) structure(line);
    const runs: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      const t0 = performance.now();
      structure(line);
      runs.push(performance.now() - t0);
    }
    runs.sort((x, y) => x - y);
    const median = runs[25] ?? 0;
    console.info(
      `unit:log-json structure(${String(line.length)} units) median ${median.toFixed(3)} ms`,
    );
    expect(structure(line).kind).toBe('json');
  });
});

/** A seeded generator (mulberry32): the property run is the same on every machine. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), a | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A random JSON value as written, with random white space between tokens. `plain` keeps the
 * spellings `JSON.stringify` writes (integers, ASCII strings without escapes, unique keys), so the
 * pretty text can be compared with it; otherwise numbers and escapes are spelled freely.
 */
function genJson(next: () => number, plain: boolean): string {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T;
  const ws = (): string => (next() < 0.7 ? '' : pick([' ', '  ', '\t', '\n', '\r\n', ' \n ']));
  const chars = Array.from('abcxyz ,:{}[]0');
  const word = (): string =>
    Array.from({ length: 1 + Math.floor(next() * 6) }, () => pick(chars)).join('');
  const str = (): string =>
    plain ? `"${word()}"` : `"${word()}${pick(['', '\\"', '\\\\', '\\u00e9', '\\n', 'é'])}"`;
  const num = (): string =>
    plain
      ? String(Math.floor(next() * 2000) - 1000)
      : pick(['2.50', '-0', '1e10', '12345678901234567890', '0.000', '3E-2']);
  const value = (depth: number): string => {
    const r = next();
    if (depth >= 4 || r < 0.35) {
      return pick([str, num, () => pick(['true', 'false', 'null'])])();
    }
    const n = Math.floor(next() * 4);
    if (r < 0.65) {
      const items = Array.from({ length: n }, () => ws() + value(depth + 1) + ws());
      return n === 0 ? `[${ws()}]` : `[${items.join(',')}]`;
    }
    // A letter first: integer-like keys would be reordered by `JSON.stringify`.
    const keys = [...new Set(Array.from({ length: n }, () => `k${word()}`))];
    const members = keys.map((k) => `${ws()}"${k}"${ws()}:${ws()}${value(depth + 1)}${ws()}`);
    return members.length === 0 ? `{${ws()}}` : `{${members.join(',')}}`;
  };
  // The line is a container (a JSON candidate).
  return ws() + (next() < 0.5 ? `[${ws()}${value(1)}${ws()}]` : `{"k":${value(1)}}`) + ws();
}

describe('unit:log-json prettify (#370)', () => {
  it('J13 prettify keeps tokens: fixture J row 0 prints 12 lines', () => {
    const want =
      '{\n  "a": 1,\n  "b": {\n    "c": [\n      1,\n      2.50,\n      {}\n    ]\n  },\n' +
      '  "d": "x\\u00e9",\n  "e": 12345678901234567890\n}';
    expect(prettyJson(J0)).toBe(want);
    expect(want.split('\n')).toHaveLength(12);
    expect(prettyLineCount(J0)).toBe(12);
    // `[]` is one line; logfmt and plain lines are not JSON.
    expect(prettyJson(J1)).toBe('[]');
    expect(prettyLineCount(J1)).toBe(1);
    expect(prettyJson(J2)).toBeNull();
    expect(prettyLineCount(J2)).toBe(0);
    expect(prettyJson(J3)).toBeNull();
    expect(prettyLineCount(J3)).toBe(0);
  });

  it('J14 white space between tokens only: strings keep theirs, empty containers stay {} and []', () => {
    expect(prettyJson(' { "a b" : [ ] , "c" :{ }, "d":[1 , {"e":"x, y: {z}"}] } ')).toBe(
      '{\n  "a b": [],\n  "c": {},\n  "d": [\n    1,\n    {\n      "e": "x, y: {z}"\n    }\n  ]\n}',
    );
    expect(prettyJson('["a\\"b", "\\\\", true, null, -0, 1E5]')).toBe(
      '[\n  "a\\"b",\n  "\\\\",\n  true,\n  null,\n  -0,\n  1E5\n]',
    );
    // A candidate that is not valid JSON is not prettified; its count is still the estimate.
    expect(prettyJson('{"a":1,}')).toBeNull();
    expect(prettyLineCount('{"a":1,}')).toBe(4);
    // At most 100 lines are counted.
    const wide = `[${Array.from({ length: 300 }, (_, i) => String(i)).join(',')}]`;
    expect(prettyJson(wide)?.split('\n')).toHaveLength(302);
    expect(prettyLineCount(wide)).toBe(100);
  });

  it('J15 count property: 500 seeded values, the count is the printed lines', () => {
    const next = rng(370);
    let compared = 0;
    for (let i = 0; i < 500; i += 1) {
      const plain = i % 2 === 0;
      const line = genJson(next, plain);
      const pretty = prettyJson(line);
      expect(pretty, line).not.toBeNull();
      const lines = (pretty ?? '').split('\n').length;
      expect(prettyLineCount(line), line).toBe(Math.min(100, lines));
      if (plain) {
        expect(pretty, line).toBe(JSON.stringify(JSON.parse(line), null, 2));
        compared += 1;
      }
    }
    expect(compared).toBe(250);
  });

  it('J16 prettyOf is cached per pager and ordinal with the structured result', () => {
    const pager = {};
    const a = prettyOf(pager, 3, J0);
    expect(a?.split('\n')).toHaveLength(12);
    expect(a).toBe(prettyJson(J0));
    expect(prettyOf(pager, 3, J0)).toBe(a);
    expect(prettyOf(pager, 3, J2)).toBeNull();
  });
});
