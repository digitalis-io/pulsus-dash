/**
 * `alert-under.json` (#526 part B §3.2, `unit:alert-under-parity`; T27-010, T27-013 (b), (c)): the
 * rects a line draws behind its series for a board panel's alerts, from `canvas2d/alertUnder.ts`
 * `alertUnderRects`: the range areas on a linear value axis (`domain`, the axis as drawn: `y(v) =
 * plot.y + (1 − (v − min)/(max − min))·plot.height`), clamped to the plot, then the firing tint
 * rasterised per pixel column. Each row is a plot, a window, the axis domain, the paint (its wire
 * JSON) and the rects; the Rust port (`dash_scene::text_layer::alert_under_rects`) must reproduce
 * them within ±0.5 px.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Window } from './engine-fixtures.ts';

interface Plot {
  x: number;
  y: number;
  width: number;
  height: number;
}
type State = 'watch' | 'degraded' | 'failing';
interface Paint {
  tint: { fromMs: number; toMs: number | null; state: State }[];
  areas: { lo: number | null; hi: number | null; state: State }[];
  laneRows: number;
  problem: string[];
}
interface AlertSources {
  alertUnderRects: (plot: Plot, w: Window, y: (v: number) => number, paint: Paint) => unknown[];
}

async function load(root: string): Promise<AlertSources> {
  const p = pathToFileURL(join(root, 'src', 'engine/canvas2d/alertUnder.ts')).href;
  return (await import(p)) as AlertSources;
}

const H12 = Date.UTC(2026, 10, 19, 12);
const at = (m: number, s = 0): number => H12 + (m * 60 + s) * 1000;
const HOUR: Window = { fromMs: at(0), toMs: at(60) };
const PLOT: Plot = { x: 52, y: 8, width: 1058, height: 206 };

interface Case {
  case: string;
  plot: Plot;
  window: Window;
  domain: { min: number; max: number };
  paint: Paint;
}

const paint = (over: Partial<Paint>): Paint => ({
  tint: [],
  areas: [],
  laneRows: 0,
  problem: [],
  ...over,
});

function cases(): Case[] {
  const pinned = { min: 0, max: 10 };
  return [
    {
      // An inside range over −5–15 on a pinned 0–10 axis: the whole plot; outside: nothing.
      case: 'pinned-straddle',
      plot: PLOT,
      window: HOUR,
      domain: pinned,
      paint: paint({
        areas: [
          { lo: -5, hi: 15, state: 'degraded' },
          { lo: null, hi: -5, state: 'watch' },
          { lo: 15, hi: null, state: 'watch' },
        ],
      }),
    },
    {
      case: 'outside-in-view',
      plot: PLOT,
      window: HOUR,
      domain: pinned,
      paint: paint({
        areas: [
          { lo: null, hi: 2.5, state: 'failing' },
          { lo: 7.25, hi: null, state: 'failing' },
        ],
      }),
    },
    {
      case: 'tint-open-end',
      plot: PLOT,
      window: HOUR,
      domain: pinned,
      paint: paint({
        tint: [
          { fromMs: at(22), toMs: at(31), state: 'degraded' },
          { fromMs: at(40), toMs: null, state: 'failing' },
        ],
      }),
    },
    {
      case: 'tint-adjacent-severities',
      plot: { ...PLOT, width: 360 },
      window: HOUR,
      domain: pinned,
      paint: paint({
        tint: [
          { fromMs: at(0), toMs: at(30), state: 'watch' },
          { fromMs: at(30), toMs: at(30, 5), state: 'failing' },
          { fromMs: at(30, 5), toMs: at(60), state: 'watch' },
        ],
      }),
    },
    {
      case: 'tint-outside-window',
      plot: PLOT,
      window: { fromMs: at(10), toMs: at(20) },
      domain: pinned,
      paint: paint({
        tint: [
          { fromMs: at(0), toMs: at(5), state: 'failing' },
          { fromMs: at(5), toMs: at(12), state: 'watch' },
          { fromMs: at(18), toMs: at(18), state: 'degraded' },
          { fromMs: at(25), toMs: null, state: 'failing' },
        ],
      }),
    },
    {
      case: 'tint-many',
      plot: { ...PLOT, width: 3840 },
      window: { fromMs: at(0), toMs: at(40) },
      domain: pinned,
      paint: paint({
        tint: Array.from({ length: 1200 }, (_, k) => ({
          fromMs: at(0, 2 * k + 1),
          toMs: at(0, 2 * k + 2),
          state: k % 2 === 0 ? ('failing' as const) : ('watch' as const),
        })),
      }),
    },
    {
      case: 'areas-and-tint',
      plot: { x: 40.5, y: 10, width: 400.25, height: 199.5 },
      window: HOUR,
      domain: { min: -3, max: 3 },
      paint: paint({
        areas: [{ lo: -1, hi: 1.5, state: 'watch' }],
        tint: [{ fromMs: at(15, 30), toMs: at(16), state: 'failing' }],
      }),
    },
  ];
}

export async function alertUnderRows(root: string): Promise<unknown[]> {
  const s = await load(root);
  return cases().map((c) => {
    const { plot, domain } = c;
    const y = (v: number): number =>
      plot.y + (1 - (v - domain.min) / (domain.max - domain.min)) * plot.height;
    return { ...c, rects: s.alertUnderRects(plot, c.window, y, c.paint) };
  });
}
