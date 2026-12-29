/**
 * `unit:import-field-thresholds` (#422 part D; T28-003, T28 §4.3): thresholds of an override's fields and of a table's
 * columns, and thresholds in percent. Random panels are compared value by value with the source's rules, which are
 * written down here apart from the converter: no value looks healthier than there.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../api/types';
import { checkBoardSpec } from '../boards/spec';
import { randomInts } from '../test/randomInts';
import { resolveFields, type FieldInfo } from '../vis/fields';
import { lookOf } from '../vis/mappedLooks';
import { mappingOf } from '../vis/mappings';
import { stateOf, stepsInForce, type Thresholds } from '../vis/thresholds';
import { convertBoard } from './convert';
import { readSource } from './read';
import type { Note } from './report';
import { colourState, justAbove, justBelow } from './thresholds';

type Json = Record<string, unknown>;
type Vis = DataPanelSpec['vis'];
interface Made {
  readonly vis: Vis;
  readonly notes: readonly Note[];
  readonly codes: readonly string[];
  readonly verdict: string;
}

async function madeAll(panels: readonly Json[]): Promise<Made[]> {
  const board = {
    title: 'T',
    schemaVersion: 42,
    panels: panels.map((p, i) => ({
      id: i + 1,
      title: 'P',
      gridPos: { x: 0, y: i * 8, w: 12, h: 8 },
      datasource: { type: 'prometheus' },
      targets: [{ refId: 'A', expr: 'sum by (a) (x)', legendFormat: '{{a}}' }],
      ...p,
    })),
  };
  const read = await readSource(JSON.stringify(board));
  if (!read.ok) throw new Error('not read');
  const [out] = convertBoard(read.board, new Map());
  if (out === undefined) throw new Error('no board');
  expect(checkBoardSpec(out.spec)).toEqual([]);
  return out.report.panels.map((r, i) => ({
    vis: (out.spec.panels[i] as DataPanelSpec).vis,
    notes: r.notes,
    codes: r.notes.map((n) => n.code),
    verdict: r.verdict,
  }));
}
async function made(panel: Json): Promise<Made> {
  const [one] = await madeAll([panel]);
  if (one === undefined) throw new Error('no panel');
  return one;
}

type Level = readonly [number | null, string];
const th = (mode: 'absolute' | 'percentage', ...xs: readonly Level[]): Json => ({
  mode,
  steps: xs.map(([value, color]) => ({ value, color })),
});
const abs = (...xs: readonly Level[]): Json => th('absolute', ...xs);
const share = (...xs: readonly Level[]): Json => th('percentage', ...xs);
const G: Level = [null, 'green'];
const over = (name: string, properties: Json): Json => ({
  matcher: { id: 'byName', options: name },
  properties: Object.entries(properties).map(([id, value]) => ({ id, value })),
});
const panel = (type: string, defaults: Json, ...overrides: Json[]): Json => ({
  type,
  options: type === 'stat' ? { colorMode: 'value' } : {},
  fieldConfig: { defaults, overrides },
});
const above = (value: number, mode?: 'percent'): Thresholds => ({
  direction: 'above',
  ...(mode === undefined ? {} : { mode }),
  steps: [{ value, state: 'failing', label: '' }],
});
const setOf = (m: Made, i = 0) => m.vis.fields?.overrides?.[i]?.set;
const lost = (m: Made): unknown[] =>
  m.notes.filter((n) => n.code === 'overrideValues').map((n) => n.args?.['what']);
const KINDS = ['stat', 'gauge', 'bargauge'] as const;

/** The state that `v` of the series `name` shows here. */
function shown(vis: Vis, name: string, v: number) {
  const info: FieldInfo = {
    key: name,
    shownName: name,
    labelText: `{a="${name}"}`,
    labels: { a: name },
    type: 'number',
    source: { ref: 'A', rateApplied: false },
  };
  const [f] = resolveFields(vis, vis.kind === 'stat' ? 'stat' : 'tiles', [info]);
  const by = stateOf(stepsInForce(vis, f), v);
  return (lookOf(mappingOf(v, f?.mappings), by) ?? { state: by }).state;
}

describe('thresholds in percent of a file', () => {
  it.each(KINDS)('%s: stay percents, of the limits or the unit', async (kind) => {
    const limits = await made(panel(kind, { min: 0, max: 500, thresholds: share(G, [80, 'red']) }));
    expect(limits.vis.thresholds).toEqual(above(80, 'percent'));
    expect(limits.codes.filter((c) => c.startsWith('threshold'))).toEqual([]);
    const unit = await made(panel(kind, { unit: 'percent', thresholds: share(G, [80, 'red']) }));
    expect(unit.vis.thresholds).toEqual(above(80, 'percent'));
    // The source takes the range of the data there.
    expect(unit.codes).toContain('thresholdsAssumed');
    const none = await made(panel(kind, { unit: 'bytes', thresholds: share(G, [80, 'red']) }));
    expect([none.vis.thresholds, none.codes.includes('thresholdsDropped')]).toEqual([
      undefined,
      true,
    ]);
  });

  it.each(KINDS)('%s: of a series’ own limits, exactly', async (kind) => {
    const m = await made(
      panel(
        kind,
        { min: 0, max: 100, thresholds: share(G, [80, 'red']) },
        over('b', { max: 1000 }),
      ),
    );
    expect([m.verdict, lost(m)]).toEqual(['exact', []]);
    expect([shown(m.vis, 'a', 80), shown(m.vis, 'b', 80), shown(m.vis, 'b', 800)]).toEqual([
      'failing',
      'ok',
      'failing',
    ]);
  });

  it('those that fall become values: a percent just under an edge has no exact place', async () => {
    const falling = { min: 0, max: 500, thresholds: share([null, 'red'], [55, 'green']) };
    const m = await made(panel('gauge', falling, over('b', { max: 1000 })));
    expect(m.vis.thresholds).toEqual({
      direction: 'below',
      steps: [{ value: justBelow(275), state: 'failing', label: '< 275' }],
    });
    expect(m.codes).toContain('thresholdsPercent');
    // Those of other limits are its own.
    expect(setOf(m)?.thresholds?.steps[0]?.label).toBe('< 550');
    expect(lost(m)).toEqual([]);
    expect([shown(m.vis, 'a', 275), shown(m.vis, 'b', 275), shown(m.vis, 'b', 550)]).toEqual([
      'ok',
      'failing',
      'ok',
    ]);
  });

  it('percents outside 0 to 100, and on a line, are values', async () => {
    const m = await made(
      panel('gauge', { min: 0, max: 500, thresholds: share(G, [80, 'orange'], [120, 'red']) }),
    );
    expect(m.vis.thresholds?.mode).toBeUndefined();
    expect(m.vis.thresholds?.steps.map((s) => s.value)).toEqual([400, 600]);
    const line = await made(
      panel('timeseries', {
        min: 0,
        max: 500,
        thresholds: share(G, [80, 'red']),
        custom: { thresholdsStyle: { mode: 'line' } },
      }),
    );
    expect(line.vis.thresholds).toEqual(above(400));
  });

  it('of a unit of its own the panel’s limits say nothing: said', async () => {
    const defaults = { unit: 'decbytes', min: 0, max: 100, thresholds: share(G, [80, 'red']) };
    const m = await made(panel('gauge', defaults, over('b', { unit: 's' })));
    expect(lost(m)).toEqual(['thresholds of another unit']);
    expect(shown(m.vis, 'b', 90)).toBeNull();
    const both = await made(panel('gauge', defaults, over('b', { unit: 's', min: 0, max: 10 })));
    expect(lost(both)).toEqual([]);
    expect([shown(both.vis, 'b', 8), shown(both.vis, 'b', 7)]).toEqual(['failing', 'ok']);
  });
});

describe('thresholds of an override', () => {
  it.each(KINDS)('%s: are the field’s own', async (kind) => {
    const m = await made(
      panel(
        kind,
        { thresholds: abs(G, [80, 'red']) },
        over('b', { thresholds: abs(G, [10, 'red']) }),
        over('c', { min: 0, max: 200, thresholds: share(G, [50, 'red']) }),
      ),
    );
    expect(m.vis.thresholds).toEqual(above(80));
    expect(setOf(m)).toEqual({ thresholds: above(10) });
    expect(setOf(m, 1)).toEqual({ min: 0, max: 200, thresholds: above(50, 'percent') });
    expect([m.verdict, lost(m)]).toEqual(['exact', []]);
  });

  it('a series back on thresholds, own or the panel’s, beside a fixed colour', async () => {
    const mode = { mode: 'thresholds' };
    const m = await made(
      panel(
        'stat',
        { color: { mode: 'fixed', fixedColor: 'blue' }, thresholds: abs(G, [80, 'red']) },
        over('b', { color: mode }),
        over('c', { color: mode, thresholds: abs(G, [10, 'red']) }),
      ),
    );
    expect([setOf(m), setOf(m, 1)]).toEqual([{ thresholds: above(80) }, { thresholds: above(10) }]);
    expect([shown(m.vis, 'a', 90), shown(m.vis, 'b', 90), shown(m.vis, 'c', 20)]).toEqual([
      null,
      'failing',
      'failing',
    ]);
    expect(m.vis.fields?.defaults?.colour).toBeDefined();
    expect(m.verdict).toBe('exact');
  });

  it('under a colour of its own they say nothing', async () => {
    const blue = { mode: 'fixed', fixedColor: 'blue' };
    const steps = abs(G, [10, 'red']);
    const under = await made(
      panel('stat', { color: blue, thresholds: steps }, over('b', { thresholds: steps })),
    );
    expect(shown(under.vis, 'b', 50)).toBeNull();
    // A later colour takes them away again.
    const later = await made(
      panel(
        'stat',
        { thresholds: abs(G) },
        over('b', { thresholds: steps }),
        over('b', { color: blue }),
      ),
    );
    expect(JSON.stringify(later.vis.fields)).not.toContain('thresholds');
  });

  it('that ours can’t say: Unknown where the panel’s would call a bad value healthy', async () => {
    const m = await made(
      panel(
        'stat',
        { thresholds: abs(G, [80, 'red']) },
        over('b', { thresholds: abs([null, 'red']) }),
      ),
    );
    expect(lost(m)).toEqual(['thresholds']);
    expect([shown(m.vis, 'b', 5), shown(m.vis, 'b', 90), shown(m.vis, 'a', 5)]).toEqual([
      'unknown',
      'failing',
      'ok',
    ]);
  });

  it('a mapping that is lost is Unknown by the thresholds of its own field', async () => {
    // The pattern of numbers has no place: its values are Unknown wherever some thresholds call them healthy.
    const mappings = [{ type: 'range', options: { from: 'odd', to: 5, result: { color: 'red' } } }];
    const m = await made(
      panel(
        'stat',
        { thresholds: abs(G, [2, 'red']), mappings },
        over('b', { thresholds: abs(G, [80, 'red']) }),
      ),
    );
    for (const v of [-3, 1, 1.9]) expect(shown(m.vis, 'a', v)).not.toBe('ok');
    for (const v of [-3, 3, 50, 79]) expect(shown(m.vis, 'b', v)).not.toBe('ok');
  });
});

describe('thresholds of a table’s columns', () => {
  const steps = abs(G, [80, 'red']);
  const cell = { 'custom.cellOptions': { type: 'color-text' } };
  const table = (defaults: Json, ...overrides: Json[]): Json => ({
    ...panel('table', defaults, ...overrides),
    targets: ['A', 'B'].map((refId) => ({
      refId,
      expr: `sum by (a) (${refId})`,
      format: 'table',
      instant: true,
    })),
    transformations: [{ id: 'merge', options: {} }],
  });

  it('a column has its own, and others none', async () => {
    const m = await made(
      table({ thresholds: steps }, over('Value #A', { ...cell, thresholds: abs(G, [10, 'red']) })),
    );
    expect(m.vis.thresholds).toBeUndefined();
    expect(m.vis.fields?.overrides).toEqual([
      { match: { by: 'name', name: 'Value #A' }, set: { thresholds: above(10) } },
    ]);
    expect(m.vis.options?.columns).toEqual([{ field: 'Value #A', cell: { type: 'colorText' } }]);
    expect([m.verdict, m.codes.includes('columnThresholds')]).toEqual(['exact', false]);
  });

  it('one that is coloured by the table’s has them as its own, where another isn’t coloured', async () => {
    const m = await made(table({ thresholds: steps }, over('Value #B', cell)));
    expect(m.vis.thresholds).toBeUndefined();
    expect(setOf(m)).toEqual({ thresholds: above(80) });
    expect(m.verdict).toBe('exact');
  });

  it('all of them alike keep the table’s', async () => {
    const m = await made(
      table({ thresholds: steps }, over('Value #A', cell), over('Value #B', cell)),
    );
    expect([m.vis.thresholds, m.vis.fields]).toEqual([above(80), undefined]);
  });

  it('percents are values there, of the column’s limits', async () => {
    const m = await made(
      table(
        { min: 0, max: 100 },
        over('Value #A', { ...cell, max: 500, thresholds: share(G, [50, 'red']) }),
      ),
    );
    expect(setOf(m)).toEqual({ thresholds: above(250) });
  });

  it('those of a label stay a note', async () => {
    const m = await made(table({ thresholds: steps }, over('a', { thresholds: steps, ...cell })));
    expect(m.codes).toContain('columnThresholds');
    expect(JSON.stringify(m.vis)).not.toContain('thresholds');
  });
});

it('very many overrides are read in little time, and nothing looks healthy for it', async () => {
  const some = Array.from({ length: 2000 }, (_, i) =>
    over(`s${String(i)}`, { max: 100 + i, thresholds: share(G, [10, 'red']) }),
  );
  const t = performance.now();
  const m = await made(
    panel('stat', { min: 0, max: 100, thresholds: abs(G, [80, 'red']) }, ...some),
  );
  // Each compared with each would take over 2 s.
  expect(performance.now() - t).toBeLessThan(1500);
  expect(m.verdict).toBe('approximated');
  for (const v of [5, 50, 79]) expect(shown(m.vis, 's1999', v)).toBe('unknown');
  expect(shown(m.vis, 's1999', 90)).toBe('failing');
});

interface Field {
  min?: number;
  max?: number;
  unit?: string;
  color?: Json;
  thresholds?: { mode: string; steps: { value: number | null; color: string }[] };
  mappings?: Json[];
}

/** The colour of `v` in the source, of a field with these settings; null: by the range of the data. */
function sourceColour(f: Field, v: number): string | null {
  const steps = f.thresholds?.steps ?? [];
  const top = f.unit === 'percent' ? 100 : f.unit === 'percentunit' ? 1 : undefined;
  const [min, max] = [f.min ?? (top === undefined ? undefined : 0), f.max ?? top];
  let colour: string | null = '';
  const mode = (f.color?.['mode'] as string | undefined) ?? 'thresholds';
  if (mode === 'fixed') colour = f.color?.['fixedColor'] as string;
  else if (mode === 'thresholds') {
    const percent = f.thresholds?.mode === 'percentage';
    if (percent && (min === undefined || max === undefined || min >= max)) colour = null;
    else
      for (const [i, s] of steps.entries()) {
        const from =
          i === 0 || s.value === null
            ? -Infinity
            : percent
              ? (min ?? 0) + (s.value * ((max ?? 0) - (min ?? 0))) / 100
              : s.value;
        if (v >= from) colour = s.color;
      }
  }
  for (const m of f.mappings ?? []) {
    const o = m['options'] as Json;
    if (m['type'] === 'value') {
      const hit = o[String(v)] as { color?: string } | undefined;
      if (hit !== undefined) return hit.color ?? colour;
    } else if (v >= (o['from'] as number) && v <= (o['to'] as number))
      return (o['result'] as { color?: string }).color ?? colour;
  }
  return colour;
}

it('6,000 random panels: no value of any series looks healthier than there, and an exact one is the same', async () => {
  const rnd = randomInts(422);
  const one = <T>(xs: readonly T[]): T => xs[rnd(xs.length)] as T;
  const COLOURS = ['green', 'yellow', 'orange', 'red', 'red', 'blue'];
  const steps = () => {
    const percent = rnd(2) === 0;
    const at = Array.from({ length: rnd(4) }, () => 10 * rnd(11)).sort((a, b) => a - b);
    const first = rnd(5) === 0 ? one(COLOURS) : 'green';
    return {
      mode: percent ? 'percentage' : 'absolute',
      steps: [null, ...at].map((value, i) => ({ value, color: i === 0 ? first : one(COLOURS) })),
    };
  };
  const mappings = () =>
    Array.from({ length: 1 + rnd(2) }, (): Json => {
      const result = { text: 'x', ...(rnd(3) === 0 ? {} : { color: one(COLOURS) }) };
      const from = 10 * rnd(20);
      return rnd(2) === 0
        ? { type: 'value', options: { [String(from)]: result } }
        : { type: 'range', options: { from, to: from + 10 * rnd(5), result } };
    });
  const limits = (few: number): Field => ({
    ...(rnd(few) === 0 ? { min: one([0, 0, 50, 600]) } : {}),
    ...(rnd(few) === 0 ? { max: one([100, 200, 500, 1000]) } : {}),
  });
  const colour = (): Json =>
    rnd(3) === 0 ? { mode: 'thresholds' } : { mode: 'fixed', fixedColor: one(COLOURS) };
  const cases = Array.from({ length: 6000 }, () => ({
    kind: one(KINDS),
    defaults: {
      ...(rnd(4) === 0 ? { unit: 'percent' } : {}),
      ...limits(2),
      ...(rnd(6) === 0 ? { color: colour() } : {}),
      ...(rnd(4) === 0 ? { mappings: mappings() } : {}),
      thresholds: steps(),
    },
    overrides: Array.from({ length: 1 + rnd(3) }, () => ({
      by: one(['a', 'b', '/^a/']),
      set: {
        ...limits(4),
        ...(rnd(3) > 0 ? { thresholds: steps() } : {}),
        ...(rnd(5) === 0 ? { color: colour() } : {}),
        ...(rnd(6) === 0 ? { mappings: mappings() } : {}),
      },
    })),
  }));
  expect(new Set(cases.map((c) => JSON.stringify(c))).size).toBeGreaterThan(5900);
  const trouble = (x: string | null): boolean => x !== null && x !== 'ok';
  const bad: string[] = [];
  let exact = 0;
  let own = 0;
  for (let i = 0; i < cases.length; i += 200) {
    const some = cases.slice(i, i + 200);
    const got = await madeAll(
      some.map((c) => ({
        ...panel(c.kind, {}),
        fieldConfig: {
          defaults: c.defaults,
          overrides: c.overrides.map((o) => ({
            matcher: { id: o.by.startsWith('/') ? 'byRegexp' : 'byName', options: o.by },
            properties: Object.entries(o.set).map(([id, value]) => ({ id, value })),
          })),
        },
      })),
    );
    some.forEach((c, k) => {
      const m = got[k];
      if (m === undefined) throw new Error('no panel');
      if (m.verdict === 'exact') exact += 1;
      if (m.vis.fields?.overrides?.some((o) => o.set.thresholds !== undefined) === true) own += 1;
      for (const name of ['a', 'b', 'c']) {
        const mine = c.overrides.filter((o) => o.by === name || (o.by === '/^a/' && name === 'a'));
        const f = mine.reduce<Field>((all, o) => ({ ...all, ...o.set }), c.defaults);
        const points = [0, 5, 10, 45, 50, 80, 100, 105, 250, 400, 500, 550, 640, 950, 1000];
        for (const v of points.flatMap((e) => [e, justBelow(e), justAbove(e)])) {
          const there = sourceColour(f, v);
          // A fixed colour is a look, which this kind may not have; the import says so.
          if (f.color?.['mode'] === 'fixed') continue;
          const { state, sure } =
            there === null ? { state: null, sure: false } : colourState(there);
          const want = sure ? state : null;
          const here = shown(m.vis, name, v);
          const what = (): string =>
            `${JSON.stringify(c)}\n${name} at ${String(v)}: ${String(here)}, not ${String(want)}\n${JSON.stringify(m.vis)}\n${m.codes.join()}`;
          // What the thresholds of the panel's rule leave out is said; it is no matter of whose they are.
          const said = m.codes.some((x) => /^threshold(sMixed|Zero|Colours|sRange)$/.test(x));
          if (here === 'ok' && trouble(want) && !said) bad.push(what());
          if (m.verdict !== 'exact' || there === null) continue;
          if (here !== want && !(here === null && want === 'ok')) bad.push(what());
        }
      }
    });
  }
  expect([...bad].sort((a, b) => a.length - b.length)[0]).toBeUndefined();
  expect(exact).toBeGreaterThan(700);
  expect(own).toBeGreaterThan(1500);
}, 120_000);
