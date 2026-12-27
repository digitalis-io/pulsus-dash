/**
 * A source's grid as the board's (#888 M4; VIZ-060): 24 columns become 12, and rows of 38 px become rows of 52 px,
 * so that a panel keeps its width and its height on the screen. No two panels overlap, and their order stays.
 */
import type { GridPos } from '../api/types';
import { GRID_LIMITS, overlaps } from '../boards/layout';

export interface Placed {
  /** The place in the source: 24 columns. */
  readonly from: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  /** The fewest rows that the kind can be read in. */
  readonly min: number;
  /** Which part of a panel that was split; the parts stand one below the other. */
  readonly part: number;
}

const rows = (y: number): number => Math.round((y * 3) / 4);

function scaled(p: Placed, top: number): GridPos {
  const left = Math.round(p.from.x / 2);
  const right = Math.round((p.from.x + p.from.w) / 2);
  const w = Math.min(Math.max(right - left, 1), GRID_LIMITS.cols);
  const y = p.from.y - top;
  const h = Math.min(Math.max(rows(y + p.from.h) - rows(y), p.min), GRID_LIMITS.maxH);
  return { x: Math.min(left, GRID_LIMITS.cols - w), y: rows(y) + p.part * h, w, h };
}

/** The most rows of a panel in a group that is too tall for a board: 200 of them fit then. */
const TIGHT = 40;

/** The places of a group's panels, its first row at 0, in the order of `panels`. */
export function placeAll(panels: readonly Placed[]): GridPos[] {
  const got = place(panels, false);
  // A file can place a panel a million rows down: without its gaps the group fits.
  return got.some((g) => g.y > GRID_LIMITS.maxY) ? place(panels, true) : got;
}

function place(panels: readonly Placed[], tight: boolean): GridPos[] {
  const top = panels.reduce((m, p) => Math.min(m, p.from.y), Infinity);
  const order = panels
    .map((p, i) => ({ i, g: scaled(p, Number.isFinite(top) ? top : 0), p }))
    .sort((a, b) => a.p.from.y - b.p.from.y || a.p.from.x - b.p.from.x || a.i - b.i);
  const out: GridPos[] = panels.map(() => ({ x: 0, y: 0, w: 1, h: 1 }));
  const done: GridPos[] = [];
  let bottom = 0;
  for (const { i, g } of order) {
    let at = tight ? { ...g, y: Math.min(g.y, bottom), h: Math.min(g.h, TIGHT) } : g;
    for (let hit = done.find((d) => overlaps(d, at)); hit !== undefined;) {
      at = { ...at, y: hit.y + hit.h };
      const next = at;
      hit = done.find((d) => overlaps(d, next));
    }
    done.push(at);
    bottom = Math.max(bottom, at.y + at.h);
    out[i] = at;
  }
  return out;
}
