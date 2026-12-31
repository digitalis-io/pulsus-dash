/**
 * The worker that reads a trace (ADR-0099, T03-026). The page of one trace brings its reading and its protocol; until
 * then nothing starts it, and it answers whatever it is sent with an error.
 */
export interface TraceWorkerError {
  readonly t: 'error';
  readonly error: { readonly kind: 'notImplemented'; readonly message: string };
}

/** The worker's side, over `post`. */
export function serve(post: (m: TraceWorkerError) => void): () => void {
  return () => {
    post({
      t: 'error',
      error: { kind: 'notImplemented', message: 'traces are not read in the browser yet' },
    });
  };
}

interface WorkerScope {
  onmessage: (() => void) | null;
  postMessage(m: TraceWorkerError): void;
}

{
  // Only inside a dedicated worker: the tests drive `serve`.
  const scope = globalThis as { DedicatedWorkerGlobalScope?: abstract new () => unknown };
  const ctor = scope.DedicatedWorkerGlobalScope;
  if (ctor !== undefined && globalThis instanceof ctor) {
    const self = globalThis as unknown as WorkerScope;
    self.onmessage = serve((m) => {
      self.postMessage(m);
    });
  }
}
