import { act, screen } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderApp, T } from '../test/renderApp';
import { createClock } from './clock';

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});

describe('auto-refresh', () => {
  it('ticks every interval while visible and stops when off', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const clock = createClock(() => T);
    const tick = vi.spyOn(clock, 'tick');
    const { router } = renderApp('/t/demo/boards?from=now-1h&to=now&refresh=10s', { clock });
    await screen.findByRole('heading', { level: 1, name: 'Boards' });
    tick.mockClear();

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(tick).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(tick).toHaveBeenCalledTimes(4);

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(tick).toHaveBeenCalledTimes(4);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

    await act(async () => {
      await router.navigate('/t/demo/boards?from=now-1h&to=now&refresh=off', { replace: true });
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(tick).toHaveBeenCalledTimes(4);
  });

  it('ticks every interval while a load is in flight and never cancels it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const clock = createClock(() => T);
    const tick = vi.spyOn(clock, 'tick');
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const cancel = vi.spyOn(queryClient, 'cancelQueries');
    // An absolute window: a tick moves no window, so it refreshes under the same keys.
    renderApp(
      '/t/demo/boards?from=2026-11-19T12:00:00.000Z&to=2026-11-19T13:00:00.000Z&refresh=10s',
      { clock, queryClient },
    );
    await screen.findByRole('heading', { level: 1, name: 'Boards' });
    tick.mockClear();
    cancel.mockClear();
    let signal: AbortSignal | undefined;
    void queryClient
      .query({
        queryKey: ['data', 'panel', 'demo', 'slow'],
        queryFn: (c) => {
          signal = c.signal;
          return new Promise<number>(() => undefined);
        },
      })
      .catch(() => undefined);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(tick).toHaveBeenCalledTimes(3);
    expect(cancel).not.toHaveBeenCalled();
    expect(signal?.aborted).toBe(false);
    expect(queryClient.isFetching({ queryKey: ['data'] })).toBe(1);
  });
});
