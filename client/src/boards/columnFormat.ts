import type { DataPanelSpec, FieldConfig, FieldProps } from '../api/types';
import type { FieldInfo } from '../vis/fields';
import type { PanelUnit } from '../vis/units';
import type { HeldFields } from './heldFields';

export interface ColumnPatch {
  readonly displayName?: string | null;
  readonly unit?: PanelUnit | null;
  readonly decimals?: number | null;
  readonly noValue?: string | null;
}
export const ownFormat = (_f: FieldConfig | undefined, _c: FieldInfo): FieldProps => ({});
export function formatColumn(
  vis: DataPanelSpec['vis'],
  held: HeldFields | null,
  _c: FieldInfo,
  _patch: ColumnPatch,
): { readonly vis: DataPanelSpec['vis']; readonly held: HeldFields | null } | null {
  return { vis, held };
}
