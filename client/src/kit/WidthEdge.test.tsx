/** `unit:width-edge`: the edge of a column that is dragged, without the column: what it tells by pointer and by keys. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WidthEdge } from './WidthEdge';

beforeEach(() => {
  HTMLElement.prototype.setPointerCapture = vi.fn();
});
afterEach(() => {
  delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
});

/** A column that begins at 100, and its edge. */
function draw(width = 300, isHeight = false) {
  const told: unknown[][] = [];
  const tell =
    (what: string) =>
    (...a: unknown[]) => {
      told.push([what, ...a]);
    };
  render(
    <aside>
      <WidthEdge
        isHeight={isHeight}
        label="Width"
        value={width}
        min={180}
        max={640}
        of={(e) => e.closest('aside')}
        onDrag={tell('drag')}
        onDrop={tell('drop')}
        onCancel={tell('cancel')}
        onKey={tell('key')}
        onSwitch={tell('switch')}
      />
    </aside>,
  );
  const edge = screen.getByRole('separator', { name: 'Width' });
  const column = edge.closest('aside');
  if (column === null) throw new Error('no column');
  column.getBoundingClientRect = () => new DOMRect(100, 0, width, 500);
  return { edge, told };
}

describe('unit:width-edge', () => {
  it('is a splitter with its width and its bounds', () => {
    const { edge } = draw();
    expect(edge).toHaveAttribute('aria-orientation', 'vertical');
    expect(edge).toHaveAttribute('aria-valuenow', '300');
    expect(edge).toHaveAttribute('aria-valuemin', '180');
    expect(edge).toHaveAttribute('aria-valuemax', '640');
    expect(edge).toHaveAttribute('tabindex', '0');
  });

  it('drags by the distance that the pointer goes, wherever on the edge it was taken', () => {
    for (const at of [398, 400, 409]) {
      const { edge, told } = draw();
      fireEvent.pointerDown(edge, { button: 0, clientX: at });
      // Held still it drags nothing.
      fireEvent.pointerMove(edge, { clientX: at });
      expect(told).toEqual([]);
      fireEvent.pointerMove(edge, { clientX: at + 50 });
      fireEvent.pointerMove(edge, { clientX: at - 20 });
      fireEvent.pointerUp(edge, { clientX: at - 20 });
      fireEvent.pointerMove(edge, { clientX: at + 70 });
      expect(told).toEqual([
        ['drag', 350],
        ['drag', 280],
        ['drop', at - 20 - 100],
      ]);
      cleanup();
    }
  });

  it('a drag begins where the width can change: beyond a bound it does nothing', () => {
    const { edge, told } = draw(180);
    fireEvent.pointerDown(edge, { button: 0, clientX: 280 });
    fireEvent.pointerMove(edge, { clientX: 150 });
    fireEvent.pointerUp(edge, { clientX: 150 });
    expect(told).toEqual([['drop', null]]);
  });

  it('only the edge that is dragged says so, as long as it is', () => {
    for (const end of ['pointerUp', 'pointerCancel'] as const) {
      const { edge } = draw();
      expect(edge).not.toHaveAttribute('data-dragging');
      fireEvent.pointerDown(edge, { button: 0, clientX: 400 });
      fireEvent.pointerMove(edge, { clientX: 450 });
      expect(edge).toHaveAttribute('data-dragging');
      fireEvent[end](edge, { clientX: 450 });
      expect(edge).not.toHaveAttribute('data-dragging');
      cleanup();
    }
  });

  it('a click is no drag, another button nothing, and a press that is taken away gives up', () => {
    const { edge, told } = draw();
    fireEvent.pointerDown(edge, { button: 0, clientX: 400 });
    fireEvent.pointerUp(edge, { clientX: 400 });
    fireEvent.pointerDown(edge, { button: 2, clientX: 400 });
    fireEvent.pointerMove(edge, { clientX: 450 });
    fireEvent.pointerUp(edge, { clientX: 450 });
    expect(told).toEqual([['drop', null]]);
    fireEvent.pointerDown(edge, { button: 0, clientX: 400 });
    fireEvent.pointerCancel(edge);
    fireEvent.pointerMove(edge, { clientX: 450 });
    expect(told.slice(1)).toEqual([['cancel']]);
  });

  it('has keys: arrows, Shift, Home and End; Enter and a double click switch; others are not its own', () => {
    const { edge, told } = draw();
    for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) fireEvent.keyDown(edge, { key });
    for (const key of ['ArrowRight', 'ArrowLeft']) fireEvent.keyDown(edge, { key, shiftKey: true });
    expect(told.map(([, px]) => px)).toEqual([308, 292, 180, 640, 332, 268]);
    told.length = 0;
    fireEvent.keyDown(edge, { key: 'Enter' });
    fireEvent.doubleClick(edge);
    expect(told.map(([what]) => what)).toEqual(['switch', 'switch']);
    expect(fireEvent.keyDown(edge, { key: 'Tab' })).toBe(true);
    expect(told).toHaveLength(2);
  });

  it('as the lower edge of an area it goes up and down, by ↑ and ↓, and the other way does nothing', () => {
    const { edge, told } = draw(300, true);
    expect(edge).toHaveAttribute('aria-orientation', 'horizontal');
    // The area is 500 high, from 0.
    fireEvent.pointerDown(edge, { button: 0, clientX: 200, clientY: 503 });
    fireEvent.pointerMove(edge, { clientX: 600, clientY: 303 });
    expect(told).toEqual([]);
    fireEvent.pointerMove(edge, { clientX: 200, clientY: 553 });
    fireEvent.pointerUp(edge, { clientX: 200, clientY: 553 });
    expect(told).toEqual([
      ['drag', 550],
      ['drop', 553],
    ]);
    told.length = 0;
    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) fireEvent.keyDown(edge, { key });
    expect(told.map(([, px]) => px)).toEqual([308, 292, 180, 640]);
    expect(fireEvent.keyDown(edge, { key: 'ArrowRight' })).toBe(true);
    expect(told).toHaveLength(4);
  });
});
