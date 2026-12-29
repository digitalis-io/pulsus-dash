/**
 * unit:column-format-editor (#888 A3b; T22-026, T28 §4.2, VIZ-140, VIZ-144): a table column's name, unit
 * and decimals are set from its header in the editor's preview and on a board being edited, and from
 * "Name and format…" in the Columns list; all of them store one override of the column's id.
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { editorInEdit, openBoard, ready, show, type Board } from '../../test/boardPanelKit';
import { panel } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { R_A } from '../../test/rangeFixtures';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));
vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));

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

type Vis = DataPanelSpec['vis'];

async function open(vis: Vis = { kind: 'table' }) {
  const t = openBoard([{ ...panel('p-1', 'Hosts', 'http_requests_total'), vis }]);
  t.range.mockResolvedValue(R_A);
  const spy = vi.spyOn(t.api, 'saveBoard');
  await ready('Hosts');
  show('Hosts');
  await screen.findByRole('grid', { name: 'Hosts' });
  const saved = async (n: number): Promise<unknown> => {
    await t.user.keyboard('{Control>}s{/Control}');
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(n);
    });
    return spy.mock.calls.at(-1)?.[3].panels[0]?.vis;
  };
  return { t, saved };
}

const headerNames = (el: HTMLElement): (string | null)[] =>
  within(el)
    .getAllByRole('columnheader', { hidden: true })
    .map((h) => h.querySelector('[data-text]')?.textContent ?? null);

async function fromMenu(t: Board, el: HTMLElement, header: string, item: string) {
  await t.user.click(within(el).getByRole('button', { name: `Column menu: ${header}` }));
  await t.user.click(await screen.findByRole('menuitem', { name: item }));
  const dialog = await screen.findByRole('dialog', { name: /^Last/ });
  // The form gives the focus to the control asked for in its next frame; a form without room has none.
  await waitFor(() => {
    const asked = dialog.querySelector('[data-part] :is(input, button):not(:disabled)');
    if (asked !== null) expect(document.activeElement?.closest('[data-part]')).not.toBeNull();
  });
  return dialog;
}

const by = (name: string) => ({ by: 'name', name });

describe('unit:column-format-editor', () => {
  it('Rename…, Unit… and Decimals… in the preview: the header changes, the id does not', async () => {
    const { t, saved } = await open();
    const d = await editorInEdit(t, 'Hosts');
    const preview = await waitFor(() => {
      const el = d.querySelector<HTMLElement>('[data-panel-preview]');
      if (el?.querySelector('[role="grid"]') == null) throw new Error('no grid yet');
      return el;
    });
    const at = headerNames(preview).indexOf('Last');
    expect(at).toBeGreaterThan(0);
    const dialog = await fromMenu(t, preview, 'Last', 'Rename…');
    const name = within(dialog).getByRole('textbox', { name: 'Name' });
    await waitFor(() => {
      expect(name).toHaveFocus();
    });
    await t.user.type(name, 'Memory');
    await waitFor(() => {
      expect(headerNames(preview)[at]).toBe('Memory');
    });
    // Taken back at once, before the preview has caught up: nothing of it stays.
    const none = within(dialog).getByRole('textbox', { name: 'When empty' });
    await t.user.type(none, 'x{Backspace}');
    const decimals = within(dialog).getByRole('textbox', { name: 'Decimals' });
    await t.user.type(decimals, '11');
    expect(within(dialog).getByText('Use a whole number from 0 to 10.')).toBeInTheDocument();
    await t.user.clear(decimals);
    await t.user.type(decimals, '1');
    await t.user.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /^Last/ })).toBeNull();
    });
    // Its header has the focus again.
    await waitFor(() => {
      expect(preview.querySelector('[data-field="Last"]')).toHaveFocus();
    });
    expect(await saved(1)).toEqual({
      kind: 'table',
      fields: { overrides: [{ match: by('Last'), set: { displayName: 'Memory', decimals: 1 } }] },
    });
    // The section shows the same override.
    expect(within(d).getByRole('group', { name: 'Override 1: Last' })).toHaveTextContent(
      'matches 1',
    );
  });

  it('on the board in Edit mode too; Reset takes everything back', async () => {
    const { t, saved } = await open({
      kind: 'table',
      fields: { overrides: [{ match: by('Last') as never, set: { displayName: 'CPU' } }] },
    });
    const body = screen.getByRole('grid', { name: 'Hosts' });
    // Only to look at: nothing to rename.
    await t.user.click(within(body).getByRole('button', { name: 'Column menu: CPU' }));
    expect(screen.queryByRole('menuitem', { name: 'Rename…' })).toBeNull();
    await t.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('menu')).toBeNull();
    });
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    const dialog = await fromMenu(t, body, 'CPU', 'Unit…');
    expect(within(dialog).getByRole('textbox', { name: 'Name' })).toHaveValue('CPU');
    await t.user.click(within(dialog).getByRole('button', { name: /Unit$/ }));
    await t.user.click(await screen.findByRole('option', { name: /^Date from seconds/ }));
    expect(await saved(1)).toMatchObject({
      fields: {
        overrides: [
          { match: by('Last'), set: { displayName: 'CPU', unit: { id: 'dateTimeSeconds' } } },
        ],
      },
    });
    // Custom waits for its suffix, and says what stays meanwhile.
    await t.user.click(within(dialog).getByRole('button', { name: /Unit$/ }));
    await t.user.click(await screen.findByRole('option', { name: 'Custom' }));
    expect(dialog).toHaveTextContent('Still Date from seconds until a suffix is set');
    await t.user.click(within(dialog).getByRole('button', { name: 'Reset' }));
    expect(await saved(2)).toEqual({ kind: 'table' });
  });

  it('a text column has a name and a text for empty cells only', async () => {
    const { t } = await open();
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    const body = screen.getByRole('grid', { name: 'Hosts' });
    const text = headerNames(body)[0] ?? '';
    await t.user.click(within(body).getByRole('button', { name: `Column menu: ${text}` }));
    await screen.findByRole('menuitem', { name: 'Rename…' });
    expect(screen.queryByRole('menuitem', { name: 'Unit…' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Decimals…' })).toBeNull();
  });

  it('"Name and format…" beside a column goes to its card, and makes one of its own', async () => {
    const { t, saved } = await open();
    const d = await editorInEdit(t, 'Hosts');
    const button = await within(d).findByRole('button', { name: 'Name and format of Last' });
    await t.user.click(button);
    const card = await within(d).findByRole('group', { name: 'Override 1: Last' });
    const name = within(card).getByRole('textbox', { name: 'Display name' });
    await waitFor(() => {
      expect(name).toHaveFocus();
    });
    expect(card).toHaveTextContent('Not saved yet');
    await t.user.type(name, 'Load');
    expect(await saved(1)).toEqual({
      kind: 'table',
      fields: { overrides: [{ match: by('Last'), set: { displayName: 'Load' } }] },
    });
    // The list names it as the header does; the same card again, no second one.
    await t.user.click(await within(d).findByRole('button', { name: 'Name and format of Load' }));
    expect(within(d).queryByRole('group', { name: /^Override 2/ })).toBeNull();
    await waitFor(() => {
      expect(name).toHaveFocus();
    });
  });

  it('a step being typed on the column’s card holds no name up', async () => {
    const steps = { direction: 'above', steps: [{ value: 80, state: 'failing', label: '' }] };
    const { t } = await open({
      kind: 'table',
      fields: { overrides: [{ match: by('Last'), set: { thresholds: steps } }] },
    } as Vis);
    const d = await editorInEdit(t, 'Hosts');
    const card = await within(d).findByRole('group', { name: 'Override 1: Last' });
    await t.user.clear(await within(card).findByRole('textbox', { name: 'Value' }));
    expect(within(card).getByText('Enter a number')).toBeVisible();
    const preview = await waitFor(() => {
      const el = d.querySelector<HTMLElement>('[data-panel-preview]');
      if (el?.querySelector('[role="grid"]') == null) throw new Error('no grid yet');
      return el;
    });
    const dialog = await fromMenu(t, preview, 'Last', 'Rename…');
    await t.user.type(within(dialog).getByRole('textbox', { name: 'Display name' }), 'Load');
    await waitFor(() => {
      expect(headerNames(preview)).toContain('Load');
    });
  });

  it('the section speaks of columns, and offers a date', async () => {
    const { t } = await open();
    const d = await editorInEdit(t, 'Hosts');
    expect(await within(d).findByText('All columns')).toBeInTheDocument();
    await t.user.click(within(d).getByRole('button', { name: 'Add override' }));
    const card = within(d).getByRole('group', { name: /^Override 1/ });
    expect(within(card).getByRole('button', { name: /Columns with$/ })).toBeInTheDocument();
    await t.user.click(within(card).getByRole('button', { name: 'Add property' }));
    const items = (await screen.findAllByRole('menuitem')).map((i) => i.textContent);
    expect(items).toEqual([
      'Unit',
      'Decimals',
      'No value',
      'Display name',
      'Thresholds',
      'Mappings',
    ]);
  });

  it('the preview’s menu has them when the editor was opened from the board as it is viewed', async () => {
    const { t } = await open();
    await t.user.click(screen.getByRole('button', { name: 'Panel menu: Hosts' }));
    await t.user.click(await screen.findByRole('menuitem', { name: 'Edit panel' }));
    const d = await screen.findByRole('dialog', { name: 'Edit panel' });
    const preview = await waitFor(() => {
      const el = d.querySelector<HTMLElement>('[data-panel-preview]');
      if (el?.querySelector('[role="grid"]') == null) throw new Error('no grid yet');
      return el;
    });
    await fromMenu(t, preview, 'Last', 'Rename…');
  });

  it('a change of visualisation leaves the focus where it is', async () => {
    const { t } = await open();
    const d = await editorInEdit(t, 'Hosts');
    await t.user.click(await within(d).findByRole('button', { name: 'Name and format of Last' }));
    const card = await within(d).findByRole('group', { name: 'Override 1: Last' });
    await t.user.type(within(card).getByRole('textbox', { name: 'Display name' }), 'Load');
    const kind = within(d).getByRole('button', { name: /Visualisation$/ });
    await t.user.click(kind);
    await t.user.click(await screen.findByRole('option', { name: 'Stat' }));
    await within(d).findByText('All tiles');
    expect(within(d).getByRole('textbox', { name: 'Display name' })).not.toHaveFocus();
  });

  it('says why when there is no room for another override', async () => {
    const { t } = await open({
      kind: 'table',
      fields: {
        overrides: [
          { match: { by: 'type', type: 'number' }, set: { unit: { id: 'bytes' } } },
          ...Array.from({ length: 31 }, (_, i) => ({
            match: by(`c${String(i)}`) as never,
            set: { decimals: 1 },
          })),
        ],
      },
    });
    const d = await editorInEdit(t, 'Hosts');
    const button = await within(d).findByRole('button', { name: 'Name and format of Last' });
    await t.user.click(button);
    const row = button.closest('li');
    expect(row).toHaveTextContent('This table has 32 overrides');
    expect(within(d).queryByRole('group', { name: /^Override 33/ })).toBeNull();
    const preview = d.querySelector<HTMLElement>('[data-panel-preview]');
    if (preview === null) throw new Error('no preview');
    const dialog = await fromMenu(t, preview, 'Last', 'Rename…');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('This table has 32 overrides');
    expect(within(dialog).getByRole('textbox', { name: 'Name' })).toBeDisabled();
  });

  it('a unit that needs room after a later pattern is refused with its reason', async () => {
    const { t, saved } = await open({
      kind: 'table',
      fields: {
        overrides: [
          { match: by('Last') as never, set: { displayName: 'Load' } },
          ...Array.from({ length: 30 }, (_, i) => ({
            match: by(`c${String(i)}`) as never,
            set: { decimals: 1 },
          })),
          { match: { by: 'type', type: 'number' }, set: { unit: { id: 'bytes' } } },
        ],
      },
    });
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    const body = screen.getByRole('grid', { name: 'Hosts' });
    const dialog = await fromMenu(t, body, 'Load', 'Unit…');
    await t.user.click(within(dialog).getByRole('button', { name: /Unit$/ }));
    await t.user.click(await screen.findByRole('option', { name: /^Percent \(0–100\)/ }));
    expect(dialog).toHaveTextContent('This table has 32 overrides');
    // The name has its place, and is taken.
    await t.user.type(within(dialog).getByRole('textbox', { name: 'Name' }), '!');
    const vis = (await saved(1)) as Vis;
    expect(vis.fields?.overrides?.[0]?.set).toEqual({ displayName: 'Load!' });
  });

  it('Values… in the preview: the column’s own mappings, after those of all columns (#423)', async () => {
    const on = { match: { kind: 'value' as const, value: 5 }, text: 'five' };
    const { t, saved } = await open({
      kind: 'table',
      fields: { defaults: { mappings: [on] } },
    });
    const d = await editorInEdit(t, 'Hosts');
    const preview = await waitFor(() => {
      const el = d.querySelector<HTMLElement>('[data-panel-preview]');
      if (el?.querySelector('[role="grid"]') == null) throw new Error('no grid yet');
      return el;
    });
    const dialog = await fromMenu(t, preview, 'Last', 'Values…');
    expect(dialog).toHaveTextContent('The first one you add replaces them all.');
    const when = within(dialog).getByRole('textbox', { name: 'When' });
    await waitFor(() => {
      expect(when).toHaveFocus();
    });
    // Enter goes on in the form and doesn't close it.
    await t.user.keyboard('>= 0{Enter}fine{Enter}');
    expect(dialog).toBeInTheDocument();
    await t.user.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(await saved(1)).toEqual({
      kind: 'table',
      fields: {
        defaults: { mappings: [on] },
        overrides: [
          {
            match: by('Last'),
            set: { mappings: [{ match: { kind: 'range', gte: 0 }, text: 'fine' }] },
          },
        ],
      },
    });
    const again = await fromMenu(t, preview, 'Last', 'Values…');
    await t.user.click(within(again).getByRole('button', { name: 'Reset' }));
    expect(await saved(2)).toEqual({ kind: 'table', fields: { defaults: { mappings: [on] } } });
  });

  it('Values… with something half typed: Done and Escape ask once (#423)', async () => {
    const { t } = await open();
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    const body = screen.getByRole('grid', { name: 'Hosts' });
    const dialog = await fromMenu(t, body, 'Last', 'Values…');
    const when = within(dialog).getByRole('textbox', { name: 'When' });
    await waitFor(() => {
      expect(when).toHaveFocus();
    });
    await t.user.keyboard('7');
    await t.user.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Give it a text or a colour. Close again to drop it.');
    await waitFor(() => {
      expect(within(dialog).getByRole('textbox', { name: 'Show' })).toHaveFocus();
    });
    // An edit asks anew, Escape too.
    await t.user.click(when);
    await t.user.keyboard('0{Escape}');
    expect(dialog).toBeInTheDocument();
    await t.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /^Last/ })).toBeNull();
    });
  });
});
