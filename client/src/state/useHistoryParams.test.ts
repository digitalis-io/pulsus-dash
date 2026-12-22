import { describe, expect, it } from 'vitest';
import { NO_HISTORY_FILTER, readHistoryParams, writeHistoryParams } from './useHistoryParams';

describe('the history keys (#792 §3.5)', () => {
  it('read and write every filter, in canonical order, beside what is not theirs', () => {
    const p = {
      state: 'interrupted',
      severity: 'SEV1',
      rule: 'checkout-p99',
      labels: ['env=prod', 'pod!=a=b'],
      q: 'p99 é',
    } as const;
    const pairs = writeHistoryParams([['tz', 'UTC']], p);
    expect(pairs.map(([k]) => k)).toEqual([
      'label',
      'label',
      'q',
      'rule',
      'severity',
      'state',
      'tz',
    ]);
    expect(readHistoryParams(pairs)).toEqual(p);
    expect(writeHistoryParams(pairs, NO_HISTORY_FILTER)).toEqual([['tz', 'UTC']]);
  });

  it('read what is not a value as none', () => {
    const pairs = [
      ['state', 'over'],
      ['severity', 'SEV9'],
      ['rule', 'Not A Uid'],
      ['label', 'env'],
      ['label', '=prod'],
      ['label', '!=x'],
    ] as const;
    expect(readHistoryParams(pairs)).toEqual(NO_HISTORY_FILTER);
    expect(readHistoryParams([['q', 'a'.repeat(140)]]).q).toHaveLength(100);
  });
});
