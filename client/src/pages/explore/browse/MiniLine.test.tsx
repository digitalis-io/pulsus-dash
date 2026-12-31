// unit:mini-line: the line of a small chart: gaps, one point, a flat line, and what is under it (T07-038).
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MiniLine } from './MiniLine';
import { miniPath } from './miniPath';

afterEach(cleanup);

describe('unit:mini-line', () => {
  it('goes from edge to edge, the lowest at the bottom and the highest on top', () => {
    expect(miniPath([0, 5, 10])).toEqual({
      line: 'M0 1000L500 500L1000 0',
      area: 'M0 1000L0 1000L500 500L1000 0L1000 1000Z',
    });
  });

  it('a gap stays a gap', () => {
    const { line, area } = miniPath([0, 10, null, 10, 0]);
    expect(line).toBe('M0 1000L250 0M750 0L1000 1000');
    expect(area.match(/M/g)).toHaveLength(2);
  });

  it('one point between gaps is a short dash, within the edges', () => {
    expect(miniPath([0, null, 10, null, 5]).line).toBe(
      'M0 1000L100 1000M400 0L600 0M900 500L1000 500',
    );
  });

  it.each([
    ['one value', [7, 7, 7]],
    ['a hair’s breadth', [1e9, 1e9 + 1, 1e9]],
    ['below zero', [-4, -4, -4]],
  ])('%s is a flat line in the middle, with its fill below', (_name, points) => {
    expect(miniPath(points)).toEqual({
      line: 'M0 500L500 500L1000 500',
      area: 'M0 1000L0 500L500 500L1000 500L1000 1000Z',
    });
  });

  it('nothing but zero stays at the bottom', () => {
    expect(miniPath([0, 0, 0]).line).toBe('M0 1000L500 1000L1000 1000');
  });

  it('nothing to draw is nothing', () => {
    expect(miniPath([])).toEqual({ line: '', area: '' });
    expect(miniPath([null, null])).toEqual({ line: '', area: '' });
  });

  it('is no picture for who doesn’t see it, and has its fill only when asked', () => {
    const { container, rerender } = render(<MiniLine points={[1, 2]} />);
    const svg = container.querySelector('svg');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg?.querySelectorAll('path')).toHaveLength(1);
    rerender(<MiniLine points={[1, 2]} filled />);
    expect(container.querySelectorAll('path')).toHaveLength(2);
  });
});
