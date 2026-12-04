import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeModules } from '../../app/routeModules';
import { StubApi } from '../../api/StubApi';
import type { AlertRuleSpec } from '../../alerts/spec';
import { locationOf, renderApp } from '../../test/renderApp';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SPEC: AlertRuleSpec = {
  title: 'Checkout 5xx ratio',
  ownerTeam: 'payments',
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
  condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
  interval: '1m',
  for: '5m',
  severity: 'SEV2',
};

describe('Rules room (#528 §4.1, ALR-099)', () => {
  it('lists the rules with their facets and filters by link', async () => {
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    await api.createAlertRule({ ...SPEC, title: 'Queue depth' });
    await api.createAlertRule({
      ...SPEC,
      title: 'Error ratio',
      links: [
        {
          board: 'b-1',
          panel: 'p-1',
          refs: ['A'],
          origin: true,
          source: { boardVersion: 1, queryHash: `sha256:${'0'.repeat(64)}` },
        },
      ],
    });
    const { user, router } = renderApp('/t/demo/alerts/rules', { api });
    expect(await screen.findByRole('heading', { level: 1, name: 'Rules' })).toBeTruthy();
    const facets = await screen.findByRole('radiogroup', { name: 'Links' });
    await waitFor(() => {
      expect(within(facets).getByRole('radio', { name: 'All 3' })).toBeTruthy();
    });
    expect(within(facets).getByRole('radio', { name: 'Linked 1' })).toBeTruthy();
    expect(within(facets).getByRole('radio', { name: 'Standalone 2' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Queue depth' })).toBeTruthy();
    await user.click(within(facets).getByRole('radio', { name: 'Standalone 2' }));
    await waitFor(() => {
      expect(locationOf(router)).toContain('link=standalone');
    });
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Error ratio' })).toBeNull();
    });
    expect(await screen.findByRole('link', { name: 'Checkout 5xx ratio' })).toBeTruthy();
    // `/` focuses the search.
    document.body.focus();
    await user.keyboard('/');
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search rules' }));
    await user.click(screen.getByRole('link', { name: 'New rule' }));
    await waitFor(() => {
      expect(locationOf(router)).toMatch(/^\/t\/demo\/alerts\/rules\/new/);
    });
  });

  it('Back restores the earlier search in the box and the URL (review r5 R5-2)', async () => {
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    const { user, router } = renderApp('/t/demo/alerts/rules?q=alpha', { api });
    const box = await screen.findByRole<HTMLInputElement>('searchbox', { name: 'Search rules' });
    expect(box.value).toBe('alpha');
    const facets = await screen.findByRole('radiogroup', { name: 'Links' });
    await user.click(await within(facets).findByRole('radio', { name: /^Standalone/ }));
    await waitFor(() => {
      expect(locationOf(router)).toContain('link=standalone');
    });
    await user.clear(box);
    await user.type(box, 'bravo');
    await waitFor(() => {
      expect(new URLSearchParams(router.state.location.search).get('q')).toBe('bravo');
    });
    // Back while a write could still be waiting: type once more, then go Back at once.
    await user.type(box, 'x');
    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => {
      expect(new URLSearchParams(router.state.location.search).get('q')).toBe('alpha');
    });
    // After the debounce would have fired, both still say alpha.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(new URLSearchParams(router.state.location.search).get('q')).toBe('alpha');
    expect(new URLSearchParams(router.state.location.search).get('link')).toBeNull();
    expect(box.value).toBe('alpha');
  });

  it('Back to an entry with the same q drops the waiting write (review r6 R5-2)', async () => {
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    const { user, router } = renderApp('/t/demo/alerts/rules?q=alpha', { api });
    const box = await screen.findByRole<HTMLInputElement>('searchbox', { name: 'Search rules' });
    const facets = await screen.findByRole('radiogroup', { name: 'Links' });
    await user.click(await within(facets).findByRole('radio', { name: /^Standalone/ }));
    await waitFor(() => {
      expect(locationOf(router)).toContain('link=standalone');
    });
    // Both entries say q=alpha; x is typed and Back comes before the write.
    await user.type(box, 'x');
    await act(async () => {
      await router.navigate(-1);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get('q')).toBe('alpha');
    expect(params.get('link')).toBeNull();
    expect(box.value).toBe('alpha');
  });

  it('a search typed just before leaving does not hold the author back (review r7 R7-1)', async () => {
    const realBoards = routeModules.boards;
    let openBoards: () => void = () => undefined;
    const boardsGate = new Promise<void>((res) => {
      openBoards = res;
    });
    vi.spyOn(routeModules, 'boards').mockImplementation(async () => {
      await boardsGate;
      return realBoards();
    });
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    const { user, router } = renderApp('/t/demo/alerts/rules', { api });
    const box = await screen.findByRole<HTMLInputElement>('searchbox', { name: 'Search rules' });
    await user.type(box, 'bravo');
    await user.click(await screen.findByRole('link', { name: 'Boards' }));
    await waitFor(() => {
      expect(router.state.navigation.state).toBe('loading');
    });
    // Longer than the 250 ms debounce while Boards still loads: no search is written.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(new URLSearchParams(router.state.location.search).get('q')).toBeNull();
    openBoards();
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/boards');
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(router.state.location.pathname).toBe('/t/demo/boards');
  });
});
