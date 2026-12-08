import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDelayedFlag } from './useDelayedFlag';

afterEach(() => {
  vi.useRealTimers();
});

describe('useDelayedFlag', () => {
  it('turns on after the delay, off at once, and restarts', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ on }) => useDelayedFlag(on, 300), {
      initialProps: { on: true },
    });
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(result.current).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe(true);
    rerender({ on: false });
    expect(result.current).toBe(false);
    rerender({ on: true });
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(result.current).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe(true);
  });

  it('#652: turning on renders once: no state update while rendering', () => {
    vi.useFakeTimers();
    let renders = 0;
    const { rerender } = renderHook(
      ({ on }) => {
        renders += 1;
        return useDelayedFlag(on, 300);
      },
      { initialProps: { on: false } },
    );
    renders = 0;
    rerender({ on: true });
    expect(renders).toBe(1);
    renders = 0;
    rerender({ on: false });
    expect(renders).toBe(1);
  });
});
