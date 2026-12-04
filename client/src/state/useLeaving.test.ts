/** `isLeaving` reads the router's state when called, not a copy from the last render (#528 r8). */
import { createMemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { isLeaving } from './useLeaving';

describe('isLeaving (review r8)', () => {
  it('follows the live router state: here, pending elsewhere, arrived elsewhere', async () => {
    let open: () => void = () => undefined;
    const held = new Promise<void>((res) => {
      open = res;
    });
    const router = createMemoryRouter(
      [
        { path: '/rules', element: null },
        { path: '/boards', element: null, loader: () => held.then(() => null) },
      ],
      { initialEntries: ['/rules'] },
    );
    router.initialize();
    expect(isLeaving(router, '/rules')).toBe(false);
    const done = router.navigate('/boards');
    // No render in between: the same call now sees the pending navigation.
    expect(router.state.navigation.state).toBe('loading');
    expect(isLeaving(router, '/rules')).toBe(true);
    open();
    await done;
    expect(router.state.location.pathname).toBe('/boards');
    expect(isLeaving(router, '/rules')).toBe(true);
    expect(isLeaving(router, '/boards')).toBe(false);
    router.dispose();
  });

  it('is false without a router (component tests)', () => {
    expect(isLeaving(null, '/rules')).toBe(false);
  });
});
