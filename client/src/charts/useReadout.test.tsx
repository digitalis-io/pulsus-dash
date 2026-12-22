// unit:readout-follow: the card follows the pointer itself between hover answers (`track`), stays
// above or below for the whole hover, keeps room for the time label (`foot`), only grows wider, and
// a key or a leave hands it back to the anchor. The boxes are set by hand: jsdom has no layout.
import { act, fireEvent, render } from '@testing-library/react';
import { type JSX, useRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useReadout, type ReadoutOptions } from './readout';

const CARD = { width: 120, height: 60 };
const HOST = new DOMRect(100, 200, 400, 200);
const PLOT = { x: 0, y: 0, width: 400, height: 170 };
const GAP = 8;

function Card(p: {
  at: { xCss: number; yCss: number } | null;
  width?: number;
  options?: ReadoutOptions;
}): JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  useReadout(tip, host, p.at, PLOT, [p.at, p.width], p.options);
  return (
    <div
      data-testid="host"
      ref={(el) => {
        host.current = el;
        if (el !== null) el.getBoundingClientRect = () => HOST;
      }}
    >
      <div
        data-testid="tip"
        ref={(el) => {
          tip.current = el;
          if (el === null) return;
          Object.defineProperty(el, 'offsetWidth', {
            configurable: true,
            value: p.width ?? CARD.width,
          });
          Object.defineProperty(el, 'offsetHeight', { configurable: true, value: CARD.height });
        }}
      />
    </div>
  );
}

/** The card's place in viewport CSS px (it is absolute in the host without popover support). */
function place(tip: HTMLElement): [number, number] {
  const [x, y] = tip.style.translate.split(' ').map((s) => parseFloat(s));
  return [(x ?? NaN) + HOST.x, (y ?? NaN) + HOST.y];
}

describe('unit:readout-follow', () => {
  beforeEach(() => {
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1000);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800);
  });

  it('moves with the pointer between two answers, on the side it opened on', () => {
    const r = render(<Card at={{ xCss: 200, yCss: 40 }} options={{ track: true }} />);
    const [host, tip] = [r.getByTestId('host'), r.getByTestId('tip')];
    expect(tip.dataset['side']).toBe('above');
    expect(place(tip)).toEqual([300 - CARD.width / 2, 200 - GAP - CARD.height]);
    // No new answer: only the pointer moved, down past the middle of the plot.
    fireEvent.pointerMove(host, { clientX: 350, clientY: 360 });
    expect(tip.dataset['side']).toBe('above');
    expect(place(tip)).toEqual([350 - CARD.width / 2, 200 - GAP - CARD.height]);
    // The late answer for where the pointer was does not pull the card back.
    r.rerender(<Card at={{ xCss: 210, yCss: 45 }} options={{ track: true }} />);
    expect(place(tip)[0]).toBe(350 - CARD.width / 2);
  });

  it('a key takes over from the pointer: the card goes to the anchor', () => {
    const r = render(<Card at={{ xCss: 200, yCss: 40 }} options={{ track: true }} />);
    const [host, tip] = [r.getByTestId('host'), r.getByTestId('tip')];
    fireEvent.pointerMove(host, { clientX: 350, clientY: 240 });
    fireEvent.keyDown(host, { key: 'ArrowLeft' });
    r.rerender(<Card at={{ xCss: 150, yCss: 40 }} options={{ track: true }} />);
    expect(place(tip)[0]).toBe(250 - CARD.width / 2);
  });

  it('without track it stays at the anchor, whatever the pointer does', () => {
    const r = render(<Card at={{ xCss: 200, yCss: 40 }} />);
    const tip = r.getByTestId('tip');
    const before = place(tip);
    fireEvent.pointerMove(r.getByTestId('host'), { clientX: 350, clientY: 240 });
    expect(place(tip)).toEqual(before);
  });

  it('below, it clears the time label’s band; a new hover chooses its side afresh', () => {
    const o = { track: true, foot: 26 };
    const r = render(<Card at={{ xCss: 200, yCss: 160 }} options={o} />);
    const tip = r.getByTestId('tip');
    expect(tip.dataset['side']).toBe('below');
    expect(place(tip)[1]).toBe(200 + PLOT.height + 26 + GAP);
    r.rerender(<Card at={null} options={o} />);
    expect(tip.dataset['follow']).toBeUndefined();
    r.rerender(<Card at={{ xCss: 200, yCss: 20 }} options={o} />);
    expect(tip.dataset['side']).toBe('above');
  });

  it('only grows wider while it is shown, and forgets its width when hidden', () => {
    const r = render(<Card at={{ xCss: 200, yCss: 40 }} width={130} />);
    const tip = r.getByTestId('tip');
    expect(tip.style.minWidth).toBe('130px');
    r.rerender(<Card at={{ xCss: 201, yCss: 40 }} width={150} />);
    expect(tip.style.minWidth).toBe('150px');
    act(() => {
      r.rerender(<Card at={null} />);
    });
    expect(tip.style.minWidth).toBe('');
  });
});
