/** The condition chip of every condition type (ALR-092, #526 §4.3). */
import { describe, expect, it } from 'vitest';
import { formatValue } from '../i18n/format';
import { ruleChip } from './ruleChip';

const seconds = (v: number): string => formatValue(v, { kind: 'time', base: 's' });
const plain = (v: number): string => formatValue(v, { kind: 'none' });

describe('rule chip', () => {
  it('names the severity, operator, value and for', () => {
    expect(ruleChip({ type: 'threshold', op: 'above', value: 1.5 }, 'SEV2', '5m', seconds)).toBe(
      '⚠ SEV2 > 1.5 s · 5m',
    );
    expect(ruleChip({ type: 'threshold', op: 'below', value: 1.5 }, 'SEV2', '5m', seconds)).toBe(
      '⚠ SEV2 < 1.5 s · 5m',
    );
    expect(
      ruleChip({ type: 'range', op: 'inside', low: 400, high: 1600 }, 'SEV3', '10m', plain),
    ).toBe('⚠ SEV3 inside 400–1.6k · 10m');
    expect(
      ruleChip({ type: 'range', op: 'outside', low: 400, high: 1600 }, 'SEV3', '10m', plain),
    ).toBe('⚠ SEV3 outside 400–1.6k · 10m');
    expect(
      ruleChip(
        { type: 'change', op: 'increase', by: 10, byMode: 'percent', over: '15m' },
        'SEV2',
        '5m',
        plain,
      ),
    ).toBe('⚠ SEV2 increase 10% over 15m · 5m');
    expect(
      ruleChip(
        { type: 'change', op: 'decrease', by: 2, byMode: 'absolute', over: '15m' },
        'SEV2',
        '5m',
        seconds,
      ),
    ).toBe('⚠ SEV2 decrease 2 s over 15m · 5m');
    expect(ruleChip({ type: 'noData', over: '10m' }, 'SEV2', '0', plain)).toBe(
      '⚠ SEV2 no data for 10m',
    );
    expect(ruleChip({ type: 'anomaly', minScore: 3 }, 'SEV1', '5m', plain)).toBe('⚠ SEV1 anomaly');
  });

  it('omits for when it is 0', () => {
    for (const f of ['0', '0s', '0m', '']) {
      expect(ruleChip({ type: 'threshold', op: 'above', value: 2 }, 'SEV4', f, plain)).toBe(
        '⚠ SEV4 > 2',
      );
    }
  });

  it('chip burn', () => {
    const c = {
      type: 'sloBurn',
      ref: 'C',
      objective: 99.9,
      windows: [
        { long: '1h', short: '5m', factor: 14.4 },
        { long: '6h', short: '30m', factor: 6 },
      ],
    };
    expect(ruleChip(c, 'SEV1', '5m', plain)).toBe('⚠ SEV1 burn 14.4× 1h/5m, 6× 6h/30m · 5m');
    expect(ruleChip(c, 'SEV1', '0', plain)).toBe('⚠ SEV1 burn 14.4× 1h/5m, 6× 6h/30m');
  });
});
