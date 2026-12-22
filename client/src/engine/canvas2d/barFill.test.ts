// unit:groove-fill (T22-001, VL-004): a track's groove, the inverse of the bar that lies in it.
import { describe, expect, it } from 'vitest';
import { recordingContext } from '../../test/recordingContext';
import { colour } from '../../styles/tokens';
import { grooveFill } from './barFill';

type Stop = readonly [number, string];

function groove(theme: 'dark' | 'light', horizontal: boolean): { line: unknown[]; stops: Stop[] } {
  const ctx = recordingContext();
  const c = { background: colour[theme]['surface-1'], text: colour[theme].text };
  ctx.fillStyle = grooveFill(ctx, c, 10, 20, 200, 12, horizontal);
  ctx.beginPath();
  ctx.rect(10, 20, 200, 12);
  ctx.fill();
  return {
    line: [...(ctx.calls('createLinearGradient')[0]?.args ?? [])],
    stops: [...(ctx.calls('fill')[0]?.stops ?? [])],
  };
}
const alpha = (s: Stop | undefined): number => parseInt((s?.[1] ?? '').slice(7), 16) / 255;

describe('unit:groove-fill', () => {
  it('runs across the track: down a horizontal one, along x in a vertical one', () => {
    expect(groove('dark', true).line).toEqual([0, 20, 0, 32]);
    expect(groove('dark', false).line).toEqual([10, 0, 210, 0]);
  });

  it('is dark along the first edge, clear in the middle and lit in the text colour along the last', () => {
    for (const theme of ['dark', 'light'] as const) {
      const { stops } = groove(theme, true);
      expect(stops.map(([at]) => at)).toEqual([0, 0.45, 1]);
      expect(stops[0]?.[1].slice(0, 7)).toBe('#000000');
      expect(alpha(stops[1])).toBe(0);
      expect(stops[2]?.[1].slice(0, 7)).toBe(colour[theme].text.toUpperCase());
      expect(alpha(stops[2])).toBeGreaterThan(0);
    }
  });

  it('shades far less on a light ground, where shade reads as ink', () => {
    expect(alpha(groove('dark', true).stops[0])).toBeCloseTo(0.42, 2);
    expect(alpha(groove('light', true).stops[0])).toBeCloseTo(0.12, 2);
  });
});
