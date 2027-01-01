/** How the sections of a query page fold, for the lists in them. */
import { createContext } from 'react';

export interface Frame {
  readonly isFolded: (id: string) => boolean;
  /** Folds one, or opens it again; null: they stay open, as in a dialog. */
  readonly onFold: ((id: string) => void) | null;
}

export const FrameContext = createContext<Frame>({ isFolded: () => false, onFold: null });
