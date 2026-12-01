/**
 * Stable top-k on a board panel (#543; SRF-079): every grouping syntax of a line panel's topk sends
 * rank mean, and the panel shows the server's note.
 */
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import type { RangeResult } from '../../data/decode';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { openBoard, ready, reqs, settled, show } from '../../test/boardPanelKit';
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
