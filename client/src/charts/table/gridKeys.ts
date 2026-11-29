/** The table grid's keys (#414): a stub until the implementation. */
export interface GridPos {
  readonly row: number;
  readonly col: number;
}
export interface GridDims {
  readonly rows: number;
  readonly cols: number;
  readonly page: number;
}
export type GridAction = { readonly kind: 'none' };
export interface KeyLike {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}
export function gridKey(e: KeyLike, at: GridPos, d: GridDims): GridAction | null {
  void e;
  void at;
  void d;
  return { kind: 'none' };
}
export function separatorKey(e: KeyLike, width: number): number | null {
  void e;
  return width;
}
