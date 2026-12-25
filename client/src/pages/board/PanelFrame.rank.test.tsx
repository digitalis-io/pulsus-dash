/**
 * Stable top-k on a board panel (#543; SRF-079): every grouping syntax of a line panel's topk sends
 * rank mean, and the panel shows the server's note.
 */
import { act, cleanup, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import type { RangeResult } from '../../data/decode';
import type { FrameSummary } from '../../engine/api';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { openBoard, ready, reqs, settled, show, T12, T13 } from '../../test/boardPanelKit';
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

function answer(): Promise<RangeResult> {
  return Promise.resolve(
    range(
      [ser(1, { ns: 'a' }, [1, 2])],
      undefined,
      plannedAs('x', {
        rank: { applied: true, op: 'topk', k: 2, grouped: true, by: 'mean' },
      }),
    ),
  );
}

describe('grouped forms', () => {
  for (const text of [
    'topk by (ns) (2, x)',
    'topk without (pod) (2, x)',
    'topk(2, x) by (ns)',
    'topk(2, x) without (pod)',
  ]) {
    it(`${text} sends rank mean and shows the note`, async () => {
      const p: DataPanelSpec = {
        id: 'p-1',
        title: 'Top',
        grid: { x: 0, y: 0, w: 6, h: 8 },
        query: { lang: 'promql', text },
        vis: { kind: 'line' },
      };
      const t = openBoard([p]);
      t.range.mockImplementation(answer);
      await ready(p.title);
      show(p.title);
      await settled(t, p.title);
      expect(reqs(t).length).toBeGreaterThan(0);
      for (const r of reqs(t)) expect(r.rank).toBe('mean');
      await waitFor(() => {
        const note = panelOf(p.title).querySelector('[data-rank-note]');
        expect(note?.textContent).toBe('Top 2 per group by mean over the range');
      });
    });
  }
});

// #849: in the header after the top-k note, never over the chart; the panel isn't rendered for it.
it('the note of merged bars stands in the header, last', async () => {
  const p: DataPanelSpec = {
    id: 'p-1',
    title: 'Top',
    grid: { x: 0, y: 0, w: 3, h: 8 },
    query: { lang: 'promql', text: 'topk(2, x)' },
    vis: { kind: 'bars' },
  };
  const t = openBoard([p]);
  t.range.mockImplementation(answer);
  await ready(p.title);
  show(p.title);
  await settled(t, p.title);
  const s: FrameSummary = {
    kind: 'bars',
    geo: null,
    seriesTotal: 1,
    seriesShown: 1,
    fromMs: T12,
    toMs: T13,
    min: 0,
    max: 3,
    last: 1,
    plot: { x: 40, y: 10, width: 400, height: 200 },
    valueAxis: { min: 0, max: 3, manual: false },
    thresholdLabels: [],
    eventLabels: [],
    binned: { steps: 12, by: 'highest' },
  };
  act(() => {
    t.engine.frames.at(-1)?.emit('a11y', s);
  });
  const note = within(panelOf(p.title)).getByRole('note', {
    name: 'Each bar is the highest of 12 steps',
  });
  const titles = note.closest('[data-panel-titles]');
  expect(titles).not.toBeNull();
  expect(titles?.lastElementChild).toBe(note);
  expect(note.previousElementSibling).toHaveAttribute('data-rank-note');
  expect(panelOf(p.title).querySelectorAll('[data-chart-frame] [data-bars-note]')).toHaveLength(0);
});
