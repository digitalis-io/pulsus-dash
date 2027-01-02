/**
 * The width of a column that a person drags: their own, and the one that shows every name in it whole. In `localStorage`,
 * guarded: without it the width lives for this page only.
 */
export const WIDTH_MIN = 180;
export const WIDTH_MAX = 640;

export interface WidthState {
  /** The width the user chose. */
  readonly own: number;
  /** The width that shows the names whole, while it does; else null. */
  readonly fit: number | null;
}

export const clampWidth = (px: number): number =>
  Math.round(Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, px)));

export const shownWidth = (s: WidthState): number => s.fit ?? s.own;

export function readWidth(storage: Storage | null, key: string, usual: number): WidthState {
  try {
    const v = JSON.parse(storage?.getItem(key) ?? 'null') as Partial<
      Record<keyof WidthState, unknown>
    > | null;
    const px = (x: unknown): number | null =>
      typeof x === 'number' && Number.isFinite(x) ? clampWidth(x) : null;
    return { own: px(v?.own) ?? usual, fit: px(v?.fit) };
  } catch {
    return { own: usual, fit: null };
  }
}

export function writeWidth(storage: Storage | null, key: string, s: WidthState): void {
  try {
    storage?.setItem(key, JSON.stringify(s));
  } catch {
    // Storage unavailable.
  }
}

/** The switch between the two widths. Names that are whole already make it the usual width. */
export function switchedWidth(s: WidthState, names: number, usual: number): WidthState {
  if (s.fit !== null) return { own: s.own, fit: null };
  return { own: names === s.own ? usual : s.own, fit: names };
}
