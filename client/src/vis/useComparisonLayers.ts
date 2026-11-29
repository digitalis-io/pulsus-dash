/**
 * The single-series comparison layers (#69 Part 1, plan §4.5; T27 §4.3, VIZ-147): while a line
 * frame with exactly one shown series is in 3D, the panel query also runs at −1d and −7d.
 */
import type { ComparisonLayer, SeriesFrame } from '../data/frames';
import type { TimeWindow } from '../engine/api';

export type RunAt = (w: TimeWindow, signal: AbortSignal) => Promise<readonly SeriesFrame[]>;

export interface ComparisonInput {
  /** The frame is in 3D (or morphing). */
  readonly active: boolean;
  readonly seriesCount: number;
  readonly window: TimeWindow;
  /** The panel key: a change starts the runs again. */
  readonly key: string;
}

/** The runs behind `useComparisonLayers`, without React. */
export class ComparisonRunner {
  constructor(
    private readonly run: RunAt,
    private readonly onChange: (layers: readonly ComparisonLayer[]) => void,
  ) {}

  update(i: ComparisonInput): void {
    void i;
    void this.run;
    void this.onChange;
  }

  layers(): readonly ComparisonLayer[] {
    return [];
  }

  dispose(): void {}
}
