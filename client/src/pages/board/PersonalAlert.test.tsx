/**
 * Alerts and a board in Personal (#879, IA-029): `unit:personal-alerts`. To alerting the board isn't
 * there, which is no failure; an alert on its panel has no link, or the board moves to Shared first.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STUB_FOLDERS_KEY, StubApi } from '../../api/StubApi';
import { openBoard, openMenu, ready } from '../../test/boardPanelKit';
import { panel } from '../../test/boardTestKit';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../test/fakeResizeObserver';

vi.setConfig({ testTimeout: 60_000 });

const FAILED = 'Alerts could not be loaded.';
const LATENCY = panel('p-1', 'Latency', 'up', 'line');

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  localStorage.setItem('pulsus-dash.alerts.ownerTeam', 'payments');
  localStorage.setItem(
    STUB_FOLDERS_KEY,
    JSON.stringify({ folders: [], boards: { 'b-1': 'personal' } }),
  );
});

afterEach(() => {
  uninstallIntersectionObserver();
  vi.restoreAllMocks();
});

const ask = async (t: ReturnType<typeof openBoard>): Promise<HTMLElement> => {
  await openMenu(t, 'Latency');
  await t.user.click(screen.getByRole('menuitem', { name: /^Add alert…/ }));
  return screen.findByRole('dialog', { name: 'Add an alert' });
};
const save = async (t: ReturnType<typeof openBoard>): Promise<void> => {
  const d = await screen.findByRole('dialog', { name: 'New alert · Latency' });
  const value = within(d).getByRole('textbox', { name: 'Threshold value' });
  await t.user.clear(value);
  await t.user.type(value, '2');
  await t.user.click(within(d).getByRole('button', { name: /^Save rule/ }));
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull();
  });
};

describe('unit:personal-alerts', () => {
  it('its overlays are missing: no failure, and no more requests, however slow the tree', async () => {
    const overlays = vi.spyOn(StubApi.prototype, 'getBoardAlertOverlays');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- applied to the instance below
    const tree = StubApi.prototype.getBoardTree;
    vi.spyOn(StubApi.prototype, 'getBoardTree').mockImplementation(async function (
      this: StubApi,
      ...p
    ) {
      await new Promise((r) => setTimeout(r, 200));
      return tree.apply(this, p);
    });
    openBoard([LATENCY]);
    await ready('Latency');
    await waitFor(() => {
      expect(screen.getByRole('treeitem', { name: 'Personal' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
    });
    const asked = overlays.mock.calls.length;
    expect(asked).toBeLessThanOrEqual(1);
    window.dispatchEvent(new Event('focus'));
    await new Promise((r) => setTimeout(r, 100));
    expect(overlays.mock.calls.length).toBe(asked);
    expect(document.body).not.toHaveTextContent(FAILED);
  });

  it('without a link: the rule has the panel’s queries and stands alone', async () => {
    const create = vi.spyOn(StubApi.prototype, 'createAlertRule');
    const t = openBoard([LATENCY]);
    await ready('Latency');
    const d = await ask(t);
    expect(d).toHaveTextContent('Alert rules reach other people, so they link to shared boards.');
    await t.user.click(within(d).getByRole('button', { name: 'Create without a link' }));
    await screen.findByRole('dialog', { name: 'New alert · Latency' });
    expect(document.querySelector('[data-link-chip]')).toBeNull();
    await save(t);
    const [spec] = create.mock.calls[0] ?? [];
    expect(spec?.queries.map((q) => q.text)).toEqual(['up']);
    expect(spec).not.toHaveProperty('links');
  });

  it('Move the board to Shared goes on to the linked alert; Cancel goes back to the question', async () => {
    const create = vi.spyOn(StubApi.prototype, 'createAlertRule');
    const t = openBoard([LATENCY]);
    await ready('Latency');
    let d = await ask(t);
    await t.user.click(within(d).getByRole('button', { name: 'Move the board to Shared…' }));
    d = await screen.findByRole('dialog', { name: /^Move “/ });
    expect(within(d).getByRole('treeitem', { name: 'Shared' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await t.user.click(within(d).getByRole('button', { name: 'Cancel' }));
    d = await screen.findByRole('dialog', { name: 'Add an alert' });
    await t.user.click(within(d).getByRole('button', { name: 'Move the board to Shared…' }));
    d = await screen.findByRole('dialog', { name: /^Move “/ });
    await t.user.click(within(d).getByRole('button', { name: 'Move' }));
    await save(t);
    expect(create.mock.calls[0]?.[0].links?.map((l) => [l.board, l.panel])).toEqual([
      ['b-1', 'p-1'],
    ]);
  });
});
