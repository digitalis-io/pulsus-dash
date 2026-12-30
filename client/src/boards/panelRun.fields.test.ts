/**
 * unit:field-config on a board line panel (#421; T28-003, T28-006, T27-006, ADR-0071): the field
 * resolution in the per-run plan. Display names rename the series of every surface, formats ride on
 * the spec (`fieldFormat`), field min and max bound their axis's scale, units set each axis's ticks
 * and a second unit dimension goes to an auto right axis, with a note beyond two. A panel without
 * fields is the same view as before.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardSpec, DataPanelSpec, PanelVis } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import type { AxisSpec, VisSpec } from '../engine/api';
import { keyHash } from '../dev/keyHash';
import { fromRange } from '../vis/autovis';
import { axisUnitOf, drawnOf, swatchShapes } from '../vis/style';
import { panelHealth } from '../pages/board/PanelFrame';
import { fieldInfosOf, lineSides } from './panelFields';
import { C0, R_A, T0 } from '../test/rangeFixtures';
import {
  legendRows,
  panelFrame,
  panelView,
  withFields,
  type PanelOutcome,
  type PanelView,
} from './panelRun';
import type { PanelRun } from './usePanelRun';

type Vis = DataPanelSpec['vis'];
type Override = NonNullable<NonNullable<PanelVis['fields']>['overrides']>[number];
type FrameView = Extract<PanelView, { kind: 'frame' }>;

const BASE: PanelRun = {
  text: 'net',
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

const S = (iface: string, values: readonly number[] = [1, 2, 3]): SeriesFrame => ({
  key: keyHash({ iface }),
  labels: { iface },
  timestamps: Float64Array.of(T0, T0 + 5_000, T0 + 10_000),
  values: Float64Array.from(values),
});
const K = (iface: string): string => keyHash({ iface });

function outcome(series: readonly SeriesFrame[]): PanelOutcome {
  return {
    key: ['p', series.length],
    planned: { ...R_A.planned, rateApplied: false },
    result: fromRange({ ...R_A, series, completeness: C0 }),
  };
}

const name = (n: string): Override['match'] => ({ by: 'name', name: n });
const vis = (overrides: Override[], o: Partial<Vis> = {}): Vis => ({
  kind: 'line',
  legendFormat: '{{iface}}',
  ...o,
  fields: { overrides },
});

function frame(v: Vis, series: readonly SeriesFrame[]): FrameView {
  const view = panelView({ ...BASE, outcome: outcome(series) }, v, 'T');
  if (view.kind !== 'frame') throw new Error(`not a frame: ${view.kind}`);
  return view;
}

const lineSpec = (v: FrameView) => {
  if (v.spec.kind !== 'line') throw new Error('not a line');
  return v.spec;
};
const axis = (v: FrameView, side: 'left' | 'right'): AxisSpec | undefined =>
  lineSpec(v).axes?.find((a) => a.side === side);
const limits = (a: AxisSpec | undefined) => [a?.min ?? null, a?.max ?? null];

const BITS = { kind: 'bits', prefix: 'si' } as const;

describe('unit:field-config panel plan', () => {
  it('F2 axis min/max: least min and greatest max of the fields; a stored limit wins', () => {
    const over = [
      { match: name('rx0'), set: { min: 0, max: 100 } },
      { match: name('tx0'), set: { min: -5, max: 80 } },
    ];
    const series = [S('rx0'), S('tx0')];
    expect(limits(axis(frame(vis(over), series), 'left'))).toEqual([-5, 100]);
    expect(limits(axis(frame(vis(over, { axes: { left: { min: 10 } } }), series), 'left'))).toEqual(
      [10, 100],
    );
    const crossed = [
      { match: name('rx0'), set: { min: 50 } },
      { match: name('tx0'), set: { max: 40 } },
    ];
    expect(limits(axis(frame(vis(crossed), series), 'left'))).toEqual([null, null]);
  });

  it('hidden fields bound the left scale; no visible left field hides its band', () => {
    const one = frame(
      vis([{ match: name('rx0'), set: { axisPlacement: 'hidden', min: 0, max: 100 } }]),
      [S('rx0')],
    );
    expect(limits(axis(one, 'left'))).toEqual([0, 100]);
    expect(axis(one, 'left')?.placement).toBe('hidden');
    const mixed = frame(
      vis([
        { match: name('h'), set: { axisPlacement: 'hidden', min: -5 } },
        { match: name('v'), set: { min: 10, max: 80 } },
      ]),
      [S('h'), S('v')],
    );
    expect(limits(axis(mixed, 'left'))).toEqual([-5, 80]);
    expect(axis(mixed, 'left')?.placement).toBeUndefined();
  });

  it('hidden placement: every field hidden hides the band, a stored auto too', () => {
    const hidden = { match: name('rx0'), set: { axisPlacement: 'hidden' as const } };
    expect(axis(frame(vis([hidden]), [S('rx0')]), 'left')?.placement).toBe('hidden');
    expect(axis(frame(vis([hidden]), [S('rx0'), S('tx0')]), 'left')?.placement).toBeUndefined();
    const auto = vis([hidden], { axes: { left: { placement: 'auto' } } });
    expect(axis(frame(auto, [S('rx0')]), 'left')?.placement).toBe('hidden');
    expect(lineSpec(frame(vis([hidden]), [S('rx0')])).seriesStyle?.[K('rx0')]?.axis).toBe('hidden');
  });

  it("the axis takes its only field's unit, and the spec its format", () => {
    const v = frame(
      vis([{ match: name('rx0'), set: { unit: { id: 'bits' } } }], { unit: { id: 'bytes' } }),
      [S('rx0')],
    );
    expect(axis(v, 'left')?.unit).toEqual(BITS);
    expect(lineSpec(v).fieldFormat).toEqual({
      [K('rx0')]: { unit: BITS, decimals: null, noValue: null },
    });
  });

  it('sides: a second unit dimension goes to an auto right axis', () => {
    const v = frame(
      vis([{ match: name('rx0'), set: { unit: { id: 'bits' } } }], { unit: { id: 'bytes' } }),
      [S('rx0'), S('tx0')],
    );
    expect(axis(v, 'left')?.unit).toEqual(BITS);
    const right = axis(v, 'right');
    expect(right).toBeDefined();
    expect(right?.unit).toBeUndefined();
    expect(lineSpec(v).seriesStyle?.[K('tx0')]?.axis).toBe('right');
    expect(lineSpec(v).seriesStyle?.[K('rx0')]).toBeUndefined();
    expect(v.unitsNote).toBeUndefined();
  });

  it('an isolated series keeps its format, its axis unit and its side', () => {
    const v = frame(
      vis([{ match: name('rx0'), set: { unit: { id: 'bits' } } }], { unit: { id: 'bytes' } }),
      [S('rx0'), S('tx0')],
    );
    const iso = panelFrame(v, K('tx0'));
    if (iso.spec.kind !== 'line') throw new Error('not a line');
    expect(iso.spec.fieldFormat).toEqual(lineSpec(v).fieldFormat);
    expect(iso.spec.axes?.find((a) => a.side === 'left')?.unit).toEqual(BITS);
    expect(iso.spec.seriesStyle?.[K('tx0')]?.axis).toBe('right');
  });

  it('sides: a third dimension stays left, with the note', () => {
    const v = frame(
      vis(
        [
          { match: name('rx0'), set: { unit: { id: 'bits' } } },
          { match: name('s0'), set: { unit: { id: 'seconds' } } },
        ],
        { unit: { id: 'bytes' } },
      ),
      [S('rx0'), S('tx0'), S('s0')],
    );
    const st = lineSpec(v).seriesStyle ?? {};
    expect(st[K('s0')]?.axis).toBeUndefined();
    expect(st[K('tx0')]?.axis).toBe('right');
    expect(v.unitsNote).toBe(true);
  });

  it('the automatic logarithmic axis counts the left axis’s values alone (#883)', () => {
    const over: Override[] = [
      { match: name('bars'), set: { unit: { id: 'bytes' } } },
      { match: name('p99'), set: { unit: { id: 's' } } },
    ];
    const bars = S('bars', [100, 200, 300]);
    const scales = (v: FrameView) => lineSpec(v).axes?.map((a) => [a.side, a.scale?.kind]);
    // A latency far below the bars, on the right: the left axis stays linear.
    const beside = frame(vis(over), [bars, S('p99', [0.01, 0.02, 0.03])]);
    expect(scales(beside)).toEqual([
      ['left', 'linear'],
      ['right', 'linear'],
    ]);
    // The left values themselves, whatever is on the right; a hidden series is on the left scale.
    const wide = frame(vis(over), [S('bars', [1, 200, 9000]), S('p99', [0, 1, 2])]);
    expect(scales(wide)?.[0]).toEqual(['left', 'log']);
    const hide: Override = { match: name('h'), set: { axisPlacement: 'hidden' } };
    expect(scales(frame(vis([hide]), [bars, S('h', [0.01, 0.02, 0.03])]))).toEqual([
      ['left', 'log'],
    ]);
  });

  it('sides: an explicit placement wins; a stored right axis keeps the sides', () => {
    const bits = { match: name('rx0'), set: { unit: { id: 'bits' } } };
    const series = [S('rx0'), S('tx0')];
    const left = frame(
      vis([bits, { match: name('tx0'), set: { axisPlacement: 'left' } }], {
        unit: { id: 'bytes' },
      }),
      series,
    );
    expect(axis(left, 'right')).toBeUndefined();
    expect(left.unitsNote).toBe(true);
    const stored = frame(
      vis([bits], { unit: { id: 'bytes' }, axes: { right: { label: 'R' } } }),
      series,
    );
    // #565: opening the drawn right axis to edit it moves no series.
    expect(lineSpec(stored).seriesStyle?.[K('tx0')]?.axis).toBe('right');
    expect(axis(stored, 'right')?.label).toBe('R');
    const explicit = frame(
      vis(
        [
          { match: name('rx0'), set: { unit: { id: 'bits' }, axisPlacement: 'right' } },
          { match: name('s0'), set: { unit: { id: 'seconds' } } },
        ],
        { unit: { id: 'bytes' } },
      ),
      [S('rx0'), S('tx0'), S('s0')],
    );
    const st = lineSpec(explicit).seriesStyle ?? {};
    expect([st[K('rx0')]?.axis, st[K('tx0')]?.axis, st[K('s0')]?.axis]).toEqual([
      'right',
      undefined,
      undefined,
    ]);
    expect(explicit.unitsNote).toBe(true);
  });

  it('sides: compatible units share an axis; time splits by base', () => {
    const bytes = frame(
      vis([{ match: name('b'), set: { unit: { id: 'bytesSI' } } }], { unit: { id: 'bytes' } }),
      [S('a'), S('b')],
    );
    expect(axis(bytes, 'right')).toBeUndefined();
    expect(bytes.unitsNote).toBeUndefined();
    const time = frame(
      vis([{ match: name('b'), set: { unit: { id: 'seconds' } } }], {
        unit: { id: 'milliseconds' },
      }),
      [S('a'), S('b')],
    );
    expect(lineSpec(time).seriesStyle?.[K('b')]?.axis).toBe('right');
    expect(axis(time, 'right')?.unit).toEqual({ kind: 'time', base: 's' });
  });

  it('identity: no fields, {} and no overrides change nothing', () => {
    const v29 = JSON.parse(
      readFileSync(
        join(process.cwd(), '..', 'api', 'fixtures', 'board-spec', 'v29-instant-kinds.json'),
        'utf8',
      ),
    ) as BoardSpec;
    const p = v29.panels[0];
    if (p === undefined || p.query === undefined) throw new Error('no panel');
    const run = { ...BASE, outcome: outcome([S('rx0', [1, 2, 3]), S('tx0', [4, 5, 6])]) };
    for (const kind of ['line', 'stat'] as const) {
      const plain: Vis = { ...p.vis, kind, options: {} };
      const none = panelView(run, plain, 'T');
      if (none.kind !== 'frame') throw new Error('not a frame');
      for (const fields of [{}, { overrides: [] }]) {
        const v = panelView(run, { ...plain, fields }, 'T');
        if (v.kind !== 'frame') throw new Error('not a frame');
        expect(withFields(v, { ...plain, fields })).toBe(v);
        expect(v.spec).toEqual(none.spec);
        expect(v.data).toEqual(none.data);
        const spec = v.spec as Record<string, unknown>;
        for (const k of ['fieldFormat', 'tileRange', 'seriesStyle', 'axes']) {
          expect(spec[k], `${kind} ${k}`).toBeUndefined();
        }
      }
      expect(withFields(none, plain)).toBe(none);
    }
  });

  it('display names reach the legend, the data and the held span', () => {
    const v = vis([{ match: name('rx0'), set: { displayName: '{{iface}} in' } }]);
    const series = [S('rx0'), S('tx0')];
    const plain = frame(v, series);
    const names = (f: FrameView) => legendRows(f.result, f.legendFormat).map((r) => r.name);
    expect(names(plain)).toEqual(['rx0 in', 'tx0']);
    const dataNames = (f: FrameView) =>
      f.data.kind === 'series' ? f.data.series.map((s) => s.name ?? null) : [];
    expect(dataNames(plain)).toContain('rx0 in');
    const o = outcome(series);
    const held: PanelOutcome = {
      ...o,
      held: o.result,
      fit: { fromMs: T0, toMs: T0 + 10_000 },
    };
    const stored = panelView({ ...BASE, outcome: held }, v, 'T');
    if (stored.kind !== 'frame') throw new Error('not a frame');
    expect(names(stored)).toEqual(['rx0 in', 'tx0']);
    expect(dataNames(stored)).toContain('rx0 in');
    const heldNames =
      stored.held?.kind === 'series' ? stored.held.series.map((s) => s.name ?? null) : [];
    expect(heldNames).toContain('rx0 in');
  });
});

// #565 (T28-001, T27-006): an override's style as the series' own.
describe('a style per series', () => {
  const own = (v: FrameView, k: string) => lineSpec(v).seriesStyle?.[K(k)]?.own;
  const MODES = { drawStyle: 'bars', fillOpacity: 40, lineWidth: 0 } as const;

  it('no style override changes nothing', () => {
    const over = [{ match: name('rx0'), set: { axisPlacement: 'right' as const, decimals: 2 } }];
    const v = frame(vis(over, { options: { stack: 'percent' } }), [S('rx0'), S('tx0')]);
    expect(lineSpec(v).seriesStyle).toEqual({ [K('rx0')]: { axis: 'right' } });
    expect(axis(v, 'left')?.unit).toBeUndefined();
    expect(lineSpec(v).style?.stack).toEqual({ mode: 'percent', group: 'A' });
  });

  it('an own style starts from what the series is drawn with', () => {
    const series = [S('a'), S('b')];
    const right = { axisPlacement: 'right' } as const;
    const at = (set: Override['set'], who = 'b') =>
      own(frame(vis([{ match: name(who), set }], { options: MODES }), series), who);
    // On the right beside a left one: the plain line, then the keys set.
    expect(at({ ...right, style: { lineWidth: 3 } })).toEqual({
      fill: null,
      stack: null,
      points: 'never',
      width: 3,
    });
    expect(at({ ...right, style: { drawStyle: 'bars' } })).toEqual({
      fill: null,
      stack: null,
      points: 'never',
      draw: 'bars',
    });
    // On the left: the panel's bars.
    const left = {
      fill: { opacity: 40, gradient: 'none' },
      stack: null,
      points: 'auto',
      draw: 'bars',
      width: 3,
    };
    expect(at({ style: { lineWidth: 3 } }, 'a')).toEqual(left);
    // Every series on the right: that is the one axis, so the panel's again.
    const all = frame(
      vis(
        [
          { match: { by: 'type', type: 'number' }, set: right },
          { match: name('b'), set: { style: { lineWidth: 3 } } },
        ],
        { options: MODES },
      ),
      series,
    );
    expect(own(all, 'b')).toEqual(left);
    // Opacity 0 removes the fill.
    expect(at({ style: { fillOpacity: 0 } }, 'a')?.fill).toBeNull();
  });

  it('a right series keeps its look when it is isolated from the legend', () => {
    const v = frame(
      vis([{ match: name('b'), set: { axisPlacement: 'right' } }], { options: MODES }),
      [S('a'), S('b')],
    );
    const iso = panelFrame(v, K('b')).spec;
    if (iso.kind !== 'line') throw new Error('not a line');
    // The panel's style is the plain line then: no series gets one of its own.
    expect(iso.style).toEqual({ fill: null, stack: null, points: 'never' });
    expect(iso.seriesStyle).toEqual({ [K('b')]: { axis: 'right' } });
    expect(swatchShapes(iso, [K('a'), K('b')])).toBeNull();
    const a = panelFrame(v, K('a')).spec;
    expect(a.kind === 'line' ? a.seriesStyle : null).toEqual(lineSpec(v).seriesStyle);
  });

  it('a panel in percent without a style per series stays in percent when one is isolated', () => {
    const v = frame(
      vis([{ match: name('b'), set: { axisPlacement: 'right' } }], {
        unit: { id: 'bytes' },
        options: { stack: 'percent' },
      }),
      [S('a'), S('b')],
    );
    const units = (spec: VisSpec) => [axisUnitOf(spec, 'left'), axisUnitOf(spec, 'right')];
    expect(units(v.spec)).toEqual([{ kind: 'percent' }, { kind: 'percent' }]);
    expect(units(panelFrame(v, K('b')).spec)).toEqual(units(v.spec));
    expect(units(panelFrame(v, K('a')).spec)).toEqual(units(v.spec));
  });

  it('beside own styles an isolated right series gets its plain line as its own', () => {
    const v = frame(
      vis(
        [
          { match: name('b'), set: { axisPlacement: 'right' } },
          { match: name('a'), set: { style: { lineWidth: 3 } } },
        ],
        { options: MODES },
      ),
      [S('a'), S('b')],
    );
    const iso = panelFrame(v, K('b')).spec;
    if (iso.kind !== 'line') throw new Error('not a line');
    expect(iso.style).toEqual(lineSpec(v).style);
    expect(iso.seriesStyle?.[K('b')]?.own).toEqual({ fill: null, stack: null, points: 'never' });
  });

  const PERCENT = { kind: 'percent' };
  const sideOf = (v: FrameView, k: string) => lineSpec(v).seriesStyle?.[K(k)]?.axis ?? 'left';

  it('a style never puts two units into one percent stack (code review B1, 4)', () => {
    const units: Override[] = ['c', 'd'].map((n) => ({
      match: name(n),
      set: { unit: { id: 'seconds' } },
    }));
    const at = (more: Override[]) => {
      const v = frame(
        vis([...units, ...more], { unit: { id: 'bytes' }, options: { stack: 'percent' } }),
        ['a', 'b', 'c', 'd'].map((n) => S(n)),
      );
      return [['a', 'b', 'c', 'd'].map((n) => sideOf(v, n)), v.unitsNote] as const;
    };
    const plain = at([]);
    expect(plain).toEqual([['left', 'left', 'right', 'right'], undefined]);
    expect(at([{ match: name('a'), set: { style: { lineWidth: 3 } } }])).toEqual(plain);
    // Both axes hold shares: a series that leaves its stack stays, and the header says so.
    expect(at([{ match: name('a'), set: { style: { stack: 'none' } } }])).toEqual([plain[0], true]);
    const styled = frame(
      vis([...units, { match: name('a'), set: { style: { stack: 'none' } } }], {
        unit: { id: 'bytes' },
        options: { stack: 'percent' },
      }),
      ['a', 'b', 'c', 'd'].map((n) => S(n)),
    );
    // The axis reads as the series that stayed do.
    expect(axis(styled, 'left')?.unit).toEqual(PERCENT);
    expect(axis(styled, 'right')?.unit).toEqual(PERCENT);
  });

  it('another stack group of the panel is settled anew over the same answer (#883)', () => {
    const over: Override[] = [
      { match: name('c'), set: { unit: { id: 'seconds' }, axisPlacement: 'left' } },
      { match: name('d'), set: { style: { stack: 'percent', stackGroup: 'B' } } },
    ];
    const all = ['a', 'b', 'c', 'd'].map((n) => S(n, [1, 1, 1]));
    const one = outcome(all);
    const shares = (stackGroup: string, of: typeof one) => {
      const v = vis(over, { unit: { id: 'bytes' }, options: { stack: 'percent', stackGroup } });
      const view = panelView({ ...BASE, outcome: of }, v, 'T');
      if (view.kind !== 'frame') throw new Error(view.kind);
      return JSON.stringify(lineSpec(view).seriesStyle);
    };
    shares('A', one);
    expect(shares('B', one)).toBe(shares('B', outcome(all)));
  });

  it('a third unit has a percent stack of its own, as plain lines (#883)', () => {
    const unit = (n: string, id: string): Override => ({ match: name(n), set: { unit: { id } } });
    const over = [unit('c', 'seconds'), unit('d', 'percent'), unit('e', 'percent')];
    const all = ['a', 'b', 'c', 'd', 'e'].map((n) => S(n, [1, 1, 1]));
    const v = frame(
      vis(over, { unit: { id: 'bytes' }, options: { stack: 'percent', fillOpacity: 70 } }),
      all,
    );
    const spec = lineSpec(v);
    expect(['a', 'b', 'c', 'd', 'e'].map((n) => sideOf(v, n))).toEqual([
      'left',
      'left',
      'right',
      'left',
      'left',
    ]);
    // Halves of their own unit, not quarters of a pile with the bytes.
    const drawn = drawnOf(all, spec);
    expect(drawn.series.map((s) => s.values[0])).toEqual([50, 100, 100, 50, 100]);
    expect(spec.seriesStyle?.[K('d')]?.own?.fill).toBeNull();
    expect(spec.seriesStyle?.[K('a')]?.own).toBeUndefined();
    // Both axes still show shares, and the header says that units are mixed.
    expect(axisUnitOf(spec, 'left')).toEqual(PERCENT);
    expect(axisUnitOf(spec, 'right')).toEqual(PERCENT);
    expect(v.unitsNote).toBe(true);
    // Two units placed on the right by hand are no pile either.
    const right = (n: string, id: string): Override => ({
      match: name(n),
      set: { unit: { id }, axisPlacement: 'right' },
    });
    const byHand = lineSpec(
      frame(
        vis([right('b', 'seconds'), right('c', 'percent')], { options: { stack: 'percent' } }),
        all.slice(0, 3),
      ),
    );
    expect(drawnOf(all.slice(0, 3), byHand).series.map((s) => s.values[0])).toEqual([
      100, 100, 100,
    ]);
  });

  it.each(['limit', 'web', 'worker'])(
    'whichever series leaves a percent stack, the others stay as they are: %s',
    (gone) => {
      const all = ['limit', 'web', 'worker'];
      const v = frame(
        vis([{ match: name(gone), set: { style: { stack: 'none', lineStyle: 'dash' } } }], {
          unit: { id: 'bytes' },
          options: { stack: 'percent', fillOpacity: 70 },
        }),
        all.map((n) => S(n)),
      );
      for (const n of all) expect(sideOf(v, n)).toBe(n === gone ? 'right' : 'left');
      expect(axis(v, 'left')?.unit).toEqual(PERCENT);
      expect(axisUnitOf(v.spec, 'right').kind).toBe('bytes');
      expect(v.unitsNote).toBeUndefined();
      const split = lineSides(
        vis([{ match: name(gone), set: { style: { stack: 'none' } } }], {
          options: { stack: 'percent' },
        }),
        all.map((n) => ({
          key: n,
          displayName: n,
          unit: { kind: 'none' },
          axisPlacement: 'left',
          placementSet: false,
          style: n === gone ? { stack: 'none' } : null,
          decimals: null,
          noValue: null,
          min: null,
          max: null,
        })) as never,
      );
      expect(split).toEqual(all.map((n) => n === gone));
    },
  );

  it('percent moves another unit right, and each axis has its unit', () => {
    const v = frame(
      vis(
        [
          {
            match: name('total'),
            set: { unit: { id: 'bytes' }, style: { stack: 'none', drawStyle: 'line' } },
          },
        ],
        { options: { stack: 'percent' } },
      ),
      [S('a'), S('b'), S('total')],
    );
    expect(lineSpec(v).seriesStyle?.[K('total')]?.axis).toBe('right');
    expect(axis(v, 'left')?.unit).toEqual({ kind: 'percent' });
    expect(axis(v, 'right')?.unit?.kind).toBe('bytes');
    expect(v.unitsNote).toBeUndefined();
  });

  it('the limits of all series do not follow one apart to an axis of another unit (review B2, 1)', () => {
    const at = (
      all: { min: number; max: number },
      set: Override['set'],
      o: Partial<Vis> = {},
      unit: 'bytes' | 'percent' = 'bytes',
    ) => {
      const base = vis([{ match: name('b'), set }], { unit: { id: unit }, ...o });
      const v = frame({ ...base, fields: { ...base.fields, defaults: all } }, [S('a'), S('b')]);
      expect(sideOf(v, 'b')).toBe('right');
      return { left: limits(axis(v, 'left')), right: limits(axis(v, 'right')) };
    };
    const into = { style: { stack: 'percent' } } as const;
    const out = { style: { stack: 'none' } } as const;
    const percent = { options: { stack: 'percent' } } as const;
    const bytes = { min: 0, max: 5e9 };
    const shares = { min: 0, max: 100 };
    const none = [null, null];
    expect(at(bytes, into)).toEqual({ left: [0, 5e9], right: none });
    expect(at(shares, out, percent)).toEqual({ left: [0, 100], right: none });
    // Its own limits do, the same value as all series' too.
    expect(at(bytes, { ...into, max: 50 }).right).toEqual([null, 50]);
    expect(at(shares, { ...out, max: 100 }, percent).right).toEqual([null, 100]);
    // So do the right axis's, and all series' where the unit is the same.
    const stored = { axes: { right: { min: 1, max: 9 } } };
    expect(at(bytes, into, stored).right).toEqual([1, 9]);
    expect(at(shares, into, {}, 'percent').right).toEqual([0, 100]);
    // Placed by hand, the same.
    expect(at(bytes, { ...into, axisPlacement: 'right' }).right).toEqual(none);
  });

  it.each(['a', 'b'])(
    'the only one in a percent stack leaves the others where they are: %s',
    (one) => {
      const v = frame(vis([{ match: name(one), set: { style: { stack: 'percent' } } }]), [
        S('a'),
        S('b'),
      ]);
      const other = one === 'a' ? 'b' : 'a';
      expect([sideOf(v, one), sideOf(v, other)]).toEqual(['right', 'left']);
      expect(axis(v, 'right')?.unit).toEqual(PERCENT);
      expect(axis(v, 'left')?.unit).toBeUndefined();
    },
  );
});

// #565 part C: the plans of the tile and category kinds are cached, by their fields too.
describe('unit:tile-fields panel plan', () => {
  const KINDS = ['gauge', 'bullet', 'bargauge', 'barchart', 'pie'] as const;
  const TWO = [S('rx0', [40]), S('tx0', [60])];
  const over = (set: Override['set']): Vis['fields'] => ({
    overrides: [{ match: name('rx0'), set }],
  });
  const planOf = (v: PanelView): object => {
    if (v.kind === 'frame') return v.data;
    if (v.kind === 'category' || v.kind === 'pie' || v.kind === 'bargauge') return v.model;
    throw new Error(v.kind);
  };
  const specOf = (v: PanelView): VisSpec => {
    if (v.kind === 'frame') return v.spec;
    if (v.kind === 'category' || v.kind === 'pie' || v.kind === 'bargauge') return v.model.spec;
    throw new Error(v.kind);
  };

  it.each(KINDS)('plan cache of a %s', (kind) => {
    const run = { ...BASE, outcome: outcome(TWO) };
    const at = (fields?: Vis['fields']): PanelView =>
      panelView(
        run,
        { kind, legendFormat: '{{iface}}', ...(fields === undefined ? {} : { fields }) },
        'T',
      );
    const one = planOf(at(over({ decimals: 1 })));
    const two = planOf(at(over({ decimals: 2 })));
    expect(two).not.toBe(one);
    expect(planOf(at(over({ decimals: 2 })))).toBe(two);
    expect(specOf(at(over({ decimals: 2 })))).toMatchObject({
      fieldFormat: { [K('rx0')]: { decimals: 2 } },
    });
    // Without a configuration, and with an empty one, the plan is the one of before.
    expect(planOf(at({}))).toBe(planOf(at()));
    expect(specOf(at())).not.toHaveProperty('fieldFormat');
    expect(specOf(at())).not.toHaveProperty('tileScale');
  });

  it.each(KINDS)('the fields of a %s are its tiles, bars or slices before any new name', (kind) => {
    const run = { ...BASE, outcome: outcome(TWO) };
    const v = panelView(run, { kind, legendFormat: '{{iface}}' }, 'T');
    expect(
      fieldInfosOf(v)
        ?.map((f) => f.shownName)
        .sort(),
    ).toEqual(['rx0', 'tx0']);
  });

  it('several queries: a field knows its own', () => {
    const o = outcome(TWO);
    const sources = {
      all: { ref: 'A' as const, rateApplied: false },
      byKey: new Map([[K('tx0'), { ref: 'B' as const, rateApplied: true }]]),
    };
    for (const kind of KINDS.slice(0, 3)) {
      const v = panelView(
        { ...BASE, outcome: { ...o, sources } },
        {
          kind,
          unit: { id: 'percent' },
          fields: {
            overrides: [{ match: { by: 'query', ref: 'B' }, set: { unit: { id: 'bytes' } } }],
          },
        },
        'T',
      );
      expect(specOf(v)).toMatchObject({
        fieldFormat: { [K('tx0')]: { unit: { kind: 'bytes', perSecond: true } } },
      });
    }
  });

  it('the header’s chip does not judge a tile that the thresholds do not', () => {
    const health = (series: readonly SeriesFrame[], set: Override['set']): string | null =>
      panelHealth(
        panelView(
          { ...BASE, outcome: outcome(series) },
          {
            kind: 'gauge',
            unit: { id: 'percent' },
            thresholds: { direction: 'above', steps: [{ value: 30, state: 'failing', label: '' }] },
            fields: { overrides: [{ match: { by: 'type', type: 'number' }, set }] },
          },
          'T',
        ),
      );
    expect(health([S('rx0', [40])], { decimals: 1 })).toBe('failing');
    expect(health([S('rx0', [40])], { unit: { id: 'bytes' } })).toBeNull();
    expect(health(TWO, { unit: { id: 'bytes' } })).toBeNull();
    expect(health(TWO, { decimals: 1 })).toBe('failing');
  });
});
