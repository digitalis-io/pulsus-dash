/** `unit:board-restore` (SRF-023): restoring a version: what is said before, somebody who saved meanwhile, refusals, and Undo. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardHistoryApi, BoardRestorePreview } from '../../../api/boardHistory';
import { StubApi } from '../../../api/StubApi';
import { ApiError, BoardConflictError } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { renderApp } from '../../../test/renderApp';
import { defaultSeed } from '../../../api/stubData';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(installResizeObserver);
afterEach(cleanup);

const row = (n: number): Promise<HTMLElement> =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[data-version="${String(n)}"]`);
    if (el === null) throw new Error(`no row of version ${String(n)}`);
    return el;
  });
const preview = (more: Partial<BoardRestorePreview> = {}): BoardRestorePreview => ({
  version: 13,
  same: false,
  private: false,
  changes: {
    items: [{ what: 'panel', did: 'removed', id: 'p-9', name: 'Queue' }],
    more: 0,
  },
  rules: { items: [], hidden: false },
  ...more,
});

/** The stub's history; previews and restores are what a test says, or the stub's own. */
class Restoring extends StubApi {
  readonly preview = vi.fn<BoardHistoryApi['previewRestore']>();
  readonly restore = vi.fn<BoardHistoryApi['restore']>();
  override async boardHistory() {
    const own = await super.boardHistory();
    if (this.preview.getMockImplementation() === undefined)
      this.preview.mockImplementation((...a) => own.previewRestore(...a));
    if (this.restore.getMockImplementation() === undefined)
      this.restore.mockImplementation((...a) => own.restore(...a));
    return Object.assign(Object.create(own) as typeof own, {
      previewRestore: this.preview,
      restore: this.restore,
    });
  }
}
async function ask(api = new Restoring(), n = 13) {
  const all = renderApp('/t/demo/board/b-1/history', { api });
  const button = within(await row(n)).getByRole('button', {
    name: `Restore version ${String(n)}…`,
  });
  await all.user.click(button);
  const dialog = await screen.findByRole('dialog', { name: `Restore version ${String(n)}?` });
  return {
    ...all,
    api,
    dialog,
    go: (name = 'Restore') => within(dialog).getByRole('button', { name }),
  };
}
/** So long the dialog takes no answer to a new question. */
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const ready = (go: (name?: string) => HTMLElement, name?: string) =>
  waitFor(() => {
    expect(go(name)).toBeEnabled();
  });

describe('unit:board-restore', () => {
  it('says what changes, restores it with the note, and takes it back', async () => {
    const { user, dialog, go, api } = await ask();
    await ready(go);
    expect(dialog).toHaveTextContent('The board becomes as you saved it on 18 Nov 2026 at 09:02');
    expect(
      within(dialog).getByRole('list', { name: 'What changes on the board' }),
    ).toHaveTextContent('Request rate gets its earlier query back');
    await user.type(within(dialog).getByLabelText('Why? (optional)'), ' too slow ');
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Version 15 is live. It is as version 13 was.')).toBeVisible();
    expect(api.restore).toHaveBeenLastCalledWith('b-1', 13, '1', { message: 'too slow' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    const live = await row(15);
    expect(live).toHaveTextContent('Restored version 13');
    expect(live).toHaveTextContent('too slow');
    expect(live).toHaveTextContent('Live');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Version 16 is live. It is as version 14 was.')).toBeVisible();
    expect(api.restore).toHaveBeenLastCalledWith('b-1', 14, '2', {});
    expect(screen.getByRole('region', { name: /^Versions of the board/ })).toHaveFocus();
  });

  it('offers it of no live version, of no deleted board, and to nobody who may only read', async () => {
    const first = renderApp('/t/demo/board/b-1/history');
    expect(within(await row(14)).queryByRole('button', { name: /^Restore/ })).toBeNull();
    expect(within(await row(3)).getByRole('button', { name: /^Restore/ })).toBeVisible();
    first.view.unmount();

    const seed = structuredClone(defaultSeed);
    const reader = renderApp('/t/demo/board/b-1/history', {
      api: new StubApi({ ...seed, session: { ...seed.session, permissions: [] } }),
    });
    await row(13);
    expect(screen.queryByRole('button', { name: /^Restore/ })).toBeNull();
    reader.view.unmount();

    const api = new StubApi();
    await api.deleteBoard('demo', 'b-1', '1');
    renderApp('/t/demo/board/b-1/history', { api });
    await row(13);
    expect(screen.queryByRole('button', { name: /^Restore/ })).toBeNull();
  });

  it('names the alert rules that lose their panel, and the hidden ones as others', async () => {
    const api = new Restoring();
    const rule = { uid: 'r-1', state: 'firing', panel: 'p-9' } as const;
    api.preview.mockResolvedValue(
      preview({
        rules: {
          items: [
            {
              ...rule,
              title: 'Queue is long',
              panelTitle: 'Queue',
              after: 'unlinked',
              reason: 'panelRemoved',
            },
            { ...rule, uid: 'r-2', title: 'Busy', panelTitle: '', after: 'drifted' },
          ],
          hidden: true,
        },
      }),
    );
    const { dialog, go } = await ask(api);
    await ready(go);
    expect(dialog).toHaveTextContent(
      '1 alert rule loses its panel. 1 alert rule will differ from its panel. There are others that you can’t see. They go on checking',
    );
    expect(dialog).toHaveTextContent('firingQueue is long: Queue goes away');
    expect(dialog).toHaveTextContent('Busy: a panel without a title will ask something else');
  });

  it('only hidden rules are told without names', async () => {
    const api = new Restoring();
    api.preview.mockResolvedValue(preview({ rules: { items: [], hidden: true } }));
    const { dialog, go } = await ask(api);
    await ready(go);
    expect(dialog).toHaveTextContent('Alert rules that you can’t see lose their panel');
  });

  it('goes over what somebody saved meanwhile only once it has said so', async () => {
    const api = new Restoring();
    const head = await api.getBoard('demo', 'b-1');
    api.preview.mockResolvedValue(preview());
    api.restore.mockRejectedValueOnce(
      new BoardConflictError({ ...head, version: 15, etag: '7', updatedBy: 'Ben' }),
    );
    const { user, dialog, go } = await ask(api);
    await ready(go);
    await user.click(go());
    expect(await within(dialog).findByRole('status')).toHaveTextContent(
      'Ben saved version 15 meanwhile. Restoring goes over that too.',
    );
    await waitFor(() => {
      expect(api.preview).toHaveBeenCalledTimes(2);
    });
    expect(api.restore).toHaveBeenCalledTimes(1);
    api.restore.mockResolvedValueOnce({
      board: { ...head, version: 16, etag: '8' },
      changed: true,
    });
    await ready(go, 'Restore over version 15');
    await user.click(go('Restore over version 15'));
    await screen.findByText('Version 16 is live. It is as version 13 was.');
    expect(api.restore).toHaveBeenLastCalledWith('b-1', 13, '7', {});
  });

  it('asks before others see what was written in Personal, as the preview says it', async () => {
    const api = new Restoring();
    api.preview.mockResolvedValueOnce(preview()).mockResolvedValue(preview({ private: true }));
    api.restore.mockRejectedValueOnce(
      new ApiError('conflict', 'private', { detail: { hint: { reason: 'private' } } }),
    );
    const { user, dialog, go } = await ask(api);
    await ready(go);
    await user.click(go());
    expect(api.restore).toHaveBeenLastCalledWith('b-1', 13, '1', {});
    const say = 'Everyone who can open the board will see it.';
    await waitFor(() => {
      expect(dialog).toHaveTextContent(say);
    });
    api.restore.mockRejectedValueOnce(new ApiError('unavailable', 'x'));
    await ready(go, 'Restore and show it');
    await user.click(go('Restore and show it'));
    expect(api.restore).toHaveBeenLastCalledWith('b-1', 13, '1', { showPrivate: true });
    await waitFor(() => {
      expect(document.activeElement).toHaveTextContent(
        'The version could not be restored. Try again.',
      );
    });
  });

  const refusals = async (api: StubApi) => {
    const head = await api.getBoard('demo', 'b-1');
    return [
      [
        'Restore over version 15',
        new BoardConflictError({ ...head, version: 15, etag: '7', updatedBy: 'Ben' }),
      ],
      [
        'Restore and show it',
        new ApiError('conflict', 'x', { detail: { hint: { reason: 'private' } } }),
      ],
    ] as const;
  };
  it.each([0, 1])(
    'after refusal %i a second click, a held Enter and a held button confirm nothing',
    async (i) => {
      const api = new Restoring();
      const all = await refusals(api);
      const [name, refusal] = i === 0 ? all[0] : all[1];
      api.preview.mockResolvedValueOnce(preview()).mockResolvedValue(preview({ private: i === 1 }));
      api.restore.mockRejectedValueOnce(refusal);
      const { user, dialog, go } = await ask(api);
      await ready(go);
      const first = go();
      await user.click(first);
      const next = await within(dialog).findByRole('button', { name });
      // What is asked has the focus, not its answer.
      expect(within(dialog).getByText(/^(Ben saved|This version was)/).parentElement).toHaveFocus();
      // The second click of a double click, on what is there now.
      await user.click(next);
      await wait(150);
      await user.click(next);
      // A press that began before the question, and ends once it may be answered.
      await user.pointer({ keys: '[MouseLeft>]', target: next });
      await ready(go, name);
      await user.pointer({ keys: '[/MouseLeft]', target: go(name) });
      // A key that is held sends nothing anywhere in the dialog.
      const why = within(dialog).getByLabelText('Why? (optional)');
      expect(fireEvent.keyDown(why, { key: 'Enter', repeat: true })).toBe(false);
      expect(api.restore).toHaveBeenCalledTimes(1);
      api.restore.mockRejectedValueOnce(new ApiError('unavailable', 'x'));
      await user.type(why, 'x{Enter}');
      expect(api.restore).toHaveBeenCalledTimes(2);
    },
  );

  it('a board that came to Shared, and whose changes can’t be read again, can’t be restored yet', async () => {
    const api = new Restoring();
    api.preview
      .mockResolvedValueOnce(preview())
      .mockRejectedValueOnce(new ApiError('unavailable', 'x'))
      .mockResolvedValue(preview({ private: true }));
    api.restore.mockRejectedValueOnce(
      new ApiError('conflict', 'x', { detail: { hint: { reason: 'private' } } }),
    );
    const { user, dialog, go } = await ask(api);
    await ready(go);
    await user.click(go());
    expect(await within(dialog).findByText(/^What a restore would change can’t/)).toBeVisible();
    expect(go()).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await ready(go, 'Restore and show it');
  });

  it('says that it isn’t known when the answer was lost, and reads the list again', async () => {
    const api = new Restoring();
    const { user, go } = await ask(api);
    await ready(go);
    api.restore.mockImplementationOnce(async () => {
      const b = await api.getBoard('demo', 'b-1');
      await api.saveBoard('demo', 'b-1', b.etag, { ...b.spec, title: 'Restored' });
      throw new ApiError('network', 'lost');
    });
    await user.click(go());
    await waitFor(() => {
      expect(document.activeElement).toHaveTextContent(
        'No answer came: the version may be restored or not. The list shows it. You can also press again: it is restored once at most.',
      );
    });
    expect(await row(15)).toHaveTextContent('Live');
  });

  it.each([
    ['forbidden', 'You may not change this board any more, so the version was not restored.'],
    ['invalid', 'The version could not be restored: the server refused it.'],
    ['unknown', /^No answer came/],
    ['badResponse', /^No answer came/],
  ] as const)('tells a clear refusal from an answer that didn’t come: %s', async (kind, text) => {
    const api = new Restoring();
    const { user, go } = await ask(api);
    await ready(go);
    api.restore.mockRejectedValueOnce(new ApiError(kind, 'x'));
    await user.click(go());
    await waitFor(() => {
      expect(document.activeElement).toHaveTextContent(text);
    });
  });

  it('gives the focus to the list when the restored row goes into a fold', async () => {
    const api = new StubApi();
    const b = await api.getBoard('demo', 'b-2');
    for (const [i, title] of ['One', 'Two'].entries())
      await api.saveBoard('demo', 'b-2', String(i + 1), { ...b.spec, title });
    const { user } = renderApp('/t/demo/board/b-2/history', { api });
    await user.click(within(await row(2)).getByRole('button', { name: 'Restore version 2…' }));
    const dialog = await screen.findByRole('dialog');
    const go = within(dialog).getByRole('button', { name: 'Restore' });
    await ready(() => go);
    await user.click(go);
    await row(4);
    expect(document.querySelector('[data-version="2"]')).toBeNull();
    await waitFor(() => {
      expect(screen.getByRole('region', { name: /^Versions of the board/ })).toHaveFocus();
    });
  });

  it.each([
    [{ reason: 'version_unreadable', why: 'newer', version: 14 }, /^Version 14 comes from a newer/],
    [{ reason: 'version_unreadable', why: 'invalid', version: 13 }, /^Version 13 doesn’t follow/],
    [{ reason: 'version_unreadable', why: 'gone', version: 13 }, /^The content of version 13 is/],
  ])('says why nothing can be restored: %j', async (hint, text) => {
    const api = new Restoring();
    api.preview.mockRejectedValue(new ApiError('conflict', 'x', { detail: { hint } }));
    const { dialog, go } = await ask(api);
    expect(await within(dialog).findByText(text)).toBeVisible();
    expect(go()).toBeDisabled();
  });

  it('has nothing to restore when the board already is as the version', async () => {
    const api = new Restoring();
    api.preview.mockResolvedValue(preview({ same: true, changes: { items: [], more: 0 } }));
    const { dialog, go } = await ask(api);
    expect(await within(dialog).findByText(/^The board already is as version 13/)).toBeVisible();
    expect(go()).toBeDisabled();
  });

  it('an Undo whose answer is lost is told as not known, and the list is read again', async () => {
    const { user, go, api } = await ask();
    await ready(go);
    await user.click(go());
    const undo = await screen.findByRole('button', { name: 'Undo' });
    await row(15);
    api.restore.mockImplementationOnce(async () => {
      const b = await api.getBoard('demo', 'b-1');
      await api.saveBoard('demo', 'b-1', b.etag, { ...b.spec, title: 'As before' });
      throw new ApiError('network', 'lost');
    });
    await user.click(undo);
    expect(
      await screen.findByText(
        'No answer came: it may be undone or not. The list shows it. Else restore version 14 from there.',
      ),
    ).toBeVisible();
    expect(await row(16)).toHaveTextContent('Live');
  });

  it('an Undo that comes too late changes nothing and says what to do', async () => {
    const { user, go, api } = await ask();
    await ready(go);
    await user.click(go());
    const undo = await screen.findByRole('button', { name: 'Undo' });
    const b = await api.getBoard('demo', 'b-1');
    await api.saveBoard('demo', 'b-1', b.etag, { ...b.spec, title: 'Mine' });
    await user.click(undo);
    expect(
      await screen.findByText(/^Somebody has saved the board since. To undo, restore version 14/),
    ).toBeVisible();
    expect((await api.getBoard('demo', 'b-1')).title).toBe('Mine');
  });
});
