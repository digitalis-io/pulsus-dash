/**
 * unit:board-newer-values (#888, T11-016): a board with a kind of variable or of panel that only a newer version
 * knows. The bar shows and nothing can be written; what uses it says so, asks for nothing, and never says that it
 * loads; the rest of the board draws.
 */
import { createRoot } from 'react-dom/client';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSpec, BoardVariable, PanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { flush, openBoard, ready, reqs, settled, show, type Board } from '../../test/boardPanelKit';
import { panel, panelOf, stubBoard } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver, resizeAll } from '../../test/fakeResizeObserver';
import { newerCases } from '../../test/newerBoards';
import { BY_VERSION_Q, rangeByVersion } from '../../test/rangeFixtures';
import { reportCaught } from '../../app/caughtErrors';
import * as thresholds from '../../vis/thresholds';
import { PanelBoundary } from './PanelBoundary';
import { seedWith } from '../../test/seeds';

vi.mock('../../vis/thresholds', { spy: true });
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
        },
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

  it('a variable whose list, or whose All, only a newer version understands', async () => {
    const list = {
      ...later,
      kind: 'query',
      query: { lang: 'newql', text: 'label_values(a, b)' },
      multi: true,
      includeAll: true,
      sort: 'none',
      refresh: 'load',
    };
    const all = {
      ...list,
      name: 'all',
      label: 'All of it',
      query: { lang: 'promql', text: 'label_values(a, b)' },
      allMode: 'future',
      default: ['$__all'],
    };
    const drop = (v: object) =>
      Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'pattern'));
    const t = open(
      [
        panel('p-1', 'Uses it', 'sum(rate(a{q="$later"}[5m]))', 'line'),
        panel('p-2', 'All', 'sum(rate(a{q=~"$all"}[5m]))', 'line'),
        panel('p-3', 'Another', 'sum(rate(b[5m]))', 'line'),
      ],
      [drop(list), drop(all)],
    );
    const values = vi.spyOn(t.api, 'variableValues');
    await ready('Uses it', 'All', 'Another');
    show('Uses it', 'All', 'Another');
    await settled(t, 'Another');
    await flush();
    expect(panelOf('Uses it')).toHaveTextContent(NEEDS);
    expect(panelOf('All')).toHaveTextContent('The variable All of it needs a newer version');
    expect(reqs(t).map((r) => r.query)).toEqual(['sum(rate(b[5m]))']);
    expect(values.mock.calls.filter((c) => (c[1].lang as string) === 'newql')).toEqual([]);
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

describe('unit:board-newer-values: a colour mode of a later version', () => {
  it('without a token: the bar, and the panel is drawn without it', async () => {
    const colour = { mode: 'thresholds' };
    const t = open(
      [
        {
          ...panel('p-1', 'Judged', 'sum(rate(a[5m]))', 'line'),
          vis: {
            kind: 'line',
            fields: { overrides: [{ match: { by: 'name', name: 'a' }, set: { colour } }] },
          },
        } as unknown as PanelSpec,
        panel('p-2', 'Another', 'sum(rate(b[5m]))', 'line'),
      ],
      [],
    );
    await ready('Judged', 'Another');
    show('Judged', 'Another');
    await settled(t, 'Judged');
    await settled(t, 'Another');
    expect(panelOf('Judged')).toHaveTextContent('Some settings need a newer version of the page');
    await onlyRead(t, 'Another');
  });
});

// The rule of T11-016 for every value that counts as newer, drawn: what one panel doesn't know never costs a board.
describe('unit:board-newer-values: every value, on every kind that takes it', () => {
  const cases = newerCases().filter((c) => c.panel !== null);
  const PER_BOARD = 12;
  const boards = Array.from({ length: Math.ceil(cases.length / PER_BOARD) }, (_, i) =>
    cases.slice(i * PER_BOARD, (i + 1) * PER_BOARD),
  );
  /** The panel of a case with a query that has an answer, in a place of its own. */
  const placed = (p: PanelSpec, i: number): PanelSpec => {
    const text = (q: { lang: string; text: string }) => ({
      ...q,
      text: q.lang === 'logql' ? '{app="x"}' : q.lang === 'expression' ? 'A + 1' : BY_VERSION_Q,
    });
    return {
      ...p,
      id: `c-${String(i)}`,
      title: `Case ${String(i)}`,
      grid: { x: 0, y: i * 8, w: 6, h: 8 },
      ...(p.query === undefined ? {} : { query: text(p.query) }),
      ...(p.queries === undefined ? {} : { queries: p.queries.map(text) }),
    } as PanelSpec;
  };

  it.each(boards.map((b, i) => [i, b] as const))('board %i', async (_i, group) => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const titles = [...group.map((_, i) => `Case ${String(i)}`), 'Another'];
    const t = open(
      [
        ...group.map((c, i) => placed(c.panel as PanelSpec, i)),
        { ...panel('p-9', 'Another', BY_VERSION_Q, 'line'), grid: { x: 6, y: 0, w: 6, h: 8 } },
      ],
      [],
    );
    t.range.mockImplementation(() => Promise.resolve(rangeByVersion()));
    await ready(...titles);
    show(...titles);
    act(() => {
      resizeAll(1000, 240);
    });
    await settled(t, 'Another');
    await waitFor(
      () => {
        for (const title of titles)
          expect(panelOf(title), title).not.toHaveAttribute('data-panel-state', 'loading');
      },
      { timeout: 8_000 },
    );
    await flush();
    expect(screen.getByText(BAR)).toBeInTheDocument();
    group.forEach((c, i) => {
      const at = panelOf(`Case ${String(i)}`);
      expect(at.querySelector('[data-panel-broken]'), c.name).toBeNull();
      // It says that it is not whole, or that it can't be drawn.
      const says = at.querySelector('[data-newer-note]') !== null;
      const gone = at.getAttribute('data-panel-state') === 'kindUnavailable';
      expect(says || gone, c.name).toBe(true);
    });
    expect(panelOf('Another')).toHaveAttribute('data-panel-state', 'frame');
    const thrown = failed.mock.calls
      .map((x) => String(x[0]))
      .filter((x) => /Error:|TypeError/.test(x));
    expect(thrown).toEqual([]);
  });

  it.each(['stat', 'gauge', 'bullet', 'bargauge', 'barchart', 'pie', 'table', 'line'] as const)(
    'a value over a step of an unknown state, on a %s: neither healthy nor failing',
    async (kind) => {
      const steps = [{ value: 0.0001, state: 'future', label: '' }];
      const p = panel('p-1', 'Has it', BY_VERSION_Q, kind);
      const t = open(
        [
          {
            ...p,
            vis: { ...p.vis, thresholds: { direction: 'above', steps } },
          } as unknown as PanelSpec,
          panel('p-2', 'Another', BY_VERSION_Q, 'line'),
        ],
        [],
      );
      t.range.mockImplementation(() => Promise.resolve(rangeByVersion()));
      await ready('Has it', 'Another');
      show('Has it', 'Another');
      act(() => {
        resizeAll(1000, 240);
      });
      await settled(t, 'Another');
      await waitFor(() => {
        expect(panelOf('Has it')).toHaveAttribute('data-panel-state', 'frame');
      });
      await flush();
      expect(panelOf('Has it').querySelector('[data-panel-broken]')).toBeNull();
      const text = panelOf('Has it').textContent;
      expect(text).not.toMatch(/OK|Healthy|Failing|Watch|Degraded/);
      if (['stat', 'gauge', 'bullet'].includes(kind)) expect(text).toContain('Unknown');
      expect(screen.getByText(BAR)).toBeInTheDocument();
    },
  );
});

describe('unit:panel-boundary: a panel that throws while it is drawn', () => {
  it('says so in its place; the board, its bar and the others stay; it can be tried again and edited', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The spies of `vi.mock` call the module's own functions until told otherwise, and again after a reset.
    vi.mocked(thresholds.stateOf).mockImplementation(() => {
      throw new TypeError('no such state');
    });
    const p = panel('p-1', 'Breaks', BY_VERSION_Q, 'stat');
    const steps = [{ value: 1, state: 'watch' as const, label: '' }];
    const t = open(
      [
        { ...p, vis: { ...p.vis, thresholds: { direction: 'above', steps } } },
        panel('p-2', 'Another', BY_VERSION_Q, 'line'),
      ],
      [],
    );
    t.range.mockImplementation(() => Promise.resolve(rangeByVersion()));
    await ready('Breaks', 'Another');
    show('Breaks', 'Another');
    act(() => {
      resizeAll(1000, 240);
    });
    await settled(t, 'Another');
    const at = await within(panelOf('Breaks')).findByRole('alert');
    expect(at).toHaveTextContent('This panel could not be drawn.');
    expect(panelOf('Another')).toHaveAttribute('data-panel-state', 'frame');
    expect(screen.queryByText(BAR)).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit board' })).toBeInTheDocument();
    await t.user.click(screen.getByRole('button', { name: 'Panel menu: Breaks' }));
    const menu = await screen.findByRole('menu', { name: 'Panel menu: Breaks' });
    expect(within(menu).getByRole('menuitem', { name: 'Edit panel' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Remove' })).toBeInTheDocument();
    // Its editor can't draw it either: that is said there, and the board stays.
    await t.user.click(within(menu).getByRole('menuitem', { name: 'Edit panel' }));
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toHaveTextContent('This panel could not be drawn.');
    });
    await t.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(panelOf('Another')).toHaveAttribute('data-panel-state', 'frame');
    vi.mocked(thresholds.stateOf).mockReset();
    await t.user.click(within(panelOf('Breaks')).getByRole('button', { name: 'Try again' }));
    show('Breaks');
    act(() => {
      resizeAll(1000, 240);
    });
    await waitFor(() => {
      expect(panelOf('Breaks')).toHaveAttribute('data-panel-state', 'frame');
    });
  });

  // Review r2, 7: nobody presses Try again on a wall.
  const NARROW = [{ value: 1, state: 'watch' as const, label: '' }];
  const breaks = (): PanelSpec => {
    const p = panel('p-1', 'Breaks', BY_VERSION_Q, 'stat');
    return {
      ...p,
      vis: { ...p.vis, thresholds: { direction: 'above', steps: NARROW } },
    };
  };
  /** The states a panel shows from now on, as they come. */
  const statesOf = (title: string): { readonly seen: string[]; stop: () => void } => {
    const seen: string[] = [];
    const cell = panelOf(title).parentElement as HTMLElement;
    const note = (): void => {
      const now = cell.querySelector('[data-panel]')?.getAttribute('data-panel-state') ?? 'none';
      if (seen.at(-1) !== now) seen.push(now);
    };
    note();
    const o = new MutationObserver(note);
    o.observe(cell, { subtree: true, childList: true, attributes: true });
    return {
      seen,
      stop: () => {
        o.disconnect();
      },
    };
  };
  const refresh = async (t: Board): Promise<void> => {
    await t.user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await flush();
  };

  it('is tried again with the next answer, without a flicker or a loop', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A browser measures as an element comes in: the new try has its width and its place at once.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 1000, 240),
    );
    let bad = true;
    const real = thresholds.stateOf;
    const first = vi.mocked(real);
    first.mockImplementation((th, v) => {
      if (bad) throw new TypeError('no such state');
      return v === null || th === null ? null : 'ok';
    });
    const t = open([breaks(), panel('p-2', 'Another', BY_VERSION_Q, 'line')], []);
    let answers = 0;
    t.range.mockImplementation(() => Promise.resolve(rangeByVersion(1 + answers++ / 10)));
    await ready('Breaks', 'Another');
    show('Breaks', 'Another');
    act(() => {
      resizeAll(1000, 240);
    });
    await settled(t, 'Another');
    await within(panelOf('Breaks')).findByRole('alert');
    // What stands in its place is in view too.
    show('Breaks');
    await flush();
    const sent = reqs(t).length;
    const tries = first.mock.calls.length;
    await flush();
    // Nothing is asked or tried until something is new.
    expect(reqs(t)).toHaveLength(sent);
    expect(first.mock.calls).toHaveLength(tries);

    // The next answer is as bad: it is tried once, and all along the panel says the same.
    const still = statesOf('Breaks');
    await refresh(t);
    await waitFor(() => {
      expect(first.mock.calls.length).toBeGreaterThan(tries);
    });
    await flush();
    still.stop();
    expect(still.seen).toEqual(['broken']);
    const after = { sent: reqs(t).length, tries: first.mock.calls.length };
    expect(after.sent).toBeLessThanOrEqual(sent + 3);
    await flush();
    expect(reqs(t)).toHaveLength(after.sent);
    expect(first.mock.calls).toHaveLength(after.tries);

    // Then one that can be drawn: the panel is back by itself, and never says Loading.
    bad = false;
    const back = statesOf('Breaks');
    await refresh(t);
    await waitFor(() => {
      expect(panelOf('Breaks')).toHaveAttribute('data-panel-state', 'frame');
    });
    back.stop();
    expect(back.seen).toEqual(['broken', 'frame']);
  });

  it('is reported once per panel and message', () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const host = document.createElement('div');
    const root = createRoot(host, { onCaughtError: reportCaught });
    const Child = ({ message }: { message: string }) => {
      throw new Error(message);
    };
    let again: () => void = () => undefined;
    const draw = (message: string): void => {
      act(() => {
        root.render(
          ['a', 'b'].map((id) => (
            <PanelBoundary
              key={id}
              of="same"
              fallback={(f) => {
                if (id === 'a') again = f;
                return null;
              }}
            >
              <Child message={message} />
            </PanelBoundary>
          )),
        );
      });
    };
    draw('one');
    expect(said).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 5; i++) act(again);
    expect(said).toHaveBeenCalledTimes(2);
    draw('two');
    act(again);
    expect(said).toHaveBeenCalledTimes(3);
    act(again);
    expect(said).toHaveBeenCalledTimes(3);
    expect(said.mock.calls.map((c) => (c[0] as Error).message)).toEqual(['one', 'one', 'two']);
    act(() => {
      root.unmount();
    });
  });
});
