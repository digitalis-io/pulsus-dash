/**
 * The table view (T22 §4.7.2, T22-024, T22-026): `viewCore.ts`'s filter → sort → group with each
 * invalid filter's inline message resolved from the catalogue. The main thread runs it up to
 * 2 000 rows; above, the table worker runs the core and `viewClient.ts` resolves its issues here,
 * so the worker bundle holds no message catalogue (ADR-0042).
 */
import { t } from '../../i18n/t';
import { tableViewCore, type TableQuery, type ViewCore, type ViewModel } from './viewCore';

export * from './viewCore';

/** An invalid filter: its index in `filters` and the inline message. */
export interface FilterError {
  readonly index: number;
  readonly message: string;
}

export interface View {
  readonly order: Uint32Array;
  readonly total: number;
  readonly shown: number;
  readonly groups: ViewCore['groups'];
  readonly errors: readonly FilterError[];
}

/** `core` with each filter issue as its message (main thread only). */
export function resolveView(core: ViewCore): View {
  const { issues, ...rest } = core;
  return { ...rest, errors: issues.map((i) => ({ index: i.index, message: t(i.id, i.values) })) };
}

/** The view of `m` under `q`: filter → sort → group. */
export function tableView(m: ViewModel, q: TableQuery): View {
  return resolveView(tableViewCore(m, q));
}
export const tableViewHere = tableView;
