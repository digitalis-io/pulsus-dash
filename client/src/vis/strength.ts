/**
 * An amount as the strength of a colour: 33 steps from a pale end near the ground to the hue itself,
 * even in OKLab, each with the ink that can be read on it (4.5 : 1 at least). Colours of a middle
 * lightness take neither ink. A hue that comes through them steps over them: the steps before and
 * after are spread anew, so that they stay in order and all different.
 */
import { contrast } from '../engine/canvas2d/pieFace';
import type { ThemeName } from '../engine/api';
import { colour } from '../styles/tokens';
import { hexOfOklab, oklabOf } from './colourBy';

export interface Step {
  /** `#rrggbb`. */
  readonly fill: string;
  readonly ink: string;
}

/** The last step's number; there is one more of them. */
export const STRONGEST = 32;
/** How much of the hue is in the pale end. */
const PALE = 0.3;
/** WCAG 2.2 AA, small text. */
const READABLE = 4.5;
/** How finely a lightness is searched. */
const NUDGE = 0.002;

type Lab = readonly [L: number, a: number, b: number];

const INKS = [colour.dark.text, colour.light.text] as const;

const mix = (a: Lab, b: Lab, t: number): Lab => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** The theme's text or the other's, whichever can be read better. */
function stepOf(c: Lab, theme: ThemeName): Step {
  const fill = hexOfOklab(c);
  const other = theme === 'dark' ? 'light' : 'dark';
  const own = colour[theme].text;
  const far = colour[other].text;
  return { fill, ink: contrast(own, fill) >= contrast(far, fill) ? own : far };
}

const isReadable = (c: Lab): boolean => {
  const fill = hexOfOklab(c);
  return INKS.some((ink) => contrast(ink, fill) >= READABLE);
};

/** `c` lighter (1) or darker (-1) until an ink can be read on it. */
function moved(c: Lab, way: number): Lab {
  let to = c;
  while (!isReadable(to) && to[0] > 0 && to[0] < 1) to = [to[0] + way * NUDGE, to[1], to[2]];
  return to;
}

/**
 * `n` even steps from beside the gap to `end`, away from it (`way`). The first moves further from
 * the gap until all can be read: on the way to `end` a strong hue may come near the gap once more.
 */
function spread(beside: Lab, end: Lab, n: number, way: number): Lab[] {
  for (let from = moved(beside, way); ; from = [from[0] + way * NUDGE, from[1], from[2]]) {
    const steps = Array.from({ length: n }, (_, i) => mix(from, end, i / Math.max(1, n - 1)));
    if (steps.every(isReadable) || !(from[0] > 0 && from[0] < 1)) return steps;
  }
}

const apart = (a: Lab, b: Lab): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const ramps = new Map<string, readonly Step[]>();

/**
 * The steps of `hue` on `surface` (`#RRGGBB` both), palest first, for `text` of `theme` or its
 * opposite. The pale end has `pale` of the hue. The same array for the same colours.
 */
export function strengthRamp(
  theme: ThemeName,
  hue: string,
  surface: string,
  pale = PALE,
): readonly Step[] {
  const key = `${theme} ${hue} ${surface} ${String(pale)}`;
  const known = ramps.get(key);
  if (known !== undefined) return known;
  const strong: Lab = oklabOf(hue);
  const weak = mix(oklabOf(surface), strong, pale);
  const even = (i: number): Lab => mix(weak, strong, i / STRONGEST);
  const all = Array.from({ length: STRONGEST + 1 }, (_, i) => i);
  const between = all.filter((i) => !isReadable(even(i)));
  const [first] = between;
  const last = between.at(-1);
  let labs = all.map(even);
  if (first !== undefined && last !== undefined) {
    const way = strong[0] >= weak[0] ? 1 : -1;
    const start = moved(weak, -way);
    const end = moved(strong, way);
    const before = first === 0 ? start : even(first - 1);
    const after = last === STRONGEST ? end : even(last + 1);
    // As many steps on each side as keep them equally far apart; one at least.
    const under = apart(start, before);
    const share = under / Math.max(1e-9, under + apart(after, end));
    const n = 1 + Math.round((STRONGEST - 1) * share);
    labs = [
      ...spread(before, start, n, -way).reverse(),
      ...spread(after, end, STRONGEST + 1 - n, way),
    ];
  }
  const ramp = labs.map((c) => stepOf(c, theme));
  ramps.set(key, ramp);
  return ramp;
}
