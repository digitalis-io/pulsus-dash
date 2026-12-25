/** Deleting a contact point (#763 §4.7, ALR-063, acceptance 3): never without seeing what uses it. */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../../api/StubApi';
import {
  ApiError,
  ContactConflictError,
  ContactUsedByError,
  type ContactPoint,
  type ContactPointUsedBy,
} from '../../../api/types';
import { integration, point } from '../../../test/contactsKit';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp } from '../../../test/renderApp';

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const DIGEST = `sha256:${'a'.repeat(64)}`;
const route = (name: string, viaDefault = false) => ({
  routeId: name,
  name,
  path: ['root', name],
  versions: ['1'],
  explicit: !viaDefault,
  viaDefault,
});
const rules = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    uid: `r-${String(i)}`,
    title: `Rule ${String(i)}`,
    basis: 'observed' as const,
    routeIds: ['pay'],
  }));

async function open(used: Partial<ContactPointUsedBy>, over: Partial<ContactPoint> = {}) {
  const api = new StubApi();
  (await api.contacts()).reset([point(over)], { payments: used });
  const del = vi.spyOn(api, 'deleteContactPoint');
  const usedBy = vi.spyOn(api, 'contactPointUsedBy');
  const app = renderApp('/t/demo/alerts/contact-points/payments', { api });
  const press = async (): Promise<HTMLElement> => {
    await app.user.click(await screen.findByRole('button', { name: 'Delete' }));
    return screen.findByRole('dialog', { name: 'Delete Payments?' });
  };
  return { ...app, api, del, usedBy, press };
}

const confirm = (d: HTMLElement) =>
  within(d).findByRole<HTMLButtonElement>('button', { name: 'Delete contact point' });

describe('delete (#763 §4.7)', () => {
  it('confirms plainly when nothing uses it', async () => {
    const s = await open({});
    const d = await s.press();
    await s.user.click(await confirm(d));
    await waitFor(() => {
      expect(locationOf(s.router)).toMatch(/\/alerts\/contact-points(\?|$)/);
    });
    expect(s.del.mock.calls).toEqual([['payments', '7', undefined]]);
    // The page's own read is of now; the dialog's is of the delete (#771).
    expect(new Set(s.usedBy.mock.calls.map((c: readonly unknown[]) => c[2]))).toEqual(
      new Set([undefined, 'delete']),
    );
  });

  it('lists routes and rules and needs the box, then sends the digest it showed', async () => {
    const s = await open({
      routes: [route('pay', true)],
      rules: rules(120),
      rulesTotal: 120,
      digest: DIGEST,
      scope: 'readable',
    });
    const d = await s.press();
    expect(await within(d).findByText('pay')).toBeTruthy();
    expect(within(d).getAllByRole('link', { name: /^Rule \d+$/ })).toHaveLength(100);
    await s.user.click(within(d).getByRole('button', { name: 'Show all 120' }));
    expect(within(d).getAllByRole('link', { name: /^Rule \d+$/ })).toHaveLength(120);
    expect(within(d).getByText(/until another default is set/)).toBeTruthy();
    expect(within(d).getByText('Only rules you can read are listed.')).toBeTruthy();
    expect((await confirm(d)).disabled).toBe(true);
    await s.user.click(within(d).getByRole('checkbox', { name: /^I understand/ }));
    await s.user.click(await confirm(d));
    await waitFor(() => {
      expect(s.del.mock.calls).toEqual([['payments', '7', DIGEST]]);
    });
  });

  it('offers no delete while a policy names it', async () => {
    const s = await open({ routes: [route('pay')], deletable: false });
    const d = await s.press();
    expect(await within(d).findByText(/Point these routes elsewhere first/)).toBeTruthy();
    expect(within(d).queryByRole('button', { name: 'Delete contact point' })).toBeNull();
    expect(within(d).queryByRole('checkbox')).toBeNull();
  });

  it('says an earlier policy still names it when no route shows', async () => {
    const s = await open({ deletable: false });
    const d = await s.press();
    expect(await within(d).findByText(/earlier version of the notification policy/)).toBeTruthy();
    expect(within(d).queryByText(/Nothing sends alerts here/)).toBeNull();
    expect(within(d).queryByRole('button', { name: 'Delete contact point' })).toBeNull();
  });

  describe('what still names it (#764 §4.8)', () => {
    const old = { ...route('pay'), versions: ['7'] };
    const refused = (versions: number[], groups: number) =>
      new ApiError('conflict', 'm', {
        detail: { hint: { reason: 'contact_point_in_use', refs: { versions, groups } } },
      });
    /** v8 is saved, and alerts still follow v7. */
    async function behind(used: Partial<ContactPointUsedBy>) {
      const s = await open(used);
      const routing = await s.api.routing();
      routing.reset({ routes: [] }, 8);
      routing.lag = 7;
      return s;
    }
    const V7 =
      /Alerts still follow policy v7, which names it\. It can be deleted once v8 is in use/;

    it('only the version alerts still follow', async () => {
      const s = await behind({ routes: [old], deletable: false });
      const d = await s.press();
      expect(await within(d).findByText(V7)).toBeTruthy();
      expect(within(d).queryByText(/Point these routes elsewhere/)).toBeNull();
    });

    it('the version alerts would follow, while sending is off (#771)', async () => {
      const OFF =
        /Sending is off, and alerts or notifications that wait or are open still follow policy v7, which names it\. Turn sending on, then delete it once v8 is in use\./;
      const s = await behind({ routes: [old], deletable: false, sendingOff: true });
      const d = await s.press();
      expect(await within(d).findByText(OFF)).toBeTruthy();
      cleanup();
      const t = await behind({});
      t.del.mockRejectedValueOnce(
        new ApiError('conflict', 'm', {
          detail: {
            hint: {
              reason: 'contact_point_in_use',
              sendingOff: true,
              refs: { versions: [7], groups: 2 },
            },
          },
        }),
      );
      const e = await t.press();
      await t.user.click(await confirm(e));
      expect(await within(e).findByText(OFF)).toBeTruthy();
      expect(within(e).getByText(/they stay open until it is turned on/)).toBeTruthy();
    });

    it('open notifications', async () => {
      const s = await behind({ deletable: false, groups: 2 });
      const d = await s.press();
      expect(await within(d).findByText(/2 open notifications use it/)).toBeTruthy();
      expect(within(d).queryByText(/earlier version/)).toBeNull();
    });

    it('as the refused delete says', async () => {
      const s = await behind({});
      s.del.mockRejectedValueOnce(refused([6, 7], 1));
      const d = await s.press();
      await s.user.click(await confirm(d));
      expect(await within(d).findByText(V7)).toBeTruthy();
      expect(within(d).getByText(/1 open notification uses it/)).toBeTruthy();
      expect(within(d).queryByRole('button', { name: 'Delete contact point' })).toBeNull();
    });

    it('the default: a count that may be of its role alone is no cause (review r2 #2)', async () => {
      const via = { ...route('pay', true), versions: ['8'] };
      const s = await behind({ routes: [via], deletable: false, groups: 1 });
      const d = await s.press();
      expect(
        await within(d).findByText(/A notification policy or an open notification still uses it/),
      ).toBeTruthy();
      expect(within(d).queryByText(/Point these routes elsewhere|wait until/)).toBeNull();
      cleanup();
      const t = await behind({ routes: [via, old], deletable: false, groups: 3 });
      const e = await t.press();
      expect(await within(e).findByText(V7)).toBeTruthy();
      expect(within(e).getByText(/Open notifications may hold it back too/)).toBeTruthy();
      expect(within(e).queryByText(/wait until/)).toBeNull();
    });

    it('a current route and open notifications: both (review r1 #3)', async () => {
      const s = await behind({
        routes: [{ ...route('pay'), versions: ['7', '8'] }],
        deletable: false,
        groups: 2,
      });
      const d = await s.press();
      expect(await within(d).findByText(/2 open notifications use it/)).toBeTruthy();
      expect(within(d).getByText(/Point these routes elsewhere/)).toBeTruthy();
    });

    it('a policy that cannot be read is no current route (review r1 #3)', async () => {
      const s = await behind({ routes: [old], deletable: false });
      vi.spyOn(s.api, 'getPolicy').mockRejectedValue(new ApiError('unavailable', 'm'));
      const d = await s.press();
      expect(
        await within(d).findByText(/A notification policy or an open notification still uses it/),
      ).toBeTruthy();
      expect(within(d).queryByText(/Point these routes elsewhere|earlier version/)).toBeNull();
    });

    it('the current one, too', async () => {
      const s = await behind({});
      s.del.mockRejectedValueOnce(refused([7, 8], 0));
      const d = await s.press();
      await s.user.click(await confirm(d));
      expect(await within(d).findByText(/policy still names it\. Point its routes/)).toBeTruthy();
      expect(within(d).queryByText(V7)).toBeNull();
    });
  });

  it('shows the new lists when they changed, with the box cleared', async () => {
    const s = await open({ routes: [route('pay')], digest: DIGEST });
    const now = {
      ...(await s.api.contactPointUsedBy('payments')),
      routes: [route('pay'), route('ops')],
      digest: `sha256:${'b'.repeat(64)}`,
    };
    s.del.mockRejectedValueOnce(new ContactUsedByError('used_by_changed', now));
    const d = await s.press();
    await s.user.click(await within(d).findByRole('checkbox', { name: /^I understand/ }));
    await s.user.click(await confirm(d));
    expect(await within(d).findByText(/changed while you were looking/)).toBeTruthy();
    expect(within(d).getByText('ops')).toBeTruthy();
    expect(within(d).getByRole<HTMLInputElement>('checkbox').checked).toBe(false);
    s.del.mockResolvedValueOnce(undefined);
    await s.user.click(within(d).getByRole('checkbox'));
    await s.user.click(await confirm(d));
    await waitFor(() => {
      expect(s.del.mock.calls[1]?.[2]).toBe(now.digest);
    });
  });

  it.each([
    [
      'in use',
      new ApiError('conflict', 'm', { detail: { hint: { reason: 'contact_point_in_use' } } }),
      /policy still names it/,
    ],
    ['stale', new ContactConflictError(point({ version: 8 })), /Someone saved it since/],
  ])('%s: gives the reason and no delete', async (_, error, text) => {
    const s = await open({});
    s.del.mockRejectedValueOnce(error);
    const d = await s.press();
    await s.user.click(await confirm(d));
    expect(await within(d).findByText(text)).toBeTruthy();
    expect(within(d).queryByRole('button', { name: 'Delete contact point' })).toBeNull();
  });

  it('org-wide refusal gives the reason and no delete', async () => {
    const s = await open({ routes: [route('pay')] });
    const u = await s.api.contactPointUsedBy('payments');
    s.del.mockRejectedValueOnce(new ContactUsedByError('org_wide_required', u));
    const d = await s.press();
    await s.user.click(await within(d).findByRole('checkbox', { name: /^I understand/ }));
    await s.user.click(await confirm(d));
    expect(await within(d).findByText(/not yours to read/)).toBeTruthy();
    expect(within(d).queryByRole('button', { name: 'Delete contact point' })).toBeNull();
  });

  it.each([
    [{ isFallback: true }, /warnings when alerting itself is in trouble/],
    [{ isHeartbeat: true }, /message each minute/],
  ])('names the role that is lost: %o (review r1 #8)', async (role, text) => {
    const s = await open({}, role);
    const d = await s.press();
    expect(await within(d).findByText(text)).toBeTruthy();
    expect(within(d).queryByText(/Nothing sends alerts here/)).toBeNull();
  });

  it('looks again after a lost answer (review r1 #9)', async () => {
    const s = await open({});
    const get = vi.spyOn(s.api, 'getContactPoint');
    s.del.mockRejectedValue(new ApiError('network', 'm'));
    const d = await s.press();
    get.mockRejectedValueOnce(new ApiError('network', 'm'));
    await s.user.click(await confirm(d));
    expect(await within(d).findByText(/may have been deleted/)).toBeTruthy();
    get.mockResolvedValueOnce(point());
    await s.user.click(await confirm(d));
    expect(await within(d).findByText(/^It is still there/)).toBeTruthy();
    get.mockRejectedValueOnce(new ApiError('notFound', 'm'));
    await s.user.click(await confirm(d));
    await waitFor(() => {
      expect(locationOf(s.router)).toMatch(/\/alerts\/contact-points(\?|$)/);
    });
  });

  it.each([
    ['pagerduty', 'PagerDuty'],
    ['incidentio', 'incident.io'],
    ['jira', 'Jira'],
  ])('says that what is open in %s stays', async (kind, name) => {
    const plain = await open({});
    expect(within(await plain.press()).queryByText(/it stays open/)).toBeNull();
    cleanup();
    const s = await open({}, { integrations: [integration('p1', kind)] });
    const d = await s.press();
    await confirm(d);
    expect(
      within(d).getByText(
        `If something is still open in ${name}, resolve it there: it stays open.`,
      ),
    ).toBeTruthy();
  });

  it('a second delete that finds nothing means it is deleted (review r2 #1)', async () => {
    const s = await open({});
    s.del.mockRejectedValueOnce(new ApiError('notFound', 'm'));
    const d = await s.press();
    await s.user.click(await confirm(d));
    await waitFor(() => {
      expect(locationOf(s.router)).toMatch(/\/alerts\/contact-points(\?|$)/);
    });
  });

  it('stays open while the delete runs (review r1 #13)', async () => {
    const s = await open({});
    let fail: (e: Error) => void = () => undefined;
    s.del.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const d = await s.press();
    await s.user.click(await confirm(d));
    expect(within(d).getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(
      true,
    );
    await s.user.keyboard('{Escape}');
    act(() => {
      fail(new ApiError('unavailable', 'the reason'));
    });
    expect(await within(d).findByText('Not deleted: the reason')).toBeTruthy();
  });

  it('can be tried again at once when the server was busy (#771 review r2 #2)', async () => {
    const s = await open({});
    s.del.mockRejectedValueOnce(
      new ApiError('conflict', 'alerts are being processed right now: try again in a moment', {
        detail: { hint: { reason: 'contact_point_busy' } },
      }),
    );
    const d = await s.press();
    await s.user.click(await confirm(d));
    expect(
      await within(d).findByText(
        'Not deleted: alerts are being processed right now: try again in a moment',
      ),
    ).toBeTruthy();
    const again = await confirm(d);
    expect(again.disabled).toBe(false);
    await s.user.click(again);
    await waitFor(() => {
      expect(locationOf(s.router)).toMatch(/\/alerts\/contact-points(\?|$)/);
    });
    expect(s.del).toHaveBeenCalledTimes(2);
  });

  it('offers Retry, not delete, when what uses it cannot be read', async () => {
    const s = await open({});
    await screen.findByRole('button', { name: 'Delete' });
    s.usedBy.mockRejectedValue(new ApiError('unavailable', 'm'));
    const d = await s.press();
    expect(await within(d).findByText(/can’t be deleted yet/)).toBeTruthy();
    expect(within(d).queryByRole('button', { name: 'Delete contact point' })).toBeNull();
    s.usedBy.mockRestore();
    await s.user.click(within(d).getByRole('button', { name: 'Retry' }));
    expect(await confirm(d)).toBeTruthy();
  });
});
