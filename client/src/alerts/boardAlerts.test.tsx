/**
 * `useBoardAlerts` (#526 §4.1, §4.5): one request per board and window, a 15 s poll with the key's
 * own ETag, a 304 that commits nothing, at most two cache entries a minute after 50 windows, a late
 * answer of an old window never shown, and the first failure clearing every rule at once (fail
 * closed) even under the production query client's retry.
 */
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError, type BoardAlertOverlays, type Tenant } from '../api/types';
import { Providers } from '../app/providers';
import { createQueryClient } from '../app/queryClient';
import { createClock } from '../state/clock';
import { ABS, T12 } from '../test/boardPanelKit';
import { boardOverlays, overlayRule } from '../test/overlayFixtures';
import { T } from '../test/renderApp';
import { useAlertsList, useBoardAlerts, type BoardAlerts } from './boardAlerts';

const TENANT: Tenant = { slug: 'demo', name: 'Demo', scopeEpoch: 'e1' };
const HOUR = 3_600_000;

/** `?from&to` of the hour starting `fromMs`. */
const windowOf = (fromMs: number): string =>
  `from=${new Date(fromMs).toISOString()}&to=${new Date(fromMs + HOUR).toISOString()}&refresh=off`;

interface Call {
  readonly w: { readonly fromMs: number; readonly toMs: number };
  readonly prior: BoardAlertOverlays | undefined;
  resolve(v: BoardAlertOverlays): void;
  reject(e: unknown): void;
}

/** `getBoardAlertOverlays` waits for the test; each call is recorded. */
function hold(api: StubApi) {
  const calls: Call[] = [];
  const spy = vi.spyOn(api, 'getBoardAlertOverlays').mockImplementation((_uid, w, prior) => {
    return new Promise<BoardAlertOverlays>((resolve, reject) => {
      calls.push({ w, prior, resolve, reject });
    });
  });
  return { calls, spy };
}

function renderBoardAlerts(api: StubApi, queryClient: QueryClient) {
  const result: { current: BoardAlerts | null } = { current: null };
  function Probe() {
    result.current = useBoardAlerts(TENANT, 'b-1', true);
    return null;
  }
  const router = createMemoryRouter([{ path: '*', element: <Probe /> }], {
    initialEntries: [`/t/demo/board/b-1?${ABS}`],
  });
  const view = render(
    <Providers deps={{ api, queryClient, clock: createClock(() => T), timeZone: 'Europe/London' }}>
      <RouterProvider router={router} />
    </Providers>,
  );
  const current = (): BoardAlerts => {
    if (result.current === null) throw new Error('not rendered');
    return result.current;
  };
  return { current, router, unmount: view.unmount };
}

const firing = boardOverlays([overlayRule({ state: 'firing' })]);

afterEach(() => {
  vi.useRealTimers();
});

describe('board alerts', () => {
  it('one request per window, a 15 s poll with its ETag, 304 commits nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = new StubApi();
    const h = hold(api);
    const v = renderBoardAlerts(api, createQueryClient());
    await waitFor(() => {
      expect(h.calls).toHaveLength(1);
    });
    expect(h.calls[0]?.w).toEqual({ fromMs: T12, toMs: T12 + HOUR });
    expect(h.calls[0]?.prior).toBeUndefined();
    await act(async () => {
      h.calls[0]?.resolve(firing);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(v.current().byPanel.get('p-1')).toHaveLength(1);
    });
    const shown = v.current();
    expect(h.calls).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(h.calls).toHaveLength(2);
    // The poll sends the key's own answer (its ETag); a 304 answers that same object.
    expect(h.calls[1]?.prior).toBe(firing);
    await act(async () => {
      h.calls[1]?.resolve(firing);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(v.current()).toBe(shown);
    v.unmount();
  });

  it('50 windows leave at most two entries after a minute; a late old answer never shows', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = new StubApi();
    const h = hold(api);
    const qc = createQueryClient();
    const v = renderBoardAlerts(api, qc);
    await waitFor(() => {
      expect(h.calls).toHaveLength(1);
    });
    // Window 2 before window 1 answered: window 1's late answer fills only its own key.
    await act(async () => {
      await v.router.navigate(`/t/demo/board/b-1?${windowOf(T12 - HOUR)}`);
    });
    await waitFor(() => {
      expect(h.calls).toHaveLength(2);
    });
    await act(async () => {
      h.calls[0]?.resolve(firing);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(v.current().byPanel.size).toBe(0);
    await act(async () => {
      h.calls[1]?.resolve(boardOverlays([overlayRule({ uid: 'r-2', state: 'normal' })]));
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(v.current().byPanel.get('p-1')?.[0]?.rule.uid).toBe('r-2');
    for (let i = 2; i < 50; i++) {
      await act(async () => {
        await v.router.navigate(`/t/demo/board/b-1?${windowOf(T12 - i * HOUR)}`);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    expect(qc.getQueryCache().findAll({ queryKey: ['data', 'alerts'] }).length).toBeLessThanOrEqual(
      2,
    );
    v.unmount();
  });

  it('fails closed on the first failure, under the production retry', async () => {
    const api = new StubApi();
    const spy = vi.spyOn(api, 'getBoardAlertOverlays').mockResolvedValue(firing);
    const qc = createQueryClient();
    const v = renderBoardAlerts(api, qc);
    await waitFor(() => {
      expect(v.current().byPanel.get('p-1')).toHaveLength(1);
    });
    spy.mockRejectedValue(new ApiError('unavailable', 'redaction_policy_failed'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: ['data', 'alerts'] });
    });
    // No retry: the refetch settled after one more call (the production retry would make three).
    expect(spy).toHaveBeenCalledTimes(2);
    // The cache's notification lands on its next batch; no fake timer is advanced.
    await waitFor(() => {
      expect(v.current().failed).toBe(true);
    });
    expect(v.current().byPanel.size).toBe(0);
    v.unmount();
  });
});

describe('useAlertsList (r1 #2)', () => {
  it('a list opened from a lane returns there; opened later from the badge it does not', async () => {
    const lane = document.createElement('button');
    const badge = document.createElement('button');
    document.body.append(lane, badge);
    const frame = () =>
      act(async () => {
        await new Promise((r) => {
          requestAnimationFrame(() => {
            r(null);
          });
        });
      });
    const { result } = renderHook(() => useAlertsList());
    lane.focus();
    act(() => {
      result.current.onOpenRule('r-1');
    });
    expect(result.current.opener.current).toBe(lane);
    badge.focus();
    act(() => {
      result.current.onOpenChange(false);
    });
    await frame();
    expect(document.activeElement).toBe(lane);
    expect(result.current.opener.current).toBeNull();
    // The badge opens it (no rule, no opener) and closes it: focus is not taken back to the lane.
    badge.focus();
    act(() => {
      result.current.onOpenChange(true);
    });
    act(() => {
      result.current.onOpenChange(false);
    });
    await frame();
    expect(document.activeElement).toBe(badge);
    lane.remove();
    badge.remove();
  });
});
