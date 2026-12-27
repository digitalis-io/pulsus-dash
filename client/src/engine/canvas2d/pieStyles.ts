/**
 * The four looks of a pie and a donut (T22 §4.2, T22-001; owner decision 2026-12-27), each on
 * `pieLayout`'s shapes: `clean`, flat parts with fine gaps; `dial`, a thin bright ring whose light
 * falls inward, in a scale of a hundred marks; `raised`, one ring standing on one shadow, each part's edge
 * in its own deep colour; and `3d`, a solid ring seen from above, one height all round. A full pie
 * is the same thing without the hole. Edges are crisp; a gap or seam is never wider than a third of
 * a tiny part beside it. Everything is in the parts' own colours, so they match the legend.
 */
import { darken, isLight, lighten } from './barFill';
import type { Ctx2D } from './ctx';
import { withAlpha, type ThemeColours } from './palette';
import { litFace, type Face } from './pieFace';
import { dialScale, pieLayout, RAISED, raisedScale, type PieLayout, type Wedge } from './pieLayout';
import type { CategoryRow } from '../../data/frames';
import type { PieStyle } from '../api';

/** How far each style lightens and deepens a part along its light (`litFace`). */
export const LIGHT = {
  clean: { light: 0.1, deep: 0.12 },
  raised: { light: 0.22, deep: 0.14 },
  '3d': { light: 0.26, deep: 0.08 },
} as const;

/** One drawn part: its colour (toward the ground when dimmed), its face and its pattern. */
export interface Part {
  readonly w: Wedge;
  readonly colour: string;
  readonly face: Face;
  readonly pattern: CanvasPattern | null;
}

export interface PieDraw {
  readonly ctx: Ctx2D;
  readonly l: PieLayout;
  readonly parts: readonly Part[];
  readonly colours: ThemeColours;
  /** Device px per CSS px: a canvas shadow takes no transform. */
  readonly dpr: number;
}

/** The line of light of a style's face, about the pie's centre: from the lit corner to the deep one. */
export function lightAxis(l: PieLayout): readonly [number, number, number, number] {
  const { r } = l;
  switch (l.style) {
    case 'raised':
      return [-r * 0.8, -r, r * 0.8, r];
    case '3d':
      return [-r, -r, r * 0.7, r];
    default:
      return [0, -r, 0, r];
  }
}

const TAU = 2 * Math.PI;
const span = (w: Wedge): number => w.a1 - w.a0;

/** `want` px, at most a third of the arc at `rad` of the thinner of `a` and `b`. */
function gapOf(want: number, rad: number, a: Wedge, b: Wedge = a): number {
  return Math.min(want, (Math.min(span(a), span(b)) * rad) / 3);
}

/**
 * The path of a part about the centre between the radii `n` and `r`, its two sides `inset` px (the same all
 * the way) inside its angles; without a hole its tip stands as far from the centre as that takes.
 */
function partPath(ctx: Ctx2D, w: Wedge, n: number, r: number, inset = 0): void {
  const half = span(w) / 2;
  const at = (rad: number): number => Math.min(inset / Math.max(rad, 1), half * 0.9);
  const outer = at(r);
  ctx.beginPath();
  if (n <= 0 && span(w) < TAU - 1e-9) {
    const mid = (w.a0 + w.a1) / 2;
    const tip = Math.min(
      inset / Math.max(Math.sin(half), 0.05),
      half < Math.PI / 2 ? r / 2 : 2 * inset,
    );
    ctx.moveTo(Math.cos(mid) * tip, Math.sin(mid) * tip);
  }
  ctx.arc(0, 0, r, w.a0 + outer, w.a1 - outer);
  if (n > 0) ctx.arc(0, 0, n, w.a1 - at(n), w.a0 + at(n), true);
  ctx.closePath();
}

function fillPart(ctx: Ctx2D, fill: string | CanvasGradient, pattern: CanvasPattern | null): void {
  ctx.fillStyle = fill;
  ctx.fill();
  if (pattern === null) return;
  ctx.fillStyle = pattern;
  ctx.fill();
}

function gradient(
  ctx: Ctx2D,
  axis: readonly [number, number, number, number],
  stops: Face['stops'],
): CanvasGradient {
  const g = ctx.createLinearGradient(...axis);
  for (const [at, c] of stops) g.addColorStop(at, c);
  return g;
}

/** The seams of a closed ring: fine lines of the panel's ground across its top. */
function seams({ ctx, l, parts, colours }: PieDraw): void {
  if (parts.length < 2) return;
  const want = l.r >= 48 ? 1.5 : 1;
  ctx.strokeStyle = colours.background;
  parts.forEach(({ w }, i) => {
    const before = parts.at(i - 1)?.w ?? w;
    ctx.lineWidth = gapOf(want, (l.r + l.inner) / 2, before, w);
    const [x, y] = [Math.cos(w.a0), Math.sin(w.a0) * l.squash];
    ctx.beginPath();
    ctx.moveTo(x * l.inner, y * l.inner);
    ctx.lineTo(x * l.r, y * l.r);
    ctx.stroke();
  });
}

function clean({ ctx, l, parts }: PieDraw): void {
  const axis = lightAxis(l);
  const want = Math.min(3, Math.max(1, l.r * 0.025));
  for (const { w, face, pattern } of parts) {
    const gap = parts.length < 2 ? 0 : gapOf(want, l.r, w);
    // The corners take a little of their edge, where the part has room for it.
    const round = gap === want && l.r >= 48 && span(w) * Math.max(l.inner, l.r / 3) > 14 ? 2 : 0;
    const n = l.inner > 0 ? l.inner + round : 0;
    partPath(ctx, w, n, l.r - round, gap / 2 + round);
    const g = gradient(ctx, axis, face.stops);
    if (round > 0) {
      ctx.strokeStyle = g;
      ctx.lineWidth = 2 * round;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
    fillPart(ctx, g, pattern);
  }
}

/** A dial's light: the alpha of a part's colour from its inner edge (0) to the ring (1). */
export function dialLight(l: PieLayout, light: boolean): readonly (readonly [number, number])[] {
  // A full pie's light reaches the centre.
  const full = l.inner > 0 ? 0 : 0.06;
  return light
    ? [
        [0, full],
        [0.55, 0.09 + full],
        [1, 0.32],
      ]
    : [
        [0, full],
        [0.55, 0.12 + full],
        [1, 0.46],
      ];
}

/** The radius a dial's light starts from, and the ring's two edges. */
export function dialRadii(l: PieLayout): { from: number; to: number; ring: number } {
  // At least 3 px of ring on a small dial.
  const ring = Math.min(l.r * 0.935, l.r - 3);
  return { from: l.inner, to: Math.max(l.inner, ring - Math.min(1, l.r * 0.01)), ring };
}

function dial({ ctx, l, parts, colours, dpr }: PieDraw): void {
  const light = isLight(colours.background);
  const { from, to, ring } = dialRadii(l);
  if (dialScale(l)) {
    ctx.strokeStyle = colours.axisText;
    ctx.lineWidth = 1;
    for (let i = 0; i < 100; i++) {
      const a = (i / 100) * TAU - Math.PI / 2;
      const [long, alpha] = i % 25 === 0 ? [7.2, 0.9] : i % 5 === 0 ? [4.8, 0.55] : [2.4, 0.28];
      const [x, y] = [Math.cos(a), Math.sin(a)];
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.moveTo(x * (l.r + 4), y * (l.r + 4));
      ctx.lineTo(x * (l.r + 4 + long), y * (l.r + 4 + long));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
  for (const { w, colour, pattern } of parts) {
    const gap = parts.length < 2 ? 0 : gapOf(l.r >= 48 ? 1.5 : 1, l.r, w);
    const g = ctx.createRadialGradient(0, 0, from, 0, 0, to);
    for (const [at, a] of dialLight(l, light)) g.addColorStop(at, withAlpha(colour, a));
    partPath(ctx, w, from, to, gap / 2);
    fillPart(ctx, g, pattern);
    ctx.save();
    if (!light) {
      ctx.shadowColor = withAlpha(colour, 0.75);
      ctx.shadowBlur = 5 * dpr;
    }
    partPath(ctx, w, ring, l.r, gap / 2);
    ctx.fillStyle = light ? colour : lighten(colour, 0.12);
    ctx.fill();
    ctx.restore();
  }
}

/** One shadow under the whole ring, `drop` px below what casts it. */
function castShadow(
  { ctx, colours, dpr }: PieDraw,
  blur: number,
  drop: number,
  alpha: number,
): void {
  const light = isLight(colours.background);
  ctx.shadowColor = light
    ? withAlpha(colours.text, alpha)
    : withAlpha(darken(colours.text, 1), 0.85);
  ctx.shadowBlur = blur * dpr;
  ctx.shadowOffsetY = drop * dpr;
  ctx.fillStyle = darken(colours.background, light ? 0.18 : 0.4);
  ctx.fill();
}

function raised(d: PieDraw): void {
  const { ctx, l, parts } = d;
  const { r, inner: n } = l;
  const s = raisedScale(r);
  const edge = RAISED.edge * s;
  ctx.save();
  ctx.translate(0, edge);
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, TAU);
  if (n > 0) ctx.arc(0, 0, n, TAU, 0, true);
  ctx.closePath();
  castShadow(d, RAISED.blur * s, RAISED.drop * s, 0.31);
  ctx.restore();
  // The body: one closed ring from its foot up, each part's edge in its own deep colour.
  const layers = Math.max(1, Math.ceil(edge * 2));
  for (let k = 0; k < layers; k++) {
    ctx.save();
    ctx.translate(0, edge * (1 - k / layers));
    for (const { w, colour } of parts) {
      partPath(ctx, w, n, r);
      ctx.fillStyle = darken(colour, 0.52 - (0.14 * k) / layers);
      ctx.fill();
    }
    ctx.restore();
  }
  const axis = lightAxis(l);
  for (const { w, face, pattern } of parts) {
    partPath(ctx, w, n, r);
    fillPart(ctx, gradient(ctx, axis, face.stops), pattern);
  }
  // The light on the rim runs round the whole ring: on the outer edge at the upper left, on the
  // hole's at the lower right.
  const white = lighten(d.colours.background, 1);
  ctx.lineWidth = 1.2;
  const rims: [number, number, number][] = [[r - 0.7, 0.63, 0]];
  if (n > 0) rims.push([n + 0.7, 0, 0.5]);
  for (const [o, first, last] of rims) {
    if (o <= 0) continue;
    const c = o * 0.7;
    ctx.strokeStyle = gradient(
      ctx,
      [-c, -c, c, c],
      [
        [0.1, withAlpha(white, first)],
        [0.9, withAlpha(white, last)],
      ],
    );
    ctx.beginPath();
    ctx.arc(0, 0, o, 0, TAU);
    ctx.stroke();
  }
  seams(d);
}

/** The band of an upright wall from `a` to `b` on the ellipse of radius `rad`. */
function wallPath(ctx: Ctx2D, l: PieLayout, rad: number, a: number, b: number): void {
  ctx.beginPath();
  ctx.ellipse(0, 0, rad, rad * l.squash, 0, a, b);
  ctx.ellipse(0, l.depth, rad, rad * l.squash, 0, b, a, true);
  ctx.closePath();
}

/** Fills a wall, a hair over its sides, so no ground shows between two parts. */
function fillWall(ctx: Ctx2D, g: CanvasGradient): void {
  ctx.fillStyle = g;
  ctx.fill();
  ctx.strokeStyle = g;
  ctx.lineWidth = 0.6;
  ctx.stroke();
}

function solid(d: PieDraw): void {
  const { ctx, l, parts, colours } = d;
  const { r, inner: n, squash: k, depth: H } = l;
  const light = isLight(colours.background);
  const black = darken(colours.text, 1);
  // The shadow: narrower than the ring by its own blur, so the cell never cuts it.
  const blur = Math.min(20, r * 0.17);
  ctx.save();
  ctx.scale(1, k);
  ctx.beginPath();
  ctx.arc(0, 0.08 * r, Math.max(0, Math.min(r * 0.99, l.cx - blur)), 0, TAU);
  castShadow(d, blur, H + blur * 0.3, 0.35);
  ctx.restore();
  // The outer wall: the front half, each part in its own colour, deeper toward its foot.
  for (const { w, colour } of parts) {
    const [a, b] = [Math.max(w.a0, 0), Math.min(w.a1, Math.PI)];
    if (b <= a) continue;
    wallPath(ctx, l, r, a, b);
    fillWall(
      ctx,
      gradient(
        ctx,
        [-r, 0, r, 0],
        [
          [0, darken(colour, 0.42)],
          [0.3, darken(colour, 0.16)],
          [0.62, darken(colour, 0.34)],
          [1, darken(colour, 0.58)],
        ],
      ),
    );
  }
  wallPath(ctx, l, r, 0, Math.PI);
  ctx.fillStyle = gradient(
    ctx,
    [0, r * k * 0.2, 0, r * k + H],
    [
      [0, withAlpha(black, 0)],
      [1, withAlpha(black, light ? 0.2 : 0.47)],
    ],
  );
  ctx.fill();
  if (n > 0) {
    // Through the hole: the floor, then the far inner wall.
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(0, 0, n, n * k, 0, 0, TAU);
    ctx.clip();
    ctx.fillStyle = colours.background;
    ctx.fillRect(-r, -r, 2 * r, 2 * r);
    for (const { w, colour } of parts) {
      for (const [lo, hi] of [
        [-Math.PI / 2, 0],
        [Math.PI, 1.5 * Math.PI],
      ] as const) {
        const [a, b] = [Math.max(w.a0, lo), Math.min(w.a1, hi)];
        if (b <= a) continue;
        wallPath(ctx, l, n, a, b);
        fillWall(
          ctx,
          gradient(
            ctx,
            [0, -n * k, 0, H * 0.4],
            [
              [0, darken(colour, 0.42)],
              [1, darken(colour, 0.68)],
            ],
          ),
        );
      }
    }
    ctx.restore();
  }
  // The top.
  const axis = lightAxis(l);
  ctx.save();
  ctx.scale(1, k);
  for (const { w, face, pattern } of parts) {
    partPath(ctx, w, n, r);
    fillPart(ctx, gradient(ctx, axis, face.stops), pattern);
  }
  ctx.restore();
  seams(d);
  // A fine lit edge along the front of the top.
  if (r < 8) return;
  ctx.strokeStyle = withAlpha(lighten(colours.background, 1), 0.4);
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.ellipse(0, -0.4, r - 0.6, (r - 0.6) * k, 0, 0.12, Math.PI - 0.12);
  ctx.stroke();
}

/** Draws the parts in the layout's style, about its centre. */
export function drawStyle(d: PieDraw): void {
  const { ctx, l } = d;
  ctx.save();
  ctx.translate(l.cx, l.cy);
  switch (l.style) {
    case 'clean':
      clean(d);
      break;
    case 'dial':
      dial(d);
      break;
    case 'raised':
      raised(d);
      break;
    case '3d':
      solid(d);
      break;
  }
  ctx.restore();
}

/** The preview's parts: a pie of three. */
const PREVIEW: readonly CategoryRow[] = [45, 33, 22].map((value, i) => ({
  key: String(i).padStart(16, '0'),
  labels: {},
  name: '',
  value,
  state: null,
  baseline: null,
  anomaly: null,
  members: null,
}));
/** The size a preview is laid out at, so it shows what a panel's pie has (a dial's scale). */
const PREVIEW_PX = 148;

/** Draws a small pie of `style` without text, `px` CSS px square: the editor's preview of it. */
export function drawPreview(
  ctx: Ctx2D,
  colours: ThemeColours,
  o: {
    readonly style: PieStyle;
    readonly donut: boolean;
    readonly px: number;
    readonly dpr: number;
  },
): void {
  const scale = (o.px / PREVIEW_PX) * o.dpr;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, o.px * o.dpr, o.px * o.dpr);
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  const l = pieLayout(PREVIEW, PREVIEW_PX, PREVIEW_PX, o.donut, o.style);
  const lit = l.style === 'dial' ? LIGHT.clean : LIGHT[l.style];
  const parts = l.wedges.map((w, i): Part => {
    const colour = colours.series[[0, 6, 4][i] ?? 0] ?? colours.text;
    const face = litFace(colour, lit.light, lit.deep, [colours.textOnTint, colours.text], null);
    return { w, colour, face, pattern: null };
  });
  drawStyle({ ctx, l, parts, colours, dpr: scale });
}
