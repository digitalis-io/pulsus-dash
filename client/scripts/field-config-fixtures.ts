/**
 * Writes the field format corpus `api/fixtures/field-config/format.json` (#421; VIZ-057, T28-003)
 * from the TS source of truth, `vis/fields.ts` `formatField`: seeded values in every unit kind
 * with no decimals and 0, 1, 2, 5 and 10 decimals, the zero time in each base with every decimals
 * count, and the missing values with and without a no-value text. The engine's `dash-fieldcfg`
 * must reproduce every row (`unit:field-format-parity`). `--write` writes the file; without it the
 * committed file is compared and the exit code is 1 when it is stale.
 *
 * Numbers are JSON numbers; non-finite values are the strings "NaN", "Infinity" and "-Infinity",
 * and a missing value is null. Every input is seeded, so a fresh run is byte-identical.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLIENT_ROOT, registerClientHooks, type Unit } from './engine-fixtures.ts';

export const FIELD_FIXTURE = join(
  CLIENT_ROOT,
  '..',
  'api',
  'fixtures',
  'field-config',
  'format.json',
);

interface FieldFormat {
  unit: Unit;
  decimals: number | null;
  noValue: string | null;
}
type FormatField = (v: number | null, f: FieldFormat, missing?: string) => string;

/** mulberry32 (`src/test/random.ts`): a small seeded PRNG. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const UNITS: readonly Unit[] = [
  { kind: 'none' },
  { kind: 'plain' },
  { kind: 'suffix', suffix: 'req/s' },
  { kind: 'bytes' },
  { kind: 'bytes', prefix: 'si', perSecond: true },
  { kind: 'bits', prefix: 'si' },
  { kind: 'bits', prefix: 'iec', perSecond: true },
  { kind: 'percent' },
  { kind: 'percentunit' },
  { kind: 'time', base: 's' },
  { kind: 'time', base: 'ms' },
  { kind: 'time', base: 'ns' },
];
const DECIMALS: readonly (number | null)[] = [null, 0, 1, 2, 5, 10];
const TIME_BASES = ['ns', 'us', 'ms', 's'] as const;

/** A JSON number, or the string of a non-finite one. */
const jsonNum = (v: number | null): number | string | null =>
  v === null || Number.isFinite(v) ? v : String(v);

function rows(formatField: FormatField): unknown[] {
  const r = mulberry32(421);
  const values: number[] = [
    0,
    1,
    0.5,
    2.5,
    1234,
    999.5,
    0.0125,
    -1234,
    1e21,
    1e-13,
    Infinity,
    -Infinity,
  ];
  while (values.length < 170) {
    const mag = 10 ** (-10 + 30 * r());
    const sign = r() < 0.2 ? -1 : 1;
    const digits = 1 + Math.floor(r() * 4);
    values.push(r() < 0.4 ? Number((mag * sign).toPrecision(digits)) : mag * sign);
  }
  const out: unknown[] = [];
  const row = (v: number | null, f: FieldFormat, missing: string): void => {
    out.push({ v: jsonNum(v), ...f, missing, out: formatField(v, f, missing) });
  };
  for (const v of values)
    for (const unit of UNITS)
      for (const decimals of DECIMALS) row(v, { unit, decimals, noValue: null }, '—');
  // The zero time with fixed digits (T27-006, T28-003): `0.00 s`; three digits keep `0 s`.
  for (const base of TIME_BASES)
    for (const decimals of [null, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      for (const v of [0, -0])
        row(v, { unit: { kind: 'time', base }, decimals, noValue: null }, '—');
  // A missing value: the field's no-value text, else the surface's.
  for (const v of [null, NaN])
    for (const noValue of [null, 'n/a', ''])
      for (const missing of ['—', 'no value', 'no data'])
        row(v, { unit: { kind: 'none' }, decimals: 2, noValue }, missing);
  return out;
}

const json = (v: unknown[]): string => `[\n${v.map((x) => JSON.stringify(x)).join(',\n')}\n]\n`;

/** The fixture's JSON text from the current sources. */
export async function fieldConfigFixture(): Promise<string> {
  const mod = (await import(pathToFileURL(join(CLIENT_ROOT, 'src', 'vis', 'fields.ts')).href)) as {
    formatField: FormatField;
  };
  return json(rows(mod.formatField));
}

export async function main(argv: readonly string[]): Promise<number> {
  registerClientHooks();
  const text = await fieldConfigFixture();
  if (argv.includes('--write')) {
    writeFileSync(FIELD_FIXTURE, text);
    return 0;
  }
  let committed = '';
  try {
    committed = readFileSync(FIELD_FIXTURE, 'utf8');
  } catch {
    committed = '';
  }
  if (committed === text) return 0;
  console.error(
    'error[field-config-fixtures] api/fixtures/field-config/format.json is stale: run `npm run field-config-fixtures -- --write`',
  );
  return 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
