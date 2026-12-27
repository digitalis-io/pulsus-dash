/**
 * The page's side of the converting worker (#888 part B): one file at a time, in the order they came. A file that
 * the worker is not done with in time costs that file: the worker is ended, and the next file gets a new one.
 */
import { spawnAppWorker } from '../workers/policy';
import type { Converted, FromImporter, ToImporter } from './importer.worker';
import type { Ask, TimeRange } from './jobs';

/** What a worker may take on its own; the time that the server takes to answer isn't counted. */
export const CONVERT_MS = 30_000;

export interface ImporterWorker {
  onmessage: ((e: { readonly data: FromImporter }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  postMessage(m: ToImporter): void;
  terminate(): void;
}

export type Conversion = Converted | { readonly ok: false; readonly code: 'tooSlow' };

export class ImporterClient {
  private worker: ImporterWorker | null = null;
  private last: Promise<unknown> = Promise.resolve();
  private timer = 0;
  private readonly asker: (time: TimeRange) => Ask;
  private readonly spawn: () => ImporterWorker;

  constructor(
    asker: (time: TimeRange) => Ask,
    spawn: () => ImporterWorker = () => spawnAppWorker('importer') as unknown as ImporterWorker,
  ) {
    this.asker = asker;
    this.spawn = spawn;
  }

  /** The boards of a file; it never rejects. */
  convert(file: Blob, name: string): Promise<Conversion> {
    const next = this.last.then(() => this.run(file, name));
    this.last = next;
    return next;
  }

  /** What is still to be converted isn't. */
  end(): void {
    window.clearTimeout(this.timer);
    this.worker?.terminate();
    this.worker = null;
  }

  private run(file: Blob, name: string): Promise<Conversion> {
    return new Promise((resolve) => {
      let w: ImporterWorker;
      const failed = (code: 'crashed' | 'tooSlow'): void => {
        window.clearTimeout(this.timer);
        this.worker?.terminate();
        this.worker = null;
        resolve({ ok: false, code });
      };
      const watch = (): void => {
        this.timer = window.setTimeout(() => {
          failed('tooSlow');
        }, CONVERT_MS);
      };
      try {
        w = this.worker ??= this.spawn();
        w.onerror = () => {
          failed('crashed');
        };
        w.onmessage = ({ data }) => {
          window.clearTimeout(this.timer);
          if (data.t === 'converted') {
            resolve(data.result);
            return;
          }
          void this.asker(data.time)(data.question).then((values) => {
            if (this.worker !== w) return;
            watch();
            w.postMessage({ t: 'values', values });
          });
        };
        watch();
        w.postMessage({ t: 'convert', file, name });
      } catch {
        failed('crashed');
      }
    });
  }
}
