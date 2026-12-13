import table from '../vis/table/table.worker.ts?worker&url';
import histogram from '../vis/transforms/histogram.worker.ts?worker&url';
import render from '../engine/wasm/render.worker.ts?worker&url';

export const APP_WORKERS = { table, histogram, render } as const;
