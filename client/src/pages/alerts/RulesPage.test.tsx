/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeModules } from '../../app/routeModules';
import { StubApi } from '../../api/StubApi';
import type { RulePage } from '../../api/types';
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

  it('a search timer that fires while Boards is pending writes nothing (review r8 R7-1)', async () => {
    const realBoards = routeModules.boards;
    let openBoards: () => void = () => undefined;
    const boardsGate = new Promise<void>((res) => {
      openBoards = res;
    });
    vi.spyOn(routeModules, 'boards').mockImplementation(async () => {
      await boardsGate;
      return realBoards();
    });
    // The 250 ms search timer is held here and fired by the test; every other timer runs.
    const held = new Map<number, () => void>();
    let nextId = 1_000_000;
    const realSet = window.setTimeout.bind(window);
    const realClear = window.clearTimeout.bind(window);
    vi.spyOn(window, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== 250) return realSet(fn, ms);
      nextId += 1;
      held.set(nextId, fn);
      return nextId;
    }) as typeof window.setTimeout);
    vi.spyOn(window, 'clearTimeout').mockImplementation(((id?: number) => {
      if (id !== undefined && held.delete(id)) return;
      realClear(id);
    }) as typeof window.clearTimeout);
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    const { user, router } = renderApp('/t/demo/alerts/rules', { api });
    const box = await screen.findByRole<HTMLInputElement>('searchbox', { name: 'Search rules' });
    await user.type(box, 'bravo');
    await user.click(await screen.findByRole('link', { name: 'Boards' }));
    expect(router.state.navigation.state).toBe('loading');
    // The search timer fires while Boards is pending.
    const waiting = [...held.values()];
    expect(waiting.length).toBeGreaterThan(0);
    held.clear();
    act(() => {
      for (const fn of waiting) fn();
    });
    expect(new URLSearchParams(router.state.location.search).get('q')).toBeNull();
    openBoards();
    await waitFor(() => {
      expect(router.state.navigation.state).toBe('idle');
    });
    expect(router.state.location.pathname).toBe('/t/demo/boards');
  });

  it('a search timer that fires after Back writes nothing to the restored entry (review r9 R5-2)', async () => {
    // Every 250 ms search timer is recorded and held; the test fires it.
    const scheduled: (() => void)[] = [];
    const realSet = window.setTimeout.bind(window);
    const realClear = window.clearTimeout.bind(window);
    const heldIds = new Set<number>();
    let nextId = 2_000_000;
    vi.spyOn(window, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== 250) return realSet(fn, ms);
      nextId += 1;
      heldIds.add(nextId);
      scheduled.push(fn);
      return nextId;
    }) as typeof window.setTimeout);
    vi.spyOn(window, 'clearTimeout').mockImplementation(((id?: number) => {
      if (id !== undefined && heldIds.delete(id)) return;
      realClear(id);
    }) as typeof window.clearTimeout);
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    const { user, router } = renderApp('/t/demo/alerts/rules', { api });
    const box = await screen.findByRole<HTMLInputElement>('searchbox', { name: 'Search rules' });
    const facets = await screen.findByRole('radiogroup', { name: 'Links' });
    await user.click(await within(facets).findByRole('radio', { name: /^Standalone/ }));
    await waitFor(() => {
      expect(locationOf(router)).toContain('link=standalone');
    });
    await user.type(box, 'bravo');
    const typed = scheduled.at(-1);
    expect(typed).toBeDefined();
    // Back, then the timer typed on the Standalone entry fires before React cleans it up.
    act(() => {
      void router.navigate(-1);
      typed?.();
    });
    await waitFor(() => {
      expect(router.state.navigation.state).toBe('idle');
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    const params = new URLSearchParams(router.state.location.search);
    expect(router.state.location.pathname).toBe('/t/demo/alerts/rules');
    expect(params.get('q')).toBeNull();
    expect(params.get('link')).toBeNull();
    expect(within(facets).getByRole('radio', { name: /^All/ }).getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(box.value).toBe('');
  });
});

describe('Rules room state (#576 §4.6, ALR-102, ALR-005)', () => {
  it('shows each rule state with its glyph, name, counts and last evaluation; the select sends state', async () => {
    const api = new StubApi();
    const states = [
      'normal',
      'pending',
      'firing',
      'resolved',
      'nodata',
      'error',
      'paused',
    ] as const;
    const uids: Record<string, string> = {};
    for (const s of states) {
      const r = await api.createAlertRule({ ...SPEC, title: `Rule ${s}` });
      uids[s] = r.uid;
    }
    const evalAt = Date.now() - 90_000;
    api.setStubRuleState(uids['firing'] ?? '', {
      state: 'firing',
      counts: { firing: 3, pending: 1 },
      lastEvalAt: evalAt,
      lastEvalStatus: 'ok',
    });
    for (const s of states) {
      if (s === 'firing' || s === 'normal') continue;
      api.setStubRuleState(uids[s] ?? '', { state: s, counts: s === 'paused' ? {} : { [s]: 1 } });
    }
    const spy = vi.spyOn(api, 'listAlertRules');
    const { user, router } = renderApp('/t/demo/alerts/rules', { api });
    await screen.findByRole('link', { name: 'Rule firing' });
    const table = screen.getByRole('table', { name: 'Rules' });
    expect(within(table).getByRole('columnheader', { name: 'State' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Last evaluated' })).toBeTruthy();
    for (const s of states) {
      const row = table.querySelector(`[data-rule-row="${uids[s] ?? ''}"]`);
      expect(row).not.toBeNull();
      const cell = row?.querySelector('[data-rule-state]');
      expect(cell?.getAttribute('data-rule-state')).toBe(s);
      // A glyph and the state's name: never colour alone.
      expect(cell?.querySelector('[aria-hidden="true"]')?.textContent).toMatch(/^[●◐◉■○]$/);
      expect(cell?.textContent).toContain(s === 'nodata' ? 'no data' : s);
    }
    const firing = table.querySelector(`[data-rule-row="${uids['firing'] ?? ''}"]`);
    expect(firing?.querySelector('[data-rule-state]')?.textContent).toContain('· 3');
    const evaluated = firing?.querySelector('[data-last-eval]');
    // The age, relative to the room's time anchor, with the exact time in the title.
    expect(evaluated?.textContent).not.toBe('Never');
    expect(evaluated?.textContent).not.toBe('');
    expect(evaluated?.getAttribute('title')).toMatch(/\d/);
    const never = table.querySelector(`[data-rule-row="${uids['normal'] ?? ''}"] [data-last-eval]`);
    expect(never?.textContent).toBe('Never');
    await user.click(screen.getByRole('button', { name: /State/ }));
    await user.click(await screen.findByRole('option', { name: 'Firing' }));
    await waitFor(() => {
      expect(locationOf(router)).toContain('state=firing');
    });
    await waitFor(() => {
      expect(spy).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: ['firing'] }),
        expect.anything(),
      );
    });
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Rule pending' })).toBeNull();
    });
    expect(screen.getByRole('link', { name: 'Rule firing' })).toBeTruthy();
  });
});

describe('Rules room during a rolling upgrade (#576 review r1 #3)', () => {
  it('shows the previous release list items with the state unavailable', async () => {
    const recorded = JSON.parse(
      readFileSync(
        join(process.cwd(), 'src', 'api', 'testdata', 'rule-list-schema15.json'),
        'utf8',
      ),
    ) as { items: RulePage['items']; facets: RulePage['facets'] };
    const api = new StubApi();
    vi.spyOn(api, 'listAlertRules').mockResolvedValue({
      items: recorded.items,
      nextCursor: null,
      facets: recorded.facets,
    });
    renderApp('/t/demo/alerts/rules', { api });
    expect(await screen.findByRole('link', { name: 'Checkout 5xx ratio' })).toBeTruthy();
    const table = screen.getByRole('table', { name: 'Rules' });
    const row = table.querySelector('[data-rule-row="k3v9q2x7m1p0ab"]');
    expect(row?.querySelector('[data-rule-state]')?.textContent).toBe('—');
    expect(row?.querySelector('[data-last-eval]')?.textContent).toBe('—');
  });
});
