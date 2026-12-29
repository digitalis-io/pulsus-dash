import { describe, expect, it } from 'vitest';
import { formatValue, type Unit } from '../i18n/format';
import {
  crossed,
  displayText,
  nextStep,
  percentAt,
  percentOf,
  stateOf,
  stepsInForce,
  thresholdLines,
  type Thresholds,
  type ThresholdStep,
} from './thresholds';

type Sv = ThresholdStep['state'];
const step = (state: Sv, value: number, label = ''): ThresholdStep => ({ value, state, label });

// Plan #64 Part B Appendix B.4: A, B, D and R.
const A: Thresholds = {
  direction: 'above',
  steps: [step('watch', 1.5), step('degraded', 2.5), step('failing', 4)],
};
const B: Thresholds = { direction: 'below', steps: [step('degraded', 99.5), step('failing', 95)] };
const D: Thresholds = { direction: 'above', steps: [step('degraded', 2), step('degraded', 3)] };
const R: Thresholds = {
  direction: 'above',
  steps: [step('failing', 4), step('watch', 1.5), step('degraded', 2.5)],
};

const s = (x: ThresholdStep | null): string | null =>
  x === null ? null : `${x.state} ${String(x.value)}`;

describe('unit:thresholds', () => {
  it.each<[string, Thresholds | null, number | null, string | null, string | null, string | null]>([
    ['T1', A, 1, null, 'ok', 'watch 1.5'],
    ['T2', A, 1.5, 'watch 1.5', 'watch', 'degraded 2.5'],
    ['T3', A, 3, 'degraded 2.5', 'degraded', 'failing 4'],
    ['T4', A, 4, 'failing 4', 'failing', null],
    ['T5', A, Infinity, 'failing 4', 'failing', null],
    ['T6', A, NaN, null, 'unknown', 'watch 1.5'],
    ['T7', A, null, null, 'unknown', 'watch 1.5'],
    ['T8', null, 3, null, null, null],
    ['T9', B, 99.9, null, 'ok', 'degraded 99.5'],
    ['T10', B, 96.1, 'degraded 99.5', 'degraded', 'failing 95'],
    ['T11', B, 95, 'failing 95', 'failing', null],
    ['T12', B, NaN, null, 'unknown', 'degraded 99.5'],
    ['T13', D, 3.5, 'degraded 3', 'degraded', null],
    ['T14', R, 3, 'degraded 2.5', 'degraded', 'failing 4'],
  ])('crossed and stateOf %s', (_id, t, v, wantCrossed, wantState, wantNext) => {
    expect(stateOf(t, v)).toBe(wantState);
    if (t === null) return;
    expect(s(crossed(t, v ?? NaN))).toBe(wantCrossed);
    expect(s(nextStep(t, v))).toBe(wantNext);
  });

  it('displayText', () => {
    const u: Unit = { kind: 'time', base: 's' };
    const above: Thresholds = { direction: 'above', steps: [step('watch', 1.5)] };
    const below: Thresholds = { direction: 'below', steps: [step('watch', 1.5)] };
    const fmt = formatValue(1.5, u);
    expect(displayText(above, step('watch', 1.5, ''), u)).toBe(`≥ ${fmt}`);
    expect(displayText(below, step('watch', 1.5, ''), u)).toBe(`≤ ${fmt}`);
    expect(displayText(below, step('watch', 1.5, '  '), u)).toBe(`≤ ${fmt}`);
    expect(displayText(above, step('watch', 1.5, 'SLO'), u)).toBe('SLO');
  });

  it('thresholdLines skips non-finite, keeps order', () => {
    const u: Unit = { kind: 'none' };
    const t: Thresholds = {
      direction: 'above',
      steps: [step('watch', 2), step('degraded', NaN), step('failing', 1, 'Cap')],
    };
    expect(thresholdLines(t, u)).toEqual([
      { value: 2, state: 'watch', label: displayText(t, step('watch', 2), u) },
      { value: 1, state: 'failing', label: 'Cap' },
    ]);
    expect(thresholdLines(null, u)).toEqual([]);
  });
});

// VIZ-140, T28-003 (#422 part D): what is in force of a panel's thresholds, and of a field's own.
describe('unit:steps-in-force', () => {
  type Vis = Parameters<typeof stepsInForce>[0];
  type Field = NonNullable<Parameters<typeof stepsInForce>[1]>;
  const percent = (value: number, direction: 'above' | 'below' = 'above'): Thresholds => ({
    direction,
    mode: 'percent',
    steps: [step('failing', value)],
  });
  const vis = (more: Partial<Vis> = {}): Vis => ({
    kind: 'gauge',
    thresholds: percent(80),
    ...more,
  });
  const field = (more: Partial<Field> = {}): Field => ({
    unit: { kind: 'none' },
    min: null,
    max: null,
    ...more,
  });
  const at = (t: Thresholds | null): number[] | null => t?.steps.map((x) => x.value) ?? null;

  it('percent is of the panel’s limits, and comes out as values without a mode', () => {
    const t = stepsInForce(vis({ options: { min: 0, max: 500 } }));
    expect(t).toEqual({ direction: 'above', steps: [step('failing', 400)] });
    expect([stateOf(t, 400), stateOf(t, 399.9)]).toEqual(['failing', 'ok']);
  });

  it('a field’s own limits go before the panel’s, each by itself', () => {
    const v = vis({ options: { min: 0, max: 500 } });
    expect(at(stepsInForce(v, field({ max: 1000 })))).toEqual([800]);
    expect(at(stepsInForce(v, field({ min: 100 })))).toEqual([420]);
    expect(at(stepsInForce(v, field()))).toEqual([400]);
  });

  it('a missing limit is the unit’s, and without one nothing is in force', () => {
    const unit = (id: 'percent' | 'percentUnit' | 'bytes') => vis({ unit: { id } });
    expect(at(stepsInForce(unit('percentUnit')))).toEqual([0.8]);
    expect(at(stepsInForce(unit('percent')))).toEqual([80]);
    expect(stepsInForce(unit('bytes'))).toBeNull();
    expect(stepsInForce(vis())).toBeNull();
    expect(at(stepsInForce(vis({ unit: { id: 'percent' }, options: { max: 50 } })))).toEqual([40]);
    expect(stepsInForce(vis({ options: { max: 500 } }))).toBeNull();
    expect(percentOf(vis())).toBe('limits');
  });

  it('min that isn’t below max: nothing in force', () => {
    const v = vis({ options: { max: 500 } });
    expect(stepsInForce(v, field({ min: 600 }))).toBeNull();
    expect(stepsInForce(v, field({ min: 500 }))).toBeNull();
    expect(percentOf(v, field({ min: 600 }))).toBe('order');
  });

  it('thresholds of its own replace the panel’s whole, in its unit', () => {
    const v = vis({ unit: { id: 'bytes' }, thresholds: A });
    const own = { direction: 'below' as const, steps: [step('watch', 3)] };
    const s = { kind: 'time', base: 's' } as const;
    expect(stepsInForce(v, field({ unit: s, thresholds: own }))).toEqual(own);
    // The panel's aren't about a tile of another unit; a stat judges it as it always did.
    expect(stepsInForce(v, field({ unit: s }))).toBeNull();
    expect(stepsInForce({ ...v, kind: 'stat' }, field({ unit: s }))).toEqual(A);
    // Its own percent is of its own limits, never of the panel's in another unit.
    const p = percent(50);
    const w = vis({ unit: { id: 'bytes' }, options: { min: 0, max: 500 } });
    expect(stepsInForce(w, field({ unit: s, thresholds: p }))).toBeNull();
    expect(at(stepsInForce(w, field({ unit: s, thresholds: p, min: 0, max: 10 })))).toEqual([5]);
    // And so is the panel's percent, which has no unit.
    expect(at(stepsInForce(w, field({ unit: s, min: 0, max: 10 })))).toEqual([8]);
  });

  it('the rate of its query changes no unit (T22-017)', () => {
    const v = vis({ unit: { id: 'bytes' }, thresholds: A });
    const rate = { kind: 'bytes', perSecond: true } as const;
    expect(stepsInForce(v, field({ unit: rate }), true)).toEqual(A);
    expect(stepsInForce(v, field({ unit: rate }))).toBeNull();
  });

  it.each([
    [0, 1, (p: number) => Number(`${String(p)}e-2`)],
    [0, 100, (p: number) => p],
    [0, 200, (p: number) => 2 * p],
    [0, 500, (p: number) => 5 * p],
    [-50, 50, (p: number) => p - 50],
  ] as const)('every whole percent of %d to %d is at its own value', (min, max, value) => {
    for (let p = 0; p <= 100; p++)
      for (const direction of ['above', 'below'] as const) {
        const t = stepsInForce(vis({ thresholds: percent(p, direction), options: { min, max } }));
        expect(at(t), String(p)).toEqual([value(p)]);
        expect(stateOf(t, value(p)), String(p)).toBe('failing');
      }
  });

  it('99.9 % of 0 to 1 is 0.999, not a little over it', () => {
    expect(percentAt(99.9, 0, 1)).toBe(0.999);
    expect(percentAt(49.1, -50, 50)).toBe(-0.9);
  });
});
