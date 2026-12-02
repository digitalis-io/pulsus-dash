/**
 * The bar chart's plan (plan #173 Part 2 §3.4, §5): `barchartModel` once per result and options,
 * `fitBarchart` per cell size with a 6 px-per-character measure.
 */
import { describe, expect, it } from 'vitest';
import { BAR_LABEL_HEIGHT, BOTTOM, categoryExtent } from '../engine/canvas2d/layout';
import { barLayout, minPlotPx } from '../engine/canvas2d/barLayout';
import {
  BY_VERSION,
  COMPLETE,
  GROUPED10,
  GROUPED_PODS,
  byVersion,
  fkey,
  grouped,
  groupedRange,
  instant,
  type InstantSpec,
} from '../test/categoryFixtures';
import { valueText } from '../engine/canvas2d/barLayout';
import type { ExploreResult } from './autovis';
import type { VisOptions } from '../api/types';
import { barchartModel, fitBarchart, type BarchartFit, type BarchartModel } from './barchart';
import {
  compareScaled,
  inUnits,
  scaledSum,
  scaledValue,
  stackPile,
  type Segment,
} from './barGroups';
import { coverageText, panelRows, summaryFacts } from './reduce';
import type { Thresholds } from './thresholds';

type Result = Exclude<ExploreResult, { kind: 'string' }>;

const m6 = (t: string): number => 6 * Array.from(t).length;
const L = BAR_LABEL_HEIGHT;

function model(o: { options?: Parameters<typeof barchartModel>[1]['options'] } = {}) {
  return barchartModel(byVersion() as Exclude<ReturnType<typeof byVersion>, { kind: 'string' }>, {
    title: 'Versions',
    unit: { kind: 'none' },
    options: o.options,
    thresholds: null,
  });
}

const stage = (f: BarchartFit): string => (f.notice === null ? f.hidden : f.notice);

/** The plot dimension along the value axis of a mounted fit. */
function valueDim(m: BarchartModel, f: BarchartFit, w: number, h: number): number {
  if (f.notice !== null) throw new Error('not mounted');
  const p = barLayout(f.spec, f.data.categories, w, h, m6).plot;
  return m.spec.orientation === 'horizontal' ? p.width : p.height;
}

describe('unit:barchart-fit-stages', () => {
  it('horizontal: names, then values, then tooSmall as the width shrinks', () => {
    expect(minPlotPx(m6)).toBe(48);
    const on = model();
    const off = model({ options: { valueLabels: false } });
    const at = (m: BarchartModel, w: number) => fitBarchart(m, { width: w, height: 240 }, m6);
    expect([130, 100, 80, 60].map((w) => stage(at(on, w)))).toEqual([
      'none',
      'names',
      'namesValues',
      'tooSmall',
    ]);
    expect([130, 80, 60].map((w) => stage(at(off, w)))).toEqual(['none', 'names', 'tooSmall']);
    for (const [m, w] of [
      [on, 130],
      [on, 100],
      [on, 80],
      [off, 130],
      [off, 80],
    ] as const) {
      expect(valueDim(m, at(m, w), w, 240)).toBeGreaterThanOrEqual(48);
    }
    const small = at(on, 60);
    if (small.notice !== 'tooSmall') throw new Error('mounted');
    expect(small.coverage).toMatchObject({ total: 5, drawn: 0 });
    expect(coverageText(small.coverage)).toBe('showing 0 of 5');
    expect(small.rows.rows.map((r) => r.cells[4])).toEqual(['no', 'no', 'no', 'no', 'no']);
  });

  it('vertical: the same stages as the height shrinks', () => {
    const on = model({ options: { orientation: 'vertical' } });
    const off = model({ options: { orientation: 'vertical', valueLabels: false } });
    const at = (m: BarchartModel, h: number) => fitBarchart(m, { width: 600, height: h }, m6);
    expect([88 + L, 87 + L, 55 + L, 55].map((h) => stage(at(on, h)))).toEqual([
      'none',
      'names',
      'namesValues',
      'tooSmall',
    ]);
    expect([88, 87, 55].map((h) => stage(at(off, h)))).toEqual(['none', 'names', 'tooSmall']);
    for (const [m, h] of [
      [on, 88 + L],
      [on, 87 + L],
      [on, 55 + L],
      [off, 88],
      [off, 87],
    ] as const) {
      expect(valueDim(m, at(m, h), 600, h)).toBeGreaterThanOrEqual(48);
    }
    const small = at(on, 55);
    if (small.notice !== 'tooSmall') throw new Error('mounted');
    expect(small.coverage).toMatchObject({ total: 5, drawn: 0 });
    expect(small.rows.rows.every((r) => r.cells[4] === 'no')).toBe(true);
  });

  it('a hidden stage sets the spec: names hidden, then value labels off', () => {
    const on = model();
    const names = fitBarchart(on, { width: 100, height: 240 }, m6);
    const both = fitBarchart(on, { width: 80, height: 240 }, m6);
    if (names.notice !== null || both.notice !== null) throw new Error('not mounted');
    expect(names.spec).toMatchObject({ names: 'hidden', valueLabels: true });
    expect(both.spec).toMatchObject({ names: 'hidden', valueLabels: false });
  });
});

describe('unit:barchart-plan', () => {
  const extent = (e: number) => ({ width: 600, height: e + 8 + BOTTOM });

  it('rows once, sorted; all drawn at a tall cell', () => {
    const m = model();
    expect(m.all.map((r) => r.name)).toEqual(['2.31', '2.29', '2.33', '2.30', '2.32']);
    expect(m.result).toBe(m.result);
    const f = fitBarchart(m, { width: 600, height: 240 }, m6);
    if (f.notice !== null) throw new Error('not mounted');
    expect(categoryExtent(f.spec, 600, 240)).toBe(240 - 8 - BOTTOM);
    expect(f.data.categories.map((r) => r.name)).toEqual(['2.31', '2.29', '2.33', '2.30', '2.32']);
    expect(f.coverage.drawn).toBe(5);
    expect(coverageText(f.coverage)).toBe('100 %');
    expect(f.data.coverage).toEqual(f.coverage);
    expect(f.spec.valueRange).toBeUndefined();
    expect(f.rows).toEqual(panelRows('barchart', m.all, f.data.categories, m.spec.unit));
    expect(f.facts).toEqual(
      summaryFacts('barchart', 'Versions', m.result, m.all, m.spec.unit, null),
    );
  });

  it('the model keeps its input', () => {
    const r = byVersion() as Exclude<ReturnType<typeof byVersion>, { kind: 'string' }>;
    const m = barchartModel(r, {
      title: 'V',
      unit: { kind: 'suffix', suffix: '/s' },
      options: undefined,
      thresholds: null,
    });
    expect(m.result).toBe(r);
    expect(m.spec.unit).toEqual({ kind: 'suffix', suffix: '/s' });
    expect(m.spec).toMatchObject({ ghost: false, anomaly: false, orientation: 'horizontal' });
    expect(m.baseline).toBeNull();
  });

  it('too small below a cap of 2; one bar draws at a cap of 1', () => {
    const m = model();
    for (const e of [20, 10]) {
      const f = fitBarchart(m, extent(e), m6);
      if (f.notice !== 'tooSmall') throw new Error(`mounted at ${String(e)}`);
      expect(f.cap).toBe(e === 20 ? 1 : 0);
      expect(f.text).toBe('too small: 5 bars (min 2.32 3, max 2.31 120)');
      expect(f.coverage.drawn).toBe(0);
      expect(coverageText(f.coverage)).toBe('showing 0 of 5');
      expect(f.rows.rows).toHaveLength(5);
      expect(f.rows.rows.every((r) => r.cells[4] === 'no')).toBe(true);
    }
    const one = barchartModel(
      instant([BY_VERSION[2] ?? { labels: {}, value: 0 }]) as Exclude<
        ReturnType<typeof byVersion>,
        { kind: 'string' }
      >,
      { title: 'One', unit: { kind: 'none' }, options: undefined, thresholds: null },
    );
    const f = fitBarchart(one, extent(20), m6);
    expect(f.notice).toBeNull();
    expect(f.coverage.drawn).toBe(1);
  });

  it('min and max bound the value axis; values outside are counted', () => {
    const both = fitBarchart(model({ options: { min: 0, max: 500 } }), extent(200), m6);
    if (both.notice !== null) throw new Error('not mounted');
    expect(both.spec.valueRange).toEqual({ min: 0, max: 500 });
    const min = fitBarchart(model({ options: { min: 500 } }), extent(200), m6);
    if (min.notice !== null) throw new Error('not mounted');
    expect(min.spec.valueRange).toEqual({ min: 500, max: 620 });
    expect(coverageText(min.coverage)).toBe('5 values outside the fixed range');
  });

  it('thresholds set the states and the lines', () => {
    const t: Thresholds = {
      direction: 'above',
      steps: [{ value: 100, state: 'failing', label: '' }],
    };
    const r = byVersion() as Exclude<ReturnType<typeof byVersion>, { kind: 'string' }>;
    const m = barchartModel(r, {
      title: 'V',
      unit: { kind: 'none' },
      options: undefined,
      thresholds: t,
    });
    expect(m.all.map((x) => x.state)).toEqual(['failing', 'ok', 'ok', 'ok', 'ok']);
    expect(m.spec.thresholds).toEqual([{ value: 100, state: 'failing', label: '≥ 100' }]);
  });
});

describe('unit:barchart-plan (base)', () => {
  // Keyed as `byVersion` (by index), so a filtered list keeps each series' key.
  const half = BY_VERSION.map((s, i) => ({ ...s, key: fkey(i + 1), value: s.value / 2 }));
  const LIMITED = { ...COMPLETE, warnings: ['w1'] };
  const withBase = (r: Result, base: Result | null) =>
    barchartModel(r, {
      title: 'Versions',
      unit: { kind: 'none' },
      options: undefined,
      thresholds: null,
      base,
    });

  it('the baseline run sets each row baseline by key and the model completeness', () => {
    const m = withBase(byVersion() as Result, instant(half, LIMITED) as Result);
    expect(m.all.find((r) => r.name === '2.31')?.baseline).toBe(60);
    expect(m.baseline).toEqual(LIMITED);
    const partial = withBase(
      byVersion() as Result,
      instant(half.filter((s) => s.labels['version'] !== '2.32')) as Result,
    );
    expect(partial.all.find((r) => r.name === '2.32')?.baseline).toBeNull();
    expect(partial.all.find((r) => r.name === '2.31')?.baseline).toBe(60);
    expect(withBase(byVersion() as Result, null).baseline).toBeNull();
  });

  it('duplicate keys in the baseline run keep the max', () => {
    const K = fkey(7);
    const r = instant([
      { key: K, labels: { version: '2.31' }, value: 50 },
      { key: K, labels: { version: '2.31' }, value: 70 },
    ]);
    const base = instant([
      { key: K, labels: { version: '2.31' }, value: 30 },
      { key: K, labels: { version: '2.31' }, value: 35 },
    ]);
    expect(withBase(r as Result, base as Result).all[0]?.baseline).toBe(35);
  });
});

// unit:panel-units (#290 §4.1; T22-015): the model draws in the unit it is given.
describe('the bar chart unit', () => {
  it('a percentUnit value label', () => {
    const r = instant([{ labels: { version: '2.29' }, value: 0.38 }]) as Result;
    const m = barchartModel(r, {
      title: 'V',
      unit: { kind: 'percentunit' },
      options: undefined,
      thresholds: null,
    });
    expect(m.spec.unit).toEqual({ kind: 'percentunit' });
    const [row] = m.all;
    if (row === undefined) throw new Error('no row');
    expect(valueText(row, m.spec)).toBe('38 %');
  });
});

// ---- Grouped and stacked bars (plan #434 §5; T22-035 to T22-037) ----

/** `x` after asserting it is set (an assertion failure, not a TypeError, when it is not). */
function must<T>(x: T | null | undefined): T {
  expect(x).not.toBeNull();
  expect(x).toBeDefined();
  if (x === null || x === undefined) throw new Error('unset');
  return x;
}

function gmodel(r: ExploreResult, options: VisOptions, thresholds: Thresholds | null = null) {
  return barchartModel(r as Result, { title: 'G', unit: { kind: 'none' }, options, thresholds });
}

/** The interim fit of a grouped panel (§4.3), asserted. */
function pending(f: BarchartFit): Extract<BarchartFit, { notice: 'groupedPending' }> {
  expect(f.notice).toBe('groupedPending');
  if (f.notice !== 'groupedPending') throw new Error(`notice ${String(f.notice)}`);
  return f;
}

/** A cell whose category extent is `e` (no thresholds), 600 px wide. */
const cellOf = (e: number, width = 600) => ({ width, height: e + 8 + BOTTOM });

const groupNames = (m: BarchartModel): string[] => must(m.groups).groups.map((g) => g.name);
const catNames = (m: BarchartModel): string[] => must(m.groups).categories.map((c) => c.name);

describe('unit:grouped-plan', () => {
  it('groups and order: categories by value, groups by Σ|v|, bars keyed by series', () => {
    const m = gmodel(grouped(), { groupBy: 'region' });
    expect(m.label).toBe('version');
    expect(catNames(m)).toEqual(['2.31', '2.29', '2.33', '2.30', '2.32']);
    expect(groupNames(m)).toEqual(['eu', 'us', 'ap']);
    const f = pending(fitBarchart(m, { width: 600, height: 240 }, m6));
    expect(f.grouped.band).toBe(18);
    expect(f.cap).toBe(Math.floor(categoryExtent(m.spec, 600, 240) / 18));
    const first = must(f.grouped.categories[0]);
    expect(first.bars.map((b) => [b.mark.labels['region'], b.slot])).toEqual([
      ['eu', 0],
      ['us', 1],
      ['ap', 2],
    ]);
    const keys = new Map(m.all.map((r) => [r.key, r]));
    for (const c of f.grouped.categories)
      for (const b of c.bars) expect(keys.get(b.mark.key)).toBe(b.mark);
    const asc = gmodel(grouped(), { groupBy: 'region', sort: 'valueAsc' });
    expect(must(asc.groups).categories.map((c) => c.value)).toEqual([3, 7, 15, 40, 120]);
  });

  it('slot duplicates become groups told apart by their labels', () => {
    const m = gmodel(instant(GROUPED_PODS), { categoryBy: 'version', groupBy: 'region' });
    const g = must(m.groups);
    expect(g.groups.map((x) => x.name)).toEqual(['us', 'eu · pod="a"', 'eu', 'eu · pod="b"', 'ap']);
    [92.5, 70, 65, 50, 46.25].forEach((v, i) => {
      expect(scaledValue(must(g.groups[i]).magnitude).value).toBeCloseTo(v, 9);
    });
    expect(g.marks).toHaveLength(16);
  });

  it('an absent group and the literal value `region absent` are two groups', () => {
    const r = instant([
      { labels: { version: '2.31' }, value: 5 },
      { labels: { version: '2.31', region: 'region absent' }, value: 3 },
    ]);
    const m = gmodel(r, { categoryBy: 'version', groupBy: 'region', groupMode: 'stacked' });
    const g = must(m.groups);
    expect(g.groups.map((x) => x.key)).toEqual(['["g",["a"]]', '["g",["v","region absent"]]']);
    expect(g.groups.map((x) => x.name)).toEqual(['region absent', '"region absent"']);
    const f = pending(fitBarchart(m, { width: 600, height: 240 }, m6));
    expect(scaledValue(must(must(f.grouped.categories[0]).pile).total).value).toBe(8);
  });

  it('an empty category value and an absent one are two categories', () => {
    const r = instant([
      { labels: { version: '', region: 'eu' }, value: 4 },
      { labels: { region: 'eu' }, value: 6 },
    ]);
    const m = gmodel(r, { categoryBy: 'version', groupBy: 'region' });
    const cats = must(m.groups).categories.map((c) => [c.name, c.value]);
    expect(Object.fromEntries(cats)).toEqual({ 'version=""': 4, 'version absent': 6 });
  });

  it('a literal group value equal to a generated name stays its own group', () => {
    const specs: InstantSpec[] = [
      ...GROUPED_PODS,
      { labels: { version: '2.30', region: 'eu · pod="a"' }, value: 9 },
    ];
    const m = gmodel(instant(specs), { categoryBy: 'version', groupBy: 'region' });
    const g = must(m.groups);
    expect(g.groups).toHaveLength(6);
    const twins = g.groups
      .filter((x) => x.name.startsWith('eu · pod="a" ('))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    expect(twins.map((x) => [x.name, x.key.slice(0, 4), scaledValue(x.magnitude).value])).toEqual([
      ['eu · pod="a" (1)', '["d"', 70],
      ['eu · pod="a" (2)', '["g"', 9],
    ]);
  });

  it('the category cap runs on stacked totals, keeping max and min', () => {
    const m = gmodel(grouped(), { groupBy: 'region', groupMode: 'stacked' });
    const f = pending(fitBarchart(m, cellOf(35), m6));
    expect(f.cap).toBe(2);
    expect(f.grouped.categories.map((c) => c.plan.name)).toEqual(['2.31', '2.32']);
    expect(f.grouped.categories.map((c) => scaledValue(c.plan.total).value)).toEqual([210, 5.25]);
    expect(coverageText(f.planned.coverage)).toContain('showing 2 of 5 categories; kept min, max');
  });

  it('a range result reduced by max groups as the instant one', () => {
    const r = gmodel(groupedRange(), { groupBy: 'region', reducer: 'max' });
    const i = gmodel(grouped(), { groupBy: 'region' });
    expect(catNames(r)).toEqual(catNames(i));
    expect(groupNames(r)).toEqual(groupNames(i));
    expect(must(r.groups).categories.map((c) => c.value)).toEqual(
      must(i.groups).categories.map((c) => c.value),
    );
  });

  it("ungrouped: today's model and fit", () => {
    const plain = gmodel(byVersion(), {});
    const none = gmodel(byVersion(), { groupBy: null });
    expect(none.groups).toBeNull();
    expect(plain.groups).toBeNull();
    expect(none).toEqual(plain);
    const size = { width: 600, height: 240 };
    expect(fitBarchart(none, size, m6)).toEqual(fitBarchart(plain, size, m6));
    expect(fitBarchart(none, size, m6).notice).toBeNull();
  });
});

describe('unit:group-cap (fit)', () => {
  it('table: omitted groups stay in the table as not drawn', () => {
    const m = gmodel(instant(GROUPED10), { groupBy: 'region' });
    const f = pending(fitBarchart(m, { width: 600, height: 2000 }, m6));
    expect(f.grouped.groups.map((g) => g.name)).toEqual(['r9', 'r8', 'r1', 'r2', 'r0', 'r3', 'r4']);
    const rows = f.planned.rows.rows;
    expect(rows).toHaveLength(50);
    const omitted = rows.filter((x) => ['r5', 'r6', 'r7'].includes(x.mark.labels['region'] ?? ''));
    expect(omitted).toHaveLength(15);
    expect(omitted.every((x) => x.cells[4] === 'no')).toBe(true);
    expect(rows.filter((x) => x.cells[4] === 'yes')).toHaveLength(35);
  });

  it('stacked: no group cap', () => {
    const m = gmodel(instant(GROUPED10), { groupBy: 'region', groupMode: 'stacked' });
    expect(must(m.groups).cap.omitted).toEqual([]);
    expect(must(m.groups).cap.drawn).toHaveLength(10);
    const f = pending(fitBarchart(m, { width: 600, height: 2000 }, m6));
    expect(f.planned.coverage.groups).toBeUndefined();
  });
});

const ext = (ss: readonly Segment[]) => ss.map((s) => [s.from, s.to]);

/** One category `x`, a part per value in groups g0, g1, …. */
const oneCategory = (values: readonly number[]) =>
  instant(values.map((value, i) => ({ labels: { c: 'x', g: `g${String(i)}` }, value })));

describe('unit:stack-other (fit)', () => {
  it('1e308: percent shares and stacked extents stay finite', () => {
    const r = oneCategory([1e308, 1e308]);
    const pc = pending(
      fitBarchart(
        gmodel(r, { categoryBy: 'c', groupBy: 'g', groupMode: 'percent' }),
        cellOf(200),
        m6,
      ),
    );
    const pp = must(must(pc.grouped.categories[0]).pile);
    expect(ext(pp.up)).toEqual([
      [0, 0.5],
      [0.5, 1],
    ]);
    const st = pending(
      fitBarchart(
        gmodel(r, { categoryBy: 'c', groupBy: 'g', groupMode: 'stacked' }),
        cellOf(200),
        m6,
      ),
    );
    expect(st.grouped.valueScale).toEqual({ scale: 1e308, sum: 2 });
    expect(st.grouped.domain).toEqual({ min: 0, max: 1 });
    const sp = must(must(st.grouped.categories[0]).pile);
    expect(ext(sp.up)).toEqual([
      [0, 0.5],
      [0.5, 1],
    ]);
    expect(sp.atLeast).toBe(true);
    for (const s of sp.up) expect(Number.isFinite(s.from) && Number.isFinite(s.to)).toBe(true);
  });

  it('mixed-sign huge: the domain is [−1, 1] and every part keeps its size', () => {
    const r = oneCategory([6e307, 4e307, -6e307, -4e307]);
    const f = pending(
      fitBarchart(
        gmodel(r, { categoryBy: 'c', groupBy: 'g', groupMode: 'stacked' }),
        cellOf(200),
        m6,
      ),
    );
    const g = f.grouped;
    expect(scaledValue(g.valueScale).value / 1e308).toBeCloseTo(1, 12);
    expect(g.domain.min).toBeCloseTo(-1, 12);
    expect(g.domain.max).toBeCloseTo(1, 12);
    expect(g.spanUnits).toBeCloseTo(2, 12);
    const plan = must(g.categories[0]).plan;
    const o = {
      along: 200,
      domain: g.domain,
      spanUnits: g.spanUnits,
      percent: false,
      valueScale: g.valueScale,
    };
    const p = stackPile(plan, g.groups, o);
    const px = (s: Segment) => (Math.abs(s.to - s.from) / g.spanUnits) * 200;
    expect([...p.up, ...p.down].map((s) => Math.round(px(s)))).toEqual([60, 40, 60, 40]);
    // Group order by Σ|v|: g0 and g2 (6e307, by name), then g1 and g3.
    expect(g.groups.map((x) => x.name)).toEqual(['g0', 'g2', 'g1', 'g3']);
    expect([...p.up, ...p.down].map((s) => s.slot)).toEqual([0, 2, 1, 3]);
    const close = (ss: readonly Segment[], want: readonly (readonly [number, number])[]) => {
      ss.forEach((s, i) => {
        expect(s.from).toBeCloseTo(want[i]?.[0] ?? NaN, 12);
        expect(s.to).toBeCloseTo(want[i]?.[1] ?? NaN, 12);
      });
    };
    close(p.up, [
      [0, 0.6],
      [0.6, 1],
    ]);
    close(p.down, [
      [0, -0.6],
      [-0.6, -1],
    ]);
  });

  it('fixed bounds with 1e308 parts: finite, clamped, never merged, counted outside', () => {
    const r = oneCategory([1e308, 1e308]);
    const m = gmodel(r, { categoryBy: 'c', groupBy: 'g', groupMode: 'stacked', min: 0, max: 1 });
    const f = pending(fitBarchart(m, cellOf(200), m6));
    const g = f.grouped;
    // Fixed bounds alone set the value scale (#434 review r1): the parts are clamped to them.
    expect(compareScaled(g.valueScale, scaledSum([1]))).toBe(0);
    expect(Number.isFinite(g.domain.min) && Number.isFinite(g.domain.max)).toBe(true);
    expect(Number.isFinite(g.spanUnits) && g.spanUnits > 0).toBe(true);
    const o = {
      along: 200,
      domain: g.domain,
      spanUnits: g.spanUnits,
      percent: false,
      valueScale: g.valueScale,
      bounds: { min: scaledSum([0]), max: scaledSum([1]) },
    };
    const p = stackPile(must(g.categories[0]).plan, g.groups, o);
    const pos = (u: number) => Math.min(Math.max(((u - g.domain.min) / g.spanUnits) * 200, 0), 200);
    expect(p.up.map((s) => Math.abs(pos(s.to) - pos(s.from)))).toEqual([200, 0]);
    expect(p.up.map((s) => s.slot)).toEqual([0, 1]);
    for (const s of p.up)
      expect([s.from, s.to, pos(s.from), pos(s.to)].every(Number.isFinite)).toBe(true);
    expect(f.planned.coverage.outside).toBe(2);
    expect(inUnits(scaledSum([1]), g.valueScale)).toBe(g.domain.max);
  });

  it('a tiny fixed range below a 1e308 part: a usable span, the part clipped at the edge', () => {
    const r = oneCategory([1e308]);
    const m = gmodel(r, {
      categoryBy: 'c',
      groupBy: 'g',
      groupMode: 'stacked',
      min: 0,
      max: 1e-100,
    });
    const f = pending(fitBarchart(m, cellOf(200), m6));
    const g = f.grouped;
    expect(g.spanUnits).toBeGreaterThan(0);
    expect(g.domain).toEqual({ min: 0, max: 1 });
    expect(f.planned.coverage.outside).toBe(1);
    const o = {
      along: 200,
      domain: g.domain,
      spanUnits: g.spanUnits,
      percent: false,
      valueScale: g.valueScale,
      bounds: { min: scaledSum([0]), max: scaledSum([1e-100]) },
    };
    const p = stackPile(must(g.categories[0]).plan, g.groups, o);
    const pos = (u: number) => Math.min(Math.max(((u - g.domain.min) / g.spanUnits) * 200, 0), 200);
    expect(p.up.map((s) => [s.from, s.to])).toEqual([[0, 1]]);
    expect(p.up.map((s) => Math.abs(pos(s.to) - pos(s.from)))).toEqual([200]);
    expect(p.up.every((s) => Number.isFinite(s.from) && Number.isFinite(s.to))).toBe(true);
  });

  it('percent: shares; a negative or NaN part falls back to stacked', () => {
    const m = gmodel(grouped(), { groupBy: 'region', groupMode: 'percent' });
    const f = pending(fitBarchart(m, { width: 600, height: 240 }, m6));
    expect(f.grouped.mode).toBe('percent');
    expect(f.grouped.percentFallback).toBe(false);
    expect(f.grouped.domain).toEqual({ min: 0, max: 1 });
    const top = must(f.grouped.categories.find((c) => c.plan.name === '2.31'));
    const shares = must(top.pile).up.map((s) => s.to - s.from);
    [4 / 7, 2 / 7, 1 / 7].forEach((x, i) => {
      expect(shares[i]).toBeCloseTo(x, 12);
    });

    for (const v of [-2, NaN]) {
      const n = gmodel(instant(groupedWith('2.32', 'ap', v)), {
        groupBy: 'region',
        groupMode: 'percent',
      });
      const g = pending(fitBarchart(n, { width: 600, height: 240 }, m6)).grouped;
      expect(g.mode).toBe('stacked');
      expect(g.percentFallback).toBe(true);
      if (Number.isNaN(v)) {
        const c = must(g.categories.find((x) => x.plan.name === '2.32'));
        expect(must(c.pile).noData.map((x) => x.labels['region'])).toEqual(['ap']);
      }
    }
  });

  it('table: a merged member is drawn, shown as its other ±; the meter is 100 %', () => {
    const r = oneCategory([800, 150, 2]);
    const m = gmodel(r, { categoryBy: 'c', groupBy: 'g', groupMode: 'stacked' });
    const f = pending(fitBarchart(m, cellOf(200, 600), m6));
    const merged = must(f.planned.rows.rows.find((x) => x.mark.value === 2));
    expect(merged.shownAs).toBe('other + (1)');
    expect(merged.cells[4]).toBe('yes');
    expect(coverageText(f.planned.coverage)).toBe('100 %');
  });
});

/** `GROUPED` with (version, region) holding `v`. */
function groupedWith(version: string, region: string, v: number): InstantSpec[] {
  const r = grouped();
  if (r.kind !== 'series') return [];
  return r.series.map((s) => ({
    labels: s.labels,
    value:
      s.labels['version'] === version && s.labels['region'] === region ? v : (s.values[0] ?? NaN),
  }));
}
