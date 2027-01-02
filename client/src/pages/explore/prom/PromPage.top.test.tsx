// unit:prom-top: a query with more series than are shown has its highest, and says so (T07-043).
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
});

it('shows 60 of 412, adds them up when it is asked to, and Undo takes that back', async () => {
  const { user, router, api } = renderApp(url('stub_wide'));
  const range = vi.spyOn(api, 'queryRange');
  await ready();
  act(() => {
    resizeAll(1000, 240);
  });
  expect(await screen.findByRole('heading', { name: '60 of 412 series' })).toBeVisible();
  expect(screen.getByText(/^60 of 412 series ·/)).toBeVisible();
  expect(range.mock.calls.every(([, r]) => r.top?.k === 60)).toBe(true);
  expect(screen.queryByText('set for you')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Average of all' }));
  const q = () => new URLSearchParams(router.state.location.search).get('q');
  await waitFor(() => {
    expect(q()).toBe('avg(stub_wide)');
  });
  expect(screen.queryByText('set for you')).toBeNull();
  await waitFor(() => {
    expect(screen.queryByRole('button', { name: 'Average of all' })).toBeNull();
  });
  await user.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    expect(q()).toBe('stub_wide');
  });
});
