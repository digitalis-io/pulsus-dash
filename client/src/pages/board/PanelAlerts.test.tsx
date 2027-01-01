/**
 * The panel's linked rules (ALR-091, ALR-094; #526 §4.4): the header badge, the menu's "Alerts (n)"
 * and the list with each rule's state, title, severity, condition chip and link state, its actions
 * (Edit, Open rule, Re-sync… when drifted, Detach, History, and Silence not yet), and nothing left
 * once a read fails (fail closed).
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  ForbiddenError,
  RuleConflictError,
  RuleManagedError,
  type AlertRule,
} from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { openBoard, openMenu, ready, type Board } from '../../test/boardPanelKit';
import { panel, panelOf } from '../../test/boardTestKit';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { focusBack, focusIn } from '../../test/focusIn';
import { boardOverlays, overlayRule } from '../../test/overlayFixtures';
import { BoardAlertsContext, NO_BOARD_ALERTS, type PanelRule } from '../../alerts/boardAlerts';
import { AlertRuleRows, PanelAlertsTool } from './PanelAlerts';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
});

afterEach(() => {
  uninstallIntersectionObserver();
});

const FIRING = overlayRule({
  uid: 'r-1',
  title: 'checkout p99',
  state: 'firing',
  severity: 'SEV2',
});
const DRIFTED = overlayRule({
  uid: 'r-2',
  title: 'checkout errors',
  severity: 'SEV3',
  panels: [{ panel: 'p-1', refs: ['A'], link: { state: 'drifted', drift: 'panel' } }],
});
const CHANGE = overlayRule({
  uid: 'r-3',
  title: 'traffic drop',
  condition: { type: 'change', ref: 'A', op: 'decrease', by: 10, byMode: 'percent', over: '15m' },
  panels: [{ panel: 'p-2', refs: ['A'], link: { state: 'unverified' } }],
});
const NODATA = overlayRule({
  uid: 'r-4',
  title: 'heartbeat',
  kind: 'absence',
  for: '0',
  condition: { type: 'noData', ref: 'A', over: '10m' },
  panels: [{ panel: 'p-2', refs: ['A'], link: { state: 'inSync' } }],
});

function open(): Board {
  const t = openBoard([
    panel('p-1', 'Latency', 'up', 'line'),
    panel('p-2', 'Traffic', 'up', 'line'),
  ]);
  vi.spyOn(t.api, 'getBoardAlertOverlays').mockResolvedValue(
    boardOverlays([FIRING, DRIFTED, CHANGE, NODATA]),
  );
  return t;
}

const badgeOf = (title: string) =>
  within(panelOf(title)).queryByRole('button', { name: /^Alerts: / });

/**
 * Escape closes the rules list. A detach disables and then removes the button that had the focus,
 * and the list's focus scope takes the focus back a frame later: until then it is on the body,
 * where Escape closes nothing (#774). So wait for the focus first.
 */
async function escapeList(t: Board): Promise<void> {
  await focusIn(() => screen.getByRole('dialog', { name: 'Alerts: Latency' }));
  await t.user.keyboard('{Escape}');
  await waitFor(() => {
    expect(screen.queryByRole('dialog', { name: 'Alerts: Latency' })).toBeNull();
  });
  await focusBack();
}

describe('panel alerts', () => {
  it('badge, menu entry and list with the same rows', async () => {
    const t = open();
    await ready('Latency', 'Traffic');
    const badge = await waitFor(() => {
      const b = badgeOf('Latency');
      if (b === null) throw new Error('no badge');
      return b;
    });
    expect(badge).toHaveAccessibleName('Alerts: Firing, 2 rules, query changed');
    expect(badge).toHaveTextContent('● Firing 2');
    expect(badge).toHaveTextContent('≠');
    expect(badge).toHaveAttribute('data-health', 'degraded');
    expect(badgeOf('Traffic')).toHaveTextContent('○ Normal 2');

    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: 'Alerts (2)' }));
    const list = await screen.findByRole('dialog', { name: 'Alerts: Latency' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows.map((r) => r.getAttribute('data-alert-rule'))).toEqual(['r-1', 'r-2']);
    const [first, second] = rows as [HTMLElement, HTMLElement];
    expect(first).toHaveTextContent('● Firing');
    expect(first).toHaveTextContent('checkout p99');
    expect(first).toHaveTextContent('SEV2');
    expect(first).toHaveTextContent('⚠ SEV2 > 1.5 · 5m');
    expect(first).toHaveTextContent('In sync');
    expect(within(first).getByRole('link', { name: 'Open rule' })).toHaveAttribute(
      'href',
      '/t/demo/alerts/rules/r-1',
    );
    // Edit opens the rule in the panel's alert window (#527 §4.1).
    expect(within(first).getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(within(first).queryByRole('button', { name: 'Re-sync…' })).toBeNull();
    expect(within(first).getByRole('link', { name: 'History' })).toBeInTheDocument();
    expect(within(first).getByRole('button', { name: 'Silence' })).toBeDisabled();
    expect(second).toHaveTextContent('≠ Panel query changed since this alert was created');
    expect(within(second).getByRole('button', { name: 'Re-sync…' })).toBeInTheDocument();
  });

  it('says on a firing rule that the data of some of its alerts has stopped, and since when', async () => {
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    const counts = { ...FIRING.counts, firing: 2, silenced: 1 };
    const dataStopped = { count: 1, since: Date.UTC(2026, 10, 19, 12, 5) };
    vi.spyOn(t.api, 'getBoardAlertOverlays').mockResolvedValue(
      boardOverlays([{ ...FIRING, counts, dataStopped }]),
    );
    await ready('Latency');
    const badge = await waitFor(() => {
      const b = badgeOf('Latency');
      if (b === null) throw new Error('no badge');
      return b;
    });
    expect(badge).toHaveTextContent('● Firing ⊘');
    await t.user.click(badge);
    const row = within(await screen.findByRole('dialog', { name: 'Alerts: Latency' })).getByRole(
      'listitem',
    );
    expect(row.querySelector('[data-data-stopped]')?.textContent).toMatch(
      /^⊘ data of 1 in 3 stopped since .*\d\d:05$/,
    );
  });

  it('the badge opens the list; chips of change and no-data rules', async () => {
    const t = open();
    await ready('Latency', 'Traffic');
    const badge = await waitFor(() => {
      const b = badgeOf('Traffic');
      if (b === null) throw new Error('no badge');
      return b;
    });
    await t.user.click(badge);
    const list = await screen.findByRole('dialog', { name: 'Alerts: Traffic' });
    expect(list).toHaveTextContent('⚠ SEV2 decrease 10% over 15m · 5m');
    expect(list).toHaveTextContent('⚠ SEV2 no data for 10m');
    expect(list).toHaveTextContent('Not checked');
  });

  it('detach uses the link route', async () => {
    const t = open();
    const rule = { uid: 'r-1', etag: '3', version: 3 } as unknown as AlertRule;
    const saved = { uid: 'r-1', etag: '5', version: 5 } as unknown as AlertRule;
    const get = vi.spyOn(t.api, 'getAlertRule').mockResolvedValue(rule);
    const save = vi.spyOn(t.api, 'saveAlertRule');
    const detach = vi
      .spyOn(t.api, 'detachAlertRuleLink')
      .mockRejectedValueOnce(new RuleConflictError({ ...rule, etag: '4' }, null))
      .mockResolvedValueOnce({ kind: 'saved', rule: saved, changed: true, etag: '5' })
      .mockResolvedValueOnce({ kind: 'detached' })
      .mockRejectedValueOnce(
        new ForbiddenError('alert.rule.write|board.write', { owner_team: 'payments' }),
      );
    const invalidate = vi.spyOn(t.queryClient, 'invalidateQueries');
    const overlayInvalidations = () =>
      invalidate.mock.calls.filter(([f]) => JSON.stringify(f?.queryKey) === '["data","alerts"]')
        .length;
    await ready('Latency', 'Traffic');
    await waitFor(() => {
      expect(badgeOf('Latency')).not.toBeNull();
    });
    const detachRow = async (uid: string): Promise<HTMLElement> => {
      await openMenu(t, 'Latency');
      await t.user.click(screen.getByRole('menuitem', { name: 'Alerts (2)' }));
      const list = await screen.findByRole('dialog', { name: 'Alerts: Latency' });
      const row = within(list)
        .getAllByRole('listitem')
        .find((r) => r.getAttribute('data-alert-rule') === uid) as HTMLElement;
      await t.user.click(within(row).getByRole('button', { name: 'Detach' }));
      await t.user.click(
        await within(row).findByRole('button', { name: 'Detach from this panel' }),
      );
      return row;
    };

    // A reader: the rule's ETag, a stale one retried with the current one, then saved.
    await detachRow('r-1');
    await waitFor(() => {
      expect(document.querySelector('[data-board-live]')).toHaveTextContent(
        'checkout p99 detached from Latency',
      );
    });
    expect(save).not.toHaveBeenCalled();
    expect(detach.mock.calls.slice(0, 2)).toEqual([
      ['r-1', '3', 'b-1', 'p-1'],
      ['r-1', '4', 'b-1', 'p-1'],
    ]);
    expect(overlayInvalidations()).toBe(1);
    expect(t.queryClient.getQueryData(['alertRule', 'r-1'])).toEqual(saved);
    await escapeList(t);

    // A board editor who cannot read the rule: no ETag, 204, the cached rule evicted.
    get.mockRejectedValueOnce(new ApiError('notFound', 'alert rule not found'));
    t.queryClient.setQueryData(['alertRule', 'r-2'], rule);
    await detachRow('r-2');
    await waitFor(() => {
      expect(document.querySelector('[data-board-live]')).toHaveTextContent(
        'checkout errors detached from Latency',
      );
    });
    expect(detach.mock.calls[2]).toEqual(['r-2', null, 'b-1', 'p-1']);
    expect(overlayInvalidations()).toBe(2);
    expect(t.queryClient.getQueryData(['alertRule', 'r-2'])).toBeUndefined();
    await escapeList(t);

    // Refused: the reason, inline; nothing refreshed.
    const row = await detachRow('r-1');
    expect(
      await within(row).findByText(
        'You can’t detach this rule: it needs edit rights on the rule or on this board.',
      ),
    ).toBeInTheDocument();
    expect(overlayInvalidations()).toBe(2);
  });

  it('detach managed rule', async () => {
    const t = open();
    const rule = { uid: 'r-1', etag: '7', version: 7 } as unknown as AlertRule;
    const get = vi.spyOn(t.api, 'getAlertRule').mockResolvedValue(rule);
    const detach = vi.spyOn(t.api, 'detachAlertRuleLink').mockRejectedValue(new RuleManagedError());
    const invalidate = vi.spyOn(t.queryClient, 'invalidateQueries');
    await ready('Latency', 'Traffic');
    await waitFor(() => {
      expect(badgeOf('Latency')).not.toBeNull();
    });
    const managed = 'This rule is managed from its source and can’t be detached here.';
    for (const [n, etag] of [
      [1, '7'],
      [2, null],
    ] as const) {
      if (etag === null) get.mockRejectedValueOnce(new ApiError('notFound', 'not found'));
      await openMenu(t, 'Latency');
      await t.user.click(screen.getByRole('menuitem', { name: 'Alerts (2)' }));
      const list = await screen.findByRole('dialog', { name: 'Alerts: Latency' });
      const row = within(list).getAllByRole('listitem')[0] as HTMLElement;
      await t.user.click(within(row).getByRole('button', { name: 'Detach' }));
      await t.user.click(
        await within(row).findByRole('button', { name: 'Detach from this panel' }),
      );
      expect(await within(row).findByText(managed)).toBeInTheDocument();
      expect(detach).toHaveBeenCalledTimes(n);
      expect(detach.mock.calls[n - 1]).toEqual(['r-1', etag, 'b-1', 'p-1']);
      await escapeList(t);
    }
    expect(
      invalidate.mock.calls.filter(([f]) => JSON.stringify(f?.queryKey) === '["data","alerts"]'),
    ).toHaveLength(0);
  });

  it('a failed read removes badges, menu entries and rows; the open list says so', async () => {
    const t = open();
    await ready('Latency', 'Traffic');
    await waitFor(() => {
      expect(badgeOf('Latency')).not.toBeNull();
    });
    await t.user.click(badgeOf('Latency') as HTMLElement);
    const list = await screen.findByRole('dialog', { name: 'Alerts: Latency' });
    vi.spyOn(t.api, 'getBoardAlertOverlays').mockRejectedValue(
      new ApiError('unavailable', 'store_unavailable'),
    );
    await act(async () => {
      await t.queryClient.refetchQueries({ queryKey: ['data', 'alerts'] });
    });
    await waitFor(() => {
      expect(badgeOf('Latency')).toBeNull();
    });
    expect(badgeOf('Traffic')).toBeNull();
    expect(within(list).queryAllByRole('listitem')).toHaveLength(0);
    expect(list).toHaveTextContent('Alerts unavailable');
    expect(document.querySelector('[data-board-alerts-notice]')).toHaveTextContent(
      'Alerts could not be loaded.',
    );
  });
});

describe('drifted row actions (#674 §4.1, ALR-094)', () => {
  const BOTH = overlayRule({
    uid: 'r-5',
    title: 'checkout saturation',
    panels: [{ panel: 'p-1', refs: ['A'], link: { state: 'drifted', drift: 'both' } }],
  });

  it('texts; Compare and Re-sync… only on drifted rows open the link dialog', async () => {
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    vi.spyOn(t.api, 'getBoardAlertOverlays').mockResolvedValue(
      boardOverlays([FIRING, DRIFTED, BOTH]),
    );
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: 'Alerts (3)' }));
    const list = await screen.findByRole('dialog', { name: 'Alerts: Latency' });
    const row = (uid: string) => list.querySelector<HTMLElement>(`[data-alert-rule="${uid}"]`);
    const inSync = row('r-1');
    const panelOnly = row('r-2');
    const both = row('r-5');
    if (inSync === null || panelOnly === null || both === null) throw new Error('rows missing');
    expect(inSync).toHaveTextContent('In sync');
    expect(within(inSync).queryByRole('button', { name: 'Compare' })).toBeNull();
    expect(within(inSync).queryByRole('button', { name: 'Re-sync…' })).toBeNull();
    expect(both).toHaveTextContent('≠ Panel query changed since this alert was created');
    expect(both).toHaveTextContent('≠ This chart shows a different query');
    expect(within(both).getByRole('button', { name: 'Compare' })).toBeInTheDocument();
    await t.user.click(within(panelOnly).getByRole('button', { name: 'Compare' }));
    expect(await screen.findByRole('dialog', { name: /^Compare · / })).toBeInTheDocument();
  });

  it('Re-sync… opens the dialog in its re-sync view', async () => {
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    vi.spyOn(t.api, 'getBoardAlertOverlays').mockResolvedValue(boardOverlays([DRIFTED]));
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: 'Alerts (1)' }));
    const list = await screen.findByRole('dialog', { name: 'Alerts: Latency' });
    await t.user.click(within(list).getByRole('button', { name: 'Re-sync…' }));
    expect(await screen.findByRole('dialog', { name: /^Re-sync · / })).toBeInTheDocument();
  });

  it('without authoring (a bare Inspector) the actions go to the rule page', () => {
    const ctx = { ...NO_BOARD_ALERTS, board: 'b-1', tenant: 'demo' };
    const item = { rule: DRIFTED, panel: DRIFTED.panels[0] } as PanelRule;
    const ui = (
      <BoardAlertsContext.Provider value={ctx}>
        <AlertRuleRows panelId="p-1" rules={[item]} />
      </BoardAlertsContext.Provider>
    );
    const router = createMemoryRouter([{ path: '*', element: ui }], {
      initialEntries: ['/t/demo/board/b-1'],
    });
    render(<RouterProvider router={router} />);
    for (const name of ['Compare', 'Re-sync…']) {
      expect(screen.getByRole('link', { name })).toHaveAttribute(
        'href',
        '/t/demo/alerts/rules/r-2#links',
      );
    }
  });
});

describe('chip opens list at rule (#526 part B, ALR-092)', () => {
  it("focusRule: the list opens with that rule's row focused", async () => {
    const items = [FIRING, DRIFTED].map((rule) => ({ rule, panel: rule.panels[0] }) as PanelRule);
    const ctx = {
      ...NO_BOARD_ALERTS,
      board: 'b-1',
      tenant: 'demo',
      byPanel: new Map([['p-1', items]]),
    };
    const ui = (
      <BoardAlertsContext.Provider value={ctx}>
        <PanelAlertsTool
          panelId="p-1"
          title="Latency"
          unit={null}
          isOpen
          onOpenChange={() => undefined}
          focusRule="r-2"
        />
      </BoardAlertsContext.Provider>
    );
    const router = createMemoryRouter([{ path: '*', element: ui }], {
      initialEntries: ['/t/demo/board/b-1'],
    });
    render(<RouterProvider router={router} />);
    const list = await screen.findByRole('dialog', { name: 'Alerts: Latency' });
    const second = list.querySelectorAll('[data-alert-rule]')[1];
    expect(second?.getAttribute('data-alert-rule')).toBe('r-2');
    await waitFor(() => {
      expect(document.activeElement).toBe(second);
    });
  });
});
