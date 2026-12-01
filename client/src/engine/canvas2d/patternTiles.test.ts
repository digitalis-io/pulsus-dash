// `unit:pattern-tiles` (T21-003 as amended 2026-11-30): identity patterns only under the
// preference; the no-data hatch always, subtle (half ink alpha, finer strokes).
import { describe, expect, it } from 'vitest';
import { recordingContext, type RecordingContext } from '../../test/recordingContext';
import { CATEGORY_PATTERNS, NO_DATA_PATTERN, OTHER_PATTERN, isIdentityPattern } from '../patterns';
import { HATCH_ALPHA, HATCH_WIDTH, patternTiles } from './patternTiles';

function setup(on: boolean) {
  const tileCtx: RecordingContext[] = [];
  const tiles = patternTiles(
    () => document.createElement('canvas'),
    () => {
      const r = recordingContext();
      tileCtx.push(r);
      return r;
    },
    () => on,
  );
  return { tiles, tileCtx, ctx: recordingContext() };
}

describe('unit:pattern-tiles', () => {
  it('names the identity patterns: the categories and other, not solid or the hatch', () => {
    for (const p of CATEGORY_PATTERNS) expect(isIdentityPattern(p)).toBe(true);
    expect(isIdentityPattern(OTHER_PATTERN)).toBe(true);
    expect(isIdentityPattern(NO_DATA_PATTERN)).toBe(false);
    expect(isIdentityPattern('solid')).toBe(false);
  });

  it('off (the default): no tile for any category pattern or the grid', () => {
    const { tiles, ctx } = setup(false);
    for (const p of [...CATEGORY_PATTERNS, OTHER_PATTERN])
      expect(tiles.get(ctx, p, '#000', 1)).toBeNull();
    expect(ctx.calls('createPattern')).toEqual([]);
  });

  it('on: today’s category patterns return', () => {
    const { tiles, ctx } = setup(true);
    for (const p of [...CATEGORY_PATTERNS, OTHER_PATTERN])
      expect(tiles.get(ctx, p, '#000', 1)).not.toBeNull();
  });

  it('the no-data hatch is drawn either way, at half alpha in finer strokes', () => {
    const { tiles, ctx, tileCtx } = setup(false);
    expect(tiles.get(ctx, NO_DATA_PATTERN, '#000', 1)).not.toBeNull();
    const t = tileCtx[0] as unknown as { globalAlpha: number; lineWidth: number };
    expect(HATCH_ALPHA).toBe(0.5);
    expect(HATCH_WIDTH).toBeLessThan(1);
    expect(t.globalAlpha).toBe(HATCH_ALPHA);
    expect(t.lineWidth).toBe(HATCH_WIDTH);
  });
});
