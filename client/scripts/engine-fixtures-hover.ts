/**
 * The tooltip cases of `hover.json` (#583, T27-016, `unit:hover-parity` H1–H5): Canvas 2D's hover
 * and click on a tie, a stack and two axis groups, drawn by `drawLayer` from line specs with their
 * style and axes. Each case carries what the engine's `PickSnap` needs to hold the same picture:
 * the series as the engine's chunk holds them (the primary group as drawn, a stack's tops; the
 * second group in its own axis's units), each series' own values (`raw`) when they differ, and the
 * second group's source indices and axis domain. Its pointers are placed on the drawn lines (on a
 * series, and 30 CSS px below it), so `lane` and `nearest` are tested where they matter.
 */
import type { Series } from './engine-fixtures.ts';

interface Plot {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Point {
  x: number;
  y: number;
}
interface LinePick {
  ref: Float64Array;
  series: readonly Series[];
  raw?: readonly Float64Array[];
  y: (v: number) => number;
}
export interface HoverModel {
  summary: { plot: Plot };
  valueDomain: { min: number; max: number } | null;
  pick: LinePick | null;
}

export interface HoverCaseSources {
  /** A line layer model of `series` under the spec members `extra`, on the pin `vr`. */
  readonly model: (
    series: readonly Series[],
    extra: Record<string, unknown>,
    vr: { min: number; max: number } | null,
  ) => HoverModel;
  readonly hoverAt: (
    m: unknown,
    v: { lo: number; hi: number },
    k: number | null,
    p: Point | null,
  ) => unknown;
  readonly pickItem: (m: unknown, v: { lo: number; hi: number }, p: Point) => unknown;
  readonly view: { lo: number; hi: number };
  /** The window start (every series' first sample is at or after it). */
  readonly t0: number;
}

const K_A = '00000000000000a1';
const K_B = '00000000000000b2';

/** `n` samples `step` ms apart from `t0 + from`, each `value`. */
function flat(
  t0: number,
  key: string,
  name: string,
  n: number,
  step: number,
  value: number,
  from = 0,
): Series {
  return {
    key,
    labels: { __name__: name },
    timestamps: Float64Array.from({ length: n }, (_, k) => t0 + from + k * step),
    values: Float64Array.from({ length: n }, () => value),
  };
}

const RIGHT_AXES = {
  axes: [
    { side: 'left', min: 0, max: 100 },
    { side: 'right', min: 0, max: 2 },
  ],
};

/** The H cases: name, series, spec members, pin, second group (source indices and domain). */
function cases(t0: number): {
  name: string;
  series: Series[];
  extra: Record<string, unknown>;
  vr: { min: number; max: number } | null;
  second: { index: number[]; domain: { min: number; max: number } } | null;
  /** The pointers' time. */
  at: number;
}[] {
  const step = 60_000;
  const rightOf = (key: string) => ({ seriesStyle: { [key]: { axis: 'right' } } });
  return [
    {
      name: 'H1-tie',
      series: [flat(t0, K_A, 'a', 11, step, 20), flat(t0, K_B, 'b', 11, step, 20)],
      extra: {},
      vr: { min: 0, max: 40 },
      second: null,
      at: t0 + 150_000,
    },
    {
      name: 'H2-stack',
      series: [flat(t0, K_A, 'a', 11, step, 10), flat(t0, K_B, 'b', 11, step, 10)],
      extra: { style: { fill: 'auto', stack: { mode: 'normal', group: 'A' } } },
      vr: { min: 0, max: 40 },
      second: null,
      at: t0 + 150_000,
    },
    {
      name: 'H3-right',
      series: [flat(t0, K_A, 'L', 11, step, 100), flat(t0, K_B, 'R', 11, step, 1)],
      extra: { ...RIGHT_AXES, ...rightOf(K_B) },
      vr: null,
      second: { index: [1], domain: { min: 0, max: 2 } },
      at: t0 + 150_000,
    },
    {
      name: 'H5-right-first',
      series: [flat(t0, K_B, 'R', 10, step, 1, 30_000), flat(t0, K_A, 'L', 41, 15_000, 100)],
      extra: { ...RIGHT_AXES, ...rightOf(K_B) },
      vr: null,
      second: { index: [0], domain: { min: 0, max: 2 } },
      // H5: the reference times are R's (t0 + 30 s + 60 s·k): t0 + 40 s snaps to t0 + 30 s.
      at: t0 + 40_000,
    },
  ];
}

const plain = (x: Series, v: Float64Array) => ({
  key: x.key,
  labels: x.labels,
  t: [...x.timestamps],
  v: [...v],
});

/** The H1–H5 rows of `hover.json` (H4 is H3's pointer 30 px below R). */
export function tooltipHoverRows(s: HoverCaseSources): unknown[] {
  return cases(s.t0).map((c) => {
    const m = s.model(c.series, c.extra, c.vr);
    const pick = m.pick;
    const domain = m.valueDomain;
    if (pick === null || domain === null) throw new Error(`${c.name}: no line pick`);
    const plot = m.summary.plot;
    const second = new Set(c.second?.index ?? []);
    // The engine's chunk: the primary group as drawn; the second group in its own units.
    const series = c.series.map((x, k) =>
      plain(x, second.has(k) ? x.values : (pick.series[k]?.values ?? x.values)),
    );
    const raw =
      pick.raw === undefined ? null : c.series.map((x, k) => [...(pick.raw?.[k] ?? x.values)]);
    // On each (flat) series at the case's time, 3 px above the first, and 30 px below each.
    const x = plot.x + (plot.width * (c.at - s.view.lo)) / (s.view.hi - s.view.lo);
    const pointers: Point[] = [];
    pick.series.forEach((sf, k) => {
      const v = sf.values[0] ?? NaN;
      const y = pick.y(v);
      pointers.push({ x, y }, { x, y: y + 30 });
      if (k === 0) pointers.push({ x, y: y - 3 });
    });
    const n = pick.ref.length;
    return {
      case: c.name,
      shown: c.series.length - second.size,
      plot,
      domain,
      view: s.view,
      series,
      ...(raw === null ? {} : { raw }),
      ...(c.second === null ? {} : { second: c.second }),
      hovers: [
        ...[0, n - 1].map((key) => ({ key, p: null, out: s.hoverAt(m, s.view, key, null) })),
        ...pointers.map((p) => ({ key: null, p, out: s.hoverAt(m, s.view, null, p) })),
      ],
      picks: pointers.map((p) => ({ p, out: s.pickItem(m, s.view, p) })),
    };
  });
}
