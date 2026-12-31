/**
 * Made-up scenes of boxes (ADR-0100): a map of calls, requests by duration as a landscape, and as
 * many boxes and ribbons as a scene may hold. The dev gallery shows them, `engine-fixtures.ts`
 * writes the first two for the native goldens. Seeded; every number is rounded, so they are the
 * same everywhere.
 */
import {
  MAX_BOXES,
  MAX_RIBBONS,
  NO_BOX,
  type BoxesSpec,
  type BoxFrame,
  type BoxLabel,
  type Point3,
} from '../engine/boxes';
import type { ThemeName } from '../engine/api';
import { colour } from '../styles/tokens';
import { hash01 } from './synth';

export interface BoxSceneData {
  readonly id: 'map' | 'landscape' | 'most';
  readonly spec: BoxesSpec;
  readonly frame: BoxFrame;
}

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
/** 0 to 1, another each time, the same for a seed. */
const chance = (seed: number): (() => number) => {
  let i = 0;
  return () => hash01(seed, i++);
};
const cut = (v: number): number => Math.round(v * 1e4) / 1e4;

/** Gathers boxes and ribbons into the seam's arrays. */
class Pile {
  private readonly box: number[] = [];
  private readonly stand: number[] = [];
  private readonly colour: number[] = [];
  private readonly id: number[] = [];
  private readonly bright: number[] = [];
  private readonly ribbon: number[] = [];
  private readonly ribbonStand: number[] = [];
  private readonly ribbonOf: number[] = [];
  private readonly ribbonPx: number[] = [];
  private readonly ribbonColour: number[] = [];
  private readonly ribbonSpeed: number[] = [];

  /** Places are x, z, w, d, y, h. */
  put(id: number, c: number, at: readonly number[], stand = at, bright = false): void {
    this.id.push(id);
    this.colour.push(c);
    this.box.push(...at.map(cut));
    this.stand.push(...stand.map(cut));
    this.bright.push(bright ? 1 : 0);
  }

  tie(
    of: readonly [number, number],
    c: number,
    px: number,
    speed: number,
    at: readonly Point3[],
    stand = at,
  ): void {
    this.ribbonOf.push(...of);
    this.ribbonColour.push(c);
    this.ribbonPx.push(cut(px));
    this.ribbonSpeed.push(speed);
    this.ribbon.push(...at.flat().map(cut));
    this.ribbonStand.push(...stand.flat().map(cut));
  }

  line(c: number, px: number, a: Point3, b: Point3, a3 = a, b3 = b): void {
    const between = (p: Point3, q: Point3): Point3[] =>
      [0, 1 / 3, 2 / 3, 1].map((k): Point3 => [
        p[0] + (q[0] - p[0]) * k,
        p[1] + (q[1] - p[1]) * k,
        p[2] + (q[2] - p[2]) * k,
      ]);
    this.tie([NO_BOX, NO_BOX], c, px, 0, between(a, b), between(a3, b3));
  }

  frame(): BoxFrame {
    return {
      box: Float32Array.from(this.box),
      stand: Float32Array.from(this.stand),
      colour: Uint32Array.from(this.colour),
      id: Uint32Array.from(this.id),
      bright: Uint8Array.from(this.bright),
      ribbon: Float32Array.from(this.ribbon),
      ribbonStand: Float32Array.from(this.ribbonStand),
      ribbonOf: Uint32Array.from(this.ribbonOf),
      ribbonPx: Float32Array.from(this.ribbonPx),
      ribbonColour: Uint32Array.from(this.ribbonColour),
      ribbonSpeed: Float32Array.from(this.ribbonSpeed),
    };
  }
}

const TIERS = ['Entry', '1 call in', '2 calls in', '3 calls in'] as const;

/** Name, tier, calls a second, times the usual, percent failed. */
const NODES: readonly (readonly [string, number, number, number, number])[] = [
  ['edge', 0, 412, 3.7, 0.1],
  ['mobile api', 0, 166, 1, 0],
  ['partner api', 0, 24, 1, 0],
  ['checkout', 1, 38, 3.8, 0.4],
  ['cart', 1, 190, 1.1, 0],
  ['search', 1, 208, 0.9, 0.1],
  ['catalogue', 1, 310, 1, 0],
  ['orders', 1, 37, 1, 0],
  ['returns', 1, 4, 1, 0],
  ['account', 1, 88, 1, 0],
  ['reviews', 1, 61, 1.2, 0],
  ['payments', 2, 36, 10, 0.4],
  ['fraud', 2, 71, 16, 31],
  ['pricing', 2, 122, 1, 0],
  ['inventory', 2, 41, 1.2, 0],
  ['identity', 2, 530, 1, 0],
  ['mail', 2, 6, 1, 0],
  ['media', 2, 140, 1, 0],
  ['feature store', 3, 71, 1, 0],
  ['payments-db', 3, 72, 1, 0],
  ['orders-db', 3, 180, 1, 0],
  ['stock-db', 3, 738, 1.1, 0],
  ['catalogue-db', 3, 420, 1, 0],
  ['search-index', 3, 205, 1, 0],
  ['cache', 3, 1240, 1, 0],
  ['events', 3, 44, 1, 0],
];

/** From, to, calls a second; a fourth: they fail. */
const CALLS: readonly (readonly [string, string, number, true?])[] = [
  ['edge', 'checkout', 38],
  ['edge', 'cart', 120],
  ['edge', 'search', 140],
  ['edge', 'catalogue', 148],
  ['edge', 'account', 52],
  ['edge', 'identity', 412],
  ['mobile api', 'cart', 70],
  ['mobile api', 'search', 68],
  ['mobile api', 'catalogue', 92],
  ['mobile api', 'reviews', 61],
  ['mobile api', 'account', 36],
  ['partner api', 'orders', 9],
  ['partner api', 'catalogue', 15],
  ['checkout', 'cart', 38],
  ['checkout', 'pricing', 38],
  ['checkout', 'inventory', 38],
  ['checkout', 'payments', 36],
  ['checkout', 'orders', 34],
  ['payments', 'fraud', 71, true],
  ['payments', 'payments-db', 72],
  ['fraud', 'feature store', 71, true],
  ['fraud', 'cache', 142],
  ['cart', 'cache', 380],
  ['cart', 'pricing', 84],
  ['pricing', 'cache', 244],
  ['inventory', 'stock-db', 738],
  ['orders', 'orders-db', 170],
  ['orders', 'events', 37],
  ['orders', 'mail', 6],
  ['returns', 'orders', 4],
  ['returns', 'inventory', 3],
  ['account', 'identity', 88],
  ['identity', 'cache', 474],
  ['search', 'search-index', 205],
  ['catalogue', 'catalogue-db', 420],
  ['catalogue', 'media', 140],
  ['reviews', 'identity', 30],
];

const FLOOR_UP = 2.9;
const TALL = 0.42;

/** Everything that calls `id` or is called by it, over any number of calls, and itself. */
export function callsAround(id: number): number[] {
  const place = new Map(NODES.map(([n], i) => [n, i]));
  const pairs = CALLS.map(([a, b]) => [place.get(a) ?? 0, place.get(b) ?? 0] as const);
  const walk = (from: 0 | 1): Set<number> => {
    const seen = new Set([id]);
    for (const at of seen) for (const p of pairs) if (p[from] === at) seen.add(p[1 - from] ?? at);
    return seen;
  };
  return [...new Set([...walk(0), ...walk(1)])].sort((a, b) => a - b);
}

/** Columns in the plan; standing, each column is a floor and the calls go down. */
export function mapScene(theme: ThemeName): BoxSceneData {
  const c = colour[theme];
  const ground = rgb(c['surface-1']);
  const pile = new Pile();
  const places = NODES.map((node) => {
    const tier = node[1];
    const row = NODES.filter((n) => n[1] === tier);
    const k = row.indexOf(node);
    const cols = tier === 0 ? 3 : 4;
    const r = Math.floor(k / cols);
    const inRow = Math.min(cols, row.length - r * cols);
    const rows = Math.ceil(row.length / cols);
    return {
      plan: [1.7 + tier * 5.55, ((k + 0.5) * 9) / row.length] as const,
      stand: [
        9.9 + ((k % cols) - (inRow - 1) / 2) * 4.3,
        4.5 + (r - (rows - 1) / 2) * 3.6,
        (3 - tier) * FLOOR_UP,
      ] as const,
    };
  });
  const state = (i: number): 'failing' | 'degraded' | null => {
    const n = NODES[i];
    if (n === undefined) return null;
    return n[4] > 5 ? 'failing' : n[3] > 1.5 ? 'degraded' : null;
  };
  places.forEach((p, i) => {
    const s = state(i);
    const fill =
      s === null
        ? mix(rgb(c['surface-2']), rgb(c['text-muted']), theme === 'dark' ? 0.16 : 0.1)
        : mix(ground, rgb(c[s]), s === 'failing' ? 0.9 : 0.85);
    pile.put(
      i,
      pack(fill),
      [p.plan[0] - 1.35, p.plan[1] - 0.37, 2.7, 0.74, 0, TALL],
      [p.stand[0] - 1.5, p.stand[1] - 0.625, 3, 1.25, p.stand[2], TALL],
      s !== null,
    );
  });
  const place = new Map(NODES.map(([n], i) => [n, i]));
  for (const [from, to, rate, fails] of CALLS) {
    const a = place.get(from) ?? 0;
    const b = place.get(to) ?? 0;
    const p = places[a];
    const q = places[b];
    if (p === undefined || q === undefined) continue;
    const same = p.stand[2] === q.stand[2];
    const way = q.stand[0] > p.stand[0] ? 1 : -1;
    const x0 = p.plan[0] + 1.35;
    const x1 = q.plan[0] + (same ? 1.35 : -1.35);
    const out = same ? 1.4 : Math.max(0.8, (x1 - x0) * 0.45);
    // On one floor from side to side, or from front to back when they stand in a line.
    const inLine = Math.abs(q.stand[0] - p.stand[0]) < 1;
    const side = (s: typeof p.stand, to: 1 | -1): Point3 => [
      s[0] + (inLine ? 0 : to * way * 1.5),
      s[2] + 0.2,
      s[1] + (inLine ? to * Math.sign(q.stand[1] - p.stand[1]) * 0.625 : 0),
    ];
    const from3: Point3 = same ? side(p.stand, 1) : [p.stand[0], p.stand[2], p.stand[1]];
    const to3: Point3 = same ? side(q.stand, -1) : [q.stand[0], q.stand[2] + TALL, q.stand[1]];
    const drop = same ? 0 : 1.1;
    pile.tie(
      [a, b],
      pack(fails ? rgb(c.failing) : mix(ground, rgb(c['series-1']), 0.75), fails ? 1 : 0.72),
      1.2 + Math.sqrt(rate) * 0.26 + (fails ? 2 : 0),
      0.9,
      [
        [x0, 0, p.plan[1]],
        [x0 + out, 0, p.plan[1]],
        [x1 + (same ? out : -out), 0, q.plan[1]],
        [x1, 0, q.plan[1]],
      ],
      [from3, [from3[0], from3[1] - drop, from3[2]], [to3[0], to3[1] + drop, to3[2]], to3],
    );
  }
  const labels = NODES.map(([text, , rate, times, failed], i): BoxLabel => {
    const p = places[i] ?? { plan: [0, 0], stand: [0, 0, 0] };
    const s = state(i);
    const how = failed > 5 ? `, ${String(failed)} % failed` : `, ${String(times)} × usual`;
    return {
      id: i,
      text,
      ...(s === null ? {} : { sub: `${String(rate)}/s${how}` }),
      at: [p.plan[0], TALL, p.plan[1]],
      stand: [p.stand[0], p.stand[2] + TALL, p.stand[1]],
      keep: s !== null,
    };
  });
  return {
    id: 'map',
    spec: {
      kind: 'boxes',
      title: 'Who calls whom',
      pose: 'plan',
      heightOf: 'Each floor is one call further from the entry',
      labels,
      floors: TIERS.map((name, i) => ({ y: (3 - i) * FLOOR_UP, name })),
      moving: true,
      focus: null,
      span: { x0: -0.2, z0: -0.75, x1: 20.2, z1: 9.65 },
      corner: 7,
      ribbonsUnder: true,
      home: { yaw: -0.5, pitch: 0.36 },
    },
    frame: pile.frame(),
  };
}

const NX = 60;
const NZ = 24;
const WX = 15;
const WZ = 7.2;
const HIGH = 3.4;

/**
 * Requests by time and duration, long ones at the top of the plan. Standing, the long ones come to
 * the front: behind the tall everyday band nobody would see them.
 */
export function landscapeScene(theme: ThemeName): BoxSceneData {
  const c = colour[theme];
  const ground = rgb(c['surface-1']);
  const text = rgb(c.text);
  const ramp = ([1, 2, 3, 4, 5, 6, 7, 8, 9] as const).map((i) =>
    rgb(c[`ramp-${String(i) as '1'}`]),
  );
  const next = chance(1101);
  const count = (x: number, z: number): number => {
    const bell = (at: number, wide: number): number => Math.exp(-(((z - at) / wide) ** 2));
    const slow = x > 40 ? 0.42 * bell(4, 1.7) : 0;
    const v = (bell(17, 2.6) + 0.35 * bell(12, 2.2) + slow) * (0.75 + 0.5 * next());
    return v < 0.02 ? 0 : v;
  };
  const pile = new Pile();
  const dx = WX / NX;
  const dz = WZ / NZ;
  const chosen = (x: number, z: number): boolean => x > 40 && z < 8;
  const turned = (z: number, d = 0): number => WZ - z - d;
  for (let x = 0; x < NX; x++) {
    for (let z = 0; z < NZ; z++) {
      const v = count(x, z);
      if (v === 0) continue;
      const k = Math.min(7.99, Math.sqrt(v / 1.6) * 6.6 + (theme === 'dark' ? 0.6 : 0.2));
      const i = Math.floor(k);
      const full = mix(ramp[i] ?? text, ramp[i + 1] ?? text, k - i);
      const on = chosen(x, z);
      const at = [x * dx, z * dz, dx * 0.93, dz * 0.93, 0, 0.03 + (v / 1.6) * HIGH];
      pile.put(
        x * NZ + z,
        pack(on ? full : mix(ground, full, 0.55)),
        at,
        [at[0] ?? 0, turned(z * dz, dz * 0.93), ...at.slice(2)],
        on,
      );
    }
  }
  const labels: BoxLabel[] = [];
  const beside = { id: NO_BOX, keep: false } as const;
  ['10 s', '1 s', '100 ms', '10 ms', '1 ms'].forEach((name, i) => {
    const z = (WZ * i) / 4;
    pile.line(pack(text, 0.18), 1, [0, 0, z], [WX, 0, z], [0, 0, turned(z)], [WX, 0, turned(z)]);
    labels.push({
      ...beside,
      text: name,
      at: [-0.12, 0, z],
      stand: [-0.5, 0, turned(z)],
      align: 'end',
    });
  });
  for (let q = 0; q <= 6; q++) {
    const x = (WX * q) / 6;
    pile.line(pack(text, 0.12), 1, [x, 0, 0], [x, 0, WZ]);
    labels.push({
      ...beside,
      text: `${String(13 + Math.floor((q + 3) / 6))}:${String(((q + 3) % 6) * 10).padStart(2, '0')}`,
      at: [x, 0, WZ + 0.3],
    });
  }
  for (const n of [200, 400]) {
    const y = (n / 400) * HIGH;
    pile.line(pack(text, 0.14), 1, [0, y, 0], [0, y, WZ]);
    pile.line(pack(text, 0.18), 1, [0, y, 0], [WX, y, 0]);
  }
  const edge = pack(rgb(c.accent));
  const [a, b, d] = [41 * dx, WX, 8 * dz];
  const corners: readonly (readonly [number, number])[] = [
    [a, 0],
    [b, 0],
    [b, d],
    [a, d],
  ];
  corners.forEach(([x, z], i) => {
    const [x1, z1] = corners[(i + 1) % 4] ?? [x, z];
    pile.line(edge, 2, [x, 0.02, z], [x1, 0.02, z1], [x, 0.02, turned(z)], [x1, 0.02, turned(z1)]);
  });
  return {
    id: 'landscape',
    spec: {
      kind: 'boxes',
      title: 'Requests by duration',
      pose: 'plan',
      heightOf: 'Height: requests in a cell',
      labels,
      moving: false,
      focus: null,
      span: { x0: -1.2, z0: -0.4, x1: WX + 0.5, z1: WZ + 0.7 },
      corner: 2,
      home: { yaw: -0.38, pitch: 0.56 },
    },
    frame: pile.frame(),
  };
}

/** As many boxes and running ribbons as a scene may hold. */
export function mostScene(theme: ThemeName): BoxSceneData {
  const c = colour[theme];
  const next = chance(1102);
  const pile = new Pile();
  const cols = 125;
  const spot = (i: number): readonly [number, number] => [i % cols, Math.floor(i / cols)];
  const high = Array.from({ length: MAX_BOXES }, () => 0.2 + 5 * next() ** 3);
  const hues = (['series-1', 'series-2', 'series-3', 'series-4'] as const).map((s) => rgb(c[s]));
  high.forEach((h, i) => {
    const [x, z] = spot(i);
    const fill = mix(rgb(c['surface-2']), hues[z % 4] ?? rgb(c.text), 0.7);
    pile.put(i, pack(fill), [x, z, 0.8, 0.8, 0, h]);
  });
  for (let i = 0; i < MAX_RIBBONS; i++) {
    const a = Math.floor(next() * MAX_BOXES);
    const [x0, z0] = spot(a);
    const x1 = Math.min(cols - 1, Math.max(0, x0 + Math.round((next() - 0.5) * 30)));
    const z1 = Math.min(79, Math.max(0, z0 + Math.round((next() - 0.5) * 30)));
    const b = z1 * cols + x1;
    const [y0, y1] = [high[a] ?? 0, high[b] ?? 0];
    const top = Math.max(y0, y1) + 3;
    pile.tie([a, b], pack(rgb(c['series-1']), 0.6), 1.5, 0.9, [
      [x0 + 0.4, y0, z0 + 0.4],
      [x0 + 0.4, top, z0 + 0.4],
      [x1 + 0.4, top, z1 + 0.4],
      [x1 + 0.4, y1, z1 + 0.4],
    ]);
  }
  return {
    id: 'most',
    spec: {
      kind: 'boxes',
      title: 'As much as a scene holds',
      pose: 'plan',
      heightOf: 'Height: nothing, made up',
      labels: Array.from({ length: 40 }, (_, k): BoxLabel => {
        const i = k * 250 + 60;
        const [x, z] = spot(i);
        return {
          id: i,
          text: `box ${String(i)}`,
          at: [x + 0.4, high[i] ?? 0, z + 0.4],
          keep: false,
        };
      }),
      moving: true,
      focus: null,
      span: { x0: -1, z0: -1, x1: cols, z1: 81 },
    },
    frame: pile.frame(),
  };
}
