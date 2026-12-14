// unit:layout-event-band, the lane band (#526 part B §3.2; T27-010, T27-013 (b)): a line with alert
// lanes reserves `rows × (size.alert-lane + 1) + 1` CSS px between the plot and the time axis; the
// plot is that much shorter and the time ticks start under the band. `layout.json`'s `lane-<n>`
// rows hold the same plots for the Rust port (dash-axes `tests/layout.rs`).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { size } from '../../styles/tokens';
import type { AlertPaint, VisSpec } from '../api';
import { harness, seriesData, seriesFrame } from '../../test/engineHarness';
import { last } from '../../test/cameraKit';
import { Canvas2DEngine } from './Canvas2DEngine';
import { laneBandOf, layoutPlot } from './layout';

const FIXTURES = join(process.cwd(), '..', 'engine', 'fixtures');
const paint = (laneRows: number): AlertPaint => ({ tint: [], areas: [], laneRows, problem: [] });
const line = (laneRows: number | null): VisSpec => ({
  kind: 'line',
  title: 'T',
  unit: { kind: 'none' },
  ...(laneRows === null ? {} : { alerts: paint(laneRows) }),
});

describe('lane band layout', () => {
  it('reserves 0, 6, 11, 16, 21 px for 0–4 lanes, none without alerts or for other kinds', () => {
    expect([0, 1, 2, 3, 4].map((n) => laneBandOf(line(n)))).toEqual([0, 6, 11, 16, 21]);
    expect(laneBandOf(line(null))).toBe(0);
    expect(laneBandOf(line(9))).toBe(21);
    expect(
      laneBandOf({
        kind: 'heatmap',
        title: 'T',
        unit: { kind: 'none' },
        countUnit: { kind: 'none' },
      }),
    ).toBe(0);
    expect(size['alert-lane']).toBe(4);
  });

  it('the plot is shorter by the band; nothing else moves', () => {
    const base = layoutPlot('line', 1118, 240, 40, 18);
    for (const n of [0, 1, 2, 3, 4]) {
      const band = laneBandOf(line(n));
      const p = layoutPlot('line', 1118, 240, 40, 18, band);
      expect(p).toEqual({ ...base, height: base.height - band });
    }
  });

  it('the time ticks start under the band', () => {
    const ts = Array.from({ length: 61 }, (_, i) => i * 1000);
    for (const n of [0, 3]) {
      const h = harness(Canvas2DEngine);
      h.frame.setSpec(line(n));
      h.frame.setData(
        seriesData(
          seriesFrame(
            '00000000000000a1',
            ts,
            ts.map((t) => t / 1000),
          ),
        ),
      );
      h.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
      h.frame.resize(400, 200, 1);
      h.flush();
      const s = last(h);
      const bottom = s.plot.y + s.plot.height + laneBandOf(line(n));
      const ticks = h
        .layer()
        .calls('fillRect')
        .filter((o) => o.args[2] === 1 && o.args[3] === size['chart-tick']);
      expect(ticks.length).toBeGreaterThan(0);
      expect(ticks.every((o) => o.args[1] === bottom)).toBe(true);
    }
  });

  it("layout.json's lane rows: the plot of each lane count, as layoutPlot gives it", () => {
    const rows = JSON.parse(readFileSync(join(FIXTURES, 'layout.json'), 'utf8')) as {
      case?: string;
      w: number;
      h: number;
      laneBand?: number;
      plot: { x: number; y: number; width: number; height: number };
    }[];
    const lanes = rows.filter((r) => r.case?.startsWith('lane-') === true);
    expect(lanes.map((r) => r.laneBand)).toEqual([0, 6, 11, 16, 21]);
    const h0 = lanes[0]?.plot.height ?? 0;
    expect(lanes.map((r) => h0 - r.plot.height)).toEqual([0, 6, 11, 16, 21]);
  });
});
