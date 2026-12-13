/** The value axis as drawn, both ways (#673 §3.4; VIZ-059): positions, snapping and key steps. */
import { describe, expect, it } from 'vitest';
import { summaryOf } from '../test/backtestKit';
import { LINEAR } from '../vis/axes';
import { snap, stepValue, valueToY, yToValue } from './valueY';

describe('valueY (#673 §3.4)', () => {
  it('valueY', () => {
    const lin = summaryOf(0, 3);
    expect(valueToY(1.5, lin, LINEAR)).toBe(110);
    expect(valueToY(0, lin, LINEAR)).toBe(210);
    expect(valueToY(3, lin, LINEAR)).toBe(10);
    for (const v of [0.1, 1.234, 2.9]) {
      expect(yToValue(valueToY(v, lin, LINEAR) ?? NaN, lin, LINEAR)).toBeCloseTo(v, 9);
    }
    expect(valueToY(3.5, lin, LINEAR)).toBeNull();
    expect(valueToY(-1, lin, LINEAR)).toBeNull();
    expect(yToValue(0, lin, LINEAR)).toBe(3);
    expect(yToValue(500, lin, LINEAR)).toBe(0);

    const log = summaryOf(1, 1000);
    const l10 = { kind: 'log', base: 10 } as const;
    expect(valueToY(10, log, l10)).toBeCloseTo(10 + (200 * 2) / 3, 9);
    for (const v of [2, 31.6, 999]) {
      expect(yToValue(valueToY(v, log, l10) ?? NaN, log, l10)).toBeCloseTo(v, 9);
    }
    expect(valueToY(0, log, l10)).toBeNull();

    expect(snap(1.8034, 3)).toBe(1.8);
    expect(snap(51.234, 123)).toBe(51);
    expect(stepValue(1.5, 3, 1, false)).toBe(1.53);
    expect(stepValue(1.5, 3, 1, true)).toBe(1.8);
    expect(stepValue(0.369, 0.37, 1, false, 0, 0.37)).toBe(0.37);
    expect(stepValue(0, 0.37, -1, false, 0, 0.37)).toBe(0);
  });
});
