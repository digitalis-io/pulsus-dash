/// <reference types="node" />
/** The server's refusals on the fields they are about (#764 §4.5). */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { errorText, mapErrors } from './errors';

const at = [1, 0];
const field = (pointer: string, messageKey = 'policy.matcher.regex', place = at) =>
  mapErrors([{ pointer, messageKey }], place)[0]?.field;

describe('errors map (#764 §4.5)', () => {
  it('puts a refusal inside the pending route on its field, a draft’s too', () => {
    expect(field('/routes/1/routes/0/matchers/2/value')).toBe('matchers/2/value');
    expect(field('/policy/routes/1/routes/0/matchers/2/name')).toBe('matchers/2/name');
    expect(field('/routes/1/routes/0/matchers/3')).toBe('matchers/3/value');
    expect(field('/routes/1/routes/0/groupBy/1', 'policy.group_by.invalid')).toBe('groupBy');
    expect(field('/routes/1/routes/0/groupWait', 'policy.duration.invalid')).toBe('groupWait');
    expect(field('/routes/1/routes/0/receiver', 'policy.receiver.unknown')).toBe('receiver');
    expect(field('/routes/1/routes/0', 'policy.owner_of_origin.needs_incident')).toBe('groupBy');
    expect(field('/policy/repeatInterval', 'policy.duration.range', [])).toBe('repeatInterval');
  });

  it('leaves any other for the summary', () => {
    for (const p of [
      '',
      '/policy',
      '/routes/1/routes/0/routes/0/receiver',
      '/routes/1/receiver',
      '/routes/1/routes/01/receiver',
      '/inhibitRules/0/name',
    ]) {
      expect(field(p, 'policy.limits.routes'), p).toBeNull();
    }
    expect(field('/routes/0/receiver', 'policy.receiver.unknown', [])).toBeNull();
  });

  it('says which route a refusal elsewhere is about', () => {
    const where = (p: string) =>
      mapErrors([{ pointer: p, messageKey: 'policy.receiver.unknown' }], at)[0]?.where;
    expect(where('/policy/routes/2/routes/0/receiver')).toBe('Route 3.1');
    expect(where('/routes/1/routes/0/routes/4/receiver')).toBe('Route 2.1.5');
    expect(where('/receiver')).toBe('Alerts that match no route below go to');
    expect(where('/routes/1/routes/0/receiver')).toBe('');
    expect(where('')).toBe('');
  });

  it('gives the line of an imported file', () => {
    const pointer = '/routes/2/receiver';
    const [e] = mapErrors([{ pointer, messageKey: 'policy.receiver.unknown', line: 12 }], []);
    expect(e?.where).toBe('Line 12, Route 3');
    expect(
      mapErrors([{ pointer: '', messageKey: 'policy.import.yaml', line: 4 }], [])[0],
    ).toMatchObject({ where: 'Line 4', field: null });
  });

  it('names a muting rule, not the root, for what is wrong in it (part B review r2 #1)', () => {
    const where = (pointer: string, line?: number) =>
      mapErrors(
        [{ pointer, messageKey: 'policy.import.matcher', ...(line ? { line } : {}) }],
        [-1],
      )[0]?.where;
    expect(where('/inhibitRules/1/sourceMatchers/0', 40)).toBe('Line 40, Muting rule 2');
    expect(where('/inhibitRules', 40)).toBe('Line 40');
    expect(where('/groupBy', 3)).toBe('Line 3, Alerts that match no route below go to');
    expect(where('/routes/0/receiver', 3)).toBe('Line 3, Route 1');
  });

  it('has a text for every key the server sends', () => {
    const dir = join(import.meta.dirname, '../../../../server/internal/alerting/policy');
    const keys = new Set(
      readdirSync(dir)
        .filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'))
        .flatMap((f) => [...readFileSync(join(dir, f), 'utf8').matchAll(/"(policy\.[a-z_.]+)"/g)])
        .map((x) => x[1] ?? ''),
    );
    expect(keys.size).toBeGreaterThan(20);
    // Only a file can have these: they are shown with their key, and the line.
    const other = [...keys].filter((k) => errorText(k).includes(k)).sort();
    expect(other).toEqual([
      'policy.inhibit.equal',
      'policy.inhibit.name',
      'policy.limits.inhibit',
      'policy.limits.regex_total',
      'policy.limits.size',
      'policy.root.invalid',
      'policy.schema.invalid',
    ]);
    expect(errorText('policy.new')).toBe('Not valid (policy.new).');
  });
});
