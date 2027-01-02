/** unit:trace-routes (IA-022): the four pages of `query/traceql` by their addresses, and two of them in the menu. */
import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import '../../test/editorDom';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { locationOf, renderApp } from '../../test/renderApp';

const ID = '7ACE0000000000000000000000000001';

beforeEach(installResizeObserver);

describe('unit:trace-routes', () => {
  it.each(['', '/'])('query/traceql%s finds traces', async (path) => {
    renderApp(`/t/demo/query/traceql${path}`);
    expect(await screen.findByRole('region', { name: 'What to find' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Traces' })).toBeInTheDocument();
    const way = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(way.getByText('Query')).toBeInTheDocument();
  });

  it.each([
    ['/compare', 'Two traces'],
    ['/compare/', 'Two traces'],
  ])('query/traceql%s is the page %s, which says that it is not built', async (path, title) => {
    renderApp(`/t/demo/query/traceql${path}`);
    expect(await screen.findByText('Not built yet.')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
  });

  it.each([`/trace/${ID}`, `/trace/${ID}/`, '/trace/0123456789abcdef'])(
    'query/traceql%s is the page of one trace',
    async (path) => {
      renderApp(`/t/demo/query/traceql${path}`);
      expect(await screen.findByText('Trace')).toBeInTheDocument();
      expect(await screen.findByText(/reader of traces/)).toBeInTheDocument();
    },
  );

  it.each(['/trace', '/trace/xyz', `/trace/${ID}0`, '/other', '/constructor'])(
    'query/traceql%s is no page',
    async (path) => {
      renderApp(`/t/demo/query/traceql${path}`);
      expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
      expect(screen.queryByText('Not built yet.')).toBeNull();
    },
  );

  it('TraceQL in the menu leads to the first, and Traces above a trace leads back', async () => {
    const { user, router } = renderApp(`/t/demo/query/traceql/trace/${ID}?from=now-6h&to=now`);
    const way = within(await screen.findByRole('navigation', { name: 'Breadcrumb' }));
    await user.click(way.getByRole('link', { name: 'Traces' }));
    expect(await screen.findByRole('region', { name: 'What to find' })).toBeInTheDocument();
    expect(locationOf(router)).toBe('/t/demo/query/traceql?from=now-6h&to=now&refresh=off');
    const menu = within(screen.getByRole('navigation', { name: 'Main' }));
    const link = menu.getByRole('link', { name: 'TraceQL traces' });
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(link).toHaveAttribute('href', '/t/demo/query/traceql?from=now-6h&to=now&refresh=off');
  });

  it('Service map in the menu leads to the map, and only there it is the current page', async () => {
    const { user, router } = renderApp(`/t/demo/query/traceql/trace/${ID}?from=now-6h&to=now`);
    const menu = within(await screen.findByRole('navigation', { name: 'Main' }));
    const link = menu.getByRole('link', { name: 'Service map' });
    expect(link).not.toHaveAttribute('aria-current');
    await user.click(link);
    expect(locationOf(router)).toBe('/t/demo/query/traceql/map?from=now-6h&to=now&refresh=off');
    expect(await screen.findByRole('group', { name: /^Map of calls/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Service map' })).toBeInTheDocument();
    expect(menu.getByRole('link', { name: 'Service map' })).toHaveAttribute('aria-current', 'page');
    // It stands for itself: under Boards, above Query, and nothing above it in the header.
    const names = menu.getAllByRole('link').map((a) => a.textContent);
    expect(names.indexOf('Service map')).toBe(names.indexOf('PromQL metrics') - 1);
    const query = menu.getByRole('heading', { name: 'Query' });
    expect(
      query.compareDocumentPosition(menu.getByRole('link', { name: 'Service map' })) &
        Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).toBeNull();
  });
});
