import type {
  DataPanelSpec,
  FieldConfig,
  FieldMatcher,
  FieldOverride,
  FieldProps,
  PanelVisKind,
} from '../api/types';
import type { FieldInfo } from '../vis/fields';

type Vis = DataPanelSpec['vis'];
export type FieldPropId = keyof FieldProps;
export interface FieldCard {
  readonly id: number;
  readonly match: FieldMatcher;
  readonly valid: FieldMatcher | null;
  readonly set: FieldProps;
  readonly rows: readonly FieldPropId[];
}
export const propsOf = (
  _k: PanelVisKind,
  _at: 'defaults' | 'override',
): readonly FieldPropId[] => [];
export const isDraft = (_c: FieldCard): boolean => false;
export const newCard = (match: FieldMatcher): FieldCard => ({
  id: 0,
  match,
  valid: null,
  set: {},
  rows: [],
});
export const overridesOf = (_c: readonly FieldCard[]): readonly FieldOverride[] => [];
export const reconcile = (
  cards: readonly FieldCard[],
  _o: readonly FieldOverride[] | undefined,
): readonly FieldCard[] => cards;
export const moveCard = (
  cards: readonly FieldCard[],
  _i: number,
  _by: -1 | 1,
): readonly FieldCard[] => cards;
export const withFieldConfig = (vis: Vis, _p: Partial<FieldConfig>): Vis => vis;
export const matcherOf = (by: string, _prev: FieldMatcher): FieldMatcher =>
  ({ by }) as FieldMatcher;
export const matchError = (_v: Vis, _m: FieldMatcher): string | null => null;
export const propError = (_v: Vis, _at: 'defaults' | 'override', _s: FieldProps): string | null =>
  null;
export const matchedFields = (
  _v: Vis,
  _c: readonly FieldCard[],
  _i: readonly FieldInfo[],
): readonly (readonly FieldInfo[])[] => [];
