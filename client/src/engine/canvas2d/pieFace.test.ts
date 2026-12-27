/** `unit:pie-face` (T22 §4.2, T02): a wedge's lit colours, and its label's 4.5 : 1 on them. */
import { describe, expect, it } from 'vitest';
import { darken, lighten } from './barFill';
import { themeColours } from './palette';
import { blend, contrast, litFace } from './pieFace';

/** The colour of `stops` at `t`. */
function at(stops: readonly (readonly [number, string])[], t: number): string {
  let a = stops[0] ?? [0, ''];
  for (const b of stops) {
    if (b[0] >= t) return b[0] === a[0] ? b[1] : blend(b[1], a[1], (t - a[0]) / (b[0] - a[0]));
    a = b;
  }
  return a[1];
}

describe('unit:pie-face', () => {
  it('contrast is the WCAG ratio; blend lays a colour over its ground', () => {
    expect(contrast('#FFFFFF', '#000000')).toBeCloseTo(21);
    expect(contrast('#777777', '#777777')).toBeCloseTo(1);
    expect(blend('#FFFFFF', '#000000', 0.5)).toBe('#808080');
  });

  it('without a label the light runs from the lit corner to the deep one through the colour', () => {
    const f = litFace('#808080', 0.2, 0.1, ['#000000', '#FFFFFF'], null);
    expect(f.stops).toEqual([
      [0, lighten('#808080', 0.2)],
      [0.5, '#808080'],
      [1, darken('#808080', 0.1)],
    ]);
  });

  it('a label has 4.5 : 1 on every colour of both themes, wherever it lies in the light', () => {
    for (const theme of ['dark', 'light'] as const) {
      const c = themeColours(theme);
      const all = [...c.series, c.categoryOther, ...Object.values(c.state)];
      const dimmed = all.map((x) => blend(x, c.background, c.dimmed));
      for (const colour of [...all, ...dimmed]) {
        for (const from of [0.05, 0.2, 0.4, 0.6, 0.75]) {
          const f = litFace(colour, 0.26, 0.16, [c.textOnTint, c.text], [from, from + 0.2]);
          for (let t = from; t <= from + 0.2; t += 0.02) {
            expect(
              contrast(f.ink, at(f.stops, t)),
              `${theme} ${colour} ${String(t)}`,
            ).toBeGreaterThan(4.49);
          }
        }
      }
    }
  });

  it('a series label keeps the ink of a tint', () => {
    for (const theme of ['dark', 'light'] as const) {
      const c = themeColours(theme);
      for (const s of c.series) {
        expect(litFace(s, 0.26, 0.16, [c.textOnTint, c.text], [0.3, 0.5]).ink).toBe(c.textOnTint);
      }
    }
  });
});
