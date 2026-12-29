/** Thresholds and colours (#888 M3; VIZ-057): each value has the state that its colour in the source says. */
import { describe, expect, it } from 'vitest';
import { checkBoardSpec } from '../boards/spec';
import { randomInts } from '../test/randomInts';
import { stateOf, type Thresholds } from '../vis/thresholds';
import {
  colourState,
  fieldThresholds,
  graphThresholds,
  justAbove,
  justBelow,
  listThresholds,
  type ThresholdResult,
} from './thresholds';

type Step = readonly [number | null, string];
const field = (steps: readonly Step[], more: object = {}, mode = 'absolute') =>
  fieldThresholds(
    { thresholds: { mode, steps: steps.map(([value, color]) => ({ value, color })) }, ...more },
    false,
  );
const at = (r: ThresholdResult, v: number) => stateOf(r.thresholds ?? null, v) ?? 'ok';

function valid(t: Thresholds | undefined): void {
  if (t === undefined) return;
  const vis = { kind: 'stat', thresholds: t };
  const panel = {
    id: 'a',
    title: '',
    grid: { x: 0, y: 0, w: 1, h: 1 },
    query: { lang: 'promql', text: 'x' },
    vis,
  };
  expect(checkBoardSpec({ title: 'x', panels: [panel], sections: [] })).toEqual([]);
}

describe('thresholds keep the edge', () => {
  it('rising: the value of a step has the state of the step', () => {
    const r = field([
      [null, 'green'],
      [70, 'orange'],
      [90, 'red'],
    ]);
    expect(r.codes).toEqual([]);
    expect([0, justBelow(70), 70, justBelow(90), 90, 1e9].map((v) => at(r, v))).toEqual([
      'ok',
      'ok',
      'degraded',
      'degraded',
      'failing',
      'failing',
    ]);
    valid(r.thresholds);
  });

  it('falling: the value of a step has the state of the step too', () => {
    const r = field([
      [null, 'red'],
      [70, 'yellow'],
      [90, 'green'],
    ]);
    expect(r.codes).toEqual([]);
    expect(
      [0, 69.99, justBelow(70), 70, 89.99, justBelow(90), 90, 100].map((v) => at(r, v)),
    ).toEqual(['failing', 'failing', 'failing', 'watch', 'watch', 'watch', 'ok', 'ok']);
    expect(r.thresholds?.steps.map((s) => s.label)).toEqual(['< 70', '< 90']);
    valid(r.thresholds);
    // An "up" tile: 1 is healthy.
    const up = field([
      [null, 'red'],
      [1, 'green'],
    ]);
    expect([0, 1, 2].map((v) => at(up, v))).toEqual(['failing', 'ok', 'ok']);
  });

  it('an edge of 0, below 0, and tiny ones', () => {
    const zero = field([
      [null, 'red'],
      [0, 'green'],
    ]);
    expect(zero.codes).toEqual(['thresholdZero']);
    expect([-1, -1e-9, 0, 1].map((v) => at(zero, v))).toEqual(['failing', 'failing', 'ok', 'ok']);
    valid(zero.thresholds);
    const minus = field([
      [null, 'red'],
      [-5, 'green'],
    ]);
    expect([-6, justBelow(-5), -5, 0].map((v) => at(minus, v))).toEqual([
      'failing',
      'failing',
      'ok',
      'ok',
    ]);
    expect(
      field([
        [null, 'green'],
        [1e-12, 'red'],
      ]),
    ).toEqual({ codes: ['thresholdsRange'] });
  });

  it('of steps with one value the last wins', () => {
    const r = listThresholds('1,1', ['#d44a3a', 'rgba(237, 129, 40, 0.89)', '#299c46']);
    expect([0, 1].map((v) => at(r, v))).toEqual(['failing', 'ok']);
    expect(r.thresholds?.steps).toHaveLength(1);
    const f = field([
      [null, 'green'],
      [5, 'yellow'],
      [5, 'red'],
    ]);
    expect([4, 5].map((v) => at(f, v))).toEqual(['ok', 'failing']);
  });

  it('neither rising nor falling: never a healthy value in a trouble state', () => {
    expect(
      field([
        [null, 'green'],
        [1, 'yellow'],
        [2, 'green'],
      ]),
    ).toEqual({ codes: ['thresholdsDropped'] });
    // Healthy in the middle: the upper trouble is shown, and a note says that the lower one isn't.
    const hole = field([
      [null, 'red'],
      [1, 'green'],
      [2, 'red'],
    ]);
    expect(hole.codes).toEqual(['thresholdsMixed']);
    expect([0, 1, 2].map((v) => at(hole, v))).toEqual(['ok', 'ok', 'failing']);
    // Trouble at every value: what can be shown is.
    const r = field([
      [null, 'yellow'],
      [80, 'red'],
    ]);
    expect(r.codes).toEqual(['thresholdsMixed']);
    expect(at(r, 80)).toBe('failing');
    expect(field([[null, 'red']])).toEqual({ codes: ['thresholdsConstant'] });
  });

  it('10,000 random ones: each value as in the source, or a note says otherwise', () => {
    const colours = ['green', 'yellow', 'orange', 'red'];
    const states = ['ok', 'watch', 'degraded', 'failing'];
    const rnd = randomInts(3);
    const seen = new Set<string>();
    for (let k = 0; k < 10_000; k++) {
      const edges = Array.from({ length: rnd(5) }, () => rnd(21) - 10).sort((a, b) => a - b);
      const steps: Step[] = [null, ...edges].map((v) => [v, colours[rnd(4)] ?? '']);
      seen.add(JSON.stringify(steps));
      const r = field(steps);
      valid(r.thresholds);
      for (const e of [-11, ...edges]) {
        for (const v of [e, justBelow(e), justAbove(e), e + 0.5]) {
          let colour = steps[0]?.[1] ?? '';
          for (const [from, c] of steps) if (from !== null && v >= from) colour = c;
          const want = states[colours.indexOf(colour)];
          const got = at(r, v);
          if (want === 'ok' && got !== 'ok')
            throw new Error(`${JSON.stringify(steps)} at ${String(v)}: ${got}`);
          if (r.codes.length === 0 && want !== got)
            throw new Error(
              `${JSON.stringify(steps)} at ${String(v)}: ${got}, not ${String(want)}`,
            );
        }
      }
    }
    expect(seen.size).toBeGreaterThan(6000);
  });

  it('percent of a span, in tenths: the value itself has the step’s state', () => {
    for (const [min, max] of [
      [0, 1],
      [0, 100],
      [0, 200],
      [0, 500],
      [-50, 50],
    ] as const) {
      for (let tenths = 0; tenths <= 1000; tenths++) {
        const p = tenths / 10;
        // As a person writes the number: 0.999, not what a product comes to.
        const v = Number((min + ((max - min) * tenths) / 1000).toFixed(3));
        const name = `${String(p)} % of ${String(min)}..${String(max)}`;
        const rising = field(
          [
            [null, 'green'],
            [p, 'red'],
          ],
          { min, max },
          'percentage',
        );
        expect(at(rising, v), name).toBe('failing');
        expect(at(rising, justBelow(v)), name).toBe('ok');
        const falling = field(
          [
            [null, 'red'],
            [p, 'green'],
          ],
          { min, max },
          'percentage',
        );
        expect(at(falling, v), name).toBe('ok');
        if (v !== 0) expect(at(falling, justBelow(v)), name).toBe('failing');
      }
    }
    // A percent unit's own span.
    const own = field(
      [
        [null, 'green'],
        [55, 'red'],
      ],
      { unit: 'percent' },
      'percentage',
    );
    expect(own.thresholds?.steps[0]?.value).toBe(55);
  });

  it('percent of a span', () => {
    const steps: Step[] = [
      [null, 'green'],
      [70, 'red'],
    ];
    const r = field(steps, { min: 0, max: 200 }, 'percentage');
    expect(r.codes).toEqual(['thresholdsPercent']);
    expect([139.9, 140].map((v) => at(r, v))).toEqual(['ok', 'failing']);
    expect(field(steps, { unit: 'percentunit' }, 'percentage')).toMatchObject({
      codes: ['thresholdsAssumed'],
      thresholds: { steps: [{ value: 0.7 }] },
    });
    expect(field(steps, {}, 'percentage')).toEqual({ codes: ['thresholdsDropped'] });
  });

  it('an old graph: strict on both sides, and of both directions the upper one', () => {
    const gt = graphThresholds([
      { value: 80, op: 'gt', colorMode: 'warning' },
      { value: 90, op: 'gt', colorMode: 'critical' },
    ]);
    expect([80, justAbove(80), 90, 91].map((v) => at(gt, v))).toEqual([
      'ok',
      'degraded',
      'degraded',
      'failing',
    ]);
    const lt = graphThresholds([{ value: 5, op: 'lt', colorMode: 'critical' }]);
    expect([4, justBelow(5), 5].map((v) => at(lt, v))).toEqual(['failing', 'failing', 'ok']);
    const both = graphThresholds([
      { value: 5, op: 'lt', colorMode: 'critical' },
      { value: 9, op: 'gt', colorMode: 'critical' },
    ]);
    expect(both.thresholds?.direction).toBe('above');
    expect(both.codes).toContain('thresholdsMixed');
    expect(
      graphThresholds([
        { op: 'gt', colorMode: 'critical' },
        { value: 1, op: 'gt', colorMode: 'ok' },
      ]),
    ).toEqual({ codes: [] });
    for (const r of [gt, lt, both]) valid(r.thresholds);
  });
});

it('reads colours by their hue, and knows those that mean no state', () => {
  const of = (c: string): string =>
    `${colourState(c).state} ${colourState(c).sure ? 'sure' : 'unsure'}`;
  for (const c of [
    'green',
    'dark-green',
    '#299c46',
    '#73BF69',
    'rgba(50, 172, 45, 0.97)',
    'rgb(0,128,0)',
  ])
    expect(of(c), c).toBe('ok sure');
  for (const c of ['yellow', 'super-light-yellow', '#FADE2A', '#EAB839', '#E0B400'])
    expect(of(c), c).toBe('watch sure');
  for (const c of ['semi-dark-orange', '#FF9830', 'rgba(237, 129, 40, 0.89)', '#EF843C'])
    expect(of(c), c).toBe('degraded sure');
  for (const c of ['light-red', '#F2495C', '#d44a3a', '#C4162A', 'rgba(245, 54, 54, 0.9)', '#f00'])
    expect(of(c), c).toBe('failing sure');
  for (const c of [
    'blue',
    'purple',
    'text',
    'transparent',
    '#1F60C4',
    '#fff',
    '#8e8e8e',
    'rgba(255, 0, 0, 0)',
    '#ff000000',
    '',
    'nonsense',
  ])
    expect(of(c), c).toBe('ok unsure');
  // One of them among states is said.
  expect(
    field([
      [null, 'blue'],
      [80, 'red'],
    ]).codes,
  ).toEqual(['thresholdColours']);
  expect(field([[null, 'blue']]).codes).toEqual(['fixedColour']);
});
