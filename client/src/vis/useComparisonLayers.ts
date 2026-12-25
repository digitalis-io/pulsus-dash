/**
 * The single-series comparison layers (#69 Part 1, plan §4.5; T27 §4.3, VIZ-147): while a line
 * frame with exactly one shown series is in 3D (or morphing), the panel query also runs at −1d and
 * −7d (`boards/baseline.ts` `shiftWindow`), each run keyed by the panel key and its offset; the
 * samples come back shifted forward by the offset, so they draw over the same window, on lanes 1
 * and 2 behind the series. Leaving 3D, a second series, a new key or a new query scope (tenant,
 * query, variables, filters, refresh epoch) cancels the runs and clears their layers. A refresh
 * (a new window) runs them again. The runs use the panel's own query function, so they go under
 * the panel's tenant and scopes (T27 §8).
 */
import { useEffect, useState } from 'react';
import { OFFSET_MS, shiftWindow } from '../boards/baseline';
import type { ComparisonLayer, SeriesFrame } from '../data/frames';
import type { TimeWindow } from '../engine/api';
import { t } from '../i18n/t';

export type RunAt = (w: TimeWindow, signal: AbortSignal) => Promise<readonly SeriesFrame[]>;

export interface ComparisonInput {
  /** The frame is in 3D (or morphing). */
  readonly active: boolean;
  readonly seriesCount: number;
  readonly window: TimeWindow;
  /** The panel key: a change starts the runs again. */
  readonly key: string;
  /**
   * The query's whole identity and scope (tenant, expanded query, variables, filters, step and the
   * refresh epoch, as the run's own query key has them): a change aborts the runs, clears the
   * layers shown and runs again.
   */
  readonly scope?: string;
}

const OFFSETS = ['1d', '7d'] as const;
type Off = (typeof OFFSETS)[number];

/** `s` with every timestamp moved forward by `ms`. */
function shifted(s: SeriesFrame, ms: number): SeriesFrame {
  return { ...s, timestamps: s.timestamps.map((t) => t + ms) };
}

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The runs behind `useComparisonLayers`, without React. */
export class ComparisonRunner {
  private current: ComparisonLayer[] = [];
  private runs: AbortController | null = null;
  private runKey: string | null = null;

  /** The query to run from the next layer on (a re-render's new closure). */
  setRun(run: RunAt): void {
    this.run = run;
  }

  constructor(
    private run: RunAt,
    private readonly onChange: (layers: readonly ComparisonLayer[]) => void,
  ) {}

  update(i: ComparisonInput): void {
    const wanted = i.active && i.seriesCount === 1;
    if (!wanted) {
      this.stop();
      return;
    }
    const key = JSON.stringify([i.key, i.scope ?? null, i.window.fromMs, i.window.toMs]);
    if (key === this.runKey) return;
    this.stop();
    this.runKey = key;
    const ctl = new AbortController();
    this.runs = ctl;
    this.set(OFFSETS.map((offset) => ({ offset, state: 'loading', series: null })));
    for (const offset of OFFSETS) void this.one(offset, i.window, ctl);
  }

  private async one(offset: Off, w: TimeWindow, ctl: AbortController): Promise<void> {
    const ms = OFFSET_MS[offset];
    let layer: ComparisonLayer;
    try {
      const series = await this.run(shiftWindow(w, offset), ctl.signal);
      const first = series[0];
      layer =
        first === undefined
          ? { offset, state: 'failed', series: null, reason: t('chart.compareNoData') }
          : { offset, state: 'ready', series: shifted(first, ms) };
    } catch (e) {
      layer = { offset, state: 'failed', series: null, reason: reasonOf(e) };
    }
    if (ctl.signal.aborted || this.runs !== ctl) return;
    this.set(this.current.map((l) => (l.offset === offset ? layer : l)));
  }

  private set(layers: ComparisonLayer[]): void {
    this.current = layers;
    this.onChange(layers);
  }

  private stop(): void {
    this.runs?.abort();
    this.runs = null;
    this.runKey = null;
    if (this.current.length > 0) this.set([]);
  }

  layers(): readonly ComparisonLayer[] {
    return this.current;
  }

  dispose(): void {
    this.stop();
  }
}

const NONE: readonly ComparisonLayer[] = Object.freeze([]);

/**
 * The comparison layers of a panel's line frame (plan §4.5): `[]` in 2D, without a runner or with
 * other than one series; else the −1d and −7d layers as they load, ready or fail.
 */
export function useComparisonLayers(
  run: RunAt | null,
  i: ComparisonInput,
): readonly ComparisonLayer[] {
  const [layers, setLayers] = useState<readonly ComparisonLayer[]>(NONE);
  const [runner] = useState(
    () => new ComparisonRunner(() => Promise.reject(new Error('no query')), setLayers),
  );
  useEffect(() => {
    if (run !== null) runner.setRun(run);
  }, [run, runner]);
  const { active, seriesCount, key, scope } = i;
  const { fromMs, toMs } = i.window;
  useEffect(() => {
    runner.update({
      active: active && run !== null,
      seriesCount,
      window: { fromMs, toMs },
      key,
      ...(scope === undefined ? {} : { scope }),
    });
  }, [runner, active, seriesCount, fromMs, toMs, key, scope, run]);
  useEffect(
    () => () => {
      runner.dispose();
    },
    [runner],
  );
  return layers;
}
