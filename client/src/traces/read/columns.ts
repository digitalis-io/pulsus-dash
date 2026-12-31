/** The lines of a trace into columns: not built yet. */
import type { TraceColumns } from './protocol';

export const idOf = (_c: Pick<TraceColumns, 'ids' | 'madeUp'>, _i: number): string => '';
export const stepOf = (_c: Pick<TraceColumns, 'ids' | 'madeUp' | 'n'>, _id: string): number => -1;
