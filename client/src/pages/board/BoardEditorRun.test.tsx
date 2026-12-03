/**
 * A run with the panel editor open (#596): the board panel behind the editor and the editor's
 * preview run the same text under one query key and one range-store view. A new text must load
 * once, render the panel behind a bounded number of times and never loop: before the fix the two
 * runs cancelled and restarted each other's load without end, and the panel's root ref set state
 * on every commit, until React stopped it with "Maximum update depth exceeded".
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import type { DataPanelSpec, RangeRequest } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import type { RangeResult } from '../../data/decode';
import { boardWith, engineWrapper, panelState } from '../../test/boardTestKit';
import { ABS24, ready, settledLanguage, show } from '../../test/boardPanelKit';
import { fakeEngine } from '../../test/fakeEngine';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { renderApp } from '../../test/renderApp';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

/** The renders of each panel, counted through its `PanelFullScreen` (as BoardRenders.test.tsx). */
const renders = vi.hoisted(() => new Map<string, number>());

vi.mock('./PanelFullScreen', async (importOriginal) => {
  const m = await importOriginal<typeof import('./PanelFullScreen')>();
  return {
    ...m,
    PanelFullScreen: function CountedFullScreen(p: Parameters<typeof m.PanelFullScreen>[0]) {
      renders.set(p.title, (renders.get(p.title) ?? 0) + 1);
      return m.PanelFullScreen(p);
    },
  };
});

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
});

afterEach(() => {
  cleanup();
  uninstallIntersectionObserver();
  vi.restoreAllMocks();
});

const TEXT = 'sum(rate(http_requests_total[5m]))';
const NEW = `${TEXT} * 2`;

const panel: DataPanelSpec = {
  id: 'p-1',
  title: 'Rates',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  query: { lang: 'promql', text: TEXT },
  vis: { kind: 'line' },
};

/**
 * At most this many renders of the panel behind the editor for one run of a new text: its loading
 * state, the coarse and the fine answer (#304), the frame they draw. The loop rendered hundreds.
 */
const RUN_RENDERS = 12;
/**
 * At most this many range requests for the new text: a cold line view's coarse pass, its visible
 * part, its flanks and the zoom-out ladder (#304, PRF-027), each once. The loop sent without end.
 */
const RUN_REQUESTS = 8;
/** How long the stub takes to answer (as e2e E8's `queryDelayMs`). */
const DELAY_MS = 150;

/** The board on the stub with the range store on (the default), each answer `DELAY_MS` late. */
async function openEditor() {
  const api = new StubApi(boardWith([panel]));
  const real = api.queryRange.bind(api);
  const range = vi
    .spyOn(api, 'queryRange')
    .mockImplementation(
      (tenant: string, req: RangeRequest, signal?: AbortSignal): Promise<RangeResult> =>
        new Promise<void>((res, rej) => {
          const t = setTimeout(res, DELAY_MS);
          signal?.addEventListener('abort', () => {
            clearTimeout(t);
            rej(new DOMException('aborted', 'AbortError'));
          });
        }).then(() => real(tenant, req, signal)),
    );
  const t = renderApp(`/t/demo/board/b-1?${ABS24}`, { api, wrapper: engineWrapper(fakeEngine()) });
  await ready('Rates');
  show('Rates');
  await settledLanguage();
  await waitFor(() => {
    expect(panelState('Rates')).toBe('frame');
  });
  await t.user.click(await screen.findByRole('button', { name: 'Edit board' }));
  await t.user.click(screen.getByRole('button', { name: 'Panel menu: Rates' }));
  await t.user.click(await screen.findByRole('menuitem', { name: 'Edit panel' }));
  const d = await screen.findByRole('dialog', { name: 'Edit panel' });
  await waitFor(() => {
    expect(range.mock.calls.length).toBeGreaterThan(0);
  });
  return { t, d, range };
}

/** Lets timers and effects run for `ms`, inside `act`. */
async function idle(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe('a run with the panel editor open (#596)', () => {
  it('loads the new text once and renders the panel behind a bounded number of times', async () => {
    const errors = vi.spyOn(console, 'error');
    const { t, d, range } = await openEditor();
    await idle(4 * DELAY_MS);
    renders.clear();
    const before = range.mock.calls.length;
    const q = within(d).getByRole('textbox', { name: 'Query' });
    fireEvent.input(q, { target: { value: NEW } });
    await t.user.click(within(d).getByRole('button', { name: 'Run query' }));
    // Long enough for a loop to show itself many times over, and for the answers to land.
    await idle(10 * DELAY_MS);
    const loops = errors.mock.calls.filter((c) => String(c[0]).includes('Maximum update depth'));
    expect(loops.map((c) => String(c[0]).slice(0, 60))).toEqual([]);
    const calls = range.mock.calls.slice(before);
    const sent = calls.map(([, r]) => JSON.stringify([r.query, r.stepMs, r.fromMs, r.toMs]));
    expect(calls.filter(([, r]) => r.query === NEW).length).toBeGreaterThan(0);
    // Each request once, none cancelled: the two runs share the load in flight.
    expect(new Set(sent).size, sent.join('\n')).toBe(sent.length);
    expect(calls.filter(([, , signal]) => signal?.aborted === true)).toEqual([]);
    expect(sent.length, sent.join('\n')).toBeLessThanOrEqual(RUN_REQUESTS);
    const n = renders.get('Rates') ?? 0;
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual(RUN_RENDERS);
    // The answer is drawn.
    await waitFor(() => {
      expect(panelState('Rates')).toBe('frame');
    });
  });
});
