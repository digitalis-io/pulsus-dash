/** `unit:box-text`: names cut to the room of their box. */
import { beforeEach, describe, expect, it } from 'vitest';
import { boxText, forgetWidths } from './boxText';

/** 7 px a character; counts what is measured. */
function pen() {
  const got = { measured: 0 };
  const g = {
    font: '',
    measureText: (t: string) => {
      got.measured++;
      return { width: Array.from(t).length * 7 };
    },
  } as unknown as CanvasRenderingContext2D;
  return { g, got };
}
const FONT = '500 12px sans-serif';

beforeEach(forgetWidths);

describe('unit:box-text', () => {
  it('leaves a name that fits, and sets the font', () => {
    const { g } = pen();
    expect(boxText(g, 'matchRule', FONT, 63)).toEqual({
      text: 'matchRule',
      width: 63,
      whole: true,
    });
    expect(g.font).toBe(FONT);
  });

  it('cuts it with "…" to the most that fits', () => {
    const { g } = pen();
    expect(boxText(g, 'matchRule', FONT, 62)).toEqual({
      text: 'matchRu…',
      width: 56,
      whole: false,
    });
  });

  it('writes nothing under two characters, and never half of one', () => {
    const { g } = pen();
    expect(boxText(g, 'matchRule', FONT, 20).text).toBe('');
    expect(boxText(g, '👍👍👍👍', FONT, 21).text).toBe('👍👍…');
    expect(boxText(g, 'ab', FONT, 5).text).toBe('');
    expect(boxText(g, '', FONT, 5).text).toBe('');
  });

  it('measures nothing twice while the room changes', () => {
    const { g, got } = pen();
    for (let room = 10; room < 100; room++) boxText(g, 'regexp.MustCompile', FONT, room);
    const { measured } = got;
    expect(measured).toBeLessThanOrEqual(18);
    const cut = boxText(g, 'regexp.MustCompile', FONT, 60);
    expect(boxText(g, 'regexp.MustCompile', FONT, 61)).toBe(cut);
    expect(got.measured).toBe(measured);
    boxText(g, 'regexp.MustCompile', '700 12px sans-serif', 500);
    expect(got.measured).toBe(measured + 1);
  });

  it('keeps the last 2,000 names, until the fonts change', () => {
    const { g, got } = pen();
    for (let i = 0; i < 2000; i++) boxText(g, `f${String(i)}`, FONT, 99);
    boxText(g, 'f0', FONT, 99);
    boxText(g, 'one more', FONT, 99);
    expect(got.measured).toBe(2001);
    boxText(g, 'f0', FONT, 99);
    expect(got.measured).toBe(2001);
    boxText(g, 'f1', FONT, 99);
    expect(got.measured).toBe(2002);
    forgetWidths();
    boxText(g, 'f0', FONT, 99);
    expect(got.measured).toBe(2003);
  });
});
