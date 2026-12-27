/**
 * The state timeline's keyboard (T21 §4.2, T21-005, T21-009): ←/→ move mark by mark over what is
 * drawn (wide runs and reduction marks alike), ↑/↓ move to the mark at the same instant in the row
 * above or below, Home and End go to a row's first and last mark, Enter or Space selects the
 * focused mark, and Escape clears the focus. The focused mark's instant is its start (clipped to the
 * window), and every result goes through the same `hitTest` as a click.
 *
 * While a mark is focused a refresh waits, as under the pointer (`Stage.focused`). The focus is kept by its row's key and its
 * span of time, not by number, so new data or another window leaves it on the same state (#869). It ends once its row is gone or its time is out of view, or out of
 * the window the view is on its way to (`ahead`: a refresh waits, or the view glides, #873): the view has a gap there that the data doesn't.
 */
import type { SelectEvent, StateHoverEvent, TimeWindow } from '../api';
import { markAt, markFrom, markTo, type Mark } from '../../vis/transforms/stateRuns';
import { atMsOf, markBox, segmentAt, segmentIn, type StatePick } from './stateTimeline';

interface Focus {
  readonly row: number;
  readonly mark: number;
}

/** The focus with what finds it again in another draw: its draw, its row's key and its span. */
interface Kept extends Focus {
  readonly pick: StatePick;
  readonly key: string;
  readonly fromMs: number;
  readonly toMs: number;
}

/** Whether every value of `m` is missing. */
const isGap = (m: Mark | undefined): boolean =>
  m !== undefined && (m.kind === 'run' ? m.run.noData : m.runs.every((r) => r.noData));

/**
 * Whether the row's first mark is only the gap a held view has before its data: that is of the window `ahead` already.
 */
const isLeft = (marks: readonly Mark[], ahead: TimeWindow | null): boolean => {
  const m = marks[0];
  return ahead !== null && m !== undefined && isGap(m) && markFrom(m) < ahead.fromMs;
};

/** The first and the last mark that the window `ahead` shows, but not its gap on the left; first > last: none. */
const staying = (marks: readonly Mark[], ahead: TimeWindow | null): readonly [number, number] => {
  if (ahead === null) return [0, marks.length - 1];
  const { fromMs, toMs } = ahead;
  let first = isLeft(marks, ahead) ? 1 : 0;
  let last = marks.length - 1;
  // A mark can have no length (#857): it is there on the window's edges too.
  const before = (m: Mark | undefined): boolean =>
    m !== undefined && markTo(m) <= fromMs && markFrom(m) < fromMs;
  const after = (m: Mark | undefined): boolean =>
    m !== undefined && markFrom(m) >= toMs && markTo(m) > toMs;
  while (first <= last && before(marks[first])) first += 1;
  while (last >= first && after(marks[last])) last -= 1;
  return [first, last];
};

const kept = (pick: StatePick, { row, mark }: Focus): Kept | null => {
  const r = pick.rows[row];
  const m = r?.marks[mark];
  if (r === undefined || m === undefined) return null;
  return { row, mark, pick, key: r.key, fromMs: markFrom(m), toMs: markTo(m) };
};

export class StateKeys {
  private focus: Kept | null = null;

  /** Whether the keyboard has a mark focused. */
  get active(): boolean {
    return this.focus !== null;
  }

  /** Drops the focus (blur). */
  clear(): boolean {
    const had = this.focus !== null;
    this.focus = null;
    return had;
  }

  /**
   * Handles `e` on `pick`: true when it was a state timeline key (`hover` then follows), with the
   * `select` to emit, if any. `ahead`: the window a refresh waits to go to or the view glides to.
   */
  key(
    e: KeyboardEvent,
    pick: StatePick,
    ahead: TimeWindow | null,
  ): { readonly taken: boolean; readonly select: SelectEvent | null } {
    const rows = pick.rows;
    const no = { taken: false, select: null };
    if (rows.length === 0) return no;
    const f = this.found(pick, ahead);
    const marksOf = (r: number): number => rows[r]?.marks.length ?? 0;
    let next: Focus;
    switch (e.key) {
      case 'ArrowRight':
        next =
          f === null
            ? { row: 0, mark: 0 }
            : { row: f.row, mark: Math.min(marksOf(f.row) - 1, f.mark + 1) };
        break;
      case 'ArrowLeft':
        next =
          f === null
            ? { row: 0, mark: Math.max(0, marksOf(0) - 1) }
            : { row: f.row, mark: Math.max(0, f.mark - 1) };
        break;
      case 'Home':
        next = { row: f?.row ?? 0, mark: 0 };
        break;
      case 'End': {
        const r = f?.row ?? 0;
        next = { row: r, mark: Math.max(0, marksOf(r) - 1) };
        break;
      }
      case 'ArrowUp':
      case 'ArrowDown': {
        if (f === null) {
          next = { row: 0, mark: 0 };
          break;
        }
        const r = Math.min(rows.length - 1, Math.max(0, f.row + (e.key === 'ArrowUp' ? -1 : 1)));
        next = { row: r, mark: this.sameInstant(pick, f, r) };
        break;
      }
      case 'Enter':
      case ' ': {
        if (f === null) return no;
        e.preventDefault();
        const item = this.item(pick, f);
        return { taken: true, select: item === null ? null : { source: 'keyboard', item } };
      }
      case 'Escape':
        if (f === null) return no;
        e.preventDefault();
        this.focus = null;
        return { taken: true, select: null };
      default:
        return no;
    }
    if (marksOf(next.row) === 0) return no;
    e.preventDefault();
    // Only onto what is still there where the view goes: the nearest such mark, else where it is.
    const [first, last] = staying(rows[next.row]?.marks ?? [], ahead);
    if (first > last) return { taken: true, select: null };
    next = { row: next.row, mark: Math.min(last, Math.max(first, next.mark)) };
    this.focus = kept(pick, next);
    return { taken: true, select: null };
  }

  /** The keyboard hover of the focused mark, or null; `ahead` as for `key`. */
  hover(pick: StatePick, ahead: TimeWindow | null): StateHoverEvent | null {
    const f = this.found(pick, ahead);
    if (f === null) return null;
    const item = this.item(pick, f);
    const row = pick.rows[f.row];
    const mark = row?.marks[f.mark];
    if (item === null || row === undefined || mark === undefined) return null;
    const b = markBox(pick, row, mark);
    return {
      source: 'keyboard',
      tMs: Math.min(item.atMs, pick.window.toMs),
      xCss: (b.x0 + b.x1) / 2,
      yCss: row.y + row.pitch / 2,
      rows: [],
      item,
    };
  }

  /**
   * The focused mark in `pick`: of its row, the one that has the most of its time in both windows, but not a held view's
   * gap for a value; null ends the focus.
   */
  private found(pick: StatePick, ahead: TimeWindow | null): Focus | null {
    const f = this.focus;
    if (f === null || f.pick === pick) return f;
    const { toMs } = pick.window;
    const fromMs = Math.max(pick.window.fromMs, ahead?.fromMs ?? -Infinity);
    const row = pick.rows.findIndex((r) => r.key === f.key);
    const marks = pick.rows[row]?.marks ?? [];
    const seen = (f.toMs > fromMs || f.fromMs >= fromMs) && f.fromMs <= toMs;
    const gap = isGap(f.pick.rows[f.row]?.marks[f.mark]);
    const skipped = !gap && isLeft(marks, ahead) ? 0 : -1;
    let mark = seen ? markAt(marks, Math.max(f.fromMs, fromMs)) : -1;
    if (mark === skipped) mark = -1;
    let best = 0;
    if (seen) {
      marks.forEach((m, i) => {
        const shared = Math.min(markTo(m), f.toMs) - Math.max(markFrom(m), f.fromMs, fromMs);
        if (i !== skipped && shared > best) [best, mark] = [shared, i];
      });
    }
    this.focus = kept(pick, { row, mark });
    return this.focus;
  }

  /** The focused mark's start, clipped to the window. */
  private startOf(pick: StatePick, f: Focus): number | null {
    const m = pick.rows[f.row]?.marks[f.mark];
    if (m === undefined) return null;
    const from = m.kind === 'run' ? m.run.fromMs : m.facts.fromMs;
    return Math.max(from, pick.window.fromMs);
  }

  private item(pick: StatePick, f: Focus) {
    const at = this.startOf(pick, f);
    const m = pick.rows[f.row]?.marks[f.mark];
    if (at === null || m === undefined) return null;
    // The newest run can have no length (#857).
    return m.kind === 'run' ? segmentIn(pick, f.row, m, at) : segmentAt(pick, f.row, at);
  }

  /** The mark of row `r` at the focused mark's start, else the nearest one. */
  private sameInstant(pick: StatePick, f: Focus, r: number): number {
    const marks = pick.rows[r]?.marks ?? [];
    const at = this.startOf(pick, f) ?? atMsOf(pick, pick.plot.x);
    if (at >= pick.window.toMs) return Math.max(0, marks.length - 1);
    const i = markAt(marks, at);
    return i >= 0 ? i : Math.max(0, Math.min(marks.length - 1, f.mark));
  }
}
