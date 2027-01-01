/** The contact point list (#763 §4.2, §4.9). */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeModules } from '../../../app/routeModules';
import { StubApi } from '../../../api/StubApi';
import { ApiError, type ContactPoint, type ContactPointSummary } from '../../../api/types';
import { health, integration, point, weekRow } from '../../../test/contactsKit';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp } from '../../../test/renderApp';
import { comeBack } from '../../../test/routingKit';

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const LIST = '/t/demo/alerts/contact-points';

async function open(points: readonly ContactPoint[], url = LIST, api = new StubApi()) {
  (await api.contacts()).reset(points);
  return { ...renderApp(url, { api }), api };
}

const rows = async () =>
  within(await screen.findByRole('table', { name: 'Contact points' }))
    .getAllByRole('row')
    .slice(1);

const THREE = [
  point({ uid: 'a', name: 'Alpha', isDefault: true }),
  point({ uid: 'b', name: 'Beta', integrations: [integration('e1', 'email')] }),
  point({
    uid: 'c',
    name: 'Gamma',
    managedBy: 'provisioning:heartbeat',
    isHeartbeat: true,
    integrations: [integration('w1', 'webhook')],
  }),
];

describe('contact point list (#763 §4.9)', () => {
  it('leads to the first one when there is none', async () => {
    const s = await open([]);
    expect(await screen.findByText('Alerts have nowhere to go yet')).toBeTruthy();
    const add = screen.getAllByRole('link', { name: 'Add contact point' });
    await s.user.click(add.at(-1) as HTMLElement);
    await waitFor(() => {
      expect(locationOf(s.router)).toContain(`${LIST}/new`);
    });
  });

  it('shows one added in another tab on coming back (#764 review r2 #1)', async () => {
    const s = await open(THREE.slice(0, 2));
    expect(await rows()).toHaveLength(2);
    (await s.api.contacts()).reset(THREE);
    comeBack();
    await waitFor(async () => {
      expect(await rows()).toHaveLength(3);
    });
  });

  it('keeps the list when it cannot be read again (#764 review r3 #2)', async () => {
    const s = await open(THREE);
    expect(await rows()).toHaveLength(3);
    const list = vi.spyOn(s.api, 'listContactPoints');
    list.mockRejectedValue(new ApiError('unavailable', 'down'));
    comeBack();
    // Once more by itself, a second later.
    const said = await screen.findByText('The contact points could not be loaded.', undefined, {
      timeout: 5000,
    });
    expect(await rows()).toHaveLength(3);
    list.mockRestore();
    await s.user.click(
      within(said.closest('[role="status"]') as HTMLElement).getByRole('button', { name: 'Retry' }),
    );
    await waitFor(() => {
      expect(screen.queryByText('The contact points could not be loaded.')).toBeNull();
    });
  });

  it('shows each one with its kinds, marks, routes and health', async () => {
    await open(THREE);
    const [alpha, , gamma] = await rows();
    expect(within(alpha as HTMLElement).getByRole('link', { name: 'Alpha' })).toBeTruthy();
    expect(alpha?.textContent).toMatch(/Default.*Slack.*1 route/);
    await waitFor(() => {
      expect(alpha?.textContent).toContain('Healthy');
    });
    // What a narrow column may cut.
    expect(within(alpha as HTMLElement).getByTitle('1 route')).toBeTruthy();
    expect(gamma?.textContent).toMatch(/Heartbeat.*Managed.*Webhook.*0 routes/);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(
      within(nav).getByRole('link', { name: 'Contact points' }).getAttribute('aria-current'),
    ).toBe('page');
  });

  it('finds by kind from the URL, and by name from the box', async () => {
    const s = await open(THREE, `${LIST}?q=slack`);
    expect(await rows()).toHaveLength(1);
    const box = screen.getByRole('searchbox', { name: 'Search contact points' });
    expect((box as HTMLInputElement).value).toBe('slack');
    await s.user.clear(box);
    await s.user.type(box, 'gam');
    await waitFor(async () => {
      expect((await rows()).map((r) => r.textContent)).toEqual([expect.stringContaining('Gamma')]);
    });
    await waitFor(() => {
      expect(locationOf(s.router)).toContain('q=gam');
    });
    await s.user.clear(box);
    await s.user.type(box, 'zzz');
    expect(await screen.findByText('No contact point matches “zzz”.')).toBeTruthy();
  });

  it('a search still waiting does not undo a click (review r1 #14)', async () => {
    const s = await open(THREE);
    await rows();
    let arrive: () => void = () => undefined;
    const real = routeModules.contactPoint;
    vi.spyOn(routeModules, 'contactPoint').mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        arrive = resolve;
      });
      return real();
    });
    await s.user.type(screen.getByRole('searchbox', { name: 'Search contact points' }), 'al');
    await s.user.click(screen.getByRole('link', { name: 'Alpha' }));
    // Past the search's delay, with the editor's chunk still on its way.
    await new Promise((resolve) => setTimeout(resolve, 400));
    arrive();
    await waitFor(() => {
      expect(locationOf(s.router)).toContain(`${LIST}/a`);
    });
  });

  it('shows 100 of many, then more', async () => {
    const s = await open(
      Array.from({ length: 250 }, (_, i) =>
        point({ uid: `p${String(i)}`, name: `P ${String(i).padStart(3, '0')}` }),
      ),
    );
    expect(await rows()).toHaveLength(100);
    await s.user.click(screen.getByRole('button', { name: 'Show 100 more' }));
    expect(await rows()).toHaveLength(200);
    await s.user.click(screen.getByRole('button', { name: 'Show 50 more' }));
    expect(await rows()).toHaveLength(250);
  });

  it('says what it does not know', async () => {
    const api = new StubApi();
    const item: ContactPointSummary = {
      uid: 'new',
      name: 'New',
      isDefault: false,
      isFallback: false,
      isHeartbeat: false,
      version: 1,
      etag: '1',
      updatedAt: '2026-12-01T10:00:00Z',
      integrations: [],
    };
    vi.spyOn(api, 'listContactPoints').mockResolvedValue({ items: [item], truncated: true });
    vi.spyOn(api, 'alertingStatus').mockRejectedValue(new ApiError('unavailable', 'm'));
    renderApp(LIST, { api });
    const [row] = await rows();
    expect(within(row as HTMLElement).getAllByText('—')).toHaveLength(2);
    expect(screen.getByText(/^Showing the first 1,000/)).toBeTruthy();
    // Its page is the create page, so it is not a link.
    expect(within(row as HTMLElement).queryByRole('link')).toBeNull();
    expect(within(row as HTMLElement).getByText(/edit it through the API/)).toBeTruthy();
  });

  it('offers Retry when the list fails', async () => {
    const api = new StubApi();
    (await api.contacts()).reset(THREE);
    const spy = vi.spyOn(api, 'listContactPoints').mockRejectedValue(new ApiError('notFound', 'm'));
    const s = renderApp(LIST, { api });
    const retry = await screen.findByRole('button', { name: 'Retry' });
    spy.mockRestore();
    await s.user.click(retry);
    expect(await rows()).toHaveLength(3);
  });
});

describe('when each was updated (#765 review r1 #1, #9)', () => {
  it('is by the time of the answer, short, with the full time in the tooltip', async () => {
    // The time bar's anchor is 19 Nov 2026 13:03; the list is read now.
    const old = '2026-11-19T12:30:05Z';
    const fresh = new Date(Date.now() - 5 * 60_000).toISOString();
    await open([
      point({ uid: 'a', name: 'Alpha', updatedAt: old }),
      point({ uid: 'b', name: 'Beta', updatedAt: fresh }),
    ]);
    const [alpha, beta] = (await rows()).map(
      (r) => within(r).getAllByRole('cell')[4] as HTMLElement,
    );
    expect(alpha?.textContent).toMatch(/^19 Nov (\d{4} )?12:30$/);
    expect(within(alpha as HTMLElement).getByTitle('19 Nov 2026, 12:30:05')).toBeTruthy();
    expect(beta?.textContent).toBe('5 min ago');
  });
});

describe('health in the list (#765 §4.3)', () => {
  const both = [integration('s1', 'slack'), integration('e1', 'email')];
  const all = [...both, integration('w1', 'webhook')];
  const failed = (
    marked: readonly string[],
    integrations = both,
    hour = { delivered: 12, failed: 0 },
  ) =>
    point({
      uid: 'a',
      name: 'Alpha',
      integrations,
      health: health(hour, {
        integrations: integrations.map((i) => weekRow(i.uid, marked.includes(i.uid))),
      }),
    });
  const cell = async (): Promise<HTMLElement> => {
    const [row] = await rows();
    return within(row as HTMLElement).getAllByRole('cell')[3] as HTMLElement;
  };

  it('has a column Health and names the kind whose last message failed', async () => {
    await open([failed(['s1'])]);
    expect(await screen.findByRole('columnheader', { name: 'Health' })).toBeTruthy();
    const c = await cell();
    expect(c.textContent).toMatch(/Last message failed: Slack$/);
    expect(
      within(c)
        .getByText(/Last message failed: Slack/)
        .getAttribute('aria-hidden'),
    ).toBeNull();
  });

  it('counts further kinds, and names them all to a screen reader and in the tooltip', async () => {
    await open([failed(['s1', 'e1'], all)]);
    const c = await cell();
    expect(within(c).getByText('Slack +1').getAttribute('aria-hidden')).toBe('true');
    expect(within(c).getByText('Slack, Email')).toBeTruthy();
    expect(within(c).getByTitle('Last message failed: Slack, Email')).toBeTruthy();
  });

  it('names no kind when every enabled one failed', async () => {
    await open([failed(['s1', 'e1'])]);
    expect((await cell()).textContent).toMatch(/Last message failed$/);
  });

  it('reads a paused rule’s expiry as nothing sent, and messages not sent by whether any was', async () => {
    await open([failed([], both, { delivered: 0, failed: 0 })]);
    await waitFor(async () => {
      expect((await cell()).textContent).toMatch(/Nothing sent in the last hour$/);
    });
    cleanup();
    const h = health({ delivered: 2, failed: 1, unsent: 1 }, {});
    await open([point({ uid: 'a', name: 'Alpha', health: h })]);
    await waitFor(async () => {
      expect((await cell()).textContent).toMatch(/Some messages not sent$/);
    });
    cleanup();
    const none = health({ delivered: 0, failed: 5, unsent: 5 }, {});
    await open([point({ uid: 'a', name: 'Alpha', health: none })]);
    await waitFor(async () => {
      expect((await cell()).textContent).toMatch(/No message was sent$/);
    });
  });

  it('keeps the mark when the status cannot be read', async () => {
    const api = new StubApi();
    vi.spyOn(api, 'alertingStatus').mockRejectedValue(new ApiError('unavailable', 'down'));
    await open([failed(['s1']), point({ uid: 'b', name: 'Beta' })], LIST, api);
    const [alpha, beta] = await rows();
    expect(alpha?.textContent).toContain('Last message failed: Slack');
    expect(beta?.textContent).toContain('—');
  });

  it("takes an earlier release's list, which has no mark", async () => {
    const api = new StubApi();
    const real = api.listContactPoints.bind(api);
    vi.spyOn(api, 'listContactPoints').mockImplementation(async (...a) => {
      const page = await real(...a);
      for (const p of page.items) delete p.lastFailed;
      return page;
    });
    await open([failed(['s1'])], LIST, api);
    await waitFor(async () => {
      expect((await cell()).textContent).toMatch(/Healthy$/);
    });
  });
});

it('one lasting status says how many are found, also when none is (look B, finding 5)', async () => {
  const s = await open([point({ uid: 'a', name: 'Alpha' }), point({ uid: 'b', name: 'Beta' })]);
  await rows();
  const main = within(screen.getByRole('main'));
  const said = main.getByRole('status');
  const box = main.getByRole('searchbox');
  for (const [text, words] of [
    ['zzz', 'Nothing found'],
    ['alp', '1 found'],
  ] as const) {
    await s.user.clear(box);
    await s.user.type(box, text);
    await waitFor(() => {
      expect(said.textContent).toBe(words);
    });
    expect(main.getAllByRole('status')).toEqual([said]);
  }
});
