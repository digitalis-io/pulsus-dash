/**
 * unit:distinct-colours, the surfaces (#888; T02-005, T22-004, T28-004): one settled colour a series on all that draws
 * or names it, in the panel's spec and never in its data; nothing where nothing clashes.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, FieldOverride } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import { CALM_SERIES, seriesColourIndex, seriesColourOf } from '../engine/canvas2d/seriesColour';
import { seriesRows } from '../explore/seriesRows';
import { metricPlan } from '../explore/logsRun';
import { C0, R_A, T0 } from '../test/rangeFixtures';
import { fromRange, type ExploreResult, type VisKind } from '../vis/autovis';
import { coloursOn, distinctPlan, drawnColours } from '../vis/distinctColours';
import { resolveFields } from '../vis/fields';
import { panelUnits } from '../vis/units';
import { fieldInfosOf } from './panelFields';
import {
  colouredBy,
  legendRows,
  panelFrame,
  panelView,
  seriesFrameView,
  type PanelView,
} from './panelRun';
import type { PanelRun } from './usePanelRun';

type Vis = DataPanelSpec['vis'];
/** A series named `id` whose key's own colour is `own`; keys sort by `id`. */
const S = (
  id: number,
  own: number,
  values: readonly number[] = [id, id + 1, id + 2],
  labels: Record<string, string> = {},
): SeriesFrame => ({
  key: `${id.toString(16).padStart(15, '0')}${String(own)}`,
  labels: { svc: String(id), ...labels },
  timestamps: Float64Array.of(T0, T0 + 5_000, T0 + 10_000),
  values: Float64Array.from(values),
});
const RUN: PanelRun = {
  text: 'x',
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
const answer = (series: readonly SeriesFrame[]): ExploreResult =>
  fromRange({ ...R_A, series, completeness: C0 });
const viewOf = (
  vis: Vis,
  series: readonly SeriesFrame[],
  held?: readonly SeriesFrame[],
  title = 'T',
): PanelView =>
  panelView(
    {
      ...RUN,
      outcome: {
        key: ['p', 1],
        planned: { ...R_A.planned, rateApplied: false },
        result: answer(series),
        ...(held === undefined ? {} : { held: answer(held) }),
      },
    },
    vis,
    title,
  );
function frame(
  vis: Vis,
  series: readonly SeriesFrame[],
  held?: readonly SeriesFrame[],
  title?: string,
) {
  const v = viewOf(vis, series, held, title);
  if (v.kind !== 'frame') throw new Error(`not a frame: ${v.kind}`);
  return v;
}
const chosen = (id: number, n: number): FieldOverride => ({
  match: { by: 'name', name: String(id) },
  set: { colour: { mode: 'fixed', token: `series-${String(n)}` as 'series-1' } },
});
const of = (kind: Vis['kind'], ...overrides: FieldOverride[]): Vis => ({
  kind,
  legendFormat: '{{svc}}',
  ...(overrides.length === 0 ? {} : { fields: { overrides } }),
});

/** Three of one colour and one of the next. */
const [A, B, C, D] = [S(1, 3), S(2, 3), S(3, 3), S(4, 4)];
const ALL = [A, B, C, D];
const WANT = [3, 5, 6, 4];

describe('unit:distinct-colours, a line and bars over time', () => {
  it.each(['line', 'bars'] as const)('%s: spec, legend, isolation and data', (kind) => {
    const v = frame(of(kind), ALL);
    expect(ALL.map((s) => seriesColourOf(v.spec, s))).toEqual(WANT);
    expect(coloursOn(v.spec)).toEqual({ [B.key]: 5, [C.key]: 6 });
    const rows = legendRows(v.result, v.legendFormat, v.spec);
    expect(rows.map((r) => r.colourIndex)).toEqual(WANT);
    expect(legendRows(v.result, v.legendFormat, v.spec)).toBe(rows);
    // On its own the series has the colour that it has among the others.
    const alone = panelFrame(v, C.key);
    expect(alone.data.kind === 'series' && alone.data.series.map((s) => s.key)).toEqual([C.key]);
    expect(seriesColourOf(alone.spec, C)).toBe(6);
    // Never in the data, which would be uploaded again.
    expect(JSON.stringify(v.data)).not.toContain('olour');
  });

  it.each(['line', 'bars'] as const)(
    '%s: where nothing clashes the spec has no colours',
    (kind) => {
      const v = frame(of(kind), [A, D, S(5, 0)]);
      expect(v.spec).not.toHaveProperty('seriesStyle');
      expect(v.spec).not.toHaveProperty('colours');
      expect(coloursOn(v.spec)).toBeUndefined();
    },
  );

  it('a refresh with the same series, in another order and with other values, has the same spec text', () => {
    for (const vis of [of('line'), of('bars'), of('line', chosen(1, 8), chosen(4, 8))]) {
      const next = [D, B, A, C].map((s) => ({ ...s, values: s.values.map((x) => 100 - x) }));
      expect(JSON.stringify(frame(vis, next).spec)).toBe(JSON.stringify(frame(vis, ALL).spec));
    }
  });

  it('chosen ones stay and may be alike; the others go round them; the picker still tells them apart', () => {
    const vis = of('line', chosen(1, 5), chosen(2, 5));
    const v = frame(vis, ALL);
    expect(ALL.map((s) => seriesColourOf(v.spec, s))).toEqual([4, 4, 3, 5]);
    const infos = fieldInfosOf(v) ?? [];
    expect(resolveFields(vis, 'line', infos).map((f) => f.colour)).toEqual([
      4,
      4,
      undefined,
      undefined,
    ]);
  });

  it('a series only outside the time shown moves none that is shown', () => {
    const v = frame(of('line'), [B, C], [A, B, C]);
    const shown = frame(of('line'), [B, C]);
    for (const s of [B, C]) expect(seriesColourOf(v.spec, s)).toBe(seriesColourOf(shown.spec, s));
    expect(new Set([A, B, C].map((s) => seriesColourOf(v.spec, s))).size).toBe(3);
    expect(fieldInfosOf(v)?.map((f) => f.beyond)).toEqual([true, undefined, undefined]);
  });

  it('a rule’s backtest is the same', () => {
    const v = seriesFrameView('line', answer(ALL), of('line'), 'T');
    if (v.kind !== 'frame') throw new Error(v.kind);
    expect(ALL.map((s) => seriesColourOf(v.spec, s))).toEqual(WANT);
  });
});

describe('unit:distinct-colours, Explore, a rule’s preview and an alert’s chart', () => {
  const plan = (vis: VisKind, isolatedKey: string | null = null) =>
    distinctPlan(vis, answer(ALL), {
      isolatedKey,
      title: 'T',
      units: panelUnits(undefined, vis, false),
    });

  it('their plan has the settled colours, one series alone too; the table has the same', () => {
    for (const vis of ['line', 'bars'] as const) {
      const { spec } = plan(vis);
      const alone = plan(vis, C.key).spec;
      if (spec === null || alone === null) throw new Error('no spec');
      expect(ALL.map((s) => seriesColourOf(spec, s))).toEqual(WANT);
      expect(seriesColourOf(alone, C)).toBe(6);
    }
    expect(seriesRows(answer(ALL)).map((r) => r.colourIndex)).toEqual(WANT);
    const logs = metricPlan({
      series: ALL,
      stepMs: 5_000,
      completeness: C0,
    } as unknown as Parameters<typeof metricPlan>[0]);
    expect(logs.spec !== null && coloursOn(logs.spec)).toEqual({ [B.key]: 5, [C.key]: 6 });
  });
});

describe('unit:distinct-colours, tiles, bars and slices', () => {
  it.each(['barchart', 'bargauge', 'pie'] as const)('%s', (kind) => {
    const marks = (vis: Vis, series: readonly SeriesFrame[]): Record<string, number> => {
      const v = viewOf(vis, series);
      if (v.kind !== 'category' && v.kind !== 'pie' && v.kind !== 'bargauge')
        throw new Error(v.kind);
      return Object.fromEntries(v.model.all.map((r) => [r.name, seriesColourIndex(r)]));
    };
    const want = { 1: 3, 2: 5, 3: 6, 4: 4 };
    expect(marks(of(kind), ALL)).toEqual(want);
    // By another value and another order.
    expect(marks(of(kind), [D, C, B, S(1, 3, [900])])).toEqual(want);
    expect(marks(of(kind, chosen(2, 4)), ALL)).toEqual({ 1: 5, 2: 3, 3: 6, 4: 4 });
  });

  it.each(['barchart', 'bargauge', 'pie', 'gauge'] as const)(
    '%s: a value that crosses a threshold changes no other mark’s colour',
    (kind) => {
      const thresholds: Vis['thresholds'] = {
        direction: 'above',
        steps: [{ value: 50, state: 'failing', label: '' }],
      };
      const colours = (a: SeriesFrame): (number | undefined)[] => {
        const v = viewOf({ ...of(kind), thresholds }, [a, B]);
        const all = v.kind === 'frame' ? (v.stat?.all ?? []) : 'model' in v ? v.model.all : [];
        return [...all].sort((x, y) => (x.key < y.key ? -1 : 1)).map((x) => seriesColourIndex(x));
      };
      expect(colours(S(1, 3, [99, 99, 99]))).toEqual(colours(A));
      expect(colours(A)).toEqual([3, 4]);
    },
  );

  it('a stat: its calm colours, all told apart up to five; one alone has its title’s', () => {
    const colours = (series: readonly SeriesFrame[], title = 'T'): (number | undefined)[] => {
      const v = frame(of('stat'), series, undefined, title);
      const drawn = drawnColours(v.spec, v.data);
      return series.map((s) => drawn?.[s.key]);
    };
    const five = [1, 2, 3, 4, 5].map((id) => S(id, 1));
    const got = colours(five);
    expect([...got].sort()).toEqual([...CALM_SERIES]);
    expect(colours([...five].reverse())).toEqual([...got].reverse());
    // A level has no colour of its own here: two that would look alike don't.
    const levels = [S(1, 0, [1], { level: 'error' }), S(2, 0, [1], { level: 'info' })];
    expect(new Set(colours(levels)).size).toBe(2);
    // The totals of two queries have no labels: the panel's title gives both one colour.
    const total = (id: number): SeriesFrame => ({ ...S(id, id), labels: {} });
    expect(new Set(colours([total(1), total(2)])).size).toBe(2);
    expect(colours([A], 'Load')).toEqual(colours([D], 'Load'));
  });

  it('a stat’s tiles are the same data from render to render, and the planned ones where none clashes', () => {
    const five = [1, 2, 3].map((id) => S(id, 1));
    const result = answer(five);
    const at = (r: ExploreResult) =>
      panelView(
        { ...RUN, outcome: { key: ['p', 1], planned: R_A.planned, result: r } },
        of('stat'),
        '10.0.0.1',
      );
    const [v, w] = [at(result), at(result)];
    if (v.kind !== 'frame' || w.kind !== 'frame') throw new Error('no frame');
    expect(v.data).toBe(w.data);
    // By the stored title, whose variable has another value: as a panel with that very title.
    const stored = colouredBy(v, '$host');
    if (stored.kind !== 'frame') throw new Error('no frame');
    expect(new Set(Object.values(drawnColours(stored.spec, stored.data) ?? {})).size).toBe(3);
    const plain = frame(of('stat'), [S(1, 0), S(2, 1)]);
    expect(JSON.stringify(plain.data)).not.toContain('colourIndex');
  });
});
