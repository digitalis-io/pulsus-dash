/** What the tests of the import dialog share (#888 part B): files, and the worker's code on the page's thread. */
import type { ImporterWorker } from '../import/importerClient';
import { serve } from '../import/importer.worker';

/** A converting worker without a thread; every message goes through a copy, as the browser's do. */
export function importerHere(): ImporterWorker {
  const w: ImporterWorker = {
    onmessage: null,
    onerror: null,
    postMessage(m) {
      // jsdom's File doesn't survive structuredClone; the rest of the message has none.
      take(m.t === 'convert' ? m : structuredClone(m));
    },
    terminate: () => undefined,
  };
  const take = serve((m) => {
    queueMicrotask(() => w.onmessage?.({ data: structuredClone(m) }));
  });
  return w;
}

interface Panel {
  readonly title?: string;
  readonly type?: string;
  readonly expr?: string;
}

/** A dashboard as the common open format has it. */
export function dashboard(
  uid: string,
  title: string,
  panels: readonly Panel[] = [{ title: 'Requests' }],
  folder?: string,
): Readonly<Record<string, unknown>> {
  const board = {
    uid,
    title,
    schemaVersion: 39,
    panels: panels.map((p, i) => ({
      id: i + 1,
      title: p.title ?? 'P',
      type: p.type ?? 'timeseries',
      gridPos: { x: (i % 2) * 12, y: Math.floor(i / 2) * 8, w: 12, h: 8 },
      datasource: { type: p.type === 'sql' ? 'mysql' : 'prometheus' },
      targets: [
        { refId: 'A', ...(p.type === 'sql' ? { rawSql: p.expr } : { expr: p.expr ?? 'sum(up)' }) },
      ],
    })),
  };
  return folder === undefined ? board : { meta: { folderTitle: folder }, dashboard: board };
}

export const jsonFile = (name: string, v: unknown): File =>
  new File([typeof v === 'string' ? v : JSON.stringify(v)], name, { type: 'application/json' });
