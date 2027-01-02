/**
 * Grid geometry and keyboard layout operations (plan #61 Part B §3.6). A board grid has 12 columns
 * of 40 px rows with 12 px gaps (`size.board-gap`, #282 Part 2a); View and Edit mode both place
 * panels with these numbers.
 */
import type { GridPos, PanelSpec } from '../api/types';
import { size } from '../styles/measures';
import { isWidgetKind } from '../widgets/kinds';

export const COLS = size['board-cols'];
export const ROW = size['board-row'];
export const GAP = size['board-gap'];

/**
 * The server's grid rules (`server/internal/spec/validate.go`: `gridColumns`, `maxGridRow`,
 * `maxGridRowSpan`; no bound on `y + h`). The one limit set used by `checkBoardSpec`, `applyOp`,
 * `firstFree` and both grids.
 */
export const GRID_LIMITS = { cols: 12, maxY: 9999, maxH: 100, maxBottom: 9999 + 100 } as const;

/** The px height of `n` rows: `n × ROW + (n − 1) × GAP`; 0 for none. */
export function rowsPx(n: number): number {
  return n <= 0 ? 0 : n * ROW + (n - 1) * GAP;
}

/** A grid's height for `panels` (no padding), as a CSS length; '' without panels (#652). */
export function gridHeightCss(panels: readonly { grid: GridPos }[]): string {
  const rows = panels.reduce((m, p) => Math.max(m, p.grid.y + p.grid.h), 0);
  return rows === 0 ? '' : `${String(rowsPx(rows))}px`;
}

/** `(y, x)` order. */
export function readingOrder(panels: readonly PanelSpec[]): PanelSpec[] {
  return [...panels].sort((a, b) => a.grid.y - b.grid.y || a.grid.x - b.grid.x);
}

/** A phone's least rows for a chart or a table, whose stored height goes with a width of its own. */
const PHONE_MIN_H = 5;
/** And the most of any panel: about two thirds of a phone's height. */
const PHONE_MAX_H = 11;

/**
 * The panels as a phone shows them (VL-017, #883): one a row, over the whole width, in reading order,
 * without gaps. A panel keeps its height within what suits a phone; a stat, a text or another widget
 * may be lower. For showing alone: what is stored and edited is `panels`.
 */
export function phoneLayout(panels: readonly PanelSpec[]): PanelSpec[] {
  let y = 0;
  return readingOrder(panels).map((p) => {
    const low = p.vis.kind === 'stat' || isWidgetKind(p.vis.kind);
    const h = Math.min(Math.max(p.grid.h, low ? 1 : PHONE_MIN_H), PHONE_MAX_H);
    const grid = { x: 0, y, w: COLS, h };
    y += h;
    return { ...p, grid };
  });
}

export type LayoutOp =
  'left' | 'right' | 'up' | 'down' | 'narrower' | 'wider' | 'shorter' | 'taller';

export interface OpResult {
  panels: PanelSpec[];
  moved: boolean;
}

/** 0 ≤ x, 1 ≤ w, x + w ≤ 12, 0 ≤ y ≤ 9999, 1 ≤ h ≤ 100. */
export function fits(g: GridPos): boolean {
  return (
    g.x >= 0 &&
    g.w >= 1 &&
    g.x + g.w <= GRID_LIMITS.cols &&
    g.y >= 0 &&
    g.y <= GRID_LIMITS.maxY &&
    g.h >= 1 &&
    g.h <= GRID_LIMITS.maxH
  );
}

export function overlaps(a: GridPos, b: GridPos): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** True when `g` fits and overlaps no panel of `panels` other than `except`. */
export function placeable(g: GridPos, panels: readonly PanelSpec[], except?: string): boolean {
  return fits(g) && !panels.some((p) => p.id !== except && overlaps(p.grid, g));
}

/**
 * The first free `(x, y)` in `(y, x)` order for a `w × h` panel, or `null` when none fits. The first
 * free slot always lies on a line `y ∈ {0} ∪ {p.y + p.h}` and `x ∈ {0} ∪ {p.x + p.w}`, so only those
 * are tried.
 */
export function firstFree(panels: readonly PanelSpec[], w: number, h: number): GridPos | null {
  const ys = [...new Set([0, ...panels.map((p) => p.grid.y + p.grid.h)])].sort((a, b) => a - b);
  const xs = [...new Set([0, ...panels.map((p) => p.grid.x + p.grid.w)])].sort((a, b) => a - b);
  for (const y of ys) {
    if (y > GRID_LIMITS.maxY) break;
    for (const x of xs) {
      const g = { x, y, w, h };
      if (placeable(g, panels)) return g;
    }
  }
  return null;
}

const DELTA: Readonly<Record<LayoutOp, Readonly<Partial<GridPos>>>> = {
  left: { x: -1 },
  right: { x: 1 },
  up: { y: -1 },
  down: { y: 1 },
  narrower: { w: -1 },
  wider: { w: 1 },
  shorter: { h: -1 },
  taller: { h: 1 },
};

/**
 * Moves or resizes one panel by one cell. Only the target changes; the op is blocked (input
 * returned unchanged, `moved: false`) when the result does not fit or overlaps another panel. No
 * other panel moves and no gap closes.
 */
export function applyOp(panels: readonly PanelSpec[], id: string, op: LayoutOp): OpResult {
  const target = panels.find((p) => p.id === id);
  if (target === undefined) return { panels: [...panels], moved: false };
  const d = DELTA[op];
  const g = target.grid;
  const next: GridPos = {
    x: g.x + (d.x ?? 0),
    y: g.y + (d.y ?? 0),
    w: g.w + (d.w ?? 0),
    h: g.h + (d.h ?? 0),
  };
  if (!placeable(next, panels, id)) return { panels: [...panels], moved: false };
  return { panels: panels.map((p) => (p.id === id ? { ...p, grid: next } : p)), moved: true };
}

/** The width of one column for a grid `widthPx` wide: `(widthPx − 11 · 16) / 12`. */
export function cellPx(widthPx: number): number {
  return (widthPx - (COLS - 1) * GAP) / COLS;
}
