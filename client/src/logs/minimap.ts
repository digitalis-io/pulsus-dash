/**
 * The minimap's model (T26 §5.1; T26-001 to T26-004): the shown list as a `MinimapSource`, its
 * error density per bin, the bar length of a bin, the row under a point and the viewport box.
 * Every function is pure; `LogMinimap` draws and places from them.
 */
import { LOG_LEVELS } from '../data/logFrame';
import type { LogBuffer } from './logBuffer';

/** Bins at most: one per device pixel row of the strip (T26-002). */
export const MINIMAP_MAX_BINS = 2048;
/** The shortest bar of a bin with an error, in CSS px (T26-002). */
export const MINIMAP_MIN_BAR = 2;

const ERROR = LOG_LEVELS.indexOf('error');
const CRITICAL = LOG_LEVELS.indexOf('critical');

export interface MinimapSource {
  /** Rows of the shown list. */
  readonly length: number;
  /** Errors among the lines rows [i0, i1) represent. */
  errorsIn(i0: number, i1: number): number;
  /** Lines rows [i0, i1) represent (i1 − i0 in L1). */
  linesIn(i0: number, i1: number): number;
  /** The first error row ≥ i (dir 1) or the last ≤ i (dir −1); null when none. */
  nextError(i: number, dir: 1 | -1): number | null;
}

/** The unfiltered list: every held row, row i = ordinal `firstOrd + i` (read when made). */
export function heldSource(b: LogBuffer): MinimapSource {
  const first = b.firstOrd;
  const length = b.endOrd - first;
  return {
    length,
    errorsIn: (i0, i1) => b.errorsIn(first + i0, first + i1),
    linesIn: (i0, i1) => Math.max(0, Math.min(i1, length) - Math.max(i0, 0)),
    nextError: (i, dir) => {
      const o = b.nextError(first + i, dir);
      return o === null ? null : o - first;
    },
  };
}

/** The first `n` matches of Filter lines (`ords`, ascending): one pass over them makes a prefix
 *  of their errors, so every count is O(1) and `nextError` a binary search. */
export function matchSource(b: LogBuffer, ords: ArrayLike<number>, n: number): MinimapSource {
  const length = Math.max(0, Math.min(n, ords.length));
  const prefix = new Uint32Array(length + 1);
  let errors = 0;
  for (let i = 0; i < length; i += 1) {
    const level = b.levelAt(ords[i] ?? -1);
    if (level === ERROR || level === CRITICAL) errors += 1;
    prefix[i + 1] = errors;
  }
  const at = (i: number): number => prefix[Math.min(Math.max(i, 0), length)] ?? 0;
  return {
    length,
    errorsIn: (i0, i1) => (i1 > i0 ? at(i1) - at(i0) : 0),
    linesIn: (i0, i1) => Math.max(0, Math.min(i1, length) - Math.max(i0, 0)),
    nextError: (i, dir) => {
      if (dir === 1) {
        const from = Math.max(i, 0);
        if (from >= length || at(length) === at(from)) return null;
        // The least r ≥ from with prefix[r + 1] > prefix[from].
        const base = at(from);
        let lo = from;
        let hi = length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (at(mid + 1) > base) hi = mid;
          else lo = mid + 1;
        }
        return lo;
      }
      const end = Math.min(i, length - 1) + 1;
      if (end <= 0) return null;
      const top = at(end);
      if (top === 0) return null;
      // The greatest r < end with prefix[r] < top.
      let lo = 0;
      let hi = end - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (at(mid) < top) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    },
  };
}

/** The error density of each bin: `min(bins, n)` bins, bin b over rows [⌊b·n/B⌋, ⌊(b+1)·n/B⌋). */
export function minimapBins(src: MinimapSource, bins: number): Float32Array {
  const n = src.length;
  const count = Math.max(0, Math.min(Math.floor(bins), n));
  const out = new Float32Array(count);
  for (let b = 0; b < count; b += 1) {
    const i0 = Math.floor((b * n) / count);
    const i1 = Math.floor(((b + 1) * n) / count);
    const lines = src.linesIn(i0, i1);
    out[b] = lines > 0 ? src.errorsIn(i0, i1) / lines : 0;
  }
  return out;
}

/** A bin's bar in px (T26-002): 0 without errors, else at least `MINIMAP_MIN_BAR`, and `trackPx`
 *  at the strip's densest bin. */
export function barLength(d: number, dmax: number, trackPx: number): number {
  if (!(d > 0) || !(dmax > 0)) return 0;
  return Math.min(trackPx, Math.max(MINIMAP_MIN_BAR, Math.round((trackPx * d) / dmax)));
}

/** The row under `y` px of a strip `heightPx` high over `n` rows: ⌊y / h × n⌋, clamped. */
export function rowAtY(y: number, heightPx: number, n: number): number {
  if (n <= 0 || heightPx <= 0) return 0;
  return Math.min(n - 1, Math.max(0, Math.floor((y / heightPx) * n)));
}

/** The viewport box: rows [top, top + visible) of `n`, at least `minPx` high, inside the strip. */
export function boxOf(
  top: number,
  visible: number,
  n: number,
  heightPx: number,
  minPx = 4,
): { y: number; h: number } {
  if (n <= 0 || heightPx <= 0) return { y: 0, h: 0 };
  const h = Math.min(heightPx, Math.max(minPx, (Math.min(visible, n) / n) * heightPx));
  const y = Math.min(Math.max(0, (top / n) * heightPx), heightPx - h);
  return { y, h };
}

/** T26-026 (stub). */
export function sequenceSource(_b: LogBuffer, _s: unknown, _n: number): MinimapSource {
  return { length: 0, errorsIn: () => 0, linesIn: () => 0, nextError: () => null };
}
