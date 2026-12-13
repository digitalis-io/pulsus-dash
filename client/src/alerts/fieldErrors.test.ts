/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { emptyDraft, type RuleDraft } from './draft';
import { errorMessage, errorTarget } from './fieldErrors';

const d: RuleDraft = {
  ...emptyDraft('demo', 'demo', ''),
  labels: [
    { name: 'team', value: 'a', fixed: false },
    { name: 'a/b', value: 'x', fixed: false },
  ],
};

describe('error targets (#528 §4.4, ALR-099)', () => {
  it('maps pointers to their targets', () => {
    expect(errorTarget('/title', d)).toEqual({ kind: 'field', field: 'title' });
    expect(errorTarget('/interval', d)).toEqual({ kind: 'field', field: 'interval' });
    expect(errorTarget('/noData', d)).toEqual({ kind: 'field', field: 'noData' });
    expect(errorTarget('/tenant', d)).toEqual({ kind: 'tenant' });
    expect(errorTarget('/queries/1/text', d)).toEqual({ kind: 'query', index: 1 });
    expect(errorTarget('/queries', d)).toEqual({ kind: 'queries' });
    expect(errorTarget('/condition/value', d)).toEqual({ kind: 'condition', field: 'value' });
    expect(errorTarget('/condition', d)).toEqual({ kind: 'conditionCard' });
    expect(errorTarget('/condition/objective', d)).toEqual({
      kind: 'condition',
      field: 'objective',
    });
    expect(errorTarget('/condition/windows', d)).toEqual({ kind: 'condition', field: 'windows' });
    expect(errorTarget('/condition/windows/1/factor', d)).toEqual({
      kind: 'condition',
      field: 'windows.1.factor',
    });
    expect(errorTarget('/condition/windows/0', d)).toEqual({
      kind: 'condition',
      field: 'windows.0.long',
    });
    expect(errorTarget('/labels/team', d)).toEqual({ kind: 'row', list: 'labels', row: 0 });
    expect(errorTarget('/labels/a~1b', d)).toEqual({ kind: 'row', list: 'labels', row: 1 });
    expect(errorTarget('/labels/@1', d)).toEqual({ kind: 'row', list: 'labels', row: 1 });
    expect(errorTarget('/annotations/@0', d)).toEqual({ kind: 'row', list: 'annotations', row: 0 });
    expect(errorTarget('/labels', d)).toEqual({ kind: 'rows', list: 'labels' });
    expect(errorTarget('/annotations', d)).toEqual({ kind: 'rows', list: 'annotations' });
    expect(errorTarget('/labels/nope', d)).toEqual({ kind: 'rows', list: 'labels' });
    expect(errorTarget('/links/0/refs/0', d)).toEqual({ kind: 'link', index: 0 });
    expect(errorTarget('/links', d)).toEqual({ kind: 'links' });
    for (const p of ['/vars/x', '/varAll/x', '/filters/0/label', '/fanOut/values', '', '/sloRef']) {
      expect(errorTarget(p, d)).toBeNull();
    }
  });

  it('has a message for every key', () => {
    const keys = new Set<string>([
      'alerts.number.required',
      'alerts.number.invalid',
      'alerts.row.nameRequired',
      'alerts.row.duplicate',
      'rule.tenant.unknown',
      'rule.preview.notMetric',
      'rule.preview.stepTooLarge',
      'query.no_window',
      'variable.unrepresentable',
      'range.too_long',
    ]);
    const text = ['invalid.json', 'slo-burn.json']
      .map((f) =>
        readFileSync(join(process.cwd(), '..', 'wire', 'fixtures', 'alert-rule-spec', f), 'utf8'),
      )
      .join('\n');
    for (const m of text.matchAll(/"(rule\.[A-Za-z0-9_.]+)"/g)) keys.add(m[1] ?? '');
    expect(keys.size).toBeGreaterThan(80);
    for (const k of keys) {
      const msg = errorMessage(k);
      expect(msg, k).not.toBe(k);
      expect(msg, k).not.toMatch(/not valid \(/);
    }
    expect(errorMessage('no.such.key')).toBe('This value is not valid (no.such.key)');
  });
});
