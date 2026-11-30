/** unit:state-runs (T21-011): the value-mapping subset, first match wins; F7's import rule. */
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ValueMapping } from '../engine/api';
import { importSpecialMapping, matchMapping } from './valueMappings';

const M: readonly ValueMapping[] = [
  { match: { kind: 'value', value: 1 }, text: 'up', colour: { role: 'state', state: 'ok' } },
  { match: { kind: 'range', from: 0, to: 10 }, text: 'low', colour: { role: 'series', index: 1 } },
  { match: { kind: 'value', value: 0 }, text: 'down', colour: { role: 'state', state: 'failing' } },
  { match: { kind: 'nan' }, text: 'offline', colour: { role: 'state', state: 'unknown' } },
];

describe('valueMappings', () => {
  it('the first match wins; a range is from <= v < to; nan matches null and NaN', () => {
    expect(matchMapping(M, 1)).toBe(0);
    expect(matchMapping(M, 0)).toBe(1);
    expect(matchMapping(M, 9.99)).toBe(1);
    expect(matchMapping(M, 10)).toBeNull();
    expect(matchMapping(M, null)).toBe(3);
    expect(matchMapping(M, NaN)).toBe(3);
    expect(matchMapping([], 1)).toBeNull();
  });

  it('F7 an imported green null mapping is stored as Unknown, with the report note', () => {
    const f = JSON.parse(
      readFileSync(
        join(process.cwd(), '..', 'api', 'fixtures', 'board-spec', 'import-null-mapping.json'),
        'utf8',
      ),
    ) as { imported: ValueMapping; reportNote: string };
    const r = importSpecialMapping('null', 'offline', { role: 'state', state: 'ok' });
    expect(r.mapping).toEqual(f.imported);
    expect(r.note).toBe(f.reportNote);
    // Booleans arrive as 1 and 0 and match `value`.
    expect(importSpecialMapping('true', 'yes', { role: 'series', index: 2 }).mapping.match).toEqual(
      {
        kind: 'value',
        value: 1,
      },
    );
  });
});
