/**
 * unit:colour-by-value (#422 part E; T28-004, T28 §4.2, T30-002): a bar gauge's bars by value: which of them are, what wins
 * over it, what the other surfaces show of them, and what a change of kind does with it.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, DataVisKind, FieldColour, FieldOverride } from '../api/types';
import type { CategoryRow, SeriesFrame } from '../data/frames';
import { keyHash } from '../dev/keyHash';
import { accentOf } from '../inspector/accent';
import { C0, R_A, T0 } from '../test/rangeFixtures';
import { fromRange } from '../vis/autovis';
import { barAction } from '../vis/barAction';
import { seriesColourIndex } from '../engine/canvas2d/seriesColour';
import { FIELD_KINDS } from './fields';
import { propsOf } from './fieldsEditor';
import { changeKind } from './heldFields';
import { bargaugeView } from './panelRun';
import { checkBoardSpec } from './spec';

type Vis = DataPanelSpec['vis'];
const VALUE: FieldColour = { mode: 'value' };
const RED: FieldColour = { mode: 'fixed', token: 'series-6' };
const over = (name: string, set: FieldOverride['set']): FieldOverride => ({
  match: { by: 'name', name },
  set,
});
const S = (svc: string, value: number): SeriesFrame => ({
  key: keyHash({ svc }),
  labels: { svc },
  timestamps: Float64Array.of(T0),
  values: Float64Array.of(value),
});
const steps = (value: number) => ({
  direction: 'above' as const,
  steps: [{ value, state: 'failing' as const, label: '' }],
});

function view(vis: Omit<Vis, 'kind'>, series: readonly SeriesFrame[]) {
  const r = fromRange({ ...R_A, series, completeness: C0 });
  if (r.kind === 'string') throw new Error(r.kind);
  const v = bargaugeView(r, {
    title: 'T',
    rateApplied: false,
    panelVis: { kind: 'bargauge', legendFormat: '{{svc}}', ...vis },
    lang: 'promql',
  });
  if (v.kind !== 'bargauge') throw new Error(v.kind);
  const of = (n: string): CategoryRow => {
    const row = v.model.all.find((x) => x.name === n);
    if (row === undefined) throw new Error(n);
    return row;
  };
  return { model: v.model, of };
}
const AB = [S('a', 10), S('b', 90)];

describe('unit:colour-by-value', () => {
  it('all bars, or those of an override; the last that says a colour wins', () => {
    const all = view({ fields: { defaults: { colour: VALUE } } }, AB);
    expect([all.of('a').byValue, all.of('b').byValue]).toEqual([true, true]);
    const but = view(
      { fields: { defaults: { colour: VALUE }, overrides: [over('b', { colour: RED })] } },
      AB,
    );
    expect(but.of('a').byValue).toBe(true);
    expect(but.of('b')).not.toHaveProperty('byValue');
    expect(but.of('b').colourIndex).toBe(5);
    const only = view(
      { fields: { defaults: { colour: RED }, overrides: [over('b', { colour: VALUE })] } },
      AB,
    );
    expect(only.of('a').colourIndex).toBe(5);
    expect(only.of('b').byValue).toBe(true);
    expect(only.of('b')).not.toHaveProperty('colourIndex');
  });

  it('it changes no length, unit or order, and no colour of another bar', () => {
    const plain = view({}, AB);
    const by = view({ fields: { defaults: { colour: VALUE } } }, AB);
    expect(by.model.spec).toEqual(plain.model.spec);
    expect(by.model.all.map((r) => r.name)).toEqual(plain.model.all.map((r) => r.name));
    // Two whose usual colours are the same: one by value leaves it to the other.
    const names = Array.from({ length: 40 }, (_, i) => S(`s${String(i)}`, i));
    const usual = (s: SeriesFrame): number => seriesColourIndex(s);
    const pair = names.flatMap((x, i) =>
      names.slice(i + 1).flatMap((y) => (usual(x) === usual(y) ? [[x, y] as const] : [])),
    )[0];
    if (pair === undefined) throw new Error('none alike');
    for (const [one, other] of [pair, [pair[1], pair[0]] as const]) {
      const name = one.labels['svc'] ?? '';
      const v = view({ fields: { overrides: [over(name, { colour: VALUE })] } }, pair);
      expect(seriesColourIndex(v.of(other.labels['svc'] ?? ''))).toBe(usual(other));
    }
  });

  it('thresholds judge it as without: the panel’s, its own, a mapped state', () => {
    const colour = { defaults: { colour: VALUE } };
    const panel = view({ thresholds: steps(50), fields: colour }, AB);
    expect([panel.of('a').state, panel.of('b').state]).toEqual(['ok', 'failing']);
    const own = view(
      { fields: { ...colour, overrides: [over('b', { thresholds: steps(50) })] } },
      AB,
    );
    expect([own.of('a').state, own.of('b').state]).toEqual([null, 'failing']);
    const mappings = [
      {
        match: { kind: 'value' as const, value: 10 },
        colour: { role: 'state' as const, state: 'degraded' as const },
      },
    ];
    const mapped = view({ fields: { defaults: { colour: VALUE, mappings } } }, AB);
    expect([mapped.of('a').state, mapped.of('b').state]).toEqual(['degraded', null]);
  });

  it('the Inspector has no accent of a series for it; of its state it does', () => {
    const accent = (vis: Omit<Vis, 'kind'>) => {
      const { model, of } = view(vis, AB);
      const got = barAction(
        { keys: [of('b').key], gesture: 'click', source: 'pointer' },
        {
          model,
          surface: 'explore',
          filters: [],
          origin: { panelId: 'p', title: 'T', query: null } as never,
          window: { fromMs: 0, toMs: 1 },
        },
      );
      if (got.kind !== 'click') throw new Error(got.kind);
      return accentOf(got.target, null);
    };
    const fields = { defaults: { colour: VALUE } };
    expect(accent({ fields })).toEqual({ kind: 'none' });
    expect(accent({ fields, thresholds: steps(50) })).toEqual({ kind: 'state', state: 'failing' });
    expect(accent({})).toMatchObject({ kind: 'series' });
  });

  it('the editor offers a bar gauge a colour for all of its bars', () => {
    expect(propsOf('bargauge', 'defaults')).toEqual(['decimals', 'noValue', 'colour', 'mappings']);
  });

  it('every other kind holds it, and gives it back', () => {
    const vis: Vis = {
      kind: 'bargauge',
      fields: {
        defaults: { colour: VALUE, decimals: 1 },
        overrides: [over('a', { colour: VALUE }), over('b', { colour: VALUE, decimals: 2 })],
      },
    };
    const panel = (v: Vis) =>
      checkBoardSpec({
        title: 'B',
        panels: [
          {
            id: 'p',
            title: 'A',
            grid: { x: 0, y: 0, w: 6, h: 6 },
            query: { lang: 'promql', text: 'up' },
            vis: v,
          },
        ],
        sections: [],
      });
    expect(panel(vis)).toEqual([]);
    for (const kind of [
      ...FIELD_KINDS.filter((k) => k !== 'bargauge'),
      'heatmap',
    ] as DataVisKind[]) {
      const to = changeKind(vis, null, kind);
      expect(panel(to.vis), kind).toEqual([]);
      expect(JSON.stringify(to.vis), kind).not.toContain('colour');
      expect(to.held?.defaults?.colour, kind).toEqual(VALUE);
      expect(changeKind(to.vis, to.held, 'bargauge'), kind).toEqual({ vis, held: null });
    }
    // A colour that a stat would show as a warning is held by its value.
    const red: Vis = { kind: 'bargauge', fields: { defaults: { colour: RED } } };
    expect(changeKind(red, null, 'stat').held?.defaults).toEqual({ colour: RED });
  });
});
