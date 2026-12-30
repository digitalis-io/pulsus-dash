/**
 * unit:fields-editor-model (#565 part A; T28 §4.2, VIZ-140, VIZ-144): the Overrides section's cards
 * and what they store: a card is stored once it has a valid matcher and a property, drafts keep
 * their place, an empty configuration leaves no key, and the properties offered are the ones the
 * validator takes.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, FieldMatcher, FieldProps } from '../api/types';
import type { FieldInfo } from '../vis/fields';
import { portableRegexIssue } from '../vis/fields';
import { FIELD_KINDS } from './fields';
import {
  fitCard,
  isDraft,
  matchedFields,
  matchError,
  matcherOf,
  moveCard,
  newCard,
  overridesOf,
  propError,
  propsOf,
  reconcile,
  withFieldConfig,
  type FieldCard,
  type FieldPropId,
} from './fieldsEditor';

type Vis = DataPanelSpec['vis'];
const LINE: Vis = { kind: 'line' };
const name = (n: string): FieldMatcher => ({ by: 'name', name: n });
const card = (n: string, set: FieldProps = {}): FieldCard => ({
  ...newCard(name(n)),
  valid: name(n),
  set,
});
const ids = (cs: readonly FieldCard[]): number[] => cs.map((c) => c.id);

const SAMPLE: Readonly<Record<FieldPropId, unknown>> = {
  unit: { id: 'bits' },
  decimals: 2,
  min: 0,
  max: 100,
  noValue: 'n/a',
  displayName: 'In',
  axisPlacement: 'right',
  colour: { mode: 'fixed', token: 'series-1' },
  mappings: [{ match: { kind: 'value', value: 0 }, text: 'DOWN' }],
  thresholds: { direction: 'above', steps: [{ value: 80, state: 'failing', label: '' }] },
  style: { drawStyle: 'bars' },
};

describe('unit:fields-editor-model: a card on another kind', () => {
  it('a property whose value goes leaves no row, so that it is offered again', () => {
    const thresholds = {
      direction: 'above' as const,
      mode: 'percent' as const,
      steps: [{ value: 80, state: 'failing' as const, label: '' }],
    };
    const c = { ...card('a', { thresholds }), rows: ['thresholds', 'decimals'] as const };
    expect(fitCard(c, 'gauge')).toBe(c);
    expect(fitCard(c, 'table')).toMatchObject({ set: {}, rows: ['decimals'] });
  });
});

describe('unit:fields-editor-model', () => {
  it('edits are pure and drop an empty configuration', () => {
    const a = card('rx0', { decimals: 2 });
    const b = card('tx0', { min: 1 });
    const one = withFieldConfig(LINE, { overrides: [...overridesOf([a])] });
    expect(one).toEqual({
      kind: 'line',
      fields: { overrides: [{ match: { by: 'name', name: 'rx0' }, set: { decimals: 2 } }] },
    });
    expect(LINE).toEqual({ kind: 'line' });
    const moved = moveCard([a, b], 1, -1);
    expect(ids(moved)).toEqual([b.id, a.id]);
    expect(moveCard(moved, 0, -1)).toEqual(moved);
    expect(withFieldConfig(one, { overrides: [] })).toEqual({ kind: 'line' });
    const both = withFieldConfig(one, { defaults: { decimals: 1 } });
    expect(both.fields).toEqual({ ...one.fields, defaults: { decimals: 1 } });
    expect(withFieldConfig(both, { defaults: {} })).toEqual(one);
  });

  it('a card without a property or a valid matcher is a draft and is not stored', () => {
    const drafts = [card('rx0'), { ...card('rx0', { decimals: 1 }), valid: null }];
    expect(drafts.map(isDraft)).toEqual([true, true]);
    expect(overridesOf(drafts)).toEqual([]);
    expect(isDraft(card('rx0', { decimals: 1 }))).toBe(false);
  });

  it('cards follow a change from outside, and drafts keep their place', () => {
    const a = card('a', { decimals: 1 });
    const draft = card('d');
    const b = card('b', { decimals: 2 });
    const cards = [a, draft, b];
    // The same content in another object, its keys in another order: the same cards.
    const same = overridesOf(cards).map((o) => ({ set: { ...o.set }, match: { ...o.match } }));
    expect(reconcile(cards, same)).toBe(cards);
    const next = reconcile(cards, [{ match: name('c'), set: { min: 3 } }]);
    expect(next.map((c) => c.match.name)).toEqual(['c', 'd']);
    expect(next[1]).toBe(draft);
    // A kind without overrides drops the stored ones only.
    expect(reconcile(cards, undefined)).toEqual([draft]);
    // No loop: what it returned is what the same overrides give.
    const o = [{ set: { min: 3 }, match: name('c') }];
    const once = reconcile([], o);
    expect(reconcile(once, o)).toBe(once);
  });

  it('propsOf offers only what the validator takes', () => {
    for (const kind of FIELD_KINDS) {
      const vis = { kind } as Vis;
      for (const at of ['defaults', 'override'] as const) {
        const offered = propsOf(kind, at);
        expect(offered.length).toBeGreaterThan(0);
        for (const id of Object.keys(SAMPLE) as FieldPropId[]) {
          const taken = propError(vis, at, { [id]: SAMPLE[id] }) === null;
          expect(`${kind} ${at} ${id} ${String(taken)}`).toBe(
            `${kind} ${at} ${id} ${String(offered.includes(id))}`,
          );
        }
      }
    }
    expect(propsOf('stat', 'override')).not.toContain('axisPlacement');
    expect(propsOf('stat', 'override')).not.toContain('style');
    expect(propsOf('bars', 'override')).toEqual([]);
    expect(propsOf('table', 'override')).toEqual([
      'unit',
      'decimals',
      'noValue',
      'displayName',
      'thresholds',
      'mappings',
    ]);
    expect(propsOf('table', 'defaults')).toEqual(['decimals', 'noValue', 'mappings']);
    for (const kind of ['gauge', 'bullet', 'bargauge'] as const) {
      // Their colour is a state; a bar of a bar gauge can have its own.
      expect(propsOf(kind, 'override')).toEqual(
        propsOf('stat', 'override').filter((id) => id !== 'colour' || kind === 'bargauge'),
      );
      expect(propsOf(kind, 'defaults')).toEqual([
        'decimals',
        'noValue',
        ...(kind === 'bargauge' ? ['colour'] : []),
        'mappings',
      ]);
    }
    for (const kind of ['barchart', 'pie'] as const)
      expect(propsOf(kind, 'override')).toEqual([
        'decimals',
        'noValue',
        'displayName',
        'colour',
        'mappings',
      ]);
  });

  it('errors name the property and the limits', () => {
    expect(propError(LINE, 'override', { decimals: 11 })).toBe('Use a whole number from 0 to 10.');
    expect(propError(LINE, 'defaults', { min: 5, max: 5 })).toBe('Min must be below Max.');
    expect(matchError(LINE, name(''))).not.toBeNull();
    expect(matchError(LINE, { by: 'type' })).not.toBeNull();
    expect(matchError(LINE, { by: 'regex', pattern: '(?=a)' })).not.toBeNull();
    expect(matchError(LINE, { by: 'regex', pattern: '^rx.*' })).toBeNull();
  });

  it('a name becomes the pattern of that name; any other switch chooses nothing', () => {
    const m = matcherOf('regex', name('rx{if="eth-0"}/a.b'));
    expect(m).toEqual({ by: 'regex', pattern: 'rx\\{if="eth-0"\\}/a\\.b' });
    expect(portableRegexIssue(m.pattern ?? '')).toBe(false);
    expect(matcherOf('query', name('rx0'))).toEqual({ by: 'query' });
    expect(matcherOf('name', { by: 'regex', pattern: 'a' })).toEqual({ by: 'name' });
  });

  it('matchedFields counts by the valid matcher, a draft too', () => {
    const info = (n: string, ref: 'A' | 'B' = 'A'): FieldInfo => ({
      key: n,
      shownName: n,
      labelText: `{iface="${n}"}`,
      labels: { iface: n },
      type: 'number',
      source: { ref, rateApplied: false },
    });
    const infos = [info('rx0'), info('rx1'), info('tx0', 'B')];
    const by = (valid: FieldMatcher | null): FieldCard => ({ ...newCard(name('x')), valid });
    const got = matchedFields(
      LINE,
      [
        by({ by: 'regex', pattern: 'rx.*' }),
        by({ by: 'query', ref: 'B' }),
        by({ by: 'type', type: 'boolean' }),
        by(null),
      ],
      infos,
    );
    expect(got.map((x) => x.map((f) => f.key))).toEqual([['rx0', 'rx1'], ['tx0'], [], []]);
  });
});
