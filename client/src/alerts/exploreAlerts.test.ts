/**
 * Explore's alert coverage (#647 §4.1, §4.4; ALR-040, T16-032, T16-035): the shown query hashed
 * under each ref A–D, one request per (tenant, epoch, lang, hash, window) key, the 15 s poll with
 * the key's own answer and a 304 that commits nothing, no request unless the shown line chart is
 * the URL's query, the first failure clearing every rule under the production retry, and the note
 * of a match on a query the threshold does not compare.
 */
import { act, render, waitFor } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import { createElement, useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError, type ExploreAlertOverlays, type Tenant } from '../api/types';
import { Providers } from '../app/providers';
import { createQueryClient } from '../app/queryClient';
import { createClock } from '../state/clock';
import { ABS, T12 } from '../test/boardPanelKit';
import { overlayRule, panelRule } from '../test/overlayFixtures';
import { T } from '../test/renderApp';
import {
  EXPLORE_REFS,
  exploreHashes,
  exploreNote,
  useExploreAlerts,
  type ExploreAlerts,
} from './exploreAlerts';
import { queryHash } from './links/hash';

const TENANT: Tenant = { slug: 'demo', name: 'Demo', scopeEpoch: 'e1' };
const HOUR = 3_600_000;
const Q = 'sum(rate(http_requests_total{job="checkout",code=~"5.."}[5m]))';
const EXPLORE = { panel: 'explore', refs: ['A'], link: { state: 'inSync' as const } };

const answer = (etag = 'W/"1"'): ExploreAlertOverlays => ({
  tenant: 'demo',
  from: T12,
  to: T12 + HOUR,
  rules: [overlayRule({ state: 'firing', panels: [EXPLORE] })],
  etag,
});

interface Props {
  readonly tenant: Tenant;
  readonly lang: 'promql' | 'logql';
  readonly shown: string | null;
  readonly current: string;
  readonly line: boolean;
}

interface Call {
  readonly tenant: string;
  readonly hashes: readonly string[];
  readonly w: { readonly fromMs: number; readonly toMs: number };
  readonly prior: ExploreAlertOverlays | undefined;
  resolve(v: ExploreAlertOverlays): void;
  reject(e: unknown): void;
}

/** `getExploreAlertOverlays` waits for the test; each call is recorded. */
function hold(api: StubApi) {
  const calls: Call[] = [];
  const spy = vi
    .spyOn(api, 'getExploreAlertOverlays')
    .mockImplementation((tenant, hashes, w, prior) => {
      return new Promise<ExploreAlertOverlays>((resolve, reject) => {
        calls.push({ tenant, hashes, w, prior, resolve, reject });
      });
    });
  return { calls, spy };
}

function renderHook(api: StubApi, queryClient: QueryClient, initial: Props) {
  const result: { current: ExploreAlerts | null } = { current: null };
  let set: ((p: Props) => void) | null = null;
  function Probe() {
    const [p, setP] = useState(initial);
    set = setP;
    result.current = useExploreAlerts(p.tenant, p.lang, p.shown, p.current, p.line);
    return null;
  }
  const router = createMemoryRouter([{ path: '*', element: createElement(Probe) }], {
    initialEntries: [`/t/demo/explore/metrics?${ABS}`],
  });
  const view = render(
    createElement(Providers, {
      deps: { api, queryClient, clock: createClock(() => T), timeZone: 'Europe/London' },
      children: createElement(RouterProvider, { router }),
    }),
  );
  const current = (): ExploreAlerts => {
    if (result.current === null) throw new Error('not rendered');
    return result.current;
  };
  const update = async (p: Partial<Props>): Promise<void> => {
    const cur = { ...initial, ...p };
    await act(async () => {
      set?.(cur);
      await Promise.resolve();
    });
  };
  return { current, update, router, unmount: view.unmount };
}

const SHOWN: Props = { tenant: TENANT, lang: 'promql', shown: Q, current: Q, line: true };

afterEach(() => {
  vi.useRealTimers();
});

describe('exploreHashes', () => {
  it('the query hashed under each ref A–D, in that order', () => {
    expect(EXPLORE_REFS).toEqual(['A', 'B', 'C', 'D']);
    expect(exploreHashes('promql', Q)).toEqual(
      EXPLORE_REFS.map((ref) => queryHash([{ ref, lang: 'promql', text: Q }], [ref])),
    );
    expect(exploreHashes('logql', Q)[0]).toBe(
      queryHash([{ ref: 'A', lang: 'logql', text: Q }], ['A']),
    );
  });

  it('a 4 KB query in at most 0.2 ms (median of 21)', () => {
    const text = `sum(rate(x{a="${'y'.repeat(4096 - 20)}"}[5m]))`;
    for (let i = 0; i < 5; i++) exploreHashes('promql', text);
    const times: number[] = [];
    for (let i = 0; i < 21; i++) {
      const t0 = performance.now();
      exploreHashes('promql', text);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    expect(exploreHashes('promql', text)).toHaveLength(4);
    expect(times[10]).toBeLessThanOrEqual(0.2);
  });
});

describe('useExploreAlerts', () => {
  it('one request per key, the 15 s poll with its own answer, a 304 commits nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = new StubApi();
    const h = hold(api);
    const v = renderHook(api, createQueryClient(), SHOWN);
    await waitFor(() => {
      expect(h.calls).toHaveLength(1);
    });
    expect(h.calls[0]?.tenant).toBe('demo');
    expect(h.calls[0]?.hashes).toEqual(exploreHashes('promql', Q));
    expect(h.calls[0]?.w).toEqual({ fromMs: T12, toMs: T12 + HOUR });
    expect(h.calls[0]?.prior).toBeUndefined();
    const first = answer();
    await act(async () => {
      h.calls[0]?.resolve(first);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(v.current().rules).toHaveLength(1);
    });
    expect(v.current().rules[0]?.panel.panel).toBe('explore');
    expect(v.current().tenant).toBe('demo');
    const shown = v.current();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]?.prior).toBe(first);
    await act(async () => {
      h.calls[1]?.resolve(first);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(v.current()).toBe(shown);
    v.unmount();
  });

  it('a new key per language, query, window and epoch; the same key is not read again', async () => {
    const api = new StubApi();
    const h = hold(api);
    const qc = createQueryClient();
    const v = renderHook(api, qc, SHOWN);
    await waitFor(() => {
      expect(h.calls).toHaveLength(1);
    });
    await v.update({ lang: 'logql' });
    await v.update({ shown: `${Q} `, current: `${Q} ` });
    await v.update({ tenant: { ...TENANT, scopeEpoch: 'e2' } });
    await act(async () => {
      await v.router.navigate(
        `/t/demo/explore/metrics?from=${new Date(T12 - HOUR).toISOString()}&to=${new Date(T12).toISOString()}&refresh=off`,
      );
    });
    await waitFor(() => {
      expect(h.calls).toHaveLength(5);
    });
    expect(h.calls[1]?.hashes).toEqual(exploreHashes('logql', Q));
    expect(h.calls[2]?.hashes).toEqual(exploreHashes('promql', `${Q} `));
    expect(h.calls[4]?.w).toEqual({ fromMs: T12 - HOUR, toMs: T12 });
    const keys = qc
      .getQueryCache()
      .findAll({ queryKey: ['data', 'alerts', 'explore'] })
      .map((q) => q.queryKey);
    expect(keys).toContainEqual([
      'data',
      'alerts',
      'explore',
      'demo',
      'e1',
      'promql',
      exploreHashes('promql', Q)[0],
      T12,
      T12 + HOUR,
    ]);
    expect(keys).toHaveLength(5);
    v.unmount();
  });

  it('no request and no rule without a shown line chart of the URL query', async () => {
    const api = new StubApi();
    const h = hold(api);
    for (const p of [
      { ...SHOWN, shown: null },
      { ...SHOWN, current: `${Q} + 1` },
      { ...SHOWN, line: false },
    ]) {
      const v = renderHook(api, createQueryClient(), p);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(v.current().rules).toEqual([]);
      expect(v.current().failed).toBe(false);
      v.unmount();
    }
    expect(h.spy).not.toHaveBeenCalled();
    // The shown line chart of the URL query reads.
    const v = renderHook(api, createQueryClient(), SHOWN);
    await waitFor(() => {
      expect(h.calls).toHaveLength(1);
    });
    v.unmount();
  });

  it('hides every rule once the shown result is another query’s, with no request', async () => {
    const api = new StubApi();
    const spy = vi.spyOn(api, 'getExploreAlertOverlays').mockResolvedValue(answer());
    const v = renderHook(api, createQueryClient(), SHOWN);
    await waitFor(() => {
      expect(v.current().rules).toHaveLength(1);
    });
    await v.update({ current: 'other' });
    expect(v.current().rules).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
    v.unmount();
  });

  it('fails closed on the first failure, under the production retry', async () => {
    const api = new StubApi();
    const spy = vi.spyOn(api, 'getExploreAlertOverlays').mockResolvedValue(answer());
    const qc = createQueryClient();
    const v = renderHook(api, qc, SHOWN);
    await waitFor(() => {
      expect(v.current().rules).toHaveLength(1);
    });
    spy.mockRejectedValue(new ApiError('unavailable', 'store_unavailable'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: ['data', 'alerts', 'explore'] });
    });
    expect(spy).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(v.current().failed).toBe(true);
    });
    expect(v.current().rules).toEqual([]);
    v.unmount();
  });
});

describe('exploreNote (Table §4.3)', () => {
  const at = (over: Parameters<typeof panelRule>[0], refs: string[]) => {
    const r = panelRule(over);
    return { rule: r.rule, panel: { ...r.panel, panel: 'explore', refs } };
  };
  it('none on the compared query; the condition’s query when it is another', () => {
    expect(exploreNote(at({}, ['A']))).toBeNull();
    expect(
      exploreNote(
        at(
          {
            condition: { type: 'threshold', ref: 'B', op: 'above', value: 1 },
            queryRefs: ['A', 'B'],
          },
          ['B'],
        ),
      ),
    ).toBeNull();
    expect(
      exploreNote(
        at(
          {
            condition: { type: 'threshold', ref: 'C', op: 'above', value: 1 },
            queryRefs: ['A', 'B', 'C'],
          },
          ['A'],
        ),
      ),
    ).toBe('Threshold on query C');
  });
  it('another query of this rule without a condition ref', () => {
    expect(
      exploreNote(
        at({ condition: { type: 'threshold', op: 'above', value: 1 }, queryRefs: ['A', 'B'] }, [
          'A',
        ]),
      ),
    ).toBe('Threshold on another query of this rule');
  });
});
