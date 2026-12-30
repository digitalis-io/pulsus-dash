/** unit:field-judges (#422; T28-003, T28 §4.2): what the editor says judges a card's fields, and values as percents. */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, FieldProps } from '../api/types';
import { info } from '../test/fieldsSectionKit';
import { inValues, stateOf, type Thresholds } from '../vis/thresholds';
import { inMode, judgesOf, judgesOfAll, percentRange, unsayable } from './fieldJudges';
import { apartFrom } from './fieldsEditor';

type Vis = DataPanelSpec['vis'];
const steps = (value: number, mode?: 'percent'): Thresholds => ({
  direction: 'above',
  ...(mode === undefined ? {} : { mode }),
  steps: [{ value, state: 'failing', label: '' }],
});
const over = (name: string, set: FieldProps) => ({ match: { by: 'name' as const, name }, set });
const A = info('a', 1);
const B = info('b', 2);
const vis = (more: Partial<Vis> = {}): Vis => ({ kind: 'gauge', thresholds: steps(80), ...more });
const at = (all: readonly Thresholds[]) => all.map((t) => t.steps[0]?.value);

describe('unit:field-judges', () => {
  it('a card’s fields: by every override about them, whichever sets it', () => {
    const v = vis({
      fields: {
        overrides: [
          over('a', { mappings: [] }),
          { match: { by: 'regex', pattern: 'a|x' }, set: { thresholds: steps(10) } },
        ],
      },
    });
    expect(at(judgesOf(v, [A]))).toEqual([10]);
    expect(at(judgesOf(v, [A, B]))).toEqual([10, 80]);
    // Of a card that waits for its fields: what it sets itself.
    expect(at(judgesOf(v, []))).toEqual([80]);
    expect(at(judgesOf(v, [], { thresholds: steps(5) }))).toEqual([5]);
    expect(judgesOf({ ...v, kind: 'line' }, [A])).toEqual([]);
    const text = { ...A, type: 'string' as const };
    expect(judgesOf({ ...v, kind: 'table' }, [text])).toEqual([]);
  });

  it('the panel’s mappings: its fields without a list of their own, and any that may come', () => {
    const own = { thresholds: steps(10) };
    const all = vis({ fields: { overrides: [over('a', own)] } });
    expect(at(judgesOfAll(all, [A, B]))).toEqual([80, 10]);
    const apart = vis({ fields: { overrides: [over('a', { ...own, mappings: [] })] } });
    expect(at(judgesOfAll(apart, [A, B]))).toEqual([80]);
  });

  it('percent of the limits that a card gives its fields', () => {
    const v = vis({ thresholds: steps(80, 'percent'), options: { min: 0, max: 500 } });
    expect(percentRange(v, null)).toEqual({ min: 0, max: 500 });
    const max = { ...v, fields: { overrides: [over('a', { max: 1000 })] } };
    expect(percentRange(max, [A])).toEqual({ min: 0, max: 1000 });
    expect(at(judgesOf(max, [A]))).toEqual([800]);
    expect(percentRange(v, [], { min: 600 })).toBe('order');
    // In another unit the panel's limits aren't about it.
    const bytes = { ...v, unit: { id: 'bytes' as const } };
    expect(percentRange(bytes, [], { unit: { id: 'seconds' } })).toBe('limits');
    expect(percentRange(bytes, [], { unit: { id: 'percentUnit' } })).toEqual({ min: 0, max: 1 });
  });

  it('“in bytes, so they don’t apply” is of values, and not beside its own', () => {
    const unit = { unit: { id: 'seconds' as const } };
    const v = vis({ unit: { id: 'bytes' } });
    expect(apartFrom(v, unit, false)).toEqual(['thresholds']);
    expect(apartFrom(v, { ...unit, thresholds: steps(1) }, false)).toEqual([]);
    expect(apartFrom({ ...v, thresholds: steps(1, 'percent') }, unit, false)).toEqual([]);
  });

  it('values to percent and back, where the limits are known', () => {
    const of = { min: 0, max: 500 };
    expect(inMode(steps(400), true, of)).toEqual(steps(80, 'percent'));
    expect(inMode(steps(80, 'percent'), false, of)).toEqual(steps(400));
    expect(inMode(steps(0.999), true, { min: 0, max: 1 })).toEqual(steps(99.9, 'percent'));
    expect(inMode(steps(400), true, 'limits')).toEqual(steps(400, 'percent'));
    expect(inMode(steps(80, 'percent'), false, 'order')).toEqual(steps(80));
    expect(inMode(steps(80, 'percent'), true, of)).toEqual(steps(80, 'percent'));
  });

  it('the switch moves no step: a value at it keeps its state, and the numbers come back', () => {
    for (const [min, max] of [
      [0, 3],
      [0, 7],
      [0, 600],
      [1, 8],
      [0, 86400],
      [-7, 11],
    ] as const)
      for (let v = min; v <= Math.min(max, 700); v++)
        for (const direction of ['above', 'below'] as const) {
          const values = { ...steps(v), direction };
          const percent = inMode(values, true, { min, max });
          const what = `${String(v)} of ${String(min)} to ${String(max)}, ${direction}`;
          expect(inValues(percent, { min, max }), what).toEqual(values);
          expect(stateOf(inValues(percent, { min, max }), v), what).toBe('failing');
          expect(inMode(percent, false, { min, max }), what).toEqual(values);
        }
  });

  it('where 15 digits don’t say it either', () => {
    for (const [min, max, v] of [
      [0, 9051, 4855],
      [-920, 529, 513],
      [672.3, 9496.2, 8696.4],
      [0, 98.338, 89.412],
    ] as const)
      expect(inMode(inMode(steps(v), true, { min, max }), false, { min, max })).toEqual(steps(v));
  });

  it('a step that no percent says stays, and all of them stay values', () => {
    // "Red below 275" of an imported board: the largest number under it.
    const below = {
      direction: 'below' as const,
      steps: [
        { value: 274.99999999999994, state: 'failing' as const, label: '< 275' },
        { value: 300, state: 'watch' as const, label: '' },
      ],
    };
    for (const max of [500, 275, 1000]) expect(inMode(below, true, { min: 0, max })).toBe(below);
    expect(unsayable(below, { min: 0, max: 500 })).toBe(274.99999999999994);
    expect(unsayable(steps(400), { min: 0, max: 500 })).toBeNull();
    // A number that is being typed holds nothing up.
    expect(inMode(steps(NaN), true, { min: 0, max: 500 }).mode).toBe('percent');
  });

  it('every whole percent comes back as it was', () => {
    for (const [min, max] of [
      [0, 1],
      [0, 500],
      [-50, 50],
      [273.15, 373.15],
    ] as const)
      for (let p = 0; p <= 100; p++) {
        const v = inMode(steps(p, 'percent'), false, { min, max });
        expect(inMode(v, true, { min, max }), `${String(p)} of ${String(max)}`).toEqual(
          steps(p, 'percent'),
        );
      }
  });
});
