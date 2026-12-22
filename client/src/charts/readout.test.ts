import { describe, expect, it } from 'vitest';
import { type Box, placeReadout, type ReadoutInput } from './readout';

const VIEW = { width: 1200, height: 800 };
const CARD = { width: 200, height: 100 };
const GAP = 8;

function input(panel: Box, over: Partial<ReadoutInput> = {}): ReadoutInput {
  return {
    panel,
    plot: { x: panel.x + 40, y: panel.y + 40, width: panel.width - 50, height: panel.height - 70 },
    card: CARD,
    cursorX: panel.x + panel.width / 2,
    cursorY: panel.y + panel.height / 2,
    viewport: VIEW,
    gap: GAP,
    ...over,
  };
}

/** True when the card at `p` overlaps the plot. */
function covers(i: ReadoutInput, x: number, y: number): boolean {
  const { plot, card } = i;
  return (
    x < plot.x + plot.width &&
    x + card.width > plot.x &&
    y < plot.y + plot.height &&
    y + card.height > plot.y
  );
}

describe('placeReadout', () => {
  // The fixture's plot is the panel inset by 40 px left and top, 10 px right and 30 px bottom.
  it('sits above the plot, on the cursor, when the cursor is in its upper half', () => {
    const i = input({ x: 100, y: 200, width: 400, height: 300 });
    const p = placeReadout(i);
    expect(p).toEqual({ side: 'above', x: 200, y: 240 - GAP - CARD.height });
    expect(covers(i, p.x, p.y)).toBe(false);
  });

  it('sits below the plot when the cursor is near its bottom', () => {
    const i = input({ x: 100, y: 200, width: 400, height: 300 }, { cursorY: 460 });
    const p = placeReadout(i);
    expect(p).toEqual({ side: 'below', x: 200, y: 470 + GAP });
    expect(covers(i, p.x, p.y)).toBe(false);
  });

  it('sits right of the plot, on the cursor, when that is nearest', () => {
    const i = input({ x: 100, y: 0, width: 400, height: 800 }, { cursorX: 480, cursorY: 400 });
    const p = placeReadout(i);
    expect(p).toEqual({ side: 'right', x: 490 + GAP, y: 350 });
    expect(covers(i, p.x, p.y)).toBe(false);
  });

  it('sits left of the plot when that is nearest', () => {
    const i = input({ x: 400, y: 0, width: 400, height: 800 }, { cursorX: 450, cursorY: 400 });
    const p = placeReadout(i);
    expect(p).toEqual({ side: 'left', x: 440 - GAP - CARD.width, y: 350 });
    expect(covers(i, p.x, p.y)).toBe(false);
  });

  it('keeps the side it opened on for the whole hover, while it fits', () => {
    const panel = { x: 100, y: 200, width: 400, height: 300 };
    for (const cursorY of [241, 300, 380, 469])
      for (const side of ['above', 'below'] as const)
        expect(placeReadout(input(panel, { side, cursorY })).side).toBe(side);
    // Scrolled so that it no longer fits, it moves.
    expect(placeReadout(input({ ...panel, y: 20 }, { side: 'above' })).side).toBe('below');
  });

  it('opens beside the plot only when neither above nor below fits', () => {
    const near = { cursorX: 141, cursorY: 380 };
    expect(placeReadout(input({ x: 300, y: 200, width: 400, height: 300 }, near)).side).toBe(
      'below',
    );
  });

  it('below, it leaves room for what is under the plot (the hovered time)', () => {
    const i = input({ x: 100, y: 200, width: 400, height: 300 }, { cursorY: 460 });
    const foot = 26;
    const p = placeReadout({ ...i, plot: { ...i.plot, height: i.plot.height + foot } });
    expect(p.side).toBe('below');
    expect(p.y).toBe(i.plot.y + i.plot.height + foot + GAP);
  });

  it('never covers the plot, wherever the cursor is', () => {
    const panel = { x: 300, y: 200, width: 500, height: 360 };
    for (let cx = 340; cx <= 790; cx += 50)
      for (let cy = 240; cy <= 530; cy += 29) {
        const i = input(panel, { cursorX: cx, cursorY: cy });
        const p = placeReadout(i);
        expect(covers(i, p.x, p.y), `${String(cx)},${String(cy)}`).toBe(false);
      }
  });

  it('clamps horizontally to the viewport above or below', () => {
    const panel = { x: 0, y: 300, width: 1200, height: 400 };
    expect(placeReadout(input(panel, { cursorX: 3, cursorY: 345 })).x).toBe(GAP);
    expect(placeReadout(input(panel, { cursorX: 1199, cursorY: 345 })).x).toBe(
      VIEW.width - GAP - CARD.width,
    );
  });

  it('keeps the top edge on screen for a card taller than the viewport', () => {
    const p = placeReadout(
      input({ x: 100, y: 0, width: 400, height: 300 }, { card: { width: 200, height: 900 } }),
    );
    expect(p.side).toBe('right');
    expect(p.y).toBe(GAP);
  });
});
