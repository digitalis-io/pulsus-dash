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

/** The settings that the series `name` has here. */
function resolved(vis: Vis, name: string) {
  const info: FieldInfo = {
    key: name,
    shownName: name,
    labelText: `{a="${name}"}`,
    labels: { a: name },
    type: 'number',
    source: { ref: 'A', rateApplied: false },
  };
  return resolveFields(vis, vis.kind === 'stat' ? 'stat' : 'tiles', [info])[0];
}
/** The state that `v` of it shows here. */
function shown(vis: Vis, name: string, v: number, f = resolved(vis, name)) {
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

  it.each(['gauge', 'bargauge'] as const)(
    '%s: a unit of its own alone changes no limits there: values of the panel’s',
    async (kind) => {
      const defaults = { unit: 's', min: 0, max: 50, thresholds: share(G, [80, 'red']) };
      for (const unit of ['percent', 'percentunit', 'decbytes']) {
        const m = await made(panel(kind, defaults, over('b', { unit })));
        expect(m.vis.thresholds, unit).toEqual(above(80, 'percent'));
        expect(setOf(m)?.thresholds, unit).toEqual(above(40));
        expect(lost(m), unit).toEqual([]);
        expect(
          [30, 45, 85].map((v) => shown(m.vis, 'b', v)),
          unit,
        ).toEqual(['ok', 'failing', 'failing']);
      }
      // Of a pattern whose fields have different limits nobody knows which: Unknown, and said.
      const some = await made(
        panel(
          kind,
          defaults,
          { ...over('', { unit: 'percent' }), matcher: { id: 'byRegexp', options: '/b.*/' } },
          over('b1', { max: 10 }),
        ),
      );
      expect(lost(some).join()).toContain('thresholds');
      expect(shown(some.vis, 'b2', 45)).toBe('unknown');
    },
  );

  it.each(['gauge', 'bargauge'] as const)(
    '%s: the unit in one override and the steps, or the limits, in another',
    async (kind) => {
      const defaults = { unit: 'decbytes', min: 0, max: 100 };
      const red = share(G, [80, 'red']);
      const apart = await made(
        panel(
          kind,
          { ...defaults, thresholds: abs(G) },
          over('b', { unit: 's' }),
          over('b', { thresholds: red }),
        ),
      );
      expect(setOf(apart, 1)?.thresholds).toEqual(above(80));
      expect([shown(apart.vis, 'b', 90), shown(apart.vis, 'b', 70)]).toEqual(['failing', 'ok']);
      const limits = await made(
        panel(
          kind,
          { ...defaults, thresholds: red },
          over('b', { max: 10 }),
          over('b', { unit: 's' }),
        ),
      );
      expect([shown(limits.vis, 'b', 8), shown(limits.vis, 'b', 7)]).toEqual(['failing', 'ok']);
      // With both limits of its own a percent is of the same.
      const both = await made(
        panel(
          kind,
          { ...defaults, thresholds: red },
          over('b', { min: 0, max: 10 }),
          over('b', { unit: 's' }),
        ),
      );
      expect(JSON.stringify(both.vis.fields)).not.toContain('thresholds');
      expect([shown(both.vis, 'b', 8), shown(both.vis, 'b', 7)]).toEqual(['failing', 'ok']);
    },
  );

  it('a unit that takes the limits away is said', async () => {
    const defaults = { unit: 'percent', thresholds: share(G, [80, 'red']) };
    const m = await made(panel('stat', defaults, over('b', { unit: 'bytes' })));
    // The source takes the range of the data there.
    expect(shown(m.vis, 'b', 90)).toBeNull();
    expect(lost(m)).toContain('thresholds in percent of its own limits');
  });

  it('beside limits of its own', async () => {
    const defaults = { unit: 'decbytes', min: 0, max: 100, thresholds: share(G, [80, 'red']) };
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

  it.each(KINDS)('%s: steps that ours say in part are Unknown for the rest', async (kind) => {
    const both = abs([null, 'red'], [20, 'green'], [80, 'red']);
    const m = await made(
      panel(kind, { thresholds: abs(G, [90, 'red']) }, over('b', { thresholds: both })),
    );
    expect(setOf(m)?.thresholds).toEqual(above(80));
    expect(m.codes).toContain('thresholdsMixed');
    expect([5, 19.9, 20, 50, 80].map((v) => shown(m.vis, 'b', v))).toEqual([
      'unknown',
      'unknown',
      'ok',
      'ok',
      'failing',
    ]);
    expect(shown(m.vis, 'a', 5)).toBe('ok');
  });

  it('with many overrides that may meet, lost thresholds are Unknown whatever the rest say', async () => {
    const all = (properties: Json): Json => ({
      ...over('', properties),
      matcher: { id: 'byRegexp', options: '/.*/' },
    });
    for (const more of [0, 2, 3, 6]) {
      const m = await made(
        panel(
          'stat',
          { min: 0, max: 100, thresholds: abs(G, [90, 'red']) },
          // Its own three together: red from 950, and from no other number by any less of them.
          over('c', { max: 1000 }),
          over('c', { min: 500 }),
          over('c', { thresholds: share(G, [90, 'red']) }),
          ...Array.from({ length: more }, (_, i) => over(`e${String(i)}`, { max: 10 + i })),
          ...Array.from({ length: more }, (_, i) => all({ decimals: i })),
          // Constant: ours have none such.
          all({ thresholds: abs([null, 'red']) }),
        ),
      );
      for (const v of [0, 50, 600, 920, 949])
        expect(shown(m.vis, 'c', v), `${String(more)}: ${String(v)}`).toBe('unknown');
      expect(lost(m)).toEqual(['thresholds']);
    }
  });

  it('one that nobody can place changes nothing where it says the panel’s limits', async () => {
    const nowhere = (properties: Json): Json => ({
      ...over('', properties),
      matcher: { id: 'byValue', options: {} },
    });
    const d = { min: 0, max: 100, thresholds: share(G, [80, 'red']) };
    const at = async (...overrides: Json[]) => {
      const m = await made(panel('gauge', d, ...overrides));
      return ['a', 'b'].map((x) => shown(m.vis, x, 5));
    };
    expect(await at(nowhere({ min: 0, max: 100 }))).toEqual(['ok', 'ok']);
    expect(await at(nowhere({ max: 100 }), over('b', { max: 50 }))).toEqual(['ok', 'ok']);
    expect(await at(nowhere({ max: 5 }))).toEqual(['unknown', 'unknown']);
    // It takes limits of its own away from a field.
    expect(await at(over('b', { max: 500 }), nowhere({ max: 100 }))).toContain('unknown');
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

/** The state that `v` shows in the column `name` of a table. */
function shownIn(vis: Vis, name: string, v: number) {
  const info: FieldInfo = {
    key: name,
    shownName: name,
    labelText: name,
    labels: {},
    type: 'number',
    source: { ref: 'A', rateApplied: false },
  };
  return shown(vis, name, v, resolveFields(vis, 'table', [info])[0]);
}

const tableOf = (refs: readonly string[], defaults: Json, ...overrides: Json[]): Json => ({
  ...panel('table', defaults, ...overrides),
  targets: refs.map((refId) => ({
    refId,
    expr: `sum by (a) (${refId})`,
    format: 'table',
    instant: true,
  })),
  transformations: refs.length > 1 ? [{ id: 'merge', options: {} }] : [],
});
const table = (defaults: Json, ...overrides: Json[]): Json =>
  tableOf(['A', 'B'], defaults, ...overrides);

describe('thresholds of a table’s columns', () => {
  const steps = abs(G, [80, 'red']);
  const cell = { 'custom.cellOptions': { type: 'color-text' } };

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

  it('steps that ours say in part are Unknown for the rest there too', async () => {
    const both = abs([null, 'red'], [20, 'green'], [80, 'red']);
    const texts = [{ type: 'value', options: { '7': { text: 'seven' } } }];
    for (const mappings of [undefined, texts]) {
      const m = await made(
        table(
          { thresholds: steps, ...(mappings === undefined ? {} : { mappings }) },
          over('Value #A', { ...cell, thresholds: both }),
        ),
      );
      expect(m.codes).toContain('thresholdsMixed');
      const at = (v: number) => shownIn(m.vis, 'Value #A', v);
      expect([5, 7, 50, 80].map(at)).toEqual(['unknown', 'unknown', 'ok', 'failing']);
      // The other column isn't judged.
      expect(JSON.stringify(m.vis.fields?.defaults ?? {})).not.toContain('unknown');
    }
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

  it('the table’s percents are of each column’s own limits', async () => {
    const all = { custom: { cellOptions: { type: 'color-text' } }, min: 0, max: 200 };
    const red = { ...all, thresholds: share(G, [80, 'red']) };
    const at = (m: Made, name: string, ...vs: number[]) => vs.map((v) => shownIn(m.vis, name, v));
    const two = await made(table(red, over('Value #B', { max: 50 })));
    expect(at(two, 'Value #A', 100, 160)).toEqual(['ok', 'failing']);
    expect(at(two, 'Value #B', 39, 40, 100)).toEqual(['ok', 'failing', 'failing']);
    const one = await made(tableOf(['A'], red, over('Value', { max: 50 })));
    expect(at(one, 'Value', 39, 40, 100)).toEqual(['ok', 'failing', 'failing']);
    // Without limits a unit in percent has some, and the other column none: not judged, and said.
    const unit = await made(
      table(
        { custom: all.custom, unit: 'bytes', thresholds: share(G, [80, 'red']) },
        over('Value #B', { unit: 'percent' }),
      ),
    );
    expect(at(unit, 'Value #A', 90)).toEqual([null]);
    expect(at(unit, 'Value #B', 79, 80)).toEqual(['ok', 'failing']);
    expect([unit.verdict, unit.codes.includes('thresholdsDropped')]).toEqual([
      'approximated',
      true,
    ]);
    // Limits that say the same, or steps that are values, leave the table's.
    const same = await made(table(red, over('Value #B', { max: 200 })));
    expect([same.vis.thresholds, JSON.stringify(same.vis.fields ?? {}).includes('thresh')]).toEqual(
      [above(160), false],
    );
    const values = await made(table({ ...all, thresholds: steps }, over('Value #B', { max: 50 })));
    expect(values.vis.thresholds).toEqual(above(80));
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

/** The matchers of the random panels, and the series of each. */
const TAKES: Readonly<Record<string, readonly string[]>> = {
  'byName a': ['a'],
  'byName b': ['b'],
  'byName c': ['c'],
  'byRegexp /^a/': ['a'],
  'byRegexp /[bc]/': ['b', 'c'],
  'byRegexp /.*/': ['a', 'b', 'c'],
  'byFrameRefID A': ['a', 'b', 'c'],
  'byFrameRefID B': [],
  'byType number': ['a', 'b', 'c'],
  'byType string': [],
};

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
  const UNITS = ['percent', 'percentunit', 'decbytes', 's'];
  const limits = (few: number): Field => ({
    ...(rnd(3) === 0 ? { unit: one(UNITS) } : {}),
    ...(rnd(few) === 0 ? { min: one([0, 0, 50, 600]) } : {}),
    ...(rnd(few) === 0 ? { max: one([1, 50, 100, 200, 500, 1000]) } : {}),
  });
  const colour = (): Json =>
    rnd(3) === 0 ? { mode: 'thresholds' } : { mode: 'fixed', fixedColor: one(COLOURS) };
  const some = (): { by: string; set: Field } => ({
    by: one(Object.keys(TAKES)),
    set: {
      ...limits(4),
      ...(rnd(3) > 0 ? { thresholds: steps() } : {}),
      ...(rnd(5) === 0 ? { color: colour() } : {}),
      ...(rnd(8) === 0 ? { mappings: mappings() } : {}),
    },
  });
  /** One setting: what judges a field comes from several overrides together. */
  const single = (): { by: string; set: Field } => {
    const by = one(['byName a', 'byName b', 'byName b', 'byRegexp /[bc]/', 'byRegexp /.*/']);
    const set: Field[] = [
      { unit: one(UNITS) },
      { unit: one(UNITS) },
      { min: one([-50, 0, 50]) },
      { max: one([1, 50, 200, 1000]) },
      { thresholds: steps() },
      { thresholds: steps() },
    ];
    return { by, set: one(set) };
  };
  const cases = Array.from({ length: 6000 }, () => {
    const [make, many] = [rnd(2) === 0 ? single : some, rnd(3) === 0];
    return {
      kind: one(KINDS),
      defaults: {
        ...limits(2),
        ...(make === single ? { unit: one(UNITS), min: 0, max: one([1, 20, 50, 200, 1000]) } : {}),
        ...(rnd(6) === 0 ? { color: colour() } : {}),
        ...(rnd(4) === 0 ? { mappings: mappings() } : {}),
        thresholds: steps(),
      },
      overrides: Array.from({ length: many ? 5 + rnd(8) : 1 + rnd(3) }, make),
    };
  });
  expect(new Set(cases.map((c) => JSON.stringify(c))).size).toBeGreaterThan(5900);
  const trouble = (x: string | null): boolean => x !== null && x !== 'ok';
  const bad: string[] = [];
  let exact = 0;
  let own = 0;
  for (let i = 0; i < cases.length; i += 200) {
    const part = cases.slice(i, i + 200);
    const got = await madeAll(
      part.map((c) => ({
        ...panel(c.kind, {}),
        fieldConfig: {
          defaults: c.defaults,
          overrides: c.overrides.map((o) => ({
            matcher: { id: o.by.split(' ')[0], options: o.by.split(' ')[1] },
            properties: Object.entries(o.set).map(([id, value]: [string, unknown]) => ({
              id,
              value,
            })),
          })),
        },
      })),
    );
    part.forEach((c, k) => {
      const m = got[k];
      if (m === undefined) throw new Error('no panel');
      if (m.verdict === 'exact') exact += 1;
      if (m.vis.fields?.overrides?.some((o) => o.set.thresholds !== undefined) === true) own += 1;
      for (const name of ['a', 'b', 'c']) {
        const mine = c.overrides.filter((o) => TAKES[o.by]?.includes(name));
        const f = mine.reduce<Field>((all, o) => ({ ...all, ...o.set }), c.defaults);
        /** The panel's thresholds judge it here, as they are written. */
        const its = resolved(m.vis, name);
        const panels = its?.thresholds === undefined;
        const points = [
          0, 0.05, 0.5, 0.8, 5, 10, 45, 50, 80, 100, 105, 250, 400, 500, 550, 640, 950, 1000,
        ];
        for (const v of points.flatMap((e) => [e, justBelow(e), justAbove(e)])) {
          const there = sourceColour(f, v);
          // A fixed colour is a look, which this kind may not have; the import says so.
          if (f.color?.['mode'] === 'fixed') continue;
          const { state, sure } =
            there === null ? { state: null, sure: false } : colourState(there);
          const want = sure ? state : null;
          const here = shown(m.vis, name, v, its);
          const what = (): string =>
            `${JSON.stringify(c)}\n${name} at ${String(v)}: ${String(here)}, not ${String(want)}\n${JSON.stringify(m.vis)}\n${m.codes.join()}`;
          // What the panel's own thresholds leave out is said. A step that ends at 0 is there a little below it.
          const said =
            (panels && m.codes.includes('thresholdsMixed')) ||
            (v < 0 && v > -1e-6 && m.codes.includes('thresholdZero'));
          if (here === 'ok' && trouble(want) && !said) bad.push(what());
          if (m.verdict !== 'exact' || there === null) continue;
          if (here !== want && !(here === null && want === 'ok')) bad.push(what());
        }
      }
    });
  }
  expect([...bad].sort((a, b) => a.length - b.length)[0]).toBeUndefined();
  expect(exact).toBeGreaterThan(500);
  expect(own).toBeGreaterThan(1500);
}, 120_000);

it('2,000 random tables: no value of any column looks healthier than there, and an exact one is the same', async () => {
  const rnd = randomInts(4222);
  const one = <T>(xs: readonly T[]): T => xs[rnd(xs.length)] as T;
  const steps = (): Field => ({
    thresholds: {
      mode: rnd(4) > 0 ? 'percentage' : 'absolute',
      steps: [
        { value: null, color: rnd(6) === 0 ? 'red' : 'green' },
        ...Array.from({ length: 1 + rnd(2) }, (_, i) => ({
          value: 10 + 40 * i + 10 * rnd(5),
          color: one(['green', 'orange', 'red', 'red']),
        })),
      ],
    },
  });
  const limits = (few: number): Field => ({
    ...(rnd(few) === 0 ? { unit: one(['percent', 'percentunit', 'decbytes', 's']) } : {}),
    ...(rnd(few) === 0 ? { min: one([-50, 0, 0, 50]) } : {}),
    ...(rnd(few) === 0 ? { max: one([1, 20, 100, 200, 1000]) } : {}),
  });
  const cases = Array.from({ length: 2000 }, () => {
    const refs = rnd(3) === 0 ? ['A'] : ['A', 'B'];
    const names = refs.length === 1 ? ['Value'] : ['Value #A', 'Value #B'];
    return {
      refs,
      names,
      defaults: {
        ...limits(3),
        ...(rnd(2) === 0 ? { min: 0, max: one([20, 100, 200]) } : {}),
        ...steps(),
      },
      sets: names.map(() => ({ ...limits(3), ...(rnd(5) === 0 ? steps() : {}) })),
    };
  });
  const custom = { cellOptions: { type: 'color-text' } };
  const bad: string[] = [];
  let exact = 0;
  for (let i = 0; i < cases.length; i += 200) {
    const part = cases.slice(i, i + 200);
    const got = await madeAll(
      part.map((c) =>
        tableOf(
          c.refs,
          { ...c.defaults, custom },
          ...c.names.map((name, k) => over(name, { ...c.sets[k] })),
        ),
      ),
    );
    part.forEach((c, k) => {
      const m = got[k];
      if (m === undefined) throw new Error('no table');
      if (m.verdict === 'exact') exact += 1;
      c.names.forEach((name, n) => {
        const f = { ...c.defaults, ...c.sets[n] };
        for (const e of [0, 0.4, 0.8, 5, 10, 16, 20, 40, 50, 80, 100, 160, 200, 500, 800, 1000])
          for (const v of [e, justBelow(e), justAbove(e)]) {
            const there = sourceColour(f, v);
            const want = there === null ? null : colourState(there).state;
            const here = shownIn(m.vis, name, v);
            // What the table's own steps leave out is said.
            const said =
              (m.vis.thresholds !== undefined && m.codes.includes('thresholdsMixed')) ||
              (v < 0 && v > -1e-6 && m.codes.includes('thresholdZero'));
            const healthier = here === 'ok' && want !== null && want !== 'ok' && !said;
            const other =
              m.verdict === 'exact' &&
              there !== null &&
              here !== want &&
              !(here === null && want === 'ok');
            if (healthier || other)
              bad.push(
                `${JSON.stringify(c)}\n${name} at ${String(v)}: ${String(here)}, not ${String(want)}\n${JSON.stringify(m.vis)}\n${m.codes.join()}`,
              );
          }
      });
    });
  }
  expect([...bad].sort((a, b) => a.length - b.length)[0]).toBeUndefined();
  expect(exact).toBeGreaterThan(300);
}, 60_000);
