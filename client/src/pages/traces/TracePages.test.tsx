/** unit:trace-routes (IA-022): the four pages of `query/traceql` by their addresses, and none of them in the menu. */
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '../../test/editorDom';
import { renderApp } from '../../test/renderApp';

const ID = '7ACE0000000000000000000000000001';

describe('unit:trace-routes', () => {
  it.each([
    ['', 'Traces'],
    ['/', 'Traces'],
    ['/compare', 'Two traces'],
    ['/map', 'Map of calls'],
    ['/map/', 'Map of calls'],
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

  it('nothing in the menu leads there', async () => {
    renderApp('/t/demo/boards');
    const menu = await screen.findByRole('navigation', { name: 'Main' });
    for (const a of within(menu).getAllByRole('link')) {
      expect(a.getAttribute('href')).not.toContain('traceql');
    }
  });
});
