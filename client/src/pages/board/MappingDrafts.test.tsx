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

async function open(
  fields?: DataPanelSpec['vis']['fields'],
  kind: DataPanelSpec['vis']['kind'] = 'line',
) {
  const t = openBoard([
    {
      ...panel('p-1', 'Requests', 'http_requests_total'),
      vis: { kind, ...(fields === undefined ? {} : { fields }) },
    },
  ]);
  t.range.mockResolvedValue(R_A);
  await ready('Requests');
  show('Requests');
  if (kind !== 'table') await settled(t, 'Requests');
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
  const live = (): HTMLElement =>
    d.querySelector('[data-mappings-section]') as unknown as HTMLElement;
  /** Another visualisation, once its own fields are there. */
  const kindTo = async (option: string): Promise<void> => {
    await user.click(within(d).getByRole('button', { name: / Visualisation$/ }));
    await user.click(await screen.findByRole('option', { name: option }));
    await within(d).findByRole('button', { name: `${option} Visualisation` });
  };
  const spy = vi.spyOn(t.api, 'saveBoard');
  const saved = async (): Promise<DataPanelSpec['vis'] | undefined> => {
    await user.keyboard('{Control>}s{/Control}');
    await waitFor(() => {
      expect(spy).toHaveBeenCalled();
    });
    return (spy.mock.calls.at(-1)?.[3].panels[0] as DataPanelSpec).vis;
  };
  return { d, user, section, live, box, done, closed, kindTo, saved };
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

  const on = (value: number) => ({ match: { kind: 'value' as const, value }, text: 'x' });
  const cardOf = (d: HTMLElement): HTMLElement =>
    within(d).getByRole('group', { name: /^Override 1\b/ });
  /** The row that waits on the card. */
  const typeOn = async (m: Awaited<ReturnType<typeof open>>, when: string): Promise<void> => {
    const boxes = within(cardOf(m.d)).getAllByRole('textbox', { name: 'When' });
    await m.user.type(boxes.at(-1) as HTMLElement, when);
    await m.user.type(
      within(cardOf(m.d)).getAllByRole('textbox', { name: 'Show' }).at(-1) as HTMLElement,
      'lost',
    );
  };

  it('a refused row on a number column stays one when its header’s Values… changes the list', async () => {
    const m = await open(
      { overrides: [{ match: { by: 'name', name: 'Last' }, set: { mappings: [on(1)] } }] },
      'table',
    );
    await waitFor(() => {
      expect(cardOf(m.d)).toHaveTextContent('matches 1');
    });
    await typeOn(m, 'abc');
    const preview = m.d.querySelector('[data-panel-preview]') as unknown as HTMLElement;
    await m.user.click(within(preview).getByRole('button', { name: 'Column menu: Last' }));
    await m.user.click(await screen.findByRole('menuitem', { name: 'Values…' }));
    const form = await screen.findByRole('dialog', { name: /^Last/ });
    await m.user.type(
      within(form).getAllByRole('textbox', { name: 'Show' })[0] as HTMLElement,
      '!',
    );
    await m.user.click(within(form).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /^Last/ })).toBeNull();
    });
    expect(within(cardOf(m.d)).queryByRole('group', { name: /^Mapping 2/ })).toBeNull();
    expect(cardOf(m.d)).toHaveTextContent('Enter a number');
    await m.done();
    expect(cardOf(m.d)).toHaveTextContent('Close again to drop it.');
    expect((await m.saved())?.fields?.overrides?.[0]?.set.mappings).toEqual([
      { ...on(1), text: 'x!' },
    ]);
  });

  it('another visualisation keeps what is typed; one without mappings asks nothing and gives it back', async () => {
    const m = await open(undefined, 'stat');
    await m.user.type(m.box('When'), '80%');
    await m.kindTo('State timeline');
    await waitFor(() => {
      expect(m.d.querySelector('[data-mappings-section]')).toBeNull();
    });
    await m.kindTo('Stat');
    await waitFor(() => {
      expect(within(m.live()).getByRole('textbox', { name: 'When' })).toHaveValue('80%');
    });
    await m.kindTo('State timeline');
    await waitFor(() => {
      expect(m.d.querySelector('[data-mappings-section]')).toBeNull();
    });
    await m.done();
    await m.closed();
  });

  it('on a card too: Table to Stat, and over one without overrides; gone with its property', async () => {
    const m = await open(
      { overrides: [{ match: { by: 'name', name: 'a' }, set: { mappings: [on(1)] } }] },
      'table',
    );
    await waitFor(() => {
      expect(cardOf(m.d)).toBeInTheDocument();
    });
    await typeOn(m, '5 to 1');
    const kept = async (): Promise<void> => {
      await waitFor(() => {
        const boxes = within(cardOf(m.d)).getAllByRole('textbox', { name: 'When' });
        expect(boxes.map((x) => (x as HTMLInputElement).value)).toEqual(['1', '5 to 1']);
      });
    };
    await m.kindTo('Stat');
    await kept();
    await m.kindTo('State timeline');
    await waitFor(() => {
      expect(m.d.querySelector('[data-overrides-section]')).toBeNull();
    });
    await m.kindTo('Stat');
    await kept();
    await m.user.click(within(cardOf(m.d)).getByRole('button', { name: 'Remove Mappings' }));
    await m.user.click(within(cardOf(m.d)).getByRole('button', { name: 'Add property' }));
    await m.user.click(await screen.findByRole('menuitem', { name: 'Mappings' }));
    expect(within(cardOf(m.d)).getByRole('textbox', { name: 'When' })).toHaveValue('');
  });

  it('a removed card takes what is typed on it along: Undo brings it back, a new card of its name has none', async () => {
    const m = await open();
    // The first series that no card has: the same one each time.
    const add = async (): Promise<string> => {
      await m.user.click(within(m.d).getByRole('button', { name: 'Add override' }));
      await m.user.click(within(cardOf(m.d)).getByRole('button', { name: 'Add property' }));
      await m.user.click(await screen.findByRole('menuitem', { name: 'Mappings' }));
      return within(cardOf(m.d)).getByRole<HTMLInputElement>('combobox', { name: 'Name' }).value;
    };
    const name = await add();
    await typeOn(m, '1');
    await typeOn(m, '5 to 1');
    const remove = async (): Promise<void> => {
      await m.user.click(within(cardOf(m.d)).getByRole('button', { name: 'Override 1 menu' }));
      await m.user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
      await waitFor(() => {
        expect(screen.queryByRole('menu')).toBeNull();
      });
    };
    const whens = (): string[] =>
      within(cardOf(m.d))
        .getAllByRole('textbox', { name: 'When' })
        .map((x) => (x as HTMLInputElement).value);
    await remove();
    await m.user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(whens()).toEqual(['1', '5 to 1']);
    await remove();
    expect(await add()).toBe(name);
    expect(whens()).toEqual(['']);
  });
});
