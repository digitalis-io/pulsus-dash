/**
 * unit:field-config (#421; T28-001, T28-002, T28-003, T28-006, T22-017): the field resolver's
 * precedence, matchers and display names; unit:number-format's field cases (T28-003, VL-012):
 * `formatField` with decimals and the no-value text; and the portable regex corpus (T28-002):
 * the same validity as the server and full matches on normalised names.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PanelVis } from '../api/types';
import {
  formatField,
  formatOf,
  normaliseName,
  overrideMatchCounts,
  portableRegexIssue,
  resolveFields,
  type FieldFormat,
  type FieldInfo,
} from './fields';
import { compileRegex, fullMatch } from './regexVm';

const info = (key: string, o: Partial<FieldInfo> = {}): FieldInfo => ({
  key,
  shownName: key,
  labelText: key,
  labels: {},
  type: 'number',
  source: { ref: 'A', rateApplied: false },
  ...o,
});

type Override = NonNullable<NonNullable<PanelVis['fields']>['overrides']>[number];
const line = (overrides: Override[], o: Partial<PanelVis> = {}): PanelVis => ({
  kind: 'line',
  ...o,
  fields: { ...o.fields, overrides },
});

/** Whether a regex override with `pattern` selects a field shown as `name`. */
const selects = (pattern: string, name: string): boolean =>
  resolveFields(line([{ match: { by: 'regex', pattern }, set: { decimals: 1 } }]), 'line', [
    info('k', { shownName: name }),
  ])[0]?.matchedBy.length === 1;

describe('unit:field-config', () => {
  it('F1 precedence: an override replaces the panel unit on the fields it selects', () => {
    const r = resolveFields(
      line([{ match: { by: 'name', name: 'rx' }, set: { unit: { id: 'bits' } } }], {
        unit: { id: 'bytes' },
      }),
      'line',
      [info('rx'), info('tx')],
    );
    expect(r.map((f) => f.unit)).toEqual([{ kind: 'bits', prefix: 'si' }, { kind: 'bytes' }]);
  });

  it('F1 later wins, per property', () => {
    const vis = line(
      [
        { match: { by: 'regex', pattern: '^rx.*' }, set: { unit: { id: 'bits' }, decimals: 1 } },
        { match: { by: 'name', name: 'rx0' }, set: { decimals: 3 } },
      ],
      { unit: { id: 'bytes' } },
    );
    const fields = [info('rx0'), info('rx1'), info('tx0')];
    const r = resolveFields(vis, 'line', fields);
    expect(r.map((f) => [f.unit.kind, f.decimals, f.matchedBy])).toEqual([
      ['bits', 3, [0, 1]],
      ['bits', 1, [0]],
      ['bytes', null, []],
    ]);
    expect(overrideMatchCounts(vis, fields)).toEqual([2, 1]);
  });

  it('F1 regex is a full match', () => {
    expect(['p95', 'p99', 'p950'].map((n) => selects('^p9[59]$', n))).toEqual([true, true, false]);
    expect(selects('p9', 'p95')).toBe(false);
    expect(['rx', 'rxtx'].map((n) => selects('rx|tx', n))).toEqual([true, false]);
  });

  it('F1 type', () => {
    const r = resolveFields(
      line([{ match: { by: 'type', type: 'string' }, set: { decimals: 2 } }]),
      'line',
      [info('n'), info('s', { type: 'string' })],
    );
    expect(r.map((f) => f.decimals)).toEqual([null, 2]);
  });

  it('F1 rated per field: each field by its own ref (T22-017)', () => {
    const vis = line([{ match: { by: 'query', ref: 'B' }, set: { unit: { id: 'bytes' } } }]);
    const a = (rated: boolean): FieldInfo =>
      info('a', { source: { ref: 'A', rateApplied: rated } });
    const b = (rated: boolean): FieldInfo =>
      info('b', { source: { ref: 'B', rateApplied: rated } });
    expect(resolveFields(vis, 'line', [a(true), b(false)]).map((f) => f.unit)).toEqual([
      { kind: 'suffix', suffix: '/s' },
      { kind: 'bytes' },
    ]);
    expect(resolveFields(vis, 'line', [a(false), b(true)]).map((f) => f.unit)).toEqual([
      { kind: 'none' },
      { kind: 'bytes', perSecond: true },
    ]);
  });

  it('F1 defaults, then overrides; a stat starts from options.min and max', () => {
    const vis: PanelVis = {
      kind: 'stat',
      options: { min: 0, max: 100 },
      fields: {
        defaults: { decimals: 2, noValue: 'n/a' },
        overrides: [{ match: { by: 'name', name: 'k2' }, set: { decimals: 0, max: 50 } }],
      },
    };
    const r = resolveFields(vis, 'stat', [info('k1'), info('k2')]);
    expect(r.map((f) => [f.decimals, f.noValue, f.min, f.max])).toEqual([
      [2, 'n/a', 0, 100],
      [0, 'n/a', 0, 50],
    ]);
  });

  it('F1 display name: a template on the labels; matching never reads it (no cycle)', () => {
    const vis = line([
      { match: { by: 'name', name: 'rx0' }, set: { displayName: '{{iface}} in' } },
      { match: { by: 'name', name: 'eth0 in' }, set: { decimals: 2 } },
    ]);
    const fields = [info('rx0', { labels: { iface: 'eth0' } })];
    const r = resolveFields(vis, 'line', fields);
    expect(r[0]?.displayName).toBe('eth0 in');
    expect(r[0]?.decimals).toBeNull();
    expect(overrideMatchCounts(vis, fields)).toEqual([1, 0]);
  });

  it('F1 name matches the label text; a pattern that does not compile matches nothing', () => {
    const vis = line(
      [
        { match: { by: 'name', name: 'up{job="a"}' }, set: { decimals: 1 } },
        { match: { by: 'regex', pattern: '(' }, set: { decimals: 2 } },
      ],
      { legendFormat: '{{job}}' },
    );
    const fields = [
      info('k1', {
        shownName: 'a',
        labelText: 'up{job="a"}',
        labels: { __name__: 'up', job: 'a' },
      }),
    ];
    expect(() => resolveFields(vis, 'line', fields)).not.toThrow();
    expect(resolveFields(vis, 'line', fields)[0]?.decimals).toBe(1);
    expect(overrideMatchCounts(vis, fields)).toEqual([1, 0]);
  });

  it('names are normalised: line terminators read as spaces', () => {
    expect(normaliseName('a\nb\rc d e')).toBe('a b c d e');
    expect(selects('a b', 'a\nb')).toBe(true);
  });
});

const F = (unit: FieldFormat['unit'], decimals: number | null, noValue: string | null = null) => ({
  unit,
  decimals,
  noValue,
});
const NONE = { kind: 'none' } as const;

describe('unit:number-format (field formats)', () => {
  it('F2 decimals: fixed fraction digits after the unit scaling', () => {
    expect(formatField(1234, F(NONE, 2))).toBe('1.23k');
    expect(formatField(0.5, F(NONE, 2))).toBe('0.50');
    expect(formatField(1234, F({ kind: 'bytes', prefix: 'si' }, 2))).toBe('1.23 kB');
    expect(formatField(2.5, F(NONE, 0))).toBe('3');
    expect(formatField(1234, F(NONE, null))).toBe('1.23k');
  });

  it('F2 noValue: a missing value reads the field text, else the surface text', () => {
    expect(formatField(null, F(NONE, null, 'n/a'))).toBe('n/a');
    expect(formatField(NaN, F(NONE, null, 'n/a'))).toBe('n/a');
    expect(formatField(null, F(NONE, null))).toBe('—');
    expect(formatField(NaN, F(NONE, null), 'no value')).toBe('no value');
  });

  it('formatOf: a key without a format is the panel unit at three digits', () => {
    const formats = { k: F({ kind: 'bits', prefix: 'si' }, 2) };
    expect(formatOf(formats, 'k', NONE)).toEqual(formats.k);
    expect(formatOf(formats, 'j', { kind: 'bytes' })).toEqual(F({ kind: 'bytes' }, null));
    expect(formatOf(undefined, 'j', NONE)).toEqual(F(NONE, null));
  });
});

interface RegexRow {
  pattern: string;
  valid: boolean;
  matches: string[];
  misses: string[];
}
const REGEX = join(process.cwd(), '..', 'api', 'fixtures', 'field-config', 'regex.json');

describe('unit:field-config regex corpus (T28-002)', () => {
  const rows = JSON.parse(readFileSync(REGEX, 'utf8')) as RegexRow[];

  it('holds the refused and the valid patterns', () => {
    expect(rows.filter((r) => !r.valid).length).toBeGreaterThanOrEqual(20);
    expect(rows.filter((r) => r.valid).length).toBeGreaterThanOrEqual(13);
  });

  it.each(rows.map((r) => [r.pattern, r] as const))('%j', (_p, r) => {
    expect(portableRegexIssue(r.pattern)).toBe(!r.valid);
    if (!r.valid) return;
    const prog = compileRegex(r.pattern);
    expect(prog).not.toBeNull();
    if (prog === null) return;
    for (const n of r.matches) expect(fullMatch(prog, normaliseName(n)), n).toBe(true);
    for (const n of r.misses) expect(fullMatch(prog, normaliseName(n)), n).toBe(false);
    for (const n of r.matches) expect(selects(r.pattern, n), n).toBe(true);
  });
});
