/** The worker of traces without a thread: it answers in a task of its own, as the real one would. */
import type { ToWorker } from '../traces/read/protocol';
import { serve } from '../traces/read/trace.worker';

export const traceWorkers: FakeTraceWorker[] = [];

export class FakeTraceWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  ended = false;
  private readonly take: (m: ToWorker) => void;

  constructor() {
    traceWorkers.push(this);
    this.take = serve((data) => {
      setTimeout(() => {
        if (!this.ended) this.onmessage?.({ data });
      }, 0);
    });
  }

  postMessage(m: ToWorker): void {
    setTimeout(() => {
      if (!this.ended) this.take(m);
    }, 0);
  }

  terminate(): void {
    this.ended = true;
  }
}
