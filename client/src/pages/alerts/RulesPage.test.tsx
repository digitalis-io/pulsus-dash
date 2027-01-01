/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeModules } from '../../app/routeModules';
import { StubApi } from '../../api/StubApi';
import {
  ApiError,
  ExportTooBroadError,
  type RuleFilterOptionPage,
  type RulePage,
  type AlertRuleListItem,
} from '../../api/types';
import type { AlertRuleSpec } from '../../alerts/spec';
import { requestTimeout } from '../../data/requestTimeout';
import { installResizeObserver, resizeOf } from '../../test/fakeResizeObserver';
import { locationOf, renderApp } from '../../test/renderApp';
import { comeBack } from '../../test/routingKit';
import { dataNote, RuleStateTag } from './RulesPage';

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

  it('keeps its link filter over a new range, a zoom and another refresh (#792, code review r2 finding 1)', async () => {
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    const { user, router } = renderApp(
      '/t/demo/alerts/rules?from=now-1h&to=now&refresh=off&link=standalone&severity=SEV2',
      { api },
    );
    const facets = await screen.findByRole('radiogroup', { name: 'Links' });
    const kept = (range: RegExp): Promise<void> =>
      waitFor(() => {
        expect(locationOf(router)).toMatch(range);
        expect(locationOf(router)).toContain('link=standalone&severity=SEV2');
        expect(within(facets).getByRole('radio', { name: /^Standalone/ })).toBeChecked();
      });
    await user.click(screen.getByRole('radio', { name: /24h|Last 24 hours/ }));
    await kept(/from=now-24h/);
    // As a zoom on a chart moves the range, by the same dispatch.
    await user.click(await screen.findByRole('button', { name: /^Last 24 hours/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Time range' });
    await user.click(await within(dialog).findByRole('option', { name: 'Last 30 minutes' }));
    await kept(/from=now-30m/);
    await user.click(screen.getByRole('button', { name: /^Auto-refresh interval/ }));
    await user.click(await screen.findByRole('menuitemradio', { name: /^30/ }));
    await kept(/refresh=30s/);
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
    // The age, relative to when the list was read, with the exact time in the title.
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

describe('when each rule was evaluated and updated (#820)', () => {
  it('is by the time of the answer, not by the time bar, and stays so while a filter loads', async () => {
    // The time bar's anchor is 19 Nov 2026 13:03; the list is read now.
    const api = new StubApi();
    const { uid } = await api.createAlertRule({ ...SPEC, title: 'Checkout errors' });
    api.setStubRuleState(uid, {
      state: 'normal',
      counts: {},
      lastEvalAt: Date.now() - 65_000,
      lastEvalStatus: 'ok',
    });
    const list = api.listAlertRules.bind(api);
    let hold: Promise<void> | null = null;
    let release = (): void => undefined;
    vi.spyOn(api, 'listAlertRules').mockImplementation(async (...args) => {
      await hold;
      const page = await list(...args);
      const updatedAt = new Date(Date.now() - 5 * 60_000).toISOString();
      return { ...page, items: page.items.map((r) => ({ ...r, updatedAt })) };
    });
    const { user, router } = renderApp('/t/demo/alerts/rules', { api });
    const times = (): (string | null | undefined)[] => {
      const row = screen.getByRole('link', { name: 'Checkout errors' }).closest('tr');
      return ['[data-last-eval]', '[data-relative-time]'].map(
        (cell) => row?.querySelector(cell)?.textContent,
      );
    };
    await screen.findByRole('link', { name: 'Checkout errors' });
    expect(times()).toEqual(['1 min ago', '5 min ago']);
    // The last list stays until the filtered one answers, with its times.
    hold = new Promise((resolve) => {
      release = resolve;
    });
    await user.click(screen.getByRole('button', { name: /State/ }));
    await user.click(await screen.findByRole('option', { name: 'Normal' }));
    await waitFor(() => {
      expect(locationOf(router)).toContain('state=normal');
    });
    expect(times()).toEqual(['1 min ago', '5 min ago']);
    release();
  });
});

describe('when the list is read again (#820 review r1 #1)', () => {
  const at = Date.UTC(2026, 11, 23, 12, 0, 0);
  /** Two pages of rules whose last evaluation stays where it was; `go` moves the time on. */
  async function open(search = '', later = 0) {
    let now = at;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const api = new StubApi();
    const { items, facets } = JSON.parse(
      readFileSync(
        join(process.cwd(), 'src', 'api', 'testdata', 'rule-list-schema15.json'),
        'utf8',
      ),
    ) as { items: RulePage['items']; facets: RulePage['facets'] };
    const item = (uid: string) => ({
      ...(items[0] as RulePage['items'][number]),
      uid,
      title: uid,
      state: 'normal' as const,
      lastEvalAt: at - 65_000,
      updatedAt: new Date(at - 5 * 60_000).toISOString(),
    });
    const list = vi
      .spyOn(api, 'listAlertRules')
      .mockImplementation((req) =>
        Promise.resolve(
          req.cursor === undefined
            ? { items: [item('first')], nextCursor: 'two', facets }
            : { items: [item('second')], nextCursor: null, facets },
        ),
      );
    const app = renderApp(`/t/demo/alerts/rules${search}`, { api, now: () => now });
    await screen.findByRole('link', { name: 'first' });
    now += later;
    await app.user.click(screen.getByRole('button', { name: 'Show more' }));
    await screen.findByRole('link', { name: 'second' });
    const row = (uid: string): Element | null => document.querySelector(`[data-rule-row="${uid}"]`);
    return {
      ...app,
      list,
      row,
      ages: () =>
        ['first', 'second'].map((r) => row(r)?.querySelector('[data-last-eval]')?.textContent),
      asOf: () => document.querySelector('[data-read-at]')?.textContent,
      go: (ms: number): void => {
        now += ms;
      },
    };
  }
  const HOUR = 3_600_000;
  const comeBack = (): void => {
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('visibilitychange'));
    });
  };

  it('reads every loaded page again on Refresh now and on a return to the tab, and keeps the rows', async () => {
    const s = await open();
    expect(s.ages()).toEqual(['1 min ago', '1 min ago']);
    expect(s.asOf()).toBe('As of 23 Dec 2026, 12:00:00');
    const rows = [s.row('first'), s.row('second')];
    s.go(3 * HOUR);
    await s.user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(s.ages()).toEqual(['3 hr ago', '3 hr ago']);
    });
    expect(s.asOf()).toBe('As of 23 Dec 2026, 15:00:00');
    expect(s.list).toHaveBeenCalledTimes(4);
    s.go(HOUR);
    comeBack();
    await waitFor(() => {
      expect(s.ages()).toEqual(['4 hr ago', '4 hr ago']);
    });
    expect(s.list).toHaveBeenCalledTimes(6);
    // The same rows all along, so the page stays where it was scrolled to.
    expect([s.row('first'), s.row('second')]).toEqual(rows);
    expect(rows.every((r) => r?.isConnected)).toBe(true);
  });

  it('reads it again on an auto-refresh tick', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const s = await open('?refresh=30s');
      s.go(3 * HOUR);
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      await waitFor(() => {
        expect(s.ages()).toEqual(['3 hr ago', '3 hr ago']);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the list and its time when it cannot be read again, and says so', async () => {
    const s = await open();
    s.go(3 * HOUR);
    s.list.mockRejectedValue(new ApiError('forbidden', 'no'));
    await s.user.click(screen.getByRole('button', { name: 'Refresh now' }));
    expect((await screen.findByRole('alert', {}, { timeout: 5000 })).textContent).toContain(
      'The rules could not be read',
    );
    expect(s.ages()).toEqual(['1 min ago', '1 min ago']);
    expect(s.asOf()).toBe('As of 23 Dec 2026, 12:00:00');
  });

  it('says both times when a page was read much later than another', async () => {
    const s = await open('', 5 * 60_000);
    expect(s.asOf()).toBe('As of 23 Dec 2026, 12:00:00 – 12:05:00');
    expect(s.ages()).toEqual(['1 min ago', '6 min ago']);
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

describe('a rule without data (T16-003)', () => {
  const NOW = Date.UTC(2027, 0, 1, 14, 30);
  const rule = (over: Partial<AlertRuleListItem>) =>
    ({ uid: 'r', kind: 'threshold', lastEvalStatus: 'noData', ...over }) as AlertRuleListItem;
  const counts = { pending: 0, firing: 2, resolved: 0, nodata: 0, error: 1, paused: 0 };
  const note = (over: Partial<AlertRuleListItem>): string | null =>
    dataNote(rule({ counts, ...over }), NOW, 'UTC');
  it('is no data, or says so below what its alerts were', () => {
    const v = render(<RuleStateTag rule={rule({ state: 'nodata', counts })} />);
    expect(v.container.textContent).toMatch(/no data$/);
    expect(note({ state: 'nodata' })).toBeNull();
    v.rerender(<RuleStateTag rule={rule({ state: 'nolines', counts })} />);
    expect(v.container.textContent).toMatch(/no lines$/);
    expect(note({ state: 'nolines', lastEvalStatus: 'noLines' })).toBeNull();
    expect(note({ state: 'firing' })).toBe('No data now.');
    expect(note({ state: 'firing', lastEvalStatus: 'ok' })).toBeNull();
    expect(note({ state: 'firing', kind: 'absence' })).toBeNull();
    expect(note({ state: 'paused' })).toBeNull();
  });
  it('says since when the data of alerts that fire has stopped, also of some of them', () => {
    const since = Date.UTC(2027, 0, 1, 14, 5);
    const stopped = (count: number, over: Partial<AlertRuleListItem> = {}): string | null =>
      note({ state: 'firing', lastEvalStatus: 'ok', dataStopped: { count, since }, ...over });
    expect(stopped(3)).toBe('Data stopped since 14:05.');
    expect(stopped(1)).toBe('Data of 1 in 3 stopped since 14:05.');
    expect(stopped(3, { lastEvalStatus: 'noData' })).toBe('Data stopped since 14:05.');
    expect(stopped(3, { state: 'paused' })).toBeNull();
  });
  it('says what is open outside of alerts that are over here, also of a paused rule', () => {
    const openOutside = { count: 1, since: Date.UTC(2027, 0, 1, 13, 20), at: ['jira' as const] };
    const open =
      'Data stopped at 13:20. The ticket in Jira stays open until it is fine again or somebody closes it.';
    expect(note({ state: 'normal', lastEvalStatus: 'ok', openOutside })).toBe(open);
    expect(note({ state: 'paused', openOutside })).toBe(open);
    expect(note({ state: 'firing', openOutside })).toBe(`No data now. ${open}`);
  });
});

/** The filter tests drive many steps; under host load they need more than the default 20 s. */
const FILTER_TEST_MS = 60_000;

/** The option pages of the server tests (3), (2) and the teams t000…t259 (#529 §5). */
function fakeOptions(): (
  field: 'board' | 'team' | 'folder',
  q: string,
  cursor: string | null,
) => Promise<RuleFilterOptionPage> {
  const pad = (n: number, w: number): string => String(n).padStart(w, '0');
  // Boards: every page is the server's q=Checkout answer, whatever q is.
  const boards = Array.from({ length: 60 }, (_, i) => {
    const uid = `co-${pad(i + 1, 2)}`;
    return { value: uid, label: 'Checkout', detail: `Root · ${uid}` };
  });
  // Folders ops-1…ops-200 by (title, uid): "Operations" first, "Operations (old)" (ops-1) last.
  const folders = Array.from({ length: 200 }, (_, i) => ({
    value: `ops-${String(i + 1)}`,
    label: i === 0 ? 'Operations (old)' : 'Operations',
    detail: `ops-${String(i + 1)}`,
  })).sort((a, b) =>
    a.label === b.label ? (a.value < b.value ? -1 : 1) : a.label < b.label ? -1 : 1,
  );
  const teams = Array.from({ length: 260 }, (_, i) => ({
    value: `t${pad(i, 3)}`,
    label: `t${pad(i, 3)}`,
  }));
  return (field, q, cursor) => {
    const lower = q.toLowerCase();
    const all =
      field === 'board'
        ? boards
        : (field === 'folder' ? folders : teams).filter(
            (o) => o.label.toLowerCase().includes(lower) || o.value.includes(lower),
          );
    const page = cursor === null ? 1 : Number(cursor.slice(1));
    const items = all.slice((page - 1) * 50, page * 50);
    return Promise.resolve({ items, next: page * 50 < all.length ? `p${String(page + 1)}` : null });
  };
}

describe('Rules room filters (#529 §3.6, ALR-102)', () => {
  it(
    'filters beyond the first page',
    async () => {
      const api = new StubApi();
      await api.createAlertRule(SPEC);
      const options = vi.spyOn(api, 'ruleFilterOptions').mockImplementation(fakeOptions());
      const list = vi.spyOn(api, 'listAlertRules');
      const { user, router } = renderApp('/t/demo/alerts/rules', { api });
      await screen.findByRole('link', { name: 'Checkout 5xx ratio' });

      const board = screen.getByRole('combobox', { name: 'Board' });
      await user.click(board);
      await user.type(board, 'Checkout');
      await waitFor(() => {
        expect(options).toHaveBeenCalledWith('board', 'Checkout', null, expect.anything());
      });
      await user.click(await screen.findByRole('option', { name: 'Show more' }));
      await waitFor(() => {
        expect(options).toHaveBeenCalledWith('board', 'Checkout', 'p2', expect.anything());
      });
      await user.click(await screen.findByRole('option', { name: 'Checkout · Root · co-60' }));
      await waitFor(() => {
        expect(locationOf(router)).toContain('board=co-60');
      });
      await waitFor(() => {
        expect(list).toHaveBeenLastCalledWith(
          expect.objectContaining({ board: 'co-60' }),
          expect.anything(),
        );
      });

      const folder = screen.getByRole('combobox', { name: 'Folder' });
      await user.click(folder);
      await user.type(folder, 'ops-1');
      await waitFor(() => {
        expect(options).toHaveBeenCalledWith('folder', 'ops-1', null, expect.anything());
      });
      await user.click(await screen.findByRole('option', { name: 'Show more' }));
      await waitFor(() => {
        expect(options).toHaveBeenCalledWith('folder', 'ops-1', 'p2', expect.anything());
      });
      await user.click(await screen.findByRole('option', { name: 'Show more' }));
      await user.click(await screen.findByRole('option', { name: /^Operations \(old\)/ }));
      await waitFor(() => {
        expect(list).toHaveBeenLastCalledWith(
          expect.objectContaining({ folder: 'ops-1' }),
          expect.anything(),
        );
      });

      const team = screen.getByRole('combobox', { name: 'Team' });
      await user.click(team);
      await user.type(team, 't259');
      const t259 = await screen.findByRole('option', { name: 't259' });
      expect(screen.queryByRole('option', { name: 'Show more' })).toBeNull();
      await user.click(t259);
      await waitFor(() => {
        expect(list).toHaveBeenLastCalledWith(
          expect.objectContaining({ team: 't259' }),
          expect.anything(),
        );
      });

      await user.click(screen.getByRole('button', { name: /^Kind/ }));
      await user.click(await screen.findByRole('option', { name: 'Absence' }));
      await waitFor(() => {
        expect(list).toHaveBeenLastCalledWith(
          expect.objectContaining({ kind: ['absence'] }),
          expect.anything(),
        );
      });
      await user.click(screen.getByRole('button', { name: /^Severity/ }));
      await user.click(await screen.findByRole('option', { name: /SEV1/ }));
      await waitFor(() => {
        expect(list).toHaveBeenLastCalledWith(
          expect.objectContaining({ severity: ['SEV1'] }),
          expect.anything(),
        );
      });
      const params = new URLSearchParams(router.state.location.search);
      expect([
        params.get('board'),
        params.get('folder'),
        params.get('team'),
        params.get('kind'),
        params.get('severity'),
      ]).toEqual(['co-60', 'ops-1', 't259', 'absence', 'SEV1']);
      await user.click(screen.getByRole('button', { name: 'Clear filters' }));
      await waitFor(() => {
        const after = new URLSearchParams(router.state.location.search);
        expect(['board', 'folder', 'team', 'kind', 'severity'].map((k) => after.get(k))).toEqual([
          null,
          null,
          null,
          null,
          null,
        ]);
      });
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
      });
    },
    FILTER_TEST_MS,
  );

  it(
    'URL values resolve to their labels; unknown values show raw',
    async () => {
      const api = new StubApi();
      await api.createAlertRule(SPEC);
      vi.spyOn(api, 'ruleFilterOptions').mockImplementation(fakeOptions());
      renderApp('/t/demo/alerts/rules?team=t259&folder=ops-1&board=co-60', { api });
      await waitFor(() => {
        expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Board' }).value).toBe(
          'Checkout · Root · co-60',
        );
      });
      await waitFor(() => {
        expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Folder' }).value).toBe(
          'Operations (old)',
        );
      });
      expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Team' }).value).toBe('t259');
      cleanup();

      const gone = new StubApi();
      await gone.createAlertRule(SPEC);
      vi.spyOn(gone, 'ruleFilterOptions').mockImplementation(fakeOptions());
      renderApp('/t/demo/alerts/rules?team=gone&folder=gone&board=gone', { api: gone });
      expect(await screen.findByText('No rule matches', {})).toBeTruthy();
      await waitFor(() => {
        for (const name of ['Board', 'Folder', 'Team']) {
          expect(screen.getByRole<HTMLInputElement>('combobox', { name }).value).toBe('gone');
        }
      });
    },
    FILTER_TEST_MS,
  );

  it(
    'a URL value found past page 40 resolves to its label (review r1 #1)',
    async () => {
      const api = new StubApi();
      await api.createAlertRule(SPEC);
      // 60 pages while looking up b-45-0; it is the first option of page 45.
      const calls: (string | null)[] = [];
      vi.spyOn(api, 'ruleFilterOptions').mockImplementation((field, q, cursor) => {
        calls.push(cursor);
        const page = cursor === null ? 1 : Number(cursor.slice(1));
        const items = Array.from({ length: 50 }, (_, i) => ({
          value: `b-${String(page)}-${String(i)}`,
          label: page === 45 && i === 0 ? 'Far board' : 'Board',
          detail: `Root · b-${String(page)}-${String(i)}`,
        }));
        return Promise.resolve({
          items: field === 'board' && q === 'b-45-0' ? items : [],
          next: page < 60 ? `p${String(page + 1)}` : null,
        });
      });
      renderApp('/t/demo/alerts/rules?board=b-45-0', { api });
      await waitFor(() => {
        expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Board' }).value).toBe(
          'Far board · Root · b-45-0',
        );
      });
      // The lookup stops at the page that holds the value.
      expect(calls.at(-1)).toBe('p45');
    },
    FILTER_TEST_MS,
  );

  it(
    'link and team cells',
    async () => {
      const api = new StubApi();
      const item = (uid: string, links: { count: number; boards?: number }) => ({
        uid,
        title: `Rule ${uid}`,
        kind: 'threshold',
        severity: 'SEV2',
        version: 1,
        updatedAt: '2026-12-02T10:00:00.000Z',
        updatedBy: { kind: 'local' as const, name: 'Local user' },
        links,
        paused: false,
        ownerTeam: `team-${uid}`,
      });
      vi.spyOn(api, 'listAlertRules').mockResolvedValue({
        items: [
          item('a', { count: 0, boards: 0 }),
          item('b', { count: 3, boards: 2 }),
          item('c', { count: 1, boards: 1 }),
          item('d', { count: 2 }),
        ],
        nextCursor: null,
        facets: { linked: 3, standalone: 1 },
      });
      renderApp('/t/demo/alerts/rules', { api });
      await screen.findByRole('link', { name: 'Rule a' });
      const table = screen.getByRole('table', { name: 'Rules' });
      expect(within(table).getByRole('columnheader', { name: 'Owner team' })).toBeTruthy();
      const cell = (uid: string, sel: string) =>
        table.querySelector(`[data-rule-row="${uid}"] ${sel}`);
      expect(['a', 'b', 'c', 'd'].map((u) => cell(u, '[data-link]')?.textContent)).toEqual([
        'Standalone',
        '2 boards',
        '1 board',
        'Linked',
      ]);
      expect(
        ['a', 'b', 'c', 'd'].map((u) => cell(u, '[data-link]')?.getAttribute('data-link')),
      ).toEqual(['standalone', 'linked', 'linked', 'linked']);
      expect(cell('b', '[data-owner-team]')?.textContent).toBe('team-b');
    },
    FILTER_TEST_MS,
  );
});

describe('Rules room link states (#579, ALR-102)', () => {
  it(
    'shows the Unlinked and Drifted facets, filters by them and names each row’s link state',
    async () => {
      const api = new StubApi();
      const item = (
        uid: string,
        links: {
          count: number;
          boards?: number;
          drifted?: number;
          unlinked?: number;
          reason?: string;
        },
      ) => ({
        uid,
        title: `Rule ${uid}`,
        kind: 'threshold',
        severity: 'SEV2',
        version: 1,
        updatedAt: '2026-12-02T10:00:00.000Z',
        updatedBy: { kind: 'local' as const, name: 'Local user' },
        links,
        paused: false,
        ownerTeam: 'payments',
      });
      const list = vi.spyOn(api, 'listAlertRules').mockResolvedValue({
        items: [
          item('d', { count: 2, boards: 1, drifted: 1, unlinked: 1, reason: 'boardDeleted' }),
          item('u', { count: 1, boards: 1, drifted: 0, unlinked: 1, reason: 'panelRemoved' }),
          item('l', { count: 2, boards: 2, drifted: 0, unlinked: 0 }),
          item('s', { count: 0, boards: 0, drifted: 0, unlinked: 0 }),
        ],
        nextCursor: null,
        facets: { linked: 34, standalone: 51, unlinked: 2, drifted: 3 },
      } as unknown as RulePage);
      const { user, router } = renderApp('/t/demo/alerts/rules', { api });
      await screen.findByRole('link', { name: 'Rule d' });
      const facets = await screen.findByRole('radiogroup', { name: 'Links' });
      expect(within(facets).getByRole('radio', { name: 'Unlinked 2' })).toBeTruthy();
      expect(within(facets).getByRole('radio', { name: 'Drifted 3' })).toBeTruthy();
      const table = screen.getByRole('table', { name: 'Rules' });
      const cell = (uid: string) =>
        table.querySelector(`[data-rule-row="${uid}"] [data-link]`)?.textContent;
      expect(['d', 'u', 'l', 's'].map(cell)).toEqual([
        '≠ Drifted',
        'Unlinked · panel removed',
        '2 boards',
        'Standalone',
      ]);
      await user.click(within(facets).getByRole('radio', { name: 'Unlinked 2' }));
      await waitFor(() => {
        expect(locationOf(router)).toContain('link=unlinked');
      });
      await waitFor(() => {
        expect(list).toHaveBeenLastCalledWith(
          expect.objectContaining({ link: 'unlinked' }),
          expect.anything(),
        );
      });
    },
    FILTER_TEST_MS,
  );
});

describe('Rules room: a read that never answers', () => {
  it('ends at the time limit: the list stays with a notice, and the next refresh reads again', async () => {
    const api = new StubApi();
    await api.createAlertRule({ ...SPEC });
    const { user } = renderApp('/t/demo/alerts/rules', { api });
    await screen.findByRole('link', { name: SPEC.title });
    const list = vi.spyOn(api, 'listAlertRules').mockImplementation(() => new Promise(() => {}));
    requestTimeout.ms = 200;
    try {
      await user.click(screen.getByRole('button', { name: 'Refresh now' }));
      await screen.findByRole('button', { name: 'Retry' }, { timeout: 5000 });
      expect(screen.getByRole('link', { name: SPEC.title })).toBeTruthy();
      const before = list.mock.calls.length;
      await user.click(screen.getByRole('button', { name: 'Refresh now' }));
      await waitFor(() => {
        expect(list.mock.calls.length).toBeGreaterThan(before);
      });
    } finally {
      requestTimeout.ms = 60_000;
    }
  });
});

describe('Rules room export and managed rows (#672 §4.3, ALR-103)', () => {
  it('Export downloads the filtered rules', async () => {
    const api = new StubApi();
    await api.createAlertRule({ ...SPEC, ownerTeam: 'a' });
    const exported = vi
      .spyOn(api, 'exportAlertRules')
      .mockResolvedValue('---\nkind: "AlertRule"\n');
    const created = vi.fn<(b: Blob) => string>(() => 'blob:alert-rules');
    const revoked = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: created, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revoked, configurable: true });
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push(`${this.download} ${this.href}`);
    });
    const { user } = renderApp('/t/demo/alerts/rules?team=a', { api });
    const button = await screen.findByRole('button', { name: 'Export' });
    await user.click(button);
    await waitFor(() => {
      expect(downloads).toEqual(['alert-rules.yaml blob:alert-rules']);
    });
    expect(exported.mock.calls[0]?.[0]).toEqual({ team: 'a' });
    expect(created).toHaveBeenCalledTimes(1);
    expect(revoked).toHaveBeenCalledWith('blob:alert-rules');

    exported.mockRejectedValue(new ExportTooBroadError('export.tooMany', 812, 500));
    await user.click(button);
    expect(
      await screen.findByText('812 rules match; export takes up to 500. Narrow the filters.'),
    ).toHaveAttribute('role', 'alert');
    expect(downloads).toHaveLength(1);
  });

  it('Git-managed row offers Propose change', async () => {
    const api = new StubApi();
    const r = await api.createAlertRule(SPEC);
    const list = api.listAlertRules.bind(api);
    vi.spyOn(api, 'listAlertRules').mockImplementation(async (req, signal) => {
      const page = await list(req, signal);
      return {
        ...page,
        items: page.items.map((i) => (i.uid === r.uid ? { ...i, managedBy: 'git:ops' } : i)),
      };
    });
    const get = vi.spyOn(api, 'getAlertRule');
    const { user, router } = renderApp('/t/demo/alerts/rules', { api });
    await screen.findByRole('link', { name: SPEC.title });
    const row = document.querySelector<HTMLElement>(`[data-rule-row="${r.uid}"]`);
    if (row === null) throw new Error('no row');
    expect(row).toHaveTextContent('Managed by Git · Propose change');
    const propose = within(row).getByRole('button', { name: 'Propose change' });
    expect(propose).toHaveAttribute('aria-disabled', 'true');
    expect(propose).toHaveAccessibleDescription('Propose change arrives with Git sync');
    const at = locationOf(router);
    await user.click(propose);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(locationOf(router)).toBe(at);
    expect(get).not.toHaveBeenCalled();
  });
});

describe('Rules room: as the boards (T08 §4.7)', () => {
  /** jsdom has no layout: the page is as wide as is said. */
  const wide = (px: number): void => {
    const page = document.querySelector('[data-rule-filters]')?.closest<HTMLElement>('[data-page]');
    if (page == null) throw new Error('no page');
    Object.defineProperty(page, 'clientWidth', { value: px, configurable: true });
    act(() => {
      resizeOf(page, px, 600);
    });
  };

  it('has only the columns that there is room for, and a note reaches across them', async () => {
    installResizeObserver();
    const api = new StubApi();
    const { uid } = await api.createAlertRule({ ...SPEC, kind: 'threshold' });
    api.setStubRuleState(uid, { state: 'firing', counts: { firing: 1 }, lastEvalStatus: 'noData' });
    renderApp('/t/demo/alerts/rules', { api });
    await screen.findByRole('link', { name: SPEC.title });
    const heads = () => screen.getAllByRole('columnheader').map((h) => h.textContent);
    const all = [
      'Rule',
      'State',
      'Last evaluated',
      'Kind',
      'Severity',
      'Owner team',
      'Links',
      'Version',
      'Updated',
      'Silence',
    ];
    expect(heads()).toEqual(all);
    const left = (...gone: string[]) => all.filter((h) => !gone.includes(h));
    for (const [px, expected] of [
      [1180, all],
      [900, left('Kind', 'Version')],
      [763, left('Kind', 'Version', 'Updated', 'Last evaluated')],
      [507, ['Rule', 'State', 'Severity', 'Silence']],
      [341, ['Rule', 'State', 'Severity']],
      [240, ['Rule', 'State']],
    ] as const) {
      wide(px);
      expect(heads()).toEqual(expected);
      const row = document.querySelector(`[data-rule-row="${uid}"]`);
      expect(row?.children).toHaveLength(expected.length);
      expect(document.querySelector(`[data-rule-note="${uid}"] td`)).toHaveAttribute(
        'colspan',
        String(expected.length),
      );
      expect(row?.querySelector('[data-severity]')?.textContent).toContain('SEV');
    }
  });

  it('keeps an open dialog, with what is typed, when its column has no room any more', async () => {
    installResizeObserver();
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    const { user } = renderApp('/t/demo/alerts/rules', { api });
    await user.click(await screen.findByRole('button', { name: `Silence ${SPEC.title}` }));
    const reason = await screen.findByRole('textbox', { name: 'Reason' });
    await user.type(reason, 'Disk is being replaced');
    wide(341);
    expect(document.querySelectorAll('[data-rule-row] [data-silence]')).toHaveLength(0);
    expect(screen.getByRole('textbox', { name: 'Reason' })).toBe(reason);
    expect(reason).toHaveValue('Disk is being replaced');
  });

  it.each([
    ['its row', 'search'],
    ['its column', 'rule'],
  ] as const)('the focus stays on the page when %s is gone as the dialog closes', async (_, to) => {
    installResizeObserver();
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    const { user } = renderApp('/t/demo/alerts/rules', { api });
    await user.click(await screen.findByRole('button', { name: `Silence ${SPEC.title}` }));
    await screen.findByRole('textbox', { name: 'Reason' });
    if (to === 'rule') wide(341);
    else {
      const list = api.listAlertRules.bind(api);
      vi.spyOn(api, 'listAlertRules').mockImplementation(async (req, signal) => ({
        ...(await list(req, signal)),
        items: [],
      }));
      comeBack();
      await waitFor(() => {
        expect(document.querySelector('[data-rule-row]')).toBeNull();
      });
    }
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(document.activeElement?.getAttribute(to === 'rule' ? 'title' : 'aria-label')).toBe(
        to === 'rule' ? SPEC.title : 'Search rules',
      );
    });
  });

  it('says in full, on hover, what a narrow column may cut', async () => {
    const api = new StubApi();
    const { uid } = await api.createAlertRule({
      ...SPEC,
      ownerTeam: 'platform-infrastructure',
      links: [
        {
          board: 'gone',
          panel: 'p-1',
          refs: ['A'],
          origin: true,
          source: { boardVersion: 1, queryHash: `sha256:${'0'.repeat(64)}` },
        },
      ],
    });
    renderApp('/t/demo/alerts/rules', { api });
    await screen.findByRole('link', { name: SPEC.title });
    const row = document.querySelector<HTMLElement>(`[data-rule-row="${uid}"]`);
    if (row === null) throw new Error('no row');
    expect(within(row).getByTitle('platform-infrastructure')).toBeInTheDocument();
    expect(within(row).getByTitle('Unlinked · board missing')).toBeInTheDocument();
    // The time in full, and who.
    expect(row.querySelector('[data-relative-time]')?.getAttribute('title')).toMatch(
      /\d{4}, \d\d:\d\d.* · Ada Admin$/,
    );
  });

  it('leaves more room to the title where a badge stands beside it', async () => {
    installResizeObserver();
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    const list = api.listAlertRules.bind(api);
    vi.spyOn(api, 'listAlertRules').mockImplementation(async (req, signal) => {
      const page = await list(req, signal);
      return { ...page, items: page.items.map((i) => ({ ...i, managedBy: 'git:ops' })) };
    });
    renderApp('/t/demo/alerts/rules', { api });
    await screen.findByRole('link', { name: SPEC.title });
    wide(1100);
    expect(screen.queryByRole('columnheader', { name: 'Kind' })).toBeNull();
    // The page of a window of 1440 px.
    wide(1179);
    expect(screen.getByRole('columnheader', { name: 'Kind' })).toBeInTheDocument();
  });

  it('names a filter as it reads, and has its actions in the order of the other pages', async () => {
    const api = new StubApi();
    await api.createAlertRule(SPEC);
    renderApp('/t/demo/alerts/rules?severity=SEV2', { api });
    await screen.findByRole('link', { name: SPEC.title });
    expect(screen.getByRole('button', { name: 'Kind All' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Severity .* SEV2$/ })).toBeInTheDocument();
    const actions = screen.getByRole('group', { name: 'Actions for rules' });
    expect([...actions.children].map((a) => a.textContent)).toEqual([
      'Import',
      'Export',
      'New rule',
    ]);
  });
});
