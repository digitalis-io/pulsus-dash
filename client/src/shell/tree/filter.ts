/** The filter of the board tree (#877 part 2). */
import type { BoardNode, TreeModel } from './model';

export const FOUND_MAX = 100;
export const fold = (s: string): string => s;
export const matchIn = (_title: string, _query: string): readonly [number, number] | null => null;
export interface Found {
  readonly model: TreeModel;
  readonly open: readonly string[];
  readonly count: number;
  readonly more: boolean;
  readonly first: string | null;
  readonly holds: (board: BoardNode) => boolean;
}
export const findIn = (model: TreeModel, _query: string): Found => ({
  model,
  open: [],
  count: 0,
  more: false,
  first: null,
  holds: () => false,
});
