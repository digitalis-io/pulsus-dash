// unit:prom-top: a query with more series than are shown has its highest, and says so (T07-043).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError, type RangeRequest } from '../../../api/types';
import { StubApi } from '../../../api/StubApi';
import type { PlannedTop } from '../../../data/decode';
import { dialog, personalApi } from '../../../test/boardTree';
import { HOUR, ready, url, W0 } from '../../../test/exploreTestKit';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import { renderApp } from '../../../test/renderApp';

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
  o: { api?: StubApi; top?: (r: RangeRequest) => PlannedTop | ApiError } = {},
) {
  const api = o.api ?? new StubApi();
  const asked: RangeRequest[] = [];
  const real = api.queryRange.bind(api);
  vi.spyOn(api, 'queryRange').mockImplementation(async (t, r, signal) => {
    asked.push(r);
    const top = o.top?.(r);
    if (top instanceof ApiError) throw top;
    const a = await real(t, r, signal);
    return top === undefined || a.planned.top === undefined
      ? a
      : { ...a, planned: { ...a.planned, top } };
  });
  const app = renderApp(address, { api });
  await ready();
  act(() => {
    resizeAll(1000, 240);
  });
  const params = () => new URLSearchParams(app.router.state.location.search);
  return { ...app, api, asked, q: () => params().getAll('q') };
}
const heading = (name: string) => screen.findByRole('heading', { name });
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
  await user.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    expect(q()).toEqual(['stub_wide']);
  });
});

it.each([
  ['rate(stub_wide[5m])', 'Add them all up', 'sum(rate(stub_wide[5m]))'],
  ['max by (pod) (stub_wide)', 'Average of all', 'avg(max by (pod) (stub_wide))'],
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
  expect(p.asked.at(-1)?.top).toEqual({ k: 60, by: 'last' });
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

it('a source that doesn’t give all: “at least”, and the same lines while the range is about the same', async () => {
  const end = W0 + HOUR;
  const p = await open(url('stub_wide'), {
    top: (r) => ({
      k: 60,
      by: 'mean',
      series: 5000,
      partial: true,
      asOfMs: r.top?.many?.asOfMs ?? r.toMs,
    }),
  });
  expect(await heading('60 of at least 5,000 series')).toBeVisible();
  expect(screen.getByText('Top 60 by average')).toBeVisible();
  expect(p.asked[0]?.top).toEqual({ k: 60, by: 'mean' });
  // Ten minutes on the same choice is asked for, and not all series.
  await go(p, W0 + 600_000, end + 600_000);
  expect(p.asked.at(-1)?.top?.many).toEqual({ series: 5000, asOfMs: end });
  await heading('60 of at least 5,000 series');
  // A good part of the range on it is made anew.
  await go(p, W0 + 1_200_000, end + 1_200_000);
  expect(p.asked.at(-1)?.top?.many).toEqual({ series: 5000 });
});

it('a source that chooses only for each moment says so, and isn’t asked for more again', async () => {
  const p = await open(url('stub_wide'), {
    top: () => ({ k: 60, by: 'mean', series: 0, partial: true }),
  });
  expect(await heading('60 of many series')).toBeVisible();
  expect(screen.getByText('Top at each moment')).toBeVisible();
  await go(p, W0 + 600_000, W0 + HOUR + 600_000);
  expect(p.asked.at(-1)?.top?.many).toEqual({ series: 0, eachMoment: true });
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
  expect(p.asked.slice(1).every((r) => r.top === undefined)).toBe(true);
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
