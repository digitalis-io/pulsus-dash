/**
 * The page's side of the converting worker (#888 part B): one file at a time, in the order they came. A file that
 * the worker is not done with in time costs that file: the worker is ended, and the next file gets a new one.
 */
import { spawnAppWorker } from '../workers/policy';
import type { Converted, FromImporter, ToImporter } from './importer.worker';
import type { Ask, TimeRange } from './jobs';

/** What a worker may take on its own for one file; the time that the server takes to answer isn't counted. */
export const CONVERT_MS = 30_000;
/** What the questions of one file may take in all; what is left then counts as not answered. */
export const ASK_ALL_MS = 60_000;

export interface ImporterWorker {
  onmessage: ((e: { readonly data: FromImporter }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  postMessage(m: ToImporter): void;
  terminate(): void;
}

/** `stopped`: nobody wanted it any more. */
export type Conversion = Converted | { readonly ok: false; readonly code: 'tooSlow' | 'stopped' };

/** `p`, or null after `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const id = window.setTimeout(resolve, ms, null);
    void p.then((v) => {
      window.clearTimeout(id);
      resolve(v);
    });
  });
}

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

  /** The boards of a file; it never rejects. `off` ends it, and the next file goes on. */
  convert(file: Blob, name: string, off?: AbortSignal): Promise<Conversion> {
    let begun = false;
    const next = this.last.then(() => {
      begun = true;
      return this.run(file, name, off);
    });
    this.last = next;
    if (off === undefined) return next;
    return new Promise((resolve) => {
      off.addEventListener(
        'abort',
        () => {
          // While it waits behind another file nothing has to be ended.
          if (!begun) resolve({ ok: false, code: 'stopped' });
        },
        { once: true },
      );
      void next.then(resolve);
    });
  }

  /** What is still to be converted isn't. */
  end(): void {
    window.clearTimeout(this.timer);
    this.worker?.terminate();
    this.worker = null;
  }

  private run(file: Blob, name: string, off?: AbortSignal): Promise<Conversion> {
    return new Promise((resolve) => {
      let own = CONVERT_MS;
      let asking = ASK_ALL_MS;
      let since = 0;
      const stop = (): void => {
        failed('stopped');
      };
      const done = (c: Conversion): void => {
        window.clearTimeout(this.timer);
        off?.removeEventListener('abort', stop);
        resolve(c);
      };
      const failed = (code: 'crashed' | 'tooSlow' | 'stopped'): void => {
        this.end();
        done({ ok: false, code });
      };
      const watch = (): void => {
        since = performance.now();
        this.timer = window.setTimeout(() => {
          failed('tooSlow');
        }, own);
      };
      if (off?.aborted === true) {
        done({ ok: false, code: 'stopped' });
        return;
      }
      off?.addEventListener('abort', stop);
      try {
        const w = (this.worker ??= this.spawn());
        w.onerror = () => {
          failed('crashed');
        };
        w.onmessage = ({ data }) => {
          window.clearTimeout(this.timer);
          own = Math.max(1, own - (performance.now() - since));
          if (data.t === 'converted') {
            done(data.result);
            return;
          }
          const at = performance.now();
          const answer: Promise<readonly string[] | null> =
            asking <= 0
              ? Promise.resolve(null)
              : within(this.asker(data.time)(data.question), asking);
          void answer.then((values) => {
            if (this.worker !== w) return;
            asking -= performance.now() - at;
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
