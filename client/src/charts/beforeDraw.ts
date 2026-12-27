/**
 * What a chart shows over itself until its first draw in place of "Loading" (#888): the "No data"
 * that stood there, when data have come back, so a panel doesn't flash through a third state.
 * `drawn` tells the panel that it is over: a later cover (a resize) is the chart's own again.
 */
import { createContext, type ReactNode } from 'react';

export interface BeforeDraw {
  readonly node: ReactNode;
  readonly drawn: () => void;
}

export const BeforeDrawContext = createContext<BeforeDraw | null>(null);
