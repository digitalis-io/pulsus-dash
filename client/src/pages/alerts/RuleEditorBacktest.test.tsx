/**
 * The rule editor's backtest, Save paused and Pause/Resume (#627 §4.1, §4.2; ALR-011, ALR-099,
 * ALR-100, VIZ-059): the backtest row replaces the preview, its handle commits into the draft with
 * no new read, each condition shows its spans, a linked rule's Fired row, the fall-back of a
 * condition the core cannot simulate, a managed rule's read-only chart, and the paused create.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chunksOf } from '../../alerts/backtest';
import type { AlertRuleSpec } from '../../alerts/spec';
import { spanWindow } from '../../alerts/useRuleBacktest';
import { StubApi } from '../../api/StubApi';
import { stubBacktestChunk } from '../../api/stub/backtest';
import {
  ApiError,
  RuleConflictError,
  type AlertRule,
  type AlertRuleOverlay,
  type BoardAlertOverlays,
} from '../../api/types';
import { stepValue } from '../../charts/valueY';
import { summaryOf } from '../../test/backtestKit';
import { engineWrapper } from '../../test/boardTestKit';
import { fakeEngine, type FakeEngine } from '../../test/fakeEngine';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { renderApp, T } from '../../test/renderApp';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));
vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));

// These type whole rules through the real editor fields: slow on a loaded host.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  installResizeObserver();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const MIN = 60_000;
const NOW = Math.floor(T / MIN) * MIN;
const QS = '?from=now-1h&to=now&refresh=off';
const NEW = `/t/demo/alerts/rules/new${QS}`;
const A = 'sum(rate(http_requests_total{code=~"5.."}[5m]))';
const B = 'sum(rate(http_requests_total[5m]))';

const SPEC: AlertRuleSpec = {
  title: 'Checkout 5xx ratio',
  ownerTeam: 'payments',
  kind: 'threshold',
  queries: [
    { ref: 'A', lang: 'promql', text: A },
    { ref: 'B', lang: 'promql', text: B },
    { ref: 'C', lang: 'expression', text: 'A / B' },
  ],
  condition: { type: 'threshold', ref: 'C', op: 'above', value: 0.02 },
  interval: '1m',
  for: '5m',
  severity: 'SEV2',
};

/**
 * The kit's ratio: 0.01 but for bumps of 8 m, 12 m and 20 m at 0.03, so "> 0.02 for 5m" fires 3
 * times and "> 0.02 for 10m" twice.
 */
const BUMPS: [number, number][] = [
  [NOW - 3 * 60 * MIN, 8],
  [NOW - 2 * 60 * MIN, 12],
  [NOW - 60 * MIN, 20],
];
const ratioAt = (t: number): number =>
  BUMPS.some(([from, len]) => t >= from && t < from + len * MIN) ? 0.03 : 0.01;

/** The stub with its backtest answering `value` for one series. */
function kit(value: (t: number) => number = ratioAt) {
  const api = new StubApi();
  const chunks = vi
    .spyOn(api, 'backtestChunk')
    .mockImplementation((req) =>
      Promise.resolve(stubBacktestChunk(req, 0, [{ pod: 'a' }], (_s, t) => value(t))),
    );
  return { api, chunks };
}

function open(url: string, api: StubApi, engine: FakeEngine = fakeEngine()) {
  return { ...renderApp(url, { api, wrapper: engineWrapper(engine) }), engine };
}

async function loaded(title = SPEC.title): Promise<HTMLInputElement> {
  const t = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Title' });
  await waitFor(() => {
    expect(t.value).toBe(title);
  });
  return t;
}

/** Waits for the backtest's chart frame and gives it a value axis [min, max]. */
async function drawn(engine: FakeEngine, min: number, max: number): Promise<void> {
  await waitFor(() => {
    expect(engine.frames.length).toBeGreaterThan(0);
  });
  act(() => {
    engine.frames.at(-1)?.emit('a11y', summaryOf(min, max, NOW - 30 * 1_440 * MIN, NOW));
  });
}

function figure(name: RegExp): HTMLElement {
  const box = document.querySelector<HTMLElement>('[data-backtest-figures]');
  if (box === null) throw new Error('no figures');
  return within(box).getByText(name);
}

/** The lane table's rows as [row, from, to] texts. */
function laneRows(): string[][] {
  const table = screen.queryByRole('table', { name: 'Alert lane' });
  if (table === null) return [];
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((r) =>
      within(r)
        .queryAllByRole('cell')
        .map((c) => c.textContent),
    );
}

const valueInput = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Threshold value' });

const disabled = (el: HTMLElement): boolean =>
  el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';

describe('the editor backtest (#627 §4.1; ALR-099, ALR-011, VIZ-059)', () => {
  it('editor backtest replaces the preview', async () => {
    const { api, chunks } = kit();
    const r = await api.createAlertRule(SPEC);
    const { engine } = open(`/t/demo/alerts/rules/${r.uid}${QS}`, api);
    await loaded();
    await waitFor(() => {
      expect(document.querySelector('[data-backtest-chart]')).not.toBeNull();
    });
    expect(document.querySelector('[data-rule-preview]')).toBeNull();
    // 7 d by default: 30 d is the least exact (#814).
    expect(screen.getByRole('radio', { name: '7 d' })).toBeChecked();
    await drawn(engine, 0, 0.05);
    await waitFor(() => {
      expect(figure(/^Would have fired/)).toHaveTextContent('Would have fired · 3');
    });
    // The window's reads, then the one it is compared with.
    const want = chunksOf(spanWindow('7d', T, MIN), MIN).length;
    expect(want).toBe(29);
    await waitFor(() => {
      expect(chunks).toHaveBeenCalledTimes(want + 1);
    });
    expect(screen.queryByText(/averaged data/)).toBeNull();
  });

  it('says when its data is averaged (#814)', async () => {
    const { api, chunks } = kit();
    // The short read has another value than the window's.
    chunks.mockImplementation((req) =>
      Promise.resolve(
        stubBacktestChunk(req, 0, [{ pod: 'a' }], (_s, t) =>
          req.to - req.from < 60 * MIN ? 0.04 : ratioAt(t),
        ),
      ),
    );
    const r = await api.createAlertRule(SPEC);
    const { user } = open(`/t/demo/alerts/rules/${r.uid}${QS}`, api);
    await loaded();
    const short =
      'Simulated on averaged data: the rule itself can fire more or less often than shown.';
    const long =
      'Over 30 days this may use averaged data: the rule itself can fire more or less often than shown.';
    expect(await screen.findByText(short)).toBeVisible();
    await user.click(screen.getByRole('radio', { name: '30 d' }));
    expect(await screen.findByText(long)).toBeVisible();
    expect(screen.queryByText(short)).toBeNull();
  });

  it('editor handle commits the value', async () => {
    const { api, chunks } = kit();
    const r = await api.createAlertRule(SPEC);
    const { engine, user } = open(`/t/demo/alerts/rules/${r.uid}${QS}`, api);
    await loaded();
    await drawn(engine, 0, 0.05);
    await waitFor(() => {
      expect(figure(/^Would have fired/)).toHaveTextContent('Would have fired · 3');
    });
    const calls = chunks.mock.calls.length;
    const slider = await screen.findByRole('slider', { name: 'Alert threshold' });
    act(() => {
      slider.focus();
    });
    fireEvent.keyDown(slider, { key: 'ArrowUp' });
    const up = stepValue(0.02, 0.05, 1, false, 0, 0.05);
    await waitFor(() => {
      expect(valueInput().value).toBe(String(up));
    });
    expect(screen.getAllByText(/^⚠ SEV2 > /).length).toBeGreaterThan(0);
    expect(chunks.mock.calls.length).toBe(calls);
    // `for` re-simulates with no new read.
    await user.click(valueInput());
    await user.clear(valueInput());
    await user.type(valueInput(), '0.02');
    const forField = screen.getAllByRole('textbox', { name: 'For' })[0];
    if (forField === undefined) throw new Error('no For');
    await user.clear(forField);
    await user.type(forField, '10m');
    await waitFor(() => {
      expect(figure(/^Would have fired/)).toHaveTextContent('Would have fired · 2');
    });
    expect(chunks.mock.calls.length).toBe(calls);
  });

  it('each condition shows its spans (ALR-100)', async () => {
    const STEP = Date.UTC(2026, 10, 19, 12, 22);
    const GAP = Date.UTC(2026, 10, 19, 10, 0);
    // 1.0, a +60 % step at 12:22, and no points for 20 min from 10:00.
    const value = (t: number): number =>
      t >= GAP && t < GAP + 20 * MIN ? NaN : t >= STEP ? 1.6 : 1;
    const base = { ...SPEC, queries: [{ ref: 'A', lang: 'promql', text: A }], for: '0' } as const;
    const specs: AlertRuleSpec[] = [
      { ...base, condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.3 } },
      { ...base, condition: { type: 'range', ref: 'A', op: 'outside', low: 0.5, high: 1.3 } },
      {
        ...base,
        condition: {
          type: 'change',
          ref: 'A',
          op: 'increase',
          by: 50,
          byMode: 'percent',
          over: '1h',
        },
      },
      { ...base, kind: 'absence', condition: { type: 'noData', ref: 'A', over: '10m' } },
    ];
    for (const [i, spec] of specs.entries()) {
      const { api } = kit(value);
      const r = await api.createAlertRule(spec);
      const { engine } = open(`/t/demo/alerts/rules/${r.uid}${QS}`, api);
      await loaded();
      await drawn(engine, 0, 2);
      await waitFor(() => {
        expect(laneRows().filter((row) => row[0] === 'Would fire').length).toBeGreaterThan(0);
      });
      if (spec.condition.type === 'change') {
        expect(laneRows().find((row) => row[0] === 'Would fire')?.[1], String(i)).toBe('12:22');
      }
      cleanup();
    }
    // Anomaly is offered, disabled, with why.
    const { api } = kit(value);
    const r = await api.createAlertRule(specs[0] ?? SPEC);
    open(`/t/demo/alerts/rules/${r.uid}${QS}`, api);
    await loaded();
    const anomaly = await screen.findByRole('radio', { name: /Anomaly/ });
    expect(disabled(anomaly)).toBe(true);
    expect(screen.getByText('Anomaly needs an entity signal with a baseline')).toBeTruthy();
  });

  it('editor unsupported falls back', async () => {
    const { api, chunks } = kit();
    const r = await api.createAlertRule(SPEC);
    const get = api.getAlertRule.bind(api);
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (uid, signal) => {
      const h = await get(uid, signal);
      return { ...h, spec: { ...h.spec, condition: { type: 'anomaly', ref: 'C' } } };
    });
    open(`/t/demo/alerts/rules/${r.uid}${QS}`, api);
    await loaded();
    expect(await screen.findByText('No backtest for this condition yet')).toBeTruthy();
    await waitFor(() => {
      expect(document.querySelector('[data-rule-preview]')).not.toBeNull();
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 50));
    });
    expect(chunks).not.toHaveBeenCalled();
  });

  it('the preview says that its data is partial (#829)', async () => {
    const { api } = kit();
    const r = await api.createAlertRule(SPEC);
    const get = api.getAlertRule.bind(api);
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (uid, signal) => {
      const h = await get(uid, signal);
      return { ...h, spec: { ...h.spec, condition: { type: 'anomaly', ref: 'C' } } };
    });
    const preview = api.previewAlertRule.bind(api);
    const answer = { truncated: true, warnings: ['at most 1 000 series'] };
    vi.spyOn(api, 'previewAlertRule').mockImplementation(async (body, signal) => {
      const a = await preview(body, signal);
      return { ...a, completeness: { ...a.completeness, ...answer } };
    });
    const { user } = open(`/t/demo/alerts/rules/${r.uid}${QS}`, api);
    await loaded();
    const card = await screen.findByRole('region', { name: 'Preview C' });
    await user.click(await within(card).findByRole('button', { name: /^Partial data/ }));
    expect(await screen.findByText('at most 1 000 series')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Narrow/ })).toBeNull();
  });

  it('editor fired row', async () => {
    const { api } = kit();
    const r = await api.createAlertRule({
      ...SPEC,
      links: [
        {
          board: 'b',
          panel: 'p-1',
          refs: ['C'],
          origin: false,
          source: { boardVersion: 1, queryHash: `sha256:${'0'.repeat(64)}` },
        },
      ],
    });
    const at = (h: number, m: number) => Date.UTC(2026, 10, 19, h, m);
    const overlays = vi
      .spyOn(api, 'getBoardAlertOverlays')
      .mockImplementation((board, w): Promise<BoardAlertOverlays> =>
        Promise.resolve({
          board,
          from: w.fromMs,
          to: w.toMs,
          etag: null,
          rules: [
            {
              uid: r.uid,
              spans: [{ from: at(10, 0), to: at(10, 20), clipped: false, state: 'firing' }],
            } as unknown as AlertRuleOverlay,
          ],
        }),
      );
    const { engine } = open(`/t/demo/alerts/rules/${r.uid}${QS}`, api);
    await loaded();
    await drawn(engine, 0, 0.05);
    await waitFor(() => {
      expect(laneRows()).toContainEqual(['Fired', '10:00', '10:20']);
    });
    expect(overlays.mock.calls.filter((c) => c[0] === 'b')).toHaveLength(1);
    cleanup();

    const standalone = kit();
    const s = await standalone.api.createAlertRule(SPEC);
    const none = vi.spyOn(standalone.api, 'getBoardAlertOverlays');
    const view = open(`/t/demo/alerts/rules/${s.uid}${QS}`, standalone.api);
    await loaded();
    await drawn(view.engine, 0, 0.05);
    await waitFor(() => {
      expect(laneRows().some((row) => row[0] === 'Would fire')).toBe(true);
    });
    expect(laneRows().some((row) => row[0] === 'Fired')).toBe(false);
    expect(none).not.toHaveBeenCalled();
  });

  it('managed backtest is read-only (T11-019)', async () => {
    const { api } = kit();
    const r = await api.createAlertRule(SPEC);
    const get = api.getAlertRule.bind(api);
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (uid, signal) => ({
      ...(await get(uid, signal)),
      managedBy: 'git:ops',
    }));
    const { engine } = open(`/t/demo/alerts/rules/${r.uid}${QS}`, api);
    await loaded();
    await drawn(engine, 0, 0.05);
    await waitFor(() => {
      expect(document.querySelector('[data-backtest-chart] [data-alert-line]')).not.toBeNull();
    });
    // The chart's own crosshair is a slider too: no handle's.
    expect(screen.queryByRole('slider', { name: /^Alert threshold/ })).toBeNull();
  });
});

describe('Save paused and Pause/Resume (#627 §4.2; ALR-099)', () => {
  /** Types the AC1 rule into a new draft. */
  async function typeAc1(user: ReturnType<typeof open>['user']) {
    const field = (name: string) => screen.findByRole('textbox', { name });
    await user.type(await field('Title'), 'Checkout 5xx ratio');
    await user.type(await field('Owner team'), 'payments');
    await user.click(await field('Query A'));
    await user.paste(A);
    await user.click(screen.getByRole('button', { name: 'Add query' }));
    await user.click(await field('Query B'));
    await user.paste(B);
    await user.click(screen.getByRole('button', { name: 'Add expression' }));
    await user.type(await field('Expression C'), 'A / B');
    await user.click(screen.getByRole('button', { name: /Condition query/ }));
    await user.click(await screen.findByRole('option', { name: 'C · A / B' }));
    await user.type(await field('Threshold value'), '0.02');
    await user.click(screen.getByRole('radio', { name: 'SEV2' }));
  }

  it('save paused', async () => {
    const { api } = kit();
    const create = vi.spyOn(api, 'createAlertRule');
    const { user } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: 'Save paused' }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    expect(create.mock.calls[0]?.[2]).toEqual({ paused: true });
    expect(typeof create.mock.calls[0]?.[1]).toBe('string');
    expect(await screen.findByText('Saved version 1 · paused')).toBeTruthy();
    expect(await screen.findByText('Paused')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save paused' })).toBeNull();
  });

  it('save paused, outcome unknown', async () => {
    const { api } = kit();
    const real = api.createAlertRule.bind(api);
    const create = vi
      .spyOn(api, 'createAlertRule')
      .mockImplementationOnce(async (spec, key, opts) => {
        await real(spec, key, opts);
        throw new ApiError('network', 'the BFF could not be reached');
      });
    const { user } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: 'Save paused' }));
    expect(await screen.findByText(/The rule may have been created/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create anyway' }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(2);
    });
    expect(create.mock.calls[1]?.[1]).toBe(create.mock.calls[0]?.[1]);
    expect(create.mock.calls[1]?.[2]).toEqual({ paused: true });
  });

  it('pause and resume', async () => {
    const { api } = kit();
    const r = await api.createAlertRule(SPEC);
    const pause = vi.spyOn(api, 'pauseAlertRule');
    const resume = vi.spyOn(api, 'resumeAlertRule');
    const { user } = open(`/t/demo/alerts/rules/${r.uid}${QS}`, api);
    const title = await loaded();
    await user.type(title, '!');
    await user.click(screen.getByRole('button', { name: 'Rule actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Pause rule' }));
    await waitFor(() => {
      expect(pause).toHaveBeenCalledWith(r.uid, '1');
    });
    expect(await screen.findByText('Paused')).toBeTruthy();
    expect(title.value).toBe(`${SPEC.title}!`);
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Rule actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Resume rule' }));
    await waitFor(() => {
      expect(resume).toHaveBeenCalledWith(r.uid, '2');
    });
    await waitFor(() => {
      expect(screen.queryByText('Paused')).toBeNull();
    });
    // A stale ETag: the conflict dialog.
    const current = await api.getAlertRule(r.uid);
    pause.mockRejectedValueOnce(new RuleConflictError({ ...current, version: 2 }, null));
    await user.click(screen.getByRole('button', { name: 'Rule actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Pause rule' }));
    expect(await screen.findByRole('dialog', { name: 'This rule changed' })).toBeTruthy();
    cleanup();

    // A managed rule: neither item.
    for (const paused of [false, true]) {
      const m = kit();
      const mr = await m.api.createAlertRule(SPEC);
      const get = m.api.getAlertRule.bind(m.api);
      vi.spyOn(m.api, 'getAlertRule').mockImplementation(
        async (uid, signal): Promise<AlertRule> => ({
          ...(await get(uid, signal)),
          paused,
          managedBy: 'git:ops',
        }),
      );
      const v = open(`/t/demo/alerts/rules/${mr.uid}${QS}`, m.api);
      await loaded();
      await v.user.click(screen.getByRole('button', { name: 'Rule actions' }));
      const item = await screen.findByRole('menuitem', {
        name: paused ? 'Resume rule' : 'Pause rule',
      });
      expect(item).toHaveAttribute('aria-disabled', 'true');
      cleanup();
    }
  });
});
