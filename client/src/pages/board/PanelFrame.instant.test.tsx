/**
 * Instant is PromQL's (#551 §4; T22-020): a saved instant panel on LogQL runs its range (log) query
 * and says so in its header; the same panel on PromQL runs instant with no note.
 */
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { flush, openBoard, ready, show } from '../../test/boardPanelKit';
import { installLogLayout, metric, openLogBoard } from '../../test/boardLogKit';
import { panelOf } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));
vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));

let restoreLayout: () => void = () => undefined;
beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
  restoreLayout = installLogLayout();
});

afterEach(() => {
  cleanup();
  restoreLayout();
  vi.restoreAllMocks();
  uninstallIntersectionObserver();
});

const bars = (lang: 'promql' | 'logql', text: string): DataPanelSpec => ({
  id: 'p-1',
  title: 'Now',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  query: { lang, text },
  vis: { kind: 'barchart', options: { queryType: 'instant' } },
});

describe('a saved instant LogQL panel', () => {
  it('a saved instant LogQL panel runs over the range with the note', async () => {
    const p = bars('logql', 'sum by (app) (count_over_time({app="a"}[5m]))');
    const t = openLogBoard([p]);
    await ready(p.title);
    show(p.title);
    await waitFor(() => {
      expect(t.logs.length).toBeGreaterThan(0);
    });
    for (const c of t.logs) await c.resolve(metric());
    await waitFor(() => {
      expect(panelOf(p.title).querySelector('[data-instant-note]')?.textContent).toBe(
        'Over the time range: Instant is for PromQL',
      );
    });
    expect(t.instant).not.toHaveBeenCalled();
  });

  it('the same panel on PromQL runs instant, with no note', async () => {
    const p = bars('promql', 'up');
    const t = openBoard([p]);
    await ready(p.title);
    show(p.title);
    await waitFor(() => {
      expect(t.instant).toHaveBeenCalled();
    });
    await flush();
    expect(panelOf(p.title).querySelector('[data-instant-note]')).toBeNull();
  });
});
