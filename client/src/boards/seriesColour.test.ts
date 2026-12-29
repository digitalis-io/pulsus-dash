/**
 * unit:series-colour (#888 D4; T28-004, T22-004, VIZ-140): a colour of its own for a series, tile, bar or slice: who
 * wins, one colour on every surface, what a change of kind holds back by its value, and which name the legend's
 * picker stores it under.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, DataVisKind, FieldColour, FieldOverride } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import { keyHash } from '../dev/keyHash';
import { groundOf, lightOf } from '../engine/canvas2d/statGround';
import { themeColours } from '../engine/canvas2d/palette';
import { seriesColourIndex, seriesColourOf } from '../engine/canvas2d/seriesColour';
import { colourNote } from '../pages/board/colourNote';
import { C0, R_A, T0 } from '../test/rangeFixtures';
import { fromRange } from '../vis/autovis';
import { resolveFields, type FieldInfo, type FieldSources } from '../vis/fields';
import { styleGroups } from '../vis/style';
import { formatColumn } from './columnFormat';
import { COLOUR_TOKENS, FIELD_KINDS, MAX_FIELD_OVERRIDES, tokensOf } from './fields';
import { changeKind, type HeldFields } from './heldFields';
import { heldUndo } from './heldUndo';
import { seriesInfosOf } from './panelFields';
import { legendRows, panelFrame, panelView, type PanelView } from './panelRun';
import { seriesTarget } from './seriesTarget';
import { checkBoardSpec } from './spec';
import type { PanelRun } from './usePanelRun';

type Vis = DataPanelSpec['vis'];
type FrameView = Extract<PanelView, { kind: 'frame' }>;
const c = (n: number): FieldColour => ({
  mode: 'fixed',
  token: COLOUR_TOKENS[n - 1] ?? 'series-1',
});
const own = (name: string, n: number): FieldOverride => ({
  match: { by: 'name', name },
  set: { colour: c(n) },
});
const S = (labels: Record<string, string>, values: readonly number[] = [1, 2, 3]): SeriesFrame => ({
  key: keyHash(labels),
  labels,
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
const viewOf = (vis: Vis, series: readonly SeriesFrame[]): PanelView =>
  panelView(
    {
      ...RUN,
      outcome: {
        key: ['p', 1],
        planned: { ...R_A.planned, rateApplied: false },
        result: fromRange({ ...R_A, series, completeness: C0 }),
      },
    },
    vis,
    'T',
  );
const frame = (vis: Vis, series: readonly SeriesFrame[]): FrameView => {
  const v = viewOf(vis, series);
  if (v.kind !== 'frame') throw new Error(`not a frame: ${v.kind}`);
  return v;
};
const A = S({ svc: 'a' });
const B = S({ svc: 'b' });
const ERR = S({ level: 'error', svc: 'e' });
const line = (...overrides: FieldOverride[]): Vis => ({
  kind: 'line',
  legendFormat: '{{svc}}',
  ...(overrides.length === 0 ? {} : { fields: { overrides } }),
});

describe('unit:series-colour, a line', () => {
  it('the last override wins, before the level and the key; the data stay the same object', () => {
    const plain = frame(line(), [A, B, ERR]);
    const v = frame(line(own('a', 8), own('e', 1), own('a', 2)), [A, B, ERR]);
    if (v.spec.kind !== 'line') throw new Error('no line');
    expect(v.spec.seriesStyle).toEqual({ [A.key]: { colour: 1 }, [ERR.key]: { colour: 0 } });
    expect(v.data).toStrictEqual(plain.data);
    // No style of its own: one group, no second axis, no shape of a swatch.
    const keys = [A, B, ERR].map((s) => s.key);
    expect(styleGroups(v.spec, keys)).toHaveLength(1);
    expect(v.spec.axes).toEqual(plain.spec.kind === 'line' ? plain.spec.axes : null);
    // Without one, the spec is what it was.
    expect(frame(line(), [A, B]).spec).not.toHaveProperty('seriesStyle');
  });

  it('chart, legend and an isolated series agree', () => {
    const v = frame(line(own('a', 6)), [A, B]);
    for (const at of [v, panelFrame(v, A.key)]) {
      expect(seriesColourOf(at.spec, A)).toBe(5);
      expect(seriesColourOf(at.spec, B)).toBe(seriesColourIndex(B));
    }
    const rows = legendRows(v.result, v.legendFormat, v.spec);
    expect(rows.map((r) => r.colourIndex)).toEqual([5, seriesColourIndex(B)]);
    // Stable while nothing changes, and the plain rows are untouched.
    expect(legendRows(v.result, v.legendFormat, v.spec)).toBe(rows);
    expect(legendRows(v.result, v.legendFormat)[0]?.colourIndex).toBe(seriesColourIndex(A));
  });
});

describe('unit:series-colour, a rated query beside one that is not', () => {
  const outcome = {
    key: ['p', 1],
    planned: { ...R_A.planned, rateApplied: true },
    result: fromRange({ ...R_A, series: [A, B], completeness: C0 }),
    sources: {
      all: { ref: 'A', rateApplied: true },
      byKey: new Map([
        [A.key, { ref: 'A', rateApplied: true }],
        [B.key, { ref: 'B', rateApplied: false }],
      ]),
    } as FieldSources,
  };
  const of = (vis: Vis): PanelView => panelView({ ...RUN, outcome }, vis, 'T');
  const lineOf = (vis: Vis) => {
    const v = of(vis);
    if (v.kind !== 'frame' || v.spec.kind !== 'line') throw new Error(v.kind);
    return v;
  };

  it('a line: only the colour slots change, whoever wrote the colours', () => {
    const plain = lineOf(line());
    // From the legend.
    const all = seriesInfosOf(plain, outcome.sources);
    const [a] = all;
    const to = a === undefined ? 'twins' : seriesTarget(a, all);
    if (a === undefined || typeof to === 'string') throw new Error('no name');
    const pressed = formatColumn(line(), null, a, { colour: c(6) }, to)?.vis ?? line();
    // As the import writes them: names in one pattern, and one colour for all.
    const joined: FieldOverride[] = [
      { match: { by: 'type', type: 'number' }, set: { colour: c(3) } },
      { match: { by: 'regex', pattern: '^(a|x)$' }, set: { colour: c(6) } },
    ];
    for (const vis of [pressed, line(...joined)]) {
      const v = lineOf(vis);
      const { seriesStyle, ...rest } = v.spec as Extract<typeof v.spec, { kind: 'line' }>;
      expect(rest).toEqual(plain.spec);
      expect(
        Object.values(seriesStyle ?? {}).every((s) => Object.keys(s).join() === 'colour'),
      ).toBe(true);
      expect(seriesColourOf(v.spec, A)).toBe(5);
      expect(v.unitsNote).toBeUndefined();
    }
  });

  it('tiles, bars and slices: no format of their own', () => {
    for (const kind of ['stat', 'bargauge', 'barchart', 'pie'] as const) {
      const bare: Vis = { kind, legendFormat: '{{svc}}' };
      const [x, y] = [of(bare), of({ ...bare, fields: { overrides: [own('a', 7)] } })];
      const specOf = (v: PanelView) =>
        v.kind === 'frame' ? v.spec : 'model' in v ? (v.model as { spec: unknown }).spec : v;
      expect(specOf(y), kind).toEqual(specOf(x));
    }
  });
});

describe('unit:series-colour, tiles, bars and slices', () => {
  const COLOURS = themeColours('dark');
  const spec = { colourMode: 'background', title: 'T' } as const;

  it('a stat: all tiles, then one; a state wins, ok included', () => {
    const vis: Vis = {
      kind: 'stat',
      legendFormat: '{{svc}}',
      fields: { defaults: { colour: c(5) }, overrides: [own('b', 7)] },
    };
    const tiles = frame(vis, [A, B]).stat?.all ?? [];
    expect(tiles.map((x) => (x as { colourIndex?: number }).colourIndex)).toEqual([4, 6]);
    const [a] = tiles;
    if (a === undefined || !('spark' in a)) throw new Error('no tile');
    const plain = { ...a };
    delete (plain as { colourIndex?: number }).colourIndex;
    const ground = (state: typeof a.state, x = a) =>
      groundOf(COLOURS, spec, { ...x, state }, false);
    expect(ground(null)).not.toEqual(ground(null, plain));
    // A healthy value under thresholds is green, whatever colour the tile has.
    for (const s of ['ok', 'watch', 'degraded', 'failing'] as const) {
      expect(ground(s)).toEqual(ground(s, plain));
      expect(
        lightOf(
          COLOURS,
          { ...spec, kind: 'stat', unit: { kind: 'none' } },
          { ...a, state: s },
          false,
        ),
      ).toBe(
        lightOf(
          COLOURS,
          { ...spec, kind: 'stat', unit: { kind: 'none' } },
          { ...plain, state: s },
          false,
        ),
      );
    }
    // One tile on its own has it too, in place of its title's.
    expect(groundOf(COLOURS, spec, { ...a, state: null }, true)).toEqual(ground(null));
  });

  it('bars; and a pie, whose other slices choose among the colours left', () => {
    const over = [own('a', 6)];
    for (const kind of ['bargauge', 'barchart'] as const) {
      const v = viewOf({ kind, legendFormat: '{{svc}}', fields: { overrides: over } }, [A, B]);
      if (v.kind !== 'bargauge' && v.kind !== 'category') throw new Error(v.kind);
      const rows = v.model.all;
      expect(rows.map((r) => [r.name, r.colourIndex]).sort()).toEqual([
        ['a', 5],
        ['b', undefined],
      ]);
    }
    const other = S({ level: 'error', svc: 'z' });
    // `a` takes what B would have had.
    const taken = seriesColourIndex(B) + 1;
    const v = viewOf(
      { kind: 'pie', legendFormat: '{{svc}}', fields: { overrides: [own('a', taken)] } },
      [A, B, other],
    );
    if (v.kind !== 'pie') throw new Error(v.kind);
    const of = (n: string) => v.model.all.find((r) => r.name === n)?.colourIndex;
    expect(of('a')).toBe(taken - 1);
    expect(of('b')).not.toBe(taken - 1);
    expect(new Set([of('a'), of('b'), of('z')]).size).toBe(3);
  });

  it('a gauge, a bullet and a table have none, whatever is stored', () => {
    const f: FieldInfo = {
      key: 'k',
      shownName: 'a',
      labelText: 'a',
      labels: {},
      type: 'number',
      source: { ref: 'A', rateApplied: false },
    };
    for (const kind of ['tiles', 'table'] as const)
      expect(
        resolveFields({ kind: 'gauge', fields: { overrides: [own('a', 3)] } }, kind, [f])[0],
      ).not.toHaveProperty('colour');
  });

  it('says where a colour does not show', () => {
    const thresholds = {
      direction: 'above' as const,
      steps: [{ value: 1, state: 'failing' as const, label: '' }],
    };
    const states = 'Thresholds colour this panel: this colour doesn’t show.';
    for (const kind of ['stat', 'bargauge', 'barchart', 'pie'] as const) {
      expect(colourNote({ kind, thresholds })).toBe(states);
      expect(colourNote({ kind })).toBeNull();
    }
    expect(colourNote({ kind: 'line', thresholds })).toBeNull();
    for (const colourBy of ['value', 'thresholds'] as const)
      expect(colourNote({ kind: 'line', options: { colourBy } })).toBe(
        'The chart is coloured by value: this colour shows only on a second axis.',
      );
    // It ignores the thresholds.
    const none = (options: object) =>
      colourNote({ kind: 'stat', thresholds, options: { colourMode: 'none', ...options } });
    expect(none({})).toMatch(/only the trend line/);
    // Without a trend it shows nowhere.
    for (const o of [{ graphMode: 'none' }, { queryType: 'instant' }])
      expect(none(o)).toBe('This panel’s colour is None: this colour doesn’t show.');
    // A bar whose unit isn't the panel's isn't judged by the panel's thresholds, one with its own is.
    const bar = { kind: 'bargauge', unit: { id: 'percent' }, thresholds } as const;
    expect(colourNote(bar, false)).toBeNull();
    expect(colourNote({ kind: 'bargauge' }, true)).toBe(states);
    expect(colourNote(bar)).toBe(states);
  });
});

describe('unit:series-colour, a change of kind (T28 §4.7)', () => {
  const valid = (vis: Vis) =>
    checkBoardSpec({
      title: 'B',
      panels: [
        {
          id: 'p',
          title: 'A',
          grid: { x: 0, y: 0, w: 6, h: 6 },
          query: { lang: 'promql', text: 'up' },
          vis,
        },
      ],
      sections: [],
    });

  it('a stat holds a warm colour back by its value and gives it back', () => {
    const vis: Vis = { kind: 'line', fields: { overrides: [own('a', 6), own('b', 1)] } };
    const stat = changeKind(vis, null, 'stat');
    expect(stat.vis.fields?.overrides).toEqual([own('b', 1)]);
    expect(stat.held?.overrides).toEqual([{ at: 0, kept: false, override: own('a', 6) }]);
    expect(changeKind(stat.vis, stat.held, 'line')).toEqual({ vis, held: null });
  });

  it('a stat’s colour for all tiles is held on every kind but a bar gauge, not taken for a newer version’s', () => {
    const vis: Vis = { kind: 'stat', fields: { defaults: { colour: c(5), decimals: 1 } } };
    for (const kind of FIELD_KINDS.filter(
      (k) => k !== 'stat' && k !== 'bargauge',
    ) as DataVisKind[]) {
      const to = changeKind(vis, null, kind);
      expect(to.vis.fields, kind).toEqual({ defaults: { decimals: 1 } });
      expect(to.held?.defaults, kind).toEqual({ colour: c(5) });
      expect(changeKind(to.vis, to.held, 'stat')).toEqual({ vis, held: null });
    }
    expect(changeKind(vis, null, 'bargauge')).toEqual({
      vis: { ...vis, kind: 'bargauge' },
      held: null,
    });
  });

  it('every kind to every kind is a valid panel, and back is the panel it was', () => {
    for (const from of FIELD_KINDS as DataVisKind[]) {
      const takes = !['gauge', 'bullet', 'table'].includes(from);
      const vis: Vis = {
        kind: from,
        fields: {
          ...(from === 'stat' ? { defaults: { colour: c(7) } } : {}),
          overrides: takes
            ? tokensOf(from).map((_, i) =>
                own(String(i), COLOUR_TOKENS.indexOf(tokensOf(from)[i] ?? 'series-1') + 1),
              )
            : [{ match: { by: 'name', name: 'a' }, set: { decimals: 1 } }],
        },
      };
      expect(valid(vis), from).toEqual([]);
      for (const kind of [...FIELD_KINDS, 'heatmap', 'bars'] as DataVisKind[]) {
        const to = changeKind(vis, null, kind);
        expect(valid(to.vis), `${from} to ${kind}`).toEqual([]);
        if (kind !== from) expect(changeKind(to.vis, to.held, from).vis).toEqual(vis);
      }
    }
  });
});

describe('unit:series-colour, from the legend (VIZ-140)', () => {
  const infos = (vis: Vis, series: readonly SeriesFrame[]) => seriesInfosOf(frame(vis, series));

  it('a series goes by its shown name, before any display name; by its labels where two share that', () => {
    const renamed = line({ match: { by: 'name', name: 'a' }, set: { displayName: 'Checkout' } });
    const [a] = infos(renamed, [A, B]);
    if (a === undefined) throw new Error('no series');
    expect(a.shownName).toBe('a');
    expect(seriesTarget(a, infos(renamed, [A, B]))).toMatchObject({ name: 'a' });
    const one = S({ svc: 'a', pod: '1' });
    const two = S({ svc: 'a', pod: '2' });
    const all = infos(line(), [one, two]);
    const [first] = all;
    if (first === undefined) throw new Error('no series');
    expect(seriesTarget(first, all)).toEqual({ own: [first.labelText], name: first.labelText });
    // It colours that one alone.
    const to = seriesTarget(first, all);
    if (typeof to === 'string') throw new Error(to);
    const got = formatColumn(line(), null, first, { colour: c(4) }, to);
    const v = frame(got?.vis ?? line(), [one, two]);
    expect([one, two].map((s) => seriesColourOf(v.spec, s))).toEqual([3, seriesColourIndex(two)]);
  });

  it('no name of 256 characters, and the labels of another query’s series: it says which', () => {
    const f = (o: Partial<FieldInfo>): FieldInfo => ({
      key: 'k',
      shownName: 'x',
      labelText: 'x',
      labels: {},
      type: 'number',
      source: { ref: 'A', rateApplied: false },
      ...o,
    });
    const long = f({ shownName: 'x'.repeat(257), labelText: 'y'.repeat(257) });
    expect(seriesTarget(long, [long])).toBe('long');
    const fits = f({ shownName: '😀'.repeat(256), labelText: 'y'.repeat(257) });
    expect(seriesTarget(fits, [fits])).toMatchObject({ name: fits.shownName });
    const twin = f({ key: 'k2', source: { ref: 'B', rateApplied: false } });
    expect(seriesTarget(f({}), [f({}), twin])).toBe('twins');
    // A name that is another one's label text would colour that one as well.
    const other = f({ key: 'k3', shownName: 'z', labelText: 'x' });
    const mine = f({ labelText: 'own' });
    expect(seriesTarget(mine, [mine, other])).toMatchObject({ name: 'own' });
  });

  it('Undo brings back what is held, wherever the choices moved it; a save has dropped it', () => {
    const all = infos(line(), [A, B]);
    const [a] = all;
    if (a === undefined) throw new Error('no series');
    const to = seriesTarget(a, all);
    if (typeof to === 'string') throw new Error(to);
    let x = 11;
    const r = (n: number): number => {
      x = (Math.imul(x, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (x >>> 8) % n;
    };
    const any = (): FieldOverride => ({
      match: [
        { by: 'name' as const, name: 'a' },
        { by: 'name' as const, name: 'b' },
        { by: 'regex' as const, pattern: '.*' },
      ][r(3)] ?? { by: 'name', name: 'a' },
      set: { ...(r(2) === 0 ? { colour: c(1 + r(8)) } : { decimals: r(9) }) },
    });
    let moved = 0;
    for (let n = 0; n < 5_000; n++) {
      const vis = line(...Array.from({ length: 1 + r(5) }, any));
      const kept = vis.fields?.overrides?.length ?? 0;
      const held: HeldFields = {
        overrides: [
          {
            at: r(kept + 1),
            kept: false,
            override: { match: { by: 'name', name: 'a' }, set: { unit: { id: 'dateTime' } } },
          },
        ],
      };
      const undo = heldUndo();
      let now = { vis, held: held as HeldFields | null };
      const seen = new Set<unknown>();
      for (let k = 0; k < 2 + r(4); k++) {
        const colour = r(3) === 0 ? null : c(1 + r(8));
        const next = formatColumn(now.vis, now.held, a, { colour }, to);
        if (next === null) throw new Error('no room');
        now = { ...next };
        undo.note('p', now.held);
        seen.add(now.held);
      }
      if (seen.size > 1) moved += 1;
      expect(undo.back('p', now.held, held)).toBe(held);
      // After a save nothing is held, and another panel's edits say nothing of this one.
      undo.note('p', now.held);
      expect(undo.back('p', null, held)).toBeNull();
      undo.note('q', now.held);
      expect(undo.back('p', now.held, held)).toBe(now.held);
    }
    expect(moved).toBeGreaterThan(10);
  });

  it('one override, after a pattern that would win, gone when its colour goes; full at 32', () => {
    const all = infos(line(), [A, B]);
    const [a] = all;
    if (a === undefined) throw new Error('no series');
    const to = seriesTarget(a, all);
    if (typeof to === 'string') throw new Error(to);
    const pattern: FieldOverride = { match: { by: 'regex', pattern: '.*' }, set: { colour: c(3) } };
    const set = (vis: Vis, colour: FieldColour | null) =>
      formatColumn(vis, null, a, { colour }, to)?.vis ?? null;
    const once = set(line(pattern), c(6));
    expect(once?.fields?.overrides).toEqual([pattern, own('a', 6)]);
    const again = set(once ?? line(), c(7));
    expect(again?.fields?.overrides).toEqual([pattern, own('a', 7)]);
    expect(set(again ?? line(), null)).toEqual(line(pattern));
    expect(set(set(line(), c(1)) ?? line(), null)).toEqual(line());
    const full = Array.from({ length: MAX_FIELD_OVERRIDES }, (_, i) => own(`s${String(i)}`, 1));
    expect(set(line(...full), c(2))).toBeNull();
    // An override of its own there already has room for the colour.
    const mine: FieldOverride = { match: { by: 'name', name: 'a' }, set: { decimals: 1 } };
    expect(set(line(...full.slice(1), mine), c(2))?.fields?.overrides?.at(-1)?.set).toEqual({
      decimals: 1,
      colour: c(2),
    });
  });
});
