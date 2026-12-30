/** Explore's Create alert (#528 §3.5, T09): the query goes in navigation state, never in the URL. */
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openExplore, ready, url } from '../../../test/exploreTestKit';
import { fakeEditorSource } from '../../../test/fakeEditor';
import { F } from '../../../test/fakePromSource';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf } from '../../../test/renderApp';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  fakeEditorSource.data = F;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const Q = 'http_requests_total';

describe('Create alert (#528 §3.5, ALR-099)', () => {
  it('navigates to a new rule with the query, rate and filters in state', async () => {
    const { user, router } = openExplore(url(Q, '&rate=off&f=job%3Dcheckout'));
    await ready();
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Alert me' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/alerts/rules/new');
    });
    // The editor read the state once and replaced the entry (#528 §3.5).
    const a = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Query A' });
    expect(a.value).toBe(Q);
    const loc = locationOf(router);
    expect(loc).not.toContain('http_requests_total');
    expect(loc).not.toContain('f=');
    expect(loc).toContain('from=');
  });

  it('is disabled while the query is blank', async () => {
    openExplore(url());
    await ready();
    const b = await screen.findByRole('button', { name: 'Save' });
    expect(b.hasAttribute('disabled') || b.getAttribute('aria-disabled') === 'true').toBe(true);
  });
});
