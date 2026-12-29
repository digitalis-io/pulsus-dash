/**
 * unit:text-variable (#888; SRF-017, ALR-098): a board with a text variable. What its panels send and when, what
 * they say of a pattern that isn't sent, and that a rule made on one says which text it watches.
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardVariable, DataPanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { flush, openBoard, openMenu, ready, reqs, settled, show } from '../../test/boardPanelKit';
import { panelOf, panelState, stubBoard } from '../../test/boardTestKit';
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

const Q: BoardVariable = { name: 'q', label: 'Search', kind: 'text', default: ['web'] };
let y = 0;
const panel = (title: string, text: string): DataPanelSpec => ({
  id: `p-${String(y)}`,
  title,
  grid: { x: 0, y: 8 * y++, w: 6, h: 8 },
  query: { lang: 'promql', text },
  vis: { kind: 'line' },
});

async function open(variable: BoardVariable, shown: string[], ...panels: DataPanelSpec[]) {
  const board = stubBoard('b-1', { title: 'Board', variables: [variable], panels, sections: [] });
  const t = openBoard([], { seed: seedWith({ boards: [board] }) });
  await ready(...shown);
  show(...shown);
  return t;
}
const field = () => screen.getByRole('textbox', { name: 'Search' });

it('one request a panel for a typed text, none while typing or for a panel without it', async () => {
  const t = await open(
    Q,
    ['Up of web', 'Other'],
    panel('Up of $q', 'up{pod=~"$q"}'),
    panel('Other', 'up'),
  );
  await settled(t, 'Up of web');
  await settled(t, 'Other');
  const of = (text: string) => reqs(t).filter((r) => r.query.includes(text));
  expect(of('$q').map((r) => r.vars)).toEqual([{ q: { values: ['web'] } }]);
  const others = reqs(t).length - 1;
  await t.user.clear(field());
  await t.user.click(field());
  await t.user.paste('a.b"}');
  await flush();
  expect(of('$q')).toHaveLength(1);
  await t.user.keyboard('{Enter}');
  await waitFor(() => {
    expect(of('$q').map((r) => r.vars)).toEqual([
      { q: { values: ['web'] } },
      { q: { values: ['a.b"}'] } },
    ]);
  });
  expect(reqs(t).length - of('$q').length).toBe(others);
  expect(panelOf('Up of a.b"}')).toBeInTheDocument();
});

it('a pattern that isn’t complete in the board: nothing is sent, the panel and its menu say why', async () => {
  const t = await open(
    { ...Q, pattern: true, default: ['a)|(b'] },
    ['Up'],
    panel('Up', 'up{pod=~"$q"}'),
  );
  await waitFor(() => {
    expect(panelState('Up')).toBe('variablePattern');
  });
  expect(panelOf('Up')).toHaveTextContent(
    'The text of Search isn’t a complete regular expression.',
  );
  expect(reqs(t)).toEqual([]);
  await openMenu(t, 'Up');
  expect(await screen.findByRole('menuitem', { name: /Add alert/ })).toHaveTextContent(
    'A text above the board isn’t a complete regular expression',
  );
  await t.user.keyboard('{Escape}');
  await t.user.clear(field());
  await t.user.type(field(), 'a|b{Enter}');
  await settled(t, 'Up');
  expect(reqs(t).map((r) => r.vars)).toEqual([{ q: { all: '(?:a|b)' } }]);
});

it('Add alert says which text the rule watches, in words and in its variables', async () => {
  const t = await open(Q, ['Up of web'], panel('Up of $q', 'up{pod=~"$q"}'));
  await settled(t, 'Up of web');
  await openMenu(t, 'Up of web');
  await t.user.click(await screen.findByRole('menuitem', { name: /Add alert/ }));
  const said = await screen.findByText(
    'Search: watches the text “web”. What is typed later isn’t watched.',
  );
  const vars = said.closest<HTMLElement>('[data-alert-vars]');
  if (vars === null) throw new Error('not among the variables');
  expect(within(vars).getByText('q = “web”')).toBeInTheDocument();
  expect(within(vars).queryByText('bound to these values')).toBeNull();
  expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Up of web');
});
