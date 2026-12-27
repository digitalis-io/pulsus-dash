import { screen, render } from '@testing-library/react';
import { StrictMode } from 'react';
import { expect, it } from 'vitest';
import { StubApi } from '../api/StubApi';
import { createClock } from '../state/clock';
import { App } from './App';
import { createQueryClient } from './queryClient';
import { createAppRouter } from './router';

/** The dev server runs in StrictMode, which mounts twice: that must not cancel the session under way. */
it('a page that waits for its session opens in StrictMode too', async () => {
  const api = new StubApi();
  const answer = api.getSession.bind(api);
  api.getSession = async (signal) => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    signal?.throwIfAborted();
    return answer(signal);
  };
  const deps = { api, queryClient: createQueryClient(), clock: createClock(), timeZone: 'UTC' };
  const router = createAppRouter(deps, { kind: 'memory', initialEntries: ['/t/demo/boards'] });
  render(
    <StrictMode>
      <App deps={deps} router={router} />
    </StrictMode>,
  );
  expect(await screen.findByRole('navigation', { name: 'Main' })).toBeInTheDocument();
});
