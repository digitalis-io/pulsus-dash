/**
 * unit:mapping-drafts (#423; VIZ-144, T28 §4.2): what is typed under Mappings and not stored is never dropped in
 * silence. The first Done or Escape stays, goes to the field that lacks something and says what; the second closes.
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { editorInEdit, openBoard, ready, settled, show } from '../../test/boardPanelKit';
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

async function open(fields?: DataPanelSpec['vis']['fields']) {
  const t = openBoard([
    {
      ...panel('p-1', 'Requests', 'http_requests_total'),
      vis: { kind: 'line', ...(fields === undefined ? {} : { fields }) },
    },
  ]);
  t.range.mockResolvedValue(R_A);
  await ready('Requests');
  show('Requests');
  await settled(t, 'Requests');
  const d = await editorInEdit(t, 'Requests');
  const section = await waitFor(() => {
    const el = d.querySelector<HTMLElement>('[data-mappings-section]');
    if (el === null) throw new Error('no section yet');
    return el;
  });
  const user = userEvent.setup();
  const box = (name: string, i = 0): HTMLElement =>
    within(section).getAllByRole('textbox', { name })[i] as HTMLElement;
  const done = (): Promise<void> => user.click(within(d).getByRole('button', { name: 'Done' }));
  const closed = (): Promise<void> =>
    waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Edit panel' })).toBeNull();
    });
  return { d, user, section, box, done, closed };
}
const focused = (el: () => HTMLElement): Promise<void> =>
  waitFor(() => {
    expect(el()).toHaveFocus();
  });

describe('unit:mapping-drafts', () => {
  it('a When alone: Done asks once, an edit asks anew, then it closes', async () => {
    const m = await open();
    await m.user.type(m.box('When'), '0');
    await m.done();
    await focused(() => m.box('Show'));
    expect(m.section).toHaveTextContent('Give it a text or a colour. Close again to drop it.');
    await m.user.type(m.box('When'), '.5');
    expect(m.section).not.toHaveTextContent('Close again');
    await m.done();
    await focused(() => m.box('Show'));
    await m.user.keyboard('{Escape}');
    await m.closed();
  });

  it('a refused When beside its text, and a folded section', async () => {
    const m = await open();
    await m.user.type(m.box('When'), '80%');
    await m.user.type(m.box('Show'), 'Overloaded');
    await m.user.click(within(m.section).getByRole('button', { name: 'Mappings' }));
    await m.done();
    await focused(() => m.box('When'));
    expect(m.section).toHaveTextContent('Enter a number');
    expect(m.section).toHaveTextContent('Close again to drop it.');
  });

  it('a stored row whose new When is refused', async () => {
    const m = await open({
      defaults: { mappings: [{ match: { kind: 'value', value: 0 }, text: 'x' }] },
    });
    await m.user.type(m.box('When'), '%');
    await m.done();
    await focused(() => m.box('When'));
    expect(m.section).toHaveTextContent('Until then it takes 0. Close again to drop it.');
    await m.done();
    await m.closed();
  });

  it('on an override’s card, also a folded one', async () => {
    const m = await open();
    const { d, user } = m;
    await user.click(within(d).getByRole('button', { name: 'Add override' }));
    const card = (): HTMLElement => within(d).getByRole('group', { name: /^Override 1\b/ });
    await user.click(within(card()).getByRole('button', { name: 'Add property' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Mappings' }));
    await user.type(within(card()).getByRole('textbox', { name: 'When' }), '0');
    await user.click(within(d).getByRole('button', { name: 'Overrides' }));
    await m.done();
    await focused(() => within(card()).getByRole('textbox', { name: 'Show' }));
    await m.done();
    await m.closed();
  });

  it('nothing typed, or everything stored: it closes at once', async () => {
    const m = await open();
    await m.user.type(m.box('When'), '0');
    await m.user.type(m.box('Show'), 'x');
    await m.done();
    await m.closed();
  });
});
