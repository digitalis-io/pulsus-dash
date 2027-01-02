// unit:prom-top: a query with more series than are shown has its highest, and says so (T07-043).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError, type RangeRequest } from '../../../api/types';
import { StubApi } from '../../../api/StubApi';
import type { PlannedTop, RangeResult } from '../../../data/decode';
import { isHistogram } from '../../../vis/histogram';
import { dialog, personalApi } from '../../../test/boardTree';
import { HOUR, ready, url, W0 } from '../../../test/exploreTestKit';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import { renderApp, T } from '../../../test/renderApp';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(() => {
  localStorage.clear();
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** The page with what it asked for; `top`: what the server says of each cut instead. */
async function open(
  address: string,
  o: {
    api?: StubApi;
    now?: () => number;
    top?: (r: RangeRequest) => PlannedTop | ApiError;
    answer?: (r: RangeRequest, a: RangeResult) => RangeResult;
  } = {},
) {
  const api = o.api ?? new StubApi();
  const asked: RangeRequest[] = [];
  const real = api.queryRange.bind(api);
  vi.spyOn(api, 'queryRange').mockImplementation(async (t, r, signal) => {
    asked.push(r);
    const top = o.top?.(r);
    if (top instanceof ApiError) throw top;
    const was = await real(t, r, signal);
    const a = o.answer?.(r, was) ?? was;
    return top === undefined || a.planned.top === undefined
      ? a
      : { ...a, planned: { ...a.planned, top } };
  });
  const app = renderApp(address, { api, ...(o.now === undefined ? {} : { now: o.now }) });
  await ready();
  act(() => {
    resizeAll(1000, 240);
  });
  const params = () => new URLSearchParams(app.router.state.location.search);
  return { ...app, api, asked, q: () => params().getAll('q') };
}
const heading = (name: string | RegExp) => screen.findByRole('heading', { name });
/** As if the range were another one: the address says so. */
const go = async (p: Awaited<ReturnType<typeof open>>, fromMs: number, toMs: number) => {
  const to = new URLSearchParams(p.router.state.location.search);
  to.set('from', new Date(fromMs).toISOString());
  to.set('to', new Date(toMs).toISOString());
  const n = p.asked.length;
  await act(() => p.router.navigate(`${p.router.state.location.pathname}?${to.toString()}`));
  await waitFor(() => {
    expect(p.asked.length).toBeGreaterThan(n);
  });
};

it('in a narrow window the table has the one number that it is sorted by, Now at first', async () => {
  let isNarrow = true;
  const heard = new Set<() => void>();
  vi.stubGlobal('matchMedia', (q: string) => ({
    get matches() {
      return q === '(width < 700px)' && isNarrow;
    },
    addEventListener: (_: string, f: () => void) => heard.add(f),
    removeEventListener: (_: string, f: () => void) => heard.delete(f),
  }));
  const wide = (on: boolean) => {
    act(() => {
      isNarrow = !on;
      for (const f of heard) f();
    });
  };
  const heads = () =>
    [...document.querySelectorAll('[data-row-button]')]
      .slice(0, 1)
      .flatMap((b) => [...(b.closest('table')?.querySelectorAll('th') ?? [])])
      .map((th) => th.textContent);
  try {
    const { user } = await open(url('up'));
    await heading('3 series');
    expect(heads()).toEqual(['Labels', 'Now']);
    wide(true);
    expect(heads()).toEqual(['Labels', 'Now', 'Average', 'Highest']);
    await user.click(screen.getByRole('button', { name: 'Highest' }));
    wide(false);
    expect(heads()).toEqual(['Labels', 'Highest']);
    // By the labels it is sorted by no number.
    const table = document.querySelector('[data-row-button]')?.closest('table') as HTMLElement;
    await user.click(within(table).getByRole('button', { name: 'Labels' }));
    expect(heads()).toEqual(['Labels', 'Now']);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('shows 60 of 412, adds them up when it is asked to, and Undo takes that back', async () => {
  const p = await open(url('stub_wide'));
  const { user, asked, q } = p;
  expect(await heading('60 of 412 series')).toBeVisible();
  expect(screen.getByText(/^60 of 412 series ·/)).toBeVisible();
  expect(screen.getByText('Top 60 by average')).toBeVisible();
  expect(asked.every((r) => r.top?.k === 60 && r.top.by === 'mean')).toBe(true);
  const button = screen.getByRole('button', { name: 'Average of all' });
  button.focus();
  await user.keyboard('{Enter}');
  await waitFor(() => {
    expect(q()).toEqual(['avg(stub_wide)']);
  });
  expect(screen.queryByText('set for you')).toBeNull();
  await waitFor(() => {
    expect(screen.queryByRole('button', { name: 'Average of all' })).toBeNull();
  });
  expect(screen.getByRole('button', { name: 'Take avg out' })).toBeVisible();
  // The button that was pressed is gone.
  expect(screen.getByRole('button', { name: 'Undo' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    expect(q()).toEqual(['stub_wide']);
  });
});

it.each([
  ['rate(stub_wide[5m])', 'Add them all up', 'sum(rate(stub_wide[5m]))'],
  ['max by (pod) (stub_wide)', 'Average of all', 'avg(max by (pod) (stub_wide))'],
  // The highest of some rates, or their average, isn't an amount.
  ...['max', 'avg'].map((fn): [string, string, string] => [
    `${fn} by (pod) (rate(stub_wide[5m]))`,
    'Average of all',
    `avg(${fn} by (pod) (rate(stub_wide[5m])))`,
  ]),
])('puts all of %s together round the whole', async (text, name, want) => {
  const p = await open(url(text));
  await p.user.click(await screen.findByRole('button', { name }));
  await waitFor(() => {
    expect(p.q()).toEqual([want]);
  });
});

it('ranks by what shows of a series, and a heatmap has all of its buckets', async () => {
  const p = await open(url('stub_wide', '&vis=stat'));
  await heading('60 of 412 series');
  expect(p.asked.at(-1)?.top).toEqual({ k: 60, by: 'last', buckets: false });
  expect(screen.getByText('Top 60 by latest value')).toBeVisible();
  cleanup();
  const heat = await open(url('stub_bucket', '&vis=heatmap'));
  await waitFor(() => {
    expect(heat.asked.length).toBeGreaterThan(0);
  });
  expect(heat.asked.every((r) => r.top === undefined)).toBe(true);
});

it('of several queries each is cut, and the button is about the one in hand, or the first that was', async () => {
  const p = await open(url('up', '&q=stub_wide'));
  expect(await heading('63 of 415 series')).toBeVisible();
  await p.user.click(screen.getByRole('button', { name: 'Average of all (query B)' }));
  await waitFor(() => {
    expect(p.q()).toEqual(['up', 'avg(stub_wide)']);
  });
});

/** A range that ends now, and a clock that the test moves. */
const clock = () => {
  let ahead = 0;
  return {
    now: () => T + ahead,
    /** A refresh, `ms` later: once it has asked, and was answered. */
    later: async (p: Awaited<ReturnType<typeof open>>, ms: number) => {
      const n = p.asked.length;
      ahead += ms;
      await p.user.click(screen.getByRole('button', { name: 'Refresh now' }));
      await waitFor(() => {
        expect(p.asked.length).toBeGreaterThan(n);
      });
      return p.asked.slice(n);
    },
    /** From a fixed time on, `h` hours long now: it grows. */
    growing: (h: number) => `from=${new Date(T - h * HOUR).toISOString()}&to=now&refresh=off`,
  };
};
const SLIDING = 'from=now-1h&to=now&refresh=off';
const PART = { k: 60, by: 'mean', series: 5000, partial: true } as const;
/** As a source that doesn't give all: the same lines for the same moment. */
const inPart = (r: RangeRequest): PlannedTop => ({
  ...PART,
  asOfMs: r.top?.many?.asOfMs ?? r.toMs,
});

it('a source that doesn’t give all: “at least”, and the same lines while the range is about the same', async () => {
  const c = clock();
  const p = await open(url('stub_wide', '', 'demo', SLIDING), { now: c.now, top: inPart });
  expect(await heading('60 of at least 5,000 series')).toBeVisible();
  expect(screen.getByText('Top 60 by average')).toBeVisible();
  expect(p.asked[0]?.top).toEqual({ k: 60, by: 'mean', buckets: true });
  const asOfMs = p.asked[0]?.toMs;
  // Ten minutes on the same choice is asked for, and not all series.
  await c.later(p, 600_000);
  await waitFor(() => {
    expect(p.asked.at(-1)?.top?.many).toEqual({ series: 5000, asOfMs });
  });
  await heading('60 of at least 5,000 series');
  // A good part of the range on it is made anew.
  await c.later(p, 600_000);
  await waitFor(() => {
    expect(p.asked.at(-1)?.top?.many).toEqual({ series: 5000 });
  });
  expect(p.asked.slice(1).every((r) => r.top?.many?.series === 5000)).toBe(true);
});

it('a range that grows is the same question: it isn’t asked for all series again', async () => {
  const c = clock();
  const p = await open(url('stub_wide', '', 'demo', c.growing(5)), { now: c.now, top: inPart });
  await heading('60 of at least 5,000 series');
  for (let i = 0; i < 3; i++) {
    const was = p.asked.at(-1)?.toMs ?? 0;
    const asked = await c.later(p, 60_000);
    expect(asked.at(-1)?.toMs).toBeGreaterThan(was);
    expect(asked.map((r) => r.top?.many?.series)).toEqual([5000]);
    await heading('60 of at least 5,000 series');
  }
});

it('of a range that grows a few series are read through the store too', async () => {
  const c = clock();
  const p = await open(url('up', '', 'demo', c.growing(5)), { now: c.now });
  await heading('3 series');
  expect(p.asked.map((r) => r.top?.k)).toEqual([60]);
  for (let i = 0; i < 3; i++) {
    // In parts, of which none may have more series than are held.
    expect((await c.later(p, 60_000)).every((r) => r.top?.k === 1000)).toBe(true);
    await heading('3 series');
  }
});

it('another time, and Run, ask a source anew for all series', async () => {
  let isPart = true;
  const p = await open(url('stub_wide'), {
    top: (r) => (isPart ? inPart(r) : { k: 60, by: 'mean', series: 412, partial: false }),
  });
  await heading('60 of at least 5,000 series');
  const n = p.asked.length;
  await p.user.click(screen.getByRole('button', { name: 'Refresh now' }));
  await waitFor(() => {
    expect(p.asked.length).toBeGreaterThan(n);
  });
  expect(p.asked.at(-1)?.top?.many?.series).toBe(5000);
  await heading('60 of at least 5,000 series');
  isPart = false;
  await go(p, W0 - 168 * HOUR, W0 - 167 * HOUR);
  expect(p.asked.at(-1)?.top?.many).toBeUndefined();
  expect(await heading('60 of 412 series')).toBeVisible();
});

it('Run asks anew what a source chose only for each moment', async () => {
  const p = await open(url('stub_wide'), {
    top: () => ({ k: 60, by: 'mean', series: 0, partial: true }),
  });
  expect(await heading('60 of many series')).toBeVisible();
  expect(screen.getByText('Top at each moment')).toBeVisible();
  const n = p.asked.length;
  await p.user.click(screen.getByRole('button', { name: 'Refresh now' }));
  await waitFor(() => {
    expect(p.asked.length).toBeGreaterThan(n);
  });
  expect(p.asked.at(-1)?.top?.many).toEqual({ series: 0, eachMoment: true });
  await heading('60 of many series');
  const m = p.asked.length;
  const field = screen.getByRole('textbox', { name: /query/i });
  field.focus();
  fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
  await waitFor(() => {
    expect(p.asked.length).toBeGreaterThan(m);
  });
  expect(p.asked.at(-1)?.top?.many).toBeUndefined();
});

it('a source that ran out of time over its choice is asked for that alone the next time', async () => {
  const c = clock();
  const many = { series: 5000 };
  const p = await open(url('stub_wide', '', 'demo', SLIDING), {
    now: c.now,
    top: () => new ApiError('timeout', 'x', { detail: { hint: { many } } }),
  });
  await screen.findByText(/took too long|timed out/i);
  expect(p.asked.map((r) => r.top?.many)).toEqual([undefined]);
  for (let i = 0; i < 2; i++)
    expect((await c.later(p, 60_000)).map((r) => r.top?.many)).toEqual([many]);
});

const DAYS = `from=${new Date(W0 - 96 * HOUR).toISOString()}&to=${new Date(W0).toISOString()}&refresh=off`;
/** A source that takes no more than `most` steps at once. */
const upTo = (most: number, of: (r: RangeRequest) => PlannedTop) => (r: RangeRequest) =>
  (r.toMs - r.fromMs) / (r.stepMs ?? 1) > most ? new ApiError('tooBroad', 'too many steps') : of(r);

it('a range that is too long for one request is read in parts', async () => {
  const p = await open(url('sum(rate(up[5m]))', '', 'demo', DAYS), {
    top: upTo(600, () => ({ k: 60, by: 'mean', series: 1, partial: false })),
  });
  expect(await heading(/series$/)).toBeVisible();
  expect(screen.queryByText('too many steps')).toBeNull();
  expect(p.asked[0]?.top?.k).toBe(60);
  expect(p.asked.slice(1).every((r) => r.top?.k === 1000)).toBe(true);
  // And from then on at once.
  const n = p.asked.length;
  await go(p, W0 - 97 * HOUR, W0 - HOUR);
  expect(p.asked.slice(n).every((r) => r.top?.k === 1000)).toBe(true);
});

it('what was read in parts is cut to the highest here', async () => {
  const p = await open(url('stub_wide', '', 'demo', DAYS), {
    top: upTo(600, (r) => ({ k: r.top?.k ?? 0, by: 'mean', series: 412, partial: false })),
  });
  expect(await heading('60 of 412 series')).toBeVisible();
  expect(screen.getByText('Top 60 by average')).toBeVisible();
  expect(p.asked.filter((r) => r.top?.k === 60)).toHaveLength(1);
});

it('of too many series no part is held: the refusal stands, and the next refresh is one request', async () => {
  const p = await open(url('stub_wide', '', 'demo', DAYS), {
    top: (r) =>
      r.top?.k === 60
        ? new ApiError('tooBroad', 'too many steps')
        : { k: 1000, by: 'mean', series: 27_311, partial: false },
    answer: (r, a) =>
      r.top?.k === 1000
        ? {
            ...a,
            planned: {
              ...a.planned,
              top: { k: 1000, by: 'mean', series: 27_311, partial: false },
            },
          }
        : a,
  });
  expect(await screen.findByText('too many steps')).toBeVisible();
  const n = p.asked.length;
  await p.user.click(screen.getByRole('button', { name: 'Refresh now' }));
  await waitFor(() => {
    expect(p.asked.length).toBeGreaterThan(n);
  });
  await act(() => new Promise((done) => setTimeout(done, 100)));
  expect(p.asked.slice(n).map((r) => r.top?.k)).toEqual([60]);
});

/** Ten pods with twelve buckets each, as the rate of a histogram answers. */
const buckets = (r: RangeRequest, a: RangeResult): RangeResult => {
  const [first] = a.series;
  if (first === undefined) return a;
  const series = Array.from({ length: 120 }, (_, i) => ({
    ...first,
    key: i.toString(16).padStart(16, '0'),
    labels: { pod: `p${String(Math.floor(i / 12))}`, le: String((i % 12) + 1) },
    values: first.values.map(() => i % 12),
  }));
  const isCut = r.top !== undefined && r.top.buckets !== true;
  return {
    ...a,
    planned: {
      ...a.planned,
      histogram: true,
      ...(isCut ? { top: { k: 60, by: 'mean', series: 120, partial: false } } : {}),
    },
    series: isCut ? series.slice(0, 60) : series,
  };
};

it('the buckets of a histogram stay one picture, as lines they are cut', async () => {
  const p = await open(url('rate(up_bucket[5m])'), { answer: buckets });
  expect(await heading('120 series')).toBeVisible();
  expect(p.asked[0]?.top).toEqual({ k: 60, by: 'mean', buckets: true });
  expect(screen.queryByText(/^Top 60/)).toBeNull();
  const a = await p.api.queryRange('demo', p.asked[0] as RangeRequest);
  expect(isHistogram(a.series)).toBe(true);
  expect(screen.getByRole('button', { name: 'Kind of chart: Auto (Heatmap)' })).toBeVisible();
  cleanup();
  const lines = await open(url('rate(up_bucket[5m])', '&vis=line'), { answer: buckets });
  expect(await heading('60 of 120 series')).toBeVisible();
  expect(lines.asked[0]?.top?.buckets).toBe(false);
  cleanup();
  // Among others it is lines, whatever Auto would do.
  const both = await open(url('rate(up_bucket[5m])', '&q=up'), { answer: buckets });
  await waitFor(() => {
    expect(both.asked.length).toBeGreaterThan(1);
  });
  expect(both.asked.every((r) => r.top?.buckets === false)).toBe(true);
});

it('says of how many a top at each moment took, when not all of them show', async () => {
  await open(url('topk(5, stub_wide)', '&rank=step'), {
    answer: (_r, a) => ({
      ...a,
      planned: {
        ...a.planned,
        top: { k: 500, by: 'mean', series: 702, partial: false, chosen: 702 },
      },
    }),
  });
  expect(
    await screen.findByText(
      '702 lines were among them at some moment. The 500 that were so the most often show.',
    ),
  ).toBeVisible();
});

it('says when an earlier time wasn’t given whole, and not that lines had no data', async () => {
  const p = await open(url('stub_wide', '&cmp=1d'), {
    answer: (r, a) =>
      r.top?.keep === undefined
        ? a
        : { ...a, series: a.series.slice(0, 5), planned: { ...a.planned, top: PART } },
  });
  await heading('60 of 412 series');
  expect(
    await screen.findByText(/^The data source doesn’t give all series of 1d earlier/),
  ).toBeVisible();
  expect(screen.queryByText(/had no data/)).toBeNull();
  expect(p.asked.at(-1)?.top?.keep).toHaveLength(60);
});

it.each(['one request', 'the store'])(
  'tells of lines that were there earlier and are gone now, read by %s',
  async (way) => {
    const c = clock();
    const p = await open(url('up', '&cmp=1d', 'demo', SLIDING), {
      now: c.now,
      // Of the three of a day before one is left.
      answer: (r, a) => (r.toMs > T - 12 * HOUR ? { ...a, series: a.series.slice(0, 1) } : a),
    });
    const words = '2 that were there 1d earlier are gone now, and don’t show.';
    expect(await screen.findByText(words)).toBeVisible();
    if (way === 'the store') {
      const asked = await c.later(p, 60_000);
      expect(asked[0]?.top?.k).toBe(1000);
      await waitFor(() => {
        expect(p.asked.at(-1)?.toMs).toBeLessThan(T - 12 * HOUR);
      });
      await act(() => new Promise((done) => setTimeout(done, 100)));
      expect(screen.getByText(words)).toBeVisible();
    }
    expect(p.asked.every((r) => r.top?.keep === undefined)).toBe(true);
  },
);

it('what was refused whole isn’t asked for whole at each refresh', async () => {
  const c = clock();
  const p = await open(url('up', '', 'demo', `from=now-4d&to=now&refresh=off`), {
    now: c.now,
    top: () => new ApiError('timeout', 'too slow'),
  });
  await waitFor(() => {
    expect(p.asked.length).toBeGreaterThan(1);
  });
  await act(() => new Promise((done) => setTimeout(done, 300)));
  expect(p.asked.filter((r) => r.top?.k === 60)).toHaveLength(1);
  await c.later(p, 600_000);
  await act(() => new Promise((done) => setTimeout(done, 300)));
  expect(p.asked.filter((r) => r.top?.k === 60)).toHaveLength(1);
});

it('a long read says that it goes on in shorter pieces, and can be stopped', async () => {
  const api = new StubApi();
  const real = api.queryRange.bind(api);
  const asked: RangeRequest[] = [];
  let isOut = false;
  vi.spyOn(api, 'queryRange').mockImplementation(async (t, r, signal) => {
    asked.push(r);
    if (!isOut) {
      if (r.top?.k === 60) throw new ApiError('tooBroad', 'too much');
      await new Promise((_, no) => {
        signal?.addEventListener('abort', () => {
          no(new DOMException('aborted', 'AbortError'));
        });
      });
    }
    return real(t, r, signal);
  });
  const { user } = renderApp(url('up', '', 'demo', DAYS), { api });
  await ready();
  act(() => {
    resizeAll(1000, 240);
  });
  expect(
    await screen.findByText(
      'All at once was too much, so it is read in shorter pieces now.',
      {},
      { timeout: 8000 },
    ),
  ).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Stop' }));
  expect(await screen.findByText('Stopped.')).toBeVisible();
  const n = asked.length;
  await act(() => new Promise((done) => setTimeout(done, 300)));
  expect(asked).toHaveLength(n);
  const again = screen.getByRole('button', { name: 'Read again' });
  expect(again).toHaveFocus();
  isOut = true;
  await user.keyboard('{Enter}');
  expect(await heading('3 series')).toBeVisible();
  expect(screen.queryByText('Stopped.')).toBeNull();
});

/** A source that, from `hold` on, answers nothing of what `of` picks; the signals of what it was asked then. */
const holding = (of: (r: RangeRequest) => boolean = () => true) => {
  const api = new StubApi();
  const real = api.queryRange.bind(api);
  const open: AbortSignal[] = [];
  let isHeld = false;
  api.queryRange = async (t, r, signal) => {
    if (isHeld && of(r) && signal !== undefined) {
      open.push(signal);
      await new Promise((_, no) => {
        signal.addEventListener('abort', () => {
          no(new DOMException('aborted', 'AbortError'));
        });
      });
    }
    return real(t, r, signal);
  };
  return {
    api,
    open,
    hold: (on: boolean) => {
      isHeld = on;
    },
  };
};
const rest = () => act(() => new Promise((done) => setTimeout(done, 400)));
const stop = () => screen.findByRole('button', { name: 'Stop' }, { timeout: 8000 });
const isDimmed = () => document.querySelector('[data-old] [data-chart-frame]') !== null;

it('Stop ends a read through the store too: nothing is asked any more, and the lines from before are told as such', async () => {
  const h = holding();
  const p = await open(url('up'), { api: h.api });
  await heading('3 series');
  h.hold(true);
  // The answer was whole, so the store reads this, in parts.
  await go(p, W0 - 97 * HOUR, W0 - HOUR);
  await p.user.click(await stop());
  expect(await screen.findByText('Stopped. These are the lines from before.')).toBeVisible();
  await waitFor(() => {
    expect(h.open.every((x) => x.aborted)).toBe(true);
  });
  const n = h.open.length;
  expect(n).toBeGreaterThan(0);
  await rest();
  expect(h.open).toHaveLength(n);
  expect(isDimmed()).toBe(true);
  expect(document.querySelector('[data-save-notes]')).toHaveTextContent(
    'The query was stopped before it had an answer.',
  );
  h.hold(false);
  await p.user.click(screen.getByRole('button', { name: 'Read again' }));
  await waitFor(() => {
    expect(screen.queryByText(/^Stopped/)).toBeNull();
    expect(isDimmed()).toBe(false);
  });
  expect(screen.queryByText(/before it had an answer/)).toBeNull();
});

it('another question after Stop is read, and so is the one before when somebody comes back to it', async () => {
  const h = holding();
  const p = await open(url('up'), { api: h.api });
  await heading('3 series');
  h.hold(true);
  await go(p, W0 - 97 * HOUR, W0 - HOUR);
  await p.user.click(await stop());
  await screen.findByText(/^Stopped/);
  h.hold(false);
  await act(() => p.router.navigate(-1));
  await waitFor(() => {
    expect(screen.queryByText(/^Stopped/)).toBeNull();
  });
  const n = p.asked.length;
  await act(() => p.router.navigate(1));
  await waitFor(() => {
    expect(p.asked.length).toBeGreaterThan(n);
    expect(isDimmed()).toBe(false);
  });
  expect(screen.queryByText(/^Stopped/)).toBeNull();
});

it('of several only what was stopped is told of, at the chart and at Save', async () => {
  const h = holding((r) => r.query.startsWith('stub_wide'));
  h.hold(true);
  const p = await open(url('up', '&q=stub_wide'), { api: h.api });
  await p.user.click(await stop());
  expect(await screen.findByText('Stopped.')).toBeVisible();
  // The lines that show are of now.
  expect(isDimmed()).toBe(false);
  expect(document.querySelector('[data-save-notes]')).toHaveTextContent(
    'Query B was stopped before it had an answer.',
  );
});

it('an earlier time that takes long says so, and can be stopped and read again', async () => {
  const h = holding((r) => r.toMs < W0 - 12 * HOUR);
  h.hold(true);
  const p = await open(url('up', '&cmp=1d'), { api: h.api });
  await heading('3 series');
  const note = () => document.querySelector('[data-earlier-note]');
  expect(note()).toBeNull();
  await p.user.click(await stop());
  expect(note()).toHaveTextContent('The lines of 1d earlier weren’t read: it was stopped.');
  expect(screen.queryByText(/^Stopped/)).toBeNull();
  await waitFor(() => {
    expect(h.open.every((x) => x.aborted)).toBe(true);
  });
  const n = h.open.length;
  await rest();
  expect(h.open).toHaveLength(n);
  const again = screen.getByRole('button', { name: 'Read again' });
  expect(again).toHaveFocus();
  h.hold(false);
  await p.user.keyboard('{Enter}');
  await waitFor(() => {
    expect(note()?.textContent ?? '').not.toMatch(/stopped/);
  });
  expect(p.asked.at(-1)?.toMs).toBeLessThan(W0 - 12 * HOUR);
});

it('a panel can’t show the same lines of a source that doesn’t give all, and the page says so', async () => {
  await open(url('stub_wide'), { top: inPart });
  await heading('60 of at least 5,000 series');
  expect(document.querySelector('[data-save-notes]')).toHaveTextContent(
    'On a board they are chosen at each moment, so a panel may show other lines',
  );
});

it('an earlier time is that of the same series', async () => {
  const p = await open(url('stub_wide', '&cmp=1d'));
  await heading('60 of 412 series');
  await waitFor(() => {
    expect(p.asked.at(-1)?.toMs).toBe(W0 + HOUR - 24 * HOUR);
  });
  const { top } = p.asked.at(-1) ?? {};
  const now = await p.api.queryRange('demo', { ...(p.asked[0] as RangeRequest) });
  expect(top?.keep).toEqual(now.series.map((s) => s.key));
  expect(screen.queryByText(/had no data 1d earlier/)).toBeNull();
});

it('what the source refuses as too much can still be put together', async () => {
  const p = await open(url('stub_wide'), {
    top: (r) =>
      r.query === 'stub_wide'
        ? new ApiError('tooBroad', 'too many series')
        : { k: 60, by: 'mean', series: 1, partial: false },
  });
  expect(await screen.findByText('too many series')).toBeVisible();
  await p.user.click(screen.getByRole('button', { name: 'Average of all' }));
  await waitFor(() => {
    expect(p.q()).toEqual(['avg(stub_wide)']);
  });
});

it('a few series are read through the store from the next range on, and no more often', async () => {
  const p = await open(url('up'));
  await heading('3 series');
  expect(p.asked).toHaveLength(1);
  await go(p, W0 + 60_000, W0 + HOUR + 60_000);
  await heading('3 series');
  expect(p.asked.slice(1).every((r) => r.top?.k === 1000)).toBe(true);
});

it('an alert is on all series, and the page says so', async () => {
  const p = await open(url('stub_wide'));
  await heading('60 of 412 series');
  expect(document.querySelector('[data-save-notes]')).toHaveTextContent(
    'An alert is on all series of the query, not only the 60 highest that show.',
  );
  await p.user.click(screen.getByRole('button', { name: 'Create alert' }));
  const a = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Query A' });
  expect(a.value).toBe('stub_wide');
});

it('a panel gets the same top', async () => {
  const api = personalApi();
  const p = await open(url('stub_wide'), { api });
  await heading('60 of 412 series');
  await p.user.click(await screen.findByRole('button', { name: 'Add to a board' }));
  const d = await dialog('Add to a board');
  fireEvent.click(await within(d).findByRole('treeitem', { name: /Lag/ }));
  await p.user.click(within(d).getByRole('button', { name: 'Add' }));
  await screen.findByRole('link', { name: 'Open Lag' });
  const { panels } = (await api.getBoard('demo', 'lag')).spec;
  expect(panels[0]?.query).toEqual({ lang: 'promql', text: 'topk(60, stub_wide)' });
});
