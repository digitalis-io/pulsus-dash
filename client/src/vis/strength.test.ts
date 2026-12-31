/** `unit:strength`: the strength of a colour as an amount, and the ink on it. */
import { describe, expect, it } from 'vitest';
import { contrast } from '../engine/canvas2d/pieFace';
import { colour, seriesPalette } from '../styles/tokens';
import { oklabOf } from './colourBy';
import { STRONGEST, strengthRamp } from './strength';

const HUES = (['dark', 'light'] as const).flatMap((theme) =>
  (['surface-1', 'surface-2'] as const).flatMap((ground) =>
    [
      ...seriesPalette[theme],
      colour[theme]['text-muted'],
      colour[theme]['kind-indigo'],
      colour[theme]['kind-fuchsia'],
    ].map((hue) => ({ theme, ground, hue, surface: colour[theme][ground] })),
  ),
);

describe('unit:strength', () => {
  it.each(HUES)('$hue on $ground, $theme: ink is readable, steps in order', (c) => {
    const ramp = strengthRamp(c.theme, c.hue, c.surface);
    expect(ramp).toHaveLength(STRONGEST + 1);
    for (const { fill, ink } of ramp) {
      expect([colour.dark.text, colour.light.text]).toContain(ink);
      expect(contrast(ink, fill)).toBeGreaterThanOrEqual(4.5);
    }
    const lights = ramp.map((s) => oklabOf(s.fill)[0]);
    const way = Math.sign((lights.at(-1) ?? 0) - (lights[0] ?? 0));
    for (let i = 1; i < lights.length; i++)
      expect(((lights[i] ?? 0) - (lights[i - 1] ?? 0)) * way).toBeGreaterThan(0);
    expect(new Set(ramp.map((s) => s.fill)).size).toBe(STRONGEST + 1);
  });

  it('ends in the hue itself where a name can be read on it', () => {
    expect(strengthRamp('dark', '#FF8364', '#15171C').at(-1)?.fill).toBe('#ff8364');
    expect(strengthRamp('light', '#CB4028', '#FFFFFF').at(-1)?.ink).toBe(colour.dark.text);
  });

  it('is pale near the ground, and as pale as it is told', () => {
    const far = (hex: string, from: string): number =>
      Math.hypot(...oklabOf(hex).map((v, i) => v - (oklabOf(from)[i] ?? 0)));
    const part = (pale?: number): number =>
      far(strengthRamp('dark', '#00B0FF', '#15171C', pale)[0]?.fill ?? '', '#15171C') /
      far('#00B0FF', '#15171C');
    expect(part()).toBeCloseTo(0.3, 1);
    expect(part(0)).toBeCloseTo(0, 1);
  });

  it('is one array for one hue', () => {
    expect(strengthRamp('dark', '#00B0FF', '#15171C')).toBe(
      strengthRamp('dark', '#00B0FF', '#15171C'),
    );
  });
});
