/** The worker that reads a trace: not built yet. */
import type { FromWorker, ToWorker } from './protocol';

export function serve(_post: (m: FromWorker) => void): (m: ToWorker) => void {
  return () => undefined;
}
