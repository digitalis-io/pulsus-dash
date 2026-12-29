/**
 * `unit:tile-fields` (#565 part C; T28-001, T28-003, T28-006, T22-004, T22-028, T22-032, T22-033): the
 * field settings of a gauge, bullet, bar gauge, bar chart and pie. A tile with a unit or limits of its own
 * has a scale of its own and leaves the shared one; what the panel sets for its values judges it only where
 * the panel has no unit or one of the tile's dimension; a renamed row keeps its key, colour and place.
 */
import { describe, expect, it } from 'vitest';
import type { FieldConfig, PanelVis, VisOptions } from '../api/types';
import { drawnBoard } from '../boards/newer';
import { tileSpec, unjudgedText } from '../engine/canvas2d/gaugeTiles';
import { fkey, instant } from '../test/categoryFixtures';
import type { ExploreResult } from './autovis';
import { barchartModel, fitBarchart } from './barchart';
import { bargaugeModel, fitBargauge } from './bargauge';
import type { FieldSources } from './fields';
import { bulletPlan, gaugePlan } from './gauge';
import { fitPie, OTHER_PIE_KEY, piePlan } from './pie';
import { statPlan } from './stat';
import type { Thresholds } from './thresholds';
import { panelUnits, type PanelUnit } from './units';

type NonString = Exclude<ExploreResult, { kind: 'string' }>;
type Kind = 'gauge' | 'bullet' | 'bargauge' | 'barchart' | 'pie';
const GIB = 2 ** 30;
const A = { ref: 'A', rateApplied: false } as const;
const AT_80: Thresholds = {
  direction: 'above',
  steps: [{ value: 80, state: 'failing', label: '' }],
};
const measure = (s: string): number => 6 * Array.from(s).length;

const over = (name: string, set: object) => ({ match: { by: 'name' as const, name }, set });

interface Setup {
  readonly unit?: PanelUnit;
  readonly options?: VisOptions;
  readonly thresholds?: Thresholds | null;
  readonly fields?: FieldConfig;
  readonly sources?: FieldSources;
}

/** `{ n: name }` series, each named by its label. */
const values = (v: Readonly<Record<string, number>>): NonString =>
  instant(Object.entries(v).map(([n, value]) => ({ labels: { n }, value }))) as NonString;

function input(kind: Kind, s: Setup) {
  const vis: PanelVis = {
    kind,
    ...(s.unit === undefined ? {} : { unit: s.unit }),
    ...(s.options === undefined ? {} : { options: s.options }),
    ...(s.thresholds == null ? {} : { thresholds: s.thresholds }),
    ...(s.fields === undefined ? {} : { fields: s.fields }),
  };
  const sources = s.sources ?? { all: A };
  return {
    title: 'T',
    unit: panelUnits(vis, kind, sources.all.rateApplied).value,
    options: s.options,
    thresholds: s.thresholds ?? null,
    legendFormat: '{{n}}',
    base: null,
    ...(s.fields === undefined ? {} : { fields: { vis, sources } }),
  };
}
const gauge = (r: NonString, s: Setup) => gaugePlan(r, input('gauge', s));
const bullet = (r: NonString, s: Setup) => bulletPlan(r, input('bullet', s));
const bars = (r: NonString, s: Setup) => bargaugeModel(r, input('bargauge', s));
const keyOf = (p: { all: readonly { name: string; key: string }[] }, name: string): string =>
  p.all.find((x) => x.name === name)?.key ?? '';

describe('a tile of another unit (T28-003)', () => {
  const r = values({ cpu: 50, mem: 2 * GIB });
  const setup = (set: object): Setup => ({
    unit: { id: 'percent' },
    thresholds: AT_80,
    fields: { overrides: [over('mem', { unit: { id: 'bytes' }, ...set })] },
  });

  it('has its own range, and leaves the shared one', () => {
    const p = gauge(r, setup({ max: 4 * GIB }));
    const mem = keyOf(p, 'mem');
    expect(p.spec.scale).toEqual({ min: 0, max: 100 });
    expect(Object.keys(p.spec.tileScale ?? {})).toEqual([mem]);
    expect(p.spec.tileScale?.[mem]).toEqual({
      scale: { min: 0, max: 4 * GIB },
      ranges: [],
      judged: false,
      noThresholds: true,
    });
    expect(gauge(r, setup({})).spec.tileScale?.[mem]?.scale).toEqual({ min: 0, max: 5e9 });
  });

  it('is not judged by the panel: no state, band or target, and says so', () => {
    const p = gauge(r, setup({ max: 4 * GIB }));
    const mem = p.all.find((x) => x.name === 'mem');
    expect(mem?.state).toBeNull();
    expect(p.all.find((x) => x.name === 'cpu')?.state).toBe('ok');
    expect(unjudgedText(p.spec, mem?.key ?? '')).toBe('No thresholds');
    expect(unjudgedText(p.spec, keyOf(p, 'cpu'))).toBeNull();
    const drawn = tileSpec(p.spec, mem?.key ?? '');
    expect([drawn.ranges, drawn.thresholds, drawn.unit]).toEqual([
      [],
      undefined,
      { kind: 'bytes' },
    ]);
    const b = bullet(r, {
      unit: { id: 'percent' },
      options: { target: 90 },
      fields: { overrides: [over('mem', { unit: { id: 'bytes' } })] },
    });
    expect(unjudgedText(b.spec, keyOf(b, 'mem'))).toBe('No target');
    expect(tileSpec(b.spec, keyOf(b, 'mem')).target).toBeNull();
    expect(b.tiles.map((x) => [x.tile.name, x.vsTarget === null])).toEqual([
      ['mem', true],
      ['cpu', false],
    ]);
  });

  it('nor by one whose unit only a later version knows (T11-016)', () => {
    const drawn = (kind: 'gauge' | 'bullet' | 'bargauge', unit: PanelUnit): PanelVis => {
      const vis = {
        kind,
        unit,
        thresholds: AT_80,
        fields: { overrides: [over('mem', { unit: { id: 'bytes' } })] },
      };
      const query = { lang: 'promql', text: 'x' } as const;
      const p = { id: 'a', title: 'T', grid: { x: 0, y: 0, w: 6, h: 6 }, query, vis };
      return drawnBoard({ title: 'B', panels: [p], sections: [] }).panels[0]?.vis ?? vis;
    };
    const few = values({ cpu: 50, mem: 20 });
    const states = (vis: PanelVis) => {
      const s: Setup = {
        ...(vis.unit === undefined ? {} : { unit: vis.unit }),
        ...(vis.fields === undefined ? {} : { fields: vis.fields }),
        thresholds: vis.thresholds ?? null,
      };
      const p =
        vis.kind === 'gauge'
          ? gauge(few, s)
          : vis.kind === 'bullet'
            ? bullet(few, s)
            : bars(few, s);
      return Object.fromEntries(p.all.map((x) => [x.name, x.state]));
    };
    for (const kind of ['gauge', 'bullet', 'bargauge'] as const) {
      expect(states(drawn(kind, { id: 'percent' })), kind).toEqual({ cpu: 'ok', mem: null });
      const later = drawn(kind, { id: 'later' });
      expect(states(later), kind).toEqual({ cpu: null, mem: null });
    }
  });

  it('a panel without thresholds or a target has nothing to miss', () => {
    const p = gauge(r, { ...setup({}), thresholds: null });
    expect(unjudgedText(p.spec, keyOf(p, 'mem'))).toBeNull();
  });

  it('the table view and the CSV have the range of each tile', () => {
    const p = gauge(r, setup({ max: 4 * GIB, decimals: 2 }));
    const [mem, cpu] = p.rows.rows;
    // name, value, target, min, max, state
    expect(mem?.cells.slice(0, 6)).toEqual([
      'mem',
      '2.00 GiB',
      '',
      '0 B',
      '4 GiB',
      'No thresholds',
    ]);
    expect(mem?.csv?.slice(0, 6)).toEqual([
      'mem',
      String(2 * GIB),
      '',
      '0',
      String(4 * GIB),
      'No thresholds',
    ]);
    expect(cpu?.cells.slice(0, 6)).toEqual(['cpu', '50 %', '', '0 %', '100 %', 'ok']);
    // Without settings the cells are the raw numbers, as ever.
    const plain = gauge(r, { unit: { id: 'percent' } }).rows.rows[1];
    expect([plain?.cells[1], plain?.csv]).toEqual(['50', undefined]);
  });

  it('the summary speaks of the tile in its own unit', () => {
    const p = gauge(r, { ...setup({}), thresholds: null });
    expect(p.facts.current).toEqual({ text: '2 GiB', series: 'mem' });
  });

  it('the panel’s Min and Max are not its own; its own always are', () => {
    const p = gauge(r, { ...setup({ min: GIB }), options: { min: 10, max: 60 } });
    expect(p.spec.scale).toEqual({ min: 10, max: 60 });
    expect(p.spec.tileScale?.[keyOf(p, 'mem')]?.scale).toEqual({ min: GIB, max: 5e9 });
    expect(p.coverage.outside).toBe(0);
  });
});

describe('a unit does not switch thresholds off (T28-003)', () => {
  const r = values({ cpu: 95, x: 700 });
  const fields = { overrides: [over('cpu', { unit: { id: 'percent' } })] };
  const units: readonly (PanelUnit | undefined)[] = [undefined, { id: 'none' }, { id: 'count' }];

  it.each(units)('on a panel with the unit %j', (unit) => {
    for (const rateApplied of [false, true]) {
      const s: Setup = {
        ...(unit === undefined ? {} : { unit }),
        thresholds: AT_80,
        options: { target: 90 },
        fields,
        sources: { all: { ref: 'A', rateApplied } },
      };
      const b = bullet(r, s);
      const cpu = keyOf(b, 'cpu');
      expect(b.all.find((x) => x.key === cpu)?.state).toBe('failing');
      expect(b.spec.tileScale?.[cpu]).toEqual({
        scale: { min: 0, max: 100 },
        ranges: [
          { from: 0, to: 80, state: 'ok' },
          { from: 80, to: 100, state: 'failing' },
        ],
        judged: true,
      });
      expect(tileSpec(b.spec, cpu).target).toBe(90);
      expect(b.tiles.find((x) => x.tile.key === cpu)?.vsTarget?.tone).toBe('failing');
      const g = bars(r, s);
      expect(g.all.find((x) => x.key === cpu)?.state).toBe('failing');
      expect(g.spec.tileScale?.[cpu]).toMatchObject({ scale: { min: 0, max: 100 }, judged: true });
    }
  });

  it('nor does it drop the panel’s Min and Max', () => {
    const p = gauge(r, { options: { max: 1000 }, fields });
    expect(p.spec.tileScale?.[keyOf(p, 'cpu')]?.scale).toEqual({ min: 0, max: 1000 });
  });

  it('a tile whose query is not rated stays on the shared scale', () => {
    const p = gauge(r, {
      unit: { id: 'bytes' },
      thresholds: AT_80,
      fields: { defaults: { decimals: 1 } },
      sources: {
        all: { ref: 'A', rateApplied: true },
        byKey: new Map([[fkey(2), { ref: 'B' as const, rateApplied: false }]]),
      },
    });
    expect(p.spec.tileScale).toBeUndefined();
    expect(p.all.every((x) => x.state !== null)).toBe(true);
    expect(p.spec.fieldFormat?.[fkey(2)]?.unit).toEqual({ kind: 'bytes' });
  });
});

describe('a bar’s own range (T22-028)', () => {
  it('leaves the shared scale to the others', () => {
    const m = bars(values({ x: 500, y: 50 }), {
      fields: { overrides: [over('x', { max: 1000 })] },
    });
    expect(m.spec.scale).toEqual({ min: 0, max: 100 });
    expect(m.spec.tileScale?.[keyOf(m, 'x')]?.scale).toEqual({ min: 0, max: 1000 });
    const f = fitBargauge(m, { width: 400, height: 200 }, measure);
    expect(f.coverage.outside).toBe(0);
    // name, value, min, max
    expect(f.rows.rows.map((x) => x.csv?.slice(0, 4))).toEqual([
      ['x', '500', '0', '1000'],
      ['y', '50', '0', '100'],
    ]);
  });

  it('a value outside its own range is counted, one outside the shared range too', () => {
    const m = bars(values({ x: 500, y: 50 }), {
      options: { max: 40 },
      fields: { overrides: [over('x', { max: 400 })] },
    });
    expect(fitBargauge(m, { width: 400, height: 200 }, measure).coverage.outside).toBe(2);
  });

  it('worst first goes by what is judged', () => {
    const m = bars(values({ mem: 2 * GIB, cpu: 85 }), {
      unit: { id: 'percent' },
      options: { sort: 'worst' },
      thresholds: AT_80,
      fields: { overrides: [over('mem', { unit: { id: 'bytes' }, displayName: 'A' })] },
    });
    expect(m.all.map((x) => [x.name, x.state])).toEqual([
      ['cpu', 'failing'],
      ['A', null],
    ]);
  });
});

describe('a renamed category (T28-006, T22-004)', () => {
  const r = values({ api: 5, web: 9, db: 7 });
  const fields = { overrides: [over('api', { displayName: 'Gateway of {{n}}' })] };

  it('keeps its key and its place on a bar chart', () => {
    for (const sort of ['label', 'valueDesc', 'none'] as const) {
      const was = barchartModel(r, input('barchart', { options: { sort } }));
      const now = barchartModel(r, input('barchart', { options: { sort }, fields }));
      expect(now.all.map((x) => x.key)).toEqual(was.all.map((x) => x.key));
      expect(now.all.find((x) => x.key === fkey(1))?.name).toBe('Gateway of api');
      const f = fitBarchart(now, { width: 400, height: 200 }, measure);
      expect(f.rows.rows.map((x) => x.cells[0])).toContain('Gateway of api');
    }
  });

  it('keeps its key, colour and place on a pie, and on the bars a pie falls back to', () => {
    const was = piePlan(r, input('pie', {}));
    const now = piePlan(r, input('pie', { fields }));
    if (was.kind !== 'pie' || now.kind !== 'pie') throw new Error('not a pie');
    const bare = (x: { key: string; colourIndex?: number }) => [x.key, x.colourIndex];
    expect(now.model.all.map(bare)).toEqual(was.model.all.map(bare));
    expect(now.model.all.map((x) => x.name)).toEqual(['web', 'db', 'Gateway of api']);
    const fallen = piePlan(values({ api: -5, web: 9 }), input('pie', { fields }));
    expect(fallen.kind).toBe('bars');
    expect(fallen.model.all.map((x) => x.name)).toEqual(['web', 'Gateway of api']);
  });

  it('a pie’s total and its “other” part take the decimals of all slices', () => {
    const p = piePlan(
      values({ a: 1000, b: 1, c: 1 }),
      input('pie', { fields: { defaults: { decimals: 2 } } }),
    );
    if (p.kind !== 'pie') throw new Error('not a pie');
    expect(p.model.spec.fieldFormat?.[OTHER_PIE_KEY]?.decimals).toBe(2);
    expect(fitPie(p.model, { width: 120, height: 120 }).data.categories.at(-1)?.key).toBe(
      OTHER_PIE_KEY,
    );
  });
});

describe('without settings nothing changes', () => {
  const r = values({ a: 10, b: 95 });
  const none: readonly FieldConfig[] = [{}, { overrides: [] }, { defaults: {} }];
  it.each(none)('%j', (fields) => {
    const s: Setup = { unit: { id: 'percent' }, thresholds: AT_80, options: { target: 50 } };
    expect(gauge(r, { ...s, fields })).toEqual(gauge(r, s));
    expect(bullet(r, { ...s, fields })).toEqual(bullet(r, s));
    expect(bars(r, { ...s, fields })).toEqual(bars(r, s));
    expect(barchartModel(r, input('barchart', { ...s, fields }))).toEqual(
      barchartModel(r, input('barchart', s)),
    );
    expect(piePlan(r, input('pie', { fields }))).toEqual(piePlan(r, input('pie', {})));
  });
});

// Code review C1, 4: nothing shows a stat's rows today; the first reader gets them as its tiles are.
it('a stat’s rows and summary are in the formats of its tiles', () => {
  const p = statPlan(values({ mem: 2 * GIB }), {
    ...input('gauge', {}),
    fields: {
      vis: {
        kind: 'stat',
        fields: { overrides: [over('mem', { unit: { id: 'bytes' }, decimals: 2 })] },
      },
      sources: { all: A },
    },
  });
  expect(p.facts.current?.text).toBe('2.00 GiB');
  expect(p.rows.rows[0]?.cells[1]).toBe('2.00 GiB');
  expect(p.rows.rows[0]?.csv?.[1]).toBe(String(2 * GIB));
});
