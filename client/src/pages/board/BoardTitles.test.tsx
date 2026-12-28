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
  sort: 'none',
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

function open(extra = ''): Board {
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
    const t = open();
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
    const t = open('&var-svc=$__all');
    await ready('Versions of All');
    await pick(t, 'web');
    await ready('Versions of web');
  });

  it('the editor keeps the stored text and says what it shows', async () => {
    const t = open();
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
    const t = open();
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
    const t = open('&var-svc=payments');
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

  /** Every title of a spec, sections too. */
  const stored = (spec: BoardSpec | undefined): string[] =>
    spec === undefined
      ? []
      : [
          ...spec.panels.map((p) => p.title),
          ...spec.sections.flatMap((x) => [x.title, ...x.panels.map((p) => p.title)]),
        ];
  const saved = (): Promise<void> =>
    waitFor(() => {
      expect(screen.getByRole('status', { name: 'Save status' })).toHaveTextContent('Saved');
    });

  it('an edit, a move and copies store the titles as written, under any pick', async () => {
    const t = open();
    const save = vi.spyOn(t.api, 'saveBoard');
    await drawn(t, 'Versions of checkout', 'Requests');
    const d = await editorInEdit(t, 'Versions of checkout');
    await t.user.type(within(d).getByRole('textbox', { name: 'Title' }), ' now');
    await t.user.click(within(d).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    for (const title of ['Versions of checkout now', 'Notes on checkout']) {
      await openMenu(t, title);
      await t.user.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
      await ready(`${title} (copy)`);
    }
    act(() => {
      screen.getByRole('button', { name: 'Move or resize: Notes on checkout (copy)' }).focus();
    });
    await t.user.keyboard('{ArrowDown}');
    await pick(t, 'payments');
    await ready('Versions of payments now (copy)');
    await t.user.click(screen.getByRole('button', { name: 'Save' }));
    await saved();
    const spec = save.mock.calls[0]?.[3];
    expect(stored(spec)).toEqual([
      'Versions of $svc now',
      'Requests',
      'Versions of $svc now (copy)',
      'About ${svc}',
      'Notes on $svc',
      'Notes on $svc (copy)',
    ]);
    expect(spec?.title).toBe('Board of $svc');
    expect(spec?.variables).toEqual([SVC]);
  });

  it('so does "Save mine" after a conflict', async () => {
    localStorage.setItem('pulsus-dash.stub.conflictSave', '1');
    const t = open('&var-svc=web');
    const save = vi.spyOn(t.api, 'saveBoard');
    await drawn(t, 'Versions of web', 'Requests');
    const d = await editorInEdit(t, 'Requests');
    await t.user.type(within(d).getByRole('textbox', { name: 'Title' }), ' by $svc');
    await t.user.click(within(d).getByRole('button', { name: 'Done' }));
    await ready('Requests by web');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await t.user.click(screen.getByRole('button', { name: 'Save' }));
    const c = await screen.findByRole('dialog', { name: 'This board was changed' });
    await t.user.click(within(c).getByRole('button', { name: 'Save mine as a new version' }));
    await saved();
    expect(save).toHaveBeenCalledTimes(2);
    expect(stored(save.mock.calls[1]?.[3])).toEqual([
      'Versions of $svc',
      'Requests by $svc',
      'About ${svc}',
      'Notes on $svc',
    ]);
  });

  it('a promoted rule has the shown title, and neither a pick nor the rule touches the board', async () => {
    const spec: BoardSpec = {
      ...SPEC,
      panels: [
        {
          ...panel('p-1', 'Errors of $svc', 'sum(errors{service=~"$svc"})', 'line'),
          vis: {
            kind: 'line',
            thresholds: { direction: 'above', steps: [{ value: 3, state: 'failing', label: '' }] },
          },
        },
      ],
      sections: [],
    };
    const t = openBoard([], {
      seed: seedWith({ boards: [stubBoard('b-1', spec)] }),
      extra: '&var-svc=payments',
    });
    const save = vi.spyOn(t.api, 'saveBoard');
    const create = vi.spyOn(t.api, 'createAlertRules');
    await ready('Errors of payments');
    await openMenu(t, 'Errors of payments');
    await t.user.click(screen.getByRole('menuitem', { name: /^Promote thresholds/ }));
    const d = await screen.findByRole('dialog', { name: 'Promote thresholds to alerts' });
    await t.user.type(within(d).getByRole('textbox', { name: 'Owner team' }), 'payments');
    await t.user.click(within(d).getByRole('button', { name: 'Create alerts (1)' }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    const [rule] = create.mock.calls[0]?.[0] ?? [];
    expect(rule?.title).toBe('Errors of payments · failing above 3');
    expect(rule?.vars).toEqual({ svc: ['payments'] });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await pick(t, 'web');
    await ready('Errors of web');
    expect(create).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
  });
});
