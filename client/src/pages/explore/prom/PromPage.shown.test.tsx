// unit:prom-shown: how many series of a query show, chosen over the chart (VIZ-153, T07-044).
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RangeRequest } from '../../../api/types';
import { StubApi } from '../../../api/StubApi';
import type { RangeResult } from '../../../data/decode';
import { ready, url } from '../../../test/exploreTestKit';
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

async function open(
  address: string,
  given: (a: RangeResult, r: RangeRequest) => RangeResult = (a) => a,
) {
  const api = new StubApi();
  const asked: RangeRequest[] = [];
  const real = api.queryRange.bind(api);
  vi.spyOn(api, 'queryRange').mockImplementation(async (t, r, signal) => {
    asked.push(r);
    return given(await real(t, r, signal), r);
  });
  const app = renderApp(address, { api });
  await ready();
  act(() => {
    resizeAll(1000, 240);
  });
  const shown = () => new URLSearchParams(app.router.state.location.search).get('shown');
  return { ...app, asked, shown };
}
const menu = (name: string) => screen.findByRole('button', { name: `Series shown: ${name}` });
const choose = async (p: Awaited<ReturnType<typeof open>>, was: string, what: string) => {
  await p.user.click(await menu(was));
  await p.user.click(await screen.findByRole('menuitemradio', { name: what }));
};
/** The names in the table of the series, with the class of each swatch. */
const rows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1);

it('begins with 50 of many; fewer come at once, more are asked for, and a line keeps its colour', async () => {
  const p = await open(url('stub_wide'));
  await menu('Top 50 of 412 by average');
  expect(p.asked.at(-1)?.top).toMatchObject({ k: 50, by: 'mean', rest: 'sum' });
  expect(p.shown()).toBeNull();
  const colours = () =>
    new Map(
      rows().map((r) => [
        r.querySelector('[data-series-name], button')?.textContent ?? r.textContent,
        r.querySelector('[data-swatch]')?.className,
      ]),
    );
  const before = colours();
  const n = p.asked.length;
  await choose(p, 'Top 50 of 412 by average', 'Top 10');
  await menu('Top 10 of 412 by average');
  expect(p.shown()).toBe('top10');
  expect(p.asked).toHaveLength(n);
  await waitFor(() => {
    expect(rows()).toHaveLength(10);
  });
  const after = colours();
  expect(after.size).toBe(10);
  for (const [name, colour] of after) expect(before.get(name)).toBe(colour);
  await choose(p, 'Top 10 of 412 by average', 'All');
  await menu('All 412');
  expect(p.asked.at(-1)?.top).toMatchObject({ k: 500 });
  expect(p.shown()).toBe('all');
});

it('a range is asked for as one, and the table has its three lines', async () => {
  const p = await open(url('stub_wide', '&shown=range'));
  await menu('Range of 412');
  expect(p.asked.at(-1)?.top).toMatchObject({ rest: 'range', buckets: false });
  expect(await screen.findByRole('heading', { name: '412 series' })).toBeVisible();
  await waitFor(() => {
    expect(rows().map((r) => /Highest|Average|Lowest/.exec(r.textContent)?.[0])).toEqual([
      'Highest',
      'Average',
      'Lowest',
    ]);
  });
  expect(screen.getByRole('button', { name: 'Average of all' })).toBeVisible();
});

it('few series all show, and their range needs nothing anew', async () => {
  const p = await open(url('stub_metric'));
  await menu('All 3');
  const n = p.asked.length;
  await choose(p, 'All 3', 'Range');
  await menu('Range of 3');
  await waitFor(() => {
    expect(rows()).toHaveLength(3);
  });
  expect(rows()[0]).toHaveTextContent('Highest');
  expect(p.asked).toHaveLength(n);
});

it('bars have what was left out as one more part, and no range', async () => {
  const p = await open(url('stub_wide', '&vis=bars&shown=top10'));
  await menu('Top 10 of 412 by average');
  expect(await screen.findByRole('heading', { name: '10 of 412 series' })).toBeVisible();
  await waitFor(() => {
    expect(rows()).toHaveLength(11);
  });
  expect(rows().at(-1)).toHaveTextContent('Other (402)');
  await p.user.click(await menu('Top 10 of 412 by average'));
  expect(await screen.findAllByRole('menuitemradio')).toHaveLength(5);
});

it('a heatmap and a stat have no such choice', async () => {
  const p = await open(url('stub_wide', '&vis=stat&shown=top10'));
  await waitFor(() => {
    expect(p.asked.at(-1)?.top?.k).toBe(50);
  });
  expect(screen.queryByRole('button', { name: /^Series shown/ })).toBeNull();
});

it('a top of the query is the same button: how many of it show, and by what it is chosen', async () => {
  const p = await open(url('topk(3, stub_metric)'), (a, r) => ({
    ...a,
    planned: {
      ...a.planned,
      rank: { applied: true, op: 'topk', k: 3, grouped: false, by: r.rank ?? 'mean' },
    },
  }));
  const button = await menu('Top 3 by average');
  expect(screen.queryByRole('button', { name: /^Lines kept/ })).toBeNull();
  await p.user.click(button);
  const all = (await screen.findAllByRole('menuitemradio')).map((x) => x.textContent);
  expect(all.slice(4, 8)).toEqual([
    'All that the query gives',
    'Range',
    'by average',
    'by highest value',
  ]);
  await p.user.click(screen.getByRole('menuitemradio', { name: 'by highest value' }));
  await menu('Top 3 by highest value');
  await p.user.click(await menu('Top 3 by highest value'));
  await p.user.click(await screen.findByRole('menuitemradio', { name: 'Range' }));
  await menu('Range of 3');
});
