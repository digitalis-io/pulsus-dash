// unit:query-switch (SRF-093): the three query pages lead to each other from the same place, the time goes along, and what
// can be done stands in the same order on each.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { renderApp } from '../../../test/renderApp';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));
vi.mock('../../../editor/logqlEditor', () => import('../../../test/fakeLogqlEditor'));

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
});

const TIME = 'from=now-6h&to=now&refresh=30s';
const EVERYTHING = '{service_name=~".+", service_name!="edge"}';
const PAGES = [
  { path: 'promql', word: 'Metrics', title: 'PromQL', q: 'up' },
  { path: 'logql', word: 'Logs', title: 'LogQL', q: '{service_name="stub"}' },
  { path: 'traceql', word: 'Traces', title: 'Traces', q: '{ status = error }' },
] as const;

// A card has a header of its own, which counts as one here.
const banner = () => within(screen.getAllByRole('banner')[0] as HTMLElement);
const pages = () => within(banner().getByRole('navigation', { name: 'What to query' }));

describe('unit:query-switch', () => {
  for (const p of PAGES)
    it(`${p.path}: the switch stands in place of the title, which is still the heading`, async () => {
      renderApp(`/t/demo/query/${p.path}?${TIME}`);
      await screen.findByRole('navigation', { name: 'What to query' });
      expect(banner().getByRole('heading', { level: 1 })).toHaveTextContent(p.title);
      const links = pages().getAllByRole('link');
      expect(links.map((l) => l.textContent)).toEqual([
        'Metrics PromQL',
        'Logs LogQL',
        'Traces TraceQL',
      ]);
      expect(links.map((l) => l.getAttribute('aria-current'))).toEqual(
        PAGES.map((x) => (x === p ? 'true' : null)),
      );
      expect(links.map((l) => l.getAttribute('href'))).toEqual(
        PAGES.map((x) => `/t/demo/query/${x.path}?${TIME}`),
      );
    });

  for (const p of PAGES)
    it(`${p.path}: a press on the page that one is on changes nothing`, async () => {
      const { router } = renderApp(
        `/t/demo/query/${p.path}?${TIME}&q=${encodeURIComponent(p.q)}&f=region%3Deu`,
      );
      await screen.findByRole('navigation', { name: 'What to query' });
      const before = router.state.location;
      const here = pages().getByRole('link', { name: new RegExp(`^${p.word}`) });
      expect(here).toHaveAttribute('href', `${before.pathname}${before.search}`);
      fireEvent.click(here);
      await act(() => Promise.resolve());
      expect(router.state.location).toBe(before);
    });

  it('goes from page to page with the time, and is there on each', async () => {
    const { router } = renderApp(`/t/demo/query/promql?${TIME}&q=up`);
    await screen.findByRole('navigation', { name: 'What to query' });
    for (const p of [PAGES[1], PAGES[2], PAGES[0]]) {
      fireEvent.click(pages().getByRole('link', { name: new RegExp(`^${p.word}`) }));
      await waitFor(() => {
        expect(banner().getByRole('heading', { level: 1 })).toHaveTextContent(p.title);
      });
      expect(router.state.location.pathname).toBe(`/t/demo/query/${p.path}`);
      const search = new URLSearchParams(router.state.location.search);
      expect([search.get('from'), search.get('refresh')]).toEqual(['now-6h', '30s']);
      // The query stays behind: the logs begin with one of their own, the others with none.
      expect([null, ...(p.path === 'logql' ? [EVERYTHING] : [])]).toContain(search.get('q'));
      expect(banner().getAllByRole('navigation', { name: 'What to query' })).toHaveLength(1);
    }
  });

  it('isn’t on the page of one trace, nor on any other', async () => {
    const { router } = renderApp(`/t/demo/query/traceql?${TIME}`);
    await screen.findByRole('navigation', { name: 'What to query' });
    await act(() => router.navigate('/t/demo/boards'));
    await screen.findByRole('heading', { level: 1, name: 'Boards' });
    expect(screen.queryByRole('navigation', { name: 'What to query' })).toBeNull();
    await act(() => router.navigate(`/t/demo/query/traceql/trace/${'a'.repeat(32)}`));
    await screen.findByRole('heading', { level: 1, name: 'Trace' });
    expect(screen.queryByRole('navigation', { name: 'What to query' })).toBeNull();
  });
});

describe('unit:query-switch the order of the actions', () => {
  const ORDER = [
    'Undo',
    'Clear',
    'Saved queries',
    /^Save\b(?! changes)/,
    'Create alert',
    'Share',
    'Run',
  ];
  for (const p of PAGES)
    it(`${p.path}: Undo, Clear, Saved, Save, Create alert, Share, Run`, async () => {
      renderApp(`/t/demo/query/${p.path}?${TIME}&q=${encodeURIComponent(p.q)}`);
      const clear = await screen.findByRole('button', { name: 'Clear' });
      expect(clear).toBeEnabled();
      const main = within(screen.getByRole('group', { name: 'Actions' }));
      const there = ORDER.flatMap((name) => main.queryAllByRole('button', { name }).slice(0, 1));
      // Traces can't be saved yet, and no alert is made of them.
      expect(there).toHaveLength({ promql: 7, logql: 7, traceql: 4 }[p.path]);
      for (const [i, b] of there.slice(1).entries())
        expect(
          (there[i] as HTMLElement).compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).not.toBe(0);
      // Nothing to take back yet, and its place is there all the same.
      expect(main.getByRole('button', { name: 'Undo' })).toBeDisabled();
    });

  it('Clear on the logs page goes back to everything, and Undo brings the query back', async () => {
    const { router } = renderApp(
      `/t/demo/query/logql?${TIME}&q=${encodeURIComponent('{service_name="stub"}')}`,
    );
    const q = () => new URLSearchParams(router.state.location.search).get('q') ?? '';
    fireEvent.click(await screen.findByRole('button', { name: 'Clear' }));
    await waitFor(() => {
      expect(q()).toBe(EVERYTHING);
    });
    // The address is there before the page is drawn.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(q()).toBe('{service_name="stub"}');
    });
  });
});
