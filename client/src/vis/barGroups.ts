/**
 * Grouped and stacked bar charts (T22 §4.9; plan #434 §3.1, §4): pure and synchronous. A bar chart
 * with `groupBy` splits each category into groups (T22-035): marks keep their series keys and their
 * T22-004 names; categories and groups are told apart by structural keys, never by names. Grouped
 * mode draws at most 7 groups, keeping the signal (T22-036); a stack piles positive values up and
 * negative values down, merging the index ≥ 7 and the thinner-than-6-px OK parts into `other ±`
 * (T22-037).
 *
 * Totals are overflow-safe (`Scaled`, as `pieWhole`/`pieShare`): a value is `scale × sum`, with
 * `scale` the largest |part|, so a pile of 1e308 parts compares, orders and lays out without ever
 * forming ∞. INVARIANT (the grouped fit, `vis/barchart.ts`): `valueScale` bounds every domain end,
 * mark and pile end, so every position and extent is ≤ 1 in magnitude in units; pixel positions
 * are clamped to [0, along] after the ratio multiplication, so every layout quantity is finite for
 * every finite input and a zero-size segment is 0 px, never NaN. Totals and `outside` compare
 * unclamped `Scaled` values; no px-per-unit factor is ever formed.
 */
import type { Sort } from '../boards/options';
import {
  quoted,
  type CategoryMember,
  type CategoryRow,
  type GroupCoverage,
  type Labels,
  type State,
} from '../data/frames';
import { shownSeriesName } from './legendFormat';
import type { ThresholdState, ValueRange } from '../engine/api';
import { t } from '../i18n/t';
import { disambiguator, shownRaw } from './reduce';
import { SEVERITY } from './thresholds';

/** The most groups a grouped bar chart draws (`CATEGORY_PATTERNS` holds 7, T22-036). */
export const MAX_GROUPS = 7;
/** A stacked segment thinner than this merges into `other ±` (T22-037). */
export const MIN_SEGMENT_PX = 6;
/** Each drawn group adds this much to a grouped category's band (T22-035). */
export const GROUP_BAND_PX = 6;

export type GroupMode = 'grouped' | 'stacked' | 'percent';

/** A label value as an identity (§4.1): absent, `''`, or the raw value. */
export type ValueId = readonly ['a'] | readonly ['e'] | readonly ['v', string];

/** A mark of a grouped bar chart: its row (key and T22-004 name unchanged) and structural keys. */
export interface GroupedMark {
  readonly row: CategoryRow;
  /** JSON of `['c', ValueId]`, or `['s', sorted [k, v] pairs without groupBy]` without a label. */
  readonly categoryKey: string;
  /** JSON of `['g', ValueId]`, or `['d', ValueId, [k, ValueId][]]` for a shared slot. */
  readonly groupKey: string;
}

/** An overflow-safe sum: the value is `scale × sum`, `scale` the largest |part| ({0, 0}: none). */
export interface Scaled {
  readonly scale: number;
  readonly sum: number;
}

export interface Group {
  readonly key: string;
  /** Display only: unique, never a key. */
  readonly name: string;
  /** The group's position in group order. */
  readonly index: number;
  /** Σ|v| over its finite marks. */
  readonly magnitude: Scaled;
}

export interface GroupCap {
  /** In group order. */
  readonly drawn: readonly Group[];
  readonly omitted: readonly Group[];
  /** Null when no group was omitted. */
  readonly coverage: GroupCoverage | null;
}

export interface CategoryPlan {
  /** The structural category key. */
  readonly key: string;
  /** The unique display name. */
  readonly name: string;
  /**
   * Grouped: the largest-|v| finite drawn mark's value (ties: group order). Stacks:
   * `scaledValue(total).value`. NaN when no part is finite.
   */
  readonly value: number;
  /** Grouped: `scaledSum([value])`; stacks: Σ of the finite parts. Sort and cap compare it. */
  readonly total: Scaled;
  /** The total overflows: its label reads `≥`. */
  readonly atLeast: boolean;
  /** The worst state of its marks. */
  readonly state: State | null;
  /** Its marks in the drawn groups. */
  readonly marks: readonly GroupedMark[];
}

export interface Segment {
  /** The mark; for `other ±`, the aggregate with its members. */
  readonly mark: CategoryRow;
  /** The group index; −1 for `other ±`. */
  readonly slot: number;
  /** The value extent in units of `valueScale`; percent: shares in [0, 1]. */
  readonly from: number;
  readonly to: number;
  /** Thinner than 6 px: a leader-line label. */
  readonly leader: boolean;
}

export interface Pile {
  readonly up: readonly Segment[];
  readonly down: readonly Segment[];
  /** The non-finite parts: not piled. */
  readonly noData: readonly CategoryRow[];
  readonly total: Scaled;
  /** The total overflows: its label reads `≥ ‹largest part›`. */
  readonly atLeast: boolean;
}

/**
 * The layout a pile is cut for (§4.3): the value-axis length, the domain in units, its span, the
 * mode, the value scale and the fixed bounds (absent or null: none). A part with an end outside
 * the fixed bounds is clipped: it is never merged by its size.
 */
export interface PileOptions {
  readonly along: number;
  readonly domain: ValueRange;
  readonly spanUnits: number;
  readonly percent: boolean;
  readonly valueScale: Scaled;
  readonly bounds?: { readonly min: Scaled; readonly max: Scaled } | null;
}

const ZERO: Scaled = Object.freeze({ scale: 0, sum: 0 });

/** The finite parts of `values`, signed, as a `Scaled` sum; {0, 0} when none is finite or all are 0. */
export function scaledSum(values: Iterable<number>): Scaled {
  let scale = 0;
  const finite: number[] = [];
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    finite.push(v);
    const a = Math.abs(v);
    if (a > scale) scale = a;
  }
  if (scale === 0) return ZERO;
  let sum = 0;
  for (const v of finite) sum += v / scale;
  return { scale, sum };
}

/** `a + v` for a finite `v`, overflow-safe. */
function scaledAdd(a: Scaled, v: number): Scaled {
  const m = Math.abs(v);
  if (m <= a.scale) return a.scale === 0 ? a : { scale: a.scale, sum: a.sum + v / a.scale };
  return { scale: m, sum: a.sum * (a.scale / m) + v / m };
}

/** −1, 0 or 1: the sign of `x` (0 when its sum or its scale is 0). */
function signOf(x: Scaled): number {
  if (x.scale === 0 || x.sum === 0) return 0;
  return x.sum < 0 ? -1 : 1;
}

/**
 * −1, 0 or 1 as `a` is less than, equal to or greater than `b`, a total order at every magnitude:
 * the signs first (an exact zero apart), then the log magnitudes (`log scale + log |sum|`, reversed
 * for negatives), and only when those are within 1e-12 the ratio of the smaller scale to the
 * larger, so no comparison underflows a nonzero total to zero or multiplies up.
 */
export function compareScaled(a: Scaled, b: Scaled): number {
  const sa = signOf(a);
  const sb = signOf(b);
  if (sa !== sb) return sa < sb ? -1 : 1;
  if (sa === 0) return 0;
  const la = Math.log(a.scale) + Math.log(Math.abs(a.sum));
  const lb = Math.log(b.scale) + Math.log(Math.abs(b.sum));
  if (Math.abs(la - lb) > 1e-12) return (la < lb ? -1 : 1) * sa;
  let d: number;
  if (a.scale === b.scale) d = a.sum - b.sum;
  else if (a.scale > b.scale) d = a.sum - b.sum * (b.scale / a.scale);
  else d = a.sum * (a.scale / b.scale) - b.sum;
  return d < 0 ? -1 : d > 0 ? 1 : 0;
}

/** `x` as a number: ±`MAX_VALUE` and `atLeast` when it overflows. */
export function scaledValue(x: Scaled): { value: number; atLeast: boolean } {
  const v = x.scale * x.sum;
  if (Number.isFinite(v)) return { value: v, atLeast: false };
  return { value: x.sum < 0 ? -Number.MAX_VALUE : Number.MAX_VALUE, atLeast: true };
}

/** `x` in units of `u` (`(x.scale / u.scale) · x.sum / u.sum`); a number v passes as `scaledSum([v])`. */
export function inUnits(x: Scaled, u: Scaled): number {
  if (x.scale === 0 || x.sum === 0) return 0;
  return ((x.scale / u.scale) * x.sum) / u.sum;
}

function codeUnitOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function idOf(v: string | undefined): ValueId {
  return v === undefined ? ['a'] : v === '' ? ['e'] : ['v', v];
}

/** A value id's display (§4.1 step 6): the raw value (quoted when it reads as a marker) or the marker. */
function idName(label: string, id: ValueId): string {
  if (id[0] === 'a') return `${label} absent`;
  if (id[0] === 'e') return `${label}=""`;
  const raw = id[1];
  return raw === `${label} absent` ? JSON.stringify(raw) : shownRaw(raw);
}

/** `k="v"`, `k=""` or `k absent` (T22-004). */
function partName(k: string, id: ValueId): string {
  if (id[0] === 'a') return `${k} absent`;
  return `${k}=${quoted(id[0] === 'e' ? '' : id[1])}`;
}

/** `names` with the names still equal suffixed ` (1)`, ` (2)` in key order (T22-004's final pass). */
function uniqueNames(items: readonly { key: string; name: string }[]): string[] {
  const out = items.map((x) => x.name);
  const byName = new Map<string, number[]>();
  items.forEach((x, i) => {
    const list = byName.get(x.name);
    if (list === undefined) byName.set(x.name, [i]);
    else list.push(i);
  });
  for (const [name, list] of byName) {
    if (list.length < 2) continue;
    list
      .sort((a, b) => codeUnitOrder(items[a]?.key ?? '', items[b]?.key ?? ''))
      .forEach((i, n) => {
        out[i] = `${name} (${String(n + 1)})`;
      });
  }
  return out;
}

/** The sorted label pairs of `labels` without `by` (a category without an effective label). */
function pairsWithout(labels: Labels, by: string): [string, string][] {
  return Object.keys(labels)
    .filter((k) => k !== by)
    .sort(codeUnitOrder)
    .map((k) => [k, labels[k] ?? '']);
}

/**
 * The structural keys of `rows` (§4.1 steps 3 to 5): the category by `label` (or the label pairs
 * without `by`), the group by `by`; marks sharing a (category, group) slot get a group key of their
 * distinguishing labels (T22-004), plus the series key when their labels are identical, so each
 * becomes its own group and a generated group never meets a literal value.
 */
export function groupMarks(
  rows: readonly CategoryRow[],
  by: string,
  label: string | null,
): GroupedMark[] {
  // Keys by value: one JSON text per distinct label value (`undefined` is absent).
  const memo = <V>(make: (v: V) => string): ((v: V) => string) => {
    const m = new Map<V, string>();
    return (v) => {
      let k = m.get(v);
      if (k === undefined) {
        k = make(v);
        m.set(v, k);
      }
      return k;
    };
  };
  const catKey = memo((v: string | undefined) => JSON.stringify(['c', idOf(v)]));
  const baseKey = memo((v: string | undefined) => JSON.stringify(['g', idOf(v)]));
  const base = rows.map((r) => ({
    categoryKey:
      label === null ? JSON.stringify(['s', pairsWithout(r.labels, by)]) : catKey(r.labels[label]),
    groupKey: baseKey(r.labels[by]),
    id: idOf(r.labels[by]),
  }));
  const slots = new Map<string, number[]>();
  base.forEach((b, i) => {
    const slot = `${b.categoryKey}\u0000${b.groupKey}`;
    const list = slots.get(slot);
    if (list === undefined) slots.set(slot, [i]);
    else list.push(i);
  });
  const keys = base.map((b) => b.groupKey);
  const labelText = (l: Labels): string => JSON.stringify(pairsWithout(l, ''));
  for (const list of slots.values()) {
    if (list.length < 2) continue;
    // Marks whose labels are identical (a multi-query panel's refs) are told apart by series key.
    const same = new Map<string, number>();
    for (const i of list) {
      const k = labelText(rows[i]?.labels ?? {});
      same.set(k, (same.get(k) ?? 0) + 1);
    }
    for (const i of list) {
      const x = rows[i]?.labels ?? {};
      const others = list.filter((j) => j !== i).map((j) => rows[j]?.labels ?? {});
      const parts = disambiguator(x, others).map((k) => [k, idOf(x[k])] as const);
      const id = base[i]?.id ?? (['a'] as const);
      const twin = (same.get(labelText(x)) ?? 0) > 1;
      keys[i] = JSON.stringify(twin ? ['d', id, parts, rows[i]?.key ?? ''] : ['d', id, parts]);
    }
  }
  return rows.map((row, i) => ({
    row,
    categoryKey: base[i]?.categoryKey ?? '',
    groupKey: keys[i] ?? '',
  }));
}

/** A group key's display name (§4.1 step 6): the base value, then ` · ` and its parts. */
function groupName(key: string, by: string): string {
  const k = JSON.parse(key) as
    | ['g', ValueId]
    | ['d', ValueId, (readonly [string, ValueId])[]]
    | ['d', ValueId, (readonly [string, ValueId])[], string];
  const name = idName(by, k[1]);
  if (k[0] === 'g' || k[2].length === 0) return name;
  return [name, ...k[2].map(([p, id]) => partName(p, id))].join(' · ');
}

/**
 * The groups of `marks` in group order (T22-035): Σ|v| over the finite marks (descending,
 * `compareScaled`), then the name, then the key; names by §4.1 step 6, made unique.
 */
export function groupOrder(marks: readonly GroupedMark[], by: string): Group[] {
  const values = new Map<string, number[]>();
  for (const m of marks) {
    const list = values.get(m.groupKey);
    const v = Math.abs(m.row.value);
    if (list === undefined) values.set(m.groupKey, [v]);
    else list.push(v);
  }
  const items = [...values.keys()].map((key) => ({ key, name: groupName(key, by) }));
  const names = uniqueNames(items);
  const groups = items.map((x, i) => ({
    key: x.key,
    name: names[i] ?? x.name,
    magnitude: scaledSum(values.get(x.key) ?? []),
  }));
  groups.sort(
    (a, b) =>
      compareScaled(b.magnitude, a.magnitude) ||
      codeUnitOrder(a.name, b.name) ||
      codeUnitOrder(a.key, b.key),
  );
  return groups.map((g, index) => ({ ...g, index }));
}

function isNonOk(s: State | null): s is ThresholdState {
  return s === 'watch' || s === 'degraded' || s === 'failing';
}

/** watch 1, degraded 2, failing 3; ok 0; unknown or none −1. */
function rank(s: State | null): number {
  if (s === 'ok') return 0;
  return isNonOk(s) ? SEVERITY[s] : -1;
}

/** The worst non-OK state of `marks`; null when none is non-OK. */
function worstOf(marks: readonly GroupedMark[]): ThresholdState | null {
  let worst: ThresholdState | null = null;
  for (const m of marks) {
    const s = m.row.state;
    if (isNonOk(s) && (worst === null || SEVERITY[s] > SEVERITY[worst])) worst = s;
  }
  return worst;
}

/**
 * The drawn groups (T22-036). Grouped mode with more than 7 groups adds, while slots remain: the
 * group of the maximum finite value, then the minimum's (the first mark in `marks` on ties); the
 * groups holding a mark in the worst non-OK state, by their count of such marks (descending), then
 * group order; then the rest in group order. Drawn groups keep group order. Stacks draw all.
 */
export function capGroups(
  marks: readonly GroupedMark[],
  groups: readonly Group[],
  mode: GroupMode,
): GroupCap {
  if (mode !== 'grouped' || groups.length <= MAX_GROUPS) {
    return { drawn: [...groups], omitted: [], coverage: null };
  }
  let max: GroupedMark | null = null;
  let min: GroupedMark | null = null;
  for (const m of marks) {
    const v = m.row.value;
    if (!Number.isFinite(v)) continue;
    if (max === null || v > max.row.value) max = m;
    if (min === null || v < min.row.value) min = m;
  }
  const chosen = new Set<string>();
  const add = (key: string): void => {
    if (chosen.size < MAX_GROUPS) chosen.add(key);
  };
  if (max !== null) add(max.groupKey);
  if (min !== null) add(min.groupKey);
  const worst = worstOf(marks);
  const worstCount = new Map<string, number>();
  if (worst !== null) {
    for (const m of marks)
      if (m.row.state === worst) worstCount.set(m.groupKey, (worstCount.get(m.groupKey) ?? 0) + 1);
    const byCount = groups
      .filter((g) => worstCount.has(g.key))
      .sort(
        (a, b) => (worstCount.get(b.key) ?? 0) - (worstCount.get(a.key) ?? 0) || a.index - b.index,
      );
    for (const g of byCount) add(g.key);
  }
  for (const g of groups) add(g.key);
  const drawn = groups.filter((g) => chosen.has(g.key));
  const omitted = groups.filter((g) => !chosen.has(g.key));
  const nameOf = (m: GroupedMark | null): string | null =>
    m === null ? null : (groups.find((g) => g.key === m.groupKey)?.name ?? null);
  return {
    drawn,
    omitted,
    coverage: {
      total: groups.length,
      drawn: drawn.length,
      keptMax: nameOf(max),
      keptMin: nameOf(min),
      worstState: worst,
      worstGroups: worstCount.size,
      keptWorstGroups: drawn.filter((g) => worstCount.has(g.key)).length,
    },
  };
}

/** A category key's display name (§4.1 step 6): its value's, or its label pairs as a series name. */
function categoryName(key: string, label: string | null): string {
  const k = JSON.parse(key) as ['c', ValueId] | ['s', [string, string][]];
  if (k[0] === 's') return shownSeriesName(Object.fromEntries(k[1]));
  return label === null ? key : idName(label, k[1]);
}

/** By value (`dir` 1 ascending, −1 descending; `compareScaled` on totals), NaN last; then name, key. */
function byTotal(dir: 1 | -1): (a: CategoryPlan, b: CategoryPlan) => number {
  return (a, b) => {
    const an = Number.isNaN(a.value);
    const bn = Number.isNaN(b.value);
    if (an !== bn) return an ? 1 : -1;
    const d = an ? 0 : compareScaled(a.total, b.total) * dir;
    return d || codeUnitOrder(a.name, b.name) || codeUnitOrder(a.key, b.key);
  };
}

/**
 * The categories of the drawn groups' marks (§4.1 step 8), sorted by `sort`: `valueDesc` and
 * `valueAsc` on the totals (NaN last), `label` by name, `none` in first-seen order. A category
 * whose marks are all in omitted groups is dropped. `label` is the effective label (null: the
 * category is its label pairs without the group label, named as a series).
 */
export function categoryPlans(
  marks: readonly GroupedMark[],
  cap: GroupCap,
  mode: GroupMode,
  sort: Sort,
  label: string | null = null,
): CategoryPlan[] {
  const index = new Map(cap.drawn.map((g) => [g.key, g.index]));
  const by = new Map<string, GroupedMark[]>();
  for (const m of marks) {
    if (!index.has(m.groupKey)) continue;
    const list = by.get(m.categoryKey);
    if (list === undefined) by.set(m.categoryKey, [m]);
    else list.push(m);
  }
  const items = [...by.entries()].map(([key, list]) => ({
    key,
    name: categoryName(key, label),
    list,
  }));
  const names = uniqueNames(items);
  const plans = items.map((x, i): CategoryPlan => {
    const list = [...x.list].sort(
      (a, b) => (index.get(a.groupKey) ?? 0) - (index.get(b.groupKey) ?? 0),
    );
    let state: State | null = list[0]?.row.state ?? null;
    for (const m of list) if (rank(m.row.state) > rank(state)) state = m.row.state;
    const name = names[i] ?? x.name;
    if (mode === 'grouped') {
      let value = NaN;
      for (const m of list) {
        const v = m.row.value;
        if (Number.isFinite(v) && (Number.isNaN(value) || Math.abs(v) > Math.abs(value))) value = v;
      }
      return {
        key: x.key,
        name,
        value,
        total: scaledSum([value]),
        atLeast: false,
        state,
        marks: list,
      };
    }
    const total = scaledSum(list.map((m) => m.row.value));
    const finite = list.some((m) => Number.isFinite(m.row.value));
    const sv = scaledValue(total);
    return {
      key: x.key,
      name,
      value: finite ? sv.value : NaN,
      total,
      atLeast: sv.atLeast,
      state,
      marks: list,
    };
  });
  if (sort === 'valueDesc') plans.sort(byTotal(-1));
  else if (sort === 'valueAsc') plans.sort(byTotal(1));
  else if (sort === 'label') {
    plans.sort((a, b) => codeUnitOrder(a.name, b.name) || codeUnitOrder(a.key, b.key));
  }
  return plans;
}

/** Whether a Scaled `x` lies outside `b`. */
function outsideOf(x: Scaled, b: { readonly min: Scaled; readonly max: Scaled }): boolean {
  return compareScaled(x, b.min) < 0 || compareScaled(x, b.max) > 0;
}

/** The position along the value axis of `u` (units), clamped to [0, along]; 0 with no span. */
function pilePos(u: number, o: PileOptions): number {
  if (!(o.spanUnits > 0) || !(o.along > 0)) return 0;
  const p = ((u - o.domain.min) / o.spanUnits) * o.along;
  if (Number.isNaN(p)) return 0;
  return Math.min(Math.max(p, 0), o.along);
}

interface Part {
  readonly mark: CategoryRow;
  readonly slot: number;
  /** Percent: the share; else 0 (the extent comes from the cumulative ends). */
  readonly ext: number;
  readonly merge: boolean;
}

const member = (m: CategoryRow): CategoryMember => ({
  key: m.key,
  labels: m.labels,
  name: m.name,
  value: m.value,
});

/**
 * The pile of category `c` (T22-037) in group order: non-finite parts go to `noData`; positive
 * values pile up from 0 and negative values down from 0; an OK part of group index ≥ 7, or one
 * thinner than 6 px unless clipped by the fixed bounds (no span: the index rule only), merges into
 * `other +` at the top or `other −` at the bottom (key `other±:<category key>`, state null, its
 * members). A non-OK part is never merged and keeps its true extent. Percent extents are shares
 * of the finite parts' whole (overflow-safe; 0 when the whole is 0).
 */
export function stackPile(c: CategoryPlan, groups: readonly Group[], o: PileOptions): Pile {
  const slotOf = new Map(groups.map((g) => [g.key, g.index]));
  const parts = c.marks
    .map((m) => ({ mark: m.row, slot: slotOf.get(m.groupKey) ?? -1 }))
    .filter((p) => p.slot >= 0)
    .sort((a, b) => a.slot - b.slot);
  const noData = parts.filter((p) => !Number.isFinite(p.mark.value)).map((p) => p.mark);
  const finite = parts.filter((p) => Number.isFinite(p.mark.value));
  const whole = scaledSum(finite.map((p) => p.mark.value));
  const share = (v: number): number => (whole.sum === 0 ? 0 : v / whole.scale / whole.sum);
  const bounds = o.bounds ?? null;
  // A cumulative end in units: clamped to the fixed bounds first (unclamped Scaled compares), so
  // a part far past a tiny fixed range lies at the axis edge, never at ∞ or 0 × ∞.
  const units = (x: Scaled): number => {
    let y = x;
    if (bounds !== null) {
      if (compareScaled(y, bounds.min) < 0) y = bounds.min;
      else if (compareScaled(y, bounds.max) > 0) y = bounds.max;
    }
    return inUnits(y, o.valueScale);
  };
  const pile = (sign: 1 | -1): Segment[] => {
    const own = finite.filter((p) => (sign > 0 ? p.mark.value >= 0 : p.mark.value < 0));
    // Pass 1: each part where it lies before any merge, for its size and its clipping.
    let end: Scaled = ZERO;
    let at1 = 0;
    const cut: Part[] = own.map((p) => {
      const start = end;
      end = scaledAdd(end, p.mark.value);
      const ext = o.percent ? share(p.mark.value) : 0;
      const from = o.percent ? at1 : units(start);
      const to = o.percent ? at1 + ext : units(end);
      at1 += ext;
      const clipped = bounds !== null && (outsideOf(start, bounds) || outsideOf(end, bounds));
      const px = Math.abs(pilePos(to, o) - pilePos(from, o));
      const small = o.spanUnits > 0 && !clipped && px < MIN_SEGMENT_PX;
      return { ...p, ext, merge: !isNonOk(p.mark.state) && (p.slot >= MAX_GROUPS || small) };
    });
    // Pass 2: the kept parts in group order, then `other ±`, piled again from 0.
    const out: Segment[] = [];
    let cum: Scaled = ZERO;
    let at = 0;
    const place = (
      mark: CategoryRow,
      slot: number,
      values: readonly number[],
      ext: number,
    ): void => {
      let from: number;
      let to: number;
      if (o.percent) {
        from = at;
        to = at + ext;
        at = to;
      } else {
        from = units(cum);
        for (const v of values) cum = scaledAdd(cum, v);
        to = units(cum);
      }
      const px = Math.abs(pilePos(to, o) - pilePos(from, o));
      out.push({ mark, slot, from, to, leader: px < MIN_SEGMENT_PX });
    };
    for (const p of cut) if (!p.merge) place(p.mark, p.slot, [p.mark.value], p.ext);
    const merged = cut.filter((p) => p.merge);
    if (merged.length > 0) {
      const values = merged.map((p) => p.mark.value);
      const other: CategoryRow = {
        key: `${sign > 0 ? 'other+' : 'other-'}:${c.key}`,
        labels: {},
        name: t(sign > 0 ? 'bar.otherPlus' : 'bar.otherMinus', { n: merged.length }),
        value: scaledValue(scaledSum(values)).value,
        state: null,
        baseline: null,
        anomaly: null,
        members: merged.map((p) => member(p.mark)),
      };
      place(
        other,
        -1,
        values,
        merged.reduce((a, p) => a + p.ext, 0),
      );
    }
    return out;
  };
  return { up: pile(1), down: pile(-1), noData, total: c.total, atLeast: c.atLeast };
}

/**
 * The group-cap meter part (T22-036): `showing X of N groups`, then `; kept ` and what was kept
 * (`max (A)`, `min (B)` or `max and min (A)`; `k of m group(s) with <state>` when k > 0) joined by
 * `, `, then `; m − k group(s) with <state> not shown` when some are not drawn.
 */
export function groupCoverageText(g: GroupCoverage): string {
  const counts = new Intl.NumberFormat('en-GB');
  const n = (x: number): string => counts.format(x);
  let text = t('coverage.groups', { x: n(g.drawn), n: n(g.total) });
  const kept: string[] = [];
  if (g.keptMax !== null && g.keptMax === g.keptMin) {
    kept.push(t('coverage.groupMaxMin', { name: g.keptMax }));
  } else {
    if (g.keptMax !== null) kept.push(t('coverage.groupMax', { name: g.keptMax }));
    if (g.keptMin !== null) kept.push(t('coverage.groupMin', { name: g.keptMin }));
  }
  const state = g.worstState;
  if (state !== null && g.keptWorstGroups > 0) {
    kept.push(
      t(g.worstGroups === 1 ? 'coverage.groupsWorstOne' : 'coverage.groupsWorst', {
        k: n(g.keptWorstGroups),
        m: n(g.worstGroups),
        state,
      }),
    );
  }
  if (kept.length > 0) text += t('coverage.kept', { list: kept.join(', ') });
  const missing = g.worstGroups - g.keptWorstGroups;
  if (state !== null && missing > 0) {
    text += t(missing === 1 ? 'coverage.groupsNotShownOne' : 'coverage.groupsNotShown', {
      n: n(missing),
      state,
    });
  }
  return text;
}
