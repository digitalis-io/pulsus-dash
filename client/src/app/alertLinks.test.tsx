/// <reference types="node" />
/**
 * The links of alert messages (#795): every link that a really rendered message of any kind carries
 * (`wire/fixtures/alert-message-links/links.json`, written and checked by Go `TestAlertMessageLinks`)
 * opens a page of the app: the rule's, at the time range of the link, or the rule list.
 */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError, type AlertRule } from '../api/types';
import { engineWrapper } from '../test/boardTestKit';
import { fakeEngine } from '../test/fakeEngine';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { locationOf, renderApp } from '../test/renderApp';

vi.mock('../editor/editor', () => import('../test/fakeEditor'));
vi.mock('../editor/logqlEditor', () => import('../test/fakeLogqlEditor'));

vi.setConfig({ testTimeout: 60_000 });

interface Fixture {
  rule: { uid: string; title: string };
  messages: { kind: string; message: string; links: string[] }[];
}
const fx = JSON.parse(
  readFileSync(
    join(process.cwd(), '..', 'wire', 'fixtures', 'alert-message-links', 'links.json'),
    'utf8',
  ),
) as Fixture;

/** Three days after the fixture's alert: "now" is far from its window. */
const NOW = Date.UTC(2026, 11, 25, 9);
const { uid, title } = fx.rule;
const RULES = '/t/demo/alerts/rules';

/** A stub whose one rule is the fixture's, or whose read of it fails. */
async function apiWith(answer: { tenant?: string } | Error): Promise<StubApi> {
  const api = new StubApi();
  const made = await api.createAlertRule({
    title,
    ownerTeam: 'payments',
    kind: 'threshold',
    queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
    condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
    interval: '1m',
    for: '5m',
    severity: 'SEV2',
  });
  const rule: AlertRule = {
    ...made,
    uid,
    spec: { ...made.spec, ...(answer instanceof Error ? {} : answer) },
  };
  vi.spyOn(api, 'getAlertRule').mockImplementation((u) =>
    answer instanceof Error || u !== uid
      ? Promise.reject(answer instanceof Error ? answer : new ApiError('notFound', 'no such rule'))
      : Promise.resolve(rule),
  );
  return api;
}

const follow = (link: string, api: StubApi) =>
  renderApp(link, { api, now: NOW, wrapper: engineWrapper(fakeEngine()) });

const heading = (name: string) => screen.findByRole('heading', { level: 1, name });

/** The time range that a link names, as the app's addresses write it; null: it names none. */
function windowOf(link: string): { from: string; to: string } | null {
  const u = new URL(link, 'http://x');
  const iso = (ms: number) => new Date(ms).toISOString();
  const compact = /^\/a\/[^/]+\/[^/]+\/(\w+)\.(\w+)$/.exec(u.pathname);
  if (compact !== null) {
    const ms = (i: number) => iso(parseInt(compact[i] ?? '', 36) * 60_000);
    return { from: ms(1), to: ms(2) };
  }
  const from = u.searchParams.get('from');
  const to = u.searchParams.get('to');
  if (from === null || to === null) return null;
  return { from: iso(Number(from)), to: to === 'now' ? 'now' : iso(Number(to)) };
}

beforeEach(() => {
  installResizeObserver();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the links of rendered messages', () => {
  const links = fx.messages.flatMap((m) => m.links.map((link) => ({ ...m, link })));

  it('the fixture has every kind, and a link to the rule in each of its firing messages', () => {
    expect([...new Set(fx.messages.map((m) => m.kind))].sort()).toEqual(
      ['email', 'incidentio', 'jira', 'pagerduty', 'push', 'slack', 'teams', 'webhook'], // prettier-ignore
    );
    for (const m of fx.messages.filter((x) => x.message === 'firing')) {
      expect(m.links.some((l) => l.includes(uid))).toBe(true);
    }
  });

  it.each(links)('$kind, $message: "$link" opens a page', async ({ link }) => {
    const { router } = follow(link, await apiWith({}));
    if (link === '') {
      await heading('Boards');
      return;
    }
    const toRule = link.includes(uid);
    await heading(toRule ? title : 'Rules');
    const want = toRule ? `${RULES}/${uid}` : RULES;
    expect(router.state.location.pathname).toBe(want);
    const w = windowOf(link) ?? { from: 'now-1h', to: 'now' };
    expect(locationOf(router)).toBe(
      `${want}?${new URLSearchParams({ ...w, refresh: 'off' }).toString()}`,
    );
    expect(router.state.historyAction).toBe('REPLACE');
    if (windowOf(link) !== null) {
      const banner = within(screen.getByRole('banner'));
      expect(banner.queryByRole('button', { name: /^Last / })).toBeNull();
    }
  });
});

describe('the tenant of a link', () => {
  const LINK = `/alerting/rules/${uid}?fp=00000000000000a1&from=1797930000000&to=1797936300000`;

  it('is the rule’s own', async () => {
    const { router } = follow(LINK, await apiWith({ tenant: 'sandbox' }));
    await heading(title);
    expect(router.state.location.pathname).toBe(`/t/sandbox/alerts/rules/${uid}`);
  });

  it('is the default one when the reader does not have the rule’s', async () => {
    const { router } = follow(LINK, await apiWith({ tenant: 'elsewhere' }));
    await heading(title);
    expect(router.state.location.pathname).toBe(`${RULES}/${uid}`);
  });

  it('the rule is read once', async () => {
    const api = await apiWith({});
    const read = vi.spyOn(api, 'getAlertRule');
    follow(LINK, api);
    await heading(title);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a read that fails is not repeated by the page, but by a later visit', async () => {
    const api = await apiWith(new ApiError('network', 'down'));
    const read = vi.spyOn(api, 'getAlertRule');
    const { router } = follow(LINK, api);
    await screen.findByText('The rule could not be read');
    expect(read).toHaveBeenCalledTimes(1);
    await act(() => router.navigate(RULES));
    await heading('Rules');
    const later = Date.now() + 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    await act(() => router.navigate(`${RULES}/${uid}`));
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
    });
  });

  it('says that it opens the link while the rule is read', async () => {
    const api = await apiWith({});
    const rule = await api.getAlertRule(uid);
    let answer: (r: AlertRule) => void = () => undefined;
    vi.spyOn(api, 'getAlertRule').mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    follow(LINK, api);
    expect((await screen.findByRole('status')).textContent).toBe('Opening the link…');
    answer(rule);
    await heading(title);
    expect(screen.queryByText('Opening the link…')).toBeNull();
  });
});

describe('a rule that cannot be opened explains itself', () => {
  const PUSH = `/a/${uid}/00000000000000a1/hu9j0.hu9q3`;
  const FULL = `/alerting/rules/${uid}?fp=00000000000000a1&from=1797930000000&to=now`;

  it('says the same for a deleted rule and for one out of reach, and leads to the rule list', async () => {
    const seen: string[] = [];
    for (const kind of ['notFound', 'scopeDenied'] as const) {
      for (const link of [PUSH, FULL]) {
        const { user, router } = follow(link, await apiWith(new ApiError(kind, 'secret detail')));
        await screen.findByText('This alert rule can’t be opened');
        const main = screen.getByRole('main');
        seen.push(main.textContent);
        expect(document.body.textContent).not.toContain('secret detail');
        expect(document.body.textContent).not.toContain(uid);
        await user.click(within(main).getByRole('link', { name: 'All alert rules' }));
        await waitFor(() => {
          expect(router.state.location.pathname).toBe(RULES);
        });
        cleanup();
      }
    }
    expect(new Set(seen).size).toBe(1);
    expect(seen[0]).toContain('It was deleted, or you don’t have access to it.');
  });

  it('a read that failed says so, and Retry opens the rule at the link’s time range', async () => {
    const api = await apiWith(new ApiError('network', 'down'));
    const { user, router } = follow(PUSH, api);
    await screen.findByText('The rule could not be read');
    const ok = await apiWith({});
    vi.spyOn(api, 'getAlertRule').mockImplementation((u, s) => ok.getAlertRule(u, s));
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await heading(title);
    expect(new URLSearchParams(router.state.location.search).get('from')).toBe(
      new Date(parseInt('hu9j0', 36) * 60_000).toISOString(),
    );
  });

  // As the server's `pushlink.Parse`, which answers each of these 404.
  it.each([
    ['no window', '/a/nothing'],
    ['half a window', `/a/${uid}/00000000000000a1/x`],
    ['cut short: it ends before it starts', `/a/${uid}/00000000000000a1/hu9j0.hu9`],
    ['a leading zero', `/a/${uid}/00000000000000a1/0hu9j.hu9q3`],
    ['a bad fingerprint', `/a/${uid}/XYZ/hu9j0.hu9q3`],
    ['a bad uid', '/a/Bad_UID/00000000000000a1/hu9j0.hu9q3'],
  ])('a damaged push link is no page: %s', async (_, link) => {
    const api = await apiWith({});
    const read = vi.spyOn(api, 'getAlertRule');
    follow(link, api);
    await heading('Page not found');
    expect(read).not.toHaveBeenCalled();
  });
});
