/**
 * `axes.json` (#408; T27-006, T27-010, `unit:axis-scales`, T27 §10 S4 and S7): the value axes of
 * `vis/axes.ts` (`resolveAxis`, `toScale`, `plotUnits`) and their tick labels (`formatTick`), which
 * `dash_axes::scale` must equal on the same inputs (`dash-axes/tests/scale.rs`): the domains in
 * data units, the ticks and their labels exactly; the scale positions within 1e-12 (each runtime's
 * own logarithm).
 *
 * Axis rows (`kind: "axis"`): linear auto, soft and hard limits, one hard end, a pin; log 10 and 2
 * over decades, short plots, nothing positive, hard limits and pins; symlog over both signs, a
 * threshold of 10, soft and hard limits; each with decimals or the unit's own digits. Scale rows
 * (`kind: "scale"`): `toScale` of each scale over zeros, negatives, powers and fractions. Map rows
 * (`kind: "map"`): `plotUnits` of a right axis's values onto a left axis.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

type Scale =
  { kind: 'linear' } | { kind: 'log'; base: 2 | 10 } | { kind: 'symlog'; linearThreshold: number };
interface AxisSpec {
  side: 'left' | 'right';
  scale: Scale;
  softMin: number | null;
  softMax: number | null;
  min: number | null;
  max: number | null;
  label: string;
  decimals: number | null;
}
interface Range {
  min: number;
  max: number;
}
interface AxisInput {
  spec: AxisSpec | null;
  pin: Range | null;
  extent: Range | null;
  positive: Range | null;
  height: number;
  labelHeight: number;
  base: 1000 | 1024;
}
interface AxisModel {
  scale: Scale;
  min: number;
  max: number;
  lo: number;
  hi: number;
  ticks: readonly number[];
  at: readonly number[];
  fixed: boolean;
}
type Unit = { kind: string } & Record<string, unknown>;

interface AxesSources {
  resolveAxis: (i: AxisInput) => AxisModel;
  toScale: (v: number, s: Scale) => number;
  plotUnits: (v: number, axis: AxisModel, left: AxisModel) => number;
  formatTick: (v: number, unit: Unit, decimals: number | null) => string;
}

async function load(root: string): Promise<AxesSources> {
  const mod = async (p: string): Promise<Record<string, unknown>> =>
    (await import(pathToFileURL(join(root, 'src', p)).href)) as Record<string, unknown>;
  const parts = await Promise.all(['vis/axes.ts', 'i18n/format.ts'].map(mod));
  return Object.assign({}, ...parts) as AxesSources;
}

const AXIS: AxisSpec = {
  side: 'left',
  scale: { kind: 'linear' },
  softMin: null,
  softMax: null,
  min: null,
  max: null,
  label: '',
  decimals: null,
};
const LOG10: Scale = { kind: 'log', base: 10 };
const LOG2: Scale = { kind: 'log', base: 2 };
const NONE: Unit = { kind: 'none' };
const BYTES: Unit = { kind: 'bytes' };
const MS: Unit = { kind: 'time', base: 'ms' };

function axisCase(
  s: AxesSources,
  name: string,
  spec: Partial<AxisSpec> | null,
  o: Partial<AxisInput> & { unit?: Unit },
): unknown {
  const full = spec === null ? null : { ...AXIS, ...spec };
  const unit = o.unit ?? NONE;
  const input: AxisInput = {
    spec: full,
    pin: o.pin ?? null,
    extent: o.extent ?? null,
    positive: o.positive ?? null,
    height: o.height ?? 200,
    labelHeight: o.labelHeight ?? 14,
    base: o.base ?? 1000,
  };
  const m = s.resolveAxis(input);
  return {
    kind: 'axis',
    case: name,
    input,
    unit,
    model: m,
    labels: m.ticks.map((t) => s.formatTick(t, unit, full?.decimals ?? null)),
  };
}

export async function axesRows(root: string): Promise<unknown[]> {
  const s = await load(root);
  const rows: unknown[] = [
    axisCase(s, 'linear-auto', null, { extent: { min: 3, max: 87 } }),
    axisCase(s, 'linear-negative', AXIS, { extent: { min: -42, max: 17 } }),
    axisCase(s, 'linear-soft', { softMin: -10, softMax: 100 }, { extent: { min: 0, max: 40 } }),
    axisCase(s, 'linear-soft-inside', { softMax: 10 }, { extent: { min: 0, max: 400 } }),
    axisCase(s, 'linear-hard', { min: 0, max: 50 }, { extent: { min: -5, max: 70 } }),
    axisCase(s, 'linear-hard-min', { min: 5 }, { extent: { min: 7, max: 93 } }),
    axisCase(s, 'linear-pin', { min: 0, max: 50 }, { pin: { min: 5, max: 7 } }),
    axisCase(s, 'linear-decimals', { decimals: 2 }, { extent: { min: 0, max: 1.3 } }),
    axisCase(s, 'linear-bytes', { decimals: 1 }, { extent: { min: 0, max: 3e9 }, unit: BYTES }),
    axisCase(s, 'linear-none-data', AXIS, {}),
    axisCase(s, 'log10-auto', { scale: LOG10 }, { positive: { min: 3, max: 42_000 } }),
    axisCase(s, 'log10-short', { scale: LOG10 }, { positive: { min: 1, max: 1e8 }, height: 60 }),
    axisCase(s, 'log10-tiny', { scale: LOG10 }, { positive: { min: 0.002, max: 0.5 }, unit: MS }),
    axisCase(s, 'log10-none', { scale: LOG10 }, {}),
    axisCase(
      s,
      'log10-soft',
      { scale: LOG10, softMin: 0.1, softMax: 1e6 },
      { positive: { min: 5, max: 500 } },
    ),
    axisCase(
      s,
      'log10-hard',
      { scale: LOG10, min: 2, max: 5000 },
      { positive: { min: 0.5, max: 9000 } },
    ),
    axisCase(s, 'log10-pin', { scale: LOG10 }, { pin: { min: 10, max: 1000 } }),
    axisCase(
      s,
      'log10-pin-bad',
      { scale: LOG10 },
      { pin: { min: -5, max: 10 }, positive: { min: 1, max: 100 } },
    ),
    axisCase(
      s,
      'log10-decimals',
      { scale: LOG10, decimals: 1 },
      { positive: { min: 0.01, max: 20 } },
    ),
    axisCase(s, 'log2-auto', { scale: LOG2 }, { positive: { min: 1, max: 1000 }, unit: BYTES }),
    axisCase(s, 'log2-wide', { scale: LOG2 }, { positive: { min: 0.001, max: 1e9 } }),
    axisCase(s, 'log2-none', { scale: LOG2 }, {}),
    axisCase(
      s,
      'symlog-1',
      { scale: { kind: 'symlog', linearThreshold: 1 } },
      { extent: { min: -50, max: 500 } },
    ),
    axisCase(
      s,
      'symlog-10',
      { scale: { kind: 'symlog', linearThreshold: 10 }, softMin: -100, softMax: 100 },
      { extent: { min: 0, max: 3 } },
    ),
    axisCase(
      s,
      'symlog-wide',
      { scale: { kind: 'symlog', linearThreshold: 1 } },
      { extent: { min: -1e6, max: 1e9 }, height: 120 },
    ),
    axisCase(
      s,
      'symlog-hard',
      { scale: { kind: 'symlog', linearThreshold: 1 }, min: -20, max: 2000 },
      { extent: { min: -50, max: 500 } },
    ),
    axisCase(
      s,
      'symlog-zero',
      { scale: { kind: 'symlog', linearThreshold: 2 } },
      { extent: { min: 0, max: 0 } },
    ),
  ];
  const samples = [0, -1, 1, 0.5, 2, 8, 9, 10, 99, 100, 1000, 1e-7, 123.456, -9, -990, 1e300];
  const scales: Scale[] = [
    { kind: 'linear' },
    LOG10,
    LOG2,
    { kind: 'symlog', linearThreshold: 1 },
    { kind: 'symlog', linearThreshold: 10 },
  ];
  for (const sc of scales) {
    rows.push({
      kind: 'scale',
      case: `scale-${sc.kind}-${JSON.stringify(sc)}`,
      scale: sc,
      v: samples,
      u: samples.map((v) => s.toScale(v, sc)),
    });
  }
  const left = s.resolveAxis({
    spec: AXIS,
    pin: null,
    extent: { min: 0, max: 100 },
    positive: null,
    height: 200,
    labelHeight: 14,
    base: 1000,
  });
  const right = s.resolveAxis({
    spec: { ...AXIS, side: 'right', scale: LOG10 },
    pin: null,
    extent: null,
    positive: { min: 1, max: 1000 },
    height: 200,
    labelHeight: 14,
    base: 1000,
  });
  const vs = [1, 10, 100, 1000, 3.7, 0, -1, 250];
  rows.push({
    kind: 'map',
    case: 'right-log-on-left-linear',
    left: { spec: AXIS, extent: { min: 0, max: 100 } },
    right: { spec: { ...AXIS, side: 'right', scale: LOG10 }, positive: { min: 1, max: 1000 } },
    v: vs,
    u: vs.map((v) => s.plotUnits(v, right, left)),
  });
  return rows;
}
