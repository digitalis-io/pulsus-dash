/**
 * unit:field-format-parity (#421; VIZ-057, T28-003): the shared corpus `api/fixtures/field-config/`
 * that the engine's `dash-fieldcfg` reads too. `resolve.json`: `resolveFields` gives every case's
 * `want`; `format.json`: `formatField` gives every row's `out` (the zero time with decimals
 * included).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PanelVis } from '../api/types';
import { formatField, resolveFields, type FieldFormat, type FieldInfo } from './fields';

const DIR = join(process.cwd(), '..', 'api', 'fixtures', 'field-config');
/** A fixture's rows; none while it is not written yet. */
const load = (name: string): unknown =>
  existsSync(join(DIR, name)) ? JSON.parse(readFileSync(join(DIR, name), 'utf8')) : [];

interface ResolveCase {
  name: string;
  vis: PanelVis;
  kind: 'line' | 'stat';
  fields: FieldInfo[];
  want: unknown[];
}

interface FormatRow {
  v: number | string | null;
  unit: FieldFormat['unit'];
  decimals: number | null;
  noValue: string | null;
  missing: string;
  mappings?: FieldFormat['mappings'];
  out: string;
}

const num = (v: number | string | null): number | null =>
  v === null ? null : typeof v === 'number' ? v : Number(v);

describe('unit:field-format-parity', () => {
  const cases = load('resolve.json') as ResolveCase[];

  it.each(cases.map((c) => [c.name, c] as const))('resolve %s', (_n, c) => {
    expect(resolveFields(c.vis, c.kind, c.fields)).toEqual(c.want);
  });

  it('format.json: every row', () => {
    const rows = load('format.json') as FormatRow[];
    expect(rows.length).toBeGreaterThanOrEqual(12_000);
    expect(rows.filter((r) => r.mappings !== undefined)).toHaveLength(200);
    const bad: string[] = [];
    for (const r of rows) {
      const got = formatField(
        num(r.v),
        {
          unit: r.unit,
          decimals: r.decimals,
          noValue: r.noValue,
          ...(r.mappings === undefined ? {} : { mappings: r.mappings }),
        },
        r.missing,
      );
      if (got !== r.out) bad.push(`${String(r.v)} ${JSON.stringify(r.unit)}: ${got} != ${r.out}`);
    }
    expect(bad.slice(0, 10)).toEqual([]);
  });
});
