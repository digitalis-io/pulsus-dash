/**
 * unit:board-newer-values (#888, T11-016): a board with a kind of variable or of panel that only a newer version
 * knows. The bar shows and nothing can be written; what uses it says so, asks for nothing, and never says that it
 * loads; the rest of the board draws.
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSpec, BoardVariable, PanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { flush, openBoard, ready, reqs, settled, show } from '../../test/boardPanelKit';
import { panel, panelOf, stubBoard } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { seedWith } from '../../test/seeds';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  uninstallIntersectionObserver();
});

const BAR = 'This board uses settings of a newer version. Reload the page.';
const NEEDS = 'The variable Later needs a newer version of the page. Reload the page.';

function open(panels: readonly PanelSpec[], variables: readonly object[], extra = '') {
  const spec: BoardSpec = {
    title: 'B',
    variables: variables as BoardVariable[],
    panels: [...panels],
    sections: [],
  };
  const seed = seedWith({ boards: [stubBoard('b-1', structuredClone(spec))] });
  return { ...openBoard([], { seed, extra }), spec };
}

/** The bar shows, and there is no way to write the board, a rule or a threshold. */
async function onlyRead(t: ReturnType<typeof open>, title: string): Promise<void> {
  expect(screen.getByText(BAR)).toHaveAttribute('data-board-newer');
  expect(screen.queryByRole('button', { name: 'Edit board' })).toBeNull();
  await t.user.click(screen.getByRole('button', { name: `Panel menu: ${title}` }));
  const menu = await screen.findByRole('menu', { name: `Panel menu: ${title}` });
  const names = within(menu)
    .getAllByRole('menuitem')
    .map((x) => x.textContent);
  expect(names).toContain('Copy query');
  expect(names.filter((x) => /^(Edit panel|Duplicate|Remove|Add alert|Promote)/.test(x))).toEqual(
    [],
  );
  await t.user.keyboard('{Escape}');
  expect((await t.api.getBoard('demo', 'b-1')).spec).toEqual(t.spec);
}

describe('unit:board-newer-values: on a board', () => {
  const later = { name: 'later', label: 'Later', kind: 'future', pattern: true };

  it.each([
    ['', later],
    ['&var-later=x', later],
    ['', { ...later, default: ['x'], values: ['x'] }],
  ])('a variable: %j', async (extra, variable) => {
    const t = open(
      [
        panel('p-1', 'Uses it', 'sum(rate(a{q="$later"}[5m]))', 'line'),
        panel('p-2', 'Another', 'sum(rate(b[5m]))', 'line'),
        {
          ...panel('p-3', 'Lines', '{app="x"} |= "$later"', 'logs'),
          query: { lang: 'logql', text: '{app="x"} |= "$later"' },
        } as PanelSpec,
      ],
      [variable],
      extra,
    );
    const lines = vi.spyOn(t.api, 'queryLogs');
    await ready('Uses it', 'Another', 'Lines');
    show('Uses it', 'Another', 'Lines');
    await settled(t, 'Another');
    await flush();
    for (const title of ['Uses it', 'Lines']) {
      expect(panelOf(title)).toHaveTextContent(NEEDS);
      expect(panelOf(title)).toHaveAttribute('data-panel-state', 'variableNewer');
    }
    expect(document.body).not.toHaveTextContent('Set a value');
    expect(reqs(t).map((r) => r.query)).toEqual(['sum(rate(b[5m]))']);
    expect(lines).not.toHaveBeenCalled();
    await onlyRead(t, 'Another');
  });

  it('a panel, with a query and without one', async () => {
    const kind = (p: object): PanelSpec => p as PanelSpec;
    const t = open(
      [
        kind({ ...panel('p-1', 'Chart', 'sum(a)'), vis: { kind: 'future', options: { of: 1 } } }),
        kind({
          id: 'p-2',
          title: 'Widget',
          grid: { x: 6, y: 0, w: 6, h: 8 },
          vis: { kind: 'later' },
        }),
        kind({
          ...panel('p-3', 'Language', '', 'table'),
          query: { lang: 'newql', text: 'x' },
        }),
        panel('p-4', 'Another', 'sum(rate(b[5m]))', 'line'),
      ],
      [],
    );
    await ready('Chart', 'Widget', 'Language', 'Another');
    show('Chart', 'Another');
    await settled(t, 'Another');
    await flush();
    for (const title of ['Chart', 'Widget', 'Language']) {
      expect(panelOf(title)).toHaveTextContent("isn't available in this version yet");
      expect(panelOf(title)).toHaveAttribute('data-panel-state', 'kindUnavailable');
    }
    await waitFor(() => {
      expect(panelOf('Another')).toHaveAttribute('data-panel-state', 'frame');
    });
    expect(reqs(t).map((r) => r.query)).toEqual(['sum(rate(b[5m]))']);
    await onlyRead(t, 'Another');
  });
});
