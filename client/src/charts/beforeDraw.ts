/**
 * What a chart shows over itself in place of "Loading" (#888) when data have come back to a panel that
 * said "No data": that, until its first draw, so the panel doesn't flash through a third state. The first
 * draw then makes what stands under a chart (a pager, a meter line, a legend), which resizes and covers
 * it again: until it has settled (`SETTLE_MS`) such a cover has no text (`node` null). Later ones are
 * the chart's own again (no context).
 */
import { createContext, type ReactNode } from 'react';

export interface BeforeDraw {
  /** Null: the chart has drawn and may still be resized by what it made. */
  readonly node: ReactNode;
  readonly drawn: () => void;
}

/** How long after its first draw a chart's covers have no text. */
export const SETTLE_MS = 1_000;

export const BeforeDrawContext = createContext<BeforeDraw | null>(null);
