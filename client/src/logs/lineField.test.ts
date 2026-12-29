// unit:log-page line fields: names and values as the server lists them (`pulsusdb/logsample_test.go`).
import { describe, expect, it } from 'vitest';
import type { LogField } from '../api/logFields';
import { jsonNumber, leafAt, nameOf, refOf } from './lineField';
import { structure, treeRows } from './structured';

const NONE: ReadonlySet<string> = new Set();

describe('unit:log-page line fields', () => {
  it('writes numbers as the database does', () => {
    expect(
      ['200', '-5', '1.50', '1e3', '-0', '1e21', '1e16', '0.00000015', '0.0', '1e999'].map(
        jsonNumber,
      ),
    ).toEqual(['200', '-5', '1.5', '1000.0', '-0.0', '1e+21', '1e+16', '1.5e-7', '0.0', null]);
    expect(jsonNumber('18446744073709551615')).toBe('18446744073709551615');
    expect(jsonNumber('18446744073709551616')).toBe('1.8446744073709552e+19');
  });

  it('names a place in the line', () => {
    expect(nameOf(['request', 'X-Forwarded-Proto'])).toBe('request_X_Forwarded_Proto');
    expect(nameOf(['5xx', '7'])).toBe('_5xx_7');
    expect(nameOf(['é🚀'])).toBe('__');
  });

  it('finds the value at each place of a tree, and nothing where the parser finds none', () => {
    const s = structure(
      '{"a/b":{"c~d":1.50},"list":[{"x":1}],"no":null,"empty":"","ok":true,"t":"say \\"hi\\"\\n"}',
    );
    const rows = treeRows(s, new Set(['/a~1b', '/list', '/list/0']), new Map());
    const found = rows.map((r) => [r.path, leafAt(s, r.path)?.value ?? null]);
    expect(found).toEqual([
      ['/a~1b', null],
      ['/a~1b/c~0d', '1.5'],
      ['/list', null],
      ['/list/0', null],
      ['/list/0/x', null],
      ['/no', null],
      ['/empty', null],
      ['/ok', 'true'],
      ['/t', 'say "hi"\n'],
    ]);
    const fmt = structure('level=info took=1.50 msg="a b" none=');
    expect(leafAt(fmt, '/took')).toEqual({ parser: 'logfmt', path: ['took'], value: '1.50' });
    expect(leafAt(fmt, '/none')).toBeNull();
  });

  it('takes the field that the server found there, or that the query has already', () => {
    const field = (o: Partial<LogField>): LogField => ({
      name: 'status',
      source: 'line',
      parsers: ['json', 'logfmt'],
      path: ['status'],
      type: 'int',
      lines: 1,
      distinct: 1,
      values: [],
      ...o,
    });
    const leaf = { parser: 'json', path: ['status'], value: '5' } as const;
    expect(refOf(leaf, [field({})], NONE)).toEqual({
      name: 'status',
      source: 'line',
      parsers: ['json', 'logfmt'],
    });
    const { name, type, lines, distinct, values } = field({});
    const plain: LogField = { name, type, lines, distinct, values, source: 'query', parsers: [] };
    expect(refOf(leaf, [plain], NONE)).toEqual({ name: 'status', source: 'query', parsers: [] });
    expect(refOf(leaf, [], NONE)).toEqual({ name: 'status', source: 'line', parsers: ['json'] });
    // The label keeps the name.
    expect(refOf(leaf, [], new Set(['status'])).name).toBe('status_extracted');
  });
});
