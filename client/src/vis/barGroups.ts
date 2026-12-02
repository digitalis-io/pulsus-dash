/**
 * Grouped and stacked bar charts (T22 §4.9, #434): stub.
 */
import type { Sort } from '../boards/options';
import type { CategoryRow, GroupCoverage, State } from '../data/frames';
import type { ValueRange } from '../engine/api';

export const MAX_GROUPS = 7;
export const MIN_SEGMENT_PX = 6;
export const GROUP_BAND_PX = 6;

export type GroupMode = 'grouped' | 'stacked' | 'percent';
export type ValueId = readonly ['a'] | readonly ['e'] | readonly ['v', string];

export interface GroupedMark {
  readonly row: CategoryRow;
  readonly categoryKey: string;
  readonly groupKey: string;
}

export interface Scaled {
  readonly scale: number;
  readonly sum: number;
}

export interface Group {
  readonly key: string;
  readonly name: string;
  readonly index: number;
  readonly magnitude: Scaled;
}

export interface GroupCap {
  readonly drawn: readonly Group[];
  readonly omitted: readonly Group[];
  readonly coverage: GroupCoverage | null;
}

export interface CategoryPlan {
  readonly key: string;
  readonly name: string;
  readonly value: number;
  readonly total: Scaled;
  readonly atLeast: boolean;
  readonly state: State | null;
  readonly marks: readonly GroupedMark[];
}

export interface Segment {
  readonly mark: CategoryRow;
  readonly slot: number;
  readonly from: number;
  readonly to: number;
  readonly leader: boolean;
}

export interface Pile {
  readonly up: readonly Segment[];
  readonly down: readonly Segment[];
  readonly noData: readonly CategoryRow[];
  readonly total: Scaled;
  readonly atLeast: boolean;
}

export interface PileOptions {
  readonly along: number;
  readonly domain: ValueRange;
  readonly spanUnits: number;
  readonly percent: boolean;
  readonly valueScale: Scaled;
  readonly bounds?: { readonly min: Scaled; readonly max: Scaled } | null;
}

const ZERO: Scaled = Object.freeze({ scale: 0, sum: 0 });

export function scaledSum(values: Iterable<number>): Scaled {
  void values;
  return ZERO;
}

export function compareScaled(a: Scaled, b: Scaled): number {
  void a;
  void b;
  return 0;
}

export function scaledValue(x: Scaled): { value: number; atLeast: boolean } {
  void x;
  return { value: 0, atLeast: false };
}

export function inUnits(x: Scaled, u: Scaled): number {
  void x;
  void u;
  return 0;
}

export function groupMarks(
  rows: readonly CategoryRow[],
  by: string,
  label: string | null,
): GroupedMark[] {
  void by;
  void label;
  return rows.map((row) => ({ row, categoryKey: '', groupKey: '' }));
}

export function groupOrder(marks: readonly GroupedMark[], by: string): Group[] {
  void marks;
  void by;
  return [];
}

export function capGroups(
  marks: readonly GroupedMark[],
  groups: readonly Group[],
  mode: GroupMode,
): GroupCap {
  void marks;
  void mode;
  return { drawn: [...groups], omitted: [], coverage: null };
}

export function categoryPlans(
  marks: readonly GroupedMark[],
  cap: GroupCap,
  mode: GroupMode,
  sort: Sort,
  label: string | null = null,
): CategoryPlan[] {
  void marks;
  void cap;
  void mode;
  void sort;
  void label;
  return [];
}

export function stackPile(c: CategoryPlan, groups: readonly Group[], o: PileOptions): Pile {
  void groups;
  void o;
  return { up: [], down: [], noData: [], total: c.total, atLeast: c.atLeast };
}

export function groupCoverageText(g: GroupCoverage): string {
  void g;
  return '';
}
