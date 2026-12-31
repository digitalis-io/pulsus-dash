/**
 * The loader of the decoder of log answers (`http/logs.ts`): one import at a time, kept once it is
 * in, forgotten when it failed so that the next use imports again.
 */
import { chunkLoader } from '../../app/chunkLoader';
import { ApiError } from '../types';

export type LogDecoder = typeof import('./logs');

export const logDecoder = chunkLoader(() => import('./logs'));

/**
 * How long an answer waits for its decoder: a stalled import never settles, and the browser joins
 * every later one to it. Mutable for the tests.
 */
export const decoderWait = { ms: 30_000 };

/**
 * Starts the import beside a request; what it returns waits for it once the answer is in. An import
 * that failed is tried once more. Then the answer cannot be read, which a reload mends if a release
 * has removed the file: `partNotLoaded`. An abort ends the wait at once, with the signal's reason.
 */
export function wantLogDecoder(): (signal?: AbortSignal) => Promise<LogDecoder> {
  const first = logDecoder.load().catch(() => null);
  return (signal) =>
    new Promise((resolve, reject) => {
      const gone = (): void => {
        reject(new ApiError('partNotLoaded', 'the decoder of log answers could not be loaded'));
      };
      const abort = (): void => {
        reject(signal?.reason as Error);
      };
      if (signal?.aborted === true) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort);
      const timer = setTimeout(gone, decoderWait.ms);
      void first
        .then((m) => m ?? logDecoder.load())
        .then(resolve, gone)
        .finally(() => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
        });
    });
}
