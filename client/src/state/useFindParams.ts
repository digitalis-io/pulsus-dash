/** The keys of the page that finds traces as React state. */
import { readFind, writeFind, type FindAsks } from './tracesParams';
import { useTraceParams, type TraceParams } from './useTraceParams';

export const useFindParams = (): TraceParams<FindAsks> => useTraceParams(readFind, writeFind);
