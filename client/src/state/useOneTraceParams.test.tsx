/** `unit:trace-address`: two changes at once are both in the address. */
import { act, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it } from 'vitest';
import { useOneTraceParams } from './useOneTraceParams';

type Used = ReturnType<typeof useOneTraceParams>;

describe('useOneTraceParams', () => {
  it('a view that rests just as a step is opened doesn’t take it away', async () => {
    const got: { used: Used | null } = { used: null };
    const keep = (u: Used): void => {
      got.used = u;
    };
    function Page() {
      keep(useOneTraceParams());
      return null;
    }
    const router = createMemoryRouter([{ path: '/one', element: <Page /> }], {
      initialEntries: ['/one?from=now-1h&to=now&refresh=off&tz=UTC'],
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const { used } = got;
    await act(async () => {
      used?.set({ step: '4ad91ee0fec74f83' }, { replace: false });
      used?.set({ view: { from: 1, to: 9 } }, { replace: true });
      await Promise.resolve();
    });
    const search = new URLSearchParams(router.state.location.search);
    expect(Object.fromEntries(search)).toEqual({
      from: 'now-1h',
      to: 'now',
      refresh: 'off',
      step: '4ad91ee0fec74f83',
      tz: 'UTC',
      view: '1-9',
    });
  });
});
