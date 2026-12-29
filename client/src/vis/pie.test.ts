/**
 * Pie and donut with the guard (T22 §10.5, I3 #175): `unit:pie-guard`, `unit:pie-auto-zero`,
 * `unit:autovis-table` (the pie rows) and `unit:category-other`. T22 §10.1 files `unit:category-*`
 * under `reduce.test.ts`; the pie plan has its own module, so its gates sit beside it.
 */
import { describe, expect, it } from 'vitest';
import type { CategoryRow } from '../data/frames';
import type { Unit } from '../i18n/format';
import {
  COMPLETE,
  fkey,
  instant,
  many,
  PIE_NINE,
  PIE_SIX,
  PIE_SMALL,
  range,
} from '../test/categoryFixtures';
import { autoVis, type ExploreResult, type VisKind } from './autovis';
import { barAction, barHint, type BarContext } from './barAction';
import { fitBarchart } from './barchart';
import { pieLayout, pieRowShares, pieShares, pieValueText } from '../engine/canvas2d/pieLayout';
import { validateFrameData } from '../data/frames';
import { formatValue } from '../i18n/format';
import { seriesColourIndex } from '../engine/canvas2d/seriesColour';
import { accentOf } from '../inspector/accent';
import {
  PIE_STYLES,
  fitPie,
  OTHER_PIE_KEY,
  pieGuard,
  piePlan,
  pieRoom,
  pieWedges,
  type PieModel,
} from './pie';
import { coverageText, panelCsv, panelRows } from './reduce';

const PLAIN = { unit: { kind: 'none' }, decimals: null, noValue: null } as const;
const NONE: Unit = { kind: 'none' };
type NonString = Exclude<ExploreResult, { kind: 'string' }>;

function plan(r: ExploreResult, options: Record<string, unknown> = {}) {
  return piePlan(r as NonString, {
    title: 'Versions',
    unit: NONE,
    options,
    thresholds: null,
    legendFormat: null,
  });
}

function pieModel(r: ExploreResult): PieModel {
  const p = plan(r);
  if (p.kind !== 'pie') throw new Error(`not a pie: ${p.notice}`);
  return p.model;
}

describe('unit:pie-styles', () => {
  it('a board that says nothing has a dial; a saved style is the plan’s', () => {
    const style = (o: Record<string, unknown>) => {
      const p = plan(instant(PIE_SIX), o);
      return p.kind === 'pie' ? p.model.spec.style : null;
    };
    expect(style({})).toBe('dial');
    for (const s of PIE_STYLES) expect(style({ pieStyle: s })).toBe(s);
    expect(style({ pieStyle: 'other' })).toBe('dial');
  });

  it('no two parts share a colour, and the Inspector opens in the part’s own', () => {
    const m = pieModel(instant(PIE_SIX));
    const colours = m.all.map(seriesColourIndex);
    expect(new Set(colours).size).toBe(6);
    for (const r of m.all) {
      const a = barAction(
        { keys: [r.key], gesture: 'click', source: 'pointer' },
        {
          model: m,
          surface: 'board',
          filters: [],
          origin: { surface: 'board', panelId: 'p-1', title: 'V', query: null, unit: NONE },
          window: { fromMs: 0, toMs: 1 },
        },
      );
      if (a.kind !== 'click') throw new Error('not a click');
      expect(accentOf(a.target, null)).toEqual({ kind: 'series', index: seriesColourIndex(r) });
    }
  });
});

const marks = (values: readonly number[]): CategoryRow[] =>
  values.map((value, i) => ({
    key: fkey(i + 1),
    labels: { n: String(i) },
    name: String(i),
    value,
    state: null,
    baseline: null,
    anomaly: null,
    members: null,
  }));

describe('unit:pie-guard', () => {
  it('more than 6 parts, a negative or missing part, or a zero total: bars, with the notice', () => {
    expect(pieGuard(marks([9, 8, 7, 6, 5, 4, 3, 2, 1]))).toEqual({
      kind: 'bars',
      notice: '9 parts: shown as bars',
    });
    expect(pieGuard(marks([3, -1, 2]))).toEqual({
      kind: 'bars',
      notice: 'Negative or missing parts: shown as bars',
    });
    expect(pieGuard(marks([3, NaN, 2])).kind).toBe('bars');
    expect(pieGuard(marks([0, 0, 0]))).toEqual({
      kind: 'bars',
      notice: 'All parts are 0: shown as bars',
    });
    expect(pieGuard(marks([3, 2, 1]))).toEqual({ kind: 'pie' });
    expect(pieGuard(marks([6, 5, 4, 3, 2, 1]))).toEqual({ kind: 'pie' });
  });

  it('a pie of 9 parts plans as a bar chart in value order', () => {
    const p = plan(instant(PIE_NINE));
    expect(p.kind).toBe('bars');
    if (p.kind !== 'bars') return;
    expect(p.notice).toBe('9 parts: shown as bars');
    expect(p.model.all.map((r) => r.value)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);
  });

  it('an explicit pie over `many` falls back with the bar chart cap and coverage', () => {
    const rows = many();
    const p = plan(instant(rows.map((x) => ({ key: x.key, labels: x.labels, value: x.value }))));
    expect(p.kind).toBe('bars');
    if (p.kind !== 'bars') return;
    expect(p.notice).toBe('250 parts: shown as bars');
    // `many`'s states as the fixture sets them: only the 10 is failing.
    const fit = fitBarchart(
      { ...p.model, all: rows },
      { width: 600, height: 2_900 },
      (s) => s.length * 7,
    );
    expect(coverageText(fit.coverage)).toBe('showing 200 of 250; kept min, max, 1 failing');
    expect(fit.coverage.total).toBe(250);
  });
});

describe('unit:pie-auto-zero', () => {
  it('auto with parts over [0, 0, 0] is a bar chart', () => {
    const r = instant([
      { labels: { v: 'a' }, value: 0 },
      { labels: { v: 'b' }, value: 0 },
      { labels: { v: 'c' }, value: 0 },
    ]);
    const all = new Set<VisKind>(['line', 'bars', 'heatmap', 'stat', 'barchart', 'pie']);
    expect(
      autoVis({ histogram: false, rateApplied: false, result: r, available: all, parts: true }).vis,
    ).toBe('barchart');
  });
});

describe('unit:autovis-table (pie, T22 §4.5 row 11)', () => {
  const all = new Set<VisKind>(['line', 'bars', 'heatmap', 'stat', 'barchart', 'pie']);
  const auto = (r: ExploreResult, o: { partition?: boolean; parts?: boolean; reducer?: boolean }) =>
    autoVis({ histogram: false, rateApplied: false, result: r, available: all, ...o }).vis;
  const six = instant(PIE_SIX);
  const sixRange = range(PIE_SIX.map((s) => ({ labels: s.labels, values: [s.value] })));
  const seven = instant([...PIE_SIX, { labels: { version: '2.36' }, value: 5 }]);

  it('a partition of up to 6 parts is a pie, instant or range with a reducer', () => {
    expect(auto(six, { partition: true })).toBe('pie');
    expect(auto(sixRange, { partition: true, reducer: true })).toBe('pie');
    expect(auto(sixRange, { partition: true })).toBe('line');
  });

  it('7 parts, or no whole, are bars; parts: true makes a pie', () => {
    expect(auto(seven, { partition: true })).toBe('barchart');
    expect(auto(six, {})).toBe('barchart');
    expect(auto(six, { parts: true })).toBe('pie');
  });

  it('without pie available, row 11 stays a bar chart', () => {
    const noPie = new Set<VisKind>(['line', 'bars', 'heatmap', 'stat', 'barchart']);
    expect(
      autoVis({
        histogram: false,
        rateApplied: false,
        result: six,
        available: noPie,
        partition: true,
      }).vis,
    ).toBe('barchart');
  });
});

describe('unit:category-other', () => {
  // A 136 px square cell: a dial of 48 px radius, so 1.5 % is a 4.5 px arc.
  const SIZE = { width: 136, height: 136 };

  it('pie-six: six wedges, patterns 0…5 in sort order, no aggregate', () => {
    const fit = fitPie(pieModel(instant(PIE_SIX)), SIZE);
    expect(fit.radius).toBe(48);
    expect(fit.data.categories.map((r) => r.name)).toEqual([
      '2.30',
      '2.31',
      '2.32',
      '2.33',
      '2.34',
      '2.35',
    ]);
    expect(fit.data.categories.every((r) => r.members === null)).toBe(true);
  });

  it('pie-small: the four wedges under 6 px merge into other (4), last', () => {
    const fit = fitPie(pieModel(instant(PIE_SMALL)), SIZE);
    const names = fit.data.categories.map((r) => r.name);
    expect(names).toEqual(['2.36', '2.37', 'other (4)']);
    const other = fit.data.categories[2];
    expect(other?.key).toBe(OTHER_PIE_KEY);
    expect(other?.value).toBe(4);
    expect(other?.members?.map((m) => m.labels['version'])).toEqual([
      '2.38',
      '2.39',
      '2.40',
      '2.41',
    ]);
    expect(new Set(other?.members?.map((m) => m.key)).size).toBe(4);
    // Every part is drawn, the merged ones inside the aggregate: the meter reads 100 %.
    expect(fit.coverage).toMatchObject({ total: 6, drawn: 6 });
  });

  it('the table rows: 6, members shown as other (4); the CSV has the same rows', () => {
    const m = pieModel(instant(PIE_SMALL));
    const fit = fitPie(m, SIZE);
    const rows = panelRows('pie', m.all, fit.data.categories, NONE);
    expect(rows.columns).toEqual(['name', 'value', 'percent', 'state', 'drawn', 'shown as']);
    expect(rows.rows.map((r) => [r.cells[0], r.cells[4], r.cells[5]])).toEqual([
      ['2.36', 'yes', '2.36'],
      ['2.37', 'yes', '2.37'],
      ['2.38', 'yes', 'other (4)'],
      ['2.39', 'yes', 'other (4)'],
      ['2.40', 'yes', 'other (4)'],
      ['2.41', 'yes', 'other (4)'],
    ]);
    expect(rows.rows.map((r) => r.cells[2])).toEqual(['90', '6', '1.5', '1', '1', '0.5']);
    expect(fit.rows).toEqual(rows);
    const csv = panelCsv(rows).trim().split('\r\n');
    expect(csv[0]).toBe('name,value,percent,state,drawn,shown as');
    expect(csv).toHaveLength(7);
  });

  it('a click on other (4) selects its members and filters nothing; a member filters', () => {
    const m = pieModel(instant(PIE_SMALL));
    const fit = fitPie(m, SIZE);
    const c: BarContext = {
      model: m,
      drawn: fit.data.categories,
      surface: 'board',
      filters: [],
      origin: { surface: 'board', panelId: 'p-1', title: 'Versions', query: null, unit: NONE },
      window: { fromMs: 0, toMs: 1 },
    };
    const a = barAction({ keys: [OTHER_PIE_KEY], gesture: 'click', source: 'pointer' }, c);
    expect(a.kind).toBe('click');
    if (a.kind !== 'click') return;
    expect(a.filter).toBeNull();
    expect(a.selection.keys).toHaveLength(4);
    expect(a.target.target.members).toHaveLength(4);
    expect(a.target.target.kind).toBe('pie');
    const other = fit.data.categories[2];
    if (other === undefined) throw new Error('no aggregate');
    expect(barHint(other, c)).toBe(
      "Can't filter: other (4) — pick a member from the legend or table",
    );
    const key40 = m.all.find((r) => r.name === '2.40')?.key ?? '';
    const b = barAction({ keys: [key40], gesture: 'click', source: 'pointer' }, c);
    expect(b.kind === 'click' && b.filter).toEqual({ key: 'version', value: '2.40' });
    expect(COMPLETE.truncated).toBe(false);
  });
});

describe('unit:category-other (one thin wedge, review r1)', () => {
  // 97, 2.5 and 0.5 at a 60 px radius: 0.5 % is a 1.9 px arc, 2.5 % a 9.4 px one.
  const ONE_THIN = [
    { labels: { version: '2.50' }, value: 97 },
    { labels: { version: '2.51' }, value: 2.5 },
    { labels: { version: '2.52' }, value: 0.5 },
  ];
  const SIZE = { width: 136, height: 136 };

  it('a single wedge under 6 px goes into other (1), with its member', () => {
    const m = pieModel(instant(ONE_THIN));
    const fit = fitPie(m, SIZE);
    expect(fit.data.categories.map((r) => r.name)).toEqual(['2.50', '2.51', 'other (1)']);
    const other = fit.data.categories[2];
    expect(other?.key).toBe(OTHER_PIE_KEY);
    expect(other?.members?.map((x) => x.name)).toEqual(['2.52']);
  });

  it('its table row is shown as other (1); a click selects the member and inspects it', () => {
    const m = pieModel(instant(ONE_THIN));
    const fit = fitPie(m, SIZE);
    const rows = panelRows('pie', m.all, fit.data.categories, NONE);
    expect(rows.rows.map((r) => [r.cells[0], r.cells[5]])).toEqual([
      ['2.50', '2.50'],
      ['2.51', '2.51'],
      ['2.52', 'other (1)'],
    ]);
    const c: BarContext = {
      model: m,
      drawn: fit.data.categories,
      surface: 'board',
      filters: [],
      origin: { surface: 'board', panelId: 'p-1', title: 'Versions', query: null, unit: NONE },
      window: { fromMs: 0, toMs: 1 },
    };
    const a = barAction({ keys: [OTHER_PIE_KEY], gesture: 'click', source: 'pointer' }, c);
    if (a.kind !== 'click') throw new Error('not a click');
    const member = m.all.find((r) => r.name === '2.52')?.key;
    expect(a.selection.keys).toEqual([member]);
    expect(a.target.target.members?.map((x) => x.name)).toEqual(['2.52']);
    expect(a.filter).toBeNull();
  });
});

describe('unit:pie-shares (large values, review r1)', () => {
  it('[1e308, 1e308] is two halves: a pie, two half wedges, 50 % each', () => {
    const r = instant([
      { labels: { v: 'a' }, value: 1e308 },
      { labels: { v: 'b' }, value: 1e308 },
    ]);
    const m = pieModel(r);
    const fit = fitPie(m, { width: 136, height: 136 });
    expect(fit.data.categories.map((x) => x.members)).toEqual([null, null]);
    expect(panelRows('pie', m.all, fit.data.categories, NONE).rows.map((x) => x.cells[2])).toEqual([
      '50',
      '50',
    ]);
  });

  it('a share is never NaN or infinite, and the shares sum to 1', () => {
    for (const values of [
      [1e308, 1e308],
      [Number.MAX_VALUE, Number.MAX_VALUE, 1],
      [5e-324, 5e-324],
      [3, 1],
    ]) {
      const s = pieShares(values);
      for (const x of s) expect(Number.isFinite(x)).toBe(true);
      expect(s.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    }
    expect(pieShares([3, 1])).toEqual([0.75, 0.25]);
    expect(pieShares([0, 0])).toEqual([0, 0]);
  });
});

describe('unit:pie-shares (merged large values, review r2)', () => {
  const NAMES = (rows: readonly CategoryRow[]): string[] => rows.map((x) => x.name);

  it('[1e308, 1e308] at a 1 px radius: other (2) is finite, valid, the whole pie, shown as ≥ max', () => {
    const m = pieModel(
      instant([
        { labels: { v: 'a' }, value: 1e308 },
        { labels: { v: 'b' }, value: 1e308 },
      ]),
    );
    const fit = fitPie(m, { width: 18, height: 18 });
    expect(fit.radius).toBe(1);
    expect(NAMES(fit.data.categories)).toEqual(['other (2)']);
    const other = fit.data.categories[0];
    if (other === undefined) throw new Error('no aggregate');
    expect(Number.isFinite(other.value)).toBe(true);
    expect(validateFrameData(fit.spec, fit.data)).toBeNull();
    expect(pieRowShares(fit.data.categories)).toEqual([1]);
    expect(pieValueText(other, PLAIN)).toBe(`≥ ${formatValue(1e308, NONE)}`);
  });

  it('[1.5e308, 1e308, 1e308] at a 3 px radius: other (2) keeps the sum of its members’ shares', () => {
    const m = pieModel(
      instant([
        { labels: { v: 'a' }, value: 1.5e308 },
        { labels: { v: 'b' }, value: 1e308 },
        { labels: { v: 'c' }, value: 1e308 },
      ]),
    );
    const fit = fitPie(m, { width: 22, height: 22 });
    expect(fit.radius).toBe(3);
    expect(NAMES(fit.data.categories)).toEqual(['a', 'other (2)']);
    expect(validateFrameData(fit.spec, fit.data)).toBeNull();
    const [a, o] = pieRowShares(fit.data.categories);
    expect(a).toBeCloseTo(3 / 7, 12);
    expect(o).toBeCloseTo(4 / 7, 12);
    const l = pieLayout(fit.data.categories, 22, 22, false);
    expect((l.wedges[1]?.a1 ?? 0) - (l.wedges[1]?.a0 ?? 0)).toBeCloseTo((2 * Math.PI * 4) / 7, 12);
  });

  it('a finite merged sum is the plain sum, not a lower bound', () => {
    const m = pieModel(instant(PIE_SMALL));
    const fit = fitPie(m, { width: 136, height: 136 });
    const other = fit.data.categories.at(-1);
    if (other === undefined) throw new Error('no aggregate');
    expect(other.value).toBe(4);
    expect(pieValueText(other, PLAIN)).toBe(formatValue(4, NONE));
  });
});

// #423: a legend under the pie took its height from the rows that the merge left, and the merge went by the height left.
describe('unit:pie-room', () => {
  const thin = pieModel(
    instant([60, 25, 10, 3, 1.2, 0.8].map((value, i) => ({ labels: { v: String(i) }, value }))),
  );
  /** The pie's height under which `rows` of the legend stand, as the stylesheet lays it out. */
  const left = (height: number, gap: number, rows: number): number =>
    height - gap - Math.min(0.6 * height, 24 * rows);
  /** The rows of `all` at radius `r`: one for each wedge, and at most one for each member of `other (n)`. */
  const rowsAt = (r: number): number =>
    pieWedges(thin.all, r).reduce((n, w) => n + 1 + (w.members?.length ?? 0), 0);

  it('by the cell alone: under the pie a row for each part and one more, at most 60 %', () => {
    expect(pieRoom({ width: 400, height: 356 }, 6, true)).toEqual({ width: 400, height: 176 });
    expect(pieRoom({ width: 300, height: 356 }, 6, false)).toEqual({ width: 300, height: 180 });
    expect(pieRoom({ width: 300, height: 250 }, 6, false).height).toBeCloseTo(250 - 8 - 150, 9);
  });

  it('beside the pie all the width that the legend may have', () => {
    expect(pieRoom({ width: 400, height: 356 }, 6, false)).toEqual({ width: 184, height: 356 });
    expect(pieRoom({ width: 900, height: 356 }, 6, false)).toEqual({ width: 566, height: 356 });
    expect(pieRoom({ width: 900, height: 356 }, 6, true)).toEqual({ width: 344, height: 356 });
    expect(pieRoom({ width: 300, height: 200 }, 6, false)).toEqual({ width: 134, height: 200 });
    expect(pieRoom({ width: 10, height: 5 }, 6, true)).toEqual({ width: 0, height: 5 });
  });

  it('no merge leaves the pie less than that, so no slice is under 6 px', () => {
    for (let height = 120; height <= 700; height += 7)
      for (const [width, long, gap] of [
        [300, false, 8],
        [300, true, 8],
        [430, true, 12],
      ] as const) {
        if (width * 4 > height * 5) continue;
        const room = pieRoom({ width, height }, thin.all.length, long);
        for (let r = 0; r < 200; r += 5)
          expect(
            left(height, gap, rowsAt(r)),
            `${String(width)}x${String(height)}`,
          ).toBeGreaterThanOrEqual(room.height);
      }
  });
});
