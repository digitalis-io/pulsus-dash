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

  it('defers a tick while the previous cycle loads, never cancels it, then ticks once', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const clock = createClock(() => T);
    const tick = vi.spyOn(clock, 'tick');
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const cancel = vi.spyOn(queryClient, 'cancelQueries');
    renderApp('/t/demo/boards?from=now-1h&to=now&refresh=10s', { clock, queryClient });
    await screen.findByRole('heading', { level: 1, name: 'Boards' });
    tick.mockClear();
    cancel.mockClear();
    delete document.documentElement.dataset['refreshDeferred'];

    // A panel load of the last cycle still in flight.
    let settle: (v: number) => void = () => undefined;
    let signal: AbortSignal | undefined;
    void queryClient
      .query({
        queryKey: ['data', 'panel', 'demo', 'slow'],
        queryFn: (c) => {
          signal = c.signal;
          return new Promise<number>((r) => {
            settle = r;
          });
        },
      })
      .catch(() => undefined);
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(tick).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(signal?.aborted).toBe(false);
    // Dev diagnostics: the deferred tick.
    expect(document.documentElement.dataset['refreshDeferred']).toBe('1');

    await act(async () => {
      settle(1);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tick).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('a request that never settles: the tick is forced after one interval', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const clock = createClock(() => T);
    const tick = vi.spyOn(clock, 'tick');
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderApp('/t/demo/boards?from=now-1h&to=now&refresh=10s', { clock, queryClient });
    await screen.findByRole('heading', { level: 1, name: 'Boards' });
    tick.mockClear();
    delete document.documentElement.dataset['refreshForced'];
    void queryClient
      .query({
        queryKey: ['data', 'panel', 'demo', 'stalled'],
        queryFn: () => new Promise<number>(() => undefined),
      })
      .catch(() => undefined);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(tick).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(tick).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset['refreshForced']).toBe('1');
  });
});
