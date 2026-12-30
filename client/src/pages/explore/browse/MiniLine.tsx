/** A small line without axes: how a thing went lately, not how much it was. It takes the colour of the text around it. */
import type { JSX } from 'react';

export interface MiniLineProps {
  readonly points: readonly (number | null)[];
  /** A soft fill under it, for a large one. */
  readonly filled?: boolean;
}

export function MiniLine(p: MiniLineProps): JSX.Element {
  return <svg data-mini-line="" data-n={p.points.length} />;
}
