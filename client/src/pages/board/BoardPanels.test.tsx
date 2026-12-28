/**
 * Board PromQL panels (plan #64 §5.1): the run, auto-vis, the states before a request, visible-only
 * queries, the window epoch and refresh (#101). The variables, errors, the panel menu, the panel
 * editor's query field and the board time are in `BoardPanelsMenu.test.tsx`.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import { ApiError } from '../../api/types';
import type { DataPanelSpec, InstantRequest, RangeRequest } from '../../api/types';
import type { InstantResult, RangeResult } from '../../data/decode';
import type { FrameData } from '../../data/frames';
import { requestTimeout } from '../../data/requestTimeout';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import {
  ABS,
  calls,
  editorOn,
  flush,
  frameOf,
  hide,
  holdRange,
  lastData,
  openBoard,
  preview,
  ready,
  REL,
  reqs,
  seriesValues,
  settled,
  settledLanguage,
  show,
  signals,
  T12,
  T13,
  windowKey,
} from '../../test/boardPanelKit';
import { boardWith, deferred, panel, panelOf, panelState } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  observedCount,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver, resizeAll, resizeOf } from '../../test/fakeResizeObserver';
import { R_A, R_B, R_H1 } from '../../test/rangeFixtures';
import { T } from '../../test/renderApp';
import { LATE } from '../../test/late';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

/** The PromQL language import, held or rejected by a test (plan §5.1 `waits for language…`). */
const lang = vi.hoisted(() => ({ hold: null as Promise<void> | null, reject: false }));
vi.mock('../../editor/lang/index', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../editor/lang/index')>();
  return {
    ...m,
    LANGUAGES: Object.freeze({
      ...m.LANGUAGES,
      promql: async () => {
        if (lang.reject) throw new Error('stub: language failed');
        if (lang.hold !== null) await lang.hold;
        return m.LANGUAGES.promql();
      },
    }),
  };
});

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  lang.hold = null;
  lang.reject = false;
  resetQueryLanguages();
  fakeEditorSource.data = F;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});

describe('panel runs', () => {
  it('panel runs its PromQL query', async () => {
    const t = openBoard([panel('p-1', 'Requests', 'http_requests_total')]);
    await ready('Requests');
    show('Requests');
    await calls(t, 1);
    expect(reqs(t)[0]).toEqual({
      query: 'http_requests_total',
      fromMs: T12,
      toMs: T13,
      widthPx: 1000,
      vars: {},
      rate: true,
      // The step the client chose (two points per CSS px): 1 h over 2 000 points is 15 s.
      stepMs: 15_000,
      // Through the board range scheduler (#304 §4.6): an interactive request.
      priority: 'high',
    });
    const r = await (t.range.mock.results[0]?.value as Promise<RangeResult>);
    expect(r.planned.query).toBe('rate(http_requests_total[1m])');
    await waitFor(() => {
      expect(panelOf('Requests')).toHaveAttribute('data-panel-vis', 'line');
    });
    expect(within(panelOf('Requests')).getByText('in /s')).toBeInTheDocument();
    expect(t.instant).not.toHaveBeenCalled();
  });

  it('auto-vis per panel and the override', async () => {
    const hist = 'sum by (le) (rate(http_request_duration_seconds_bucket[5m]))';
    const t = openBoard([
      panel('p-1', 'Counter', 'http_requests_total'),
      panel('p-2', 'Histogram', hist),
      panel('p-3', 'Gauge', 'node_memory_free_bytes'),
      panel('p-4', 'Counter stat', 'http_requests_total', 'stat'),
    ]);
    t.range.mockImplementation((tenant, req, s) =>
      req.query.includes('_bucket')
        ? Promise.resolve(R_H1)
        : StubApi.prototype.queryRange.call(t.api, tenant, req, s),
    );
    await ready('Counter', 'Histogram', 'Gauge', 'Counter stat');
    show('Counter', 'Histogram', 'Gauge', 'Counter stat');
    // Counter and Counter stat send the same request at once: one fetch.
    await calls(t, 3);
    const vis = { Counter: 'line', Histogram: 'heatmap', Gauge: 'line', 'Counter stat': 'stat' };
    for (const [title, kind] of Object.entries(vis)) {
      await waitFor(() => {
        expect(panelOf(title), title).toHaveAttribute('data-panel-vis', kind);
      });
    }
    // A stat writes its value with the unit, so its title has the room (a line's axis hasn't).
    expect(within(panelOf('Counter')).getByText('in /s')).toBeInTheDocument();
    expect(within(panelOf('Counter stat')).queryByText('in /s')).toBeNull();
    await waitFor(() => {
      expect(lastData(t, 'Histogram')?.kind).toBe('heatmap');
    });
    const last = lastData(t, 'Histogram');
    if (last?.kind !== 'heatmap') throw new Error('no heatmap');
    expect(Array.from(last.heatmap.bounds)).toEqual([0.1, 0.5, Infinity]);
  });

  it('vis change is a redraw', async () => {
    const t = openBoard([panel('p-1', 'Requests', 'http_requests_total')]);
    await ready('Requests');
    show('Requests');
    await settled(t, 'Requests');
    const d = await editorOn(t, 'Requests');
    await t.user.click(within(d).getByRole('button', { name: /Visualisation$/ }));
    expect(await screen.findByRole('option', { name: 'Auto (Line)' })).toBeInTheDocument();
    await t.user.click(screen.getByRole('option', { name: 'Bars' }));
    expect(t.range).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      const p = preview(d);
      const f = t.engine.frames.findLast((x) => x.disposed === 0 && p.contains(x.canvas));
      expect((f?.last('setSpec')?.[0] as { kind?: string } | undefined)?.kind).toBe('bars');
    });
    expect(t.range).toHaveBeenCalledTimes(1);
  });

  it('scalar panel is an instant query', async () => {
    const t = openBoard([panel('p-1', 'Ratio', 'scalar(vector(1)) / 0')]);
    await ready('Ratio');
    show('Ratio');
    await waitFor(() => {
      expect(t.instant).toHaveBeenCalledTimes(1);
    });
    expect(t.instant.mock.calls[0]?.[1]).toEqual({
      query: 'scalar(vector(1)) / 0',
      atMs: T13,
      vars: {},
      stepMs: 15000,
      rangeMs: T13 - T12,
    } satisfies InstantRequest);
    const r = await (t.instant.mock.results[0]?.value as Promise<InstantResult>);
    expect(r.kind).toBe('scalar');
    expect(t.range).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(panelOf('Ratio')).toHaveAttribute('data-panel-vis', 'stat');
    });
  });

  // unit:stat-instant (#292): an instant stat sends one instant query at the window's end per run
  // and refresh, shows its value with no sparkline; the range mode is unchanged.
  it('instant stat: one instant query per refresh, no sparkline', async () => {
    const t = openBoard([
      {
        ...panel('p-1', 'Free', 'node_memory_free_bytes', 'stat'),
        vis: { kind: 'stat', options: { queryType: 'instant' } },
      },
    ]);
    await ready('Free');
    show('Free');
    await waitFor(() => {
      expect(t.instant).toHaveBeenCalledTimes(1);
    });
    expect(t.instant.mock.calls[0]?.[1]).toMatchObject({
      query: 'node_memory_free_bytes',
      atMs: T13,
    });
    expect(t.range).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(panelOf('Free')).toHaveAttribute('data-panel-vis', 'stat');
    });
    await waitFor(() => {
      const f = frameOf(t, 'Free');
      const spec = f?.last('setSpec')?.[0];
      expect(spec).toMatchObject({ kind: 'stat', graphMode: 'none' });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(t.instant).toHaveBeenCalledTimes(2);
    });
    expect(t.range).not.toHaveBeenCalled();
  });

  // unit:table-instant (T22-020): an instant table sends one instant query at the window's end per
  // run and refresh, and lists its series; the range mode is unchanged.
  it('instant table: one instant query per refresh, rows from its answer', async () => {
    const t = openBoard([
      {
        ...panel('p-1', 'Targets', 'up', 'table'),
        vis: { kind: 'table', options: { queryType: 'instant' } },
      },
    ]);
    await ready('Targets');
    show('Targets');
    await waitFor(() => {
      expect(t.instant).toHaveBeenCalledTimes(1);
    });
    expect(t.instant.mock.calls[0]?.[1]).toMatchObject({ query: 'up', atMs: T13 });
    expect(t.range).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(panelOf('Targets').querySelector('[role="grid"]')).not.toBeNull();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(t.instant).toHaveBeenCalledTimes(2);
    });
    expect(t.range).not.toHaveBeenCalled();
  });

  it('states without a request', async () => {
    const t = openBoard([
      panel('p-1', 'Empty', ''),
      panel('p-3', 'Stream', 'up', 'logs'),
      panel('p-4', 'Region', 'up{r="$region"}'),
    ]);
    await ready('Empty', 'Stream', 'Region');
    show('Empty', 'Stream', 'Region');
    const texts = {
      Empty: 'Add a query',
      Stream: 'A metric query has no log lines. Choose Auto or a chart.',
      Region: 'Set a value for $region to run this panel',
    };
    for (const [title, text] of Object.entries(texts)) {
      expect(await within(panelOf(title)).findByText(text), title).toBeInTheDocument();
    }
    await settledLanguage();
    expect(t.range).not.toHaveBeenCalled();
    expect(t.instant).not.toHaveBeenCalled();
    cleanup();

    lang.reject = true;
    resetQueryLanguages();
    const u = openBoard([panel('p-1', 'Broken', 'x')]);
    await ready('Broken');
    show('Broken');
    expect(
      await within(panelOf('Broken')).findByText(
        'PromQL support could not be loaded. Reload the page.',
      ),
    ).toBeInTheDocument();
    await flush();
    expect(u.range).not.toHaveBeenCalled();
    expect(panelState('Broken')).toBe('langFailed');
  });

  // #888 A3a (VIZ-151).
  it('states are apart: loading, empty, an error and an unset variable; no live region', async () => {
    const t = openBoard([
      panel('p-1', 'Out', 'out'),
      panel('p-2', 'Nothing', 'nothing'),
      panel('p-3', 'Failed', 'failed'),
      panel('p-4', 'Region', 'up{r="$region"}'),
      panel('p-5', 'Rows', 'nothing', 'table'),
      panel('p-6', 'Heat', 'nothing', 'heatmap'),
    ]);
    t.range.mockImplementation((_t, req) =>
      req.query === 'out'
        ? new Promise(() => undefined)
        : req.query === 'failed'
          ? Promise.reject(new ApiError('unavailable', 'down'))
          : Promise.resolve({ ...R_A, series: [] }),
    );
    const titles = ['Out', 'Nothing', 'Failed', 'Region', 'Rows', 'Heat'];
    await ready(...titles);
    show(...titles);
    const states = {
      Out: ['loading', 'Loading'],
      Nothing: ['noData', 'Nothing in this time range'],
      Region: ['variable', 'Set a value for $region to run this panel'],
      Rows: ['noData', 'Nothing in this time range'],
      Heat: ['noData', 'Nothing in this time range'],
    } as const;
    for (const [title, [state, text]] of Object.entries(states)) {
      await waitFor(() => {
        expect(panelState(title), title).toBe(state);
      });
      const el = within(panelOf(title)).getByText(text);
      expect(el.closest('[role=status], [role=alert], [aria-live]'), title).toBeNull();
    }
    await waitFor(() => {
      expect(panelState('Failed')).toBe('error');
    });
    for (const title of ['Out', 'Failed', 'Region']) {
      expect(within(panelOf(title)).queryByText('No data'), title).toBeNull();
    }
    for (const title of ['Nothing', 'Rows', 'Heat']) {
      expect(within(panelOf(title)).getByText('No data'), title).toBeInTheDocument();
      expect(panelOf(title).querySelector('canvas'), title).toBeNull();
      expect(panelOf(title)).not.toHaveAttribute('data-stat-state');
    }
  });

  it('data back in an empty panel: "No data" until the chart has drawn, then Loading is its own', async () => {
    let now = T;
    const t = openBoard([panel('p-1', 'Mem', 'node_memory_free_bytes', 'line')], {
      search: REL,
      now: () => now,
    });
    t.range.mockResolvedValueOnce({ ...R_A, series: [] }).mockResolvedValue(R_A);
    await ready('Mem');
    show('Mem');
    await waitFor(() => {
      expect(panelState('Mem')).toBe('noData');
    });
    now += 10_000;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(panelState('Mem')).toBe('frame');
    });
    const pending = panelOf('Mem').querySelector('[data-chart-pending]');
    expect(pending).toHaveTextContent('No data');
    expect(within(panelOf('Mem')).queryByText('Loading')).toBeNull();
    await settled(t, 'Mem');
    expect(within(panelOf('Mem')).queryByText('No data')).toBeNull();
    // A resize clears the canvas: that cover is not "No data" any more.
    const host = panelOf('Mem').querySelector('[data-chart-frame]');
    if (host === null) throw new Error('no chart');
    act(() => {
      resizeOf(host, 300, 150);
    });
    expect(within(panelOf('Mem')).queryByText('No data')).toBeNull();
  });

  it.each(['line', 'stateTimeline', 'bars'] as const)(
    'data back in an empty %s: its legend and lines move the chart, and "Loading" never shows',
    async (kind) => {
      let now = T;
      const t = openBoard([panel('p-1', 'Mem', 'node_memory_free_bytes', kind)], {
        search: REL,
        now: () => now,
      });
      t.range.mockResolvedValueOnce({ ...R_A, series: [] }).mockResolvedValue(R_A);
      await ready('Mem');
      show('Mem');
      await waitFor(() => {
        expect(panelState('Mem')).toBe('noData');
      });
      now += 10_000;
      fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
      await settled(t, 'Mem');
      const host = panelOf('Mem').querySelector('[data-chart-frame]');
      if (host === null) throw new Error('no chart');
      const cover = () => panelOf('Mem').querySelector('[data-chart-pending]')?.textContent;
      // What the first draw tells makes a pager or a meter line, which takes height from the chart.
      act(() => {
        resizeOf(host, 400, 170);
      });
      expect(cover() ?? '').toBe('');
      act(() => {
        frameOf(t, 'Mem')?.draw();
      });
      // Later on a cover is the chart's own again.
      await act(async () => {
        await new Promise((r) => setTimeout(r, 1_100));
      });
      act(() => {
        resizeOf(host, 300, 150);
      });
      expect(cover()).toBe('Loading');
    },
  );

  it('a pie panel runs its query: no kind is pending since #175', async () => {
    const t = openBoard([panel('p-2', 'Share', 'sum by (version) (up)', 'pie')]);
    await ready('Share');
    show('Share');
    await calls(t, 1);
    await waitFor(() => {
      expect(panelState('Share')).toBe('frame');
    });
  });

  it('waits for language and width', async () => {
    const gate = deferred<undefined>();
    lang.hold = gate.promise.then(() => undefined);
    const t = openBoard([panel('p-1', 'Up', 'up')]);
    await ready('Up');
    show('Up');
    await flush();
    expect(t.range).not.toHaveBeenCalled();
    gate.resolve(undefined);
    await calls(t, 1);
    cleanup();

    lang.hold = null;
    const u = openBoard([panel('p-1', 'Up', 'up')]);
    await screen.findByRole('heading', { level: 3, name: 'Up' });
    act(() => {
      resizeAll(0, 0);
    });
    show('Up');
    await settledLanguage();
    expect(u.range).not.toHaveBeenCalled();
    cleanup();

    const v = openBoard([panel('p-1', 'Up', 'up')]);
    vi.spyOn(v.api, 'promMetadata').mockImplementation(() => new Promise(() => undefined));
    await ready('Up');
    show('Up');
    await calls(v, 1);
  });
});

describe('visible-only queries', () => {
  const four = () => [
    panel('p-1', 'One', 'm1'),
    panel('p-2', 'Two', 'm2'),
    panel('p-3', 'Three', 'm3'),
    panel('p-4', 'Four', 'm4'),
  ];

  it('off-screen panels do not query', async () => {
    const t = openBoard(four());
    await ready('One', 'Two', 'Three', 'Four');
    show('One', 'Two');
    await calls(t, 2);
    expect(reqs(t).map((r) => r.query)).toEqual(['m1', 'm2']);
    show('Three');
    await calls(t, 3);
    expect(reqs(t)[2]?.query).toBe('m3');
    hide('One');
    show('One');
    await flush();
    expect(t.range).toHaveBeenCalledTimes(3);
    expect(observedCount()).toBe(4);
  });

  it('off-screen tables, pies, histograms and timelines do not query either', async () => {
    const t = openBoard([
      panel('p-1', 'One', 'm1'),
      panel('p-2', 'Table', 'm2', 'table'),
      panel('p-3', 'Pie', 'm3', 'pie'),
      panel('p-4', 'Histogram', 'm4', 'histogram'),
      panel('p-5', 'Timeline', 'm5', 'stateTimeline'),
    ]);
    await ready('One', 'Table', 'Pie', 'Histogram', 'Timeline');
    show('One');
    await calls(t, 1);
    await flush();
    expect(t.range).toHaveBeenCalledTimes(1);
    expect(t.instant).not.toHaveBeenCalled();
    show('Table');
    await calls(t, 2);
    expect(reqs(t)[1]?.query).toBe('m2');
    show('Pie', 'Histogram', 'Timeline');
    await calls(t, 5);
  });

  it('no IntersectionObserver: every panel queries', async () => {
    uninstallIntersectionObserver();
    const t = openBoard(four().slice(0, 3));
    await ready('One', 'Two', 'Three');
    await calls(t, 3);
  });
});

describe('time changes and refresh', () => {
  const memory = () => [
    // Two queries: panels that send the same request at once share one fetch.
    panel('p-1', 'Mem A', 'node_memory_free_bytes'),
    panel('p-2', 'Mem B', 'node_memory_free_bytes{instance="b"}'),
  ];

  it('time change aborts in-flight', async () => {
    const t = openBoard([panel('p-1', 'Requests', 'node_memory_free_bytes')]);
    const h = holdRange(t);
    await ready('Requests');
    show('Requests');
    await calls(t, 1);
    windowKey('[');
    await calls(t, 2);
    expect(h.held[0]?.signal?.aborted).toBe(true);
    expect(h.held[1]?.req.fromMs).toBe(T12 - 3_600_000);
    await h.held[1]?.resolve(R_B);
    await waitFor(() => {
      expect(seriesValues(t, 'Requests')).toEqual([[10, 20, 30]]);
    });
  });

  it('window change keeps the chart', async () => {
    const t = openBoard([panel('p-1', 'Requests', 'node_memory_free_bytes')]);
    await ready('Requests');
    show('Requests');
    await settled(t, 'Requests');
    const f = frameOf(t, 'Requests');
    if (f === undefined) throw new Error('no frame');
    const frames = t.engine.frames.length;
    const h = holdRange(t);
    windowKey(']');
    await calls(t, 2);
    expect(within(panelOf('Requests')).queryByText('Loading')).toBeNull();
    expect(t.engine.frames).toHaveLength(frames);
    expect(f.disposed).toBe(0);
    // Due after 300 ms; seconds later it no longer tells anyone that the chart is loading.
    await waitFor(() => {
      expect(panelOf('Requests').querySelector('[data-shimmer]')).not.toBeNull();
    }, LATE);
    await h.held[0]?.resolve();
    expect(f.disposed).toBe(0);
  });

  it('refresh keeps quiet', async () => {
    let now = T;
    const t = openBoard([panel('p-1', 'Requests', 'node_memory_free_bytes')], {
      search: REL,
      now: () => now,
    });
    await ready('Requests');
    show('Requests');
    await settled(t, 'Requests');
    const h = holdRange(t);
    now += 10_000;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await calls(t, 2);
    // A refresh moved the window forward: the chart stays as it is, with no shimmer.
    await new Promise((r) => setTimeout(r, 450));
    expect(panelOf('Requests').querySelector('[data-shimmer]')).toBeNull();
    expect(within(panelOf('Requests')).queryByText('Loading')).toBeNull();
    await h.held[0]?.resolve();
  });

  it('refresh absolute: button', async () => {
    const t = openBoard(memory());
    t.range.mockResolvedValueOnce(R_A).mockResolvedValueOnce(R_A).mockResolvedValue(R_B);
    await ready('Mem A', 'Mem B');
    show('Mem A', 'Mem B');
    await calls(t, 2);
    for (const title of ['Mem A', 'Mem B']) {
      await waitFor(() => {
        expect(seriesValues(t, title)).toEqual([[1, 2, 3]]);
      });
    }
    const key = (lastData(t, 'Mem A') as Extract<FrameData, { kind: 'series' }>).series[0]?.key;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await calls(t, 4);
    const [a, b, c, d] = reqs(t);
    expect([c?.query, d?.query].sort()).toEqual([a?.query, b?.query].sort());
    for (const r of [c, d]) {
      expect([r?.fromMs, r?.toMs]).toEqual([a?.fromMs, a?.toMs]);
    }
    expect([b?.fromMs, b?.toMs]).toEqual([T12, T13]);
    for (const title of ['Mem A', 'Mem B']) {
      await waitFor(() => {
        expect(seriesValues(t, title)).toEqual([[10, 20, 30]]);
      });
      const s = lastData(t, title) as Extract<FrameData, { kind: 'series' }>;
      expect(s.series[0]?.key).toBe(key);
    }
  });

  it('refresh absolute: interval', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const t = openBoard(memory(), { search: ABS.replace('refresh=off', 'refresh=10s') });
    t.range.mockResolvedValueOnce(R_A).mockResolvedValueOnce(R_A).mockResolvedValue(R_B);
    await ready('Mem A', 'Mem B');
    show('Mem A', 'Mem B');
    await calls(t, 2);
    await waitFor(() => {
      expect(seriesValues(t, 'Mem B')).toEqual([[1, 2, 3]]);
    });
    act(() => {
      vi.advanceTimersByTime(9_999);
    });
    await flush();
    expect(t.range).toHaveBeenCalledTimes(2);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    await calls(t, 4);
    for (const title of ['Mem A', 'Mem B']) {
      await waitFor(() => {
        expect(seriesValues(t, title)).toEqual([[10, 20, 30]]);
      });
    }
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    await flush();
    expect(t.range).toHaveBeenCalledTimes(4);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => {
      await t.router.navigate(`/t/demo/board/b-1?${ABS}`, { replace: true });
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    await flush();
    expect(t.range).toHaveBeenCalledTimes(4);
  });

  it('refresh relative: button', async () => {
    let now = T;
    const t = openBoard(memory(), { search: REL, now: () => now });
    await ready('Mem A', 'Mem B');
    show('Mem A', 'Mem B');
    await calls(t, 2);
    await settled(t, 'Mem B');
    const before = reqs(t)[0]?.fromMs ?? 0;
    now += 1_000;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await calls(t, 4);
    await flush();
    expect(t.range).toHaveBeenCalledTimes(4);
    expect(
      reqs(t)
        .slice(2)
        .map((r) => r.fromMs),
    ).toEqual([before + 1_000, before + 1_000]);
    expect(signals(t).map((s) => s?.aborted ?? false)).toEqual([false, false, false, false]);
  });

  /** `slow` answers only when the test says; every other query from the stub. */
  function slowOne(t: ReturnType<typeof openBoard>) {
    const slow: {
      req: RangeRequest;
      signal: AbortSignal | undefined;
      resolve: (v: RangeResult) => Promise<void>;
    }[] = [];
    t.range.mockImplementation((tenant, req, signal) => {
      if (req.query !== 'slow')
        return StubApi.prototype.queryRange.call(t.api, tenant, req, signal);
      return new Promise<RangeResult>((res, rej) => {
        signal?.addEventListener('abort', () => {
          rej(new DOMException('aborted', 'AbortError'));
        });
        slow.push({
          req,
          signal,
          resolve: (v) =>
            act(async () => {
              res(v);
              await Promise.resolve();
            }),
        });
      });
    });
    const fast = () => reqs(t).filter((r) => r.query === 'fast');
    return { slow, fast };
  }

  it('a slow panel spans three ticks and shows; its neighbour refreshes on every tick', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now = T;
    const t = openBoard([panel('p-1', 'Slow', 'slow'), panel('p-2', 'Fast', 'fast')], {
      search: REL.replace('refresh=off', 'refresh=10s'),
      now: () => now,
    });
    const { slow, fast } = slowOne(t);
    await ready('Slow', 'Fast');
    show('Slow', 'Fast');
    await settled(t, 'Fast');
    expect(slow).toHaveLength(1);
    for (let k = 1; k <= 3; k++) {
      now += 10_000;
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      await waitFor(() => {
        expect(fast()).toHaveLength(1 + k);
      });
      await settled(t, 'Fast');
    }
    // Never cancelled, never sent again while in flight.
    expect(slow).toHaveLength(1);
    expect(slow[0]?.signal?.aborted).toBe(false);
    await slow[0]?.resolve(R_A);
    await waitFor(() => {
      expect(seriesValues(t, 'Slow')).toEqual([[1, 2, 3]]);
    });
    // The next tick refreshes it at the board's window.
    now += 10_000;
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    await waitFor(() => {
      expect(slow).toHaveLength(2);
    });
    expect(slow[1]?.req.toMs).toBe(fast().at(-1)?.toMs);
  });

  it('an absolute window: a multi-query panel with a slow slot refreshes none of its slots', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const multi: DataPanelSpec = {
      id: 'p-1',
      title: 'Multi',
      grid: { x: 0, y: 0, w: 6, h: 8 },
      queries: [
        { ref: 'A', lang: 'promql', text: 'slow' },
        { ref: 'B', lang: 'promql', text: 'settled' },
      ],
      vis: { kind: 'auto' },
    };
    const t = openBoard([multi, panel('p-2', 'Fast', 'fast')], {
      search: ABS.replace('refresh=off', 'refresh=10s'),
    });
    const { slow, fast } = slowOne(t);
    const settledSlot = () => reqs(t).filter((r) => r.query === 'settled');
    await ready('Multi', 'Fast');
    show('Multi', 'Fast');
    await settled(t, 'Fast');
    await waitFor(() => {
      expect(settledSlot()).toHaveLength(1);
    });
    expect(slow).toHaveLength(1);
    for (let k = 1; k <= 2; k++) {
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      await waitFor(() => {
        expect(fast()).toHaveLength(1 + k);
      });
      await settled(t, 'Fast');
    }
    // The busy panel's settled slot waits with its slow slot.
    expect(settledSlot()).toHaveLength(1);
    expect(slow).toHaveLength(1);
    expect(slow[0]?.signal?.aborted).toBe(false);
    await slow[0]?.resolve(R_A);
    await flush();
    expect(settledSlot()).toHaveLength(1);
    // The next tick refreshes both slots together.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    await waitFor(() => {
      expect(settledSlot()).toHaveLength(2);
      expect(slow).toHaveLength(2);
    });
  });

  it('a request that never settles times out, shows the error, and runs again on the next tick', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    requestTimeout.ms = 300;
    try {
      let now = T;
      const t = openBoard([panel('p-1', 'Slow', 'slow'), panel('p-2', 'Fast', 'fast')], {
        search: REL.replace('refresh=off', 'refresh=10s'),
        now: () => now,
      });
      const { slow } = slowOne(t);
      await ready('Slow', 'Fast');
      show('Slow', 'Fast');
      await waitFor(() => {
        expect(panelState('Slow')).toBe('error');
      });
      expect(within(panelOf('Slow')).getByText(/timed out|took too long/i)).toBeInTheDocument();
      expect(slow[0]?.signal?.aborted).toBe(true);
      now += 10_000;
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      await waitFor(() => {
        expect(slow).toHaveLength(2);
      });
    } finally {
      requestTimeout.ms = 60_000;
    }
  });

  it('Refresh now cancels a slow request and refetches every panel', async () => {
    let now = T;
    const t = openBoard([panel('p-1', 'Slow', 'slow'), panel('p-2', 'Fast', 'fast')], {
      search: REL,
      now: () => now,
    });
    const { slow, fast } = slowOne(t);
    await ready('Slow', 'Fast');
    show('Slow', 'Fast');
    await settled(t, 'Fast');
    now += 1_000;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(slow).toHaveLength(2);
      expect(fast()).toHaveLength(2);
    });
    expect(slow[0]?.signal?.aborted).toBe(true);
  });

  it('refresh relative: interval', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now = T;
    const t = openBoard(memory(), {
      search: REL.replace('refresh=off', 'refresh=10s'),
      now: () => now,
    });
    await ready('Mem A', 'Mem B');
    show('Mem A', 'Mem B');
    await calls(t, 2);
    await settled(t, 'Mem B');
    const start = reqs(t)[0]?.fromMs ?? 0;
    for (let k = 1; k <= 2; k++) {
      now += 10_000;
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      await calls(t, 2 + 2 * k);
      await flush();
      expect(t.range).toHaveBeenCalledTimes(2 + 2 * k);
      expect(
        reqs(t)
          .slice(-2)
          .map((r) => r.fromMs),
      ).toEqual([start + k * 10_000, start + k * 10_000]);
      await settled(t, 'Mem B');
    }
    expect(signals(t).some((s) => s?.aborted === true)).toBe(false);
  });

  it.each([
    ['ABS', 'button'],
    ['ABS', 'interval'],
    ['REL', 'button'],
    ['REL', 'interval'],
  ] as const)('refresh during the first load: %s, %s', async (win, how) => {
    if (how === 'interval') vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now = T;
    const base = win === 'ABS' ? ABS : REL;
    const search = how === 'interval' ? base.replace('refresh=off', 'refresh=10s') : base;
    const t = openBoard([panel('p-1', 'Requests', 'node_memory_free_bytes')], {
      search,
      now: () => now,
    });
    const h = holdRange(t);
    await ready('Requests');
    show('Requests');
    await calls(t, 1);
    now += 1_000;
    if (how === 'button') fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    else {
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      // An auto-refresh tick skips the panel with its load in flight: nothing cancelled or sent.
      await flush();
      expect(t.range).toHaveBeenCalledTimes(1);
      expect(h.held[0]?.signal?.aborted).toBe(false);
      // The load lands and shows; the next tick refreshes the panel.
      await h.held[0]?.resolve(R_A);
      await waitFor(() => {
        expect(seriesValues(t, 'Requests')).toEqual([[1, 2, 3]]);
      });
      await flush();
      expect(t.range).toHaveBeenCalledTimes(1);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
    }
    await calls(t, 2);
    await flush();
    expect(t.range).toHaveBeenCalledTimes(2);
    expect(h.held[0]?.signal?.aborted).toBe(how === 'button');
    const [a, b] = reqs(t);
    const shift = win === 'ABS' ? 0 : 1_000;
    expect(b?.fromMs).toBe((a?.fromMs ?? 0) + shift);
    expect(b?.toMs).toBe((a?.toMs ?? 0) + shift);
    await h.held[1]?.resolve(R_B);
    await waitFor(() => {
      expect(seriesValues(t, 'Requests')).toEqual([[10, 20, 30]]);
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['keys', 'history'] as const)('time change A → B → A re-queries: %s', async (how) => {
    const t = openBoard(memory());
    await ready('Mem A', 'Mem B');
    show('Mem A', 'Mem B');
    await calls(t, 2);
    await settled(t, 'Mem A');
    await settled(t, 'Mem B');
    windowKey('[');
    await calls(t, 4);
    await settled(t, 'Mem A');
    await settled(t, 'Mem B');
    await waitFor(() => {
      expect(panelOf('Mem B').querySelector('[data-shimmer]')).toBeNull();
    });
    const frames = t.engine.frames.length;
    const h = holdRange(t);
    if (how === 'keys') windowKey(']');
    else {
      await act(async () => {
        await t.router.navigate(-1);
      });
    }
    await calls(t, 6);
    expect(
      reqs(t)
        .slice(4)
        .map((r) => [r.fromMs, r.toMs]),
    ).toEqual([
      [T12, T13],
      [T12, T13],
    ]);
    expect(within(panelOf('Mem A')).queryByText('Loading')).toBeNull();
    expect(t.engine.frames).toHaveLength(frames);
    expect(signals(t).some((s) => s?.aborted === true)).toBe(false);
    for (const x of h.held) await x.resolve();
  });

  it('hidden panel on a cached window', async () => {
    const t = openBoard(memory());
    await ready('Mem A', 'Mem B');
    show('Mem A', 'Mem B');
    await calls(t, 2);
    await settled(t, 'Mem B');
    hide('Mem B');
    windowKey('[');
    await calls(t, 3);
    await settled(t, 'Mem A');
    windowKey(']');
    await calls(t, 4);
    await flush();
    show('Mem B');
    await calls(t, 5);
    expect([reqs(t)[4]?.fromMs, reqs(t)[4]?.toMs]).toEqual([T12, T13]);
    await settled(t, 'Mem B');
    hide('Mem B');
    show('Mem B');
    await flush();
    expect(t.range).toHaveBeenCalledTimes(5);
  });

  it.each(['ABS', 'REL'] as const)('no extra request within an epoch: %s', async (win) => {
    let now = T;
    const t = openBoard([panel('p-1', 'Requests', 'node_memory_free_bytes')], {
      search: win === 'ABS' ? ABS : REL,
      now: () => now,
    });
    await ready('Requests');
    show('Requests');
    await calls(t, 1);
    await settled(t, 'Requests');
    now += 1_000;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await calls(t, 2);
    await flush();
    hide('Requests');
    show('Requests');
    await flush();
    expect(t.range).toHaveBeenCalledTimes(2);
    windowKey('[');
    await calls(t, 3);
    await flush();
    hide('Requests');
    show('Requests');
    await flush();
    expect(t.range).toHaveBeenCalledTimes(3);
  });

  it('reopening a board re-queries', async () => {
    const t = openBoard(memory());
    await ready('Mem A', 'Mem B');
    show('Mem A', 'Mem B');
    await calls(t, 2);
    await settled(t, 'Mem B');
    await act(async () => {
      await t.router.navigate(`/t/demo/boards?${ABS}`);
    });
    await screen.findByRole('heading', { level: 1, name: 'Boards' });
    await act(async () => {
      await t.router.navigate(`/t/demo/board/b-1?${ABS}`);
    });
    await ready('Mem A', 'Mem B');
    show('Mem A', 'Mem B');
    await calls(t, 4);
    expect(
      reqs(t)
        .slice(2)
        .map((r) => [r.fromMs, r.toMs]),
    ).toEqual([
      [T12, T13],
      [T12, T13],
    ]);
  });

  it('refresh reaches off-screen panels later', async () => {
    const t = openBoard(memory());
    await ready('Mem A', 'Mem B');
    show('Mem A', 'Mem B');
    await calls(t, 2);
    await settled(t, 'Mem B');
    hide('Mem B');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await calls(t, 3);
    await flush();
    expect(t.range).toHaveBeenCalledTimes(3);
    show('Mem B');
    await calls(t, 4);
    await settled(t, 'Mem B');
    hide('Mem B');
    show('Mem B');
    await flush();
    expect(t.range).toHaveBeenCalledTimes(4);
  });

  it('shimmer after 300 ms', async () => {
    const t = openBoard([panel('p-1', 'Requests', 'node_memory_free_bytes')]);
    await ready('Requests');
    show('Requests');
    await settled(t, 'Requests');
    const h = holdRange(t);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      windowKey(']');
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(h.held).toHaveLength(1);
    const shimmer = () => panelOf('Requests').querySelector('[data-shimmer]');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(299);
    });
    expect(shimmer()).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(shimmer()).not.toBeNull();
    expect(panelOf('Requests').querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(panelOf('Requests').querySelector('[role="progressbar"]')).toBeNull();
    await act(async () => {
      await h.held[0]?.resolve(R_B);
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(shimmer()).toBeNull();
  });
});

describe('event markers (#64 Part C)', () => {
  const marker = {
    items: [
      {
        id: 'a1',
        at: T12 + 900_000,
        end_at: null,
        kind: 'deploy' as const,
        text: 'v2.31',
        tags: [],
        entity: null,
      },
    ],
    truncated: false,
    applied: {},
    next: null,
    orgWideHidden: 0,
  };

  it('events notices', async () => {
    const failed = openBoard([panel('p-1', 'Mem', 'node_memory_free_bytes')]);
    vi.spyOn(failed.api, 'listAnnotations').mockRejectedValue(new Error('down'));
    await ready('Mem');
    show('Mem');
    await settled(failed, 'Mem');
    await waitFor(() => {
      expect(document.querySelector('[data-board-events-notice]')).toHaveTextContent(
        'Events could not be loaded.',
      );
    });
    expect(document.querySelector('[data-board-events-notice]')).toHaveAttribute('role', 'status');
    expect(panelState('Mem')).toBe('frame');
    cleanup();

    const many = openBoard([panel('p-1', 'Mem', 'node_memory_free_bytes')]);
    vi.spyOn(many.api, 'listAnnotations').mockResolvedValue({
      ...marker,
      truncated: true,
      next: { at: T12 + 900_000, id: 'a1' },
    });
    await ready('Mem');
    show('Mem');
    await settled(many, 'Mem');
    await waitFor(() => {
      expect(document.querySelector('[data-board-events-notice]')).toHaveTextContent(
        'Showing the newest 500 events in this time range.',
      );
    });
  });

  it('panels receive markers', async () => {
    const hist = 'sum by (le) (rate(http_request_duration_seconds_bucket[5m]))';
    const t = openBoard([
      panel('p-1', 'Line', 'node_memory_free_bytes', 'line'),
      panel('p-2', 'Bars', 'node_memory_free_bytes', 'bars'),
      panel('p-3', 'Heat', hist),
      panel('p-4', 'Stat', 'node_memory_free_bytes', 'stat'),
    ]);
    t.range.mockImplementation((tenant, req, s) =>
      req.query.includes('_bucket')
        ? Promise.resolve(R_H1)
        : StubApi.prototype.queryRange.call(t.api, tenant, req, s),
    );
    vi.spyOn(t.api, 'listAnnotations').mockResolvedValue(marker);
    const titles = ['Line', 'Bars', 'Heat', 'Stat'];
    await ready(...titles);
    show(...titles);
    for (const title of titles) await settled(t, title);
    await waitFor(() => {
      for (const title of titles) {
        const m = frameOf(t, title)?.last('setEvents')?.[0] as
          readonly { id: string }[] | undefined;
        expect(
          m?.map((x) => x.id),
          title,
        ).toEqual(['a1']);
      }
    });
    const refs = new Set(titles.map((title) => frameOf(t, title)?.last('setEvents')?.[0]));
    expect(refs.size).toBe(1);
  });

  it('section-only board loads markers', async () => {
    const seed = boardWith([], {
      sections: [
        {
          id: 's-1',
          title: 'Section',
          collapsed: false,
          panels: [panel('p-1', 'Inner', 'node_memory_free_bytes', 'line')],
        },
      ],
    });
    const t = openBoard([], { seed });
    const spy = vi.spyOn(t.api, 'listAnnotations').mockResolvedValue(marker);
    await ready('Inner');
    show('Inner');
    await settled(t, 'Inner');
    await waitFor(() => {
      const m = frameOf(t, 'Inner')?.last('setEvents')?.[0] as
        readonly { id: string }[] | undefined;
      expect(m?.map((x) => x.id)).toEqual(['a1']);
    });
    expect(spy).toHaveBeenCalledTimes(1);
    cleanup();

    const collapsed = boardWith([], {
      sections: [
        {
          id: 's-1',
          title: 'Section',
          collapsed: true,
          panels: [panel('p-1', 'Inner', 'node_memory_free_bytes', 'line')],
        },
      ],
    });
    const c = openBoard([], { seed: collapsed });
    const cs = vi.spyOn(c.api, 'listAnnotations').mockResolvedValue(marker);
    await screen.findByRole('button', { name: /Section/ });
    await waitFor(() => {
      expect(cs).toHaveBeenCalledTimes(1);
    });
  });
});
