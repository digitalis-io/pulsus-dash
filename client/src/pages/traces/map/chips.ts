/**
 * Where the share of a failing call stands: on its line, as near to the middle as there is room. Never on the name of a box or of a column, nor on
 * another share while there is another place, and where no other failing line runs through it, if that is near.
 */
import { distance, pointAt, type Curve } from './curves';
import { HEAD, type Placed, type Rect } from './layout';

export interface ChipOf {
  readonly key: string;
  readonly text: string;
  readonly curve: Curve;
}
export interface Chip extends ChipOf {
  /** Where on its line, 0 to 1. */
  readonly t: number;
  /** Its middle, px. */
  readonly x: number;
  readonly y: number;
}

/** Px of what it is written in (`.chip`), with its edge; a character has no more than this. */
export const CHIP_HIGH = 18;
const AROUND = 10;
const WIDE: Readonly<Record<string, number>> = { ' ': 3.5, '.': 3.5, '%': 10 };
export const chipWidth = (text: string): number =>
  Array.from(text).reduce((w, c) => w + (WIDE[c] ?? 7.5), AROUND);

/** Places on a line to look at: closer than the room that the narrowest gap between two columns leaves. */
const PLACES = 300;
/** Of a box, what its name and its numbers don't reach. */
const EDGE = { x: 6, y: 4 };
/** Between it and a box or another share. */
const CLEAR = 2;
/** What is worse to lie on, a px²: a name, another share, the rest of a box. */
const WORSE = { name: 10_000, chip: 30, box: 1 };
/** So much further from the middle is as bad as another failing line through it. */
const CROSSED = 0.15;

const around = (r: Rect, x: number, y: number): Rect => ({
  x: r.x - x,
  y: r.y - y,
  w: r.w + 2 * x,
  h: r.h + 2 * y,
});
const shared = (a: Rect, b: Rect): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** The room that it takes. */
export const chipRect = (c: Pick<Chip, 'text' | 'x' | 'y'>): Rect => {
  const w = chipWidth(c.text);
  return { x: c.x - w / 2, y: c.y - CHIP_HIGH / 2, w, h: CHIP_HIGH };
};
/** Of a box, where its name and its numbers are. */
export const nameRect = (r: Rect): Rect => around(r, -EDGE.x, -EDGE.y);

/** `before`: those of the picture before. One whose line is where it was stays where it is, if that is free still. */
export function chipsOf(all: readonly ChipOf[], at: Placed, before: readonly Chip[] = []): Chip[] {
  const boxes = [...at.rects.values()];
  const names = [...boxes.map(nameRect), { x: 0, y: 0, w: at.w, h: HEAD - CHIP_HIGH / 2 }];
  const done = new Map<string, Chip>();
  const on = (c: ChipOf, t: number): Chip => {
    const [x, y] = pointAt(c.curve, t);
    // All of it is in the picture, and its line still runs through it.
    const [w, h] = [chipWidth(c.text) / 2, CHIP_HIGH / 2];
    return {
      ...c,
      t,
      x: Math.min(at.w - w, Math.max(w, x)),
      y: Math.min(at.h - h, Math.max(h, y)),
    };
  };
  const covers = (c: Chip): number => {
    const r = chipRect(c);
    const clear = around(r, CLEAR, CLEAR);
    const sum = (of: readonly Rect[], a: Rect): number => of.reduce((n, b) => n + shared(a, b), 0);
    return (
      WORSE.name * sum(names, r) +
      WORSE.chip * sum([...done.values()].map(chipRect), clear) +
      WORSE.box * sum(boxes, clear)
    );
  };
  const isCrossed = (c: Chip): boolean =>
    all.some((o) => o.key !== c.key && distance(o.curve, c.x, c.y, CHIP_HIGH / 2) < Infinity);

  const was = new Map(before.map((c) => [c.key, c]));
  for (const c of all) {
    const old = was.get(c.key);
    if (old === undefined || old.curve.some((v, i) => v !== c.curve[i])) continue;
    const same = on(c, old.t);
    if (covers(same) === 0) done.set(c.key, same);
  }
  for (const c of all) {
    if (done.has(c.key)) continue;
    let best = on(c, 0.5);
    let [least, far] = [Infinity, Infinity];
    // From the middle out, to either side in turn.
    for (let i = 0; i <= PLACES; i++) {
      const off = Math.ceil(i / 2) / PLACES;
      if (least === 0 && off >= far) break;
      const now = on(c, 0.5 + (i % 2 === 0 ? -off : off));
      const covered = covers(now);
      if (covered > least) continue;
      const away = off + (isCrossed(now) ? CROSSED : 0);
      if (covered < least || away < far) [best, least, far] = [now, covered, away];
    }
    done.set(c.key, best);
  }
  return all.flatMap((c) => done.get(c.key) ?? []);
}
