/** What the lanes of a trace are drawn from: the trace, its colours in one theme, and where each lane stands. */
import type { ThemeName } from '../../engine/api';
import { strengthRamp, STRONGEST, type Step } from '../../vis/strength';
import { colour, seriesPalette } from '../../styles/tokens';
import type { Silhouette, TraceColumns, TraceFacts } from '../read/protocol';
import { MANY } from '../read/silhouette';

/** The room for the lanes' names, and what stands over the other edges, px. Rows have more, where there is room. */
export const NAMES_W = 178;
const ROW_NAMES_W = 360;
const ROW_NAMES = 0.36;
export const RIGHT = 14;
export const TOP = 30;
const BOTTOM = 12;
/** The least height of a lane, and with 13 lanes or more. */
const LANE_H = 30;
const LOW_H = 22;
const FEW = 12;

/** The room for the names on a canvas `w` wide. */
export const namesOf = ({ rows }: Pick<TraceFacts, 'rows'>, w: number): number =>
  rows === null ? NAMES_W : Math.round(Math.max(NAMES_W, Math.min(ROW_NAMES_W, ROW_NAMES * w)));

export interface LaneColour {
  /** On the path; what works beside it; what waits. */
  readonly held: Step;
  readonly works: Step;
  readonly waits: Step;
}

/** `works` is a little stronger than the pale end, so that who works isn't taken for who waits. */
const WORKS = 9;

export interface Scene {
  readonly cols: TraceColumns;
  readonly facts: TraceFacts;
  readonly theme: ThemeName;
  /** By `hueOf`. */
  readonly colours: readonly LaneColour[];
  /** 1: the step has children. */
  readonly waits: Uint8Array;
  /** The lane of who held longest, -1: nobody is named. */
  readonly top: number;
}

/** The place of a step's colour: its lane, or what its row says by it. */
export const hueOf = ({ rows, laneOf }: Pick<TraceFacts, 'rows' | 'laneOf'>, i: number): number =>
  (rows === null || rows.tells === 'split' ? laneOf[i] : rows.hueOf[i]) ?? 0;

export function sceneOf(cols: TraceColumns, facts: TraceFacts, theme: ThemeName): Scene {
  const waits = new Uint8Array(cols.n);
  for (const p of cols.parent) if (p >= 0) waits[p] = 1;
  const hues = seriesPalette[theme];
  return {
    cols,
    facts,
    theme,
    waits,
    top: facts.sentence.t === 'held' ? facts.sentence.by.lane : -1,
    colours: Array.from({ length: Math.max(hues.length, facts.lanes.length) }, (_, l) => {
      const ramp = strengthRamp(
        theme,
        hues[l % hues.length] ?? hues[0],
        colour[theme]['surface-1'],
      );
      const at = (k: number): Step => ramp[k] ?? { fill: hues[0], ink: colour[theme].text };
      return { held: at(STRONGEST), works: at(WORKS), waits: at(0) };
    }),
  };
}

/** The height below which the lanes can't go. */
export const leastHeight = (lanes: number): number =>
  TOP + BOTTOM + lanes * (lanes > FEW ? LOW_H : LANE_H);

export interface Rows {
  readonly y: readonly number[];
  readonly h: readonly number[];
}

/** Where each lane stands in `height` px: who held longer has more room. */
export function rowsOf({ cols, facts }: Scene, height: number): Rows {
  const { lanes } = facts;
  const least = lanes.length > FEW ? LOW_H : LANE_H;
  const free = Math.max(0, height - TOP - BOTTOM - least * lanes.length);
  const weight = lanes.map((l) => 0.32 + 2.3 * Math.sqrt(l.held / cols.length));
  const all = weight.reduce((a, b) => a + b, 0);
  const y: number[] = [];
  let at = TOP;
  const h = weight.map((w) => {
    const own = least + (free * w) / all;
    y.push(at);
    at += own;
    return own;
  });
  return { y, h };
}

/** So many steps that the path runs in a narrow line and the rest below it. */
export const isCrowded = (s: Scene, lane: number): boolean =>
  (s.facts.lanes[lane]?.steps ?? 0) >= MANY;

/** Where the path stands in a lane. */
export function pathBox(s: Scene, r: Rows, lane: number): { y: number; h: number } {
  const h = r.h[lane] ?? 0;
  const pad = Math.min(8, h * 0.16);
  const room = h - 2 * pad;
  const levels = Math.min(s.facts.lanes[lane]?.levels ?? 1, 8);
  return {
    y: (r.y[lane] ?? 0) + pad,
    h: isCrowded(s, lane) ? Math.min(room, 20) : Math.min(room - (h > 50 ? levels * 3 : 0), 64),
  };
}

/** A track of a level: the lowest one stands at the bottom of its lane. */
export function trackBox(s: Scene, r: Rows, lane: number, level: number): { y: number; h: number } {
  const h = r.h[lane] ?? 0;
  const over = isCrowded(s, lane) ? pathBox(s, r, lane).h + 6 : 10;
  const each = Math.min(9, Math.max(4, h - over) / (s.facts.lanes[lane]?.levels ?? 1));
  return { y: (r.y[lane] ?? 0) + h - 5 - (level + 1) * each, h: Math.max(each - 1.5, 1) };
}

/** What is in sight, ns. */
export interface Sight {
  readonly from: number;
  readonly to: number;
}

/** The px of a moment on a canvas `w` wide, of which the names take `names`. */
export const pxOf = (ns: number, v: Sight, w: number, names = NAMES_W): number =>
  names + ((ns - v.from) / (v.to - v.from)) * (w - names - RIGHT);
export const nsOf = (px: number, v: Sight, w: number, names = NAMES_W): number =>
  v.from + ((px - names) / (w - names - RIGHT)) * (v.to - v.from);

/** The best silhouette for what is in sight of a trace: of those that hold all of it the closest one. */
export function closest(of: readonly Silhouette[], v: Sight, length: number): Silhouette | null {
  let best: Silhouette | null = null;
  for (const s of of) {
    if (s.from > Math.max(0, v.from) || s.to < Math.min(length, v.to)) continue;
    if (best === null || s.to - s.from < best.to - best.from) best = s;
  }
  return best ?? of[0] ?? null;
}
