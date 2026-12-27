/**
 * `useBoardAlerts` (#526 §4.1, §4.5): one request per board and window, a 15 s poll with the key's
 * own ETag, a 304 that commits nothing, the last answer kept while the next window's read runs (#856), at most two cache entries a minute after 50 windows, a late
 * answer of an old window never shown, and the first failure clearing every rule at once (fail
 * closed) even under the production query client's retry.
 */
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import {
  ApiError,
  type AlertRuleOverlay,
  type BoardAlertOverlays,
  type Tenant,
} from '../api/types';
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
    const { pathname, hash } = useLocation();
    const tenant = hash === '' ? TENANT : { ...TENANT, scopeEpoch: hash };
    result.current = useBoardAlerts(tenant, pathname.split('/').at(-1) ?? '', true);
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

describe('a board without overlays (#879)', () => {
  const missing = new ApiError('notFound', 'board not found');
  const treeOf = (folder: string | null) => ({
    folders: [],
    boards: folder === null ? [] : [{ uid: 'b-1', title: 'B', folder }],
    truncated: false,
  });

  it.each([
    ['still shared', 'root', true],
    ['deleted', null, true],
    ['personal by now', 'personal', false],
  ] as const)('known as shared, %s when asked again', async (_what, folder, failed) => {
    const api = new StubApi();
    vi.spyOn(api, 'getBoardAlertOverlays').mockRejectedValue(missing);
    const tree = vi.spyOn(api, 'getBoardTree').mockResolvedValue(treeOf(folder));
    const qc = createQueryClient();
    qc.setQueryData(['boardTree', 'demo'], treeOf('root'));
    const v = renderBoardAlerts(api, qc);
    await waitFor(() => {
      expect(tree).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(v.current().personal).toBe(!failed);
      expect(v.current().failed).toBe(failed);
    });
    v.unmount();
  });

  it('a board that someone shares elsewhere gets its alerts again by itself', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = new StubApi();
    const h = hold(api);
    let folder = 'personal';
    vi.spyOn(api, 'getBoardTree').mockImplementation(() => Promise.resolve(treeOf(folder)));
    const qc = createQueryClient();
    qc.setQueryData(['boardTree', 'demo'], treeOf(folder));
    const v = renderBoardAlerts(api, qc);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(v.current().personal).toBe(true);
    expect(h.calls).toHaveLength(0);
    folder = 'root';
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(v.current().personal).toBe(false);
    expect(h.calls.length).toBeGreaterThan(0);
    v.unmount();
  });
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

  /** Steps from window to window, each read answered by hand. */
  async function stepped() {
    const api = new StubApi();
    const h = hold(api);
    const v = renderBoardAlerts(api, createQueryClient());
    await waitFor(() => {
      expect(h.calls).toHaveLength(1);
    });
    const go = async (from: number, to: number, board = 'b-1', scope = ''): Promise<void> => {
      const n = h.calls.length;
      const q = `from=${new Date(from).toISOString()}&to=${new Date(to).toISOString()}&refresh=off`;
      await act(async () => {
        await v.router.navigate(`/t/demo/board/${board}?${q}${scope}`);
      });
      await waitFor(() => {
        expect(h.calls).toHaveLength(n + 1);
      });
    };
    /** The newest read's answer: this rule; null: it fails. */
    const answer = async (rule: AlertRuleOverlay | null): Promise<void> => {
      const call = h.calls.at(-1);
      await act(async () => {
        if (rule === null) call?.reject(new ApiError('unavailable', 'down'));
        else if (call !== undefined) {
          const { fromMs: from, toMs: to } = call.w;
          call.resolve({ ...boardOverlays([rule]), from, to });
        }
        await new Promise((r) => setTimeout(r, 5));
      });
    };
    const shown = () => v.current().byPanel.get('p-1')?.[0]?.rule;
    return { v, h, go, answer, shown };
  }
  const END = T12 + HOUR;
  const S = 1000;

  // #856: else every refresh takes the lanes' band from the charts and gives it back.
  it('a refresh keeps the last answer until the next one comes or fails', async () => {
    const { v, h, go, answer, shown } = await stepped();
    await answer(overlayRule({ uid: 'r-1' }));
    await go(T12 + 10 * S, END + 10 * S);
    expect(shown()?.uid).toBe('r-1');
    // Another window's answer is no 304 of this one.
    expect(h.calls[1]?.prior).toBeUndefined();
    await answer(overlayRule({ uid: 'r-2' }));
    expect(shown()?.uid).toBe('r-2');
    // A failed read hides everything at once, and the next window shows nothing until it answers.
    await go(T12 + 20 * S, END + 20 * S);
    expect(shown()?.uid).toBe('r-2');
    await answer(null);
    expect(v.current().failed).toBe(true);
    expect(shown()).toBeUndefined();
    await go(T12 + 30 * S, END + 30 * S);
    expect(shown()).toBeUndefined();
    await answer(overlayRule({ uid: 'r-3' }));
    expect(shown()?.uid).toBe('r-3');
    // Neither another board nor another scope has them.
    await go(T12 + 30 * S, END + 30 * S, 'b-2');
    expect(shown()).toBeUndefined();
    await go(T12 + 40 * S, END + 40 * S, 'b-1', '#e2');
    expect(shown()).toBeUndefined();
    v.unmount();
  });

  // Code review r2: an empty lane says that nothing fired.
  it.each([
    ['7 days', END - 7 * 24 * HOUR, END, false],
    ['the day before', T12 - 24 * HOUR, END - 24 * HOUR, false],
    ['a window that begins a little earlier', T12 - 10 * S, END - 10 * S, false],
    ['a window that ends 5 minutes later', T12 + 300 * S, END + 300 * S, false],
    ['a zoom in', T12 + 600 * S, END - 600 * S, true],
    ['a refresh a minute later, its tick a little late', T12 + 61 * S, END + 61 * S, true],
  ])('from the hour to %s: kept only where it was read', async (_, from, to, kept) => {
    const { v, go, answer, shown } = await stepped();
    await answer(overlayRule({ uid: 'r-1' }));
    await go(from, to);
    expect(shown()?.uid).toBe(kept ? 'r-1' : undefined);
    await answer(overlayRule({ uid: 'r-2' }));
    expect(shown()?.uid).toBe('r-2');
    v.unmount();
  });

  it('the time since the last answer is unknown, unless a state runs on', async () => {
    const { v, go, answer, shown } = await stepped();
    const span = (from: number, to: number | null) =>
      ({ from, to, clipped: false, state: 'firing' }) as const;
    await answer(overlayRule({ spans: [span(T12, T12 + 60 * S)] }));
    await go(T12 + 10 * S, END + 10 * S);
    expect(shown()?.spans).toEqual([
      span(T12, T12 + 60 * S),
      { from: END, to: null, clipped: false, state: 'unknown' },
    ]);
    const open = overlayRule({ spans: [span(T12 + 60 * S, null)] });
    await answer(open);
    await go(T12 + 20 * S, END + 20 * S);
    expect(shown()?.spans).toEqual(open.spans);
    // All of a part of the window was read.
    const past = overlayRule();
    await answer(past);
    await go(T12 + 600 * S, END - 600 * S);
    expect(shown()?.spans).toEqual([]);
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
