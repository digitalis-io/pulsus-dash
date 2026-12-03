/** The preview's vis (plan #411 §4.1, P1): only typing is debounced, 150 ms after the last key. */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { usePreviewVis } from './usePreviewVis';

type Vis = DataPanelSpec['vis'];
const w = (lineWidth: number): Vis => ({ kind: 'line', options: { lineWidth } });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function mount(first: Vis) {
  const typing = { current: false };
  const h = renderHook(({ vis }: { vis: Vis }) => usePreviewVis(vis, typing), {
    initialProps: { vis: first },
  });
  const change = (vis: Vis, isTyping: boolean): void => {
    typing.current = isTyping;
    h.rerender({ vis });
  };
  return { h, change };
}

describe('usePreviewVis (P1)', () => {
  it('a change that is not typing shows at once', () => {
    const { h, change } = mount(w(1));
    change(w(2), false);
    expect(h.result.current).toEqual(w(2));
  });

  it('typing shows 150 ms after the last keystroke', () => {
    const { h, change } = mount(w(1));
    change(w(2), true);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    change(w(3), true);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    change(w(4), true);
    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(h.result.current).toEqual(w(1));
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(h.result.current).toEqual(w(4));
  });

  it('a change that is not typing cancels the pending one', () => {
    const { h, change } = mount(w(1));
    change(w(2), true);
    act(() => {
      vi.advanceTimersByTime(120);
    });
    change(w(5), false);
    expect(h.result.current).toEqual(w(5));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(h.result.current).toEqual(w(5));
  });

  it('unmount leaves no timer', () => {
    const { h, change } = mount(w(1));
    change(w(2), true);
    h.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
