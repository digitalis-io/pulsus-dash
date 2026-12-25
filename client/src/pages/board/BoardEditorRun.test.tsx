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
import type { FrameData } from '../../engine/api';
import { boardWith, engineWrapper, panelOf, panelState } from '../../test/boardTestKit';
import { ABS24, ready, settledLanguage, show } from '../../test/boardPanelKit';
import { fakeEngine, type FakeEngine } from '../../test/fakeEngine';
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
 * What renders the panel behind the editor in one run of a new text, beside each answer for it: the
 * text typed, the run, its 3D button off and on again, the shimmer, the answer's own facts and the end
 * of the load. Each at most once; a busy host only decides which of them share a render. The loop
 * rendered hundreds.
 */
const RUN_STEPS = 7;
/**
 * At most this many range requests for the new text: a cold line view's coarse pass, its visible
 * part, its flanks and the zoom-out ladder (#304, PRF-027), each once. At this width 24 h has a
 * 30 s step: 2 coarse requests, 5 of three buckets for the window, as many for the flanks (#811) and
 * a few for the ladder. The loop sent without end.
 */
const RUN_REQUESTS = 16;
/** How long the stub takes to answer (as e2e E8's `queryDelayMs`). */
const DELAY_MS = 150;
/**
 * Every value of the new text's answer (#598): the stub's made-up values for the old text never
 * equal it, so a frame of only this value is the new answer drawn, not the frame before the run.
 */
const NEW_VALUE = 4242;

/** The new text's answer: the stub's, each sample `NEW_VALUE`. */
function marked(r: RangeResult): RangeResult {
  return {
    ...r,
    series: r.series.map((s) => ({
      ...s,
      values: new Float64Array(s.values.length).fill(NEW_VALUE),
    })),
  };
}

/**
 * The finite values of the series the panel behind the editor last handed its live frame, or
 * undefined before it has handed any.
 */
function drawnValues(engine: FakeEngine, title: string): number[] | undefined {
  const p = panelOf(title);
  const f = engine.frames.filter((x) => x.disposed === 0 && p.contains(x.canvas)).at(-1);
  const d = f?.last('setData')?.[0] as FrameData | undefined;
  if (d?.kind !== 'series') return undefined;
  return d.series.flatMap((s) => [...s.values].filter((v) => Number.isFinite(v)));
}

/**
 * The board on the stub with the range store on (the default), each answer `DELAY_MS` late and
 * the new text's answer `marked`.
 */
async function openEditor() {
  const api = new StubApi(boardWith([panel]));
  const real = api.queryRange.bind(api);
  const engine = fakeEngine();
  /** The answers for what the new text shows (none is counted that is fetched ahead). */
  let answered = 0;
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
        })
          .then(() => real(tenant, req, signal))
          .then((r) => {
            if (req.query !== NEW) return r;
            if (req.priority === 'low') return marked(r);
            answered += 1;
            return marked(r);
          }),
    );
  const t = renderApp(`/t/demo/board/b-1?${ABS24}`, { api, wrapper: engineWrapper(engine) });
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
  return { t, d, range, engine, answered: () => answered };
}

/** Lets timers and effects run for `ms`, inside `act`. */
async function idle(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe('a run with the panel editor open (#596)', () => {
  it('loads the new text once and renders the panel behind once for each step of it', async () => {
    const errors = vi.spyOn(console, 'error');
    const { t, d, range, engine, answered } = await openEditor();
    await idle(4 * DELAY_MS);
    // The frame before the run draws the old text's answer, which never has the new value.
    expect(drawnValues(engine, 'Rates')?.length).toBeGreaterThan(0);
    expect(drawnValues(engine, 'Rates')).not.toContain(NEW_VALUE);
    renders.clear();
    const before = range.mock.calls.length;
    const q = within(d).getByRole('textbox', { name: 'Query' });
    fireEvent.input(q, { target: { value: NEW } });
    await t.user.click(within(d).getByRole('button', { name: 'Run query' }));
    // Long enough for a loop to show itself many times over, and for the answers to land.
    await idle(10 * DELAY_MS);
    const loops = errors.mock.calls.filter((c) => String(c[0]).includes('Maximum update depth'));
    expect(loops.map((c) => String(c[0]).slice(0, 60))).toEqual([]);
    // The old text's context (one window either side) is prefetched once no query has run for 1 s
    // (#562), so on a busy host it can start beside the run, which rightly cancels it (#774). It is
    // marked `low`; anything else after the run is for the new text.
    const calls = range.mock.calls
      .slice(before)
      .filter(([, r]) => r.query === NEW || r.priority !== 'low');
    const sent = calls.map(([, r]) => JSON.stringify([r.query, r.stepMs, r.fromMs, r.toMs]));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter(([, r]) => r.query !== NEW)).toEqual([]);
    // Each request once, none cancelled: the two runs share the load in flight.
    expect(new Set(sent).size, sent.join('\n')).toBe(sent.length);
    expect(calls.filter(([, , signal]) => signal?.aborted === true)).toEqual([]);
    expect(sent.length, sent.join('\n')).toBeLessThanOrEqual(RUN_REQUESTS);
    const n = renders.get('Rates') ?? 0;
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual(answered() + RUN_STEPS);
    // The new text's answer is drawn: the panel behind the editor shows a frame, and its live
    // frame's data is the new answer only, not the frame drawn before the run.
    await waitFor(() => {
      expect(panelState('Rates')).toBe('frame');
      const v = drawnValues(engine, 'Rates') ?? [];
      expect(v.length).toBeGreaterThan(0);
      expect(
        v.every((x) => x === NEW_VALUE),
        v.slice(0, 8).join(', '),
      ).toBe(true);
    });
  });
});
