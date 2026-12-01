/**
 * Histogram test helpers (#208 Part 2): options, series by labels and the frame of a `histogram()`
 * result, shared by the rows, target, model, engine and panel tests.
 */
import type { Completeness } from '../data/decode';
import type { HistogramFrame, Labels, SeriesFrame } from '../data/frames';
import { keyHash } from '../dev/keyHash';
import type { Unit } from '../i18n/format';
import {
  histogram,
  type HistogramOptions,
  type HistogramResult,
} from '../vis/transforms/histogram';

export const NONE: Unit = { kind: 'none' };

export const Q: Completeness = {
  truncated: false,
  warnings: [],
  infos: [],
  queryId: null,
  dataAgeMs: null,
  readCache: null,
  readCacheThroughMs: null,
};

export function opt(o: Partial<HistogramOptions> = {}): HistogramOptions {
  return {
    binMode: 'auto',
    binCount: 20,
    binWidth: null,
    scale: 'linear',
    groupBy: null,
    groupMode: 'stack',
    cumulative: 'none',
    unit: NONE,
    ...o,
  };
}

export const count = (c: number, o: Partial<HistogramOptions> = {}): HistogramOptions =>
  opt({ binMode: 'count', binCount: c, ...o });

/** A series with timestamps 0, 1000, … unless given. */
export function series(
  labels: Labels,
  values: readonly number[],
  ts?: readonly number[],
): SeriesFrame {
  return {
    key: keyHash(labels),
    labels,
    timestamps: Float64Array.from(ts ?? values.map((_, i) => i * 1000)),
    values: Float64Array.from(values),
  };
}

export const rep = (n: number, v: number): number[] => Array.from({ length: n }, () => v);

/** The frame of `r`; throws on any other kind. */
export function frameOf(r: HistogramResult): HistogramFrame {
  if (r.kind !== 'frame') throw new Error(`not a frame: ${r.kind}`);
  return r.frame;
}

/** The histogram frame of `input` (range source). */
export function histFrame(input: readonly SeriesFrame[], o: HistogramOptions): HistogramFrame {
  return frameOf(histogram(input, 'range', o, Q));
}

/** P (T21 §10 H14): range A [1,2,2], B [3,4,10], c 3, ungrouped unless `o` says. */
export function panelP(o: Partial<HistogramOptions> = {}): {
  readonly input: SeriesFrame[];
  readonly frame: HistogramFrame;
} {
  const input = [series({ s: 'A' }, [1, 2, 2]), series({ s: 'B' }, [3, 4, 10])];
  return { input, frame: histFrame(input, count(3, o)) };
}
