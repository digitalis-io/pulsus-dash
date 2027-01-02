/**
 * unit:tooltip-options (#583, T27-016): the card by mode and sort (plan §4.2): `all` lists every row
 * in sort order, `single` the hovered line's row (else the nearest row), `hidden` no card; in 3D the
 * lane row with its near lanes in sort order, or alone in single mode.
 */
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { FrameData, HoverRow, StackStyle, TimeHoverEvent } from '../engine/api';
import { formatTime } from '../i18n/format';
import { ChartTooltip, stackedTotal, type ChartTooltipProps } from './ChartTooltip';

const T0 = Date.UTC(2026, 10, 19, 12);
const TZ = 'Europe/London';

const row = (key: string, value: number): HoverRow => ({ key, name: key, colourIndex: 0, value });
/** Draw order a = 10, b = 30, c = 20, d = NaN. */
const R: HoverRow[] = [row('a', 10), row('b', 30), row('c', 20), row('d', NaN)];

const A: StackStyle = { mode: 'normal', group: 'A' };

const pointer = (o: Partial<TimeHoverEvent> = {}): TimeHoverEvent => ({
  source: 'pointer',
  tMs: T0,
  xCss: 100,
  yCss: 50,
  rows: R,
  ...o,
});

function card(p: Partial<ChartTooltipProps> & { hover: TimeHoverEvent }): HTMLElement {
  const { container } = render(
    <ChartTooltip selected={0} plot={null} unit={{ kind: 'none' }} timeZone={TZ} {...p} />,
  );
  const el = container.querySelector<HTMLElement>('[data-chart-tooltip]');
  if (el === null) throw new Error('no tooltip');
  return el;
}

const names = (el: HTMLElement, sel = '[data-row] [data-name]'): string[] =>
  [...el.querySelectorAll(sel)].map((e) => e.textContent);
const laneName = (el: HTMLElement): string | null =>
  el.querySelector('[data-lane-row] [data-name]')?.textContent ?? null;

describe('unit:tooltip-options ChartTooltip', () => {
  it('all lists rows in sort order', () => {
    const el = card({ hover: pointer(), sort: 'asc', stacked: true });
    expect(names(el)).toEqual(['a', 'c', 'b', 'd']);
    expect(el.querySelector('[data-stacked-total]')).not.toBeNull();
    expect(names(card({ hover: pointer(), mode: 'all', sort: 'none' }))).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
  });

  it('a bar over the hour when the clock goes back names both zones (#854)', () => {
    const back = Date.UTC(2026, 9, 25, 1);
    const time = (fromMs: number, toMs: number) =>
      card({ hover: pointer(), span: { fromMs, toMs } }).querySelector('[data-time]')?.textContent;
    expect(time(back - 3_600_000, back)).toBe('25 Oct 2026, 01:00:00 BST – 01:00:00 GMT');
    expect(time(back, back + 3_600_000)).toBe('25 Oct 2026, 01:00:00 – 02:00:00 GMT');
  });

  it('the stacked total is each axis’s own, in its unit (#565)', () => {
    const totals = (el: HTMLElement) =>
      [...el.querySelectorAll('[data-stacked-total]')].map((e) => e.textContent);
    const units = { left: { kind: 'none' }, right: { kind: 'suffix', suffix: 'b' } } as const;
    const both = card({
      hover: pointer(),
      stacked: true,
      sides: { right: new Set(['b', 'd']), units },
    });
    expect(totals(both)).toEqual(['Stacked total, left axis30', 'Stacked total, right axis30 b']);
    const one = card({
      hover: pointer(),
      stacked: true,
      sides: { right: new Set(['a', 'b', 'c', 'd']), units },
    });
    expect(totals(one)).toEqual(['Stacked total60 b']);
  });

  it('a total takes two stacked rows of its axis (#565)', () => {
    const totals = (el: HTMLElement) =>
      [...el.querySelectorAll('[data-stacked-total]')].map((e) => e.textContent);
    const units = { left: { kind: 'none' }, right: { kind: 'suffix', suffix: 'b' } } as const;
    const on = (right: string[], stacked: ChartTooltipProps['stacked'] = true) =>
      totals(card({ hover: pointer(), stacked, sides: { right: new Set(right), units } }));
    // One axis alone has a pile: its total has the plain name, also when it is the right one.
    expect(on(['b'])).toHaveLength(1);
    expect(on(['b'])[0]).toMatch(/^Stacked total\d+$/);
    expect(on(['b', 'c', 'd'])[0]).toMatch(/^Stacked total\d+ b$/);
    expect(on(['b'], (k) => (k === 'a' || k === 'b' ? A : null))).toEqual([]);
    expect(totals(card({ hover: pointer(), stacked: (k) => (k === 'a' ? A : null) }))).toEqual([]);
  });

  it('the total sums the rows of a stack alone, and a percent axis’s in their own unit (#565)', () => {
    const totals = (el: HTMLElement) =>
      [...el.querySelectorAll('[data-stacked-total]')].map((e) => e.textContent);
    const inStack =
      (...keys: string[]) =>
      (key: string): StackStyle | null =>
        keys.includes(key) ? A : null;
    expect(totals(card({ hover: pointer(), stacked: inStack('a', 'c') }))).toEqual([
      'Stacked total30',
    ]);
    expect(totals(card({ hover: pointer(), stacked: inStack() }))).toEqual([]);
    const bytes = { unit: { kind: 'suffix', suffix: 'b' }, decimals: null, noValue: null } as const;
    const el = card({
      hover: pointer(),
      stacked: inStack('a', 'b', 'c', 'd'),
      formats: { b: bytes },
      sides: {
        right: new Set(['b', 'd']),
        units: { left: { kind: 'none' }, right: { kind: 'percent' } },
      },
    });
    expect(totals(el)).toEqual(['Stacked total, left axis30', 'Stacked total, right axis30 b']);
  });

  it('each stack of an axis has its own total, by its group (code review B1, 2)', () => {
    const totals = (stacks: Record<string, StackStyle>, o: Pick<ChartTooltipProps, 'sides'> = {}) =>
      [
        ...card({ hover: pointer(), stacked: (key) => stacks[key] ?? null, ...o }).querySelectorAll(
          '[data-stacked-total]',
        ),
      ].map((e) => e.textContent);
    const value = (...keys: string[]) =>
      String(stackedTotal(R.filter((x) => keys.includes(x.key))));
    const B: StackStyle = { mode: 'normal', group: 'B' };
    expect(totals({ a: A, b: A, c: B, d: B })).toEqual([
      `Stacked total, group A${value('a', 'b')}`,
      `Stacked total, group B${value('c', 'd')}`,
    ]);
    // Nothing is piled up.
    expect(totals({ a: A, c: B })).toEqual([]);
    // One pile, and a series alone in another group.
    expect(totals({ a: A, c: A, b: B })).toEqual([`Stacked total${value('a', 'c')}`]);
    // One group name in two modes is two stacks.
    expect(
      totals({ a: A, b: A, c: { ...A, mode: 'percent' }, d: { ...A, mode: 'percent' } }),
    ).toEqual([
      `Stacked total, group A${value('a', 'b')}`,
      `Stacked total, group A, 100 %${value('c', 'd')}`,
    ]);
    const units = { left: { kind: 'none' }, right: { kind: 'none' } } as const;
    expect(
      totals({ a: A, c: A, b: B, d: B }, { sides: { right: new Set(['b', 'd']), units } }),
    ).toEqual([
      `Stacked total, left axis${value('a', 'c')}`,
      `Stacked total, right axis${value('b', 'd')}`,
    ]);
  });

  it('a swatch has the shape of its series’ style, and a square under a colour scale (#565)', () => {
    const shapes = (el: HTMLElement) =>
      [...el.querySelectorAll('[data-row] > :first-child')].map((e) =>
        e.getAttribute('data-shape'),
      );
    const of = (key: string) => (key === 'b' ? 'dash' : 'line');
    expect(shapes(card({ hover: pointer(), shapes: of }))).toEqual([
      'dash',
      'line',
      'line',
      'line',
    ]);
    expect(shapes(card({ hover: pointer() }))).toEqual([null, null, null, null]);
  });

  it('names that are one label only: the label once, and its values', () => {
    const named = (names_: readonly string[]) =>
      card({ hover: pointer({ rows: names_.map((x, i) => ({ ...row(x, 9 - i), name: x })) }) });
    const pods = named(['{pod="a-0"}', '{pod="b\\"1"}']);
    expect(names(pods)).toEqual(['a-0', 'b\\"1']);
    expect(pods.querySelector('[data-label]')).toHaveTextContent('pod');
    for (const whole of [
      ['{pod="a"}', '{job="b"}'],
      ['{pod="a"}', '{pod="b", job="c"}'],
      ['{pod="a"}', 'total'],
      ['{pod="a"}', '{pod=""}'],
      ['{pod="a"}'],
    ]) {
      expect(names(named(whole))).toEqual(whole);
      expect(named(whole).querySelector('[data-label]')).toBeNull();
    }
  });

  it('long names: the labels that differ once, and each row’s values of them', () => {
    const long = (container: string, pod: string | null) =>
      `kube_pod_requests{container="${container}", job="state", ${pod === null ? '' : `pod="${pod}", `}resource="memory"}`;
    const names_ = [long('web', 'web-1'), long('web', 'web-2'), long('db', null)];
    const el = card({
      hover: pointer({ rows: names_.map((x, i) => ({ ...row(x, 9 - i), name: x })) }),
    });
    expect(el.querySelector('[data-label]')).toHaveTextContent('container, pod');
    expect(names(el)).toEqual(['web, web-1', 'web, web-2', 'db, –']);
  });

  it('several queries and an earlier time: the letter first, how much earlier last', () => {
    const shown = (...names_: string[]) => {
      const el = card({
        hover: pointer({ rows: names_.map((x, i) => ({ ...row(x, 9 - i), name: x })) }),
      });
      return [el.querySelector('[data-label]')?.textContent ?? null, ...names(el)];
    };
    expect(
      shown('A · {pod="a"}', 'A · {pod="b"} · 1d earlier', 'B · up{pod="a"}', 'B · up{pod="b"}'),
    ).toEqual(['pod', 'A · a', 'A · b · 1d earlier', 'B · a', 'B · b']);
    // Two metrics of one query: the labels alone wouldn't tell them apart.
    expect(shown('A · up{pod="a"}', 'A · scrape_n{pod="a"}', 'B · x{pod="b"}')[0]).not.toBe('pod');
    expect(shown('A · m_total', 'B · other', 'A · m_total · 1d earlier')).toEqual([
      null,
      'A · m_total',
      'B · other',
      'A · m_total · 1d earlier',
    ]);
    // A line and the same earlier: its long name once.
    expect(shown('{pod="a", job="b"}', '{pod="a", job="b"} · 1d earlier')).toEqual([
      null,
      '{pod="a", job="b"}',
      '1d earlier',
    ]);
  });

  it('says how to copy, also with a mouse: C, and Ctrl+C from a text field', () => {
    const hint = () => card({ hover: pointer() }).querySelector('[data-copy-hint]');
    expect(hint()).toHaveTextContent('C to copy values');
    const field = document.body.appendChild(document.createElement('input'));
    field.focus();
    expect(hint()).toHaveTextContent('Ctrl+C to copy values');
    field.remove();
  });

  it('the hovered row is marked in the list, and stands over it when there is no room in it', () => {
    const many = Array.from({ length: 90 }, (_, i) => row(`s${String(i)}`, 100 - i));
    // Three columns of 20 on the test's page.
    const at = (emphasis: string) => card({ hover: pointer({ rows: many }), emphasis });
    const near = at('s3');
    expect(near.querySelector('[data-apart]')).toBeNull();
    expect(near.querySelector('[data-hovered] [data-name]')).toHaveTextContent('s3');
    const far = at('s65');
    expect(far.querySelector('[data-apart] [data-hovered] [data-name]')).toHaveTextContent('s65');
    expect(far.querySelectorAll('[data-columns] [data-row]')).toHaveLength(60);
  });

  it("single shows the hovered line's row only", () => {
    const el = card({ hover: pointer({ lane: 'c' }), mode: 'single', stacked: true });
    expect(names(el)).toEqual(['c']);
    expect(el.querySelector('[data-stacked-total]')).toBeNull();
    expect(el.querySelector('[data-range]')).toBeNull();
    expect(el).not.toHaveAttribute('hidden');
  });

  it('single falls back to the nearest row', () => {
    expect(names(card({ hover: pointer({ nearest: 'b' }), mode: 'single' }))).toEqual(['b']);
  });

  describe('single, with the data', () => {
    const KEYS = ['a', 'b', 'c', 'e'];
    const data: FrameData = {
      kind: 'series',
      series: KEYS.map((key) => ({
        key,
        labels: {
          pod: `pod-${key}`,
          ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`l${String(i)}`, 'x'])),
        },
        timestamps: new Float64Array([T0]),
        values: new Float64Array([1]),
      })),
    };
    const one = (
      p: Omit<Partial<ChartTooltipProps>, 'hover'> & { hover?: TimeHoverEvent } = {},
      rows = R,
    ): HTMLElement =>
      card({ hover: pointer({ lane: 'a', rows }), mode: 'single', data, lines: true, ...p });

    it('its labels in rows, and how many more there are', () => {
      const el = one();
      const rows = [...el.querySelectorAll('[data-label-row]')];
      expect(rows[0]?.textContent).toBe('podpod-a');
      expect(rows[0]).toHaveAttribute('data-label-row', 'own');
      expect(rows[1]).toHaveAttribute('data-label-row', 'shared');
      expect(rows).toHaveLength(14);
      expect(el.querySelector('[data-labels-more]')?.textContent).toBe('and 7 more');
      expect(el.querySelectorAll('[data-copy-hint]')).toHaveLength(1);
    });

    it('its line of another time has a value of its own, both ways', () => {
      const pairs = { a: 'b', b: 'a' };
      const named = [row('a', 10), { ...row('b', 30), name: 'b · 1d earlier' }];
      const pairOf = (lane: string) =>
        one({ hover: pointer({ lane, rows: named }), pairs }).querySelector('[data-pair]')
          ?.textContent;
      expect(pairOf('a')).toBe('1d earlier30');
      expect(pairOf('b')).toBe('now10');
      expect(one().querySelector('[data-pair]')).toBeNull();
    });

    it('says how many lines lie on it, of those on its axis and in no stack', () => {
      const rows = [row('a', 5), row('b', 5), row('c', 5), row('e', 6)];
      const same = (p: Omit<Partial<ChartTooltipProps>, 'hover'> = {}) =>
        one(p, rows).querySelector('[data-same]')?.textContent;
      expect(same()).toBe('+2 more with this value');
      expect(same({ lines: false })).toBeUndefined();
      expect(same({ stacked: true })).toBeUndefined();
      const unit = { kind: 'none' } as const;
      const sides = { right: new Set(['c']), units: { left: unit, right: unit } };
      expect(same({ sides })).toBe('+1 more with this value');
    });

    it('all stays a list of rows', () => {
      const el = one({ mode: 'all' });
      expect(el.querySelector('[data-detail]')).toBeNull();
      expect(names(el)).toEqual(['b', 'c', 'a', 'd']);
    });
  });

  it('hidden renders no card', () => {
    const el = card({ hover: pointer(), mode: 'hidden' });
    expect(el).toHaveAttribute('hidden');
    expect(el.querySelectorAll('[data-row]')).toHaveLength(0);
  });

  it('3D single and all', () => {
    const single = card({ hover: pointer({ lane: 'b' }), mode: 'single', lanes3d: true });
    expect(laneName(single)).toBe('b');
    expect(single.querySelectorAll('[data-row]')).toHaveLength(0);
    expect(single.querySelector('[data-more]')).toBeNull();
    const all = card({ hover: pointer({ lane: 'b' }), mode: 'all', sort: 'asc', lanes3d: true });
    expect(laneName(all)).toBe('b');
    expect(names(all)).toEqual(['a', 'c']);
    // H6–H8: a 3D-only lane (beyond the 2D cap, or on a late axis group) has its own row at the
    // picked sample's time; S0's row is at its sample within half its step, S2 has none.
    const t = T0 + 40_000;
    const h8 = pointer({ tMs: t, lane: 'L', rows: [row('S0', 4), row('L', 7)] });
    for (const mode of ['single', 'all'] as const) {
      const el = card({ hover: h8, mode, lanes3d: true });
      expect(laneName(el), mode).toBe('L');
      expect(el.querySelector('[data-lane-row] [data-value]')?.textContent, mode).toBe('7');
      expect(el.querySelector('[data-time]')?.textContent, mode).toContain(formatTime(t, TZ));
    }
    const allH8 = card({ hover: h8, mode: 'all', lanes3d: true });
    expect(names(allH8)).toEqual(['S0']);
    expect(names(allH8)).not.toContain('S2');
  });
});
