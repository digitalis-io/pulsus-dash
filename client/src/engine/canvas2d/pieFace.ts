/**
 * The lit face of a pie's part (T22 §4.2): its colour running from a lighter corner to a deeper one,
 * and the ink of the label on it. A label always has 4.5 : 1: where the light or the shade would
 * take that away, the face keeps one colour under the label and the light stays beside it. Pure.
 */
import { darken, lighten } from './barFill';

/** The contrast a label needs (WCAG 2.2 AA, small text). */
const MIN_CONTRAST = 4.5;

const channels = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
];

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The WCAG contrast ratio of two `#RRGGBB` colours. */
export function contrast(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** `top` at the alpha `a` over `ground`, as one opaque `#RRGGBB`. */
export function blend(top: string, ground: string, a: number): string {
  const under = channels(ground);
  return `#${channels(top)
    .map((v, i) =>
      Math.round(v * a + (under[i] ?? 0) * (1 - a))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`.toUpperCase();
}

export interface Face {
  /** The label's colour. */
  readonly ink: string;
  /** The gradient's stops along the light. */
  readonly stops: readonly (readonly [number, string])[];
}

/**
 * The face of `colour`, `light` lighter where the light comes from (0) and `deep` deeper at the far
 * end (1), and the ink of a label over `span` of that way (null: no label). `inks[0]` is taken
 * while it has the contrast on the colour, else the better one; a colour that gives neither enough is
 * shaded away from the ink, by no more than it takes.
 */
export function litFace(
  colour: string,
  light: number,
  deep: number,
  inks: readonly [string, string],
  span: readonly [number, number] | null,
): Face {
  const lit = lighten(colour, light);
  const far = darken(colour, deep);
  const [first, second] = inks;
  const ink =
    contrast(first, colour) >= MIN_CONTRAST || contrast(first, colour) >= contrast(second, colour)
      ? first
      : second;
  let mid = colour;
  if (span !== null) {
    const shade = luminance(ink) > luminance(colour) ? darken : lighten;
    for (let k = 0.02; contrast(ink, mid) < MIN_CONTRAST && k < 1; k += 0.02) {
      mid = shade(colour, k);
    }
  }
  const plain: Face['stops'] = [
    [0, lit],
    [0.5, mid],
    [1, far],
  ];
  if (span === null) return { ink, stops: plain };
  const [from, to] = [Math.min(1, Math.max(0, span[0])), Math.min(1, Math.max(0, span[1]))];
  const at = (t: number): string =>
    t < 0.5 ? blend(mid, lit, t / 0.5) : blend(far, mid, (t - 0.5) / 0.5);
  if (contrast(ink, at(from)) >= MIN_CONTRAST && contrast(ink, at(to)) >= MIN_CONTRAST) {
    return { ink, stops: plain };
  }
  return {
    ink,
    stops: [
      [0, lit],
      [Math.min(0.5, from), mid],
      [Math.max(0.5, to), mid],
      [1, far],
    ],
  };
}
