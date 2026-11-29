/** Stub (tests first, #170). */
import type { Completeness } from '../data/decode';
import type { SeriesFrame } from '../data/frames';

export class VanishedKeys {
  apply(_context: string, series: readonly SeriesFrame[], _q: Completeness): readonly SeriesFrame[] {
    return series;
  }
}
