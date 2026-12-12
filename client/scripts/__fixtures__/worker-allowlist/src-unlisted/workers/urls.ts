import table from '../vis/table/table.worker.ts?worker&url';
import histogram from '../vis/transforms/histogram.worker.ts?worker&url';

export const APP_WORKERS = { table, histogram } as const;
