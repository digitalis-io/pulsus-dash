/**
 * The map standing up (ADR-0100, T23-047): each column becomes a floor, the calls go down from one to the next. Lying, every box is where
 * the 2D picture has it. The world is about 20 units wide, whatever the window.
 */
import type { ThemeName } from '../../../engine/api';
import type { BoxesSpec, BoxFrame, BoxLabel, Point3 } from '../../../engine/boxes';
import { tm } from '../../../i18n/messages.tracesMap';
import { colour } from '../../../styles/tokens';
import { StateColours } from '../../../theme/stateColours';
import { isBad, isHinted, type MapBox, type MapLine } from './boxes';
import { curve, width } from './curves';
import type { Column, Placed } from './layout';
import { columnWords } from './words';

/** The hue of each column, as the 2D picture has them (`MapPage.module.css`). */
export const HUES = [
  'section-hue-1',
  'section-hue-4',
  'section-hue-3',
  'section-hue-6',
  'section-hue-5',
  'section-hue-2',
] as const;

/** Units across the room of the 2D picture. */
const WIDE = 20;
/** From floor to floor, and how high a box is. */
const FLOOR_UP = 2.9;
const TALL = 0.42;
/** A box on its floor, and the room it takes there. */
const BOX = { w: 3, d: 1.25 };
const CELL = { w: 4.3, d: 3.1 };
/** More to a side than to the back, as the window is. */
const ASPECT = 2.1;
const LEAST_ROW = 4;
/** How far a call hangs below the box it comes from. */
const DROP = 1.1;
/** Dashes a second. */
const SPEED = 0.9;
const CORNER = 6;

type Rgb = readonly [number, number, number];
const rgb = (hex: string): Rgb => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
];
const mix = (a: Rgb, b: Rgb, k: number): Rgb => [
  a[0] + (b[0] - a[0]) * k,
  a[1] + (b[1] - a[1]) * k,
  a[2] + (b[2] - a[2]) * k,
];
const pack = (c: Rgb, alpha = 1): number =>
  (Math.round(c[0]) |
    (Math.round(c[1]) << 8) |
    (Math.round(c[2]) << 16) |
    (Math.round(alpha * 255) << 24)) >>>
  0;

/** The colour of a box, the same as in 2D. */
function fillOf(b: MapBox, column: number, theme: ThemeName): number {
  const c = colour[theme];
  // It may fail: half of the colour, as its stripes have in 2D.
  if (b.look === 'untold')
    return pack(mix(rgb(c['surface-2']), rgb(StateColours.failing.colour[theme]), 0.45));
  if (b.look !== null)
    return pack(rgb(StateColours[b.look === 'failed' ? 'failing' : 'degraded'].colour[theme]));
  if (!b.recorded || b.gone) return pack(mix(rgb(c['surface-1']), rgb(c['text-muted']), 0.1));
  const hue = rgb(c[HUES[column % HUES.length] ?? HUES[0]]);
  return pack(mix(rgb(c['surface-2']), hue, 0.2));
}

interface Spot {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Where the boxes stand: row behind row on their floor, each floor in the middle. */
export function spotsOf(columns: readonly Column[]): ReadonlyMap<string, Spot> {
  const out = new Map<string, Spot>();
  columns.forEach(({ boxes }, i) => {
    const n = boxes.length;
    const across = Math.min(n, Math.max(LEAST_ROW, Math.ceil(Math.sqrt(n * ASPECT))));
    const rows = Math.ceil(n / across);
    boxes.forEach((b, k) => {
      const r = Math.floor(k / across);
      const inRow = Math.min(across, n - r * across);
      out.set(b.key, {
        x: ((k % across) - (inRow - 1) / 2) * CELL.w,
        y: (columns.length - 1 - i) * FLOOR_UP,
        z: (r - (rows - 1) / 2) * CELL.d,
      });
    });
  });
  return out;
}

/** A call standing: down to the next floor, up where it goes back, along the floor within one, or round to itself. */
export function hanging(a: Spot, b: Spot): readonly [Point3, Point3, Point3, Point3] {
  if (a === b) {
    const side = a.x + BOX.w / 2;
    return [
      [side, a.y + TALL / 2, a.z],
      [side + 1, a.y + TALL + 1, a.z],
      [a.x + 0.4, a.y + TALL + 1.3, a.z],
      [a.x + BOX.w / 4, a.y + TALL, a.z],
    ];
  }
  if (a.y === b.y) {
    // From side to side, or from front to back where they stand in a line.
    const inLine = Math.abs(a.x - b.x) < BOX.w;
    const way = Math.sign(inLine ? b.z - a.z : b.x - a.x);
    const edge = (s: Spot, to: number): Point3 => [
      s.x + (inLine ? 0 : (to * BOX.w) / 2),
      s.y + TALL / 2,
      s.z + (inLine ? (to * BOX.d) / 2 : 0),
    ];
    const [p, q] = [edge(a, way), edge(b, -way)];
    const third = (k: number): Point3 => [p[0] + (q[0] - p[0]) * k, p[1], p[2] + (q[2] - p[2]) * k];
    return [p, third(1 / 3), third(2 / 3), q];
  }
  const down = a.y > b.y;
  const from: Point3 = [a.x, down ? a.y : a.y + TALL, a.z];
  const to: Point3 = [b.x, down ? b.y + TALL : b.y, b.z];
  const drop = down ? -DROP : DROP;
  return [from, [from[0], from[1] + drop, from[2]], [to[0], to[1] - drop, to[2]], to];
}

export interface Standing {
  readonly frame: BoxFrame;
  /** By the ids of the frame. */
  readonly keys: readonly string[];
  readonly floors: NonNullable<BoxesSpec['floors']>;
  readonly spots: ReadonlyMap<string, Spot>;
  /** Units a px of the 2D picture. */
  readonly unit: number;
}

export function standingOf(
  columns: readonly Column[],
  lines: readonly MapLine[],
  at: Placed,
  roomW: number,
  theme: ThemeName,
): Standing {
  const c = colour[theme];
  const unit = WIDE / Math.max(1, roomW);
  const spots = spotsOf(columns);
  const all = columns.flatMap((col, column) => col.boxes.map((box) => ({ box, column })));
  const id = new Map(all.map(({ box }, i) => [box.key, i]));
  const [box, stand, fills]: [number[], number[], number[]] = [[], [], []];
  for (const { box: b, column } of all) {
    const r = at.rects.get(b.key) ?? { x: 0, y: 0, w: 0, h: 0 };
    const s = spots.get(b.key) ?? { x: 0, y: 0, z: 0 };
    box.push(r.x * unit, r.y * unit, r.w * unit, r.h * unit, 0, TALL);
    stand.push(s.x - BOX.w / 2, s.z - BOX.d / 2, BOX.w, BOX.d, s.y, TALL);
    fills.push(fillOf(b, column, theme));
  }
  const most = lines.reduce((n, l) => Math.max(n, l.rate ?? 0), 0);
  const ties = lines.flatMap((l) => {
    const [a, b] = [at.rects.get(l.from), at.rects.get(l.to)];
    const [p, q] = [spots.get(l.from), spots.get(l.to)];
    const [from, to] = [id.get(l.from), id.get(l.to)];
    if (!a || !b || !p || !q || from === undefined || to === undefined) return [];
    const flat = curve(a, b);
    const bad = isBad(l);
    return [
      {
        plan: [0, 2, 4, 6].flatMap((k) => [(flat[k] ?? 0) * unit, 0, (flat[k + 1] ?? 0) * unit]),
        stand: hanging(p, q).flat(),
        of: [from, to],
        px: width(l.rate, most) + (bad ? 1.5 : 0),
        colour: bad
          ? pack(rgb(StateColours.failing.colour[theme]))
          : pack(mix(rgb(c['surface-1']), rgb(c['series-1']), 0.75), 0.72),
      },
    ];
  });
  return {
    frame: {
      box: Float32Array.from(box),
      stand: Float32Array.from(stand),
      colour: Uint32Array.from(fills),
      id: Uint32Array.from(all.keys()),
      // What is far is told by its floor, not by its colour.
      bright: new Uint8Array(all.length).fill(1),
      ribbon: Float32Array.from(ties.flatMap((t) => t.plan)),
      ribbonStand: Float32Array.from(ties.flatMap((t) => t.stand)),
      ribbonOf: Uint32Array.from(ties.flatMap((t) => t.of)),
      ribbonPx: Float32Array.from(ties.map((t) => t.px)),
      ribbonColour: Uint32Array.from(ties.map((t) => t.colour)),
      ribbonSpeed: Float32Array.from(ties.map(() => SPEED)),
    },
    keys: all.map(({ box: b }) => b.key),
    floors: columns.map((col, i) => ({
      y: (columns.length - 1 - i) * FLOOR_UP,
      name: columnWords(col),
    })),
    spots,
    unit,
  };
}

/** What the scene says beside its frame. */
export function specOf(
  s: Standing,
  o: {
    readonly columns: readonly Column[];
    readonly at: Placed;
    /** The part of the 2D picture that is in sight, px. */
    readonly sight: {
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
    };
    readonly pose: BoxesSpec['pose'];
    readonly title: string;
    /** The names as the boxes have them, and what is wrong with them. */
    readonly nameOf: (b: MapBox) => string;
    readonly stateOf: (b: MapBox) => string;
    readonly bright: ReadonlySet<string> | null;
    readonly chosen: string | null;
  },
): BoxesSpec {
  const id = new Map(s.keys.map((k, i) => [k, i]));
  const { unit } = s;
  const labels = o.columns
    .flatMap((c) => c.boxes)
    .map((b): BoxLabel => {
      const r = o.at.rects.get(b.key) ?? { x: 0, y: 0, w: 0, h: 0 };
      const p = s.spots.get(b.key) ?? { x: 0, y: 0, z: 0 };
      const state = o.stateOf(b);
      return {
        id: id.get(b.key) ?? 0,
        text: o.nameOf(b),
        ...(state === '' ? {} : { sub: state }),
        at: [(r.x + r.w / 2) * unit, TALL, (r.y + r.h / 2) * unit],
        stand: [p.x, p.y + TALL, p.z],
        keep: b.look !== null || isHinted(b) || b.key === o.chosen,
      };
    });
  const { x, y, w, h } = o.sight;
  return {
    kind: 'boxes',
    title: o.title,
    pose: o.pose,
    heightOf: tm('stand.height'),
    labels,
    floors: s.floors,
    moving: true,
    focus: o.bright === null ? null : [...o.bright].flatMap((k) => id.get(k) ?? []),
    selected: o.chosen === null ? null : (id.get(o.chosen) ?? null),
    span: { x0: x * unit, z0: y * unit, x1: (x + w) * unit, z1: (y + h) * unit },
    corner: CORNER,
    ribbonsUnder: true,
    home: { yaw: -0.5, pitch: 0.36 },
  };
}
