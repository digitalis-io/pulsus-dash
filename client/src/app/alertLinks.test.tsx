/// <reference types="node" />
/**
 * The links of alert messages (#795): every link that a really rendered message of any kind carries
 * (`wire/fixtures/alert-message-links/links.json`, written and checked by Go `TestAlertMessageLinks`)
 * opens a page of the app: the alert's own (#792 §4.7), or for a link that names no alert the rule's at
 * the time range of the link, or the rule list.
 */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import createClient from 'openapi-fetch';
import type { paths } from '../api/gen/schema';
import { HttpApi } from '../api/HttpApi';
import { StubApi } from '../api/StubApi';
import { alertEvent } from '../api/stub/events';
import { ApiError, type AlertEvent, type AlertEventMessages, type AlertRule } from '../api/types';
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
const HISTORY = '/t/demo/alerts/history';
const MIN = 60_000;
/** The alert that the fixture's messages are about: its fingerprint, its start, on a full minute. */
const FP = '80521fc697467b6a';
const START = 1_797_933_600_000;
const INSTANCE = FP.padEnd(32, '0');
const other = (n: number): string => String(n).padStart(32, '0');

const run = (start: number, over: Partial<AlertEvent> = {}): AlertEvent =>
  alertEvent(start, {
    rule: { uid, title, deleted: false },
    instance: INSTANCE,
    labels: { service: 'checkout' },
    ...over,
  });
const over = (end: number): Partial<AlertEvent> => ({ end, endedBy: 'resolved' });
const FIXED = run(START, over(START + 10 * MIN));

const full = (start: number, to: number | 'now' = 'now', fp = FP): string =>
  `/alerting/rules/${uid}?fp=${fp}&from=${String(start - 60 * MIN)}&to=${String(to)}`;
const push = (start: number, to = start + 25 * MIN): string => {
  const at = (ms: number): string => Math.floor(ms / MIN).toString(36);
  return `/a/${uid}/${FP}/${at(start - 60 * MIN)}.${at(to)}`;
};

/** A stub whose one rule is the fixture's, or whose read of it fails, with these alerts. */
async function apiWith(
  answer: { tenant?: string } | Error,
  events: readonly AlertEvent[] = [FIXED],
): Promise<StubApi> {
  const api = new StubApi(undefined, () => NOW);
  (await api.events()).reset([...events]);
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
    if (link.includes(FP)) {
      await heading(title);
      expect(router.state.location.pathname).toBe(`${HISTORY}/${uid}/${INSTANCE}/${String(START)}`);
      expect(await screen.findByText('Resolved', { selector: '[data-state] *' })).toBeTruthy();
      expect(router.state.historyAction).toBe('REPLACE');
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

describe('the alert that a link names', () => {
  const at = (ref: AlertEvent): string => `${HISTORY}/${uid}/${ref.instance}/${String(ref.at)}`;
  const NOT_FOUND = /^The alert of this link wasn’t found/;

  it('the run that starts at the link’s millisecond, and no other of the same minute', async () => {
    const a = run(START + 7_120, over(START + 20_000));
    const b = run(START + 41_350, over(START + 9 * MIN));
    const api = await apiWith({}, [b, a, run(START + 7_120, { instance: other(1) })]);
    const { router } = follow(full(a.start), api);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(at(a));
    });
    const [asked] = (await api.events()).asked;
    expect(asked).toMatchObject({ rule: [uid], fp: FP, from: a.start, to: a.start + 1 });
  });

  it('a push, which has whole minutes only: the run that starts in its minute', async () => {
    const a = run(START + 41_350);
    const earlier = run(START - 30 * MIN, over(START + 5_000));
    const { router } = follow(push(a.start), await apiWith({}, [a, earlier]));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(at(a));
    });
  });

  it('a run that began before the start in the message, as with damping', async () => {
    const a = run(START - 90 * MIN, over(START + 5 * MIN));
    for (const link of [full(START + 7_120), push(START)]) {
      const { router } = follow(link, await apiWith({}, [a]));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(at(a));
      });
      cleanup();
    }
  });

  // Messages go on under the first start (T16-043): whoever is paged must land where it fires.
  it.each([
    [
      'a pause: they were told again',
      'paused',
      { items: [{ sentAs: 'firing', startsAt: START + 7_120 }] },
    ],
    [
      'a pause: nobody was told again',
      'paused',
      {
        items: [],
        toldBefore: {
          at: START + MIN,
          startsAt: START + 7_120,
          cause: 'pause',
          event: START + 7_120,
        },
      },
    ],
    ['damping', 'resolved', { items: [{ sentAs: 'firing', startsAt: START + 7_120 }] }],
  ] as const)(
    'the run that fires now, when the message is still about it: %s',
    async (_, endedBy, told) => {
      const a = run(START + 7_120, { end: START + 10 * MIN, endedBy });
      const b = run(START + 12 * MIN, { end: START + 15 * MIN, endedBy });
      const live = run(START + 20 * MIN);
      for (const link of [full(a.start), push(a.start)]) {
        const api = await apiWith({}, [live, b, a]);
        (await api.events()).told = told as unknown as AlertEventMessages;
        const { router } = follow(link, api);
        expect(await screen.findByRole('button', { name: 'Acknowledge' })).toBeTruthy();
        expect(router.state.location.pathname).toBe(at(live));
        cleanup();
      }
    },
  );

  it.each([
    ['its messages name another start', [{ sentAs: 'firing', startsAt: START + 20 * MIN }]],
    ['it was told of as over', [{ sentAs: 'resolved', startsAt: START + 7_120 }]],
  ])(
    'the run of the message, when the one that fires now is another alert: %s',
    async (_, items) => {
      const a = run(START + 7_120, over(START + 10 * MIN));
      const live = run(START + 20 * MIN);
      const api = await apiWith({}, [live, a]);
      (await api.events()).told = { items } as unknown as AlertEventMessages;
      const { router } = follow(full(a.start), api);
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(at(a));
      });
    },
  );

  it('finds the run that fires behind pages without a match (code review r2 finding 3)', async () => {
    const a = run(START + 7_120, over(START + 10 * MIN));
    const live = run(START + 20 * MIN);
    const api = await apiWith({}, [live, a]);
    (await api.events()).told = {
      items: [{ sentAs: 'firing', startsAt: a.start }],
    } as unknown as AlertEventMessages;
    const list = api.listAlertEvents.bind(api);
    // The server looks at so many rows, and then answers with what it has.
    vi.spyOn(api, 'listAlertEvents').mockImplementation((q, prior, signal) =>
      q.limit === 1 && q.cursor !== 'c2'
        ? Promise.resolve({
            items: [],
            gaps: [],
            firingNow: 0,
            etag: null,
            nextCursor: q.cursor === undefined ? 'c1' : 'c2',
          })
        : list({ ...q, ...(q.cursor === undefined ? {} : { cursor: 'none|0' }) }, prior, signal),
    );
    const { router } = follow(full(a.start), api);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(at(live));
    });
  });

  it('the run of the message, when it isn’t known whether that goes on', async () => {
    const a = run(START + 7_120, over(START + 10 * MIN));
    const api = await apiWith({}, [run(START + 20 * MIN), a]);
    (await api.events()).failures.messages = new ApiError('unavailable', 'x');
    const { router } = follow(full(a.start), api);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(at(a));
    });
  });

  it('a slow answer about a later run doesn’t hold back the page that is known', async () => {
    const a = run(START + 7_120, over(START + 10 * MIN));
    const api = await apiWith({}, [run(START + 20 * MIN), a]);
    vi.spyOn(api, 'listAlertEventMessages').mockReturnValue(new Promise(() => undefined));
    const { router } = follow(full(a.start), api);
    await waitFor(
      () => {
        expect(router.state.location.pathname).toBe(at(a));
      },
      { timeout: 6_000 },
    );
  });

  it('the rule is read again by its own page, as it may have changed since', async () => {
    const api = await apiWith({});
    const { queryClient } = follow(full(START), api);
    await heading(title);
    expect(queryClient.getQueryData(['alertRule', uid])).toBeUndefined();
  });

  it('opens after the alert ended and began again, and after the rule changed its title', async () => {
    const renamed = { rule: { uid, title: 'Renamed since', deleted: false } };
    const a = run(START + 7_120, { ...over(START + 9 * MIN), ...renamed });
    const later = run(START + 30 * MIN, renamed);
    const { router } = follow(full(a.start), await apiWith({}, [later, a]));
    await heading('Renamed since');
    expect(router.state.location.pathname).toBe(at(a));
  });

  it('a push for a deleted rule, which the server does not redirect', async () => {
    const a = run(START, { end: START + MIN, endedBy: 'ruleDeleted', rule: { uid, title, deleted: true } }); // prettier-ignore
    const api = await apiWith(new ApiError('notFound', 'no such rule'), [a]);
    const { router } = follow(push(START), api);
    await heading(title);
    expect(router.state.location.pathname).toBe(at(a));
    expect(await screen.findByText('Deleted rule')).toBeTruthy();
  });

  it('two runs in the minute of a push: both, to choose from', async () => {
    const a = run(START + 2_000, over(START + 20_000));
    const b = run(START + 41_350, over(START + 9 * MIN));
    const beside = run(START + 5_000, { instance: other(1), labels: { service: 'other' } });
    const { router, user } = follow(push(START), await apiWith({}, [b, a, beside]));
    const grid = await screen.findByRole('grid', { name: 'Alert history' });
    expect(grid.querySelectorAll('[data-event]')).toHaveLength(2);
    expect(
      screen.getByText('More than one alert began in the minute of this link. Choose one.'),
    ).toBeTruthy();
    expect(router.state.location.pathname).toBe(HISTORY);
    await user.click(within(grid).getAllByRole('link')[1] as HTMLElement);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(at(a));
    });
  });

  it('reads on to the end: a match on page 3', async () => {
    const a = run(START + 7_120);
    const page = { gaps: [], firingNow: 0, etag: null };
    const api = await apiWith({}, [a]);
    const pages = [{ nextCursor: 'c2' }, { nextCursor: 'c3' }, {}];
    const read = vi.spyOn(api, 'listAlertEvents').mockImplementation((q) => {
      const i = q.cursor === undefined ? 0 : Number(q.cursor.slice(1)) - 1;
      return Promise.resolve({ ...page, ...pages[i], items: i === 2 ? [a] : [] });
    });
    const { router } = follow(full(a.start), api);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(at(a));
    });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('a push opened within its own minute asks for no end that is still to come', async () => {
    const start = NOW - 5_000;
    const api = await apiWith({}, [run(start)]);
    // The minute of NOW - 5 s ends now; one of NOW + 0 would end later.
    const { router } = follow(push(NOW), await apiWith({}, [run(NOW - 10 * MIN)]));
    await waitFor(() => {
      expect(router.state.location.pathname).toContain(HISTORY);
    });
    cleanup();
    follow(push(NOW), api);
    await waitFor(async () => {
      expect((await api.events()).asked[0]).toEqual({ rule: [uid], fp: FP, from: NOW, limit: 200 });
    });
  });

  it('says that it wasn’t found, over the rule’s history at the link’s range', async () => {
    const seen = run(START - 20 * MIN, { ...over(START - 5 * MIN), instance: other(1) });
    const { router, user } = follow(full(START, START + 25 * MIN), await apiWith({}, [seen]));
    expect(await screen.findByText(NOT_FOUND)).toBeTruthy();
    const url = new URL(locationOf(router), 'http://x');
    expect(url.pathname).toBe(HISTORY);
    expect(url.searchParams.get('rule')).toBe(uid);
    expect(url.searchParams.get('from')).toBe(new Date(START - 60 * MIN).toISOString());
    expect(url.searchParams.get('to')).toBe(new Date(START + 25 * MIN).toISOString());
    expect((await screen.findAllByRole('row')).some((r) => r.dataset['event'])).toBe(true);
    // The notice is about this link: with other filters it goes.
    await user.click(screen.getByRole('radio', { name: 'Firing' }));
    await waitFor(() => {
      expect(screen.queryByText(NOT_FOUND)).toBeNull();
    });
  });

  it('nor does the notice stay over another range (code review r1 finding 4)', async () => {
    const { router, user } = follow(full(START, START + 25 * MIN), await apiWith({}, []));
    expect(await screen.findByText(NOT_FOUND)).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: /24h|Last 24 hours/ }));
    await waitFor(() => {
      expect(screen.queryByText(NOT_FOUND)).toBeNull();
    });
    expect(locationOf(router)).toContain(`rule=${uid}`);
    expect(locationOf(router)).not.toContain('alertLink=');
  });

  it('a failed read: Retry, and the rule’s page', async () => {
    const api = await apiWith({});
    const stub = await api.events();
    stub.failure = new ApiError('network', 'secret detail');
    const { router, user } = follow(full(START), api);
    const said = await screen.findByRole('alert');
    expect(said.textContent).toContain('The alert of this link could not be read');
    expect(document.body.textContent).not.toContain('secret detail');
    expect(within(said).getByRole('link', { name: 'Open the rule' }).getAttribute('href')).toBe(
      `${RULES}/${uid}?from=2026-12-22T09%3A00%3A00.000Z&to=now&refresh=off`,
    );
    await user.click(within(said).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    stub.failure = null;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(at(FIXED));
    });
  });

  it.each([
    ['a fingerprint that is none', full(START, 'now', 'XYZ')],
    ['a time that is none', `/alerting/rules/${uid}?fp=${FP}&from=soon&to=now`],
  ])('%s: the rule’s page', async (_, link) => {
    const api = await apiWith({});
    const { router } = follow(link, api);
    await heading(title);
    expect(router.state.location.pathname).toBe(`${RULES}/${uid}`);
    expect((await api.events()).asked).toEqual([]);
  });
});

describe('the tenant of a link', () => {
  const LINK = `/alerting/rules/${uid}?from=1797930000000&to=1797936300000`;

  it('is the rule’s own for the page of the alert too', async () => {
    const { router } = follow(full(START), await apiWith({ tenant: 'sandbox' }));
    await heading(title);
    expect(router.state.location.pathname).toContain('/t/sandbox/alerts/history/');
  });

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
  const BARE = `/alerting/rules/${uid}`;
  const RANGE = `/alerting/rules/${uid}?from=1797930000000&to=now`;

  it('nor does its alert tell a deleted rule from one out of reach', async () => {
    const seen: string[] = [];
    for (const link of [push(START), full(START)]) {
      follow(link, await apiWith(new ApiError('notFound', 'secret detail'), []));
      seen.push((await screen.findByText(/^The alert of this link wasn’t found/)).textContent);
      expect(document.body.textContent).not.toContain('secret detail');
      cleanup();
    }
    expect(seen[0]).toContain(
      'The alert of this link wasn’t found. It may be older than the history that is kept, or you may not have access to it.',
    );
  });

  it('a reader whose data is restricted gets the rule’s page, which says so', async () => {
    const api = await apiWith(new ApiError('scopeDenied', 'secret detail'));
    // As the server answers, through the client that reads it (code review r1 finding 3).
    const refusal = { error: { code: 'scope_denied', message: 'data scope denied' } };
    const http = new HttpApi(
      createClient<paths>({
        baseUrl: 'http://localhost',
        fetch: () => Promise.resolve(Response.json(refusal, { status: 403 })),
      }),
    );
    vi.spyOn(api, 'listAlertEvents').mockImplementation((q) => http.listAlertEvents(q));
    follow(full(START), api);
    expect(await screen.findByText('This alert rule can’t be opened')).toBeTruthy();
  });

  it('says the same for a deleted rule and for one out of reach, and leads to the rule list', async () => {
    const seen: string[] = [];
    for (const kind of ['notFound', 'scopeDenied'] as const) {
      for (const link of [BARE, RANGE]) {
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
    const { user, router } = follow(RANGE, api);
    await screen.findByText('The rule could not be read');
    const ok = await apiWith({});
    vi.spyOn(api, 'getAlertRule').mockImplementation((u, s) => ok.getAlertRule(u, s));
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await heading(title);
    expect(new URLSearchParams(router.state.location.search).get('from')).toBe(
      new Date(1_797_930_000_000).toISOString(),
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
