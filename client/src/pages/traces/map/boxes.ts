/** Stub: the boxes and lines of the map. */
import type { Calls } from '../../../api/traces';
export interface MapBox {
  readonly key: string;
  readonly value: { readonly value: string } | null;
  readonly of: readonly MapBox[];
  readonly count: number;
  readonly look: string | null;
  readonly few: boolean;
}
export interface MapData {
  readonly boxes: readonly MapBox[];
  readonly lines: readonly object[];
}
export const mapOf = (_: Calls): MapData => ({ boxes: [], lines: [] });
export const around = (_: unknown, __: string): ReadonlySet<string> => new Set();
export const beside = around;
