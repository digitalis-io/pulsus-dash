/** The Routing page (#764 §4): one change at a time, what it moves, saving it, and conflicts. */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type PolicyTree } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import {
  answerOf,
  comeBack,
  matcher,
  moved,
  openRouting,
  POINTS,
  route,
  ROUTING,
  to,
  TREE,
  type RoutingKit,
} from '../../../test/routingKit';

vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const rowOf = (n: string) =>
  screen.findByRole('button', { name: new RegExp(`^Route ${n.replace('.', '\\.')}:`) });
const card = async (n: string) => (await rowOf(n)).closest('[data-route]') as HTMLElement;
const root = () => document.querySelector('[data-route=""]') as HTMLElement;
const panel = () => document.querySelector('[data-panel]') as HTMLElement;
const impact = () => document.querySelector('[data-impact]')?.textContent ?? '';
const button = (name: string | RegExp) => screen.getByRole('button', { name });

async function act_(s: RoutingKit, n: string, verb: string): Promise<void> {
  await s.user.click(await screen.findByRole('button', { name: `Actions for route ${n}` }));
  await s.user.click(await screen.findByRole('menuitem', { name: verb }));
}

/** Opens a new route for `team=<value>`. */
async function add(s: RoutingKit, value = 'new'): Promise<void> {
  await rowOf('1');
  await s.user.click(button('Add route'));
  await s.user.type(within(panel()).getByLabelText('Label 1'), 'team');
  await s.user.type(within(panel()).getByLabelText('Value 1'), value);
}

async function choose(s: RoutingKit, label: string, option: string | RegExp): Promise<void> {
  await s.user.click(within(panel()).getByRole('button', { name: new RegExp(label) }));
  await s.user.click(await screen.findByRole('option', { name: option }));
}

const settled = () =>
  waitFor(
    () => {
      expect(document.querySelector('[data-impact]')?.getAttribute('aria-busy')).toBe('false');
    },
    { timeout: 3000 },
  );

describe('shown parts (#764 §4.1, §4.2)', () => {
  it('says where everything goes, in what order, and how many rules', async () => {
    await openRouting(
      {
        ...TREE,
        inhibitRules: [{ name: 'quiet', sourceMatchers: [matcher('a', 'b')], equal: ['team'] }],
      },
      ROUTING,
      (r) => {
        r.answer = () => {
          const routes = r.get().policy.routes ?? [];
          const count = (
            at: number[],
            id: string | undefined,
            certain: number,
            possible: number,
          ) => ({
            at,
            routeId: id ?? '',
            contactPoint: null,
            certain,
            possible,
          });
          return {
            routes: [
              count([], 'root', 9, 0),
              count([0], routes[0]?.id, 12, 3),
              count([0, 0], routes[0]?.routes?.[0]?.id, 0, 2),
              count([1], routes[1]?.id, 1, 0),
            ],
          };
        };
      },
    );
    expect((await card('1')).textContent).toMatch(
      /team is payments12 rules, maybe 3 more.*payments-oncall/,
    );
    expect((await card('1.1')).textContent).toMatch(
      /severity is SEV1maybe 2 rules.*Reaches nobody: Pager has no enabled integration/,
    );
    expect((await card('2')).textContent).toMatch(/Search.*1 rule.*search-chat.*then continues/);
    // Its button's name has all that it shows.
    expect(screen.getByRole('button', { name: /^Route 2: Search, \w/ })).toBeTruthy();
    expect(root().textContent).toMatch(
      /Alerts that match no route below go to9 rules.*Ops webhookthe default contact point · One message per alert name/,
    );
    expect(screen.getByText(/While a is b fires, every alert is muted/).textContent).toContain(
      'quiet',
    );
    expect(screen.getByText('In use')).toBeTruthy();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('link', { name: 'Routing' }).getAttribute('aria-current')).toBe(
      'page',
    );
  });

  it('names an owner of the origin, and a root chosen here', async () => {
    await openRouting({
      receiver: 'ops',
      groupBy: ['@incident'],
      routes: [route('a', { ownerOfOrigin: true, receiver: 'payments' })],
    });
    expect((await card('1')).textContent).toContain('Owner of the origin, else payments-oncall');
    expect(root().textContent).toContain('chosen here');
  });

  it('leads a first use to a route, or to a first contact point', async () => {
    await openRouting(null);
    expect(await screen.findByText(/All alerts go to one place\. Add a route/)).toBeTruthy();
    cleanup();
    await openRouting(null, ROUTING, undefined, []);
    const link = await screen.findByRole('link', { name: 'Add contact point' });
    expect(link.getAttribute('href')).toContain('/t/demo/alerts/contact-points/new');
    expect(root().textContent).toContain('Reaches nobody: there is no default contact point');
  });

  it('focuses the route of a link', async () => {
    const id = await openRouting().then((s) => s.routing.route(0, 0)?.id ?? '');
    cleanup();
    await openRouting(TREE, `${ROUTING}?route=${encodeURIComponent(id)}`);
    const row = await rowOf('1.1');
    await waitFor(() => {
      expect(document.activeElement).toBe(row);
    });
  });
});

describe('preview (#764 §4.3, acceptance 1)', () => {
  it('asks once when typing stops, and lists the rules that move with from and to', async () => {
    const s = await openRouting();
    s.routing.answer = (req) =>
      req.policy === undefined
        ? {}
        : answerOf([
            moved('Lost', [to('ops')], [to('pager', { nobody: 'no_integration' })]),
            moved('Checkout errors', [to('ops')], [to('payments')]),
            moved('Queue depth', [to('ops')], [to('ops', { certain: false })], ['team']),
          ]);
    await rowOf('1');
    const ask = vi.spyOn(s.api, 'routingDestinations');
    await add(s, 'checkout');
    await settled();
    await waitFor(() => {
      expect(impact()).toContain('1 rule will reach nobodyLostOps webhook → Pager');
    });
    expect(impact()).toContain('1 rule will moveCheckout errorsOps webhook → payments-oncall');
    expect(impact()).toContain(
      '1 rule may move, depending on teamQueue depthwhich alerts go where changes',
    );
    // Opening the form asks, and typing asks when it stops: not once per key.
    expect(ask.mock.calls.length).toBeLessThan(5);
    const last = ask.mock.calls.at(-1)?.[0].policy?.routes?.[3];
    expect(last?.matchers).toEqual([matcher('team', 'checkout')]);
    expect(ask.mock.calls.slice(0, -1).every(([, signal]) => signal?.aborted ?? true)).toBe(true);
  });

  it('says that nothing changes, that the route itself reaches nobody, and whose rules count', async () => {
    const s = await openRouting();
    s.routing.answer = () => ({ scope: 'readable' });
    await add(s);
    await choose(s, 'Send to', 'Pager (can’t send)');
    await settled();
    expect(impact()).toContain('No existing rule changes where its alerts go.');
    expect(impact()).toContain('Counts only rules you can read.');
    expect(panel().textContent).toContain('Reaches nobody: Pager has no enabled integration');
  });

  it('a failure is not “no change”: Save without checking says so', async () => {
    const s = await openRouting();
    await rowOf('1');
    vi.spyOn(s.api, 'routingDestinations').mockRejectedValue(new ApiError('unavailable', 'down'));
    const put = vi.spyOn(s.api, 'savePolicy');
    await add(s);
    await settled();
    expect(impact()).toContain('Could not check');
    expect(impact()).not.toContain('No existing rule');
    await s.user.click(button('Save without checking'));
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('a save without checking shows no counts of an earlier answer', async () => {
    const s = await openRouting();
    const routes = [{ at: [], routeId: 'root', contactPoint: null, certain: 77, possible: 0 }];
    s.routing.answer = (req) => (req.policy === undefined ? {} : { routes });
    await add(s, 'a');
    await settled();
    // The form changes, and from here on nothing can be checked.
    vi.spyOn(s.api, 'routingDestinations').mockRejectedValue(new ApiError('unavailable', 'down'));
    await s.user.type(within(panel()).getByLabelText('Value 1'), 'b');
    await s.user.click(await screen.findByRole('button', { name: 'Save without checking' }));
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    expect(await screen.findByText('Could not check which rules go where.')).toBeTruthy();
    expect(root().textContent).not.toContain('77');
  });

  it('shows a refusal once its field is left, and on Save', async () => {
    const s = await openRouting();
    await rowOf('1');
    const ask = vi.spyOn(s.api, 'routingDestinations');
    ask.mockRejectedValue(
      new ApiError('invalid', 'invalid', {
        fields: [{ pointer: '/policy/routes/3/groupWait', messageKey: 'policy.duration.invalid' }],
      }),
    );
    const put = vi.spyOn(s.api, 'savePolicy');
    await add(s);
    const wait = within(panel()).getByLabelText('First message after');
    await s.user.type(wait, '10');
    await settled();
    expect(within(panel()).queryByText('Use 30s, 5m or 4h.')).toBeNull();
    await s.user.tab();
    expect(within(panel()).getByText('Use 30s, 5m or 4h.')).toBeTruthy();
    await s.user.click(button('Save route'));
    const summary = await screen.findByRole('alert');
    expect(document.activeElement).toBe(summary);
    await s.user.click(within(summary).getByRole('button', { name: 'Use 30s, 5m or 4h.' }));
    expect(document.activeElement).toBe(wait);
    expect(put).not.toHaveBeenCalled();
  });
});

describe('other version (#764 §4.2)', () => {
  it('keeps v8 with its counts until v9 and its answer are both there', async () => {
    const s = await openRouting();
    const id = s.routing.route(0)?.id ?? '';
    s.routing.answer = () => ({
      routes: [{ at: [0], routeId: id, contactPoint: null, certain: 5, possible: 0 }],
    });
    await screen.findByText('5 rules');
    // Try it hears of v9 first.
    let arrive: () => void = () => undefined;
    const held = new Promise<void>((r) => (arrive = r));
    const ask = s.api.routingDestinations.bind(s.api);
    vi.spyOn(s.api, 'routingDestinations').mockImplementation(async (...a) => {
      await held;
      return ask(...a);
    });
    s.routing.reset({ ...TREE, routes: [...(TREE.routes ?? []), route('fresh')] }, 9);
    const tryIt = screen.getByRole('region', { name: 'Try it' });
    await s.user.type(within(tryIt).getByLabelText('Label 1'), 'team');
    await s.user.type(within(tryIt).getByLabelText('Value 1'), 'x');
    expect(await screen.findByText('Updating…')).toBeTruthy();
    expect(screen.getByText('v8')).toBeTruthy();
    expect(screen.getByText('5 rules')).toBeTruthy();
    expect(within(tryIt).queryByText('Goes to')).toBeNull();
    act(() => {
      arrive();
    });
    expect(await screen.findByText('v9')).toBeTruthy();
    expect(await rowOf('4')).toBeTruthy();
    expect(await within(tryIt).findByText('Goes to')).toBeTruthy();
  });

  it('puts a pending change onto it, with a new preview', async () => {
    const s = await openRouting();
    await add(s, 'mine');
    await settled();
    const versions: (number | undefined)[] = [];
    s.routing.reset({ ...TREE, routes: [route('theirs'), ...(TREE.routes ?? [])] }, 9, 'Ada');
    s.routing.answer = (req) => {
      versions.push(req.policy?.routes?.length);
      return {};
    };
    await s.user.type(within(panel()).getByLabelText('Value 1'), '2');
    expect(
      await screen.findByText(/Ada saved v9 meanwhile\. Your change is now on top/),
    ).toBeTruthy();
    await settled();
    expect(await rowOf('1')).toHaveProperty('textContent', 'team is theirs');
    await waitFor(() => {
      expect(versions.at(-1)).toBe(5);
    });
    expect(within(panel()).getByLabelText<HTMLInputElement>('Value 1').value).toBe('mine2');
  });

  it('gives up after a second answer for another version, and asks again on Retry', async () => {
    const s = await openRouting();
    s.routing.answer = () => ({ version: 99 });
    await add(s);
    await waitFor(
      () => {
        expect(impact()).toContain('Could not check');
      },
      { timeout: 4000 },
    );
    s.routing.answer = () => ({});
    await s.user.click(within(panel()).getByRole('button', { name: 'Retry' }));
    await waitFor(
      () => {
        expect(impact()).toContain('No existing rule changes where its alerts go.');
      },
      { timeout: 4000 },
    );
  });
});

describe('save (#764 §4.3)', () => {
  it('sends the version shown and only what changed', async () => {
    const s = await openRouting();
    const put = vi.spyOn(s.api, 'savePolicy');
    const before = structuredClone(s.routing.get().policy);
    await s.user.click(await rowOf('1'));
    await choose(s, 'Send to', 'search-chat');
    await s.user.click(button('Save route'));
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    const want = structuredClone(before);
    Object.assign(want.routes?.[0] ?? {}, { receiver: 'search' });
    expect(put.mock.calls).toEqual([['8', want]]);
    expect((await card('1')).textContent).toContain('search-chat');
    await waitFor(async () => {
      expect(document.activeElement).toBe(await rowOf('1'));
    });
  });

  it('says when routing was like this already', async () => {
    const s = await openRouting();
    await s.user.click(await rowOf('3'));
    await s.user.click(button('Save route'));
    expect(await screen.findByText(/already like this\. Nothing was saved/)).toBeTruthy();
    expect(screen.getByText('v8')).toBeTruthy();
  });

  it('waits until alerts follow it, or a later version', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = await openRouting(TREE, ROUTING, (r) => {
      r.lag = 7;
    });
    const wait = async (ms: number): Promise<void> => {
      for (let i = 0; i < ms; i += 500) await act(() => vi.advanceTimersByTimeAsync(500));
    };
    // On load too.
    expect(await screen.findByText('v8 is taking effect…')).toBeTruthy();
    const get = vi.spyOn(s.api, 'getPolicy');
    await wait(20_000);
    expect(get.mock.calls.length).toBeGreaterThan(6);
    expect(screen.queryByText(/Alerts still follow/)).toBeNull();
    await wait(20_000);
    expect(
      screen.getByText(/Alerts still follow v7, until .* takes v8\. If sending is off/),
    ).toBeTruthy();
    get.mockClear();
    await wait(30_000);
    expect(get.mock.calls.length).toBeLessThanOrEqual(3);
    // The dispatcher takes the head, which is v10 by now.
    s.routing.reset(TREE, 10);
    s.routing.lag = null;
    await wait(20_000);
    expect(screen.getByText('v10')).toBeTruthy();
    expect(screen.getByText('In use')).toBeTruthy();
    expect(screen.queryByText(/Alerts still follow/)).toBeNull();
    get.mockClear();
    await wait(60_000);
    expect(get).not.toHaveBeenCalled();
  });

  it('finds a save whose answer was lost, and does not send it twice', async () => {
    const s = await openRouting();
    const save = s.api.savePolicy.bind(s.api);
    const put = vi.spyOn(s.api, 'savePolicy').mockImplementationOnce(async (...a) => {
      await save(...a);
      // Someone else saves on top of it.
      const { policy } = s.routing.get();
      s.routing.reset({ ...policy, repeatInterval: '2h' }, 10);
      throw new ApiError('network', 'lost');
    });
    await add(s);
    await settled();
    await s.user.click(button('Save route'));
    expect(await screen.findByText('Saved as v10')).toBeTruthy();
    expect(put).toHaveBeenCalledTimes(1);
    expect(s.routing.get().policy.routes).toHaveLength(4);
  });

  it('keeps the change when a lost save did not land', async () => {
    const s = await openRouting();
    vi.spyOn(s.api, 'savePolicy').mockRejectedValueOnce(new ApiError('network', 'lost'));
    await add(s);
    await settled();
    await s.user.click(button('Save route'));
    expect(await screen.findByText(/The server did not answer/)).toBeTruthy();
    expect(within(panel()).getByLabelText<HTMLInputElement>('Value 1').value).toBe('new');
    await s.user.click(button('Save route'));
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
  });

  it('asks before leaving with a change', async () => {
    const s = await openRouting();
    await add(s);
    await s.user.click(screen.getByRole('link', { name: 'Rules' }));
    expect(await screen.findByText('Your change to the routing is not saved.')).toBeTruthy();
  });
});

describe('conflict (#764 §4.4, acceptance 3)', () => {
  /** Makes the change, then saves over what another session left. */
  async function against(
    change: (s: RoutingKit) => Promise<void>,
    theirs: PolicyTree,
    name: string | RegExp = /^(Save route|Save order|Delete route)$/,
  ) {
    const s = await openRouting();
    const put = vi.spyOn(s.api, 'savePolicy');
    await change(s);
    await settled();
    s.routing.reset(theirs, 9, 'Ada');
    await s.user.click(button(name));
    return { ...s, put };
  }
  const routes = TREE.routes ?? [];
  const with0 = (r: ReturnType<typeof route>): PolicyTree => ({
    ...TREE,
    routes: [r, ...routes.slice(1)],
  });
  const changed = with0({ ...routes[0], receiver: 'ops' });
  const edit = async (s: RoutingKit) => {
    await s.user.click(await rowOf('1'));
    await choose(s, 'Send to', 'search-chat');
  };

  it('goes on top of a version that changed something else, and saves only on Save', async () => {
    const s = await against(edit, { ...TREE, routes: [route('theirs'), ...routes] });
    expect(
      await screen.findByText(/Ada saved v9 meanwhile\. Your change is now on top/),
    ).toBeTruthy();
    expect(s.put).toHaveBeenCalledTimes(1);
    expect(s.routing.get().version).toBe(9);
    await settled();
    await s.user.click(button('Save route'));
    expect(await screen.findByText('Saved as v10')).toBeTruthy();
    expect(s.put.mock.calls[1]?.[0]).toBe('9');
    expect(s.routing.get().policy.routes?.map((r) => r.receiver)).toEqual([
      undefined,
      'search',
      'search',
      'ops',
    ]);
  });

  it('shows both when the same route changed: theirs, or mine on theirs', async () => {
    const s = await against(edit, changed);
    let dialog = await screen.findByRole('dialog', { name: 'Ada saved v9 meanwhile' });
    expect(dialog.textContent).toMatch(/Now.*→ Ops webhook.*Yours.*→ search-chat/);
    await s.user.click(within(dialog).getByRole('button', { name: 'Use theirs' }));
    await waitFor(() => {
      expect(panel()).toBeNull();
    });
    expect((await card('1')).textContent).toContain('Ops webhook');
    expect(s.put).toHaveBeenCalledTimes(1);
    cleanup();

    const t = await against(edit, changed);
    dialog = await screen.findByRole('dialog');
    await t.user.click(within(dialog).getByRole('button', { name: 'Keep editing mine' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(within(panel()).getByRole('button', { name: /search-chat/ })).toBeTruthy();
    expect(t.put).toHaveBeenCalledTimes(1);
    await t.user.click(button('Save route'));
    expect(await screen.findByText('Saved as v10')).toBeTruthy();
    expect(t.routing.route(0)?.receiver).toBe('search');
  });

  it('a new route asks when the one it goes into changed', async () => {
    const s = await against(async (s) => {
      await act_(s, '1', 'Add a route inside');
      await s.user.type(within(panel()).getByLabelText('Label 1'), 'x');
    }, changed);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('The route yours goes into was changed.');
    await s.user.click(within(dialog).getByRole('button', { name: 'Keep editing mine' }));
    expect(s.put).toHaveBeenCalledTimes(1);
  });

  it('a new order is dropped when the routes changed', async () => {
    const s = await against((s) => act_(s, '1', 'Move down'), changed);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('These routes changed, so your new order was dropped.');
    await s.user.click(within(dialog).getByRole('button', { name: 'OK' }));
    await waitFor(() => {
      expect(panel()).toBeNull();
    });
    expect((await rowOf('1')).textContent).toBe('team is payments');
  });

  it('a delete shows what the route is now, and deletes only when told again', async () => {
    const inner = with0({ ...routes[0], routes: [...(routes[0]?.routes ?? []), route('inner')] });
    const s = await against((s) => act_(s, '1', 'Delete'), inner);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('team is inner');
    await s.user.click(within(dialog).getByRole('button', { name: 'Delete it anyway' }));
    expect(s.put).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(panel().textContent).toContain('the 2 inside it');
    });
    await s.user.click(button('Delete route'));
    expect(await screen.findByText('Saved as v10')).toBeTruthy();
    expect(s.routing.get().policy.routes).toHaveLength(2);
    cleanup();
    const t = await against((x) => act_(x, '1', 'Delete'), inner);
    await t.user.click(await screen.findByRole('button', { name: 'Keep the route' }));
    await rowOf('1.2');
    expect(t.put).toHaveBeenCalledTimes(1);
  });

  it('a route that is gone keeps what was typed in sight, to discard', async () => {
    const s = await against(edit, { ...TREE, routes: routes.slice(1) });
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('This route was deleted, or its labels were changed.');
    expect(dialog.textContent).toMatch(/Yours.*→ search-chat/);
    await s.user.click(within(dialog).getByRole('button', { name: 'Discard' }));
    await waitFor(() => {
      expect(panel()).toBeNull();
    });
    expect(s.put).toHaveBeenCalledTimes(1);
  });
});

describe('reorder, delete, cancel (#764 §4.3, acceptance 4)', () => {
  it('moves by the menu, says where to, and Escape puts it back', async () => {
    const s = await openRouting();
    await act_(s, '3', 'Move up');
    expect((await rowOf('2')).textContent).toBe('team is infra');
    expect(screen.getByText('Now 2 of 3')).toBeTruthy();
    expect(button('Save order')).toBeTruthy();
    // Another change waits, and says why.
    expect(screen.getByText(/Save or cancel the open change/)).toBeTruthy();
    expect((button('Actions for route 1') as HTMLButtonElement).disabled).toBe(true);
    await s.user.keyboard('{Escape}');
    await waitFor(async () => {
      expect(document.activeElement).toBe(await rowOf('3'));
    });
    expect((await rowOf('2')).textContent).toContain('Search');
    await s.user.click(button('Actions for route 1'));
    expect((await screen.findByRole('menuitem', { name: 'Move up' })).ariaDisabled).toBe('true');
  });

  it('says what a delete takes with it', async () => {
    const s = await openRouting();
    await act_(s, '1', 'Delete');
    expect(panel().textContent).toContain('Deletes this route and the 1 inside it.');
    await settled();
    await s.user.click(button('Delete route'));
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    expect(s.routing.get().policy.routes).toHaveLength(2);
  });

  it('edits where alerts go that match no route, by its two choices', async () => {
    const s = await openRouting({ ...TREE, receiver: 'payments' });
    await rowOf('1');
    await s.user.click(button('Edit: Alerts that match no route below go to'));
    expect(within(panel()).queryByLabelText('Label 1')).toBeNull();
    await choose(s, 'Send to', 'The default contact point (now Ops webhook)');
    await settled();
    await s.user.click(button('Save route'));
    await screen.findByText('Saved as v9');
    expect('receiver' in s.routing.get().policy).toBe(false);
    expect(POINTS[0]?.isDefault).toBe(true);
  });
});

describe('unknown is not empty (#764 review r1 #1)', () => {
  it('claims nothing about contact points while they load, or when they could not be read', async () => {
    let fail: (e: Error) => void = () => undefined;
    const s = await openRouting(TREE, ROUTING, (_, api) => {
      vi.spyOn(api, 'listContactPoints').mockImplementationOnce(
        () => new Promise((_, reject) => (fail = reject)),
      );
    });
    // The answer names those it knows; the default one goes by its role.
    expect((await card('1')).textContent).toContain('payments-oncall');
    expect(root().textContent).toContain('the default contact point');
    expect(document.body.textContent).not.toMatch(/deleted contact|there is no default/);
    act(() => {
      fail(new ApiError('unavailable', 'down'));
    });
    const alert = await screen.findByText('The contact points could not be loaded.');
    expect(document.body.textContent).not.toMatch(
      /deleted contact|there is no default|nowhere to go/,
    );
    await s.user.click(await rowOf('1'));
    await s.user.click(within(panel()).getByRole('button', { name: /Send to/ }));
    const names = screen.getAllByRole('option').map((o) => o.textContent);
    expect(names.join()).not.toMatch(/deleted|there is none/);
    await s.user.keyboard('{Escape}');
    await s.user.click(
      within(alert.closest('[role="status"]') as HTMLElement).getByRole('button', {
        name: 'Retry',
      }),
    );
    await waitFor(() => {
      expect(screen.queryByText('The contact points could not be loaded.')).toBeNull();
    });
    expect((await card('1.1')).textContent).toContain('Reaches nobody: Pager has no enabled');
  });

  it('a cut list says so, and a point past it is not deleted', async () => {
    await openRouting(TREE, ROUTING, (_, api) => {
      const list = api.listContactPoints.bind(api);
      vi.spyOn(api, 'listContactPoints').mockImplementation(async (signal) => {
        const { items } = await list(signal);
        return { items: items.filter((p) => p.uid === 'ops'), truncated: true };
      });
    });
    expect((await card('1')).textContent).toContain('payments-oncall');
    expect(document.body.textContent).not.toContain('deleted');
    expect(screen.getByText(/Only the first 1,000 contact points/)).toBeTruthy();
  });
});

describe('back from another tab (#764 review r2 #1, #5)', () => {
  it('reads the contact points, the policy and what is counted again', async () => {
    let rules = 5;
    const s = await openRouting(
      TREE,
      ROUTING,
      (r) => {
        r.answer = () => ({
          routes: [{ at: [], routeId: 'root', contactPoint: null, certain: rules, possible: 0 }],
        });
      },
      POINTS.slice(1),
    );
    expect(await screen.findByText('5 rules')).toBeTruthy();
    expect(root().textContent).toContain('there is no default contact point');
    (await s.api.contacts()).reset(POINTS);
    rules = 6;
    comeBack();
    expect(await screen.findByText('6 rules')).toBeTruthy();
    await waitFor(() => {
      expect(root().textContent).toContain('Ops webhook');
    });
    s.routing.reset({ ...TREE, repeatInterval: '2h' }, 9);
    comeBack();
    expect(await screen.findByText('v9')).toBeTruthy();
  });

  it('checks an open change again', async () => {
    const s = await openRouting();
    await add(s);
    await settled();
    expect(impact()).toContain('No existing rule');
    s.routing.answer = (req) =>
      req.policy === undefined ? {} : answerOf([moved('Fresh', [to('ops')], [to('payments')])]);
    comeBack();
    await waitFor(() => {
      expect(impact()).toContain('1 rule will moveFresh');
    });
    expect(within(panel()).getByLabelText<HTMLInputElement>('Value 1').value).toBe('new');
  });

  it('a list that could not be read again is not the whole one', async () => {
    const s = await openRouting(null, ROUTING, undefined, []);
    await screen.findByRole('link', { name: 'Add contact point' });
    expect(root().textContent).toContain('there is no default contact point');
    vi.spyOn(s.api, 'listContactPoints').mockRejectedValue(new ApiError('unavailable', 'down'));
    comeBack();
    expect(await screen.findByText('The contact points could not be loaded.')).toBeTruthy();
    expect(root().textContent).not.toContain('there is no default');
    expect(screen.queryByRole('link', { name: 'Add contact point' })).toBeNull();
  });
});

describe('back, and what could not be read again (#764 review r3 #3, #6, #7)', () => {
  const counts = (certain: number) => () => ({
    routes: [{ at: [], routeId: 'root', contactPoint: null, certain, possible: 0 }],
  });

  it('keeps the counts and the preview of the same version, with Retry', async () => {
    const s = await openRouting(TREE, ROUTING, (r) => {
      r.answer = (req) => (req.policy === undefined ? counts(5)() : {});
    });
    expect(await screen.findByText('5 rules')).toBeTruthy();
    await add(s);
    await settled();
    const down = vi.spyOn(s.api, 'routingDestinations');
    down.mockRejectedValue(new ApiError('unavailable', 'down'));
    comeBack();
    expect(await screen.findByText('Could not check which rules go where.')).toBeTruthy();
    expect(screen.getByText('5 rules')).toBeTruthy();
    await waitFor(() => {
      expect(impact()).toContain('Could not check');
    });
    expect(impact()).toContain('No existing rule');
    down.mockRestore();
    s.routing.answer = counts(6);
    await s.user.click(screen.getAllByRole('button', { name: 'Retry' })[0] as HTMLElement);
    expect(await screen.findByText('6 rules')).toBeTruthy();
    expect(screen.queryByText('Could not check which rules go where.')).toBeNull();
  });

  it.each([
    ['during a save', true],
    ['before a save without checking', false],
  ])('%s, it leaves no old counts (review r4 #1)', async (_, checked) => {
    const s = await openRouting(TREE, ROUTING, (r) => {
      r.answer = counts(5);
    });
    expect(await screen.findByText('5 rules')).toBeTruthy();
    await add(s);
    await settled();
    let arrive: () => void = () => undefined;
    const held = new Promise<void>((r) => (arrive = r));
    const save = s.api.savePolicy.bind(s.api);
    vi.spyOn(s.api, 'savePolicy').mockImplementationOnce(async (...a) => {
      const r = await save(...a);
      await held;
      return r;
    });
    const ask = s.api.routingDestinations.bind(s.api);
    const asked = vi.spyOn(s.api, 'routingDestinations');
    if (!checked) {
      // Only the form's own question fails.
      asked.mockImplementation((req, signal) =>
        req.policy === undefined
          ? ask(req, signal)
          : Promise.reject(new ApiError('unavailable', 'down')),
      );
      s.routing.answer = counts(6);
      comeBack();
      await s.user.click(await screen.findByRole('button', { name: 'Save without checking' }));
    } else {
      await s.user.click(button('Save route'));
      await waitFor(() => {
        expect(s.routing.get().version).toBe(9);
      });
      s.routing.answer = counts(6);
      asked.mockClear();
      comeBack();
      await waitFor(() => {
        expect(asked.mock.calls.some(([r]) => r.policy === undefined)).toBe(true);
      });
      await act(() => new Promise((r) => setTimeout(r, 50)));
    }
    act(() => {
      arrive();
    });
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    expect(await screen.findByText('6 rules')).toBeTruthy();
  });

  it('a conflict that is gone by then closes', async () => {
    const s = await openRouting();
    await s.user.click(await rowOf('1'));
    await choose(s, 'Send to', 'search-chat');
    await settled();
    const [first, ...others] = TREE.routes ?? [];
    s.routing.reset({ ...TREE, routes: [{ ...first, receiver: 'ops' }, ...others] }, 9, 'Ada');
    comeBack();
    expect(await screen.findByRole('dialog', { name: 'Ada saved v9 meanwhile' })).toBeTruthy();
    s.routing.reset(TREE, 10, 'Ada');
    comeBack();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(screen.getByText(/Ada saved v10 meanwhile\. Your change is now on top/)).toBeTruthy();
    expect(within(panel()).getByRole('button', { name: /search-chat/ })).toBeTruthy();
  });

  it('a poll that overtakes it does not put the old counts back', async () => {
    const s = await openRouting(TREE, ROUTING, (r) => {
      r.lag = 7;
      r.answer = counts(5);
    });
    expect(await screen.findByText('5 rules')).toBeTruthy();
    const ask = s.api.routingDestinations.bind(s.api);
    vi.spyOn(s.api, 'routingDestinations').mockImplementation(async (...a) => {
      await new Promise((r) => setTimeout(r, 2500));
      return ask(...a);
    });
    s.routing.answer = counts(6);
    comeBack();
    expect(await screen.findByText('6 rules', undefined, { timeout: 9000 })).toBeTruthy();
  });

  it('leaves the focus with someone who went on during a slow save', async () => {
    const s = await openRouting();
    const save = s.api.savePolicy.bind(s.api);
    let fail: () => void = () => undefined;
    const held = new Promise<void>((r) => (fail = r));
    vi.spyOn(s.api, 'savePolicy').mockImplementationOnce(async (...a) => {
      await save(...a);
      await held;
      throw new ApiError('network', 'lost');
    });
    await add(s, 'mine');
    await settled();
    await s.user.click(button('Save route'));
    const rule = within(screen.getByRole('region', { name: 'Try it' })).getByLabelText('Rule');
    await s.user.click(rule);
    act(() => {
      fail();
    });
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    expect(document.activeElement).toBe(rule);
  });
});

describe('another version (#764 review r1 #1)', () => {
  it('is shown with the contact points as they are now', async () => {
    const s = await openRouting(TREE, ROUTING, undefined, POINTS.slice(1));
    await rowOf('1');
    expect(root().textContent).toContain('there is no default contact point');
    (await s.api.contacts()).reset(POINTS);
    s.routing.reset({ ...TREE, repeatInterval: '2h' }, 9);
    const p = within(screen.getByRole('region', { name: 'Try it' }));
    await s.user.type(p.getByLabelText('Label 1'), 'team');
    await s.user.type(p.getByLabelText('Value 1'), 'x');
    expect(await screen.findByText('v9')).toBeTruthy();
    await waitFor(() => {
      expect(root().textContent).toContain('Ops webhook');
    });
  });
});

describe('nothing is saved that the user did not see (#764 review r1 #2, #3, #5, #7)', () => {
  /** A save that lands while neither its answer nor the read after it arrives. */
  async function lose(s: RoutingKit): Promise<void> {
    const save = s.api.savePolicy.bind(s.api);
    vi.spyOn(s.api, 'savePolicy').mockImplementationOnce(async (...a) => {
      await save(...a);
      vi.spyOn(s.api, 'getPolicy').mockRejectedValueOnce(new ApiError('network', 'lost'));
      throw new ApiError('network', 'lost');
    });
    await settled();
    await s.user.click(button('Save route'));
    await screen.findByText(/The server did not answer/);
  }
  /** Any later question that finds the newer version. */
  const tryIt = async (s: RoutingKit): Promise<void> => {
    const p = within(screen.getByRole('region', { name: 'Try it' }));
    await s.user.type(p.getByLabelText('Label 1'), 'team');
    await s.user.type(p.getByLabelText('Value 1'), 'x');
  };

  it('an added route found later is saved once', async () => {
    const s = await openRouting();
    await add(s, 'mine');
    await lose(s);
    await tryIt(s);
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    expect(panel()).toBeNull();
    expect(screen.queryByText(/not saved yet/)).toBeNull();
    expect(s.routing.get().policy.routes).toHaveLength(4);
  });

  it('an edit found later is no conflict with oneself', async () => {
    const s = await openRouting();
    await s.user.click(await rowOf('1'));
    await choose(s, 'Send to', 'search-chat');
    await lose(s);
    await tryIt(s);
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('what was typed after it goes on as an edit of the saved route', async () => {
    const s = await openRouting();
    await add(s, 'mine');
    await lose(s);
    await s.user.type(within(panel()).getByLabelText('Name (optional)'), 'later');
    expect(await screen.findByText(/earlier save is in v9/)).toBeTruthy();
    expect(within(panel()).getByLabelText<HTMLInputElement>('Name (optional)').value).toBe('later');
    await settled();
    await s.user.click(button('Save route'));
    expect(await screen.findByText('Saved as v10')).toBeTruthy();
    const { routes = [] } = s.routing.get().policy;
    expect(routes).toHaveLength(4);
    expect(routes[3]).toMatchObject({ name: 'later', matchers: [matcher('team', 'mine')] });
  });

  it('keeps the focus in the field while the earlier save is found (review r2 #4)', async () => {
    const s = await openRouting();
    await add(s, 'mine');
    await lose(s);
    const name = () => within(panel()).getByLabelText<HTMLInputElement>('Name (optional)');
    await s.user.type(name(), 'pay');
    expect(await screen.findByText(/earlier save is in v9/)).toBeTruthy();
    expect(document.activeElement).toBe(name());
    await s.user.keyboard('ments');
    expect(name().value).toBe('payments');
  });

  it('focuses the route when the lost save is found at once (review r2 #8)', async () => {
    const s = await openRouting();
    const save = s.api.savePolicy.bind(s.api);
    vi.spyOn(s.api, 'savePolicy').mockImplementationOnce(async (...a) => {
      await save(...a);
      // A browser takes the focus off the button, which is disabled by now.
      (document.activeElement as HTMLElement).blur();
      throw new ApiError('network', 'lost');
    });
    await add(s, 'mine');
    await settled();
    await s.user.click(button('Save route'));
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    const row = await rowOf('4');
    await waitFor(() => {
      expect(document.activeElement).toBe(row);
    });
  });

  /** Route 1 is given the labels of route 2, its save is lost, and a name is typed. */
  async function twin(meanwhile: (s: RoutingKit) => void) {
    const s = await openRouting({
      groupBy: ['alertname'],
      routes: [route('a', { receiver: 'ops' }), route('b', { receiver: 'ops' })],
    });
    await s.user.click(await rowOf('1'));
    const value = within(panel()).getByLabelText('Value 1');
    await s.user.clear(value);
    await s.user.type(value, 'b');
    await lose(s);
    meanwhile(s);
    await s.user.type(within(panel()).getByLabelText('Name (optional)'), 'later');
    return s;
  }

  it('what was typed after it stays on its own route beside an equal one (review r2 #3)', async () => {
    const s = await twin(() => undefined);
    expect(await screen.findByText(/earlier save is in v9/)).toBeTruthy();
    await settled();
    await s.user.click(button('Save route'));
    expect(await screen.findByText('Saved as v10')).toBeTruthy();
    expect(s.routing.get().policy.routes?.map((r) => r.name ?? '')).toEqual(['later', '']);
  });

  it('shows the saved policy when it cannot tell which route that was (review r2 #3)', async () => {
    const s = await twin(({ routing }) => {
      const { policy } = routing.get();
      routing.reset({ ...policy, routes: [route('c'), ...(policy.routes ?? [])] }, 10);
    });
    expect(await screen.findByText(/save is in v10, beside a route like it/)).toBeTruthy();
    expect(panel()).toBeNull();
    expect(await rowOf('3')).toBeTruthy();
    expect(s.routing.get().version).toBe(10);
  });

  it('a Save pressed before another version arrives needs a new Save', async () => {
    const s = await openRouting();
    await act_(s, '1', 'Delete');
    const put = vi.spyOn(s.api, 'savePolicy');
    s.routing.reset({ ...TREE, routes: [...(TREE.routes ?? []), route('theirs')] }, 9, 'Ada');
    await s.user.click(button('Delete route'));
    expect(
      await screen.findByText(/Ada saved v9 meanwhile\. Your change is now on top/),
    ).toBeTruthy();
    await settled();
    await new Promise((r) => setTimeout(r, 700));
    expect(put).not.toHaveBeenCalled();
    expect((button('Delete route') as HTMLButtonElement).disabled).toBe(false);
    await s.user.click(button('Delete route'));
    expect(await screen.findByText('Saved as v10')).toBeTruthy();
  });

  it('“these labels” without a label is refused on its field', async () => {
    const s = await openRouting();
    const put = vi.spyOn(s.api, 'savePolicy');
    await s.user.click(await rowOf('1'));
    await choose(s, 'One message per', 'these labels');
    await settled();
    expect(impact()).toContain('Complete the fields');
    await s.user.click(button('Save route'));
    const summary = await screen.findByRole('alert');
    await s.user.click(within(summary).getByRole('button', { name: /at least one label/ }));
    expect(document.activeElement).toBe(within(panel()).getByLabelText('Labels'));
    expect(put).not.toHaveBeenCalled();
    await s.user.type(within(panel()).getByLabelText('Labels'), 'service');
    await settled();
    await s.user.click(button('Save route'));
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    expect(s.routing.route(0)?.groupBy).toEqual(['service']);
  });

  it('one’s own version read before the save’s answer raises no conflict, then or later', async () => {
    const s = await openRouting();
    let arrive: () => void = () => undefined;
    const held = new Promise<void>((r) => (arrive = r));
    const save = s.api.savePolicy.bind(s.api);
    vi.spyOn(s.api, 'savePolicy').mockImplementationOnce(async (...a) => {
      const r = await save(...a);
      await held;
      return r;
    });
    await s.user.click(await rowOf('1'));
    await choose(s, 'Send to', 'search-chat');
    await settled();
    await s.user.click(button('Save route'));
    await tryIt(s);
    await new Promise((r) => setTimeout(r, 600));
    expect(screen.queryByText(/meanwhile/)).toBeNull();
    act(() => {
      arrive();
    });
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    await s.user.click(await rowOf('2'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('what the preview says (#764 review r1 #8, #13, #16, #17, #18)', () => {
  it('gives no totals that a cut list cannot tell', async () => {
    const s = await openRouting();
    const lost = Array.from({ length: 200 }, (_, i) =>
      moved(`R${String(i)}`, [to('ops')], [to('pager', { nobody: 'no_integration' })]),
    );
    s.routing.answer = (req) =>
      req.policy === undefined ? {} : { ...answerOf(lost), moved: 300, nobody: 300 };
    await add(s);
    await waitFor(() => {
      expect(impact()).toContain('300 rules will reach nobody');
    });
    expect(impact()).toContain('and 100 more');
    expect(impact()).not.toContain('will move');
    // Of 260 that reach nobody the list shows 200: the 60 that only may are not told apart.
    s.routing.answer = (req) =>
      req.policy === undefined ? {} : { ...answerOf(lost), moved: 230, mayMove: 70, nobody: 260 };
    await s.user.type(within(panel()).getByLabelText('Value 1'), '2');
    await waitFor(() => {
      expect(impact()).toContain('260 rules may reach nobody');
    });
    expect(impact()).toContain('40 rules more will or may move');
  });

  it('an owner of the origin may be reached', async () => {
    const s = await openRouting({
      groupBy: ['@incident'],
      ownerOfOrigin: true,
      routes: [route('a', { receiver: 'pager' })],
    });
    const owner = { ownerOfOrigin: true, nobody: 'no_integration' as const };
    s.routing.answer = (req) =>
      req.policy === undefined ? {} : answerOf([moved('Lost', [to('ops')], [to('pager', owner)])]);
    await s.user.click(await rowOf('1'));
    await waitFor(() => {
      expect(impact()).toContain('1 rule may reach nobody');
    });
    expect(within(panel()).getByText(/Reaches nobody unless the origin has an owner/)).toBeTruthy();
  });

  it('“reaches nobody” is about the form as it is', async () => {
    const s = await openRouting();
    await rowOf('1');
    await s.user.click(await rowOf('1.1'));
    expect(await within(panel()).findByText(/^.*Reaches nobody: Pager/)).toBeTruthy();
    vi.spyOn(s.api, 'routingDestinations').mockRejectedValue(new ApiError('unavailable', 'down'));
    await choose(s, 'Send to', 'search-chat');
    expect(within(panel()).queryByText(/Reaches nobody/)).toBeNull();
    await settled();
    expect(within(panel()).queryByText(/Reaches nobody/)).toBeNull();
  });

  it('a refusal elsewhere names its route', async () => {
    const s = await openRouting();
    await s.user.click(await rowOf('1'));
    vi.spyOn(s.api, 'routingDestinations').mockRejectedValue(
      new ApiError('invalid', 'invalid', {
        fields: [{ pointer: '/policy/routes/2/receiver', messageKey: 'policy.receiver.unknown' }],
      }),
    );
    await s.user.type(within(panel()).getByLabelText('Name (optional)'), 'x');
    await settled();
    await s.user.click(button('Save route'));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Route 3: This contact point was deleted.',
    );
  });

  it('nothing is above what matches no route', async () => {
    const s = await openRouting({ routes: [] });
    await s.user.click(await screen.findByRole('button', { name: /^Edit:/ }));
    expect(
      within(panel()).getByLabelText<HTMLInputElement>('First message after').placeholder,
    ).toBe('Default: 10s');
    expect(within(panel()).getByRole('button', { name: /One message per/ }).textContent).toBe(
      'default: alert name',
    );
  });

  it('a field’s error does not move the button that is being pressed', async () => {
    const s = await openRouting();
    await rowOf('1');
    await s.user.click(button('Add route'));
    await settled();
    // The label is empty: leaving it shows its error, which would push the row's button away.
    const remove = within(panel()).getByRole('button', { name: 'Remove label 1' });
    await s.user.pointer({ keys: '[MouseLeft>]', target: remove });
    expect(document.activeElement).not.toBe(within(panel()).getByLabelText('Label 1'));
    expect(within(panel()).queryByText('Letters, digits and _ only.')).toBeNull();
    await s.user.pointer({ keys: '[/MouseLeft]', target: remove });
    expect(await within(panel()).findByText('This route takes every alert.')).toBeTruthy();
    // Without a press it shows at once.
    await s.user.click(within(panel()).getByRole('button', { name: 'Add label' }));
    await settled();
    await s.user.click(within(panel()).getByLabelText('Label 1'));
    await s.user.tab();
    expect(await within(panel()).findByText('Letters, digits and _ only.')).toBeTruthy();
  });

  it('a field that is gone leaves no error on a new one (review r2 #6)', async () => {
    const s = await openRouting();
    await rowOf('1');
    await s.user.click(button('Add route'));
    await settled();
    await s.user.click(within(panel()).getByRole('button', { name: 'Remove label 1' }));
    await new Promise((r) => setTimeout(r, 50));
    await s.user.click(within(panel()).getByRole('button', { name: 'Add label' }));
    await settled();
    expect(impact()).toContain('Complete the fields');
    expect(within(panel()).queryByText('Letters, digits and _ only.')).toBeNull();
  });

  it('a chosen suggestion closes the list, and Tab keeps it', async () => {
    const s = await openRouting();
    s.routing.answer = () => ({
      labels: [
        { name: 'severity', values: ['SEV1'] },
        { name: 'team', values: ['a'] },
      ],
    });
    cleanup();
    const again = await openRouting(TREE, ROUTING, (r) => {
      r.answer = s.routing.answer;
    });
    await rowOf('1');
    await again.user.click(button('Add route'));
    const name = within(panel()).getByLabelText<HTMLInputElement>('Label 1');
    await again.user.type(name, 'te');
    await again.user.click(await screen.findByRole('option', { name: 'team' }));
    await waitFor(() => {
      expect(name.getAttribute('aria-expanded')).toBe('false');
    });
    await again.user.tab();
    expect(name.value).toBe('team');
  });
});
