/** Try it (#764 §4.6, ALR-072): an alert's way through the routes. */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertRuleSpec } from '../../../alerts/spec';
import { ApiError, type RoutingSimulation } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import {
  comeBack,
  openRouting,
  ROUTING,
  to,
  TREE,
  type RoutingKit,
} from '../../../test/routingKit';

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const pane = () => screen.findByRole('region', { name: 'Try it' });
const step = (
  at: number[],
  over: Partial<RoutingSimulation['trace'][number]> = {},
): RoutingSimulation['trace'][number] => ({
  routeId: at.join(),
  at,
  depth: at.length,
  evaluated: true,
  matched: false,
  continue: false,
  ...over,
});
const match = (
  at: number[],
  ref: string,
  over: Partial<RoutingSimulation['matches'][number]> = {},
): RoutingSimulation['matches'][number] => ({
  routeId: at.join(),
  at,
  routePath: [],
  name: '',
  receiver: { ref, uid: ref, name: ref, missing: false },
  groupBy: ['@incident'],
  groupLabels: {},
  groupKey: null,
  timings: { groupWaitMs: 10_000, groupIntervalMs: 300_000, repeatIntervalMs: 14_400_000 },
  ownerOfOrigin: false,
  ...over,
});

/** team=payments severity=SEV2 over TREE. */
const PAYMENTS: Partial<RoutingSimulation> = {
  matches: [match([0], 'payments')],
  trace: [
    step([], { matched: true }),
    step([0], { matched: true }),
    step([0, 0], { failed: { matcher: 'severity="SEV1"', value: 'SEV2' } }),
    step([1], { evaluated: false }),
    step([2], { evaluated: false }),
  ],
};

async function label(s: RoutingKit, n: number, name: string, value: string): Promise<void> {
  const p = within(await pane());
  await s.user.type(p.getByLabelText(`Label ${String(n)}`), name);
  await s.user.type(p.getByLabelText(`Value ${String(n)}`), value);
}

describe('try it (#764 §4.6)', () => {
  it('asks nothing without a label', async () => {
    const s = await openRouting();
    const ask = vi.spyOn(s.api, 'simulateRouting');
    expect((await pane()).textContent).toContain('Choose a rule, or type a label.');
    await s.user.type(within(await pane()).getByLabelText('Label 1'), 'team');
    await new Promise((r) => setTimeout(r, 400));
    expect(ask).not.toHaveBeenCalled();
  });

  it('shows each step, where it goes, and lights the way', async () => {
    const s = await openRouting();
    s.routing.trace = () => PAYMENTS;
    const ask = vi.spyOn(s.api, 'simulateRouting');
    await label(s, 1, 'team', 'payments');
    const p = await pane();
    await waitFor(() => {
      expect(p.textContent).toContain('Goes to→payments-oncall');
    });
    expect(ask.mock.calls.at(-1)?.[0]).toEqual({
      labels: { team: 'payments', alertstate: 'firing' },
      version: 'head',
    });
    expect(p.textContent).toContain('One message per incident · first after 10 s');
    const steps = within(p)
      .getAllByRole('listitem')
      .map((x) => x.textContent);
    expect(steps).toEqual([
      '1 team is paymentsmatched',
      '1.1 severity is SEV1needs severity is SEV1, has SEV2',
      '2 Searchnot tried: route 1 took the alert',
      '3 team is infranot tried: route 1 took the alert',
    ]);
    await waitFor(() => {
      const rows = [...document.querySelectorAll('ol [data-route]')];
      const lit = rows.map((x) => x.getAttribute('data-lit'));
      expect(lit).toEqual(['true', 'false', 'false', 'false']);
    });
  });

  it('says that a label the alert does not have is missing: none is assumed', async () => {
    const s = await openRouting();
    s.routing.trace = () => ({
      matches: [match([], '@default')],
      trace: [
        step([], { matched: true }),
        step([0, 0], { failed: { matcher: 'severity="SEV1"', value: null } }),
      ],
    });
    await label(s, 1, 'team', 'payments');
    const p = await pane();
    await waitFor(() => {
      expect(p.textContent).toContain('needs severity is SEV1, has none');
    });
    expect(p.textContent).toContain('matches no route');
  });

  it('says when nobody is reached, and what mutes it', async () => {
    const s = await openRouting();
    s.routing.trace = () => ({
      matches: [match([0, 0], 'pager'), match([], '@default')],
      inhibition: {
        scope: 'readable',
        inhibitedBy: { id: 'i', name: 'quiet nights', source: {} },
        rules: [],
      },
    });
    await label(s, 1, 'team', 'payments');
    const p = await pane();
    await waitFor(() => {
      expect(p.textContent).toContain('Reaches nobody: Pager has no enabled integration');
    });
    expect(p.textContent).toContain('Ops webhook');
    expect(p.textContent).toContain('Muted now by quiet nights');
    expect(p.textContent).toContain('Checked only against alerts you can read.');
  });

  /** A rule whose query sets `region` and whose state decides too. */
  async function withRule(url?: string, notify = true) {
    let uid = '';
    const s = await openRouting(TREE, url ?? ROUTING, (r, api) => {
      vi.spyOn(api, 'getAlertRule').mockImplementation((id) => {
        uid = id;
        const labels = { team: 'payments' };
        const spec = { title: 'Checkout errors', severity: 'SEV2', labels, notify };
        return Promise.resolve({ uid: id, spec: spec as unknown as AlertRuleSpec } as Awaited<
          ReturnType<typeof api.getAlertRule>
        >);
      });
      r.answer = (req) =>
        req.rule === undefined
          ? {}
          : {
              rules: [
                {
                  uid: 'r1',
                  title: 'Checkout errors',
                  labels: { alertname: 'Checkout errors', alertstate: 'firing', team: 'payments' },
                  depends: ['pulsus_state', 'region'],
                  now: [to('payments')],
                },
              ],
            };
      r.trace = () => PAYMENTS;
    });
    return { ...s, asked: () => uid };
  }

  it('fills in a rule from a link, with an empty label for what its query sets', async () => {
    const s = await withRule(`${ROUTING}?rule=r1`);
    const ask = vi.spyOn(s.api, 'simulateRouting');
    const p = within(await pane());
    await waitFor(() => {
      expect(p.getByLabelText<HTMLInputElement>('Label 4').value).toBe('region');
    });
    expect(s.asked()).toBe('r1');
    expect(p.getByLabelText<HTMLInputElement>('Rule').value).toBe('Checkout errors');
    expect(p.getByLabelText<HTMLInputElement>('Value 4').placeholder).toBe('set by the query');
    expect(p.getByLabelText<HTMLInputElement>('Label 3').value).toBe('pulsus_state');
    expect(p.getByLabelText<HTMLInputElement>('Value 3').value).toBe('firing');
    await waitFor(() => {
      expect(ask).toHaveBeenCalled();
    });
    // An empty label is not sent: it is missing, as on an alert without it.
    expect(ask.mock.calls[0]?.[0].labels).toEqual({
      alertname: 'Checkout errors',
      team: 'payments',
      pulsus_state: 'firing',
      alertstate: 'firing',
    });
  });

  it('chooses a rule from the list', async () => {
    const s = await withRule();
    const p = within(await pane());
    vi.spyOn(s.api, 'listAlertRules').mockResolvedValue({
      items: [{ uid: 'r9', title: 'Checkout errors' }],
      nextCursor: null,
      facets: { linked: 0, standalone: 1 },
    } as unknown as Awaited<ReturnType<typeof s.api.listAlertRules>>);
    await s.user.type(p.getByLabelText('Rule'), 'check');
    await s.user.click(await screen.findByRole('option', { name: 'Checkout errors' }));
    await waitFor(() => {
      expect(p.getByLabelText<HTMLInputElement>('Label 2').value).toBe('team');
    });
    expect(s.asked()).toBe('r9');
  });

  it('answers with the pending change, and for a version not in use yet says so', async () => {
    const s = await openRouting(TREE, ROUTING, (r) => {
      r.lag = 7;
      r.trace = () => PAYMENTS;
    });
    await label(s, 1, 'team', 'payments');
    const p = await pane();
    await waitFor(() => {
      expect(p.textContent).toContain('Answers for v8, not in use yet.');
    });
    const ask = vi.spyOn(s.api, 'simulateRouting');
    await s.user.click(screen.getByRole('button', { name: 'Add route' }));
    const form = document.querySelector('[data-panel]') as HTMLElement;
    await s.user.type(within(form).getByLabelText('Label 1'), 'team');
    await waitFor(() => {
      expect(p.textContent).toContain('Answers with your change.');
    });
    expect(ask.mock.calls.at(-1)?.[0].version).toBeUndefined();
    expect(ask.mock.calls.at(-1)?.[0].policy?.routes).toHaveLength(4);
  });

  it('sends 64 labels at most', async () => {
    const labels = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`l${String(i)}`, 'x']));
    const s = await withRule();
    s.routing.answer = () => ({
      rules: [{ uid: 'r1', title: 'Many', labels, depends: [], now: [to('ops')] }],
    });
    const ask = vi.spyOn(s.api, 'simulateRouting');
    vi.spyOn(s.api, 'listAlertRules').mockResolvedValue({
      items: [{ uid: 'r1', title: 'Many' }],
    } as unknown as Awaited<ReturnType<typeof s.api.listAlertRules>>);
    await s.user.type(within(await pane()).getByLabelText('Rule'), 'man');
    await s.user.click(await screen.findByRole('option', { name: 'Many' }));
    await waitFor(() => {
      expect(ask).toHaveBeenCalled();
    });
    expect(Object.keys(ask.mock.calls[0]?.[0].labels ?? {})).toHaveLength(64);
  });

  it('says so when it could not check, and asks again', async () => {
    const s = await openRouting();
    vi.spyOn(s.api, 'simulateRouting').mockRejectedValueOnce(new Error('down'));
    await label(s, 1, 'team', 'a');
    const p = within(await pane());
    expect(await p.findByText('Could not check')).toBeTruthy();
    await s.user.click(p.getByRole('button', { name: 'Retry' }));
    expect(await p.findByText('Goes to')).toBeTruthy();
  });

  it('draws no answer to an earlier question after a failure (review r1 #4)', async () => {
    const s = await openRouting();
    s.routing.trace = () => PAYMENTS;
    await label(s, 1, 'team', 'payments');
    const p = await pane();
    await waitFor(() => {
      expect(p.textContent).toContain('Goes to');
    });
    vi.spyOn(s.api, 'simulateRouting').mockRejectedValue(new Error('down'));
    await s.user.type(within(p).getByLabelText('Value 1'), '2');
    // Until then the last answer is marked as the last one.
    expect(within(p).getByText('Updating…')).toBeTruthy();
    expect(await within(p).findByText('Could not check')).toBeTruthy();
    expect(p.textContent).not.toMatch(/Goes to|matched|payments-oncall/);
    await waitFor(() => {
      expect(document.querySelector('[data-lit]')).toBeNull();
    });
  });

  it('waits for an unfinished form, and still looks a rule up', async () => {
    const s = await withRule();
    await label(s, 1, 'team', 'payments');
    await s.user.click(screen.getByRole('button', { name: 'Add route' }));
    const p = await pane();
    expect(await within(p).findByText(/Complete the form/)).toBeTruthy();
    expect(within(p).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(p.textContent).not.toContain('Goes to');
    vi.spyOn(s.api, 'listAlertRules').mockResolvedValue({
      items: [{ uid: 'r9', title: 'Checkout errors' }],
    } as unknown as Awaited<ReturnType<typeof s.api.listAlertRules>>);
    await s.user.type(within(p).getByLabelText('Rule'), 'check');
    await s.user.click(await screen.findByRole('option', { name: 'Checkout errors' }));
    await waitFor(() => {
      expect(within(p).getByLabelText<HTMLInputElement>('Label 2').value).toBe('team');
    });
  });

  it('says that a rule with notifications off sends nothing (review r1 #10)', async () => {
    await withRule(`${ROUTING}?rule=r1`, false);
    expect(
      await within(await pane()).findByText(/This rule does not send notifications/),
    ).toBeTruthy();
  });

  it('says which label the answer goes without (review r1 #11)', async () => {
    const s = await withRule(`${ROUTING}?rule=r1`);
    const p = await pane();
    expect(await within(p).findByText(/This is for an alert without region/)).toBeTruthy();
    await s.user.type(within(p).getByLabelText('Value 4'), 'eu');
    await waitFor(() => {
      expect(within(p).queryByText(/for an alert without/)).toBeNull();
    });
  });

  it('lights the alerts that match no route only when this one is (review r1 #12)', async () => {
    const s = await openRouting();
    s.routing.trace = () => PAYMENTS;
    await label(s, 1, 'team', 'payments');
    const lit = () => document.querySelector('[data-route=""]')?.getAttribute('data-lit');
    await waitFor(() => {
      expect(lit()).toBe('false');
    });
    s.routing.trace = () => ({
      matches: [match([], '@default')],
      trace: [step([], { matched: true })],
    });
    await s.user.type(within(await pane()).getByLabelText('Value 1'), '2');
    await waitFor(() => {
      expect(lit()).toBe('true');
    });
  });

  it('says when the rules could not be read', async () => {
    const s = await openRouting(TREE, ROUTING, (_, api) => {
      vi.spyOn(api, 'listAlertRules').mockRejectedValueOnce(new Error('down'));
    });
    const p = within(await pane());
    expect(await p.findByText('The rules could not be loaded.')).toBeTruthy();
    await s.user.click(p.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(p.queryByText('The rules could not be loaded.')).toBeNull();
    });
  });

  it('shows nothing of the rule before while, or after, another could not be read', async () => {
    const s = await withRule(`${ROUTING}?rule=r1`);
    const p = await pane();
    await waitFor(() => {
      expect(p.textContent).toContain('Goes to');
    });
    vi.spyOn(s.api, 'getAlertRule').mockRejectedValue(new Error('down'));
    vi.spyOn(s.api, 'listAlertRules').mockResolvedValue({
      items: [{ uid: 'r2', title: 'Queue depth' }],
    } as unknown as Awaited<ReturnType<typeof s.api.listAlertRules>>);
    await s.user.clear(within(p).getByLabelText('Rule'));
    await s.user.type(within(p).getByLabelText('Rule'), 'queue');
    await s.user.click(await screen.findByRole('option', { name: 'Queue depth' }));
    expect(await within(p).findByText('Could not check')).toBeTruthy();
    expect(p.textContent).not.toContain('Goes to');
    expect(within(p).getByLabelText<HTMLInputElement>('Label 1').value).toBe('');
  });

  /** Only the open change routes on `region`, which the rule's query sets. */
  async function regional() {
    const s = await withRule(`${ROUTING}?rule=r1`);
    s.routing.answer = (req) =>
      req.rule === undefined
        ? {}
        : {
            rules: [
              {
                uid: 'r1',
                title: 'Checkout errors',
                labels: { alertname: 'Checkout errors', team: 'payments' },
                depends: req.policy === undefined ? [] : ['region'],
                now: [to('payments')],
              },
            ],
          };
    return s;
  }
  const names = async () =>
    within(await pane())
      .getAllByLabelText<HTMLInputElement>(/^Label /)
      .map((x) => x.value);
  const form = () => within(document.querySelector('[data-panel]') as HTMLElement);

  it('asks for the labels the open change routes on too (review r2 #2)', async () => {
    const s = await regional();
    await waitFor(async () => {
      expect(await names()).toEqual(['alertname', 'team']);
    });
    await s.user.click(screen.getByRole('button', { name: 'Add route' }));
    await s.user.type(form().getByLabelText('Label 1'), 'region');
    await s.user.type(form().getByLabelText('Value 1'), 'eu');
    await waitFor(async () => {
      expect(await names()).toEqual(['alertname', 'team', 'region']);
    });
    expect(await within(await pane()).findByText(/for an alert without region/)).toBeTruthy();
    // The change is dropped, and its label with it.
    await s.user.click(form().getByRole('button', { name: 'Cancel' }));
    await waitFor(async () => {
      expect(await names()).toEqual(['alertname', 'team']);
    });
  });

  it('says that an unfinished change is not in them, until it is (review r2 #2)', async () => {
    const s = await regional();
    await waitFor(async () => {
      expect(await names()).toEqual(['alertname', 'team']);
    });
    await s.user.click(screen.getByRole('button', { name: 'Add route' }));
    const p = within(await pane());
    expect(await p.findByText(/open change may need more labels/)).toBeTruthy();
    expect(await names()).toEqual(['alertname', 'team']);
    await s.user.type(form().getByLabelText('Label 1'), 'region');
    await waitFor(() => {
      expect(p.queryByText(/open change may need more labels/)).toBeNull();
    });
    expect(await names()).toEqual(['alertname', 'team', 'region']);
  });

  it('labels typed after a rule could not be read are answered as such (review r2 #7)', async () => {
    const s = await openRouting(TREE, `${ROUTING}?rule=r1`, (_, api) => {
      vi.spyOn(api, 'getAlertRule').mockRejectedValue(new Error('down'));
    });
    s.routing.trace = () => PAYMENTS;
    const p = within(await pane());
    expect(await p.findByText('Could not check')).toBeTruthy();
    await label(s, 1, 'team', 'payments');
    expect(await p.findByText('Goes to')).toBeTruthy();
    expect(p.queryByText('Could not check')).toBeNull();
    expect(p.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('another rule’s name does not stand under the failure of the last one', async () => {
    const s = await openRouting(TREE, `${ROUTING}?rule=r1`, (_, api) => {
      vi.spyOn(api, 'getAlertRule').mockRejectedValue(new Error('down'));
    });
    const p = within(await pane());
    expect(await p.findByText('Could not check')).toBeTruthy();
    await s.user.type(p.getByLabelText('Rule'), 'q');
    expect(p.queryByText('Could not check')).toBeNull();
  });

  describe('back from another tab (review r3 #4, #5)', () => {
    /** A rule whose labels and query's labels change elsewhere. */
    async function changing() {
      const now = {
        title: 'Checkout errors',
        notify: true,
        labels: { team: 'payments' } as Record<string, string>,
        depends: ['region'],
        down: false,
      };
      const s = await openRouting(TREE, `${ROUTING}?rule=r1`, (r, api) => {
        vi.spyOn(api, 'getAlertRule').mockImplementation((uid) => {
          const { title, labels, notify } = now;
          return now.down
            ? Promise.reject(new Error('down'))
            : Promise.resolve({
                uid,
                spec: { title, severity: 'SEV2', labels, notify },
              } as unknown as Awaited<ReturnType<typeof api.getAlertRule>>);
        });
        r.answer = (req) =>
          req.rule === undefined
            ? {}
            : {
                rules: [
                  {
                    uid: 'r1',
                    title: req.rule.title,
                    labels: { ...req.rule.labels, alertstate: 'firing' },
                    depends: now.depends,
                    now: [to('payments')],
                  },
                ],
              };
        r.trace = () => PAYMENTS;
      });
      await waitFor(async () => {
        expect(await names()).toEqual(['team', 'region']);
      });
      return { ...s, now };
    }
    /** Coming back, with the rule's labels asked for again. */
    async function back(s: RoutingKit): Promise<void> {
      const ask = vi.spyOn(s.api, 'routingDestinations');
      comeBack();
      await waitFor(() => {
        expect(ask.mock.calls.some(([r]) => r.rule !== undefined)).toBe(true);
      });
      await waitFor(async () => {
        expect((await pane()).querySelector('[aria-busy="true"]')).toBeNull();
      });
    }

    it('leaves the rows, and the cursor, where they are', async () => {
      const s = await changing();
      const p = within(await pane());
      await s.user.click(p.getByRole('button', { name: 'Add label' }));
      await label(s, 3, 'zone', 'a');
      await s.user.click(p.getByLabelText('Value 2'));
      await back(s);
      await s.user.keyboard('eu');
      expect(await names()).toEqual(['team', 'region', 'zone']);
      expect(p.getByLabelText<HTMLInputElement>('Value 2').value).toBe('eu');
      expect(p.getByLabelText<HTMLInputElement>('Value 3').value).toBe('a');
      // A row above that is no longer needed goes; the cursor stays in its field.
      s.now.labels = {};
      await s.user.click(p.getByLabelText('Value 3'));
      await back(s);
      await waitFor(async () => {
        expect(await names()).toEqual(['region', 'zone']);
      });
      await s.user.keyboard('b');
      expect(p.getByLabelText<HTMLInputElement>('Value 2').value).toBe('ab');
    });

    it('a removed row stays removed, and a new one is added', async () => {
      const s = await changing();
      const p = within(await pane());
      await s.user.click(p.getByRole('button', { name: 'Remove label 2' }));
      await back(s);
      expect(await names()).toEqual(['team']);
      s.now.depends = ['region', 'zone'];
      await back(s);
      expect(await names()).toEqual(['team', 'zone']);
    });

    it('reads the rule again: what the user typed stays', async () => {
      const s = await changing();
      const p = within(await pane());
      await s.user.type(p.getByLabelText('Value 2'), 'eu');
      s.now.labels = { team: 'db' };
      s.now.title = 'Checkout failures';
      s.now.notify = false;
      await back(s);
      expect(await names()).toEqual(['team', 'region']);
      expect(p.getByLabelText<HTMLInputElement>('Value 1').value).toBe('db');
      expect(p.getByLabelText<HTMLInputElement>('Value 2').value).toBe('eu');
      expect(p.getByLabelText<HTMLInputElement>('Rule').value).toBe('Checkout failures');
      expect(await p.findByText(/This rule does not send notifications/)).toBeTruthy();
    });

    it('says that the rule is gone, answers for its labels, and typing leaves it (review r4 #2)', async () => {
      const s = await changing();
      const p = within(await pane());
      vi.spyOn(s.api, 'getAlertRule').mockRejectedValue(new ApiError('notFound', 'gone'));
      comeBack();
      expect(await p.findByText(/This rule was deleted, or you cannot read it/)).toBeTruthy();
      expect(p.queryByText('Could not check')).toBeNull();
      expect(await names()).toEqual(['team', 'region']);
      // With a change open there is still an answer.
      await s.user.click(screen.getByRole('button', { name: 'Add route' }));
      await s.user.type(form().getByLabelText('Label 1'), 'zone');
      expect(await p.findByText('Answers with your change.')).toBeTruthy();
      expect(await p.findByText(/This rule was deleted/)).toBeTruthy();
      await s.user.type(p.getByLabelText('Value 2'), 'eu');
      expect(p.queryByText(/This rule was deleted/)).toBeNull();
      expect(await p.findByText('Goes to')).toBeTruthy();
    });

    it('a row the user renamed shares no key with a new one (review r4 #5)', async () => {
      const s = await changing();
      const p = within(await pane());
      const said = vi.spyOn(console, 'error');
      await s.user.type(p.getByLabelText('Label 2'), '2');
      s.now.depends = [];
      await back(s);
      s.now.depends = ['region'];
      await back(s);
      expect(await names()).toEqual(['team', 'region2', 'region']);
      expect(said.mock.calls.filter(([m]) => String(m).includes('same key'))).toEqual([]);
    });

    it('keeps the answer when the rule, or the way, cannot be read again', async () => {
      const s = await changing();
      const p = within(await pane());
      expect(await p.findByText('Goes to')).toBeTruthy();
      s.now.down = true;
      vi.spyOn(s.api, 'simulateRouting').mockRejectedValueOnce(new Error('down'));
      comeBack();
      expect(await p.findByText('Could not check')).toBeTruthy();
      expect(p.getByText('Goes to')).toBeTruthy();
      expect(await names()).toEqual(['team', 'region']);
      s.now.down = false;
      await s.user.click(p.getByRole('button', { name: 'Retry' }));
      await waitFor(() => {
        expect(p.queryByText('Could not check')).toBeNull();
      });
      expect(p.getByText('Goes to')).toBeTruthy();
    });
  });

  it('text typed while a picked rule loads stays (review r4 #3)', async () => {
    const s = await withRule();
    const p = within(await pane());
    let arrive: () => void = () => undefined;
    const held = new Promise<void>((r) => (arrive = r));
    const read = vi.spyOn(s.api, 'getAlertRule');
    const get = read.getMockImplementation();
    read.mockImplementation(async (uid) => {
      await held;
      return (get as (uid: string) => ReturnType<typeof s.api.getAlertRule>)(uid);
    });
    vi.spyOn(s.api, 'listAlertRules').mockResolvedValue({
      items: [{ uid: 'r9', title: 'Checkout errors' }],
    } as unknown as Awaited<ReturnType<typeof s.api.listAlertRules>>);
    const text = p.getByLabelText<HTMLInputElement>('Rule');
    await s.user.type(text, 'check');
    await s.user.click(await screen.findByRole('option', { name: 'Checkout errors' }));
    await s.user.clear(text);
    await s.user.type(text, 'Paym');
    arrive();
    await waitFor(async () => {
      expect(await names()).toContain('region');
    });
    expect(text.value).toBe('Paym');
  });

  it('a rule picked again after a failure starts clean (review r4 #4)', async () => {
    const s = await withRule();
    const p = within(await pane());
    vi.spyOn(s.api, 'getAlertRule').mockRejectedValueOnce(new Error('down'));
    vi.spyOn(s.api, 'listAlertRules').mockResolvedValue({
      items: [{ uid: 'r9', title: 'Checkout errors' }],
    } as unknown as Awaited<ReturnType<typeof s.api.listAlertRules>>);
    const text = p.getByLabelText<HTMLInputElement>('Rule');
    const pick = async () => {
      await s.user.clear(text);
      await s.user.type(text, 'check');
      await s.user.click(await screen.findByRole('option', { name: 'Checkout errors' }));
    };
    await pick();
    expect(await p.findByText('Could not check')).toBeTruthy();
    await pick();
    expect(p.queryByText('Could not check')).toBeNull();
    await waitFor(async () => {
      expect(await names()).toContain('region');
    });
  });
});
