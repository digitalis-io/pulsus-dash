/** The "Patterns on charts" preference as React state (T21-003 as amended): the user menu's toggle and the legend swatches. */
import { useSyncExternalStore } from 'react';
import {
  chartPatterns,
  patternsPref,
  setPatternsPref,
  subscribePatterns,
  type PatternsPref,
} from './chartPatterns';

/** The stored preference and its setter. */
export function usePatternsPref(): { pref: PatternsPref; setPref: (p: PatternsPref) => void } {
  const pref = useSyncExternalStore(subscribePatterns, patternsPref);
  return { pref, setPref: setPatternsPref };
}

/** Whether category patterns are drawn now (the preference, or forced colours / high contrast). */
export function useChartPatterns(): boolean {
  return useSyncExternalStore(subscribePatterns, () => chartPatterns());
}
