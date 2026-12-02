/** The field resolver (stub). */
import type { PanelVis } from '../api/types';
import type { Labels, StatTile } from '../data/frames';
import type { FieldFormat, FieldFormats } from '../engine/api';
import type { Unit } from '../i18n/format';
import type { ExploreResult } from './autovis';

export type { FieldFormat, FieldFormats } from '../engine/api';

export type FieldRef = 'A' | 'B' | 'C' | 'D';
export interface FieldSource {
  readonly ref: FieldRef;
  readonly rateApplied: boolean;
}
export interface FieldSources {
  readonly all: FieldSource;
  readonly byKey?: ReadonlyMap<string, FieldSource>;
}
export interface FieldInfo {
  readonly key: string;
  readonly shownName: string;
  readonly labelText: string;
  readonly labels: Labels;
  readonly type: 'number' | 'string' | 'time' | 'boolean';
  readonly source: FieldSource;
}
export interface ResolvedField {
  readonly key: string;
  readonly unit: Unit;
  readonly decimals: number | null;
  readonly min: number | null;
  readonly max: number | null;
  readonly noValue: string | null;
  readonly displayName: string;
  readonly axisPlacement: 'left' | 'right' | 'hidden';
  readonly placementSet: boolean;
  readonly matchedBy: readonly number[];
}

export function sourceOf(s: FieldSources, key: string): FieldSource {
  void key;
  return s.all;
}
export function lineFieldInfos(
  r: ExploreResult,
  legendFormat: string | null,
  s: FieldSources,
): readonly FieldInfo[] {
  void r;
  void legendFormat;
  void s;
  return [];
}
export function tileFieldInfos(tiles: readonly StatTile[], s: FieldSources): readonly FieldInfo[] {
  void tiles;
  void s;
  return [];
}
export function resolveFields(
  vis: PanelVis,
  kind: 'line' | 'stat',
  fields: readonly FieldInfo[],
): readonly ResolvedField[] {
  void vis;
  void kind;
  void fields;
  return [];
}
export function overrideMatchCounts(
  vis: PanelVis,
  fields: readonly FieldInfo[],
): readonly number[] {
  void vis;
  void fields;
  return [];
}
export function normaliseName(s: string): string {
  return s;
}
export function unitDimension(u: Unit): string {
  return u.kind;
}
export function formatField(v: number | null, f: FieldFormat, missing = '—'): string {
  void v;
  void f;
  return missing;
}
export function formatOf(
  formats: FieldFormats | null | undefined,
  key: string,
  unit: Unit,
): FieldFormat {
  void formats;
  void key;
  return { unit, decimals: 0, noValue: null };
}
export function portableRegexIssue(p: string): boolean {
  void p;
  return false;
}
