/**
 * The patterns list (T26-045 to T26-050): the lazy chunk of the Patterns view.
 */
import type { JSX } from 'react';
import type { PatternBaseline } from '../api/types';
import type { PatternsState } from './patternCache';
import type { PatternSort } from './patternMode';

export interface PatternListProps {
  readonly state: PatternsState;
  readonly baseline: PatternBaseline;
  readonly sort: PatternSort;
  readonly onRetry: () => void;
  readonly fade: boolean;
}

export default function PatternList(_p: PatternListProps): JSX.Element | null {
  return null;
}
