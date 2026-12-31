/**
 * Explore › Metrics alert coverage (#647 §4.1, §5; ALR-040): the overlays of the rules covering
 * the shown query, read once per shown (query, window) and never per keystroke; hidden at once
 * while another query's run is pending or after it failed; a match on a query the threshold does
 * not compare draws no line but its lane and note; a failed read says "Alerts unavailable".
 * The editor chunk fails, so the text area is the field (the fallback editor).
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../../api/StubApi';
import { ApiError, type AlertRuleOverlay, type ExploreAlertOverlays } from '../../../api/types';
import { exploreHashes } from '../../../alerts/exploreAlerts';
import type { FrameSummary } from '../../../engine/api';
import {
  bodyRows,
  HOLD,
  HOUR,
  lastSpec,
  openExplore,
  P1,
  range,
  ready,
  runButton,
  runKey,
  sized,
  S1,
  S2,
  ser,
  setDraft,
  spyRange,
  url,
  W0,
  type Engine,
} from '../../../test/exploreTestKit';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { fkey } from '../../../test/histogramFixtures';
import { overlayRule } from '../../../test/overlayFixtures';

vi.mock('../../../editor/editor', () => Promise.reject(new Error('stub: chunk failed')));

beforeEach(() => {
  installResizeObserver();
});

const T = 'sum(rate(http_requests_total{job="checkout",code=~"5.."}[5m]))';
const T2 = 'sum(rate(http_requests_total{job="cart"}[5m]))';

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

const firingRule = (over: Partial<AlertRuleOverlay> = {}): AlertRuleOverlay =>
  overlayRule({
    uid: 'r-1',
    title: 'checkout error rate',
    state: 'firing',
    condition: { type: 'threshold', ref: 'A', op: 'above', value: 0.05 },
    panels: [{ panel: 'explore', refs: ['A'], link: { state: 'inSync' } }],
    problemKeys: [fkey(1)],
    spans: [{ from: W0 + 10 * 60_000, to: W0 + 20 * 60_000, clipped: false, state: 'firing' }],
    marks: [
      { at: W0 + 10 * 60_000, kind: 'onset' },
      { at: W0 + 20 * 60_000, kind: 'resolved' },
    ],
    ...over,
  });

/** The overlay read: `rule` for T's hashes, else no rule; or the error. */
function overlays(api: StubApi, o: { rule?: AlertRuleOverlay; fail?: boolean } = {}) {
  return vi
    .spyOn(api, 'getExploreAlertOverlays')
    .mockImplementation((tenant, hashes, w): Promise<ExploreAlertOverlays> => {
      if (o.fail === true) return Promise.reject(new ApiError('unavailable', 'store_unavailable'));
      const hit = hashes[0] === exploreHashes('promql', T)[0];
      return Promise.resolve({
        tenant,
        from: w.fromMs,
        to: w.toMs,
        rules: hit ? [o.rule ?? firingRule()] : [],
        etag: null,
      });
    });
}

/** The chart's frame reports its plot: the layer is placed from it. */
function summarise(engine: Engine): void {
  act(() => {
    engine.frames.at(-1)?.emit('a11y', SUMMARY);
  });
}

const badge = () => screen.queryByRole('button', { name: /^Alerts: / });
const layer = () => document.querySelector('[data-alert-layer]');
const problemRows = () => bodyRows().filter((r) => r.textContent.includes('⚠'));

describe('Explore › Metrics alerts', () => {
  // #888: a healthy alert query (`x > 5`) mostly answers nothing. Its rules are shown all the same.
  it('an answer without series keeps the badge and the list', async () => {
    const api = new StubApi();
    spyRange(api, [range([])]);
    const spy = overlays(api);
    openExplore(url(T), { api });
    await ready();
    await waitFor(() => {
      expect(badge()).toHaveTextContent('● Firing');
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(screen.getByText('No data')).toBeInTheDocument();
    fireEvent.click(badge() as HTMLElement);
    expect(await screen.findByText('checkout error rate')).toBeInTheDocument();
  });

  it('no request per keystroke; one per shown query; hidden at once while another runs', async () => {
    const api = new StubApi();
    const calls = spyRange(api, [S1, HOLD]);
    const spy = overlays(api);
    const { engine } = openExplore(url(), { api });
    await ready();
    // (a) 12 keystrokes: the draft only.
    for (let i = 1; i <= 12; i++) setDraft(T.slice(0, i));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(spy).not.toHaveBeenCalled();
    // (b) Run T: one read with T's hashes; the badge, the layer and the ⚠ row.
    setDraft(T);
    fireEvent.click(runButton());
    await sized();
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    expect(spy.mock.calls[0]?.[0]).toBe('demo');
    expect(spy.mock.calls[0]?.[1]).toEqual(exploreHashes('promql', T));
    await waitFor(() => {
      expect(badge()).toHaveTextContent('● Firing');
    });
    summarise(engine);
    expect(layer()).not.toBeNull();
    expect(document.querySelectorAll('[data-alert-line]')).toHaveLength(1);
    expect(lastSpec(engine)?.kind === 'line' && lastSpec(engine)).toMatchObject({
      alerts: { laneRows: 1 },
    });
    expect(problemRows()).toHaveLength(1);
    // (c) Run T2, held: everything goes at once, no read.
    setDraft(T2);
    fireEvent.click(runButton());
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    expect(badge()).toBeNull();
    expect(layer()).toBeNull();
    expect(problemRows()).toHaveLength(0);
    expect(spy).toHaveBeenCalledTimes(1);
    // Released: one read of T2's hashes, no rule, nothing drawn.
    act(() => {
      calls[1]?.release(S2);
    });
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(2);
    });
    expect(spy.mock.calls[1]?.[1]).toEqual(exploreHashes('promql', T2));
    summarise(engine);
    expect(badge()).toBeNull();
    expect(layer()).toBeNull();
  });

  it('a failed run keeps the old chart bare, with no read', async () => {
    const api = new StubApi();
    const calls = spyRange(api, [S1, new ApiError('unavailable', 'down')]);
    const spy = overlays(api);
    const { engine } = openExplore(url(T), { api });
    await ready();
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    summarise(engine);
    expect(layer()).not.toBeNull();
    setDraft(T2);
    fireEvent.click(runButton());
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    await waitFor(() => {
      expect(badge()).toBeNull();
    });
    expect(layer()).toBeNull();
    expect(problemRows()).toHaveLength(0);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a rerun of the same text hides them while pending and after it fails (r1 #1)', async () => {
    const api = new StubApi();
    const calls = spyRange(api, [S1, HOLD, new ApiError('unavailable', 'down')]);
    const spy = overlays(api);
    const { engine } = openExplore(url(T), { api });
    await ready();
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    // Run, the text unchanged: a rerun of the same key, held.
    runKey();
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    expect(badge()).toBeNull();
    summarise(engine);
    expect(layer()).toBeNull();
    expect(problemRows()).toHaveLength(0);
    act(() => {
      calls[1]?.release(S1);
    });
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    // Run again: it fails, the old chart stays, the overlays do not.
    runKey();
    await waitFor(() => {
      expect(calls).toHaveLength(3);
    });
    await waitFor(() => {
      expect(screen.getByText(/unavailable: down/)).toBeInTheDocument();
    });
    expect(badge()).toBeNull();
    summarise(engine);
    expect(layer()).toBeNull();
    expect(spy.mock.calls.every((c) => c[2].fromMs === W0)).toBe(true);
  });

  it('a new window: no read nor drawing until its own result is shown (r1 #1)', async () => {
    const api = new StubApi();
    const calls = spyRange(api, [S1, HOLD]);
    const spy = overlays(api);
    const { engine, router } = openExplore(url(T), { api });
    await ready();
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    const n = spy.mock.calls.length;
    const prev = `from=${new Date(W0 - HOUR).toISOString()}&to=${new Date(W0).toISOString()}&refresh=off`;
    await act(async () => {
      await router.navigate(url(T, '', 'demo', prev));
    });
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    expect(badge()).toBeNull();
    summarise(engine);
    expect(layer()).toBeNull();
    expect(spy.mock.calls.length).toBe(n);
    act(() => {
      calls[1]?.release(S1);
    });
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    expect(spy.mock.calls.at(-1)?.[2]).toEqual({ fromMs: W0 - HOUR, toMs: W0 });
  });

  it('the 3D view reads and shows none; back in 2D they return (r1 #3)', async () => {
    const api = new StubApi();
    spyRange(api, [S1]);
    const spy = overlays(api);
    const { engine } = openExplore(url(T), { api });
    await ready();
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    const n = spy.mock.calls.length;
    act(() => {
      engine.frames.at(-1)?.emit('view3d', { available: true, view: '3d', p: 1 });
    });
    expect(badge()).toBeNull();
    expect(layer()).toBeNull();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(spy.mock.calls.length).toBe(n);
    act(() => {
      engine.frames.at(-1)?.emit('view3d', { available: true, view: '2d', p: 0 });
    });
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
  });

  // #856: the read and the marks were a line's alone.
  const draw = (engine: Engine, kind: FrameSummary['kind']): void => {
    const cells = kind === 'heatmap' || kind === 'stateTimeline';
    act(() => {
      engine.frames
        .at(-1)
        ?.emit('a11y', { ...SUMMARY, kind, ...(cells ? { valueAxis: null, alertBand: 18 } : {}) });
    });
  };
  const count = (by: string): number => document.querySelectorAll(by).length;

  it.each([
    ['one series', S1, 1],
    ['a stack', P1, 0],
  ] as const)('bars keep the badge and the marks: %s', async (_, result, lines) => {
    const api = new StubApi();
    spyRange(api, [result]);
    overlays(api);
    const { engine, router } = openExplore(url(T), { api });
    await ready();
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    draw(engine, 'line');
    expect(count('[data-alert-line]')).toBe(1);
    expect(problemRows()).toHaveLength(1);
    await act(async () => {
      await router.navigate(url(T, '&vis=bars'));
    });
    await waitFor(() => {
      expect(lastSpec(engine)).toMatchObject({
        kind: 'bars',
        alerts: { laneRows: 1, problem: [] },
      });
    });
    draw(engine, 'bars');
    expect(badge()).toHaveTextContent('● Firing');
    expect(count('[data-alert-lanes]')).toBe(1);
    expect(count('[data-alert-line]')).toBe(lines);
    // ⚠ and order in the table are a line's.
    expect(problemRows()).toHaveLength(0);
  });

  it.each([
    ['heatmap', range([ser(1, { le: '1' }, [1, 2]), ser(2, { le: '+Inf' }, [2, 4])])],
    ['stateTimeline', S1],
  ] as const)('%s: the badge and the lanes', async (vis, result) => {
    const api = new StubApi();
    spyRange(api, [result]);
    const spy = overlays(api);
    const { engine } = openExplore(url(T, `&vis=${vis}`), { api });
    await ready();
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    expect(spy).toHaveBeenCalledTimes(1);
    draw(engine, vis);
    expect(lastSpec(engine)).toMatchObject({ kind: vis, alerts: { laneRows: 1, areas: [] } });
    expect(count('[data-alert-lanes]')).toBe(1);
    expect(count('[data-alert-line], [data-alert-chip]')).toBe(0);
  });

  it('a stat reads nothing', async () => {
    const api = new StubApi();
    spyRange(api, [S1]);
    const spy = overlays(api);
    openExplore(url(T, '&vis=stat'), { api });
    await ready();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(spy).not.toHaveBeenCalled();
    expect(badge()).toBeNull();
  });

  it('a match on A with the threshold on C: no line; the lane and its note', async () => {
    const api = new StubApi();
    spyRange(api, [S1]);
    overlays(api, {
      rule: firingRule({
        condition: { type: 'threshold', ref: 'C', op: 'above', value: 0.05 },
        queryRefs: ['A', 'B', 'C'],
      }),
    });
    const { engine } = openExplore(url(T), { api });
    await ready();
    await waitFor(() => {
      expect(badge()).not.toBeNull();
    });
    summarise(engine);
    expect(layer()).not.toBeNull();
    expect(document.querySelectorAll('[data-alert-line]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-alert-lane]')).toHaveLength(1);
    const options = [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent);
    expect(options.some((o) => o.endsWith(', threshold on query C'))).toBe(true);
    expect(problemRows()).toHaveLength(0);
  });

  it('a failed read: "Alerts unavailable" and nothing drawn', async () => {
    const api = new StubApi();
    spyRange(api, [S1]);
    overlays(api, { fail: true });
    const { engine } = openExplore(url(T), { api });
    await ready();
    const chip = await screen.findByRole('status', { name: /Alerts unavailable/ });
    expect(within(chip).getByText('Alerts unavailable')).toBeInTheDocument();
    summarise(engine);
    expect(badge()).toBeNull();
    expect(layer()).toBeNull();
  });
});
