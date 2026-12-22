/**
 * A page that rewrites its own history entry as it opens (a create's or a link's hand-over, read once
 * and cleared) must not take the user back when they have already left (#774). The page mounts late,
 * after its data is read, and its `replace` would cancel the navigation under way: the click was
 * lost. Each case holds the page's read, starts to leave for a page still loading, and then lets the
 * read answer.
 */
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import type { AlertRuleSpec } from '../alerts/spec';
import { engineWrapper } from '../test/boardTestKit';
import { point } from '../test/contactsKit';
import { fakeEngine } from '../test/fakeEngine';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../test/fakeIntersectionObserver';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { renderApp } from '../test/renderApp';
import { routeModules } from './routeModules';

const TIME = '?from=now-1h&to=now&refresh=off';

const RULE: AlertRuleSpec = {
  title: 'Checkout 5xx ratio',
  ownerTeam: 'payments',
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
  condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
  interval: '1m',
  for: '5m',
  severity: 'SEV2',
};

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
});

afterEach(() => {
  cleanup();
  uninstallIntersectionObserver();
  vi.restoreAllMocks();
});

function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

interface Case {
  readonly page: string;
  readonly path: string;
  readonly state: unknown;
  /** Holds the page's read on `wait`; resolves the page's data after it. */
  readonly hold: (api: StubApi, wait: Promise<void>) => Promise<void>;
  /** What the page shows once its read has answered. */
  readonly shown: () => Promise<unknown>;
}

const CASES: readonly Case[] = [
  {
    page: 'the contact point editor',
    path: '/t/demo/alerts/contact-points/payments',
    state: { saved: 7 },
    hold: async (api, wait) => {
      (await api.contacts()).reset([point()]);
      const read = api.getContactPoint.bind(api);
      vi.spyOn(api, 'getContactPoint').mockImplementation((uid, signal) =>
        wait.then(() => read(uid, signal)),
      );
    },
    shown: () => screen.findByRole('textbox', { name: 'Name' }),
  },
  {
    page: 'the rule editor',
    path: '/t/demo/alerts/rules/r-1',
    state: { saved: 1 },
    hold: async (api, wait) => {
      const rule = await api.createAlertRule(RULE, 'k-1');
      vi.spyOn(api, 'getAlertRule').mockImplementation(() => wait.then(() => rule));
    },
    shown: () => screen.findByRole('textbox', { name: 'Title' }),
  },
  {
    page: 'the board',
    path: '/t/demo/board/b-1',
    state: { applySavedTime: true },
    hold: (api, wait) => {
      const read = api.getBoard.bind(api);
      vi.spyOn(api, 'getBoard').mockImplementation((tenant, uid, signal) =>
        wait.then(() => read(tenant, uid, signal)),
      );
      return Promise.resolve();
    },
    shown: () => screen.findByRole('button', { name: 'Edit board' }),
  },
];

describe('a page that opens after the user has left it (#774)', () => {
  it.each(CASES)('$page does not take them back', async (c) => {
    const api = new StubApi();
    const read = gate();
    const chunk = gate();
    await c.hold(api, read.wait);
    const admin = routeModules.admin;
    vi.spyOn(routeModules, 'admin').mockImplementation(() => chunk.wait.then(admin));
    const { router } = renderApp(`/t/demo/alerts/rules${TIME}`, {
      api,
      wrapper: engineWrapper(fakeEngine()),
    });
    await screen.findByRole('navigation', { name: 'Main' });
    act(() => {
      void router.navigate(c.path + TIME, { state: c.state });
    });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(c.path);
    });
    act(() => {
      void router.navigate(`/t/demo/admin${TIME}`);
    });
    expect(router.state.navigation.location?.pathname).toBe('/t/demo/admin');
    read.open();
    await c.shown();
    expect(router.state.navigation.location?.pathname).toBe('/t/demo/admin');
    chunk.open();
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/admin');
    });
  });
});

const LATER = '?from=now-6h&to=now&refresh=off';
const POINT = '/t/demo/alerts/contact-points/payments';
const INTEGRATION = point().integrations[0]?.uid ?? '';

/** Opens `path` with `state`, as the page that a create goes to, with the page's read held. */
async function arrive(c: Case, state: unknown) {
  const api = new StubApi();
  const read = gate();
  const chunk = gate();
  await c.hold(api, read.wait);
  const test = vi.spyOn(api, 'testIntegration');
  const admin = routeModules.admin;
  vi.spyOn(routeModules, 'admin').mockImplementation(() => chunk.wait.then(admin));
  const { router } = renderApp(`/t/demo/alerts/rules${TIME}`, {
    api,
    wrapper: engineWrapper(fakeEngine()),
  });
  await screen.findByRole('navigation', { name: 'Main' });
  const go = (to: string, o?: { state: unknown }): void => {
    act(() => {
      void router.navigate(to, o);
    });
  };
  go(c.path + TIME, { state });
  await waitFor(() => {
    expect(router.state.location.pathname).toBe(c.path);
  });
  return { router, go, test, read, chunk };
}

const said = (text: RegExp): number =>
  [...document.querySelectorAll('[aria-live], [role="status"]')].filter((e) =>
    text.test(e.textContent),
  ).length;

const SAVED = /^(Rule saved as version |Saved as v)\d+$/;
const [CONTACT, RULE_EDITOR] = CASES as [Case, Case];

/** Long enough for an effect, its request and an announcement (`ANNOUNCE_MS`), had there been any. */
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 700));
  });

describe('a hand-over that waited for the user to stay (#774 review r1)', () => {
  it('sends the test and says Saved once a time change has cancelled the leave', async () => {
    const t = await arrive(CONTACT, { saved: 7, run: INTEGRATION });
    t.go(`/t/demo/admin${TIME}`);
    t.read.open();
    await CONTACT.shown();
    await settle();
    expect(t.test).not.toHaveBeenCalled();
    expect(said(SAVED)).toBe(0);
    t.go(POINT + LATER);
    await waitFor(() => {
      expect(t.test).toHaveBeenCalledTimes(1);
    });
    expect(said(SAVED)).toBe(1);
    expect(t.router.state.location.search).toBe(LATER);
    t.go(POINT + TIME);
    await settle();
    expect(t.test).toHaveBeenCalledTimes(1);
  });

  it('says that the rule is saved, too', async () => {
    const t = await arrive(RULE_EDITOR, { saved: 1 });
    t.go(`/t/demo/admin${TIME}`);
    t.read.open();
    await RULE_EDITOR.shown();
    await settle();
    expect(said(SAVED)).toBe(0);
    t.go(RULE_EDITOR.path + LATER);
    await waitFor(() => {
      expect(said(SAVED)).toBe(1);
    });
  });

  it.each([
    ['the contact point editor', 'at once', CONTACT, { saved: 7, run: INTEGRATION }],
    ['the contact point editor', 'later', CONTACT, { saved: 7, run: INTEGRATION }],
    ['the rule editor', 'at once', RULE_EDITOR, { saved: 1 }],
    ['the rule editor', 'later', RULE_EDITOR, { saved: 1 }],
  ])('Back to %s, %s, sends and says nothing', async (_, when, c, state) => {
    const t = await arrive(c, state);
    t.go(`/t/demo/admin${TIME}`);
    t.read.open();
    await c.shown();
    t.chunk.open();
    await waitFor(() => {
      expect(t.router.state.location.pathname).toBe('/t/demo/admin');
    });
    if (when === 'later') await screen.findByRole('heading', { level: 1, name: /Admin/ });
    act(() => {
      void t.router.navigate(-1);
    });
    await c.shown();
    await settle();
    expect(t.router.state.location.pathname).toBe(c.path);
    expect(t.test).not.toHaveBeenCalled();
    expect(said(SAVED)).toBe(0);
  });

  it('sends no test for a version that is no longer the stored one', async () => {
    const t = await arrive(CONTACT, { saved: 6, run: INTEGRATION });
    t.read.open();
    await CONTACT.shown();
    await settle();
    expect(t.test).not.toHaveBeenCalled();
  });
});
