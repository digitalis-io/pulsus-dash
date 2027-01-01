/** The lines of the map on a 2D canvas: thicker is more calls, those that fail in the colour of failures, each with the way it goes. */
import type { ThemeName } from '../../../engine/api';
import { colour } from '../../../styles/tokens';
import { pointAt, type Curve } from './curves';

export interface DrawnLine {
  readonly from: string;
  readonly to: string;
  readonly curve: Curve;
  readonly px: number;
  readonly isBad: boolean;
}

/** `dim`: something else is looked at; `lit`: this is, and its calls run along it. */
export type LineState = 'plain' | 'dim' | 'lit';

const ALPHA = { plain: 0.5, dim: 0.1, lit: 0.55 };
/** How much stronger one that fails is. */
const BAD = 0.35;
const DASH = [9, 15];
export const DASH_LENGTH = 24;
const HEAD = 5;

function along(g: CanvasRenderingContext2D, c: Curve): void {
  g.beginPath();
  g.moveTo(c[0], c[1]);
  g.bezierCurveTo(c[2], c[3], c[4], c[5], c[6], c[7]);
  g.stroke();
}

/** The point of an arrow where the line ends. */
function head(g: CanvasRenderingContext2D, c: Curve, px: number): void {
  const [x, y] = pointAt(c, 0.94);
  const a = Math.atan2(c[7] - y, c[6] - x);
  const size = HEAD + px * 0.7;
  g.beginPath();
  g.moveTo(c[6], c[7]);
  for (const side of [-1, 1])
    g.lineTo(c[6] - size * Math.cos(a + side * 0.48), c[7] - size * Math.sin(a + side * 0.48));
  g.closePath();
  g.fill();
}

/** `phase`: how far the dashes have run, px. */
export function paintLines(
  g: CanvasRenderingContext2D,
  lines: readonly DrawnLine[],
  stateOf: (l: DrawnLine) => LineState,
  theme: ThemeName,
  phase: number,
): void {
  const c = colour[theme];
  // What is looked at lies over the rest.
  for (const state of ['dim', 'plain', 'lit'] as const)
    for (const l of lines) {
      if (stateOf(l) !== state) continue;
      const hue = l.isBad ? c.failing : c['series-1'];
      const alpha = Math.min(1, ALPHA[state] + (l.isBad && state !== 'dim' ? BAD : 0));
      const px = l.px + (l.isBad ? 1 : 0);
      g.strokeStyle = hue;
      g.fillStyle = hue;
      g.globalAlpha = alpha;
      g.lineWidth = px;
      g.setLineDash([]);
      along(g, l.curve);
      g.globalAlpha = state === 'dim' ? alpha : Math.min(1, alpha + 0.3);
      head(g, l.curve, px);
      if (state !== 'lit') continue;
      g.globalAlpha = 1;
      g.setLineDash(DASH);
      g.lineDashOffset = -phase;
      along(g, l.curve);
    }
  g.setLineDash([]);
  g.globalAlpha = 1;
}
