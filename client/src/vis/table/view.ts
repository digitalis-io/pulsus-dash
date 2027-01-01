/**
 * The table view (T22 §4.7.2, T22-024, T22-026): `viewCore.ts`'s filter → sort → group with each
 * invalid filter's inline message resolved from the catalogue. The main thread runs it up to
 * 2 000 rows; above, the table worker runs the core and `viewClient.ts` resolves its issues here,
 * so the worker bundle holds no message catalogue (ADR-0042).
 */
import { t } from '../../i18n/t';
import { tableViewCore, type TableQuery, type ViewCore, type ViewModel } from './viewCore';

export * from './viewCore';

/** The most rows a view sorts and filters on the main thread (T22 §4.7.10: ≤ 16 ms). */
export const MAIN_THREAD_ROWS = 2000;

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

/** What was too much for this thread: it isn't tried again with each refresh. */
const large = new WeakSet<TableQuery>();

/** The view of `m` under `q` if this thread can have it soon; null: it is for the worker. */
export function tableViewHere(m: ViewModel, q: TableQuery): View | null {
  if (m.n > MAIN_THREAD_ROWS || large.has(q)) return null;
  const core = tableViewCore(m, q);
  if (!core.issues.some((i) => i.id === 'table.filter.regexWork')) return resolveView(core);
  large.add(q);
  return null;
}

/** A view of other data of the same table, for `m`: its rows by their keys, as far as they are there still; null: none is. */
export function viewFor(m: ViewModel, of: ViewModel, view: View): View | null {
  const at = new Map(m.keys.map((key, row) => [key, row]));
  const order = Array.from(view.order, (row) => at.get(of.keys[row] ?? '')).filter(
    (row) => row !== undefined,
  );
  if (order.length === 0 && view.shown > 0) return null;
  return { ...view, order: Uint32Array.from(order), total: m.n, shown: order.length, groups: null };
}
