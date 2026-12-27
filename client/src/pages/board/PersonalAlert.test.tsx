/**
 * Alerts and a board in Personal (#879, IA-029): `unit:personal-alerts`. To alerting the board isn't
 * there, which is no failure; an alert on its panel has no link, or the board moves to Shared first.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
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

const SAYS = 'The board is in Personal now.';
const thresholdOf = (d: HTMLElement) => within(d).getByRole('textbox', { name: 'Threshold value' });
const shared = () => {
  localStorage.setItem(STUB_FOLDERS_KEY, JSON.stringify({ folders: [], boards: {} }));
};

describe('unit:personal-alerts', () => {
  it('an open window stays when the board goes to Personal, and what was typed is saved without a link', async () => {
    shared();
    const create = vi.spyOn(StubApi.prototype, 'createAlertRule');
    const t = openBoard([LATENCY]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: /^Add alert…/ }));
    const d = await screen.findByRole('dialog', { name: 'New alert · Latency' });
    await t.user.clear(thresholdOf(d));
    await t.user.type(thresholdOf(d), '42');
    expect(d).not.toHaveTextContent(SAYS);
    await t.api.moveBoard('demo', 'b-1', 'personal', true);
    await act(() => t.queryClient.invalidateQueries({ queryKey: ['boardTree'] }));
    await waitFor(() => {
      expect(d).toHaveTextContent(SAYS);
    });
    expect(d).toBeInTheDocument();
    expect(thresholdOf(d)).toHaveValue('42');
    await t.user.click(within(d).getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    const [spec] = create.mock.calls[0] ?? [];
    expect(spec?.condition).toMatchObject({ value: 42 });
    expect(spec).not.toHaveProperty('links');
  });

  it('a window opened before the board is known as personal stays too', async () => {
    let answer = (): void => undefined;
    const held = new Promise<void>((r) => {
      answer = r;
    });
    for (const name of [
      'getBoardTree',
      'getBoardAlertOverlays',
      'listRecent',
      'listStarred',
    ] as const) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- applied to the instance below
      const real = StubApi.prototype[name] as (...p: unknown[]) => Promise<unknown>;
      vi.spyOn(StubApi.prototype, name).mockImplementation(async function (
        this: StubApi,
        ...p: unknown[]
      ) {
        await held;
        return real.apply(this, p) as never;
      });
    }
    const t = openBoard([LATENCY]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: /^Add alert…/ }));
    const d = await screen.findByRole('dialog', { name: 'New alert · Latency' });
    await t.user.clear(thresholdOf(d));
    await t.user.type(thresholdOf(d), '42');
    answer();
    await waitFor(() => {
      expect(d).toHaveTextContent(SAYS);
    });
    expect(thresholdOf(d)).toHaveValue('42');
  });

  it('Promote thresholds: the same', async () => {
    shared();
    const create = vi.spyOn(StubApi.prototype, 'createAlertRules');
    const steps = [{ value: 5, state: 'failing' as const, label: '' }];
    const t = openBoard([
      { ...LATENCY, vis: { ...LATENCY.vis, thresholds: { direction: 'above', steps } } },
    ]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: /^Promote thresholds/ }));
    const d = await screen.findByRole('dialog', { name: /^Promote thresholds/ });
    const wait = within(d).getByRole('textbox', { name: /^For/ });
    await t.user.clear(wait);
    await t.user.type(wait, '7m');
    await t.api.moveBoard('demo', 'b-1', 'personal', true);
    await act(() => t.queryClient.invalidateQueries({ queryKey: ['boardTree'] }));
    await waitFor(() => {
      expect(d).toHaveTextContent(SAYS);
    });
    expect(wait).toHaveValue('7m');
    await t.user.click(within(d).getByRole('button', { name: /^Create/ }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    const [specs] = create.mock.calls[0] ?? [];
    expect(specs?.[0]?.for).toBe('7m');
    expect(specs?.[0]).not.toHaveProperty('links');
  });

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
