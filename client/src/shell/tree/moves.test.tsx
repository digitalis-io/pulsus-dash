/** Moves between Shared and Personal (#879, plan §7): `unit:area-moves` and `unit:privacy-words`. */
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/types';
import type { StubApi } from '../../api/StubApi';
import {
  api,
  dialog,
  focused,
  names,
  noDialog,
  personalApi,
  pick,
  row,
  settle,
  show,
  slowTree,
} from '../../test/boardTree';
import { invalidateMoved } from '../../boards/queries';
import { boardTreeLoader } from '../BoardsNav';
import { boardTreeMessages as messages } from '../../i18n/messages.boardTree';
import { buildModel } from './model';
import { lossOf, lossTexts, shareOf, type Loss } from './moves';

afterEach(() => {
  boardTreeLoader.reset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NONE = { count: 0, hidden: false };
const confirm = (loss: Partial<Loss>) =>
  new ApiError('conflict', 'x', {
    detail: { hint: { reason: 'confirm', boards: 1, links: NONE, filed: NONE, ...loss } },
  });
/** The server asks before a move to Personal, as if the board had alert rules. */
const asks = (a: StubApi, loss: Partial<Loss>) => {
  const move = a.moveBoard.bind(a);
  return vi.spyOn(a, 'moveBoard').mockImplementation(async (t, uid, to, yes, n) => {
    if (to === 'personal' && yes !== true) throw confirm(loss);
    return move(t, uid, to, yes, n);
  });
};
type User = Awaited<ReturnType<typeof show>>['user'];
const move = async (user: User, name: string, to: string): Promise<HTMLElement> => {
  const d = await pick(user, name, 'Move to…');
  await user.click(within(d).getByRole('treeitem', { name: to }));
  await user.click(within(d).getByRole('button', { name: 'Move' }));
  return d;
};
const status = () => document.querySelector('[data-tree-note] [role="status"]')?.textContent;
const undo = () => screen.getByRole('button', { name: 'Undo' });
const places = async (a: StubApi, uid: string) =>
  (await a.getBoardTree('demo')).boards.find((b) => b.uid === uid)?.folder;

describe('unit:area-moves', () => {
  it('nothing of a closed dialog runs once the menu has gone', async () => {
    const { user, view } = await show('/t/demo/admin', ['infra', 'kafka'], personalApi());
    const d = await pick(user, 'Lag', 'Move to…');
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((f) => {
      frames.set(++id, f);
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((x) => void frames.delete(x));
    const timers = vi.spyOn(window, 'setTimeout');
    await user.click(within(d).getByRole('button', { name: 'Cancel' }));
    expect(frames.size).toBeGreaterThan(0);
    view.unmount();
    timers.mockClear();
    for (const f of [...frames.values()]) f(0);
    expect(timers).not.toHaveBeenCalled();
  });

  const model = buildModel({
    folders: [{ uid: 'k', title: 'Kafka', parent: 'root' }],
    boards: [{ uid: 'l', title: 'Lag', folder: 'k' }],
    truncated: false,
  });
  const [kafka, lag] = [model.folders.get('k'), model.boards.get('l')];
  if (kafka === undefined || lag === undefined) throw new Error('no nodes');

  it('the question: what leaves Shared, or who loses it once Personal is private; rules always', () => {
    const rules = { count: 3, hidden: true };
    const loss = { boards: 12, links: rules, filed: { count: 2, hidden: false } };
    const lines = [
      '3 alert rules, and others you can’t see, lose their link and go on firing.',
      '2 alert rules filed in it move to the top level of Shared.',
    ];
    expect(lossTexts(loss, kafka, true)).toEqual([
      'Other people can no longer open its 12 boards.',
      ...lines,
    ]);
    expect(lossTexts(loss, kafka, false)).toEqual(['Its 12 boards leave Shared.', ...lines]);
    const hidden = { boards: 1, links: { count: 0, hidden: true }, filed: NONE };
    expect(lossTexts(hidden, lag, false)).toEqual([
      'It leaves Shared.',
      'Alert rules you can’t see lose their link and go on firing.',
    ]);
    const one = {
      boards: 1,
      links: { count: 1, hidden: false },
      filed: { count: 1, hidden: false },
    };
    expect(lossTexts(one, kafka, false)).toEqual([
      'Its board leaves Shared.',
      '1 alert rule loses its link and goes on firing.',
      '1 alert rule filed in it moves to the top level of Shared.',
    ]);
    expect(lossTexts(one, kafka, true)[0]).toBe('Other people can no longer open its board.');
    expect(lossTexts({ ...one, boards: 0 }, kafka, false)[0]).toBe('It leaves Shared.');
    expect(lossTexts({ ...one, boards: 0 }, kafka, true)[0]).toBe(
      'Other people can no longer open it.',
    );
    // No rule at all: then it can only be about people, whatever the tree said before.
    expect(lossTexts({ boards: 1, links: NONE, filed: NONE }, lag, false)).toEqual([
      'Other people can no longer open it.',
    ]);
  });

  it('only a confirm answer is a question', () => {
    expect(lossOf(confirm({ boards: 4 }))).toEqual({ boards: 4, links: NONE, filed: NONE });
    expect(lossOf(new ApiError('conflict', 'x'))).toBeNull();
    expect(lossOf(new ApiError('network', 'x'))).toBeNull();
    const bare = new ApiError('conflict', 'x', { detail: { hint: { reason: 'confirm' } } });
    expect(lossOf(bare)).toEqual({ boards: 0, links: NONE, filed: NONE });
  });

  it('to Personal: the server asks, a second Enter answers nothing, Cancel changes nothing', async () => {
    const a = api();
    const sent = asks(a, { links: { count: 3, hidden: false } });
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Overview', 'Personal');
    const d = await dialog('Move “Overview” to Personal?');
    expect(d).toHaveTextContent('3 alert rules lose their link and go on firing.');
    expect(d).toHaveTextContent('It leaves Shared.');
    expect(d).not.toHaveTextContent('Other people');
    await user.keyboard('{Enter}');
    expect(sent).toHaveBeenCalledTimes(1);
    await user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await noDialog();
    expect(await places(a, 'over')).toBe('root');
    expect(status()).toBe('');

    await move(user, 'Overview', 'Personal');
    const again = await dialog('Move “Overview” to Personal?');
    const go = () => within(again).getByRole('button', { name: 'Move to Personal' });
    await waitFor(() => {
      expect(go()).toBeEnabled();
    });
    await user.dblClick(go());
    await noDialog();
    expect(sent.mock.calls.map((c) => c[3])).toEqual([false, false, true]);
    expect(await places(a, 'over')).toBe('personal');
    expect(status()).toBe('Moved “Overview” to Personal');
  });

  it('to Shared: never asks; says who sees it only when Personal is private', async () => {
    const first = await show('/t/demo/admin', [], personalApi());
    await move(first.user, 'Mine', 'Shared');
    await noDialog();
    expect(status()).toBe('Moved “Mine” to Shared');
    first.view.unmount();
    const { user } = await show('/t/demo/admin', [], personalApi({ private: true }));
    await move(user, 'Mine', 'Shared');
    await noDialog();
    expect(status()).toBe('Shared “Mine”: everyone in the organisation sees it now');
  });

  it('Undo, with slow reads: the row goes back and keeps the focus', async () => {
    const a = api();
    slowTree(a);
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Overview', 'Personal');
    await noDialog();
    await settle();
    expect(focused()).toBe('Overview');
    await user.click(undo());
    await settle();
    expect(await places(a, 'over')).toBe('root');
    expect(status()).toBe('Moved “Overview” back to Shared');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(names().indexOf('Overview')).toBeLessThan(names().indexOf('Personal'));
    expect(focused()).toBe('Overview');
  });

  it('Undo of a move to Shared asks as the move does, also about boards alone', async () => {
    const a = personalApi({ private: true });
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Mine', 'Shared');
    await noDialog();
    const sent = asks(a, {});
    await user.click(undo());
    const d = await dialog('Move “Mine” to Personal?');
    expect(d).toHaveTextContent('Other people can no longer open it.');
    expect(await places(a, 'mine')).toBe('root');
    const go = () => within(d).getByRole('button', { name: 'Move to Personal' });
    await waitFor(() => {
      expect(go()).toBeEnabled();
    });
    await user.click(go());
    await noDialog();
    expect(sent.mock.calls.map((c) => c[3])).toEqual([false, true]);
    expect(status()).toBe('Moved “Mine” back to Personal');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('Undo of a move to Personal publishes nothing without a press, and says what stays', async () => {
    const a = personalApi({ private: true });
    asks(a, { filed: { count: 1, hidden: false } });
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Overview', 'Personal');
    const ask = await dialog('Move “Overview” to Personal?');
    const go = () => within(ask).getByRole('button', { name: 'Move to Personal' });
    await waitFor(() => {
      expect(go()).toBeEnabled();
    });
    await user.click(go());
    await noDialog();
    await user.click(undo());
    const d = await dialog('Move “Overview”');
    expect(within(d).getByText('Everyone in the organisation will see it.')).toHaveFocus();
    expect(await places(a, 'over')).toBe('personal');
    await user.click(within(d).getByRole('button', { name: 'Move' }));
    await noDialog();
    expect(await places(a, 'over')).toBe('root');
    expect(status()).toBe(
      'Moved “Overview” back to Shared. Its alert rules stay at the top level of Shared',
    );
  });

  it('Undo that would cost alert rules their link asks', async () => {
    const a = personalApi();
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Mine', 'Shared');
    await noDialog();
    asks(a, { links: { count: 1, hidden: false } });
    await user.click(undo());
    const d = await dialog('Move “Mine” to Personal?');
    expect(d).toHaveTextContent('1 alert rule loses its link');
    expect(await places(a, 'mine')).toBe('root');
  });

  it('a late question to an Undo leaves the dialog opened meanwhile alone', async () => {
    const a = personalApi();
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Mine', 'Shared');
    await noDialog();
    vi.spyOn(a, 'moveBoard').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 400));
      throw confirm({ links: { count: 1, hidden: false } });
    });
    await user.click(undo());
    const d = await pick(user, 'Shop', 'Rename');
    await settle(500);
    expect(screen.getByRole('dialog')).toBe(d);
    expect(status()).toBe('“Mine” was not moved back yet');
  });

  it.each([
    ['nothing to ask', {}],
    ['alert rules', { links: { count: 1, hidden: false } }],
  ])('Undo leaves a board that someone has moved on, and says so: %s', async (_what, loss) => {
    const a = personalApi({ private: true });
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Mine', 'Shared');
    await noDialog();
    await a.moveBoard('demo', 'mine', 'shop');
    const sent = asks(a, loss);
    await user.click(undo());
    await waitFor(() => {
      expect(status()).toBe('“Mine” has been moved to Shop since, and stays there');
    });
    expect(sent).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await places(a, 'mine')).toBe('shop');
  });

  it('Undo of a board that is gone says so', async () => {
    const a = api();
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Overview', 'Personal');
    await noDialog();
    const { etag } = await a.getBoard('demo', 'over');
    await a.deleteBoard('demo', 'over', etag);
    const sent = vi.spyOn(a, 'moveBoard');
    await user.click(undo());
    await waitFor(() => {
      expect(status()).toBe('This was deleted meanwhile.');
    });
    expect(sent).not.toHaveBeenCalled();
  });

  it('the question says that Personal is not private, while it is not', async () => {
    const a = api();
    asks(a, { links: { count: 1, hidden: false } });
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Overview', 'Personal');
    expect(await dialog('Move “Overview” to Personal?')).toHaveTextContent('Not private yet.');
    cleanup();
    const b = personalApi({ private: true });
    asks(b, {});
    const next = await show('/t/demo/admin', [], b);
    await move(next.user, 'Overview', 'Personal');
    expect(await dialog('Move “Overview” to Personal?')).not.toHaveTextContent('Not private yet.');
  });

  it('an Undo whose question comes after the menu was collapsed is offered again', async () => {
    const a = personalApi();
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Mine', 'Shared');
    await noDialog();
    vi.spyOn(a, 'moveBoard').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 200));
      throw confirm({ links: { count: 1, hidden: false } });
    });
    await user.click(undo());
    await user.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    await settle(400);
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    await waitFor(() => {
      expect(status()).toBe('“Mine” was not moved back yet');
    });
    await user.click(undo());
    expect(await dialog('Move “Mine” to Personal?')).toHaveTextContent('1 alert rule');
  });

  it('after a move between the areas a rule seen before is read again; an open one stays', async () => {
    const qc = new QueryClient();
    qc.setQueryData(['alertRule', 'closed'], { title: 'closed' });
    qc.setQueryData(['alertRule', 'open'], { title: 'open' });
    const read = vi.fn(() => Promise.resolve({ title: 'new' }));
    const open = new QueryObserver(qc, {
      queryKey: ['alertRule', 'open'],
      queryFn: read,
      staleTime: Infinity,
    });
    const end = open.subscribe(() => undefined);
    await invalidateMoved(qc, false);
    expect(qc.getQueryData(['alertRule', 'closed'])).toBeDefined();
    await invalidateMoved(qc, true);
    expect(qc.getQueryData(['alertRule', 'closed'])).toBeUndefined();
    expect(qc.getQueryData(['alertRule', 'open'])).toEqual({ title: 'open' });
    expect(read).not.toHaveBeenCalled();
    end();
  });

  it('Undo when the old folder is gone changes nothing and says so', async () => {
    const a = api();
    const { user } = await show('/t/demo/admin', ['shop'], a);
    await move(user, 'Carts', 'Personal');
    await noDialog();
    await a.deleteFolder('demo', 'shop');
    await user.click(undo());
    await waitFor(() => {
      expect(status()).toBe('Its old folder is gone. “Carts” stays where it is');
    });
    expect(await places(a, 'carts')).toBe('personal');
  });

  it('Undo stays 8 s, and as long as it is pointed at or has the focus', async () => {
    const { user } = await show('/t/demo/admin');
    await move(user, 'Overview', 'Personal');
    await noDialog();
    vi.useFakeTimers();
    // The line's timer begins again under the fake clock.
    act(() => {
      undo().focus();
    });
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(undo()).toBeInTheDocument();
    act(() => {
      row('Shared').focus();
    });
    act(() => {
      vi.advanceTimersByTime(7_900);
    });
    expect(undo()).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });
});

describe('unit:area-moves (who will see it)', () => {
  it('a folder to Shared: how many boards everyone will see; nothing while it is not private', async () => {
    const seed = async (o: { private?: true }) => {
      const a = personalApi(o);
      await a.moveBoard('demo', 'mine', 'drafts');
      await a.createFolder('demo', 'Old', 'drafts');
      const old = (await a.getBoardTree('demo')).folders.find((x) => x.title === 'Old');
      await a.moveBoard('demo', 'pay', old?.uid ?? '', true);
      return a;
    };
    const { user } = await show('/t/demo/admin', [], await seed({ private: true }));
    const d = await pick(user, 'Drafts', 'Move to…');
    expect(d).not.toHaveTextContent('Everyone');
    await user.click(within(d).getByRole('treeitem', { name: 'Shop' }));
    expect(d).toHaveTextContent('Everyone in the organisation will see its 2 boards.');
    cleanup();
    const open = await show('/t/demo/admin', [], await seed({}));
    const e = await pick(open.user, 'Drafts', 'Move to…');
    await open.user.click(within(e).getByRole('treeitem', { name: 'Shop' }));
    expect(e).not.toHaveTextContent('Everyone in');
  });
});

describe('unit:area-share', () => {
  /** The board's area as the server has it. */
  const areaIs = async (a: StubApi, uid: string): Promise<string | undefined> => {
    const { boards, folders } = await a.getBoardTree('demo');
    let at = boards.find((b) => b.uid === uid)?.folder;
    for (let f = folders.find((x) => x.uid === at); f; f = folders.find((x) => x.uid === at))
      at = f.parent;
    return at;
  };
  const read = () =>
    act(async () => {
      window.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 200));
    });

  it('Undo into a folder that was shared since waits for a press', async () => {
    const a = personalApi({ private: true });
    await a.moveBoard('demo', 'mine', 'drafts');
    const { user } = await show('/t/demo/admin', ['drafts'], a);
    await move(user, 'Mine', 'Personal');
    await noDialog();
    await a.updateFolder('demo', 'drafts', { parent: 'root', shares: 0 });
    await user.click(undo());
    const d = await dialog('Move “Mine”');
    expect(within(d).getByText('Everyone in the organisation will see it.')).toHaveFocus();
    expect(await areaIs(a, 'mine')).toBe('personal');
    await user.click(within(d).getByRole('button', { name: 'Move' }));
    await noDialog();
    expect(status()).toBe('Moved “Mine” back to Drafts');
  });

  it('a chosen folder that goes to the other area is not chosen any more', async () => {
    const a = personalApi({ private: true });
    const { user } = await show('/t/demo/admin', [], a);
    const d = await pick(user, 'Mine', 'Move to…');
    await user.click(within(d).getByRole('treeitem', { name: 'Drafts' }));
    await a.updateFolder('demo', 'drafts', { parent: 'root', shares: 0 });
    await read();
    expect(within(d).getByRole('button', { name: 'Move' })).toBeDisabled();
    expect(d).toHaveTextContent('“Drafts” is no longer in Personal');
    await user.click(within(d).getByRole('treeitem', { name: 'Drafts' }));
    expect(d).toHaveTextContent('Everyone in the organisation will see it.');
    // Who chooses it here stays where they are, and hears it as news.
    expect(within(d).getByRole('treeitem', { name: 'Drafts' })).toHaveFocus();
    expect(within(d).getByText('Everyone in the organisation will see it.')).not.toHaveAttribute(
      'aria-live',
    );
  });

  it('with an old tree the server asks; its number stands, and a double click answers nothing', async () => {
    const a = personalApi({ private: true });
    await a.moveBoard('demo', 'mine', 'drafts');
    const { user } = await show('/t/demo/admin', [], a);
    const d = await pick(user, 'Drafts', 'Move to…');
    await user.click(within(d).getByRole('treeitem', { name: 'Shop' }));
    expect(d).toHaveTextContent('will see its board.');
    // Another device puts one more board in.
    await a.moveBoard('demo', 'pay', 'drafts', true);
    const sent = vi.spyOn(a, 'updateFolder');
    const go = within(d).getByRole('button', { name: 'Move' });
    await user.click(go);
    await waitFor(() => {
      expect(d).toHaveTextContent(
        'Not moved yet. Everyone in the organisation will see its 2 boards.',
      );
    });
    expect(go).toBeDisabled();
    expect(sent.mock.calls.map((c) => c[2])).toEqual([{ parent: 'shop', shares: 1 }]);
    await waitFor(() => {
      expect(go).toBeEnabled();
    });
    // Enter that is still held since the first question answers nothing.
    const shop = within(d).getByRole('treeitem', { name: 'Shop' });
    fireEvent.keyDown(shop, { key: 'Enter', repeat: true });
    expect(sent).toHaveBeenCalledTimes(1);
    await user.click(go);
    await noDialog();
    expect(sent.mock.calls.at(-1)?.[2]).toEqual({ parent: 'shop', shares: 2 });
  });

  it('asked what others lose, answered that they would see it: the dialog says so before the next press', async () => {
    const a = personalApi({ private: true });
    const { user } = await show('/t/demo/admin', [], a);
    await move(user, 'Overview', 'Drafts');
    const d = await dialog('Move “Overview” to Personal / Drafts?');
    const sent = vi.spyOn(a, 'moveBoard');
    // On another device the board goes to Personal, and Drafts to Shared.
    await a.moveBoard('demo', 'over', 'personal', true);
    await a.updateFolder('demo', 'drafts', { parent: 'root', shares: 0 });
    sent.mockClear();
    const lose = () => within(d).getByRole('button', { name: 'Move to Personal' });
    await waitFor(() => {
      expect(lose()).toBeEnabled();
    });
    await user.click(lose());
    const then = await dialog('Move “Overview”');
    expect(then).toHaveTextContent('Everyone in the organisation will see it.');
    expect(then).not.toHaveTextContent('Other people can no longer open');
    expect(await areaIs(a, 'over')).toBe('personal');
    const go = within(then).getByRole('button', { name: 'Move' });
    await waitFor(() => {
      expect(go).toBeEnabled();
    });
    act(() => {
      go.focus();
    });
    await user.keyboard('{Enter}');
    await noDialog();
    expect(sent.mock.calls.map((c) => c.slice(3))).toEqual([
      [true, undefined],
      [false, 1],
    ]);
  });

  it('asked who will see it, answered that others lose it: likewise', async () => {
    const a = personalApi({ private: true });
    const { user } = await show('/t/demo/admin', [], a);
    const d = await pick(user, 'Mine', 'Move to…');
    await user.click(within(d).getByRole('treeitem', { name: 'Shop' }));
    expect(d).toHaveTextContent('Everyone in the organisation will see it.');
    // On another device the board goes to Shared, and Shop to Personal.
    await a.moveBoard('demo', 'mine', 'root', false, 1);
    await a.updateFolder('demo', 'shop', { parent: 'personal', confirm: true });
    const sent = vi.spyOn(a, 'moveBoard');
    await user.click(within(d).getByRole('button', { name: 'Move' }));
    const then = await dialog(/^Move “Mine” to .*Shop\?$/);
    expect(then).toHaveTextContent('Other people can no longer open it.');
    expect(then).not.toHaveTextContent('Everyone');
    const go = () => within(then).getByRole('button', { name: 'Move to Personal' });
    await waitFor(() => {
      expect(go()).toBeEnabled();
    });
    act(() => {
      go().focus();
    });
    await user.keyboard('{Enter}');
    await noDialog();
    expect(sent.mock.calls.map((c) => c.slice(3))).toEqual([
      [false, 1],
      [true, undefined],
    ]);
    expect(await areaIs(a, 'mine')).toBe('personal');
  });

  it('a failure after the question can be tried again', async () => {
    const a = personalApi();
    const { user } = await show('/t/demo/admin', [], a);
    vi.spyOn(a, 'moveBoard')
      .mockRejectedValueOnce(confirm({ links: { count: 1, hidden: false } }))
      .mockRejectedValueOnce(new ApiError('network', 'x'));
    await move(user, 'Overview', 'Personal');
    const d = await dialog('Move “Overview” to Personal?');
    const go = () => within(d).getByRole('button', { name: 'Move to Personal' });
    await waitFor(() => {
      expect(go()).toBeEnabled();
    });
    await user.click(go());
    await waitFor(() => {
      expect(d).toHaveTextContent('The change could not be saved. Try again.');
    });
    await waitFor(() => {
      expect(go()).toBeEnabled();
    });
  });

  it.each([
    ['in the dialog', true],
    ['by a move without one', false],
  ])('what others lose has the focus, and keeps it, when the server asks: %s', async (_, isIn) => {
    const a = personalApi();
    const { user } = await show('/t/demo/admin', [], a);
    if (isIn) {
      vi.spyOn(a, 'moveBoard').mockRejectedValueOnce(
        confirm({ links: { count: 1, hidden: false } }),
      );
      await move(user, 'Overview', 'Personal');
    } else {
      await move(user, 'Mine', 'Shared');
      await noDialog();
      vi.spyOn(a, 'moveBoard').mockRejectedValueOnce(
        confirm({ links: { count: 1, hidden: false } }),
      );
      await user.click(undo());
    }
    await dialog(`Move “${isIn ? 'Overview' : 'Mine'}” to Personal?`);
    await act(async () => {
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    });
    expect(document.activeElement).toHaveTextContent(/1 alert rule loses its link/);
    expect(document.activeElement).not.toHaveRole('dialog');
  });

  it('only a share answer is that question', () => {
    const e = (hint: object) =>
      new ApiError('conflict', 'x', { detail: { hint: hint as Record<string, unknown> } });
    expect(shareOf(e({ reason: 'share', boards: 3 }))).toBe(3);
    expect(shareOf(e({ reason: 'confirm', boards: 3 }))).toBeNull();
    expect(lossOf(e({ reason: 'share', boards: 3 }))).toBeNull();
  });
});

describe('unit:privacy-words', () => {
  it('no text of the tree claims privacy', () => {
    for (const [id, text] of Object.entries(messages))
      expect(text.replace(/^Not private yet\.|^Only you can open it\./, ''), id).not.toMatch(
        /only you|private/i,
      );
  });

  it('nor does a page with Personal, but for the notice', async () => {
    const { user } = await show('/t/demo/boards', [], personalApi());
    await settle(50);
    const page = document.body.textContent.replaceAll(/Not private yet\./g, '');
    expect(page).not.toMatch(/only you|private/i);
    const d = await pick(user, 'Mine', 'Move to…');
    expect(d.textContent).not.toMatch(/only you|private/i);
  });
});
