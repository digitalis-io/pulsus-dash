/**
 * The panel's linked rules (ALR-091, ALR-094; #526 §4.4): the header badge, the menu's "Alerts (n)"
 * and the list with each rule's state, title, severity, condition chip and link state, its actions
 * (Edit, Open rule, Re-sync… when drifted, Detach, History and Silence not yet), and nothing left
 * once a read fails (fail closed).
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type AlertRule } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { openBoard, openMenu, ready, type Board } from '../../test/boardPanelKit';
import { panel, panelOf } from '../../test/boardTestKit';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { boardOverlays, overlayRule } from '../../test/overlayFixtures';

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
    expect(within(first).getByRole('link', { name: 'Edit' })).toHaveAttribute(
      'href',
      '/t/demo/alerts/rules/r-1',
    );
    expect(within(first).queryByRole('link', { name: 'Re-sync…' })).toBeNull();
    expect(within(first).getByRole('button', { name: 'History' })).toBeDisabled();
    expect(within(first).getByRole('button', { name: 'Silence' })).toBeDisabled();
    expect(second).toHaveTextContent('≠ Panel query changed since this alert was created');
    expect(within(second).getByRole('link', { name: 'Re-sync…' })).toHaveAttribute(
      'href',
      '/t/demo/alerts/rules/r-2#links',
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

  it('Detach saves the rule without the link and announces it', async () => {
    const t = open();
    const rule = {
      uid: 'r-1',
      etag: '3',
      spec: {
        title: 'checkout p99',
        links: [
          {
            board: 'b-1',
            panel: 'p-1',
            refs: ['A'],
            origin: true,
            source: { boardVersion: 1, queryHash: 'sha256:00' },
          },
          {
            board: 'b-9',
            panel: 'p-1',
            refs: ['A'],
            origin: false,
            source: { boardVersion: 1, queryHash: 'sha256:00' },
          },
        ],
      },
    } as unknown as AlertRule;
    vi.spyOn(t.api, 'getAlertRule').mockResolvedValue(rule);
    const save = vi.spyOn(t.api, 'saveAlertRule').mockResolvedValue({ rule, changed: true });
    await ready('Latency', 'Traffic');
    await waitFor(() => {
      expect(badgeOf('Latency')).not.toBeNull();
    });
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: 'Alerts (2)' }));
    const list = await screen.findByRole('dialog', { name: 'Alerts: Latency' });
    const first = within(list).getAllByRole('listitem')[0] as HTMLElement;
    await t.user.click(within(first).getByRole('button', { name: 'Detach' }));
    await t.user.click(
      await within(first).findByRole('button', { name: 'Detach from this panel' }),
    );
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
    });
    const [uid, etag, spec] = save.mock.calls[0] ?? [];
    expect([uid, etag]).toEqual(['r-1', '3']);
    expect(spec?.links?.map((l) => l.board)).toEqual(['b-9']);
    await waitFor(() => {
      expect(document.querySelector('[data-board-live]')).toHaveTextContent(
        'checkout p99 detached from Latency',
      );
    });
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
