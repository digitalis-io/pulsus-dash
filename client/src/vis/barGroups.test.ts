/**
 * Grouped and stacked bars (plan #434 §5; T22-035 to T22-037): the group cap and its meter text,
 * the stacks with `other ±`, and the overflow-safe totals.
 */
import { describe, expect, it } from 'vitest';
import type { CategoryRow, State } from '../data/frames';
import { fkey, grouped10FailingMarks, grouped10Marks, row } from '../test/categoryFixtures';
import {
  capGroups,
  categoryPlans,
  compareScaled,
  groupCoverageText,
  groupMarks,
  groupOrder,
  inUnits,
  scaledSum,
  scaledValue,
  stackPile,
  type CategoryPlan,
  type Group,
  type GroupedMark,
  type Pile,
  type PileOptions,
  type Segment,
} from './barGroups';
import { capMarks } from './reduce';

/** `x` after asserting it is set (an assertion failure, not a TypeError, when it is not). */
function must<T>(x: T | null | undefined): T {
  expect(x).not.toBeNull();
  expect(x).toBeDefined();
  if (x === null || x === undefined) throw new Error('unset');
  return x;
}

const names = (gs: readonly Group[]): string[] => gs.map((g) => g.name);

/** The cap of the marks of `rows`, grouped by `region` with categories by `version`. */
function capOf(rows: readonly CategoryRow[]) {
  const marks = groupMarks(rows, 'region', 'version');
  const groups = groupOrder(marks, 'region');
  return { groups, cap: capGroups(marks, groups, 'grouped') };
}

describe('unit:group-cap', () => {
  it('kept set: max, min and the failing group, then group order', () => {
    const { groups, cap } = capOf(grouped10Marks());
    expect(names(groups)).toEqual(['r9', 'r8', 'r1', 'r2', 'r0', 'r3', 'r4', 'r5', 'r6', 'r7']);
    expect(names(cap.drawn)).toEqual(['r9', 'r8', 'r1', 'r2', 'r0', 'r3', 'r4']);
    expect(names(cap.omitted)).toEqual(['r5', 'r6', 'r7']);
    expect(groupCoverageText(must(cap.coverage))).toBe(
      'showing 7 of 10 groups; kept max (r9), min (r0), 1 of 1 group with failing',
    );
  });

  it('many failing: max, min, then the failing groups by count and group order', () => {
    const { cap } = capOf(grouped10FailingMarks());
    expect(names(cap.drawn)).toEqual(['r9', 'r8', 'r7', 'r6', 'r5', 'r4', 'r0']);
    expect(groupCoverageText(must(cap.coverage))).toBe(
      'showing 7 of 10 groups; kept max (r9), min (r0), 5 of 8 groups with failing; ' +
        '3 groups with failing not shown',
    );
  });

  it('one group holds both extremes', () => {
    const rows: CategoryRow[] = [];
    let n = 0;
    for (const version of ['a', 'b'])
      for (let j = 0; j < 8; j++) {
        const value = j === 0 ? (version === 'a' ? -1 : 99) : 10;
        n += 1;
        rows.push(
          row(fkey(n), `${version} g${String(j)}`, value, { version, region: `g${String(j)}` }),
        );
      }
    const { cap } = capOf(rows);
    expect(groupCoverageText(must(cap.coverage))).toBe(
      'showing 7 of 8 groups; kept max and min (g0)',
    );
  });
});

const CATEGORY = '["c",["v","x"]]';

/** One category `x` with a part per value in groups g0, g1, … (group index = position). */
function pileOf(values: readonly number[], states: Readonly<Record<number, State>> = {}) {
  const groups: Group[] = values.map((v, i) => ({
    key: `g${String(i)}`,
    name: `g${String(i)}`,
    index: i,
    magnitude: scaledSum([Math.abs(v)]),
  }));
  const marks: GroupedMark[] = values.map((v, i) => ({
    row: {
      key: fkey(i + 1),
      labels: { c: 'x', g: `g${String(i)}` },
      name: `x · g${String(i)}`,
      value: v,
      state: states[i] ?? null,
      baseline: null,
      anomaly: null,
      members: null,
    },
    categoryKey: CATEGORY,
    groupKey: `g${String(i)}`,
  }));
  const total = scaledSum(values);
  const sv = scaledValue(total);
  const plan: CategoryPlan = {
    key: CATEGORY,
    name: 'x',
    value: sv.value,
    total,
    atLeast: sv.atLeast,
    state: null,
    marks,
  };
  return { plan, groups };
}

/** The pile options for a value domain [lo, hi] (real values) laid over `along` px. */
function over(lo: number, hi: number, along: number): PileOptions {
  const valueScale = scaledSum([Math.max(Math.abs(lo), Math.abs(hi))]);
  const domain = {
    min: inUnits(scaledSum([lo]), valueScale),
    max: inUnits(scaledSum([hi]), valueScale),
  };
  return {
    along,
    domain,
    spanUnits: domain.max - domain.min,
    percent: false,
    valueScale,
  };
}

/** A segment's length in px under `o` (0 with no span). */
const px = (s: Segment, o: PileOptions): number =>
  o.spanUnits > 0 ? (Math.abs(s.to - s.from) / o.spanUnits) * o.along : 0;

const brief = (ss: readonly Segment[]) => ss.map((s) => [s.mark.value, s.slot, s.leader]);

const others = (p: Pile): Segment[] => [...p.up, ...p.down].filter((s) => s.slot === -1);

describe('unit:stack-other', () => {
  it('piles: up from 0, down from 0, small parts merged into other ±', () => {
    const { plan, groups } = pileOf([80, 15, 2, -2, -30]);
    const o = over(-32, 97, 129);
    const p = stackPile(plan, groups, o);
    expect(brief(p.up)).toEqual([
      [80, 0, false],
      [15, 1, false],
      [2, -1, true],
    ]);
    expect(brief(p.down)).toEqual([
      [-30, 4, false],
      [-2, -1, true],
    ]);
    const [plus, minus] = others(p);
    expect(plus?.mark.name).toBe('other + (1)');
    expect(plus?.mark.key).toBe(`other+:${CATEGORY}`);
    expect(plus?.mark.state).toBeNull();
    expect(plus?.mark.members?.map((m) => m.key)).toEqual([fkey(3)]);
    expect(minus?.mark.name).toBe('other − (1)');
    expect(minus?.mark.key).toBe(`other-:${CATEGORY}`);
    expect(minus?.mark.members?.map((m) => m.key)).toEqual([fkey(4)]);
    expect(scaledValue(p.total).value).toBe(65);
    // 1 px per unit: the parts at their true sizes, piled from 0.
    expect(p.up.map((s) => Math.round(px(s, o)))).toEqual([80, 15, 2]);
    expect(p.down.map((s) => Math.round(px(s, o)))).toEqual([30, 2]);
    expect(p.up[0]?.from).toBe(0);
    expect(p.down[0]?.from).toBe(0);

    const failing = pileOf([80, 15, 2, -2, -30], { 2: 'failing' });
    const q = stackPile(failing.plan, failing.groups, o);
    expect(brief(q.up)).toEqual([
      [80, 0, false],
      [15, 1, false],
      [2, 2, true],
    ]);
    expect(q.up.some((s) => s.slot === -1)).toBe(false);
    expect(brief(q.down)).toEqual([
      [-30, 4, false],
      [-2, -1, true],
    ]);
  });

  it('index ≥ 7 merges; a non-OK part keeps its own segment', () => {
    const nine = Array.from({ length: 9 }, () => 50);
    const o = over(0, 450, 450);
    const a = pileOf(nine);
    const p = stackPile(a.plan, a.groups, o);
    expect(p.up.map((s) => s.slot)).toEqual([0, 1, 2, 3, 4, 5, 6, -1]);
    expect(others(p)[0]?.mark.name).toBe('other + (2)');
    const b = pileOf(nine, { 8: 'failing' });
    const q = stackPile(b.plan, b.groups, o);
    expect(q.up.map((s) => s.slot)).toEqual([0, 1, 2, 3, 4, 5, 6, 8, -1]);
    const other = others(q)[0];
    expect(other?.mark.name).toBe('other + (1)');
    expect(other?.mark.members?.map((m) => m.key)).toEqual([fkey(8)]);
  });

  it('tiny and zero spans: finite extents, true sizes, no NaN', () => {
    const tiny = pileOf([9e-308, 5e-309, 3.5e-309, 1e-309, 0.5e-309, 0], { 5: 'failing' });
    const o = over(0, 1e-307, 200);
    expect(o.spanUnits).toBe(1);
    const p = stackPile(tiny.plan, tiny.groups, o);
    expect(p.up.map((s) => s.slot)).toEqual([0, 1, 2, 5, -1]);
    const sizes = p.up.map((s) => px(s, o));
    expect(sizes[0]).toBeCloseTo(180, 6);
    expect(sizes[1]).toBeCloseTo(10, 6);
    expect(sizes[2]).toBeCloseTo(7, 6);
    expect(sizes[3]).toBe(0);
    expect(sizes[4]).toBeCloseTo(3, 6);
    expect(p.up[3]?.leader).toBe(true);
    expect(p.up[4]?.leader).toBe(true);
    expect(p.up[4]?.mark.name).toBe('other + (2)');
    for (const s of p.up) {
      expect(Number.isFinite(s.from) && Number.isFinite(s.to)).toBe(true);
    }

    const zero = pileOf([0, 0]);
    const z = over(0, 0, 200);
    expect(z.spanUnits).toBe(0);
    const q = stackPile(zero.plan, zero.groups, z);
    expect(q.up.map((s) => s.slot)).toEqual([0, 1]);
    for (const s of q.up) {
      expect([s.from, s.to, px(s, z)]).toEqual([0, 0, 0]);
    }
  });

  it('stack-small: three small parts make one other + (3) with a leader', () => {
    const { plan, groups } = pileOf([80, 15, 2, 2, 1]);
    const p = stackPile(plan, groups, over(0, 100, 100));
    expect(p.up.map((s) => s.slot)).toEqual([0, 1, -1]);
    expect(p.up[2]?.mark.name).toBe('other + (3)');
    expect(p.up[2]?.leader).toBe(true);
  });
});

/** The stacked plans of categories `c` → parts (each in its own group g0, g1, …), sorted by value. */
function stackedPlans(parts: Readonly<Record<string, readonly number[]>>): CategoryPlan[] {
  const rows: CategoryRow[] = [];
  for (const [c, values] of Object.entries(parts))
    values.forEach((v, i) => {
      rows.push(row(fkey(rows.length + 1), `${c} g${String(i)}`, v, { c, g: `g${String(i)}` }));
    });
  const marks = groupMarks(rows, 'g', 'c');
  const cap = capGroups(marks, groupOrder(marks, 'g'), 'stacked');
  return categoryPlans(marks, cap, 'stacked', 'valueDesc', 'c');
}

describe('unit:grouped-plan (scaled)', () => {
  it('scaled cap: saturated totals still order, keeping max and min', () => {
    const byTotal = (a: CategoryPlan, b: CategoryPlan): number => compareScaled(a.total, b.total);
    const big = stackedPlans({
      a: [1e308, 1e308],
      b: [1e308, 1e308, 1e308],
      c: [1e308, 1e308, 1e308, 1e308],
    });
    expect(big.map((c) => c.name)).toEqual(['c', 'b', 'a']);
    const capped = capMarks(big, 2, byTotal);
    expect(capped.drawn.map((c) => c.name)).toEqual(['c', 'a']);
    expect(capped.kept.min && capped.kept.max).toBe(true);

    const signed = stackedPlans({ a: [-1e308, -1e308], b: [1], c: [1e308, 1e308, 1e308] });
    const s = capMarks(signed, 2, byTotal);
    expect(s.drawn.map((c) => c.name)).toEqual(['c', 'a']);
    expect(s.kept.min && s.kept.max).toBe(true);
    expect(compareScaled(must(s.drawn[1]).total, scaledSum([-1e308, -1e308]))).toBe(0);
    expect(compareScaled(must(s.drawn[0]).total, scaledSum([1e308, 1e308, 1e308]))).toBe(0);
    expect(scaledValue(must(s.drawn[1]).total)).toEqual({
      value: -Number.MAX_VALUE,
      atLeast: true,
    });
  });

  it('identical labels in a slot beside a differing mark: three distinct group keys', () => {
    const rows = [
      row(fkey(1), 'a eu', 1, { c: 'a', g: 'eu' }),
      row(fkey(2), 'a eu', 2, { c: 'a', g: 'eu' }),
      row(fkey(3), 'a eu pod', 3, { c: 'a', g: 'eu', pod: 'x' }),
    ];
    const keys = groupMarks(rows, 'g', 'c').map((m) => m.groupKey);
    expect(new Set(keys).size).toBe(3);
    const marks = groupMarks(rows, 'g', 'c');
    expect(new Set(groupOrder(marks, 'g').map((x) => x.name)).size).toBe(3);
  });

  it('compareScaled is a total order across magnitudes (review r2)', () => {
    const zero = scaledSum([1e308, -1e308]);
    expect(zero).toMatchObject({ scale: 1e308, sum: 0 });
    expect(compareScaled(zero, scaledSum([1e-100]))).toBe(-1);
    expect(compareScaled(scaledSum([1e-100]), zero)).toBe(1);
    expect(compareScaled(scaledSum([-1e-100]), zero)).toBe(-1);
    expect(compareScaled(zero, scaledSum([]))).toBe(0);
    const order = [-1e300, -1e-300, 0, 1e-300, 1e300].map((v) => scaledSum([v]));
    for (let i = 0; i < order.length; i++)
      for (let j = 0; j < order.length; j++)
        expect(compareScaled(must(order[i]), must(order[j])), `${String(i)} ${String(j)}`).toBe(
          Math.sign(i - j),
        );
    expect(compareScaled(scaledSum([1e300, 1e-300]), scaledSum([1e300]))).toBe(0);
    expect(compareScaled(scaledSum([3, 1]), scaledSum([4]))).toBe(0);
    expect(compareScaled(scaledSum([3, 1]), scaledSum([4.000000001]))).toBe(-1);
  });

  it('a cap of 2 over totals across magnitudes keeps the true max and min', () => {
    const plans = stackedPlans({ a: [1e308, -1e308], b: [1e-100], c: [-1e-100], d: [1e-300] });
    expect(plans.map((c) => c.name)).toEqual(['b', 'd', 'a', 'c']);
    const capped = capMarks(plans, 2, (x, y) => compareScaled(x.total, y.total));
    expect(capped.drawn.map((c) => c.name)).toEqual(['b', 'c']);
    expect(capped.kept.min && capped.kept.max).toBe(true);
  });

  it('scaled order: magnitudes past MAX_VALUE still order the groups', () => {
    const rows = [
      row(fkey(1), 'a g1', 1e308, { c: 'a', g: 'g1' }),
      row(fkey(2), 'b g1', 1e308, { c: 'b', g: 'g1' }),
      row(fkey(3), 'a g2', 1.5e308, { c: 'a', g: 'g2' }),
    ];
    const marks = groupMarks(rows, 'g', 'c');
    expect(names(groupOrder(marks, 'g'))).toEqual(['g1', 'g2']);
  });
});
