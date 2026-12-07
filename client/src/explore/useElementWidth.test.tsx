import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installResizeObserver, liveObservers, resizeAll } from '../test/fakeResizeObserver';
import { useElementWidth } from './useElementWidth';

function Probe({ attached }: { attached: boolean }) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  return (
    <>
      <p>{width === null ? 'none' : String(width)}</p>
      {attached && <div ref={ref} />}
    </>
  );
}

beforeEach(() => {
  installResizeObserver();
});

describe('useElementWidth', () => {
  it('rounds the content width, 0 is null, and disconnects', () => {
    const { rerender, unmount } = render(<Probe attached />);
    expect(screen.getByText('none')).toBeInTheDocument();
    act(() => {
      resizeAll(1000.4, 10);
    });
    expect(screen.getByText('1000')).toBeInTheDocument();
    act(() => {
      resizeAll(0, 10);
    });
    expect(screen.getByText('none')).toBeInTheDocument();
    expect(liveObservers()).toBe(1);
    rerender(<Probe attached={false} />);
    expect(liveObservers()).toBe(0);
    rerender(<Probe attached />);
    expect(liveObservers()).toBe(1);
    unmount();
    expect(liveObservers()).toBe(0);
  });

  it('#649: measures the content width as the element attaches, before the observer reports', () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 412.6, height: 50 } as DOMRect);
    const style = vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      paddingLeft: '6px',
      paddingRight: '6px',
      borderLeftWidth: '0.5px',
      borderRightWidth: '0.5px',
    } as CSSStyleDeclaration);
    render(<Probe attached />);
    // 412.6 − 12 − 1 = 399.6: the content box, rounded as the observer's would be.
    expect(screen.getByText('400')).toBeInTheDocument();
    // The observer's own report takes over.
    act(() => {
      resizeAll(398, 10);
    });
    expect(screen.getByText('398')).toBeInTheDocument();
    rect.mockRestore();
    style.mockRestore();
  });
});
