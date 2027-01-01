/** The keys of the page of one trace as React state. */
import { readOne, writeOne, type OneAsks } from './tracesParams';
import { useTraceParams, type TraceParams } from './useTraceParams';

export const useOneTraceParams = (): TraceParams<OneAsks> => useTraceParams(readOne, writeOne);
