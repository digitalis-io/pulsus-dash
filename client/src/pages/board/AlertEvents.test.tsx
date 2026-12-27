/**
 * From a chart's alert marks to the alert in the history, and back (#793; #792 §4.3, §4.4). A press on a
 * firing span or on its ⚠ or ✓ opens the alert that it shows; of several it lists exactly those; a drag
 * is the chart's. The board's one overlay read has all that the marks need: a panel asks for nothing.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertEvent } from '../../api/stub/events';
import { ApiError, type AlertEvent, type AlertRuleOverlay } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import type { FrameSummary, VisSpec } from '../../engine/api';
import { frameOf, openBoard, ready, settled, show, type Board } from '../../test/boardPanelKit';
import { boardWith, panel, panelOf } from '../../test/boardTestKit';
import { installGridBox } from '../../test/fakeLayout';
import {
  installIntersectionObserver,
  setVisible,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { boardOverlays, overlayRule } from '../../test/overlayFixtures';
import { locationOf } from '../../test/renderApp';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

const at = (h: number, m: number): number => Date.UTC(2026, 10, 19, h, m);
const [FROM, TO] = [at(12, 0), at(13, 0)];
const SUMMARY: FrameSummary = {
  kind: 'line',
  geo: null,
  seriesTotal: 1,
  seriesShown: 1,
  fromMs: FROM,
  toMs: TO,
  min: 0,
  max: 3,
  last: 1,
  plot: { x: 40, y: 10, width: 400, height: 200 },
  valueAxis: { min: 0, max: 3, manual: false },
  thresholdLabels: [],
  eventLabels: [],
};
const xOf = (t: number): number => 40 + ((t - FROM) / (TO - FROM)) * 400;
/** The first lane, and the row of the marks above it. */
const LANE_Y = 213;
const MARK_Y = 204;
const PLOT_Y = 100;

type Span = AlertRuleOverlay['spans'][number];
const span = (from: number, to: number | null, state: Span['state'] = 'firing'): Span => ({
  from,
  to,
  clipped: false,
  state,
});
const RULE = overlayRule({
  state: 'firing',
  spans: [
    span(at(12, 20), at(12, 30)),
    span(at(12, 45), at(12, 48), 'pending'),
    span(at(12, 48), null),
  ],
  marks: [
    { at: at(12, 20), kind: 'onset' },
    { at: at(12, 30), kind: 'resolved' },
    { at: at(12, 48), kind: 'onset' },
  ],
});
const id = (n: number): string => String(n).padStart(32, '0');
const rule = { uid: 'r-1', title: 'checkout p99', deleted: false };
const ev = (
  n: number,
  from: number,
  to: number | null,
  over: Partial<AlertEvent> = {},
): AlertEvent =>
  alertEvent(from, {
    rule,
    instance: id(n),
    labels: { pod: `pod-${String(n)}` },
    ...(to === null ? {} : { end: to, endedBy: 'resolved' }),
    ...over,
  });
const ONE = ev(1, at(12, 20), at(12, 30));
const LIVE = ev(2, at(12, 48), null);
const pathOf = (e: AlertEvent): string =>
  `/t/demo/alerts/history/${e.rule.uid}/${e.instance}/${String(e.at)}`;

let scrolled = vi.fn();
beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  scrolled = vi.fn();
  // The page only: the menu scrolls to the board's row (#877).
  Element.prototype.scrollIntoView = function (this: Element, arg) {
    if (this.closest('aside') === null) scrolled.call(this, arg);
  };
});
afterEach(() => {
  cleanup();
  uninstallIntersectionObserver();
  vi.restoreAllMocks();
});

async function open(
  events: AlertEvent[],
  rules: AlertRuleOverlay[] = [RULE],
  o: Parameters<typeof openBoard>[1] = {},
  kind: 'line' | 'bars' | 'heatmap' | 'stateTimeline' = 'line',
  query = 'up',
) {
  const t = openBoard([panel('p-1', 'Latency', query, kind)], o);
  const overlays = vi.spyOn(t.api, 'getBoardAlertOverlays').mockResolvedValue(boardOverlays(rules));
  const stub = await t.api.events();
  stub.reset(events);
  await ready('Latency');
  show('Latency');
  await settled(t, 'Latency');
  draw(t, kind);
  await waitFor(() => {
    expect(document.querySelector('[data-alert-lanes]')).not.toBeNull();
  });
  return { ...t, stub, overlays };
}
/** The kinds whose whole plot is cells: their marks stand under it (#856). */
const CELLS = ['heatmap', 'stateTimeline'] as const;
const draw = (t: Board, kind: FrameSummary['kind'] = 'line'): void => {
  const cells = (CELLS as readonly string[]).includes(kind);
  act(() => {
    frameOf(t, 'Latency')?.emit('a11y', {
      ...SUMMARY,
      kind,
      ...(cells ? { alertBand: 18, valueAxis: null } : {}),
    });
  });
};
/** A press at the point, as the browser and then the engine tell it; `to`: where it is let go. */
function press(
  t: Board,
  x: number,
  y: number,
  to: { x: number; y: number } = { x, y },
  pointerType = 'mouse',
): void {
  const frame = frameOf(t, 'Latency');
  if (frame === undefined) throw new Error('no frame');
  const { canvas } = frame;
  fireEvent.pointerDown(canvas, { clientX: x, clientY: y, button: 0, pointerId: 1, pointerType });
  fireEvent.pointerMove(canvas, { clientX: to.x, clientY: to.y, pointerId: 1 });
  fireEvent.pointerUp(canvas, {
    clientX: to.x,
    clientY: to.y,
    button: 0,
    pointerId: 1,
    pointerType,
  });
  if (y < 210 && to.x === x) {
    act(() => {
      frame.emit('select', { source: 'pointer', item: null });
    });
  }
}
const goes = async (t: Board, e: AlertEvent): Promise<void> => {
  await waitFor(() => {
    expect(locationOf(t.router)).toContain(pathOf(e));
  });
};
const chooser = () => screen.findByRole('dialog', { name: 'Alerts at this time' });

describe('from a mark to its alert', () => {
  it.each([
    ['a firing span', xOf(at(12, 25)), LANE_Y, ONE],
    ['the strip under it', xOf(at(12, 25)), LANE_Y + 7, ONE],
    ['its ⚠', xOf(at(12, 20)), MARK_Y, ONE],
    ['its ✓', xOf(at(12, 30)), MARK_Y, ONE],
    ['a span that is still open', xOf(at(12, 55)), LANE_Y, LIVE],
  ])('%s opens it', async (_, x, y, want) => {
    const t = await open([ONE, LIVE]);
    press(t, x, y);
    await goes(t, want);
    // Back leads to the board.
    act(() => {
      void t.router.navigate(-1);
    });
    await waitFor(() => {
      expect(locationOf(t.router)).toContain('/t/demo/board/b-1');
    });
  });

  it('asks once, for the rule, the span and its state', async () => {
    const t = await open([ONE, LIVE]);
    press(t, xOf(at(12, 25)), LANE_Y);
    await goes(t, ONE);
    const q = t.stub.asked[0];
    expect(q).toMatchObject({
      rule: ['r-1'],
      from: at(12, 20),
      to: at(12, 30),
      state: ['firing', 'resolved', 'interrupted'],
    });
    expect(t.stub.asked).toHaveLength(1);
  });

  it('no data asks for no data', async () => {
    const e = ev(3, at(12, 5), at(12, 10), { state: 'nodata', endedBy: 'normal' });
    const t = await open(
      [e, ONE],
      [{ ...RULE, spans: [span(at(12, 5), at(12, 10), 'nodata')], marks: [] }],
    );
    press(t, xOf(at(12, 7)), LANE_Y);
    await goes(t, e);
    expect(t.stub.asked[0]?.state).toEqual(['nodata']);
  });

  it('several: exactly those, chosen by keyboard; Escape gives the chart back', async () => {
    const two = ev(4, at(12, 22), at(12, 29));
    const before = ev(5, at(12, 1), at(12, 19));
    const t = await open([two, ONE, before, LIVE]);
    press(t, xOf(at(12, 25)), LANE_Y);
    const list = await chooser();
    const links = await within(list).findAllByRole('link');
    expect(links.map((a) => /pod-\d/.exec(a.textContent)?.[0])).toEqual(['pod-4', 'pod-1']);
    await waitFor(() => {
      expect(document.activeElement).toBe(links[0]);
    });
    await t.user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(links[1]);
    await t.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    press(t, xOf(at(12, 25)), LANE_Y);
    await within(await chooser()).findAllByRole('link');
    await waitFor(() => {
      // The link, not the dialog that has the focus a frame before.
      expect(document.activeElement?.tagName).toBe('A');
      expect(document.activeElement?.textContent).toContain('pod-4');
    });
    await t.user.keyboard('{Enter}');
    await goes(t, two);
  });

  it('a mark offers those that begin or end there, and no others', async () => {
    const with20 = ev(6, at(12, 20), at(12, 40));
    const over20 = ev(7, at(12, 10), at(12, 40));
    const t = await open([ONE, with20, over20]);
    press(t, xOf(at(12, 20)), MARK_Y);
    const links = await within(await chooser()).findAllByRole('link');
    expect(links).toHaveLength(2);
    expect(screen.getByRole('dialog').textContent).not.toContain('pod-7');
  });

  it('more than the list holds lead to the history', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ev(100 + i, at(12, 21), at(12, 29)));
    const t = await open(many);
    press(t, xOf(at(12, 25)), LANE_Y);
    const all = await within(await chooser()).findByRole('link', { name: 'All in History' });
    expect(all.getAttribute('href')).toBe(
      '/t/demo/alerts/history?from=2026-11-19T12%3A20%3A00.000Z&to=2026-11-19T12%3A30%3A00.000Z&refresh=off&rule=r-1',
    );
  });

  it('none, and a failed read, say so, with Retry and the history', async () => {
    const t = await open([]);
    press(t, xOf(at(12, 25)), LANE_Y);
    const list = await chooser();
    expect(await within(list).findByText('The history has no alert at this time.')).toBeTruthy();
    expect(within(list).getByRole('link', { name: 'All in History' })).toBeTruthy();
    await t.user.keyboard('{Escape}');
    t.stub.failure = new ApiError('network', 'secret detail');
    press(t, xOf(at(12, 25)), LANE_Y);
    expect(await within(await chooser()).findByText('The alerts could not be read.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('secret detail');
    t.stub.failure = null;
    t.stub.reset([ONE]);
    await t.user.click(screen.getByRole('button', { name: 'Retry' }));
    await goes(t, ONE);
  });

  it('Enter on the timeline opens the alert of the span; a pending one the rules list', async () => {
    const t = await open([ONE, LIVE]);
    const lanes = screen.getByRole('listbox', { name: 'Alert timeline' });
    act(() => {
      lanes.focus();
    });
    await t.user.keyboard('{ArrowRight}{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Alerts: Latency' })).toBeTruthy();
    expect(t.stub.asked).toHaveLength(0);
    await t.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(document.activeElement).toBe(lanes);
    });
    await t.user.keyboard('{ArrowLeft}{Enter}');
    await goes(t, ONE);
  });

  it('a drag from a mark is the chart’s, and a press beside the marks inspects as before', async () => {
    const t = await open([ONE, LIVE]);
    press(t, xOf(at(12, 20)), MARK_Y, { x: xOf(at(12, 40)), y: MARK_Y });
    press(t, xOf(at(12, 25)), PLOT_Y);
    press(t, xOf(at(12, 40)), LANE_Y);
    await act(() => Promise.resolve());
    expect(t.stub.asked).toHaveLength(0);
    expect(locationOf(t.router)).toContain('/t/demo/board/b-1');
    const frame = frameOf(t, 'Latency');
    act(() => {
      frame?.emit('brush', { fromMs: at(12, 20), toMs: at(12, 40), gesture: 'drag' });
    });
    await waitFor(() => {
      expect(locationOf(t.router)).toContain('12%3A20%3A00.000Z&to=2026-11-19T12%3A40');
    });
  });

  it('spans that lie on one spot are offered together, without what lies between them', async () => {
    // One minute is 6.7 px here: 20 s are 2 px.
    const s = (m: number, sec: number): number => at(12, m) + sec * 1000;
    const [a, gap, b] = [
      ev(8, s(10, 0), s(10, 15)),
      ev(9, s(10, 16), s(10, 18), { state: 'nodata', endedBy: 'normal' }),
      ev(10, s(10, 25), s(10, 40)),
    ];
    const t = await open(
      [a, gap, b],
      [{ ...RULE, spans: [span(a.start, s(10, 15)), span(b.start, s(10, 40))], marks: [] }],
    );
    press(t, xOf(s(10, 20)), LANE_Y);
    expect(await within(await chooser()).findAllByRole('link')).toHaveLength(2);
    expect(t.stub.asked).toHaveLength(1);
  });

  it('a finger reaches further than a mouse, and over every lane', async () => {
    const second = overlayRule({
      uid: 'r-2',
      title: 'errors',
      state: 'firing',
      spans: [span(at(12, 20), at(12, 30))],
    });
    const other = ev(11, at(12, 20), at(12, 30), {
      rule: { ...rule, uid: 'r-2', title: 'errors' },
    });
    const t = await open([ONE, other], [RULE, second]);
    const [x, y] = [xOf(at(12, 25)), LANE_Y + 18];
    press(t, x, y);
    await act(() => Promise.resolve());
    expect(t.stub.asked).toHaveLength(0);
    press(t, x, y, { x, y }, 'touch');
    const list = await chooser();
    expect(await within(list).findAllByRole('link')).toHaveLength(2);
    expect(list.textContent).toContain('errors');
  });

  it('says when it ended and that a press opens it', async () => {
    await open([ONE]);
    fireEvent.pointerMove(screen.getByRole('listbox', { name: 'Alert timeline' }), {
      clientX: xOf(at(12, 25)),
      clientY: LANE_Y,
    });
    // In the chart's own card, the only one.
    const card = document.querySelector<HTMLElement>('[data-chart-tooltip]');
    expect(card?.hidden).toBe(false);
    expect(card?.querySelector('[data-alert-tip]')?.textContent).toBe(
      'checkout p99 · Firing · 12:20–12:30Press for the alert',
    );
  });

  const tip = (): string => document.querySelector('[data-alert-tip]')?.textContent ?? '';
  const hover = (x: number, y: number): void => {
    fireEvent.pointerMove(screen.getByRole('listbox', { name: 'Alert timeline' }), {
      clientX: x,
      clientY: y,
    });
  };

  it('marks that are drawn as one say no number of alerts (code review r1 finding 2)', async () => {
    const short = ev(12, at(12, 20), at(12, 21));
    const marks = [
      { at: at(12, 20), kind: 'onset' as const },
      { at: at(12, 21), kind: 'resolved' as const },
    ];
    const once = { ...RULE, spans: [span(at(12, 20), at(12, 21))], marks };
    const t = await open([short], [once]);
    hover(xOf(at(12, 20)), MARK_Y);
    expect(tip()).toBe('checkout p99 · Firing 12:20–12:21Press for the alert');
    press(t, xOf(at(12, 20)), MARK_Y);
    await goes(t, short);
    cleanup();
    // Another rule at the same time.
    await open(
      [short],
      [once, overlayRule({ uid: 'r-2', title: 'errors', spans: once.spans, marks })],
    );
    hover(xOf(at(12, 20)), MARK_Y);
    expect(tip()).toBe('Several alerts at this timePress for the alerts');
  });

  it('a tap in the plot over an alert is the chart’s (code review r1 finding 3)', async () => {
    const t = await open([ONE, LIVE]);
    for (const y of [PLOT_Y, 60, 180]) press(t, xOf(at(12, 25)), y, undefined, 'touch');
    await act(() => Promise.resolve());
    expect(t.stub.asked).toHaveLength(0);
    // Close over the lanes it is meant for them.
    press(t, xOf(at(12, 25)), 206, undefined, 'touch');
    await goes(t, ONE);
  });

  it('a tap on a mark opens the alert alone: the click that follows it inspects nothing (#871)', async () => {
    const t = await open([ONE]);
    const point = { kind: 'point', key: 'k', tMs: at(12, 20), value: 1 } as const;
    const click = (): void => {
      act(() => {
        frameOf(t, 'Latency')?.emit('select', { source: 'pointer', item: point });
      });
    };
    press(t, xOf(at(12, 20)), 206, { x: xOf(at(12, 20)) + 10, y: 206 }, 'touch');
    click();
    expect(document.querySelector('[data-inspector]')).toBeNull();
    await goes(t, ONE);
    expect(document.querySelector('[data-inspector]')).toBeNull();
  });

  it('a tap beside the marks inspects (#871)', async () => {
    const t = await open([ONE]);
    press(t, xOf(at(12, 5)), PLOT_Y, { x: xOf(at(12, 5)) + 1, y: PLOT_Y }, 'touch');
    act(() => {
      frameOf(t, 'Latency')?.emit('select', {
        source: 'pointer',
        item: { kind: 'point', key: 'k', tMs: at(12, 5), value: 1 },
      });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-inspector]')).not.toBeNull();
    });
  });

  it('a tap whose finger slips a little is still the alert’s, as it is a tap to the browser (#871)', async () => {
    const t = await open([ONE]);
    press(t, xOf(at(12, 20)), 206, { x: xOf(at(12, 20)) + 10, y: 206 }, 'touch');
    await goes(t, ONE);
  });

  it.each([
    ['over', at(12, 20), {}, 'checkout p99 · Firing 12:20–12:30'],
    ['firing now', at(12, 48), {}, 'checkout p99 · Firing since 12:48'],
    [
      'ended by a pause, which has no ✓',
      at(12, 20),
      {
        spans: [span(at(12, 20), at(12, 30))],
        steps: [
          { at: at(12, 20), n: 1 },
          { at: at(12, 30), n: 0 },
        ],
        marks: [{ at: at(12, 20), kind: 'onset' as const }],
      },
      'checkout p99 · Firing 12:20–12:30',
    ],
    [
      'silenced since',
      at(12, 20),
      {
        spans: [span(at(12, 20), at(12, 30)), span(at(12, 30), null, 'silenced')],
        marks: [{ at: at(12, 20), kind: 'onset' as const }],
      },
      'checkout p99 · Firing since 12:20',
    ],
    [
      'with an end that is not known',
      at(12, 20),
      {
        spans: [span(at(12, 20), at(13, 0))],
        steps: [{ at: at(12, 20), n: 1 }],
        marks: [{ at: at(12, 20), kind: 'onset' as const }],
      },
      'checkout p99 · Began to fire 12:20',
    ],
  ])(
    'the ⚠ of an alert %s says what it proves (code review r2 finding 1)',
    async (_, t, over, says) => {
      await open([ONE, LIVE], [{ ...RULE, ...over }]);
      hover(xOf(t), MARK_Y);
      expect(tip()).toBe(`${says}Press for the alert`);
    },
  );

  it('a span from before the window that is over says until when (code review r2 finding 1)', async () => {
    const spans = [{ ...span(at(12, 0), at(12, 10)), clipped: true }];
    await open([ONE], [{ ...RULE, spans, marks: [] }]);
    hover(xOf(at(12, 5)), LANE_Y);
    expect(tip()).toBe(
      'checkout p99 · Firing · already firing at 12:00, until 12:10Press for the alert',
    );
  });

  it('one alert silenced twice is not several (code review r2 finding 2)', async () => {
    const e = ev(40, at(12, 20), at(12, 30));
    const min = (m: number) => at(12, 0) + m * 60_000;
    const spans = [
      span(min(20), min(21), 'silenced'),
      span(min(21), min(21.5)),
      span(min(21.5), min(22.5), 'maintenance'),
      span(min(22.5), min(30)),
    ];
    const t = await open([e], [{ ...RULE, spans, marks: [] }]);
    const x = xOf(min(21));
    hover(x, LANE_Y);
    expect(tip()).toBe('checkout p99 · Firing·Silenced, In maintenancePress for the alert');
    press(t, x, LANE_Y);
    await goes(t, e);
  });

  it('a grouped cue offers all its alerts (code review r1 finding 4)', async () => {
    // Three silenced for a minute, 6.7 px and a gap of 3 px each: one cue.
    const silenced = [20, 21.5, 23].map((m, i) =>
      ev(20 + i, at(12, 0) + m * 60_000, at(12, 0) + (m + 1) * 60_000, { silenced: true }),
    );
    const t = await open(silenced, [
      {
        ...RULE,
        spans: silenced.map((e) => span(e.start, e.end ?? null, 'silenced')),
        marks: [],
      },
    ]);
    expect(document.querySelector('[data-alert-cue]')?.textContent).toBe('🔇3');
    const x = xOf(at(12, 0) + 23.5 * 60_000);
    hover(x, LANE_Y);
    expect(tip()).toBe('checkout p99 · Firing·SilencedPress for the alert');
    press(t, x, LANE_Y);
    expect(await within(await chooser()).findAllByRole('link')).toHaveLength(3);
  });

  it('the list stays while the board refreshes (code review r1 finding 5)', async () => {
    let now = at(13, 0);
    const two = ev(4, at(12, 22), at(12, 29));
    const t = await open([two, ONE], [RULE], {
      search: 'from=now-1h&to=now&refresh=off',
      now: () => now,
    });
    press(t, xOf(at(12, 25)), LANE_Y);
    const link = (await within(await chooser()).findAllByRole('link'))[1] as HTMLElement;
    await waitFor(() => {
      expect(document.activeElement?.tagName).toBe('A');
    });
    // The next window's overlays take their time.
    t.overlays.mockReturnValue(new Promise(() => undefined));
    now += 10_000;
    act(() => {
      t.clock.tick();
    });
    await waitFor(() => {
      expect(t.overlays).toHaveBeenCalledTimes(2);
    });
    expect(document.querySelector('[data-alert-lanes]')).not.toBeNull();
    expect(screen.getByRole('dialog', { name: 'Alerts at this time' })).toBeTruthy();
    expect(document.activeElement?.tagName).toBe('A');
    await t.user.click(link);
    await goes(t, ONE);
  });

  // #856: without the alerts the plot is higher, so its cells would jump twice a refresh.
  it.each(['line', 'bars', 'heatmap', 'stateTimeline'] as const)(
    '%s: a refresh with a slow read of the alerts keeps them in the spec',
    async (kind) => {
      let now = at(13, 0);
      const query =
        kind === 'heatmap' ? 'sum(rate(http_request_duration_seconds_bucket[5m])) by (le)' : 'up';
      const o = { search: 'from=now-1h&to=now&refresh=off', now: () => now };
      const t = await open([ONE], [RULE], o, kind, query);
      const frame = frameOf(t, 'Latency');
      const specs = (): VisSpec[] =>
        (frame?.calls ?? []).filter((c) => c.method === 'setSpec').map((c) => c.args[0] as VisSpec);
      const before = specs().length;
      let answer: (v: ReturnType<typeof boardOverlays>) => void = () => undefined;
      t.overlays.mockReturnValue(
        new Promise((r) => {
          answer = r;
        }),
      );
      const reads = t.range.mock.calls.length;
      now += 10_000;
      act(() => {
        t.clock.tick();
      });
      await waitFor(() => {
        expect(t.overlays).toHaveBeenCalledTimes(2);
        expect(t.range.mock.calls.length).toBeGreaterThan(reads);
      });
      await settled(t, 'Latency');
      expect(document.querySelector('[data-alert-lanes]')).not.toBeNull();
      await act(async () => {
        answer(boardOverlays([{ ...RULE, title: 'renamed' }]));
        await new Promise((r) => setTimeout(r, 5));
      });
      expect(frameOf(t, 'Latency')).toBe(frame);
      for (const s of specs().slice(before)) {
        expect(s).toMatchObject({ kind, alerts: { laneRows: 1 } });
      }
      expect(screen.getAllByRole('option')[0]?.textContent).toContain('renamed');
    },
  );

  it('a drag that comes back to where it began is no press (code review r1 finding 9)', async () => {
    const t = await open([ONE, LIVE]);
    const canvas = frameOf(t, 'Latency')?.canvas as HTMLCanvasElement;
    const [x, y] = [xOf(at(12, 25)), LANE_Y];
    fireEvent.pointerDown(canvas, { clientX: x, clientY: y, button: 0, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: x + 60, clientY: y, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: x, clientY: y, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: x, clientY: y, button: 0, pointerId: 1 });
    await act(() => Promise.resolve());
    expect(t.stub.asked).toHaveLength(0);
  });

  it('30 panels with alerts cost one read of the board, and none a panel', async () => {
    const panels = Array.from({ length: 30 }, (_, i) =>
      panel(`p-${String(i + 1)}`, `Panel ${String(i + 1)}`, 'up', 'line'),
    );
    const t = openBoard(panels);
    const overlays = vi.spyOn(t.api, 'getBoardAlertOverlays').mockResolvedValue(
      boardOverlays([
        {
          ...RULE,
          panels: panels.map((p) => ({
            panel: p.id,
            refs: ['A'],
            link: { state: 'inSync' as const },
          })),
        },
      ]),
    );
    const list = vi.spyOn(t.api, 'listAlertEvents');
    await ready('Panel 1', 'Panel 30');
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /^Alerts: / })).toHaveLength(30);
    });
    expect(overlays).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
  });
});

describe('on bars (#646)', () => {
  /** The panel's spec as it was given to the engine. */
  const specOf = (t: Board) =>
    frameOf(t, 'Latency')?.last('setSpec')?.[0] as Extract<VisSpec, { kind: 'bars' }>;

  it('time buckets have the tint and the lanes, and a press opens the alert', async () => {
    const t = await open([ONE, LIVE], [RULE], {}, 'bars');
    expect(specOf(t).kind).toBe('bars');
    expect(specOf(t).alerts).toMatchObject({ laneRows: 1, problem: [], areas: [] });
    expect(specOf(t).alerts?.tint).toHaveLength(2);
    press(t, xOf(at(12, 25)), LANE_Y);
    await goes(t, ONE);
  });

  it('have the alert line while a bar is a step’s value, not when it is a sum (#849)', async () => {
    // One series: several are a stack.
    const t = await open([ONE], [RULE], {}, 'bars', 'sum(a) / sum(b)');
    const lines = () => document.querySelectorAll('[data-alert-line]').length;
    const summary = (by?: 'sum' | 'highest') => {
      act(() => {
        const s: FrameSummary = { ...SUMMARY, kind: 'bars', ...(by === undefined ? {} : { binned: { steps: 4, by } }) }; // prettier-ignore
        frameOf(t, 'Latency')?.emit('a11y', s);
      });
    };
    summary();
    expect(lines()).toBe(1);
    summary('highest');
    expect(lines()).toBe(1);
    summary('sum');
    expect(lines()).toBe(0);
    expect(document.querySelector('[data-alert-chip]')).not.toBeNull();
    expect(document.querySelector('[data-alert-lanes]')).not.toBeNull();
  });
});

describe('on cells (#856)', () => {
  const BUCKETS = 'sum(rate(http_request_duration_seconds_bucket[5m])) by (le)';
  const openCells = (kind: (typeof CELLS)[number], extra = {}) =>
    open([ONE, LIVE], [RULE], extra, kind, kind === 'heatmap' ? BUCKETS : 'up');

  it.each(
    CELLS.flatMap((kind) => [
      [kind, 'its ⚠', 'mouse', at(12, 20), 216, ONE] as const,
      [kind, 'its ✓', 'touch', at(12, 30), 216, ONE] as const,
      [kind, 'its span', 'mouse', at(12, 25), 226, ONE] as const,
      [kind, 'its span', 'touch', at(12, 55), 240, LIVE] as const,
    ]),
  )('%s: a press on %s by %s opens the alert', async (kind, _, by, t0, y, want) => {
    const t = await openCells(kind);
    press(t, xOf(t0), y, undefined, by);
    await goes(t, want);
  });

  it.each(CELLS)('%s: the lowest row is the chart’s, for a finger too', async (kind) => {
    const t = await openCells(kind);
    for (const by of ['mouse', 'touch']) press(t, xOf(at(12, 20)), 207, undefined, by);
    await act(() => Promise.resolve());
    expect(t.stub.asked).toHaveLength(0);
    expect(document.querySelector('[data-over-alert]')).toBeNull();
    expect(locationOf(t.router)).toContain('/t/demo/board/b-1');
  });

  it.each(CELLS)('%s: by keyboard, as on a line', async (kind) => {
    const t = await openCells(kind);
    act(() => {
      screen.getByRole('listbox', { name: 'Alert timeline' }).focus();
    });
    await t.user.keyboard('{ArrowRight}{ArrowRight}{Enter}');
    await goes(t, LIVE);
  });

  it.each(CELLS)('%s: brackets the alert that its board was opened for', async (kind) => {
    const extra = `&alert=r-1.${ONE.instance}.${String(ONE.at)}&panel=p-1`;
    await openCells(kind, { extra });
    const line = await screen.findByRole('status', { name: 'Alert shown on this board' });
    expect(line.textContent).not.toContain('marks no alerts');
    await waitFor(() => {
      const m = document.querySelector('[data-alert-focus]');
      expect(m?.getAttribute('visibility')).toBe('visible');
      expect(Number(m?.getAttribute('data-x0'))).toBeCloseTo(xOf(at(12, 20)));
    });
  });

  it('display thresholds get no handles on cells', async () => {
    const p = panel('p-1', 'Latency', BUCKETS, 'heatmap');
    const steps = [{ value: 1, state: 'degraded' as const, label: '' }];
    const vis = { ...p.vis, thresholds: { direction: 'above' as const, steps } };
    const t = openBoard([{ ...p, vis }]);
    vi.spyOn(t.api, 'getBoardAlertOverlays').mockResolvedValue(boardOverlays([RULE]));
    await ready('Latency');
    show('Latency');
    await settled(t, 'Latency');
    draw(t, 'heatmap');
    await waitFor(() => {
      expect(document.querySelector('[data-alert-lanes]')).not.toBeNull();
    });
    expect(document.querySelector('[data-threshold-layer]')).toBeNull();
  });
});

describe('from the rules of a panel to the history', () => {
  it('each rule has its History, and the panel one of all its rules, at the board’s range', async () => {
    const t = await open([ONE], [RULE, overlayRule({ uid: 'r-2', title: 'errors' })]);
    await t.user.click(within(panelOf('Latency')).getByRole('button', { name: /^Alerts: / }));
    const list = await screen.findByRole('dialog', { name: 'Alerts: Latency' });
    const hrefs = within(list)
      .getAllByRole('link', { name: 'History' })
      .map((a) => new URL(a.getAttribute('href') ?? '', 'http://x').searchParams);
    expect(hrefs.map((h) => h.getAll('rule'))).toEqual([['r-1', 'r-2'], ['r-1'], ['r-2']]);
    for (const h of hrefs) expect(h.get('from')).toBe('2026-11-19T12:00:00.000Z');
  });
});

describe('from an alert to its chart', () => {
  const KEYS = `&alert=r-1.${ONE.instance}.${String(ONE.at)}&panel=p-1`;
  const chip = () => screen.findByRole('status', { name: 'Alert shown on this board' });

  it('marks its time, goes to its panel, and leads back', async () => {
    const t = await open([ONE, LIVE], [RULE], { extra: KEYS });
    expect((await chip()).textContent).toContain('checkout p99, 12:20–12:30');
    await waitFor(() => {
      expect(document.activeElement).toBe(panelOf('Latency'));
    });
    expect(scrolled).toHaveBeenCalledTimes(1);
    const mark = await waitFor(() => {
      const m = document.querySelector('[data-alert-focus]');
      if (m === null) throw new Error('no bracket');
      return m;
    });
    expect(Number(mark.getAttribute('data-x0'))).toBeCloseTo(xOf(at(12, 20)));
    expect(Number(mark.getAttribute('data-x1'))).toBeCloseTo(xOf(at(12, 30)));
    // The address stays as it was opened: Back returns to where the reader came from.
    expect(t.router.state.historyAction).not.toBe('PUSH');
    const back = within(await chip()).getByRole('link', { name: 'Back to the alert' });
    expect(back.getAttribute('href')).toBe(pathOf(ONE));
    await t.user.click(within(await chip()).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(locationOf(t.router)).not.toMatch(/alert=|panel=/);
    });
    await waitFor(() => {
      expect(document.querySelector('[data-alert-focus]')).toBeNull();
      expect(screen.queryByRole('status', { name: 'Alert shown on this board' })).toBeNull();
    });
  });

  it('opens the collapsed section that its panel is in', async () => {
    const seed = boardWith([], {
      sections: [
        {
          id: 's-1',
          title: 'More',
          collapsed: true,
          panels: [panel('p-1', 'Latency', 'up', 'line')],
        },
      ],
    });
    const t = openBoard([], { seed, extra: KEYS });
    (await t.api.events()).reset([ONE]);
    await ready('Latency');
    await waitFor(() => {
      expect(document.activeElement).toBe(panelOf('Latency'));
    });
    expect(locationOf(t.router)).toContain('expand=s-1');
  });

  it('goes to a panel far below the view, and focuses it once it is there (code review r1 finding 1)', async () => {
    const restore = installGridBox(1200);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
    try {
      const far = panel('p-1', 'Latency', 'up', 'line', [0, 200, 6, 8]);
      const t = openBoard([panel('p-2', 'Top', 'up', 'line', [0, 0, 6, 8]), far], { extra: KEYS });
      (await t.api.events()).reset([ONE]);
      await screen.findByRole('heading', { level: 3, name: 'Top' });
      const card = await waitFor(() => {
        const c = document.querySelector<HTMLElement>('[data-panel-placeholder="p-1"]');
        if (c === null) throw new Error('not a placeholder');
        return c;
      });
      await waitFor(() => {
        expect(scrolled.mock.instances).toContain(card);
      });
      // The browser scrolls, the card nears the view, and its panel mounts.
      act(() => {
        setVisible(card, true);
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(document.querySelector('[data-panel-id="p-1"]'));
      });
    } finally {
      restore();
    }
  });

  it('a running alert is read again, and its end shown (code review r1 finding 6)', async () => {
    const t = await open([LIVE], [RULE], {
      extra: `&alert=r-1.${LIVE.instance}.${String(LIVE.at)}&panel=p-1`,
    });
    expect((await chip()).textContent).toContain('checkout p99, since 12:48');
    t.stub.reset([{ ...LIVE, end: at(12, 55), endedBy: 'resolved' }]);
    await t.user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(async () => {
      expect((await chip()).textContent).toContain('checkout p99, 12:48–12:55');
    });
    expect(
      Number(document.querySelector('[data-alert-focus]')?.getAttribute('data-x1')),
    ).toBeCloseTo(xOf(at(12, 55)));
  });

  it('one that began before the kept history says so', async () => {
    await open([{ ...ONE, startsBefore: true }], [RULE], { extra: KEYS });
    expect((await chip()).textContent).toContain('checkout p99, before 12:20–12:30');
  });

  it('brackets the time of a folded rule that a worse one covers (code review r1 finding 11)', async () => {
    const hidden = overlayRule({
      uid: 'r-9',
      title: 'z',
      severity: 'SEV4',
      spans: [span(at(12, 20), at(12, 30))],
    });
    const others = ['a', 'b', 'c', 'd'].map((uid) =>
      overlayRule({
        uid,
        title: uid,
        state: 'firing',
        severity: 'SEV1',
        spans: [span(at(12, 0), null)],
      }),
    );
    const e = ev(30, at(12, 20), at(12, 30), { rule: { ...rule, uid: 'r-9' } });
    await open([e], [...others, hidden], {
      extra: `&alert=r-9.${e.instance}.${String(e.at)}&panel=p-1`,
    });
    await chip();
    await waitFor(() => {
      const m = document.querySelector('[data-alert-focus]');
      expect(m?.getAttribute('visibility')).toBe('visible');
      expect(m?.getAttribute('d')).toContain('V20');
    });
  });

  it('says when the panel’s kind of chart marks no alerts (code review r1 finding 7)', async () => {
    const t = openBoard([panel('p-1', 'Latency', 'up', 'stat')], { extra: KEYS });
    (await t.api.events()).reset([ONE]);
    expect((await chip()).textContent).toContain('This kind of chart marks no alerts.');
  });

  it('says when the chart is no longer on the board', async () => {
    await open([ONE], [RULE], { extra: KEYS.replace('panel=p-1', 'panel=gone') });
    expect((await chip()).textContent).toContain('This board no longer has the alert’s chart');
    expect(document.querySelector('[data-alert-focus]')).toBeNull();
  });

  it('an alert that can’t be read marks nothing', async () => {
    await open([LIVE], [RULE], { extra: KEYS });
    await waitFor(() => {
      expect(document.activeElement).toBe(panelOf('Latency'));
    });
    expect(screen.queryByRole('status', { name: 'Alert shown on this board' })).toBeNull();
    expect(document.querySelector('[data-alert-focus]')).toBeNull();
  });
});
