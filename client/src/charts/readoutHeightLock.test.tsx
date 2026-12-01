import { render } from '@testing-library/react';
import { useRef } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { installResizeObserver, resizeOf } from '../test/fakeResizeObserver';
import { useHeightLock } from './readout';

function Legend({ active }: { active: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useHeightLock(ref, active);
  return <div ref={ref} data-testid="legend" />;
}

describe('useHeightLock', () => {
  beforeEach(() => {
    installResizeObserver();
  });

  it('locks to the height before the hover, not the hovered render’s', () => {
    const { getByTestId, rerender } = render(<Legend active={false} />);
    const el = getByTestId('legend');
    // At rest: one row of chips.
    resizeOf(el, 800, 28);
    // The hovered render rewraps it to two rows before the lock runs (jsdom: 52 from layout).
    el.getBoundingClientRect = () => ({ height: 52 }) as DOMRect;
    rerender(<Legend active />);
    expect(el.style.height).toBe('28px');
    expect(el.style.overflow).toBe('hidden');
    // A resize while hovered (the lock itself) is not the resting height.
    resizeOf(el, 800, 52);
    rerender(<Legend active={false} />);
    expect(el.style.height).toBe('');
    rerender(<Legend active />);
    expect(el.style.height).toBe('28px');
  });
});
