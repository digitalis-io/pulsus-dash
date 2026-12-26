/**
 * The state timeline's keyboard (T21 §4.2, T21-005, T21-009): ←/→ move mark by mark over what is
 * drawn (wide runs and reduction marks alike), ↑/↓ move to the mark at the same instant in the row
 * above or below, Home and End go to a row's first and last mark, Enter or Space selects the
 * focused mark, and Escape clears the focus. The focused mark's instant is its start (clipped to the
 * window), and every result goes through the same `hitTest` as a click.
 *
 * While a mark is focused a refresh waits, as under the pointer (`Stage.focused`). The focus is kept by its row's key and its
 * span of time, not by number, so new data or another window leaves it on the same state (#869); once its row or its time is out of view it ends.
 */
import type { SelectEvent, StateHoverEvent } from '../api';
import { markAt, markFrom, markTo } from '../../vis/transforms/stateRuns';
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
   * `select` to emit, if any.
   */
  key(
    e: KeyboardEvent,
    pick: StatePick,
  ): { readonly taken: boolean; readonly select: SelectEvent | null } {
    const rows = pick.rows;
    const no = { taken: false, select: null };
    if (rows.length === 0) return no;
    const f = this.found(pick);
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
    this.focus = kept(pick, next);
    return { taken: true, select: null };
  }

  /** The keyboard hover of the focused mark, or null. */
  hover(pick: StatePick): StateHoverEvent | null {
    const f = this.found(pick);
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

  /** The focused mark in `pick`: of its row, the one that has the most of its time; null ends the focus. */
  private found(pick: StatePick): Focus | null {
    const f = this.focus;
    if (f === null || f.pick === pick) return f;
    const { fromMs, toMs } = pick.window;
    const row = pick.rows.findIndex((r) => r.key === f.key);
    const marks = pick.rows[row]?.marks ?? [];
    const seen = f.toMs >= fromMs && f.fromMs <= toMs;
    let mark = seen ? markAt(marks, Math.max(f.fromMs, fromMs)) : -1;
    let best = 0;
    if (seen) {
      marks.forEach((m, i) => {
        const shared = Math.min(markTo(m), f.toMs) - Math.max(markFrom(m), f.fromMs);
        if (shared > best) [best, mark] = [shared, i];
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
