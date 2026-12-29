/**
 * The panel menu's alert items (#527 §4.1, ALR-089): Add alert… is refused with its reason while
 * the panel differs from the saved board, and opens the alert window once it is saved; Promote
 * thresholds to alerts… shows on a panel with thresholds.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { editorInEdit, openBoard, openMenu, ready } from '../../test/boardPanelKit';
import { panel } from '../../test/boardTestKit';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { focusBack } from '../../test/focusIn';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
});

afterEach(() => {
  uninstallIntersectionObserver();
});

const UNSAVED = 'Save the board first: an alert links to a saved panel';

describe('Add alert (ALR-089)', () => {
  it('disabled with its reason while the panel is edited; enabled after Save', async () => {
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    const item = screen.getByRole('menuitem', { name: /^Add alert…/ });
    expect(item).not.toHaveAttribute('aria-disabled', 'true');
    await t.user.keyboard('{Escape}');

    const d = await editorInEdit(t, 'Latency');
    await t.user.type(within(d).getByRole('textbox', { name: 'Title' }), ' p1');
    await t.user.click(within(d).getByRole('button', { name: 'Done' }));
    await ready('Latency p1');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await focusBack();
    await openMenu(t, 'Latency p1');
    const off = screen.getByRole('menuitem', { name: /^Add alert…/ });
    expect(off).toHaveAttribute('aria-disabled', 'true');
    expect(off).toHaveTextContent(UNSAVED);
    await t.user.keyboard('{Escape}');

    await t.user.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(screen.getByRole('status', { name: 'Save status' })).toHaveTextContent('Saved');
    });
    await openMenu(t, 'Latency p1');
    const on = screen.getByRole('menuitem', { name: /^Add alert…/ });
    expect(on).not.toHaveAttribute('aria-disabled', 'true');
    await t.user.click(on);
    expect(await screen.findByRole('dialog', { name: 'New alert · Latency p1' })).toBeTruthy();
  });

  it('Promote thresholds shows only with thresholds', async () => {
    const withSteps: DataPanelSpec = {
      ...panel('p-2', 'CPU', 'avg(cpu)', 'line'),
      vis: {
        kind: 'line',
        thresholds: { direction: 'above', steps: [{ value: 95, state: 'failing', label: '' }] },
      },
    };
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line'), withSteps]);
    await ready('Latency', 'CPU');
    await openMenu(t, 'Latency');
    expect(screen.queryByRole('menuitem', { name: /^Promote thresholds/ })).toBeNull();
    await t.user.keyboard('{Escape}');
    await openMenu(t, 'CPU');
    await t.user.click(screen.getByRole('menuitem', { name: /^Promote thresholds to alerts…/ }));
    expect(
      await screen.findByRole('dialog', { name: 'Promote thresholds to alerts' }),
    ).toBeTruthy();
  });

  it('Promote thresholds is off for percents of unknown limits, and says why', async () => {
    const p: DataPanelSpec = {
      ...panel('p-2', 'Disk', 'disk', 'gauge'),
      vis: {
        kind: 'gauge',
        thresholds: {
          direction: 'above',
          mode: 'percent',
          steps: [{ value: 95, state: 'failing', label: '' }],
        },
      },
    };
    const t = openBoard([p]);
    await ready('Disk');
    await openMenu(t, 'Disk');
    const item = screen.getByRole('menuitem', { name: /^Promote thresholds to alerts…/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('in percent, which needs Min below Max');
  });
});
