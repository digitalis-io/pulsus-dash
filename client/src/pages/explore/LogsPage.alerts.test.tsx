/**
 * Explore › Logs alert coverage (#647 §4.1, §5; ALR-040): a LogQL metric query covered by a rule
 * reads its overlays once and draws the layer; another query's run pending or failed hides them
 * with no read; a streams answer reads nothing.
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ExploreAlertOverlays } from '../../api/types';
import type { StubApi } from '../../api/StubApi';
import { exploreHashes } from '../../alerts/exploreAlerts';
import type { FrameSummary } from '../../engine/api';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import {
  HOUR,
  installLogsLayout,
  logsUrl,
  openLogs,
  page,
  ready,
  rowsOf,
  runButton,
  scriptedLogsPageApi,
  seriesAnswer,
  setDraft,
  W0,
  type Engine,
} from '../../test/logsPageKit';
import { overlayRule } from '../../test/overlayFixtures';

vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));

let restoreLayout: () => void = () => undefined;
beforeEach(() => {
  installResizeObserver();
  restoreLayout = installLogsLayout();
});
afterEach(() => {
  restoreLayout();
  vi.restoreAllMocks();
});

const Q = 'sum(count_over_time({app="checkout"} |= "error" [1m]))';
const Q2 = 'sum(count_over_time({app="cart"}[1m]))';

const SUMMARY: FrameSummary = {
  kind: 'line',
  geo: null,
  seriesTotal: 1,
  seriesShown: 1,
  fromMs: W0,
  toMs: W0 + HOUR,
  min: 0,
  max: 3,
  last: 1,
  plot: { x: 40, y: 10, width: 400, height: 200 },
  valueAxis: { min: 0, max: 3, manual: false },
  thresholdLabels: [],
  eventLabels: [],
};

function overlays(api: StubApi) {
  return vi
    .spyOn(api, 'getExploreAlertOverlays')
    .mockImplementation((tenant, hashes, w): Promise<ExploreAlertOverlays> => {
      const hit = hashes[0] === exploreHashes('logql', Q)[0];
      return Promise.resolve({
        tenant,
        from: w.fromMs,
        to: w.toMs,
        rules: hit
          ? [
              overlayRule({
                state: 'firing',
                panels: [{ panel: 'explore', refs: ['A'], link: { state: 'inSync' } }],
                spans: [
                  { from: W0 + 600_000, to: W0 + 1_200_000, clipped: false, state: 'firing' },
                ],
              }),
            ]
          : [],
        etag: null,
      });
    });
}

function summarise(engine: Engine): void {
  act(() => {
    engine.frames.at(-1)?.emit('a11y', SUMMARY);
  });
}

const badge = () => screen.queryByRole('button', { name: /^Alerts: / });
const layer = () => document.querySelector('[data-alert-layer]');

async function opened(q: string) {
  const s = scriptedLogsPageApi();
  const spy = overlays(s.api);
  const r = openLogs(logsUrl(q), { api: s.api });
  await ready();
  await waitFor(() => {
    expect(s.logs).toHaveLength(1);
  });
  return { ...s, ...r, spy };
}

describe('Explore › Logs alerts', () => {
  it('a covered metric query: one read and the layer; another run hides it; streams read nothing', async () => {
    const s = await opened(Q);
    await s.logs[0]?.resolve(seriesAnswer());
    await waitFor(() => {
      expect(s.spy).toHaveBeenCalledTimes(1);
    });
    expect(s.spy.mock.calls[0]?.[1]).toEqual(exploreHashes('logql', Q));
    await waitFor(() => {
      expect(badge()).toHaveTextContent('● Firing');
    });
    summarise(s.engine);
    expect(layer()).not.toBeNull();
    // (b) Another query, pending: hidden, no read.
    setDraft(Q2);
    fireEvent.click(runButton());
    await waitFor(() => {
      expect(s.logs).toHaveLength(2);
    });
    expect(badge()).toBeNull();
    expect(layer()).toBeNull();
    // (c) It fails: the old chart stays bare.
    await s.logs[1]?.reject(new ApiError('unavailable', 'down'));
    expect(screen.getByRole('heading', { level: 2, name: 'Result' })).toBeInTheDocument();
    summarise(s.engine);
    expect(badge()).toBeNull();
    expect(layer()).toBeNull();
    expect(s.spy).toHaveBeenCalledTimes(1);
    // (d) A streams answer reads nothing.
    setDraft('{app="checkout"}');
    fireEvent.click(runButton());
    await waitFor(() => {
      expect(s.logs).toHaveLength(3);
    });
    await s.logs[2]?.resolve(page(rowsOf(3), null));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(s.spy).toHaveBeenCalledTimes(1);
    expect(badge()).toBeNull();
  });

  it('a rerun of the same text and a new window hide them until their own answer (r1 #1)', async () => {
    const s = await opened(Q);
    await s.logs[0]?.resolve(seriesAnswer());
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    // Run, the text unchanged: a new pager generation, pending.
    fireEvent.click(runButton());
    await waitFor(() => {
      expect(s.logs).toHaveLength(2);
    });
    expect(badge()).toBeNull();
    summarise(s.engine);
    expect(layer()).toBeNull();
    // It fails: the old chart stays bare.
    await s.logs[1]?.reject(new ApiError('unavailable', 'down'));
    expect(badge()).toBeNull();
    // Again, and it answers: shown.
    fireEvent.click(runButton());
    await waitFor(() => {
      expect(s.logs).toHaveLength(3);
    });
    await s.logs[2]?.resolve(seriesAnswer([3, 4]));
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    expect(s.spy.mock.calls.every((c) => c[2].fromMs === W0)).toBe(true);
    // A new window: nothing until its answer, then one read of that window.
    const n = s.spy.mock.calls.length;
    await act(async () => {
      await s.router.navigate(
        logsUrl(
          Q,
          '',
          'demo',
          `from=${new Date(W0 - HOUR).toISOString()}&to=${new Date(W0).toISOString()}&refresh=off`,
        ),
      );
    });
    await waitFor(() => {
      expect(s.logs).toHaveLength(4);
    });
    expect(badge()).toBeNull();
    expect(s.spy.mock.calls.length).toBe(n);
    await s.logs[3]?.resolve(seriesAnswer());
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    expect(s.spy.mock.calls.at(-1)?.[2]).toEqual({ fromMs: W0 - HOUR, toMs: W0 });
  });

  it('the 3D view reads and shows none (r1 #3)', async () => {
    const s = await opened(Q);
    await s.logs[0]?.resolve(seriesAnswer());
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    act(() => {
      s.engine.frames.at(-1)?.emit('view3d', { available: true, view: '3d', p: 0.5 });
    });
    expect(badge()).toBeNull();
    expect(layer()).toBeNull();
  });
});
