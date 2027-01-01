/** The keys of the map of calls as React state (`useTraceParams.ts`). */
import { readMap, writeMap } from './tracesParams';
import { useTraceParams } from './useTraceParams';

export const useMapParams = () => useTraceParams(readMap, writeMap);
