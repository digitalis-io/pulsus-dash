// unit:value-mappings (VIZ-141, T28-005, T22-023): which mapping a value takes, and what comes of its colour.
import { describe, expect, it } from 'vitest';
import type { FieldMapping } from '../engine/api';
import { matchMapping } from './valueMappings';
import { mappingOf } from './mappings';
import { hasStates, lookOf } from './mappedLooks';

const value = (v: number, text = String(v)): FieldMapping => ({
  match: { kind: 'value', value: v },
  text,
});
const range = (m: Omit<FieldMapping['match'], 'kind'>, text = 'in'): FieldMapping => ({
  match: { kind: 'range', ...m },
  text,
});
const STATES = ['ok', 'watch', 'degraded', 'failing', 'unknown'] as const;
const state = (s: (typeof STATES)[number]): FieldMapping => ({
  match: { kind: 'value', value: 0 },
  colour: { role: 'state', state: s },
});
const blue: FieldMapping = {
  match: { kind: 'value', value: 0 },
  colour: { role: 'series', index: 0 },
};

describe('unit:value-mappings: mappingOf', () => {
  const text = (v: number | null, m: readonly FieldMapping[]) => mappingOf(v, m)?.text ?? null;

  it('the first that matches, whole', () => {
    const list = [value(1, 'one'), range({ gte: 0 }, 'some'), value(2, 'two')];
    expect([1, 2, 0, -1].map((v) => text(v, list))).toEqual(['one', 'some', 'some', null]);
    // A first match without a text or a colour doesn't fall through to a later one.
    expect(mappingOf(0, [blue, value(0, 'zero')])).toBe(blue);
  });

  it('compares doubles, never the rounded text', () => {
    expect(text(-0, [value(0, 'zero')])).toBe('zero');
    expect(text(0, [value(-0, 'zero')])).toBe('zero');
    expect(text(0.99999, [value(1, 'UP')])).toBeNull();
    expect(text(0.1 + 0.2, [value(0.3)])).toBeNull();
    // A mean of 0 and 1 is neither.
    expect(text(0.5, [value(0, 'DOWN'), value(1, 'UP')])).toBeNull();
  });

  it('a range takes the ends it says, and may be open', () => {
    const at = (v: number, m: Omit<FieldMapping['match'], 'kind'>) => text(v, [range(m)]) !== null;
    expect([0, 9.99, 10].map((v) => at(v, { gte: 0, lt: 10 }))).toEqual([true, true, false]);
    expect([0, 0.1, 10].map((v) => at(v, { gt: 0, lte: 10 }))).toEqual([false, true, true]);
    expect([79, 80, 1e15].map((v) => at(v, { gte: 80 }))).toEqual([false, true, true]);
    expect([-1e15, 5, 5.1].map((v) => at(v, { lte: 5 }))).toEqual([true, true, false]);
  });

  it('nothing takes no value, not a number or an infinite one', () => {
    const all = [range({ gte: 1 }), range({ lt: 1 }), value(0)];
    for (const v of [null, NaN, Infinity, -Infinity])
      expect(mappingOf(v, all), String(v)).toBeNull();
    // As a state timeline has it (T21-011).
    expect(
      matchMapping(
        [
          {
            match: { kind: 'range', from: 0, to: 1e15 },
            text: 'x',
            colour: { role: 'series', index: 0 },
          },
        ],
        Infinity,
      ),
    ).toBeNull();
  });

  it('a text and a pattern take no number; no list takes nothing', () => {
    const texts: FieldMapping[] = [
      { match: { kind: 'text', text: '200' }, text: 'a' },
      { match: { kind: 'regex', pattern: '.*' }, text: 'b' },
    ];
    expect(mappingOf(200, texts)).toBeNull();
    expect(mappingOf(1, undefined)).toBeNull();
  });
});

describe('unit:value-mappings: lookOf', () => {
  it('no mapping, or one without a colour, leaves the state as it is', () => {
    for (const s of [...STATES, null]) {
      expect(lookOf(null, s)).toBeNull();
      expect(lookOf(value(0), s)).toBeNull();
    }
  });

  it('a state is taken instead of the one by thresholds, a healthy one too', () => {
    for (const by of [...STATES, null])
      for (const s of STATES)
        expect(lookOf(state(s), by), `${s} over ${String(by)}`).toEqual({ state: s });
  });

  it('a series colour hides no state that is not OK', () => {
    for (const by of ['watch', 'degraded', 'failing', 'unknown'] as const)
      expect(lookOf(blue, by), by).toBeNull();
    for (const by of ['ok', null] as const)
      expect(lookOf(blue, by), String(by)).toEqual({ state: null, colourIndex: 0 });
  });
});

describe('unit:value-mappings: hasStates', () => {
  type Vis = Parameters<typeof hasStates>[0];
  const thresholds: NonNullable<Vis['thresholds']> = {
    direction: 'above',
    steps: [{ value: 1, state: 'failing', label: '' }],
  };
  const has = (more: Partial<Vis>): boolean => hasStates(more);
  const over = (set: NonNullable<NonNullable<Vis['fields']>['overrides']>[number]['set']) => ({
    fields: { overrides: [{ match: { by: 'name' as const, name: 'a' }, set }] },
  });
  it('thresholds, or a mapping that names a state, in the defaults or an override', () => {
    expect(has({})).toBe(false);
    expect(has({ thresholds })).toBe(true);
    expect(has({ fields: { defaults: { mappings: [value(0), blue] } } })).toBe(false);
    expect(has({ fields: { defaults: { mappings: [state('ok')] } } })).toBe(true);
    expect(has(over({ mappings: [blue] }))).toBe(false);
    expect(has(over({ mappings: [state('failing')] }))).toBe(true);
  });

  it('thresholds of a field’s own; percents without limits too, beside which no series colour shows', () => {
    expect(has(over({ thresholds }))).toBe(true);
    const percent = { thresholds: { ...thresholds, mode: 'percent' as const } };
    expect(has(percent)).toBe(true);
    expect(has(over({ thresholds: percent.thresholds }))).toBe(true);
  });
});
