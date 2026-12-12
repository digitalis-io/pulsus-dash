import { describe, expect, it } from 'vitest';
import { readRuleListParams, writeRuleListParams } from './useRuleListParams';

describe('rule list params (#529 §3.5)', () => {
  it('reads the filter keys, drops invalid values and writes the canonical search', () => {
    const p = readRuleListParams([
      ['board', 'co-60'],
      ['team', 'Bad!'],
      ['folder', 'ops'],
      ['kind', 'anomaly'],
      ['severity', 'SEV1'],
    ]);
    expect(p).toEqual({
      q: '',
      link: 'all',
      board: 'co-60',
      team: '',
      folder: 'ops',
      kind: 'all',
      severity: 'SEV1',
      state: 'all',
    });
    const written = writeRuleListParams([], p);
    expect(new URLSearchParams(written.map(([k, v]) => [k, v])).toString()).toBe(
      'board=co-60&folder=ops&severity=SEV1',
    );
    expect(readRuleListParams(written)).toEqual(p);
    const full = {
      q: 'up',
      link: 'linked',
      board: 'b',
      team: 't',
      folder: 'f',
      kind: 'absence',
      severity: 'SEV4',
      state: 'firing',
    } as const;
    expect(readRuleListParams(writeRuleListParams([['from', 'now-1h']], full))).toEqual(full);
    expect(writeRuleListParams([['from', 'now-1h']], full).map(([k]) => k)).toEqual([
      'board',
      'folder',
      'from',
      'kind',
      'link',
      'q',
      'severity',
      'state',
      'team',
    ]);
  });
});
