/**
 * `fillTabular`: a number drawn with tabular figures, so a counting stat keeps its width. Each digit
 * takes the widest digit's cell, centred in it; the other characters keep their own width.
 */
import { describe, expect, it } from 'vitest';
import { recordingContext } from '../../test/recordingContext';
import { fillTabular } from './tabular';

/** A recorder whose `1` is 3 px wide and every other character 7 px. */
function narrowOne() {
  const ctx = recordingContext();
  ctx.measureText = (s: string): TextMetrics =>
    ({ width: 7 * s.length - 4 * (s.match(/1/g)?.length ?? 0) }) as TextMetrics;
  return ctx;
}

describe('tabular figures', () => {
  it('digit cells', () => {
    const ctx = narrowOne();
    fillTabular(ctx, '11.7 ms', 10, 20);
    const calls = ctx.calls('fillText').map((o) => o.args);
    // `1` centred in a 7 px cell (2 px in), the separator and the unit at their own widths.
    expect(calls).toEqual([
      ['1', 12, 20],
      ['1', 19, 20],
      ['.', 24, 20],
      ['7', 31, 20],
      [' ms', 38, 20],
    ]);
  });

  it('digit width kept', () => {
    // The same advance for `111` and `777`: a counting number does not change width.
    const a = narrowOne();
    fillTabular(a, '111 s', 0, 0);
    const b = narrowOne();
    fillTabular(b, '777 s', 0, 0);
    const unitX = (ctx: ReturnType<typeof narrowOne>) =>
      ctx.calls('fillText').find((o) => o.args[0] === ' s')?.args[1];
    expect(unitX(a)).toBe(21);
    expect(unitX(b)).toBe(21);
  });

  it('text without digits', () => {
    const ctx = narrowOne();
    fillTabular(ctx, '—', 12, 28);
    expect(ctx.calls('fillText').map((o) => o.args)).toEqual([['—', 12, 28]]);
  });
});
