/** What the frame of a query page and its columns know of each other, wherever in the page the columns are drawn. */
import { createContext } from 'react';
import type { TraysControl } from './traysContext';

export interface Frame {
  /** The columns are a strip of their heads. */
  readonly isFolded: boolean;
  readonly onUnfold: () => void;
  /** Filled by the columns with how to go into them. */
  readonly control: (c: TraysControl) => void;
}

export const FrameContext = createContext<Frame>({
  isFolded: false,
  onUnfold: () => undefined,
  control: () => undefined,
});
