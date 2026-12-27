/**
 * The Overrides section in the panel editor (#565 part A): the chip counts the preview's own
 * series, a value reaches the draft, a kind change keeps a draft card, and closing with one asks
 * first (it is never dropped silently).
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { editorInEdit, openBoard, ready, settled, show } from '../../test/boardPanelKit';
import { panel, panelOf } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { R_A } from '../../test/rangeFixtures';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
});

afterEach(() => {
  cleanup();
  uninstallIntersectionObserver();
});

const LINE: DataPanelSpec = {
  ...panel('p-1', 'Requests', 'http_requests_total'),
  vis: { kind: 'line', legendFormat: '{{instance}}' },
};

async function openEditor(p: DataPanelSpec, answer = R_A) {
  const t = openBoard([p]);
  t.range.mockResolvedValue(answer);
  await ready('Requests');
  show('Requests');
  await settled(t, 'Requests');
  const d = await editorInEdit(t, 'Requests');
  return { d, user: userEvent.setup() };
}

async function editor() {
  const { d, user } = await openEditor(LINE);
  await user.click(await within(d).findByRole('button', { name: 'Add override' }));
  const card = (): HTMLElement => within(d).getByRole('group', { name: /^Override 1\b/ });
  return { d, user, card };
}

describe('the Overrides section in the panel editor (#565)', () => {
  it('names and counts the preview’s series, and renames one on the board', async () => {
    const { user, card } = await editor();
    expect(within(card()).getByRole('combobox', { name: 'Name' })).toHaveValue('a');
    await waitFor(() => {
      expect(card()).toHaveTextContent('matches 1');
    });
    await user.click(within(card()).getByRole('button', { name: 'Add property' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Display name' }));
    await user.type(within(card()).getByRole('textbox', { name: 'Display name' }), 'Alpha');
    await waitFor(() => {
      expect(panelOf('Requests')).toHaveTextContent('Alpha');
    });
    // The matcher goes by the series' own name, never by the display name.
    expect(card()).toHaveTextContent('matches 1');
  });

  it('closing with a draft asks once; closing again drops it', async () => {
    const { d, user, card } = await editor();
    await user.keyboard('{Escape}');
    await user.click(within(d).getByRole('button', { name: 'Done' }));
    expect(within(card()).getByRole('alert')).toHaveTextContent('Close again to drop it');
    expect(d).toBeInTheDocument();
    await user.click(within(d).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(d).not.toBeInTheDocument();
    });
  });

  it('a kind change keeps the draft card', async () => {
    const { d, user, card } = await editor();
    const kind = async (from: RegExp, to: string): Promise<void> => {
      await user.click(within(d).getByRole('button', { name: from }));
      await user.click(await screen.findByRole('option', { name: to }));
    };
    await kind(/^Line .*Visualisation/, 'Stat');
    // The section mounts two frames after the kind's fields.
    await within(d).findByRole('group', { name: /^Override 1\b/ });
    expect(within(card()).getByRole('combobox', { name: 'Name' })).toHaveValue('a');
    await kind(/^Stat .*Visualisation/, 'Bars');
    expect(within(d).queryByRole('group', { name: /^Override 1\b/ })).toBeNull();
    await kind(/^Bars .*Visualisation/, 'Line');
    await within(d).findByRole('group', { name: /^Override 1\b/ });
    expect(within(card()).getByRole('combobox', { name: 'Name' })).toHaveValue('a');
  });

  it('Edit right axis leaves the series where a second unit put them', async () => {
    const first = R_A.series[0];
    if (first === undefined) throw new Error('no series');
    const two = {
      ...R_A,
      series: [
        first,
        { ...first, labels: { ...first.labels, instance: 'b' }, name: 'b', key: 'b' },
      ],
    };
    const PANEL = {
      ...LINE,
      vis: {
        ...LINE.vis,
        unit: { id: 'bytes' },
        fields: {
          overrides: [{ match: { by: 'name', name: 'a' }, set: { unit: { id: 'bits' } } }],
        },
      },
    } satisfies DataPanelSpec;
    const { d, user } = await openEditor(PANEL, two);
    const right = () => d.querySelector('[data-panel-style]');
    await waitFor(() => {
      expect(right()?.getAttribute('data-panel-style')).toContain('"side":"right"');
    });
    await user.click(await within(d).findByRole('button', { name: 'Edit right axis' }));
    expect(within(d).getByRole('button', { name: 'Remove right axis' })).toBeInTheDocument();
    expect(within(d).queryByText(/^No series is on this axis yet/)).toBeNull();
  });

  it('a card added to the fields that are being replaced is dropped with them', async () => {
    const { d, user } = await openEditor(LINE);
    const add = await within(d).findByRole('button', { name: 'Add override' });
    await user.click(within(d).getByRole('button', { name: /Visualisation$/ }));
    const stat = await screen.findByRole('option', { name: 'Stat' });
    act(() => {
      // The kind is chosen, and its fields have not followed yet.
      flushSync(() => {
        fireEvent.click(stat);
      });
      expect(within(d).getByRole('group', { name: 'All series', hidden: true })).toBeVisible();
      fireEvent.click(add);
    });
    expect(await within(d).findByRole('group', { name: 'All tiles' })).toBeVisible();
    expect(within(d).queryAllByRole('group', { name: /^Override \d/ })).toHaveLength(0);
  });
});
