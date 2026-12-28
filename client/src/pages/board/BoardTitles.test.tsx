/**
 * The titles of a board's panels and sections with a variable (#888 A3c, SRF-080): every place that names one
 * shows the picked values, and another pick changes the names alone.
 */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSpec, BoardVariable, DataPanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { keyHash } from '../../dev/keyHash';
import {
  ABS,
  closeMenu,
  editorInEdit,
  flush,
  frameOf,
  openBoard,
  openMenu,
  ready,
  show,
  type Board,
} from '../../test/boardPanelKit';
import { panel, panelOf, stubBoard } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installGridLayout } from '../../test/fakeLayout';
import { F } from '../../test/fakePromSource';
import { installResizeObserver, resizeAll } from '../../test/fakeResizeObserver';
import { BY_VERSION_Q, R_A, rangeByVersion } from '../../test/rangeFixtures';
import { seedWith } from '../../test/seeds';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));
vi.setConfig({ testTimeout: 60_000 });

let restoreLayout: () => void = () => undefined;

beforeEach(() => {
  restoreLayout = installGridLayout();
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () =>
      ({
        font: '',
        measureText: (s: string) => ({ width: 6 * Array.from(s).length }),
      }) as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  cleanup();
  restoreLayout();
  uninstallIntersectionObserver();
  vi.restoreAllMocks();
});

const SVC: BoardVariable = {
  name: 'svc',
  label: 'Service',
  kind: 'custom',
  values: ['checkout', 'payments', 'web'],
  multi: true,
  includeAll: true,
};

const bar = (id: string, title: string): DataPanelSpec =>
  panel(id, title, BY_VERSION_Q, 'barchart');

const SPEC: BoardSpec = {
  title: 'Board of $svc',
  variables: [SVC],
  panels: [bar('p-1', 'Versions of $svc'), bar('p-2', 'Requests')],
  sections: [
    {
      id: 's-1',
      title: 'About ${svc}',
      collapsed: false,
      panels: [
        {
          id: 'p-3',
          title: 'Notes on $svc',
          grid: { x: 0, y: 0, w: 6, h: 6 },
          vis: { kind: 'text', options: { mode: 'markdown', content: 'x' } },
        },
      ],
    },
  ],
};

async function open(extra = ''): Promise<Board> {
  const t = openBoard([], { seed: seedWith({ boards: [stubBoard('b-1', SPEC)] }), extra });
  t.range.mockImplementation(() => Promise.resolve(rangeByVersion()));
  return t;
}

/** The two bar charts drawn. */
async function drawn(t: Board, ...titles: string[]): Promise<void> {
  await ready(...titles);
  show(...titles);
  for (const title of titles) {
    await waitFor(() => {
      expect(panelOf(title)).toHaveAttribute('data-panel-vis', 'barchart');
    });
  }
  act(() => {
    resizeAll(1000, 240);
  });
  for (const title of titles) {
    await waitFor(() => {
      expect(frameOf(t, title)).toBeDefined();
    });
  }
  await flush();
}

const pick = (t: Board, ...values: string[]): Promise<void> =>
  act(async () => {
    const vars = values.map((v) => `&var-svc=${v}`).join('');
    await t.router.navigate(`/t/demo/board/b-1?${ABS}${vars}`);
  });

/** The panel `id` is called `title` by its heading, region, tools, menu and full screen. */
async function calledSo(t: Board, id: string, title: string): Promise<void> {
  const p = panelOf(title);
  expect(p).toHaveAttribute('data-panel-id', id);
  expect(p).toHaveAccessibleName(title);
  expect(p.outerHTML).not.toContain('$svc');
  await openMenu(t, title);
  await closeMenu(t);
}

describe('titles with a variable (SRF-080)', () => {
  it('every place that names a panel or a section shows what is picked', async () => {
    const t = await open();
    await drawn(t, 'Versions of checkout', 'Requests');
    await calledSo(t, 'p-1', 'Versions of checkout');
    await calledSo(t, 'p-3', 'Notes on checkout');
    expect(screen.getByRole('button', { name: 'About checkout' })).toBeInTheDocument();
    // The board's own title is as stored: its list knows no selection.
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Board of $svc');

    const sent = t.range.mock.calls.length;
    const beside = frameOf(t, 'Requests');
    const before = beside?.calls.length;
    await pick(t, 'payments', 'web');
    await screen.findByRole('heading', { level: 3, name: 'Versions of payments, web' });
    await flush();
    await calledSo(t, 'p-1', 'Versions of payments, web');
    await calledSo(t, 'p-3', 'Notes on payments, web');
    expect(screen.getByRole('button', { name: 'About payments, web' })).toBeInTheDocument();
    // Neither asked again, and the neighbour's chart had nothing to do.
    expect(t.range.mock.calls.length).toBe(sent);
    expect(frameOf(t, 'Requests')).toBe(beside);
    expect(beside?.calls.length).toBe(before);

    await t.user.click(
      screen.getByRole('button', { name: 'Full screen: Versions of payments, web' }),
    );
    const full = await screen.findByRole('dialog', { name: 'Versions of payments, web' });
    await t.user.click(within(full).getByRole('button', { name: /^Close/ }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    act(() => {
      frameOf(t, 'Versions of payments, web')?.emit('pick', {
        keys: [keyHash({ version: '2.31' })],
        gesture: 'click',
        source: 'pointer',
      });
    });
    expect(
      await screen.findByRole('complementary', { name: 'Versions of payments, web' }),
    ).toBeInTheDocument();
  });

  it('All, and a value the link carries', async () => {
    const t = await open('&var-svc=$__all');
    await ready('Versions of All');
    await pick(t, 'web');
    await ready('Versions of web');
  });

  it('the editor keeps the stored text and says what it shows', async () => {
    const t = await open();
    await drawn(t, 'Versions of checkout', 'Requests');
    const d = await editorInEdit(t, 'Versions of checkout');
    const field = within(d).getByRole('textbox', { name: 'Title' });
    expect(field).toHaveValue('Versions of $svc');
    expect(field).toHaveAccessibleDescription('Shows: Versions of checkout');
    expect(d.querySelector('[data-preview-title]')).toHaveTextContent('Versions of checkout');
    await t.user.clear(field);
    await t.user.type(field, 'Plain');
    expect(field).not.toHaveAccessibleDescription();
  });

  it('the announcement of a move and of a copy names the panel as shown; the copy keeps the variable', async () => {
    const t = await open();
    await drawn(t, 'Versions of checkout', 'Requests');
    await t.user.click(await screen.findByRole('button', { name: 'Edit board' }));
    const live = document.querySelector('[data-board-live]');
    const move = await screen.findByRole('button', {
      name: 'Move or resize: Versions of checkout',
    });
    move.focus();
    await t.user.keyboard('{ArrowUp}');
    await waitFor(() => {
      expect(live).toHaveTextContent('Versions of checkout: blocked at column 1, row 1');
    });
    await openMenu(t, 'Versions of checkout');
    await t.user.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    await waitFor(() => {
      expect(live).toHaveTextContent('Panel duplicated: Versions of checkout (copy)');
    });
    await pick(t, 'web');
    await ready('Versions of web (copy)');
    // What was said stays said.
    expect(live).toHaveTextContent('Panel duplicated: Versions of checkout (copy)');
  });

  it('an alert made on the panel is called by what the panel shows', async () => {
    const t = await open('&var-svc=payments');
    await drawn(t, 'Versions of payments', 'Requests');
    await openMenu(t, 'Versions of payments');
    await t.user.click(screen.getByRole('menuitem', { name: /^Add alert…/ }));
    const d = await screen.findByRole('dialog', { name: 'New alert · Versions of payments' });
    expect(await within(d).findByRole('textbox', { name: 'Title' })).toHaveValue(
      'Versions of payments',
    );
    expect(d.textContent.replace('Board of $svc', '')).not.toContain('$svc');
  });

  it('a stat keeps its colour when its title names another value', async () => {
    const spec: BoardSpec = {
      title: 'Board',
      variables: [SVC],
      panels: [panel('p-1', 'Free on $svc', 'node_memory_free_bytes', 'stat')],
      sections: [],
    };
    const t = openBoard([], { seed: seedWith({ boards: [stubBoard('b-1', spec)] }) });
    t.range.mockImplementation(() => Promise.resolve(R_A));
    const ground = async (title: string): Promise<string> => {
      await ready(title);
      show(title);
      await waitFor(() => {
        expect(panelOf(title)).toHaveAttribute('data-stat-ground');
      });
      return panelOf(title).style.getPropertyValue('--stat-ground');
    };
    const first = await ground('Free on checkout');
    expect(first).not.toBe('');
    for (const value of ['payments', 'web']) {
      await pick(t, value);
      expect(await ground(`Free on ${value}`)).toBe(first);
    }
  });
});
