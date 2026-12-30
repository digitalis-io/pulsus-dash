/**
 * `unit:field-thresholds` on panels (#422 part D; VIZ-140, T28-003, T27-003, T22-023): a field's own thresholds judge it
 * in place of the panel's, percent is of known limits, and whatever shows a state reads the ones in force.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, DataVisKind, FieldProps } from '../api/types';
import type { FieldMapping } from '../engine/api';
import { tileLines, tileTarget } from '../charts/StatTiles';
import type { StatTile } from '../data/frames';
import type { StatSpec } from '../engine/api';
import { tileSpec, unjudgedText } from '../engine/canvas2d/gaugeTiles';
import { themeColours } from '../engine/canvas2d/palette';
import { groundOf } from '../engine/canvas2d/statGround';
import { specThresholds } from '../engine/canvas2d/gaugeLayout';
import { panelHealth } from '../pages/board/PanelFrame';
import { fkey, instant, type InstantSpec } from '../test/categoryFixtures';
import { R_A } from '../test/rangeFixtures';
import { fitBargauge } from '../vis/bargauge';
import type { FieldSources } from '../vis/fields';
import type { Thresholds } from '../vis/thresholds';
import { panelView, type PanelView } from './panelRun';
import type { PanelRun } from './usePanelRun';

type Vis = DataPanelSpec['vis'];
type FrameView = Extract<PanelView, { kind: 'frame' }>;
const RUN: PanelRun = {
  text: 'up',
  blocked: null,
  missing: [],
  tooMany: null,
  refusal: null,
  ready: true,
  outcome: null,
  error: null,
  diagnostics: [],
  fetching: false,
  stepMs: 5000,
  expanded: null,
  stream: null,
  placeholder: false,
  retry: () => undefined,
  store: 'off',
  rank: null,
  stale: [],
};
const rows = (...values: readonly number[]): InstantSpec[] =>
  values.map((value, i) => ({ labels: { n: String.fromCharCode(97 + i) }, value }));
const view = (vis: Vis, values: readonly number[], sources?: FieldSources): PanelView =>
  panelView(
    {
      ...RUN,
      outcome: {
        key: ['p'],
        planned: { ...R_A.planned, rateApplied: false, histogram: false },
        result: instant(rows(...values)),
        ...(sources === undefined ? {} : { sources }),
      },
    },
    vis,
    'T',
  );
const steps = (value: number, more: Partial<Thresholds> = {}): Thresholds => ({
  direction: 'above',
  steps: [{ value, state: 'failing', label: '' }],
  ...more,
});
const percent = (value: number): Thresholds => steps(value, { mode: 'percent' });
const own = (name: string, set: FieldProps) => ({ match: { by: 'name' as const, name }, set });
const NONE = 'No thresholds';
const WINDOW = { fromMs: 0, toMs: 1 };
const TILES = ['stat', 'gauge', 'bullet'] as const;
const JUDGED = [...TILES, 'bargauge'] as const;
const vis = (kind: DataVisKind, more: Partial<Vis> = {}): Vis => ({
  kind,
  legendFormat: '{{n}}',
  options: { sort: 'none' },
  ...more,
});
/** The marks of any of the kinds, before the cap, and their spec. */
const marks = (v: PanelView) => {
  if (v.kind === 'bargauge') return v.model.all;
  if (v.kind === 'frame' && v.stat !== undefined) return v.stat.all;
  throw new Error(v.kind);
};
const states = (v: PanelView) => marks(v).map((x) => x.state);
const specOf = (v: PanelView) => {
  const s = v.kind === 'bargauge' ? v.model.spec : (v as FrameView).spec;
  if (s.kind !== 'gauge' && s.kind !== 'bullet' && s.kind !== 'bargauge') throw new Error(s.kind);
  return s;
};

describe('thresholds of a field’s own', () => {
  it.each(JUDGED)('%s: judge it in place of the panel’s, better or worse', (kind) => {
    const v = view(
      vis(kind, {
        thresholds: steps(80),
        fields: {
          overrides: [own('b', { thresholds: steps(10) }), own('c', { thresholds: steps(95) })],
        },
      }),
      [50, 50, 90, 90],
    );
    expect(states(v)).toEqual(['ok', 'failing', 'ok', 'failing']);
  });

  it.each(JUDGED)('%s: judge it where the panel has none, and nothing else', (kind) => {
    const fields = { overrides: [own('b', { thresholds: steps(10) })] };
    expect(states(view(vis(kind, { fields }), [50, 50, NaN]))).toEqual([null, 'failing', null]);
    const v = view(vis(kind, { fields }), [50, NaN]);
    expect(states(v)).toEqual([null, 'unknown']);
  });

  it.each(['gauge', 'bullet', 'bargauge'] as const)(
    '%s: the mark stays on the shared scale, with ticks of its own',
    (kind) => {
      const of = (set: FieldProps | null) =>
        view(
          vis(kind, {
            thresholds: steps(80),
            ...(set === null ? {} : { fields: { overrides: [own('b', set)] } }),
          }),
          [50, 50],
        );
      const without = specOf(of(null));
      const spec = specOf(of({ thresholds: steps(1000, { direction: 'below' }) }));
      expect(spec.scale).toEqual(without.scale);
      const b = tileSpec(spec, fkey(2));
      expect(b.scale).toEqual(without.scale);
      expect(b.thresholds?.map((x) => x.value)).toEqual([1000]);
      expect(b.direction).toBe('below');
      expect(tileSpec(spec, fkey(1)).thresholds?.map((x) => x.value)).toEqual([80]);
      if (kind !== 'bargauge') {
        const ten = specOf(of({ thresholds: steps(10) }));
        const bands = tileSpec(ten, fkey(2));
        expect(bands.kind === 'bargauge' ? null : bands.ranges.map((r) => r.to)).toEqual([
          10,
          ten.scale.max,
        ]);
      }
    },
  );

  it.each(['gauge', 'bullet', 'bargauge'] as const)(
    '%s: in another unit too, never “No thresholds”',
    (kind) => {
      const unit = { id: 'seconds' as const };
      const v = view(
        vis(kind, {
          unit: { id: 'bytes' },
          thresholds: steps(80),
          options: { sort: 'none', ...(kind === 'bullet' ? { target: 70 } : {}) },
          fields: {
            overrides: [own('b', { unit, thresholds: steps(10) }), own('c', { unit })],
          },
        }),
        [50, 50, 90],
      );
      expect(states(v)).toEqual(['ok', 'failing', null]);
      const spec = specOf(v);
      expect(unjudgedText(spec, fkey(2))).toBeNull();
      expect(unjudgedText(spec, fkey(3))).toBe('No thresholds');
      // The panel's target is in its unit: a number of bytes is no aim for seconds.
      const b = tileSpec(spec, fkey(2));
      if (b.kind === 'bullet') {
        expect(b.target).toBeNull();
        const cells = (v as FrameView).stat?.rows;
        expect(cells?.rows[1]?.cells[cells.columns.indexOf('target')]).toBe('');
      }
    },
  );

  it('an LCD bar takes each segment’s state by its own steps', () => {
    const v = view(
      vis('bargauge', {
        thresholds: steps(80),
        options: { mode: 'lcd', min: 0, max: 100 },
        fields: { overrides: [own('b', { thresholds: steps(10) })] },
      }),
      [50, 50],
    );
    if (v.kind !== 'bargauge') throw new Error(v.kind);
    const of = (i: number) => specThresholds(tileSpec(v.model.spec, fkey(i)))?.steps[0]?.value;
    expect([of(1), of(2)]).toEqual([80, 10]);
    const f = fitBargauge(v.model, { width: 640, height: 400 }, (s) => 6 * s.length);
    expect(f.rows.rows.map((r) => r.cells[4])).toEqual(['ok', 'failing']);
  });

  it('a mapped value has the state that its author gave it, else its own thresholds’', () => {
    const at = (value: number, more: object): FieldMapping => ({
      match: { kind: 'value', value },
      ...more,
    });
    const mappings = [
      at(50, { text: 'fine', colour: { role: 'state', state: 'ok' } }),
      at(60, { text: 'blue', colour: { role: 'series', index: 0 } }),
    ];
    for (const kind of JUDGED) {
      const v = view(
        vis(kind, {
          fields: {
            defaults: { mappings },
            overrides: [own('b', { thresholds: steps(10) }), own('c', { thresholds: steps(10) })],
          },
        }),
        [60, 60, 50, 70],
      );
      // A colour hides no state that isn't OK.
      expect(states(v), kind).toEqual([null, 'failing', 'ok', null]);
    }
  });

  it('one stat: its threshold line and its chip are by its own', () => {
    const v = view(
      vis('stat', {
        thresholds: steps(80),
        fields: { overrides: [own('a', { thresholds: steps(10) })] },
      }),
      [50],
    );
    expect(panelHealth(v)).toBe('failing');
    expect((v as FrameView).thresholds?.steps[0]?.value).toBe(10);
    // Alone, without the panel's: the chip comes with them.
    const alone = view(
      vis('stat', { fields: { overrides: [own('a', { thresholds: steps(10) })] } }),
      [NaN],
    );
    expect(panelHealth(alone)).toBe('unknown');
  });

  it.each(TILES)('%s: a grid is ok only when every value is judged so', (kind) => {
    const fields = { overrides: [own('a', { thresholds: steps(10) })] };
    expect(panelHealth(view(vis(kind, { fields }), [1, 1]))).toBeNull();
    expect(panelHealth(view(vis(kind, { fields }), [20, 1]))).toBe('failing');
    expect(panelHealth(view(vis(kind, { fields, thresholds: steps(80) }), [1, 1]))).toBe('ok');
  });
});

describe('thresholds in percent', () => {
  it.each(JUDGED)('%s: no reader left, all is as with the values', (kind) => {
    const options = { sort: 'none' as const, min: 0, max: 500 };
    const fields = {
      overrides: [
        own('b', { thresholds: steps(10) }),
        own('c', { unit: { id: 'seconds' as const } }),
        own('d', { displayName: 'D', colour: { mode: 'fixed', token: 'series-1' } }),
      ],
    };
    if (kind === 'gauge' || kind === 'bullet')
      Reflect.deleteProperty(fields.overrides[2]?.set ?? {}, 'colour');
    const both = [percent(80), steps(400)].map((thresholds) =>
      view(vis(kind, { unit: { id: 'bytes' }, thresholds, options, fields }), [450, 5, 450, 10]),
    );
    expect(states(both[0] as PanelView)).toContain('failing');
    expect(both[0]).toEqual(both[1]);
  });

  it.each(JUDGED)('%s: of a field’s own limits', (kind) => {
    const v = view(
      vis(kind, {
        thresholds: percent(80),
        options: { sort: 'none', min: 0, max: 500 },
        fields: { overrides: [own('b', { max: 1000 }), own('c', { min: 600 })] },
      }),
      [450, 450, 450],
    );
    // Of 600 to 500 there is no percent: no state, never a healthy one.
    expect(states(v)).toEqual(['failing', 'ok', null]);
  });

  it.each(JUDGED)('%s: without limits nothing is judged, however the values are', (kind) => {
    const v = view(vis(kind, { unit: { id: 'bytes' }, thresholds: percent(1) }), [1, 1e9]);
    expect(states(v)).toEqual([null, null]);
    // The panel asked for a judgement that can't be made (T22-032): said, with no health.
    expect(panelHealth(v)).toBeNull();
    if (kind !== 'stat') {
      const spec = specOf(v);
      expect([1, 2].map((i) => unjudgedText(spec, fkey(i)))).toEqual([NONE, NONE]);
      expect(tileSpec(spec, fkey(1)).thresholds).toBeUndefined();
      const rows =
        v.kind === 'bargauge'
          ? fitBargauge(v.model, { width: 640, height: 400 }, (s) => 6 * s.length).rows
          : (v as FrameView).stat?.rows;
      expect(rows?.rows.map((r) => r.cells[rows.columns.indexOf('state')])).toEqual([NONE, NONE]);
    }
    // Where one field has limits, it alone.
    const w = view(
      vis(kind, {
        unit: { id: 'bytes' },
        thresholds: percent(50),
        fields: { overrides: [own('b', { min: 0, max: 10 })] },
      }),
      [9, 9],
    );
    expect(states(w)).toEqual([null, 'failing']);
    if (kind !== 'stat')
      expect([1, 2].map((i) => unjudgedText(specOf(w), fkey(i)))).toEqual([NONE, null]);
  });

  it.each(['gauge', 'bullet', 'bargauge'] as const)(
    '%s: a field’s own percents without limits are said too, a target stays',
    (kind) => {
      const v = view(
        vis(kind, {
          options: { sort: 'none', ...(kind === 'bullet' ? { target: 7 } : {}) },
          fields: { overrides: [own('b', { thresholds: percent(50) })] },
        }),
        [9, 9],
      );
      const spec = specOf(v);
      expect([1, 2].map((i) => unjudgedText(spec, fkey(i)))).toEqual([null, NONE]);
      const b = tileSpec(spec, fkey(2));
      if (b.kind === 'bullet') expect(b.target).toBe(7);
    },
  );

  it.each(['gauge', 'bullet', 'bargauge'] as const)(
    '%s: one in another unit says “No thresholds” too, whether the panel has limits or not',
    (kind) => {
      for (const limits of [{}, { min: 0, max: 500 }]) {
        const v = view(
          vis(kind, {
            unit: { id: 'bytes' },
            thresholds: percent(50),
            options: { sort: 'none', ...limits },
            fields: { overrides: [own('b', { unit: { id: 'seconds' } })] },
          }),
          [9, 9],
        );
        expect(unjudgedText(specOf(v), fkey(2))).toBe(NONE);
      }
    },
  );

  it('a stat’s tile without limits: no colour of its own, and it says why', () => {
    const v = view(
      vis('stat', {
        unit: { id: 'bytes' },
        thresholds: percent(50),
        fields: {
          defaults: {
            mappings: [
              { match: { kind: 'value', value: 3 }, colour: { role: 'series', index: 2 } },
            ],
          },
          overrides: [
            own('b', { min: 0, max: 10 }),
            own('c', { colour: { mode: 'fixed', token: 'series-1' } }),
          ],
        },
      }),
      [9, 2, 9, 3, NaN],
    ) as FrameView;
    const c = themeColours('dark');
    const spec = v.spec as StatSpec;
    const grounds = marks(v).map((x) => {
      const y = x as StatTile;
      return groundOf(c, { ...spec, colourMode: 'background' }, y, false) !== null;
    });
    expect(states(v)).toEqual([null, 'ok', null, null, null]);
    expect(grounds).toEqual([false, true, false, true, false]);
    const text = marks(v).map((x) => tileLines(spec, x as StatTile, null).includes(NONE));
    expect(text).toEqual([true, false, true, false, true]);
    const rows = v.stat?.rows;
    expect(rows?.rows[0]?.cells[rows.columns.indexOf('state')]).toBe(NONE);
    expect(tileTarget(marks(v)[0] as StatTile, spec, WINDOW)).toMatchObject({
      target: { unjudged: NONE },
    });
  });

  it.each(TILES)('%s: a tile whose percents have no limits keeps the panel from ok', (kind) => {
    const of = (value: number) =>
      view(
        vis(kind, {
          unit: { id: 'bytes' },
          thresholds: percent(50),
          fields: { overrides: [own('b', { min: 0, max: 10 })] },
        }),
        [9, value],
      );
    expect([panelHealth(of(2)), panelHealth(of(9))]).toEqual([null, 'failing']);
    // One that they are not about, in another unit, doesn't count, as before.
    const apart = view(
      vis(kind, {
        unit: { id: 'bytes' },
        thresholds: steps(80),
        fields: { overrides: [own('b', { unit: { id: 'seconds' } })] },
      }),
      [9, 9],
    );
    expect(panelHealth(apart)).toBe('ok');
  });

  it('a stat can have states by thresholds of a field, and by percents of limits of any', () => {
    const can = (more: Partial<Vis>) =>
      ((view(vis('stat', more), [1, 1]) as FrameView).spec as StatSpec).states === true;
    expect(can({})).toBe(false);
    expect(can({ fields: { overrides: [own('b', { thresholds: steps(10) })] } })).toBe(true);
    expect(
      can({ thresholds: percent(50), fields: { overrides: [own('b', { min: 0, max: 10 })] } }),
    ).toBe(true);
    // Limits that come with the next edit move no tile then.
    expect(can({ thresholds: percent(50) })).toBe(true);
  });
});
