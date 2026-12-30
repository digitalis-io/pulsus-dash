/** The line of a small chart, in a square of 1,000 by 1,000 that is stretched to its place. */
export const SIDE = 1000;

export interface MiniPath {
  readonly line: string;
  /** What is under the line, for a soft fill. */
  readonly area: string;
}

export function miniPath(points: readonly (number | null)[]): MiniPath {
  return { line: String(points.length), area: '' };
}
