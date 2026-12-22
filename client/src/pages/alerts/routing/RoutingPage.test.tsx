/** The Routing page (#764 §4): one change at a time, what it moves, saving it, and conflicts. */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type PolicyTree } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import {
  answerOf,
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
      /team is payments12 rules, 3 maybe.*payments-oncall/,
    );
    expect((await card('1.1')).textContent).toMatch(
      /severity is SEV12 maybe.*Reaches nobody: Pager has no enabled integration/,
    );
    expect((await card('2')).textContent).toMatch(/Search.*1 rule.*search-chat.*then continues/);
    expect(root().textContent).toMatch(
      /Alerts that match no route below go to9 rules.*Ops webhookthe default contact point · One message per alertname/,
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
    expect(impact()).toContain('No existing rule changes.');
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
    expect(await screen.findByText('Could not check')).toBeTruthy();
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
        expect(impact()).toContain('No existing rule changes.');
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
