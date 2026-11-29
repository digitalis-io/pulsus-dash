/**
 * Edit panel from View mode edits that one panel: the board keeps its View chrome (no Edit
 * toolbar, no Move or resize, no drag handles). Closing the editor saves a change and returns to
 * View mode, or just returns without a change; a failed save keeps the dialog open with its status.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STUB_CONFLICT_SAVE_KEY, StubApi } from '../../api/StubApi';
import { ApiError } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { editorOn, openBoard, ready, settled, show } from '../../test/boardPanelKit';
import { deferred, panel } from '../../test/boardTestKit';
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

async function soloEditor() {
  const t = openBoard([
    panel('p-1', 'Requests', 'http_requests_total'),
    panel('p-2', 'Errors', 'http_errors_total'),
  ]);
  t.range.mockResolvedValue(R_A);
  const save = vi.spyOn(t.api, 'saveBoard');
  await ready('Requests', 'Errors');
  show('Requests', 'Errors');
  await settled(t, 'Requests');
  const d = await editorOn(t, 'Requests');
  return { t, d, save };
}

const rename = (d: HTMLElement, value: string): void => {
  fireEvent.change(within(d).getByRole('textbox', { name: 'Title' }), { target: { value } });
};

/** Closed, in View mode, with focus on the panel's Panel menu (as after an Edit-mode close). */
async function backInView(title: string): Promise<void> {
  await waitFor(() => {
    expect(screen.queryByRole('dialog', { name: 'Edit panel' })).toBeNull();
  });
  expect(screen.getByRole('button', { name: 'Edit board' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
  await waitFor(() => {
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: `Panel menu: ${title}` }),
    );
  });
}

describe('Edit panel from View mode', () => {
  it('shows no Edit toolbar, no Move or resize and no drag handle', async () => {
    const { d } = await soloEditor();
    expect(d).toBeInTheDocument();
    // The board behind the modal is aria-hidden: `hidden` finds what is there at all.
    expect(screen.getByRole('button', { name: 'Edit board', hidden: true })).toBeInTheDocument();
    for (const name of ['Save', 'Discard']) {
      expect(screen.queryByRole('button', { name, hidden: true })).toBeNull();
    }
    expect(screen.queryAllByRole('button', { name: 'Done', hidden: true })).toEqual([
      within(d).getByRole('button', { name: 'Done' }),
    ]);
    expect(screen.queryByRole('button', { name: /^Move or resize/, hidden: true })).toBeNull();
    expect(document.querySelectorAll('[data-drag-handle]')).toHaveLength(0);
  });

  it('Done with a change saves it, open until it lands, and returns to View mode', async () => {
    const { t, d, save } = await soloEditor();
    const gate = deferred<undefined>();
    save.mockImplementationOnce((...a: Parameters<StubApi['saveBoard']>) =>
      gate.promise.then(() => StubApi.prototype.saveBoard.apply(t.api, a)),
    );
    rename(d, 'Requests now');
    await t.user.click(within(d).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole('dialog', { name: 'Edit panel' })).toBe(d);
    expect(within(d).getByRole('status', { name: 'Save status' })).toHaveTextContent('Saving');
    await act(async () => {
      gate.resolve(undefined);
      await Promise.resolve();
    });
    expect(save.mock.calls[0]?.[3].panels.map((p) => p.title)).toEqual(['Requests now', 'Errors']);
    await backInView('Requests now');
  });

  it('Esc without a change returns to View mode and saves nothing', async () => {
    const { t, save } = await soloEditor();
    // Esc in the Query field moves to Run query; the next Esc closes the dialog (T09-004).
    await t.user.keyboard('{Escape}');
    if (screen.queryByRole('dialog', { name: 'Edit panel' }) !== null) {
      await t.user.keyboard('{Escape}');
    }
    await backInView('Requests');
    expect(save).not.toHaveBeenCalled();
  });

  it('a failed save keeps the dialog open with its status; a later close saves', async () => {
    const { t, d, save } = await soloEditor();
    save.mockImplementationOnce(() => Promise.reject(new ApiError('network', 'down')));
    rename(d, 'Requests now');
    await t.user.click(within(d).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(within(d).getByRole('status', { name: 'Save status' })).toHaveTextContent(
        'Could not save. Your changes are kept.',
      );
    });
    expect(screen.getByRole('dialog', { name: 'Edit panel' })).toBe(d);
    expect(within(d).getByRole('textbox', { name: 'Title' })).toHaveValue('Requests now');
    expect(document.querySelectorAll('[data-drag-handle]')).toHaveLength(0);
    await t.user.click(within(d).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(2);
    });
    await backInView('Requests now');
  });

  it.each(['Save mine as a new version', 'Discard mine and load theirs'] as const)(
    'a conflict on close: %s returns to View mode',
    async (choice) => {
      localStorage.setItem(STUB_CONFLICT_SAVE_KEY, '1');
      const { t, d, save } = await soloEditor();
      rename(d, 'Requests now');
      await t.user.click(within(d).getByRole('button', { name: 'Done' }));
      const c = await screen.findByRole('dialog', { name: 'This board was changed' });
      expect(document.body.contains(d)).toBe(true);
      localStorage.removeItem(STUB_CONFLICT_SAVE_KEY);
      await t.user.click(within(c).getByRole('button', { name: choice }));
      const title = choice === 'Save mine as a new version' ? 'Requests now' : 'Requests';
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull();
      });
      expect(screen.getByRole('button', { name: 'Edit board' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
      expect(screen.getByRole('button', { name: `Panel menu: ${title}` })).toBeInTheDocument();
      expect(save).toHaveBeenCalledTimes(choice === 'Save mine as a new version' ? 2 : 1);
    },
  );
});
