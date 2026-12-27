/**
 * The alert layer of a board line panel (#526 part B §4.3; ALR-092, ALR-093): an alert line per
 * bound on the left axis (none off the axis, its chip at the edge with ↑, ↓ or ↑↓), chips 2 px
 * apart, the lanes under the plot with their ⚠ and ✓ marks, grouped 🔇 and 🛠 cues, the "+n"
 * fold label, and the lanes' listbox: ←/→ through the spans, each named from its own span and
 * count, Enter opening the list at its rule, a tooltip that says when the history is incomplete.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AlertRuleOverlay } from '../../api/types';
import { alertModel, type PanelAlertModel } from '../../alerts/overlays';
import type { PressClaim } from '../../charts/ChartFrame';
import type { FrameSummary } from '../../engine/api';
import { formatValue } from '../../i18n/format';
import { TimeZoneContext } from '../../state/timeZone';
import { panelRule } from '../../test/overlayFixtures';
import { LINEAR } from '../../vis/axes';
import { StateEncoding } from '../../theme/stateEncoding';
import { AlertLayer } from './AlertLayer';

afterEach(cleanup);

const at = (h: number, m: number, s = 0): number => Date.UTC(2026, 10, 19, h, m, s);
const FROM = at(12, 0);
const TO = at(13, 0);
const secs = (v: number): string => formatValue(v, { kind: 'time', base: 's' });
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
type Span = AlertRuleOverlay['spans'][number];
const span = (from: number, to: number | null, state: Span['state'], clipped = false): Span => ({
  from,
  to,
  clipped,
  state,
});

/** The §4.2 board: checkout p99 firing twice, four more rules (two folded). */
function rules(over: Partial<AlertRuleOverlay> = {}) {
  return [
    panelRule({
      uid: 'r-1',
      title: 'checkout p99',
      state: 'firing',
      spans: [span(at(12, 22), at(12, 31), 'firing'), span(at(12, 40), null, 'firing')],
      steps: [
        { at: at(12, 22), n: 1 },
        { at: at(12, 31), n: 0 },
        { at: at(12, 40), n: 1 },
        { at: at(12, 45), n: 3 },
      ],
      marks: [
        { at: at(12, 22), kind: 'onset' },
        { at: at(12, 31), kind: 'resolved' },
        { at: at(12, 40), kind: 'onset' },
      ],
      ...over,
    }),
    panelRule({
      uid: 'r-2',
      title: 'checkout cues',
      state: 'silenced',
      condition: { type: 'noData', ref: 'A', over: '10m' },
      // 54 s each: 6 px on this plot, their cues 6 px apart.
      spans: [
        span(at(12, 10), at(12, 10, 54), 'silenced'),
        span(at(12, 10, 54), at(12, 11, 48), 'maintenance'),
      ],
    }),
    panelRule({
      uid: 'r-3',
      title: 'checkout since',
      state: 'pending',
      condition: { type: 'noData', ref: 'A', over: '10m' },
      spans: [span(at(12, 0), at(12, 5), 'firing', true)],
    }),
    panelRule({ uid: 'r-4', title: 'z four', condition: { type: 'noData', ref: 'A', over: '5m' } }),
    panelRule({ uid: 'r-5', title: 'z five', condition: { type: 'noData', ref: 'A', over: '5m' } }),
  ];
}

function layer(
  model: PanelAlertModel | null,
  axis?: 'x' | 'y' | null,
  summary: FrameSummary = SUMMARY,
) {
  expect(model).not.toBeNull();
  if (model === null) throw new Error('no model');
  const onOpenRule = vi.fn<(uid: string | null) => void>();
  const say = vi.fn<PressClaim['say']>();
  const r = render(
    <TimeZoneContext.Provider value="UTC">
      <div>
        <AlertLayer
          model={model}
          summary={summary}
          scale={LINEAR}
          {...(axis === undefined ? {} : { axis })}
          panelId="p-1"
          onOpenRule={onOpenRule}
          claimRef={{ current: null, say, open: () => undefined }}
          opens={false}
        />
      </div>
    </TimeZoneContext.Provider>,
  );
  return { onOpenRule, say, container: r.container };
}

const translateY = (el: Element | null): number => {
  const m = /translateY\((-?[\d.]+)px\)/.exec((el as HTMLElement | null)?.style.transform ?? '');
  return m === null ? NaN : Number(m[1]);
};
const px = (v: string | undefined): number => Number((v ?? '').replace('px', ''));

describe('AlertLayer', () => {
  it('the line at 1.5 on a 0–3 axis is at y 110, with its chip', () => {
    const { container } = layer(alertModel(rules(), secs, null));
    const lines = container.querySelectorAll('[data-alert-line]');
    expect(lines).toHaveLength(1);
    expect(translateY(lines[0]?.closest('[data-value-line]') ?? null)).toBe(110);
    expect(screen.getByRole('button', { name: '⚠ SEV2 > 1.5 s · 5m' })).toBeInTheDocument();
  });

  it('a value off the axis: no line, the chip at the edge it is off with ↑, ↓ or ↑↓', () => {
    const model = alertModel(
      [
        panelRule({
          uid: 'up',
          title: 'a',
          condition: { type: 'threshold', ref: 'A', op: 'above', value: 5 },
        }),
        panelRule({
          uid: 'dn',
          title: 'b',
          condition: { type: 'threshold', ref: 'A', op: 'below', value: -1 },
        }),
        panelRule({
          uid: 'st',
          title: 'c',
          kind: 'range',
          condition: { type: 'range', ref: 'A', op: 'inside', low: -5, high: 15 },
        }),
      ],
      secs,
      null,
    );
    const { container } = layer(model);
    expect(container.querySelectorAll('[data-alert-line]')).toHaveLength(0);
    const chip = (uid: string) =>
      container.querySelector<HTMLElement>(`[data-alert-rule-line="${uid}"] [data-alert-chip]`);
    expect(chip('up')?.textContent).toMatch(/^↑ /);
    expect(chip('dn')?.textContent).toMatch(/^↓ /);
    expect(chip('st')?.textContent).toMatch(/^↑↓ /);
    // ↑ and ↑↓ at the top, ↓ at the bottom.
    expect(px(chip('dn')?.style.top)).toBeGreaterThan(px(chip('up')?.style.top));
  });

  it('chips that overlap are pushed 2 px apart, downwards', () => {
    const model = alertModel(
      [panelRule({ uid: 'a', title: 'a' }), panelRule({ uid: 'b', title: 'b' })],
      secs,
      null,
    );
    const { container } = layer(model);
    const [a, b] = [...container.querySelectorAll<HTMLElement>('[data-alert-chip]')];
    const h = px(a?.style.height);
    expect(h).toBeGreaterThan(0);
    expect(px(b?.style.top) - px(a?.style.top)).toBe(h + 2);
  });

  // #793: a chart with many alerts stays readable.
  it('many chips stay on the plot, over half of it at most; the rest is counted', () => {
    const many = Array.from({ length: 8 }, (_, i) =>
      panelRule({
        uid: `r-${String(i)}`,
        title: `rule ${String(i)}`,
        state: i === 0 ? 'firing' : 'normal',
        condition: { type: 'threshold', ref: 'A', op: 'above', value: 0.01 * i },
      }),
    );
    const { container } = layer(alertModel(many, secs, null));
    const chips = [...container.querySelectorAll<HTMLElement>('[data-alert-chip]')];
    const h = px(chips[0]?.style.height);
    expect(chips.length).toBeLessThan(8);
    expect(chips.length * (h + 2)).toBeLessThanOrEqual(100);
    for (const c of chips) expect(px(c.style.top) + h).toBeLessThanOrEqual(210);
    expect(new Set(chips.map((c) => c.style.top)).size).toBe(chips.length);
    const more = container.querySelector<HTMLElement>('[data-alert-more]');
    expect(more?.textContent).toBe(`+${String(8 - chips.length)} more`);
    expect(px(more?.style.top) + h).toBeLessThanOrEqual(210);
    // Of many lines only that of the rule that fires now is drawn, and that of the chip in use.
    const lines = (): string[] =>
      [...container.querySelectorAll('[data-alert-line]')].map(
        (x) => x.closest('[data-alert-rule-line]')?.getAttribute('data-alert-rule-line') ?? '',
      );
    expect(lines()).toEqual(['r-0']);
    const other = container.querySelector('[data-alert-rule-line="r-1"] [data-alert-chip]');
    fireEvent.focus(other as Element);
    expect(lines()).toEqual(['r-0', 'r-1']);
    fireEvent.blur(other as Element);
    expect(lines()).toEqual(['r-0']);
  });

  it('200 marks are drawn as at most 16, each for all that lie there', () => {
    const marks = Array.from({ length: 200 }, (_, i) => ({
      at: FROM + i * 18_000,
      kind: i % 2 === 0 ? ('onset' as const) : ('resolved' as const),
    }));
    const { container } = layer(alertModel(rules({ marks }), secs, null));
    const drawn = container.querySelectorAll('[data-alert-mark]');
    expect(drawn.length).toBeLessThanOrEqual(16);
    expect(drawn.length).toBeGreaterThan(10);
  });

  it('lanes under the plot, marks, grouped cues and the fold label', () => {
    const { container } = layer(alertModel(rules(), secs, null));
    const svg = container.querySelector<SVGElement>('[data-alert-lanes]');
    expect(px(svg?.style.top)).toBe(211);
    const lanes = [...container.querySelectorAll('[data-alert-lane]')];
    expect(lanes.map((l) => l.getAttribute('transform'))).toEqual(
      [0, 1, 2, 3].map((k) => `translate(0 ${String(5 * k)})`),
    );
    const marks = (kind: string) =>
      [...container.querySelectorAll(`[data-alert-mark="${kind}"]`)].map((m) =>
        Number(m.getAttribute('x')),
      );
    const onsets = marks('onset');
    expect(onsets).toHaveLength(2);
    expect(Math.abs((onsets[0] ?? 0) - xOf(at(12, 22)))).toBeLessThanOrEqual(1);
    expect(Math.abs((onsets[1] ?? 0) - xOf(at(12, 40)))).toBeLessThanOrEqual(1);
    const resolved = marks('resolved');
    expect(resolved).toHaveLength(1);
    expect(Math.abs((resolved[0] ?? 0) - xOf(at(12, 31)))).toBeLessThanOrEqual(1);
    const cues = [...container.querySelectorAll('[data-alert-cue]')].map((c) => c.textContent);
    expect(cues).toEqual(['🔇1 🛠1']);
    expect(container.querySelector('[data-alert-fold]')?.textContent).toBe('+2');
  });

  it('a group’s ⚠ has the colour of its worst (#793, code review r1 finding 10)', () => {
    const at20 = (sev: 'SEV1' | 'SEV3' | 'SEV4', uid: string, s: number) =>
      panelRule({
        uid,
        title: uid,
        severity: sev,
        spans: [span(at(12, 20, s), at(12, 40), 'firing')],
        marks: [{ at: at(12, 20, s), kind: 'onset' }],
      });
    const { container } = layer(
      alertModel([at20('SEV4', 'a', 0), at20('SEV1', 'b', 20), at20('SEV3', 'c', 40)], secs, null),
    );
    const marks = [...container.querySelectorAll('[data-alert-mark="onset"]')];
    expect(marks).toHaveLength(1);
    expect(marks[0]?.parentElement?.getAttribute('class')).toContain(
      StateEncoding.failing.className,
    );
  });

  it('the listbox: ←/→ through the spans, named from each span; Enter opens its rule', () => {
    const { onOpenRule } = layer(alertModel(rules(), secs, null));
    const box = screen.getByRole('listbox', { name: 'Alert timeline' });
    fireEvent.focus(box);
    fireEvent.keyDown(box, { key: 'ArrowRight' });
    const active = () => {
      const id = box.getAttribute('aria-activedescendant') ?? '';
      return document.getElementById(id)?.textContent ?? '';
    };
    expect(active()).toBe('checkout p99, Firing, since 12:40, 3 firing');
    fireEvent.keyDown(box, { key: 'ArrowLeft' });
    expect(active()).toBe('checkout p99, Firing, 12:22 to 12:31, 1 firing');
    // Lane 2 is the pending rule's (display order: firing, pending, silenced, then the fold).
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(active()).toContain('checkout since, already firing at 12:00, until 12:05');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onOpenRule).toHaveBeenLastCalledWith('r-3');
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box.getAttribute('aria-activedescendant')).toBeNull();
  });

  it('the tooltip of a span says when the history is incomplete', () => {
    const model = alertModel(rules({ truncated: true }), secs, null);
    const { say } = layer(model);
    const box = screen.getByRole('listbox', { name: 'Alert timeline' });
    fireEvent.focus(box);
    fireEvent.keyDown(box, { key: 'ArrowRight' });
    const note = say.mock.lastCall?.[0];
    expect(note?.text).toContain('checkout p99 · Firing · since 12:40 · 3 firing');
    expect(note?.text).toContain('History incomplete');
    // It is of the timeline's focus: without that no card stands over the page.
    fireEvent.blur(box);
    expect(say.mock.lastCall).toEqual([null]);
  });
});

// #793, #646: a chart that shows something else than what the condition compares says it by the chip alone.
describe('AlertLayer on bars', () => {
  const one = (value: number) =>
    alertModel(
      [panelRule({ condition: { type: 'threshold', ref: 'A', op: 'above', value } })],
      secs,
      null,
    );
  const lineOf = (c: HTMLElement): HTMLElement | null =>
    c.querySelector<HTMLElement>('[data-value-line]');
  const chipOf = (c: HTMLElement): HTMLElement | null =>
    c.querySelector<HTMLElement>('[data-alert-chip]');

  /** A bar chart of these bars; `ends`: how far each reaches with its value; `across`: all of its row, if not told. */
  const bars = (along: boolean, ends: number[], across?: number): FrameSummary => ({
    ...SUMMARY,
    kind: 'barchart',
    bars: {
      along,
      ends,
      across: ends.map(
        () => across ?? (along ? SUMMARY.plot.height : SUMMARY.plot.width) / ends.length,
      ),
    },
  });

  it('bars that lie: the line stands at its value, and its chip in the rows with room, over its end mark', () => {
    const { container } = layer(one(1.5), 'x', bars(true, [400, 300, 200, 100]));
    expect(lineOf(container)?.style.transform).toBe('translate(240px, 10px) rotate(90deg)');
    expect(lineOf(container)?.style.width).toBe('200px');
    const h = px(chipOf(container)?.style.height);
    expect(px(chipOf(container)?.style.top) + h).toBe(202);
    cleanup();
    // The shortest first: over the long rows.
    const up = layer(one(1.5), 'x', bars(true, [100, 200, 300, 400])).container;
    expect(px(chipOf(up)?.style.top) + h).toBeLessThanOrEqual(110);
    cleanup();
    // Off the axis: to the right, not upwards.
    const off = layer(one(5), 'x', bars(true, [100])).container;
    expect(lineOf(off)).toBeNull();
    expect(chipOf(off)?.textContent).toMatch(/^→ /);
  });

  it('bars that stand: the chip is at the plot’s top, over the bars with room there, in any order', () => {
    const at = (ends: number[]) => {
      const { container } = layer(one(1.5), 'y', bars(false, ends));
      expect(translateY(lineOf(container))).toBe(110);
      const chip = chipOf(container);
      const got = chip === null ? null : [px(chip.style.left), px(chip.style.top)];
      cleanup();
      return got;
    };
    const right = SUMMARY.plot.x + SUMMARY.plot.width;
    expect(at([12, 60, 120, 180])).toEqual([right - 16, 10]);
    // The highest last: left of it.
    expect(at([180, 120, 60, 12])).toEqual([right - SUMMARY.plot.width / 4, 10]);
    // High all along: the line alone, as the badge leads to the rules.
    expect(at([12, 14, 13, 12])).toBeNull();
  });

  it('long bars that leave room between them: the chip is there, clear of each (#883)', () => {
    const { x, y, width, height } = SUMMARY.plot;
    const bottom = (ends: number[], across: number): number | null => {
      const chip = chipOf(layer(one(1.5), 'x', bars(true, ends, across)).container);
      const got = chip === null ? null : px(chip.style.top) + px(chip.style.height);
      cleanup();
      return got;
    };
    // Two rows of 100 px with bars of 28: under the last, over the line's end mark.
    expect(bottom([430, 420], 28)).toBe(y + height - 8);
    // Three of 67 px: no room under the last, so over it.
    expect(bottom([430, 420, 410], 28)).toBeCloseTo(y + (5 / 6) * height - 15);
    // Bars of 90 px in rows of 100: nowhere.
    expect(bottom([430, 420], 90)).toBeNull();
    // Upright, two far apart: between them, right to left.
    const mid = chipOf(layer(one(1.5), 'y', bars(false, [12, 14], 28)).container);
    expect(px(mid?.style.left)).toBeLessThan(x + (3 / 4) * width - 14);
    expect(px(mid?.style.left)).toBeGreaterThan(x + width / 2);
  });

  it('a stack or a sum: no line, and the chip without a place on the axis', () => {
    const { container } = layer(one(1.5), null);
    expect(lineOf(container)).toBeNull();
    expect(chipOf(container)?.textContent).toBe('⚠ SEV2 > 1.5 s · 5m');
    expect(px(chipOf(container)?.style.top)).toBe(10);
    fireEvent.focus(chipOf(container) as Element);
    expect(lineOf(container)).toBeNull();
  });

  it('over bars the line has an edge, as a filled bar may have nearly its colour; over lines none', () => {
    const cased = (kind: FrameSummary['kind']) => {
      const { container } = layer(alertModel(rules(), secs, null), 'y', { ...SUMMARY, kind });
      return container.querySelectorAll('[data-alert-line][data-cased]').length;
    };
    expect([cased('bars'), cased('barchart'), cased('line')]).toEqual([1, 1, 0]);
  });

  it('bars by category have no time axis, and so no lane and no mark', () => {
    const { container } = layer(alertModel(rules(), secs, null), 'y', {
      ...SUMMARY,
      kind: 'barchart',
    });
    expect(container.querySelector('[data-alert-line]')).not.toBeNull();
    expect(container.querySelector('[data-alert-lanes], [data-alert-mark]')).toBeNull();
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('AlertLayer noted spans (#647)', () => {
  it("a noted span's option name and tooltip end with the threshold's query", () => {
    const model = alertModel(rules(), secs, null, (r) =>
      r.rule.uid === 'r-1' ? 'Threshold on query C' : null,
    );
    const { container, say } = layer(model);
    expect(container.querySelectorAll('[data-alert-line]')).toHaveLength(0);
    const box = screen.getByRole('listbox', { name: 'Alert timeline' });
    fireEvent.focus(box);
    fireEvent.keyDown(box, { key: 'ArrowRight' });
    const id = box.getAttribute('aria-activedescendant') ?? '';
    expect(document.getElementById(id)?.textContent).toBe(
      'checkout p99, Firing, since 12:40, 3 firing, threshold on query C',
    );
    expect(say.mock.lastCall?.[0]?.text).toBe(
      'checkout p99 · Firing · since 12:40 · 3 firing, threshold on query C',
    );
    // Another lane's span says nothing more.
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    const other = document.getElementById(box.getAttribute('aria-activedescendant') ?? '');
    expect(other?.textContent).not.toContain('threshold on');
  });
});

describe('AlertLayer listbox (r1 #3, #5)', () => {
  const model = (): PanelAlertModel => {
    const m = alertModel(rules(), secs, null);
    if (m === null) throw new Error('no model');
    return m;
  };
  const ui = (summary: FrameSummary, copies = 1) => (
    <TimeZoneContext.Provider value="UTC">
      {Array.from({ length: copies }, (_, k) => (
        <div key={k}>
          <AlertLayer
            model={model()}
            summary={summary}
            scale={LINEAR}
            panelId="p-1"
            onOpenRule={() => undefined}
          />
        </div>
      ))}
    </TimeZoneContext.Provider>
  );
  const activeOf = (box: HTMLElement): Element | null =>
    document.getElementById(box.getAttribute('aria-activedescendant') ?? '');

  it('two charts of one panel (the board and full screen): their own option ids', () => {
    render(ui(SUMMARY, 2));
    const ids = [...document.querySelectorAll('[role="option"]')].map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    const boxes = screen.getAllByRole('listbox', { name: 'Alert timeline' });
    expect(boxes).toHaveLength(2);
    const second = boxes[1];
    if (second === undefined) throw new Error('no second listbox');
    fireEvent.focus(second);
    fireEvent.keyDown(second, { key: 'ArrowRight' });
    const active = activeOf(second);
    expect(active?.closest('[role="listbox"]')).toBe(second);
    expect(active?.textContent).toBe('checkout p99, Firing, since 12:40, 3 firing');
  });

  it('only spans drawn in the window are options; a pan moves the active one to a drawn span', () => {
    const { rerender } = render(ui(SUMMARY));
    const box = screen.getByRole('listbox', { name: 'Alert timeline' });
    fireEvent.focus(box);
    expect(activeOf(box)?.textContent).toBe('checkout p99, Firing, 12:22 to 12:31, 1 firing');
    // Panned to 12:35–13:35: the 12:22 span, the cues' spans and the clipped 12:00 span are gone.
    rerender(ui({ ...SUMMARY, fromMs: at(12, 35), toMs: at(13, 35) }));
    const texts = [...box.querySelectorAll('[role="option"]')].map((o) => o.textContent);
    expect(texts.some((t) => t.includes('12:22'))).toBe(false);
    expect(texts.some((t) => t.includes('already firing at 12:00'))).toBe(false);
    expect(texts.some((t) => t.includes('since 12:40'))).toBe(true);
    expect(activeOf(box)?.textContent).toBe('checkout p99, Firing, since 12:40, 3 firing');
    fireEvent.keyDown(box, { key: 'ArrowLeft' });
    expect(activeOf(box)?.textContent).toBe('checkout p99, Firing, since 12:40, 3 firing');
  });
});

it('without a rule to open it is a picture: nothing to press, no stop (#792 code review)', () => {
  const model = alertModel(rules(), secs, null);
  if (model === null) throw new Error('no model');
  const { container } = render(
    <TimeZoneContext.Provider value="UTC">
      <AlertLayer model={model} summary={SUMMARY} scale={LINEAR} panelId="p-1" onOpenRule={null} />
    </TimeZoneContext.Provider>,
  );
  expect(container.querySelectorAll('button, [role="listbox"], [tabindex]')).toHaveLength(0);
  expect(container.querySelectorAll('[data-alert-chip]').length).toBeGreaterThan(0);
  expect(container.querySelector('[data-alert-lanes]')).not.toBeNull();
});

// #856: one alert is at one time, whatever the kind of chart; on cells the marks stand under the plot.
describe('AlertLayer on cells', () => {
  const CELLS: FrameSummary = { ...SUMMARY, kind: 'heatmap', valueAxis: null, alertBand: 33 };
  const at0 = (c: HTMLElement, by: string, name: string): number =>
    Number(c.querySelector(by)?.getAttribute(name));

  it('the same alert at the same time on every kind', () => {
    const seen = (
      [
        ['line', { x: 40, y: 10, width: 400, height: 200 }],
        ['bars', { x: 60, y: 10, width: 300, height: 150 }],
        ['heatmap', { x: 80, y: 20, width: 700, height: 90 }],
        ['stateTimeline', { x: 170, y: 8, width: 520, height: 56 }],
      ] as const
    ).map(([kind, plot]) => {
      const model = alertModel(rules().slice(0, 1), secs, null);
      const { container } = layer(model, null, { ...CELLS, kind, plot });
      const share = (x: number): number => (x - plot.x) / plot.width;
      const span = container.querySelector('[data-alert-paint="solid"]')?.getAttribute('d') ?? '';
      const got = {
        px: 1 / plot.width,
        x: [
          at0(container, '[data-alert-mark="onset"]', 'x'),
          at0(container, '[data-alert-mark="resolved"]', 'x'),
          Number(/^M([\d.]+)/.exec(span)?.[1]),
        ].map(share),
        names: screen.getAllByRole('option').map((o) => o.textContent),
      };
      cleanup();
      return got;
    });
    for (const { px: tol, x, names } of seen) {
      [22 / 60, 31 / 60, 22 / 60].forEach((want, k) => {
        expect(Math.abs((x[k] ?? NaN) - want)).toBeLessThanOrEqual(tol);
      });
      expect(names).toEqual(seen[0]?.names);
      expect(names).toHaveLength(2);
    }
  });

  it.each(['heatmap', 'stateTimeline'] as const)(
    '%s: the marks stand under the plot, and there is no line or chip',
    (kind) => {
      const nine = Array.from({ length: 9 }, (_, k) =>
        panelRule({
          uid: `r-${String(k)}`,
          title: `rule ${String(k)}`,
          state: 'firing',
          spans: [span(at(12, 22), null, 'firing')],
          marks: [{ at: at(12, 22), kind: 'onset' }],
        }),
      );
      const { container } = layer(alertModel(nine, secs, null), undefined, { ...CELLS, kind });
      const top = (by: string): number => px(container.querySelector<HTMLElement>(by)?.style.top);
      const marks = container.querySelector('[data-alert-mark]')?.closest('svg');
      expect(px(marks?.style.top)).toBe(210);
      expect(top('[data-alert-lanes]')).toBe(223);
      expect(top('[role="listbox"]')).toBe(223);
      expect(top('[data-alert-fold]')).toBe(223 + 15 + 2);
      for (const by of ['line', 'chip', 'more']) {
        expect(container.querySelector(`[data-alert-${by}]`)).toBeNull();
      }
    },
  );

  // Until it is drawn with its alerts the summary has no band (plan review r1 finding 6).
  it.each([0, undefined])('a band of %s: no lanes, no marks and no tab stop', (alertBand) => {
    const cells = { ...SUMMARY, kind: 'heatmap' as const, valueAxis: null };
    const summary = alertBand === undefined ? cells : { ...cells, alertBand };
    const { container } = layer(alertModel(rules(), secs, null), null, summary);
    expect(container.querySelector('[data-alert-layer]')).not.toBeNull();
    expect(container.querySelector('[data-alert-lanes], [data-alert-mark]')).toBeNull();
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});
