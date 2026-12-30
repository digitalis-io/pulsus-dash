/** The widths of the cards and the height of all of them, as somebody dragged them. Kept in this browser. */
export interface TraySizes {
  /** Parts of the whole width, one for each card; null: as they come. */
  readonly widths: readonly number[] | null;
  /** In px; null: by the window. */
  readonly height: number | null;
}

export const NARROWEST = 130;
export const LOWEST = 190;

const isSize = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;

export function readSizes(storage: Storage | null, key: string, cards: number): TraySizes {
  try {
    const v = JSON.parse(storage?.getItem(key) ?? 'null') as Partial<
      Record<keyof TraySizes, unknown>
    > | null;
    const w = v?.widths;
    return {
      widths: Array.isArray(w) && w.length === cards && w.every(isSize) ? w : null,
      height: isSize(v?.height) ? Math.max(LOWEST, v.height) : null,
    };
  } catch {
    return { widths: null, height: null };
  }
}

export function writeSizes(storage: Storage | null, key: string, s: TraySizes): void {
  try {
    storage?.setItem(key, JSON.stringify(s));
  } catch {
    // Storage unavailable: the sizes live for this page only.
  }
}

/** Moves the edge behind card `i` by `by` px: what one card gets, the next gives. */
export function moved(widths: readonly number[], i: number, by: number): readonly number[] {
  const [a, b] = [widths[i] ?? 0, widths[i + 1] ?? 0];
  const d = Math.max(NARROWEST - a, Math.min(b - NARROWEST, by));
  return widths.map((w, k) => (k === i ? a + d : k === i + 1 ? b - d : w));
}
