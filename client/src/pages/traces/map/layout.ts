/**
 * Where the boxes of the map stand (T23-047): a column for each call further from the entry, six at most, and in each the boxes by
 * the mean place of those that call them, so that the same data gives the same map. What was on the map before this answer
 * keeps its column and its order, so that a refresh moves nothing that it needn't.
 */
import type { MapBox, MapData } from './boxes';

export const MOST_COLUMNS = 6;

export interface Column {
  /** Calls from the entry; null: nobody is known to call these. */
  readonly tier: number | null;
  /** And those that are further. */
  readonly andMore: boolean;
  readonly boxes: readonly MapBox[];
}

/** Where a box was: its column, its place in it from 0 to 1, and for how many answers it has belonged in another one. */
export type Places = ReadonlyMap<
  string,
  { readonly tier: number | null; readonly at: number; readonly off: number }
>;
/** So many answers in a row are no chance: then a box moves to its column, and one that isn't there any more goes. */
const STAYS = 3;

export const NO_PLACES: Places = new Map();

const mean = (v: readonly number[]): number | null =>
  v.length === 0 ? null : v.reduce((a, b) => a + b, 0) / v.length;

const LAST = MOST_COLUMNS - 1;
/** The column that it belongs in. */
const ownColumn = (b: MapBox): number | null => (b.tier === null ? null : Math.min(b.tier, LAST));

/** `isNew`: `before` is of another answer. */
export function columnsOf(
  { boxes, lines }: MapData,
  before: Places = NO_PLACES,
  isNew = true,
): Column[] {
  const tierOf = (b: MapBox): number | null => {
    const was = before.get(b.key);
    return was === undefined || was.tier === null || (isNew && was.off + 1 >= STAYS)
      ? ownColumn(b)
      : was.tier;
  };
  const at = new Map<number | null, MapBox[]>();
  for (const b of [...boxes].sort((a, b) => (a.key < b.key ? -1 : 1))) {
    const t = tierOf(b);
    const of = at.get(t);
    if (of === undefined) at.set(t, [b]);
    else of.push(b);
  }
  const tiers = [...at.keys()].sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
  const callers = new Map<string, string[]>();
  const called = new Map<string, string[]>();
  const add = (to: Map<string, string[]>, key: string, v: string): void => {
    const of = to.get(key);
    if (of === undefined) to.set(key, [v]);
    else of.push(v);
  };
  for (const l of lines) {
    if (l.from === l.to) continue;
    add(callers, l.to, l.from);
    add(called, l.from, l.to);
  }
  const place = new Map<string, number>();
  const set = (of: readonly MapBox[]): void => {
    of.forEach((b, i) => place.set(b.key, (i + 0.5) / of.length));
  };
  for (const t of tiers) set(at.get(t) ?? []);
  const sort = (t: number | null, by: ReadonlyMap<string, readonly string[]>): void => {
    const of = at.get(t) ?? [];
    const inHere = new Set(of.map((b) => b.key));
    const key = new Map(
      of.map((b) => {
        const old = before.get(b.key);
        const was = old?.tier === t ? old : undefined;
        const others = (by.get(b.key) ?? []).filter((k) => !inHere.has(k));
        const near = mean(others.flatMap((k) => place.get(k) ?? []));
        return [b.key, was?.at ?? near ?? place.get(b.key) ?? 0];
      }),
    );
    // It was sorted by name, and a sort keeps what is equal.
    of.sort((a, b) => (key.get(a.key) ?? 0) - (key.get(b.key) ?? 0));
    set(of);
  };
  // Those further in by who calls them, the first column by whom it calls, and the former once more.
  for (const t of tiers.slice(1)) sort(t, callers);
  for (const t of tiers.slice(0, 1)) sort(t, called);
  for (const t of tiers.slice(1)) sort(t, callers);
  const isLast = boxes.some((b) => (b.tier ?? 0) > LAST);
  return tiers.map((tier) => ({
    tier,
    andMore: tier === LAST && isLast,
    boxes: at.get(tier) ?? [],
  }));
}

/** Places for a map that is no refresh of the one before, as that was of few requests: the order within a column that is still its own, and nothing else. */
export const orderOf = ({ boxes }: MapData, before: Places): Places =>
  new Map(
    boxes.flatMap((b) => {
      const was = before.get(b.key);
      const tier = ownColumn(b);
      return was?.tier === tier ? [[b.key, { tier, at: was.at, off: 0 }] as const] : [];
    }),
  );

export const placesOf = (
  columns: readonly Column[],
  before: Places = NO_PLACES,
  isNew = true,
): Places =>
  new Map(
    columns.flatMap(({ tier, boxes }) =>
      boxes.map((b, i) => {
        const was = before.get(b.key)?.off ?? 0;
        const off = b.gone || ownColumn(b) === tier ? 0 : isNew ? was + 1 : was;
        return [b.key, { tier, at: (i + 0.5) / boxes.length, off }] as const;
      }),
    ),
  );

/**
 * What was on the map and isn't in this answer stays for some answers, as gone, while there is room for it; `chosen` for as long
 * as it is.
 */
export function withGone(
  now: MapData,
  before: readonly MapBox[],
  most: number,
  chosen: string | null = null,
): MapData {
  const here = new Set(now.boxes.flatMap((b) => [b.key, ...b.of.map((x) => x.key)]));
  const gone = before
    .filter((b) => b.of.length === 0 && !here.has(b.key))
    .filter((b) => b.away + 1 < STAYS || b.key === chosen)
    .slice(0, Math.max(0, most - now.boxes.length));
  if (gone.length === 0) return now;
  const none = {
    count: 0,
    rate: 0,
    failed: 0,
    p95: null,
    times: null,
    look: null,
    few: false,
    seen: null,
    untold: null,
  };
  return {
    boxes: [
      ...now.boxes,
      ...gone.map((b) => ({ ...b, ...none, usual: null, gone: true, away: b.away + 1 })),
    ],
    lines: now.lines,
  };
}

/** A box in the picture, CSS px. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface Placed {
  /** What the map needs: wider or higher than its room, it scrolls. */
  readonly w: number;
  readonly h: number;
  readonly rects: ReadonlyMap<string, Rect>;
  /** The middle of each column. */
  readonly middles: readonly number[];
}

/** Above the boxes: the names of the columns. */
export const HEAD = 40;
const FOOT = 12;
const SIDE = 12;
const BOX = { least: 104, most: 188 };
/** Between two columns: room for the lines to part. */
const GAP = { least: 46, share: 0.34, most: 84 };
const ROW = { least: 44, most: 88 };
const HIGH = { least: 34, most: 50 };

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** The places in a room of `w` by `h` px. */
export function placed(columns: readonly Column[], w: number, h: number): Placed {
  const n = Math.max(1, columns.length);
  const wide = Math.max(w, 2 * SIDE + n * (BOX.least + GAP.least) - GAP.least);
  const each = (wide - 2 * SIDE) / n;
  const gap = clamp(each * GAP.share, GAP.least, GAP.most);
  const boxW = Math.round(clamp((wide - 2 * SIDE - gap * (n - 1)) / n, BOX.least, BOX.most));
  const rows = Math.max(1, ...columns.map((c) => c.boxes.length));
  const high = Math.max(h, HEAD + FOOT + rows * ROW.least);
  const room = high - HEAD - FOOT;
  const boxH = Math.round(clamp((room / rows) * 0.62, HIGH.least, HIGH.most));
  const rects = new Map<string, Rect>();
  // The first and the last column stand at the edges, so that the lines have all the room.
  const step = n === 1 ? 0 : (wide - 2 * SIDE - boxW) / (n - 1);
  const middles = columns.map((_, i) =>
    n === 1 ? wide / 2 : SIDE + boxW / 2 + Math.round(i * step),
  );
  columns.forEach((c, i) => {
    const k = c.boxes.length;
    const pitch = Math.min(room / k, ROW.most * 1.6);
    const top = HEAD + (room - pitch * k) / 2;
    c.boxes.forEach((b, j) => {
      const y = Math.round(top + (j + 0.5) * pitch - boxH / 2);
      rects.set(b.key, { x: Math.round((middles[i] ?? 0) - boxW / 2), y, w: boxW, h: boxH });
    });
  });
  return { w: wide, h: high, rects, middles };
}
