/** A panel's field configuration rules (stub). */
import type { FieldConfig, PanelVis, PanelVisKind } from '../api/types';

export type FieldCheck = (pointer: string, vis: PanelVis) => void;

export function checkFields(
  add: (pointer: string, key: string) => void,
  pointer: string,
  vis: PanelVis,
): void {
  void add;
  void pointer;
  void vis;
}

export function keepFields(
  kind: PanelVisKind,
  fields: FieldConfig | undefined,
): FieldConfig | undefined {
  void kind;
  return fields;
}
