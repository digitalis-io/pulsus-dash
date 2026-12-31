import type { Api } from '../api/Api';
import type { Board, BoardSpec, DataPanelSpec, FieldError } from '../api/types';

export type NewPanel = Pick<DataPanelSpec, 'title' | 'query' | 'vis'>;

export type AddRefusal =
  'full' | 'newer' | 'gone' | 'denied' | 'changing' | 'invalid' | 'broken' | 'failed';

export type Added =
  | { readonly ok: true; readonly board: Board; readonly panel: string }
  | {
      readonly ok: false;
      readonly reason: AddRefusal;
      /** What is wrong with the panel, by its place in it. */
      readonly fields: readonly FieldError[];
      /** What is wrong with the rest of the board. */
      readonly own: readonly FieldError[];
    };

export type WithPanel =
  { readonly ok: true; readonly spec: BoardSpec; readonly panel: string } | (Added & { ok: false });

const NOT_YET = { ok: false, reason: 'failed', fields: [], own: [] } as const;

export function withPanel(_board: BoardSpec, _p: NewPanel): WithPanel {
  return NOT_YET;
}

export class BoardAdder {
  constructor(
    readonly api: Pick<Api, 'getBoard' | 'saveBoard' | 'createBoard'>,
    readonly tenant: string,
  ) {}
  add(_uid: string, _p: NewPanel): Promise<Added> {
    return Promise.resolve(NOT_YET);
  }
  create(_title: string, _folder: string, _p: NewPanel): Promise<Added> {
    return Promise.resolve(NOT_YET);
  }
}
