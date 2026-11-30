/**
 * The table grid's keys (T22-026, T08; #414), pure so the DOM grid and the GPU grid's mirror
 * (#419) share them. The focus is one cell: row −1 is the header, 0… the shown rows; arrows move
 * it, Home/End go to the row's ends and Ctrl (or Cmd)+Home/End to the grid's, PageUp/PageDown move
 * a page; Shift+↑/↓ extends the row range; Enter or Space on a row picks it and on a header opens
 * its menu; Alt+Shift+←/→ on a header moves its column. The resize separator takes ±8 px by arrow
 * and ±32 px with Shift, Home and End its bounds.
 */
import { TABLE_LIMITS } from '../../boards/options';

export interface GridPos {
  readonly row: number;
  readonly col: number;
}

export interface GridDims {
  readonly rows: number;
  readonly cols: number;
  /** Rows per page. */
  readonly page: number;
}

export type GridAction =
  | { readonly kind: 'move'; readonly to: GridPos; readonly extend: boolean }
  | { readonly kind: 'pick'; readonly row: number }
  | { readonly kind: 'menu'; readonly col: number }
  | { readonly kind: 'moveColumn'; readonly col: number; readonly by: -1 | 1 };

export interface KeyLike {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** The action of key `e` at `at`; null when the key is not the grid's. */
export function gridKey(e: KeyLike, at: GridPos, d: GridDims): GridAction | null {
  const mod = e.ctrlKey || e.metaKey;
  const lastRow = d.rows - 1;
  const lastCol = Math.max(0, d.cols - 1);
  const move = (row: number, col: number, extend = false): GridAction => ({
    kind: 'move',
    to: { row: clamp(row, -1, Math.max(-1, lastRow)), col: clamp(col, 0, lastCol) },
    extend,
  });
  if (e.altKey) {
    if (!e.shiftKey || at.row !== -1) return null;
    if (e.key === 'ArrowRight' && at.col < lastCol)
      return { kind: 'moveColumn', col: at.col, by: 1 };
    if (e.key === 'ArrowLeft' && at.col > 0) return { kind: 'moveColumn', col: at.col, by: -1 };
    return null;
  }
  switch (e.key) {
    case 'ArrowDown':
      return move(at.row + 1, at.col, e.shiftKey && at.row >= 0);
    case 'ArrowUp':
      return move(
        e.shiftKey ? Math.max(0, at.row - 1) : at.row - 1,
        at.col,
        e.shiftKey && at.row >= 0,
      );
    case 'ArrowRight':
      return move(at.row, at.col + 1);
    case 'ArrowLeft':
      return move(at.row, at.col - 1);
    case 'Home':
      return mod ? move(d.rows > 0 ? 0 : -1, 0) : move(at.row, 0);
    case 'End':
      return mod ? move(lastRow, lastCol) : move(at.row, lastCol);
    case 'PageDown':
      return move(Math.max(0, at.row) + d.page, at.col);
    case 'PageUp':
      return move(Math.max(0, at.row - d.page), at.col);
    case 'Enter':
    case ' ':
      return at.row === -1 ? { kind: 'menu', col: at.col } : { kind: 'pick', row: at.row };
    default:
      return null;
  }
}

/** The new width of a separator key, clamped to 48–800 px; null when the key is not its. */
export function separatorKey(e: KeyLike, width: number): number | null {
  const step = e.shiftKey ? 32 : 8;
  const w = (v: number): number => clamp(v, TABLE_LIMITS.minWidth, TABLE_LIMITS.maxWidth);
  switch (e.key) {
    case 'ArrowRight':
      return w(width + step);
    case 'ArrowLeft':
      return w(width - step);
    case 'Home':
      return TABLE_LIMITS.minWidth;
    case 'End':
      return TABLE_LIMITS.maxWidth;
    default:
      return null;
  }
}
