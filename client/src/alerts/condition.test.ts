import { describe, expect, it } from 'vitest';
import { conditionChip, previewThresholds, severityState } from './condition';
import type { DraftCondition } from './draft';

const base: DraftCondition = {
  type: 'threshold',
  ref: 'C',
  op: 'above',
  value: '0.02',
  low: '',
  high: '',
  by: '',
  byMode: 'absolute',
  over: '10m',
  objective: '',
  windows: [],
};

describe('thresholds (#528 §3.3, ALR-100)', () => {
  it('maps severities to states', () => {
    expect(['SEV1', 'SEV2', 'SEV3', 'SEV4'].map((s) => severityState(s as 'SEV1'))).toEqual([
      'failing',
      'degraded',
      'degraded',
      'watch',
    ]);
  });

  it('draws one line for a threshold', () => {
    expect(conditionChip(base, 'SEV1', '5m')).toBe('⚠ SEV1 > 0.02 · 5m');
    expect(previewThresholds(base, 'SEV1', '5m')).toEqual([
      { value: 0.02, state: 'failing', label: '⚠ SEV1 > 0.02 · 5m' },
    ]);
    expect(conditionChip({ ...base, op: 'below', value: '3' }, 'SEV4', '0')).toBe('⚠ SEV4 < 3');
  });

  it('draws two lines for a range', () => {
    const lines = previewThresholds(
      { ...base, type: 'range', op: 'inside', low: '1', high: '5' },
      'SEV2',
      '5m',
    );
    expect(lines?.map((l) => [l.value, l.state])).toEqual([
      [1, 'degraded'],
      [5, 'degraded'],
    ]);
  });

  it('draws none for change and no data, nor for an unread number', () => {
    expect(previewThresholds({ ...base, type: 'change', by: '5' }, 'SEV2', '5m')).toBeUndefined();
    expect(previewThresholds({ ...base, type: 'noData' }, 'SEV2', '5m')).toBeUndefined();
    expect(previewThresholds({ ...base, value: 'x' }, 'SEV2', '5m')).toBeUndefined();
  });
});
