/**
 * Rows of the board tree dragged by the mouse (#877 part 2): `unit:tree-drop-targets`, `unit:tree-undo`,
 * and the questions of a move between Shared and Personal.
 */
import { act, createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/types';
import type { StubApi } from '../../api/StubApi';
import { readTreeMemory } from '../boardsNavState';
import { boardTreeLoader } from '../BoardsNav';
import {
  api,
  dialog,
  focused,
  names,
  noDialog,
  personalApi,
  row,
  settle,
  show,
} from '../../test/boardTree';

afterEach(() => {
  boardTreeLoader.reset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const line = (name: string): HTMLElement => {
  const el = row(name).querySelector<HTMLElement>('[data-tree-row]');
  if (el === null) throw new Error(`no row ${name}`);
  return el;
};
class Transfer {
  readonly types: string[] = [];
  dropEffect = 'none';
  effectAllowed = 'all';
  image: Element | null = null;
  setData(type: string): void {
    this.types.push(type);
  }
  setDragImage(el: Element): void {
    this.image = el.cloneNode(true) as Element;
  }
}
const start = (name: string, pointerType = 'mouse', from = line(name)) => {
  const dataTransfer = new Transfer();
  // The page's DOM has no PointerEvent with a type.
  const down = createEvent.pointerDown(from);
  Object.defineProperty(down, 'pointerType', { value: pointerType });
  fireEvent(from, down);
  const begun = fireEvent.dragStart(line(name), { dataTransfer });
  return { dataTransfer, begun };
};
/** Over `to`; whether it would take the drop. */
const over = (d: { dataTransfer: Transfer }, to: Element): boolean =>
  !fireEvent.dragOver(to, { dataTransfer: d.dataTransfer });
const drag = (name: string, to: Element): void => {
  const from = line(name);
  const d = start(name);
  if (over(d, to)) fireEvent.drop(to, { dataTransfer: d.dataTransfer });
  fireEvent.dragEnd(from, { dataTransfer: d.dataTransfer });
};
const status = () => document.querySelector('[data-tree-note] [role="status"]')?.textContent;
const undo = () => screen.getByRole('button', { name: 'Undo' });
const places = async (a: StubApi, uid: string) =>
  (await a.getBoardTree('demo')).boards.find((b) => b.uid === uid)?.folder;
const target = () =>
  [...document.querySelectorAll('[data-tree-key][data-drop]')].map(
    (x) => x.querySelector('[data-menu-name], span[id$="-name"]')?.textContent,
  );
const NONE = { count: 0, hidden: false };
const question = (links = NONE) =>
  new ApiError('conflict', 'x', {
    detail: { hint: { reason: 'confirm', boards: 1, links, filed: NONE } },
  });
/** An answer of the server that is given by hand. */
const held = (a: StubApi, what: 'moveBoard' | 'updateFolder') => {
  const real = (a[what] as (...x: unknown[]) => Promise<unknown>).bind(a);
  let go: (fail?: Error) => void = () => undefined;
  vi.spyOn(a, what as 'moveBoard').mockImplementation(async (...args) => {
    const fail = await new Promise<Error | undefined>((r) => {
      go = r;
    });
    if (fail !== undefined) throw fail;
    await real(...args);
  });
  return (fail?: Error) =>
    act(async () => {
      go(fail);
      await new Promise((r) => setTimeout(r, 50));
    });
};

describe('unit:tree-drop-targets', () => {
  it('folders, the folder of a board, and areas take it; the one that would is marked', async () => {
    await show('/t/demo/admin', ['shop'], personalApi());
    const d = start('Overview');
    expect(d.begun).toBe(true);
    expect(d.dataTransfer.effectAllowed).toBe('move');
    // No address: dropped into a text field or another app it leaves nothing.
    expect(d.dataTransfer.types).not.toContain('text/plain');
    expect(d.dataTransfer.types).not.toContain('text/uri-list');
    expect(d.dataTransfer.image).toHaveTextContent('Overview');
    expect(row('Overview')).toHaveAttribute('data-dragged');
    expect(over(d, line('Infra'))).toBe(true);
    expect(target()).toEqual(['Infra']);
    expect(over(d, line('Carts'))).toBe(true);
    expect(target()).toEqual(['Shop']);
    expect(over(d, line('Personal'))).toBe(true);
    expect(target()).toEqual(['Personal']);
    // It is there already.
    expect(over(d, line('Payments'))).toBe(false);
    expect(target()).toEqual([]);
    fireEvent.dragEnd(line('Overview'), d);
    expect(document.querySelector('[data-dragged], [data-drop], [data-bar]')).toBeNull();
  });

  it('impossible targets are dim and say why: itself, inside it, the name in use', async () => {
    const a = api();
    await a.createFolder('demo', 'Kafka', 'shop');
    await show('/t/demo/admin', ['infra'], a);
    const infra = start('Infra');
    expect(over(infra, line('Infra'))).toBe(false);
    expect(over(infra, line('Empty one'))).toBe(false);
    fireEvent.dragEnd(line('Infra'), infra);
    const kafka = start('Kafka');
    expect(row('Shop')).toHaveAttribute('data-bar');
    expect(over(kafka, line('Shop'))).toBe(false);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Name in use');
    fireEvent.dragEnd(line('Kafka'), kafka);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('a touch, the row’s button and an area start no drag; nor does who can’t write', async () => {
    await show('/t/demo/admin', [], personalApi());
    expect(start('Overview', 'touch').begun).toBe(false);
    const more = within(row('Overview')).getByRole('button', { name: 'Actions for Overview' });
    expect(start('Overview', 'mouse', more).begun).toBe(false);
    expect(line('Shared')).not.toHaveAttribute('draggable', 'true');
    expect(line('Overview')).toHaveAttribute('draggable', 'true');
    expect(within(row('Overview')).getByRole('link')).toHaveAttribute('draggable', 'false');
  });

  it('resting on a closed folder opens it; after the drag it closes again, and is not remembered', async () => {
    await show('/t/demo/admin');
    const d = start('Overview');
    over(d, line('Infra'));
    await settle(200);
    expect(names()).not.toContain('Kafka');
    over(d, line('Infra'));
    await settle(500);
    expect(names()).toContain('Kafka');
    over(d, line('Shop'));
    fireEvent.dragEnd(line('Overview'), d);
    await waitFor(() => {
      expect(names()).not.toContain('Kafka');
    });
    expect(readTreeMemory(localStorage).folders).toEqual([]);
  });

  it('the folders around the drop stay open', async () => {
    const a = api();
    await show('/t/demo/admin', [], a);
    const d = start('Overview');
    over(d, line('Infra'));
    await settle(700);
    over(d, line('Kafka'));
    await settle(700);
    over(d, line('Lag'));
    fireEvent.drop(line('Lag'), d);
    fireEvent.dragEnd(line('Overview'), d);
    await waitFor(async () => {
      expect(await places(a, 'over')).toBe('kafka');
    });
    expect(within(row('Kafka')).getByRole('treeitem', { name: 'Overview' })).toBeInTheDocument();
  });

  it('from the tree onto Personal’s copy at the edge, which hears of it before the tree does', async () => {
    const a = api();
    await show('/t/demo/admin', [], a);
    const pin = document.querySelector('[data-tree-pin]');
    if (pin === null) throw new Error('no copy');
    const d = start('Overview');
    over(d, line('Shop'));
    expect(fireEvent.dragEnter(pin, d)).toBe(false);
    fireEvent.dragLeave(line('Shop'), { ...d, relatedTarget: pin });
    expect(target()).toEqual(['Personal']);
    fireEvent.drop(pin, d);
    fireEvent.dragEnd(line('Overview'), d);
    await waitFor(async () => {
      expect(await places(a, 'over')).toBe('personal');
    });
  });

  it('a drag whose row went away ends with the next move of the mouse', async () => {
    await show('/t/demo/admin');
    const d = start('Overview');
    over(d, line('Infra'));
    act(() => {
      window.dispatchEvent(new Event('pointermove'));
    });
    expect(document.querySelector('[data-dragged], [data-drop]')).toBeNull();
    expect(over(d, line('Infra'))).toBe(false);
  });
});

describe('unit:tree-undo', () => {
  it('shows the move at once, keeps the focus on the row, says it and takes it back', async () => {
    const a = api();
    const answer = held(a, 'moveBoard');
    const { user } = await show('/t/demo/admin', ['shop'], a);
    act(() => {
      row('Overview').focus();
    });
    drag('Overview', line('Shop'));
    expect(within(row('Shop')).getByRole('treeitem', { name: 'Overview' })).toHaveFocus();
    expect(status()).toBe('');
    // A read that began before the server had it changes nothing in the menu.
    await answer();
    expect(within(row('Shop')).getByRole('treeitem', { name: 'Overview' })).toHaveFocus();
    expect(status()).toBe('Moved “Overview” to Shop');
    expect(await places(a, 'over')).toBe('shop');
    vi.restoreAllMocks();
    await user.click(undo());
    await waitFor(() => {
      expect(status()).toBe('Moved “Overview” back to Shared');
    });
    expect(await places(a, 'over')).toBe('root');
  });

  it('a refused move puts the row back with the reason; another move beside it stays', async () => {
    const a = api();
    await show('/t/demo/admin', ['shop'], a);
    const answer = held(a, 'updateFolder');
    drag('Shop', line('Infra'));
    drag('Overview', line('Infra'));
    expect(names().indexOf('Shop')).toBe(-1);
    await waitFor(() => {
      expect(status()).toBe('Moved “Overview” to Infra');
    });
    // The tree was read again meanwhile, without the move that still waits.
    await settle(100);
    expect(names().indexOf('Shop')).toBe(-1);
    await answer(
      new ApiError('invalid', 'x', {
        fields: [{ pointer: '/parent', messageKey: 'folders.title.taken' }],
      }),
    );
    expect(row('Shop')).toHaveAttribute('aria-level', '2');
    expect(status()).toBe('“Shop” was not moved. “Infra” already has a folder with this name');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(names()).not.toContain('Overview');
    expect(await places(a, 'over')).toBe('infra');
  });
});

describe('unit:tree-undo (what the note says)', () => {
  it('a drag hides the note, which lies over rows; the row’s own next move ends its Undo', async () => {
    const a = api();
    await show('/t/demo/admin', ['shop'], a);
    drag('Overview', line('Shop'));
    await screen.findByRole('button', { name: 'Undo' });
    const other = start('Payments');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    fireEvent.dragEnd(line('Payments'), other);
    expect(undo()).toBeInTheDocument();
    held(a, 'moveBoard');
    drag('Overview', line('Infra'));
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('a lost connection: it is not known whether it was moved', async () => {
    const a = api();
    vi.spyOn(a, 'moveBoard').mockRejectedValue(new ApiError('network', 'x'));
    await show('/t/demo/admin', ['shop'], a);
    drag('Overview', line('Shop'));
    await waitFor(() => {
      expect(status()).toBe('No answer: “Overview” may have been moved or not');
    });
  });
});

describe('unit:area-moves (by drag)', () => {
  it('to Personal: the row waits where it is until the server agrees', async () => {
    const a = api();
    const answer = held(a, 'moveBoard');
    await show('/t/demo/admin', [], a);
    drag('Overview', line('Personal'));
    expect(names().indexOf('Overview')).toBeLessThan(names().indexOf('Personal'));
    expect(row('Overview')).toHaveAttribute('data-dragged');
    expect(start('Overview').begun).toBe(false);
    await answer();
    expect(names().indexOf('Overview')).toBeGreaterThan(names().indexOf('Personal'));
    expect(row('Overview')).not.toHaveAttribute('data-dragged');
    expect(status()).toBe('Moved “Overview” to Personal');
  });

  it('to Personal, private: the same question; Cancel leaves it shared', async () => {
    const a = personalApi({ private: true });
    const { user } = await show('/t/demo/admin', [], a);
    const sent = vi.spyOn(a, 'moveBoard').mockRejectedValue(question());
    drag('Overview', line('Mine'));
    const d = await dialog('Move “Overview” to Personal?');
    expect(d).toHaveTextContent('Other people can no longer open it.');
    expect(sent.mock.calls.map((c) => c[3])).toEqual([false]);
    await user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await noDialog();
    expect(names().indexOf('Overview')).toBeLessThan(names().indexOf('Personal'));
    expect(row('Overview')).not.toHaveAttribute('data-dragged');
    await waitFor(() => {
      expect(focused()).toBe('Overview');
    });
  });

  it('to Shared, private: nothing is sent before a press; the dialog says who will see how much', async () => {
    const a = personalApi({ private: true });
    await a.moveBoard('demo', 'mine', 'drafts');
    const { user } = await show('/t/demo/admin', [], a);
    const sent = vi.spyOn(a, 'updateFolder');
    drag('Drafts', line('Shop'));
    const d = await dialog('Move “Drafts”');
    expect(sent).not.toHaveBeenCalled();
    expect(within(d).getByRole('treeitem', { name: 'Shop' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(d).getByText('Everyone in the organisation will see its board.')).toHaveFocus();
    await user.click(within(d).getByRole('button', { name: 'Move' }));
    await noDialog();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(status()).toBe('Shared “Drafts”: everyone in the organisation sees it now');
  });

  it('to a folder that was shared elsewhere: the server asks, and nothing is public before the press', async () => {
    const a = personalApi({ private: true });
    const { user } = await show('/t/demo/admin', [], a);
    await a.updateFolder('demo', 'drafts', { parent: 'root', shares: 0 });
    drag('Mine', line('Drafts'));
    const d = await dialog('Move “Mine”');
    expect(within(d).getByText('Everyone in the organisation will see it.')).toHaveFocus();
    expect(await places(a, 'mine')).toBe('personal');
    const go = within(d).getByRole('button', { name: 'Move' });
    await waitFor(() => {
      expect(go).toBeEnabled();
    });
    await user.click(go);
    await noDialog();
    expect(await places(a, 'mine')).toBe('drafts');
  });

  it('a target that is shared while the pointer rests on it opens the dialog at the drop', async () => {
    const a = personalApi({ private: true });
    await show('/t/demo/admin', [], a);
    const sent = vi.spyOn(a, 'moveBoard');
    const d = start('Mine');
    over(d, line('Drafts'));
    await a.updateFolder('demo', 'drafts', { parent: 'root', shares: 0 });
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    await settle(200);
    fireEvent.drop(line('Drafts'), d);
    await dialog('Move “Mine”');
    expect(sent).not.toHaveBeenCalled();
  });

  it('beside a move that waits the press waits too, and then counts', async () => {
    const a = personalApi({ private: true });
    await a.moveBoard('demo', 'mine', 'drafts');
    await show('/t/demo/admin', ['drafts'], a);
    const answer = held(a, 'moveBoard');
    drag('Mine', line('Personal'));
    drag('Drafts', line('Shared'));
    const d = await dialog('Move “Drafts”');
    const go = within(d).getByRole('button', { name: 'Move' });
    expect(go).toBeDisabled();
    await answer(new ApiError('network', 'x'));
    expect(go).toBeEnabled();
    expect(d).toHaveTextContent('will see its board.');
  });

  it('to Shared while Personal is not private: moves at once', async () => {
    const a = personalApi();
    await show('/t/demo/admin', [], a);
    drag('Mine', line('Shared'));
    await waitFor(() => {
      expect(status()).toBe('Moved “Mine” to Shared');
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a question that comes while another dialog is open leaves it alone and says so', async () => {
    const a = api();
    const answer = held(a, 'moveBoard');
    const { user } = await show('/t/demo/admin', [], a);
    drag('Overview', line('Personal'));
    act(() => {
      row('Shop').focus();
    });
    await user.keyboard('{F2}');
    const d = await dialog('Rename folder');
    await answer(question({ count: 1, hidden: false }));
    expect(screen.getByRole('dialog')).toBe(d);
    expect(status()).toBe('“Overview” was not moved: it asks something first. Move it again.');
  });
});
