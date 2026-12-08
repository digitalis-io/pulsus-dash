/**
 * #652: the board route's module load starts the grid chunk, so the grid has loaded by the time the
 * board answers (the board then renders its panels directly, without the grid's Suspense retry).
 */
import { QueryClient } from '@tanstack/react-query';
import { waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { createClock } from '../state/clock';
import { createAppRouter, type RouterDeps } from './router';

const preloadBoardGrid = vi.fn(() => Promise.resolve());
vi.mock('../pages/board/BoardPage', () => ({
  BoardPage: () => null,
  preloadBoardGrid: () => preloadBoardGrid(),
}));

describe('board route grid chunk (#652)', () => {
  it('the board route starts the grid chunk as its module loads', async () => {
    const deps: RouterDeps = {
      api: new StubApi(),
      queryClient: new QueryClient(),
      clock: createClock(() => 0),
      timeZone: 'UTC',
    };
    const router = createAppRouter(deps, {
      kind: 'memory',
      initialEntries: ['/t/demo/board/b-1?from=now-1h&to=now&refresh=off'],
    });
    await waitFor(() => {
      expect(router.state.initialized).toBe(true);
      expect(router.state.navigation.state).toBe('idle');
    });
    expect(preloadBoardGrid).toHaveBeenCalled();
    router.dispose();
  });
});
