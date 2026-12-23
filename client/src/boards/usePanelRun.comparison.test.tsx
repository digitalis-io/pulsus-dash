/**
 * #828: a panel's value doesn't wait for the figure it is compared with. The value shows as soon as
 * it is there, with its comparison pending, and the comparison is added when it lands: always the
 * one that was asked for with that value.
 */
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError, type DataPanelSpec, type RangeRequest } from '../api/types';
import { Providers } from '../app/providers';
import type { RangeResult } from '../data/decode';
import { createRangeStore } from '../data/rangeStore';
import { createClock } from '../state/clock';
import { useTimeContext } from '../state/useTimeContext';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { BY_VERSION_Q, rangeByVersion } from '../test/rangeFixtures';
import type { ExploreResult } from '../vis/autovis';
import { BoardRunProvider } from './boardRun';
import { usePanelTime } from './heldTime';
import type { PanelOutcome } from './panelRun';
import { usePanelRun, type PanelRun } from './usePanelRun';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 12);
const REL = '/t/demo/x?from=now-1h&to=now&refresh=off';
const ABS = '/t/demo/x?from=2026-12-01T10:00:00.000Z&to=2026-12-01T11:00:00.000Z&refresh=off';
const ABS2 = '/t/demo/x?from=2026-12-01T08:00:00.000Z&to=2026-12-01T09:00:00.000Z&refresh=off';
const busy = () => new ApiError('busy', 'too many queries');
/** Past the first wait (0.5 s, no spread here). */
const SOON = { timeout: 1_500 };

const pause = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

interface Call {
  readonly req: RangeRequest;
  readonly signal: AbortSignal | undefined;
  /** The comparison's: a day before the other's. */
  readonly shifted: boolean;
  resolve(r: RangeResult): void;
  reject(e: unknown): void;
}

/** The first series' first value over its fixture's: which answer a result is (`rangeByVersion(n)`). */
function answerOf(r: ExploreResult): number {
  const of = (x: ExploreResult | RangeResult): number => {
    const s = (x as { series: readonly { values: ArrayLike<number> }[] }).series;
    return Math.max(...s.map((one) => one.values[0] ?? NaN));
  };
  return Math.round((of(r) / of(rangeByVersion(1))) * 100) / 100;
}

/** `value/comparison` of an outcome: the numbers of their answers, or the comparison's state. */
function shownAs(o: PanelOutcome | null | undefined): string {
  if (o === null || o === undefined) return 'none';
  const b = o.baseline;
  return `${String(answerOf(o.result))}/${typeof b === 'object' ? String(answerOf(b)) : String(b)}`;
}

function mount(vis: DataPanelSpec['vis'], url = REL, prepare?: (api: StubApi) => void) {
  installResizeObserver();
  const api = new StubApi();
  prepare?.(api);
  const calls: Call[] = [];
  vi.spyOn(api, 'queryRange').mockImplementation(
    (_t, req, signal) =>
      new Promise<RangeResult>((resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
        const newest = Math.max(req.toMs, ...calls.map((c) => c.req.toMs));
        calls.push({ req, signal, shifted: req.toMs < newest - DAY / 2, resolve, reject });
      }),
  );
  const panel: DataPanelSpec = {
    id: 'p',
    title: 'p',
    grid: { x: 0, y: 0, w: 6, h: 6 },
    query: { lang: 'promql', text: BY_VERSION_Q },
    vis,
  };
  /** Every picture the panel showed, in order, without repeats. */
  const shown: string[] = [];
  const at: { run: PanelRun | null; ctx: ReturnType<typeof useTimeContext> | null } = {
    run: null,
    ctx: null,
  };
  let show: (on: boolean) => void = () => undefined;
  let compareWith: (offset: '1d' | '7d' | '28d') => void = () => undefined;
  function Run() {
    const [on, setOn] = useState(true);
    show = setOn;
    const [offset, setOffset] = useState<'1d' | '7d' | '28d' | null>(null);
    compareWith = setOffset;
    const shownPanel = useMemo<DataPanelSpec>(
      () =>
        offset === null
          ? panel
          : { ...panel, vis: { kind: 'stat', options: { baselineOffset: offset } } },
      [offset],
    );
    at.ctx = useTimeContext();
    const time = usePanelTime('p');
    const run = usePanelRun({
      tenant: 'demo',
      panel: shownPanel,
      text: BY_VERSION_Q,
      enabled: on,
      widthPx: 600,
      time,
    });
    at.run = run;
    const s = shownAs(run.outcome);
    if (shown.at(-1) !== s) shown.push(s);
    return null;
  }
  let now = NOW;
  const router = createMemoryRouter(
    [
      {
        path: '/t/:tenant/x',
        element: (
          <BoardRunProvider tenant="demo" vars={new Map()} timeReady>
            <Run />
          </BoardRunProvider>
        ),
      },
    ],
    { initialEntries: [url] },
  );
  const view = render(
    <Providers
      deps={{
        api,
        queryClient: new QueryClient(),
        clock: createClock(() => now),
        timeZone: 'UTC',
        rangeStore: createRangeStore({ api, enabled: false }),
      }}
    >
      <RouterProvider router={router} />
    </Providers>,
  );
  return {
    calls,
    shown,
    run: () => at.run,
    /** The panel shows `value/comparison` (`shownAs`). */
    shows: (as: string, o?: { timeout: number }) =>
      waitFor(() => {
        expect(shownAs(at.run?.outcome)).toBe(as);
      }, o),
    /** The requests still to be answered. */
    sent: async (n: number, o?: { timeout: number }) => {
      await waitFor(() => {
        expect(calls).toHaveLength(n);
      }, o);
    },
    answer: (i: number, r: number | Error) =>
      act(async () => {
        if (typeof r === 'number') calls[i]?.resolve(rangeByVersion(r));
        else calls[i]?.reject(r);
        await new Promise((done) => setTimeout(done, 0));
      }),
    show: (on: boolean) => {
      act(() => {
        show(on);
      });
    },
    /** The editor's Baseline: another offset. */
    compareWith: (offset: '1d' | '7d' | '28d') => {
      act(() => {
        compareWith(offset);
      });
    },
    /** A refresh `ms` later: the user's (Refresh now) or an auto-refresh tick. */
    refresh: (ms: number, manual: boolean) =>
      act(async () => {
        now += ms;
        if (manual) at.ctx?.refreshNow();
        else at.ctx?.refreshTick();
        await new Promise((done) => setTimeout(done, 0));
      }),
    go: (to: string) => act(() => router.navigate(to)),
    unmount: view.unmount,
  };
}

const STAT = { kind: 'stat', options: { baselineOffset: '1d' } } as const;

describe('unit:value-first (#828)', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['a stat', STAT],
    ['a gauge', { kind: 'gauge', options: { baselineOffset: '1d' } }],
    ['a bullet', { kind: 'bullet', options: { baselineOffset: '1d' } }],
    ['a bar chart', { kind: 'barchart', options: { baselineOffset: '1d' } }],
  ] as const)('%s shows its value at once, then its comparison', async (_name, vis) => {
    const m = mount(vis);
    await m.sent(2);
    expect(m.calls.map((c) => c.shifted)).toEqual([false, true]);
    await m.answer(0, 1);
    await m.shows('1/pending');
    // The value is in: the panel is not loading, so a chart that follows a refresh draws it.
    expect(m.run()?.fetching).toBe(false);
    const value = m.run()?.outcome?.result;
    await pause(400);
    await m.answer(1, 0.5);
    await m.shows('1/0.5');
    // The same value: only the comparison is new.
    expect(m.run()?.outcome?.result).toBe(value);
    expect(m.run()?.fetching).toBe(false);
    expect(m.calls).toHaveLength(2);
  });

  it('an instant stat shows its value at once too', async () => {
    let land: () => void = () => undefined;
    const later = new Promise<void>((r) => {
      land = r;
    });
    const at: number[] = [];
    const vis = { kind: 'stat', options: { baselineOffset: '1d', queryType: 'instant' } } as const;
    const m = mount(vis, REL, (api) => {
      const real = api.queryInstant.bind(api);
      vi.spyOn(api, 'queryInstant').mockImplementation(async (...a) => {
        at.push(a[1].atMs);
        if (a[1].atMs < NOW - HOUR) await later;
        return real(...a);
      });
    });
    await waitFor(() => {
      expect(m.run()?.outcome?.baseline).toBe('pending');
    });
    expect(at).toEqual([NOW, NOW - DAY]);
    await act(async () => {
      land();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(m.run()?.outcome?.baseline).toBeTypeOf('object');
    });
  });

  it('both refused once: both show within seconds, without a refresh', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(0, busy());
    await m.answer(1, busy());
    await m.sent(4, SOON);
    const value = m.calls.findIndex((c, i) => i > 1 && !c.shifted);
    await m.answer(value, 1);
    await m.shows('1/pending');
    await m.answer(value === 2 ? 3 : 2, 0.5);
    await m.shows('1/0.5');
    expect(m.run()?.error).toBeNull();
  });

  it('a refused comparison is asked for again after the value, up to three times', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(0, 1);
    for (let i = 1; i <= 4; i++) {
      await m.sent(i + 1, { timeout: 3_000 });
      await m.shows('1/pending');
      await m.answer(i, busy());
    }
    await m.shows('1/failed');
    await pause(100);
    expect(m.calls.filter((c) => c.shifted)).toHaveLength(4);
    expect(m.calls).toHaveLength(5);
  }, 10_000);

  it('a comparison that fails otherwise is not asked for again', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.answer(1, new ApiError('unavailable', 'down'));
    await m.shows('1/failed');
    await pause(700);
    expect(m.calls).toHaveLength(2);
  });

  it('refused off screen, it is asked for when the panel returns; the value stays', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.answer(1, busy());
    m.show(false);
    await pause(700);
    expect(m.calls).toHaveLength(2);
    await m.shows('1/pending');
    m.show(true);
    await m.sent(4);
    await m.shows('1/pending');
    await m.answer(2, 2);
    await m.answer(3, 2.5);
    await m.shows('2/2.5');
    expect(m.shown).not.toContain('2/0.5');
  });

  it('refused off screen, it is asked for again when the panel is back before its value', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(1, busy());
    m.show(false);
    await pause(200);
    m.show(true);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.sent(3, SOON);
    expect(m.calls[2]?.shifted).toBe(true);
    // It is sent, not waiting: a tick lets it land.
    await m.refresh(30_000, false);
    await pause(50);
    expect(m.calls).toHaveLength(3);
    await m.answer(2, 0.5);
    await m.shows('1/0.5');
    expect(m.calls).toHaveLength(3);
  });

  it('a comparison that keeps failing: its note stays through the refreshes', async () => {
    const m = mount(STAT);
    const down = new ApiError('unavailable', 'down');
    for (let i = 0; i < 3; i++) {
      if (i > 0) await m.refresh(60_000, false);
      await m.sent(2 * i + 2);
      await m.answer(2 * i, i + 1);
      await m.shows(i === 0 ? '1/pending' : `${String(i + 1)}/failed`);
      await pause(30);
      await m.answer(2 * i + 1, down);
      await m.shows(`${String(i + 1)}/failed`);
    }
    // The value never waits for it, and nothing but the value changes.
    expect(m.shown).toEqual(['none', '1/pending', '1/failed', '2/failed', '3/failed']);
    // It answers again: the comparison shows.
    await m.refresh(60_000, false);
    await m.sent(8);
    await m.answer(6, 4);
    await m.shows('4/failed');
    await m.answer(7, 4.5);
    await m.shows('4/4.5');
  });

  it('a tick supersedes a comparison that only waits to be asked for again', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.answer(1, new ApiError('busy', 'busy', { detail: { hint: { retryAfter: '5' } } }));
    await m.refresh(30_000, false);
    await m.sent(4);
    expect(m.calls[3]?.req.toMs).toBe(NOW + 30_000 - DAY);
    await m.answer(2, 2);
    await m.shows('2/pending');
    await m.answer(3, 2.5);
    await m.shows('2/2.5');
    expect(m.shown).toEqual(['none', '1/pending', '2/pending', '2/2.5']);
  });

  it('a tick over a fixed range does too, and lets one that is sent land', async () => {
    const m = mount(STAT, ABS);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.refresh(30_000, false);
    await pause(50);
    expect(m.calls).toHaveLength(2);
    await m.answer(1, busy());
    await m.refresh(30_000, false);
    await m.sent(4);
    await m.answer(2, 2);
    await m.answer(3, 2.5);
    await m.shows('2/2.5');
    await pause(700);
    expect(m.calls).toHaveLength(4);
  });

  it('leaving the board ends the wait of the comparison', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.answer(1, busy());
    m.unmount();
    await pause(700);
    expect(m.calls).toHaveLength(2);
  });

  it('an auto-refresh tick lets a comparison land; the next tick asks for both again', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.refresh(30_000, false);
    expect(m.calls).toHaveLength(2);
    expect(m.calls[1]?.signal?.aborted).toBe(false);
    await m.answer(1, 0.5);
    await m.shows('1/0.5');
    await m.refresh(30_000, false);
    await m.sent(4);
    expect(m.calls[2]?.req.toMs).toBe(NOW + 60_000);
    expect(m.calls[3]?.req.toMs).toBe(NOW + 60_000 - DAY);
  });

  it.each([
    ['a relative range', REL],
    ['a fixed range', ABS],
  ])('Refresh now, %s: never a new value with an old comparison', async (_name, url) => {
    const m = mount(STAT, url);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.refresh(60_000, true);
    await m.sent(4);
    // The old comparison is dropped; the value on screen stays, and the panel loads again.
    expect(m.calls[1]?.signal?.aborted).toBe(true);
    await m.answer(1, 1.5);
    await m.shows('1/pending');
    expect(m.run()?.fetching).toBe(true);
    await m.answer(2, 2);
    await m.shows('2/pending');
    expect(m.run()?.fetching).toBe(false);
    await m.answer(3, 2.5);
    await m.shows('2/2.5');
    // The next one: the comparison answers first, and waits for its value.
    await m.refresh(60_000, true);
    await m.sent(6);
    await m.answer(5, 3.5);
    await m.shows('2/2.5');
    await m.answer(4, 3);
    await m.shows('3/3.5');
    expect(m.shown).toEqual(['none', '1/pending', '2/pending', '2/2.5', '3/3.5']);
  });

  it('a refresh whose comparison follows its value shortly shows them together', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.answer(1, 1.5);
    await m.shows('1/1.5');
    await m.refresh(60_000, true);
    await m.sent(4);
    await m.answer(2, 2);
    await pause(50);
    await m.shows('1/1.5');
    await m.answer(3, 2.5);
    await m.shows('2/2.5');
    expect(m.shown).toEqual(['none', '1/pending', '1/1.5', '2/2.5']);
  });

  it('a refresh whose comparison is slow keeps the earlier pair, for 5 s at most', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.answer(1, 1.5);
    await m.shows('1/1.5');
    await m.refresh(60_000, true);
    await m.sent(4);
    await m.answer(2, 2);
    await pause(4_000);
    await m.shows('1/1.5');
    expect(m.run()?.fetching).toBe(true);
    await waitFor(
      () => {
        expect(m.shown.at(-1)).toBe('2/pending');
      },
      { timeout: 2_500 },
    );
    expect(m.run()?.fetching).toBe(false);
    await m.answer(3, 2.5);
    await m.shows('2/2.5');
  }, 12_000);

  it('a new range shows its value at once, over a value with its comparison too', async () => {
    const m = mount(STAT, ABS);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.answer(1, 1.5);
    await m.shows('1/1.5');
    await m.go(ABS2);
    await m.sent(4);
    await m.answer(2, 2);
    await m.shows('2/pending');
    await m.answer(3, 2.5);
    await m.shows('2/2.5');
  });

  it('another offset shows the value at once, and not that its comparison failed', async () => {
    const m = mount(STAT);
    await m.sent(2);
    await m.answer(0, 1);
    await m.shows('1/pending');
    await m.answer(1, 1.5);
    await m.shows('1/1.5');
    m.compareWith('7d');
    await m.sent(4);
    expect(m.calls[3]?.req.toMs).toBe(NOW - 7 * DAY);
    await m.answer(2, 2);
    await m.shows('2/pending', SOON);
    await m.answer(3, new ApiError('unavailable', 'down'));
    await m.shows('2/failed');
    m.compareWith('28d');
    await m.sent(6);
    await m.answer(4, 3);
    await m.shows('3/pending', SOON);
  });

  it('a new range does not say that its comparison failed before it has', async () => {
    const m = mount(STAT, ABS);
    await m.sent(2);
    await m.answer(0, 1);
    await m.answer(1, new ApiError('unavailable', 'down'));
    await m.shows('1/failed');
    await m.go(ABS2);
    await m.sent(4);
    await m.answer(2, 2);
    await m.shows('2/pending', SOON);
  });

  it.each(['before', 'after'])(
    'a refresh whose comparison is refused %s the value shows the value at once',
    async (when) => {
      const m = mount(STAT);
      await m.sent(2);
      await m.answer(0, 1);
      await m.shows('1/pending');
      await m.answer(1, 1.5);
      await m.shows('1/1.5');
      await m.refresh(60_000, true);
      await m.sent(4);
      const refused = new ApiError('busy', 'busy', { detail: { hint: { retryAfter: '5' } } });
      if (when === 'before') await m.answer(3, refused);
      await m.answer(2, 2);
      if (when === 'after') {
        await pause(50);
        await m.shows('1/1.5');
        await m.answer(3, refused);
      }
      await m.shows('2/pending', SOON);
    },
  );

  it('a value left from a dropped fetch is stale until one has finished', async () => {
    const m = mount(STAT, ABS);
    const down = new ApiError('unavailable', 'down');
    await m.sent(2);
    await m.answer(0, 1);
    await m.answer(1, down);
    await m.shows('1/failed');
    await m.refresh(60_000, true);
    await m.sent(4);
    await m.answer(2, 2);
    await m.shows('2/failed');
    // Dropped with its comparison out, and the next one before its value.
    await m.refresh(60_000, true);
    await m.sent(6);
    expect(m.run()?.fetching).toBe(true);
    await m.shows('2/failed');
    m.compareWith('7d');
    await m.sent(8);
    m.compareWith('1d');
    await m.sent(10);
    await m.answer(8, 5);
    await m.answer(9, 5.5);
    await m.shows('5/5.5');
  });

  it('a new range while the comparison is out keeps the value on screen', async () => {
    const m = mount(STAT, ABS);
    await m.sent(2);
    await m.answer(0, 1);
    await m.go(ABS2);
    await m.sent(4);
    await pause(50);
    expect(m.calls[1]?.signal?.aborted).toBe(true);
    await m.shows('1/pending');
    expect(m.run()?.fetching).toBe(true);
    await m.answer(2, 2);
    await m.answer(3, 2.5);
    await m.shows('2/2.5');
    expect(m.shown.slice(1)).not.toContain('none');
  });
});
