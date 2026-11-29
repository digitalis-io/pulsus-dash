/**
 * Multiple queries per panel (#204; SRF-030, T07 §4.14 v1, board spec v12): a two-query line panel
 * sends one request per ref and draws both result sets, named by their legend names; an
 * expression is sent as its expanded text; the editor adds, reorders and removes refs and writes
 * the per-ref legend name, and one ref left writes `query` again.
 */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RangeRequest } from '../../api/types';
import type { DataPanelSpec, PanelSpec } from '../../api/types';
import type { RangeResult } from '../../data/decode';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import {
  flush,
  lastData,
  openBoard,
  qOf,
  ready,
  reqs,
  settled,
  show,
  type Board,
} from '../../test/boardPanelKit';
import { panelOf } from '../../test/boardTestKit';
import { plannedAs, range, ser } from '../../test/exploreTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';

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

const SEL = 'sum(rate(select_total[5m]))';
const INS = 'sum(rate(insert_total[5m]))';

const twoQueries: DataPanelSpec = {
  id: 'p-1',
  title: 'Rates',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  queries: [
    { ref: 'A', lang: 'promql', text: SEL, legendFormat: 'selects' },
    { ref: 'B', lang: 'promql', text: INS, legendFormat: 'inserts' },
  ],
  vis: { kind: 'line' },
};

/** An answer per sent text: one series each, distinct values. */
function answer(_tenant: string, req: RangeRequest): Promise<RangeResult> {
  const n = req.query === SEL ? 1 : req.query === INS ? 2 : 3;
  return Promise.resolve(
    range([ser(n, { job: 'api' }, [n, n + 1])], undefined, plannedAs(req.query)),
  );
}

async function open(p: PanelSpec): Promise<Board> {
  const t = openBoard([p]);
  t.range.mockImplementation(answer);
  await ready(p.title);
  show(p.title);
  await settled(t, p.title);
  return t;
}

/** The Series cell of every legend row. */
function legendNames(title: string): string[] {
  const legend = panelOf(title).querySelector<HTMLElement>('[data-panel-legend="table"]');
  if (legend === null) throw new Error('no legend');
  return within(legend)
    .getAllByRole('row')
    .slice(1)
    .map((r) => within(r).getAllByRole('cell')[1]?.textContent ?? '');
}

describe('multi-query panels (#204)', () => {
  it('a two-query line panel sends each ref and draws both, named by their legend names', async () => {
    const t = await open(twoQueries);
    expect(
      reqs(t)
        .map((r) => r.query)
        .sort(),
    ).toEqual([INS, SEL].sort());
    await waitFor(() => {
      const d = lastData(t, 'Rates');
      expect(d?.kind === 'series' ? d.series.length : null).toBe(2);
    });
    await waitFor(() => {
      expect(legendNames('Rates')).toEqual(['selects', 'inserts']);
    });
  });

  it('an expression is sent as its expanded text', async () => {
    const p: DataPanelSpec = {
      ...twoQueries,
      queries: [
        ...(twoQueries.queries ?? []),
        { ref: 'C', lang: 'expression', text: 'A / B', legendFormat: 'ratio' },
      ],
    };
    const t = await open(p);
    await waitFor(() => {
      expect(reqs(t).map((r) => r.query)).toContain(`(${SEL}\n) / (${INS}\n)`);
    });
    await waitFor(() => {
      expect(legendNames('Rates')).toEqual(['selects', 'inserts', 'ratio']);
    });
  });
});

describe('the first data ref (#204, review r2)', () => {
  it('Open in Explore opens the first data query, not an expression listed before it', async () => {
    const p: DataPanelSpec = {
      ...twoQueries,
      queries: [
        { ref: 'C', lang: 'expression', text: 'A / B', legendFormat: 'ratio' },
        ...(twoQueries.queries ?? []),
      ],
    };
    await open(p);
    await waitFor(() => {
      const link = screen.getByRole('link', { name: 'Open in Explore: Rates' });
      expect(qOf(link.getAttribute('href'))).toBe(SEL);
    });
  });
});

describe('editor: queries A–D (#204)', () => {
  async function editorFor(p: PanelSpec) {
    const t = await open(p);
    const spy = vi.spyOn(t.api, 'saveBoard');
    await t.user.click(await screen.findByRole('button', { name: 'Edit board' }));
    await screen.findByRole('button', { name: 'Done' });
    await t.user.click(screen.getByRole('button', { name: `Panel menu: ${p.title}` }));
    await t.user.click(await screen.findByRole('menuitem', { name: 'Edit panel' }));
    const d = await screen.findByRole('dialog', { name: 'Edit panel' });
    const saved = async (n: number): Promise<PanelSpec | undefined> => {
      await t.user.keyboard('{Control>}s{/Control}');
      await waitFor(() => {
        expect(spy).toHaveBeenCalledTimes(n);
      });
      return spy.mock.calls[n - 1]?.[3].panels[0];
    };
    return { t, d, saved };
  }

  it('Add query adds B; its text and legend name are saved as queries', async () => {
    const one: DataPanelSpec = {
      id: 'p-1',
      title: 'Rates',
      grid: { x: 0, y: 0, w: 6, h: 8 },
      query: { lang: 'promql', text: SEL },
      vis: { kind: 'line' },
    };
    const { t, d, saved } = await editorFor(one);
    await t.user.click(within(d).getByRole('button', { name: 'Add query' }));
    const b = await within(d).findByRole('textbox', { name: 'Query B' });
    expect(within(d).getByRole('textbox', { name: 'Query A' })).toHaveValue(SEL);
    fireEvent.input(b, { target: { value: INS } });
    fireEvent.change(within(d).getByRole('textbox', { name: 'Legend name B' }), {
      target: { value: 'inserts' },
    });
    const p = await saved(1);
    expect(p).not.toHaveProperty('query');
    expect(p?.queries).toEqual([
      { ref: 'A', lang: 'promql', text: SEL },
      { ref: 'B', lang: 'promql', text: INS, legendFormat: 'inserts' },
    ]);
  });

  // Review r1 #2: the ref left becomes ref A of the one-query form, with the text it last ran.
  it('Remove A keeps B running its last run text, not its draft', async () => {
    const { t, d, saved } = await editorFor(twoQueries);
    const b = await within(d).findByRole('textbox', { name: 'Query B' });
    const draft = 'sum(rate(draft_total[5m]))';
    fireEvent.input(b, { target: { value: draft } });
    await t.user.click(within(d).getByRole('button', { name: 'Remove A' }));
    await within(d).findByRole('textbox', { name: 'Query' });
    const q = await saved(1);
    expect(q?.query).toEqual({ lang: 'promql', text: draft });
    await flush();
    expect(reqs(t).map((r) => r.query)).not.toContain(draft);
    expect(
      within(d).getByText('Press Shift+Enter or Run query to update the preview.'),
    ).toBeVisible();
  });

  it('Move B up reorders; Remove B writes query again', async () => {
    const { t, d, saved } = await editorFor(twoQueries);
    await within(d).findByRole('textbox', { name: 'Query B' });
    await t.user.click(within(d).getByRole('button', { name: 'Move B up' }));
    const p = await saved(1);
    expect(p?.queries?.map((q) => q.ref)).toEqual(['B', 'A']);
    await t.user.click(within(d).getByRole('button', { name: 'Remove B' }));
    await within(d).findByRole('textbox', { name: 'Query' });
    const q = await saved(2);
    expect(q).not.toHaveProperty('queries');
    expect(q?.query).toEqual({ lang: 'promql', text: SEL });
    // A's legend name moved to the panel's.
    expect(q?.vis).toEqual({ kind: 'line', legendFormat: 'selects' });
  });

  it('Add expression adds C as an expression; four refs disable the adds', async () => {
    const { t, d, saved } = await editorFor(twoQueries);
    await t.user.click(await within(d).findByRole('button', { name: 'Add expression' }));
    const c = await within(d).findByRole('textbox', { name: 'Expression C' });
    fireEvent.change(c, { target: { value: 'A / B' } });
    const p = await saved(1);
    expect(p?.queries?.[2]).toEqual({ ref: 'C', lang: 'expression', text: 'A / B' });
    await t.user.click(within(d).getByRole('button', { name: 'Add query' }));
    await within(d).findByRole('textbox', { name: 'Query D' });
    expect(within(d).getByRole('button', { name: 'Add query' })).toBeDisabled();
    expect(within(d).getByRole('button', { name: 'Add expression' })).toBeDisabled();
  });
});
