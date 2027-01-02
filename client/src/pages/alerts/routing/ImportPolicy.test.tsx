/** YAML on the Routing page (#764 §4.7): an import shows what it changes before it is saved. */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type PolicyTree } from '../../../api/types';
import { point } from '../../../test/contactsKit';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import {
  answerOf,
  comeBack,
  matcher,
  moved,
  openRouting,
  POINTS,
  route,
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
  vi.restoreAllMocks();
});

const [pay, search] = TREE.routes ?? [];
/** One route added, one changed, one removed; the root and the mutes too. */
const NEXT: PolicyTree = {
  groupBy: ['alertname'],
  receiver: 'payments',
  routes: [{ ...pay, receiver: 'search' }, { ...search }, route('fresh', { receiver: 'ops' })],
  inhibitRules: [{ name: 'quiet', sourceMatchers: [matcher('a', 'b')] }],
};
const row = (n: string) =>
  screen.findByRole('button', { name: new RegExp(`^Route ${n.replace('.', '\\.')}:`) });
const panel = () => document.querySelector('[data-panel]') as HTMLElement;
const text = () => document.querySelector('[data-panel]')?.textContent ?? '';
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

async function choose(s: RoutingKit, doc: unknown = NEXT, name = 'routing.yaml'): Promise<void> {
  await row('1');
  expect(screen.queryByRole('button', { name: 'Import' })).toBeTruthy();
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  const body = typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2);
  await s.user.upload(input as HTMLInputElement, new File([body], name));
}
const settled = () =>
  waitFor(
    () => {
      expect(document.querySelector('[data-impact]')?.getAttribute('aria-busy')).toBe('false');
    },
    { timeout: 3000 },
  );

describe('import (#764 §4.7)', () => {
  it('shows all it changes, then saves exactly that', async () => {
    const s = await openRouting();
    s.routing.answer = (req) =>
      req.policy === undefined
        ? {}
        : answerOf([moved('Checkout errors', [to('ops')], [to('payments')])]);
    const put = vi.spyOn(s.api, 'savePolicy');
    await choose(s, { ...NEXT, global: { x: 1 }, templates: ['t'] });
    await settled();
    expect(text()).toContain('Replaces the whole routing with routing.yaml.');
    expect(text()).toContain('Routes: 1 added, 1 removed, 1 changed');
    expect(text()).toContain('Muting between alerts: 1 added, 0 removed, 0 changed');
    expect(text()).toContain(
      'Alerts that match no route will go to payments-oncall, chosen here. Now: Ops webhook, the default contact point.',
    );
    expect(text()).toContain('Left out: global, templates');
    await waitFor(() => {
      expect(text()).toContain('1 rule will moveCheckout errorsOps webhook → payments-oncall');
    });
    // The page is as it will be, and nothing else can be started.
    expect((await row('3')).textContent).toBe('team is fresh');
    expect(button('Add route').disabled).toBe(true);
    expect(put).not.toHaveBeenCalled();
    const file = vi.spyOn(s.api, 'importPolicy');
    await s.user.click(button('Replace routing'));
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]?.[0]).toBe('8');
    expect(put.mock.calls[0]?.[1]).toMatchObject({ receiver: 'payments', routes: [{}, {}, {}] });
    expect(file).not.toHaveBeenCalled();
    expect(s.routing.get().policy.routes).toHaveLength(3);
    expect(panel()).toBeNull();
  });

  describe('where alerts that match no route go (review r1 #2)', () => {
    const OTHER = /are grouped or timed changes/;
    it('says nothing more of it when only the mutes change', async () => {
      const s = await openRouting();
      await choose(s, { ...TREE, inhibitRules: NEXT.inhibitRules });
      await settled();
      expect(text()).toContain('Muting between alerts: 1 added');
      expect(text()).toContain('still go to Ops webhook, the default contact point.');
      expect(text()).not.toMatch(OTHER);
      expect(text()).toContain('Routes: 0 added, 0 removed, 0 changed');
    });

    it.each([
      ['in another order', ['two', 'one'], true],
      ['one more before the same', ['three', 'one', 'two'], false],
    ])('says when the muting rules are in another order: %s', async (_, now, isMoved) => {
      const mutes = (names: string[]) =>
        names.map((name) => ({ name, sourceMatchers: [matcher('a', name)] }));
      const ORDER = 'The rules of muting between alerts are in another order';
      const s = await openRouting({ ...TREE, inhibitRules: mutes(['one', 'two']) });
      await choose(s, { ...TREE, inhibitRules: mutes(now) });
      await settled();
      expect(text().includes(ORDER)).toBe(isMoved);
      expect(text().includes('Muting between alerts: 1 added')).toBe(!isMoved);
      expect(text()).not.toContain('tried in another order');
    });

    it('tells two contact points of one name apart', async () => {
      const twins = [...POINTS, point({ uid: 'ops-2', name: 'payments-oncall' })];
      const s = await openRouting({ ...TREE, receiver: 'payments' }, undefined, undefined, twins);
      await choose(s, { ...TREE, receiver: 'ops-2' });
      await settled();
      expect(text()).toContain(
        'will go to payments-oncall (ops-2), chosen here. Now: payments-oncall (payments), chosen here.',
      );
    });

    it('says both when both change', async () => {
      const s = await openRouting();
      await choose(s, { ...TREE, receiver: 'payments', groupBy: [] });
      await settled();
      expect(text()).toContain('will go to payments-oncall, chosen here');
      expect(text()).toMatch(OTHER);
      await s.user.click(within(panel()).getByRole('button', { name: 'Cancel' }));
      await choose(s, { ...TREE, groupWait: '1m' });
      await settled();
      expect(text()).toContain('still go to Ops webhook');
      expect(text()).toMatch(OTHER);
    });
  });

  it('refused after it was read: says so at once, where, and what to do (review r1 #7)', async () => {
    const s = await openRouting();
    await choose(s);
    await settled();
    vi.spyOn(s.api, 'routingDestinations').mockRejectedValue(
      new ApiError('invalid', 'm', {
        fields: [
          { pointer: '/policy/routes/2/receiver', messageKey: 'policy.receiver.unknown' },
          { pointer: '/policy/receiver', messageKey: 'policy.receiver.unknown' },
        ],
      }),
    );
    comeBack();
    expect(await screen.findByText(/Correct routing\.yaml and import it again/)).toBeTruthy();
    expect(text()).toContain('Route 3: This contact point was deleted');
    expect(text()).toContain(
      'Alerts that match no route below go to: This contact point was deleted',
    );
    expect(text()).not.toContain('Complete the fields');
    expect(button('Replace routing').disabled).toBe(true);
    expect(within(panel()).queryByRole('button', { name: /was deleted/ })).toBeNull();
  });

  it('a file that cannot be read says so (review r1 #8)', async () => {
    const s = await openRouting();
    vi.spyOn(FileReader.prototype, 'readAsText').mockImplementation(function (this: FileReader) {
      this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>);
    });
    await choose(s, NEXT, 'gone.yaml');
    expect(await screen.findByText('gone.yaml could not be read.')).toBeTruthy();
    expect(panel()).toBeNull();
  });

  it('says that the root stays', async () => {
    const s = await openRouting();
    await choose(s, { ...TREE, routes: [route('fresh')] });
    await settled();
    expect(text()).toContain('Alerts that match no route still go to Ops webhook, the default');
  });

  it('saves nothing when it changes nothing', async () => {
    const s = await openRouting();
    const put = vi.spyOn(s.api, 'savePolicy');
    await choose(s, s.routing.export());
    expect(await screen.findByText(/already like this\. Nothing was saved/)).toBeTruthy();
    expect(panel()).toBeNull();
    expect(put).not.toHaveBeenCalled();
  });

  it('a refused file has each error with its line; another file can follow', async () => {
    const s = await openRouting();
    await choose(s, { routes: [route('x', { receiver: 'nobody' })] }, 'bad.yaml');
    await waitFor(() => {
      expect(text()).toContain('bad.yaml cannot be imported');
    });
    expect(text()).toMatch(/Line \d+, Route 1: No contact point has this uid or name\./);
    expect(within(panel()).queryByRole('button', { name: 'Replace routing' })).toBeNull();
    expect(within(panel()).queryByRole('button', { name: 'Retry' })).toBeNull();
    await choose(s, 'not json');
    await waitFor(() => {
      expect(text()).toMatch(/Line 1: Not a YAML document/);
    });
    await s.user.click(within(panel()).getByRole('button', { name: 'Close' }));
    expect(panel()).toBeNull();
    expect(button('Add route').disabled).toBe(false);
  });

  it('takes no file over 1 MB', async () => {
    const s = await openRouting();
    const ask = vi.spyOn(s.api, 'importPolicy');
    await choose(s, 'x'.repeat(1024 * 1024 + 1), 'big.yaml');
    expect(await screen.findByText('big.yaml is larger than 1 MB.')).toBeTruthy();
    expect(ask).not.toHaveBeenCalled();
    expect(panel()).toBeNull();
  });

  it('could not be checked: nothing is claimed, and Retry takes the same file', async () => {
    const s = await openRouting();
    vi.spyOn(s.api, 'importPolicy').mockRejectedValueOnce(new ApiError('unavailable', 'down'));
    await choose(s);
    await waitFor(() => {
      expect(text()).toContain('Could not check');
    });
    expect(text()).not.toMatch(/added|Replaces/);
    await s.user.click(within(panel()).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(text()).toContain('Routes: 1 added, 1 removed, 1 changed');
    });
  });

  it('Cancel puts the page back', async () => {
    const s = await openRouting();
    await choose(s);
    await settled();
    await s.user.click(within(panel()).getByRole('button', { name: 'Cancel' }));
    expect(panel()).toBeNull();
    expect((await row('3')).textContent).toBe('team is infra');
  });

  it('asks before leaving with it', async () => {
    const s = await openRouting();
    await choose(s);
    await settled();
    await s.user.click(screen.getByRole('link', { name: 'Rules' }));
    expect(await screen.findByText('Your change to the routing is not saved.')).toBeTruthy();
  });
});

describe('import, and what happens meanwhile (#764 part B)', () => {
  const theirs: PolicyTree = { ...TREE, routes: [...(TREE.routes ?? []), route('theirs')] };

  it.each(['on Save', 'on a return to the tab'])(
    'someone else saved: found %s, it is worked out again and not saved',
    async (when) => {
      const s = await openRouting();
      const put = vi.spyOn(s.api, 'savePolicy');
      await choose(s);
      await settled();
      s.routing.reset(theirs, 9, 'Ada');
      if (when === 'on Save') await s.user.click(button('Replace routing'));
      else comeBack();
      expect(
        await screen.findByText(/Ada saved v9 meanwhile\. This is what the import/),
      ).toBeTruthy();
      await waitFor(() => {
        expect(text()).toContain('Routes: 1 added, 2 removed, 1 changed');
      });
      await settled();
      await act(() => new Promise((r) => setTimeout(r, 600)));
      expect(s.routing.get().version).toBe(9);
      expect(screen.queryByRole('dialog')).toBeNull();
      await s.user.click(button('Replace routing'));
      expect(await screen.findByText('Saved as v10')).toBeTruthy();
      expect(put.mock.calls.at(-1)?.[0]).toBe('9');
    },
  );

  it('a return keeps it, asks only what it moves again, and does not convert the file again', async () => {
    const s = await openRouting();
    await choose(s);
    await settled();
    const file = vi.spyOn(s.api, 'importPolicy');
    s.routing.answer = (req) =>
      req.policy === undefined ? {} : answerOf([moved('Fresh', [to('ops')], [to('payments')])]);
    comeBack();
    await waitFor(() => {
      expect(text()).toContain('1 rule will moveFresh');
    });
    expect(text()).toContain('Routes: 1 added, 1 removed, 1 changed');
    expect(file).not.toHaveBeenCalled();
  });

  it('a lost answer: found when it landed, kept when it did not', async () => {
    const s = await openRouting();
    const save = s.api.savePolicy.bind(s.api);
    const put = vi.spyOn(s.api, 'savePolicy');
    put.mockRejectedValueOnce(new ApiError('network', 'lost'));
    await choose(s);
    await settled();
    await s.user.click(button('Replace routing'));
    expect(await screen.findByText(/The server did not answer/)).toBeTruthy();
    put.mockImplementationOnce(async (...a) => {
      await save(...a);
      throw new ApiError('network', 'lost');
    });
    await s.user.click(button('Replace routing'));
    expect(await screen.findByText('Saved as v9')).toBeTruthy();
    expect(put).toHaveBeenCalledTimes(2);
    expect(panel()).toBeNull();
  });
});

describe('export (#764 §4.7)', () => {
  it('downloads the policy stored, and says when it could not', async () => {
    const s = await openRouting();
    await row('1');
    const blobs: Blob[] = [];
    URL.createObjectURL = (b) => {
      blobs.push(b as Blob);
      return 'blob:x';
    };
    URL.revokeObjectURL = () => undefined;
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    expect(screen.queryByRole('button', { name: 'Export' })).toBeTruthy();
    await s.user.click(button('Export'));
    await waitFor(() => {
      expect(names).toEqual(['routing.yaml']);
    });
    expect(blobs[0]?.size).toBe(s.routing.export().length);
    vi.spyOn(s.api, 'exportPolicy').mockRejectedValueOnce(new ApiError('unavailable', 'down'));
    await s.user.click(button('Export'));
    expect(await screen.findByText('The routing could not be exported.')).toBeTruthy();
    // Never the open change: it is not what is stored.
    await s.user.click(button('Add route'));
    expect(button('Export').disabled).toBe(true);
  });
});
