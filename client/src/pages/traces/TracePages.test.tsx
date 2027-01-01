/** unit:trace-routes (IA-022): the four pages of `query/traceql` by their addresses, and the map in the menu. */
import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import '../../test/editorDom';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { locationOf, renderApp } from '../../test/renderApp';

const ID = '7ACE0000000000000000000000000001';

beforeEach(installResizeObserver);

describe('unit:trace-routes', () => {
  it.each([
    ['', 'Traces'],
    ['/', 'Traces'],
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
  });
});
