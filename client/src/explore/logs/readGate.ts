/**
 * The log page's reads, at most four at once (T09 §4.10): the server allows a tenant 16 for everybody. Those that wait
 * start by rank, the lines before the volume and that before what is beside them, and one that is cancelled while it
 * waits never starts.
 */
import type { Api } from '../../api/Api';
import type { LogFieldsApi } from '../../api/logFields';

/** The reads of the log page that may run at once. */
export const PAGE_READS = 4;

interface Waiting {
  readonly rank: number;
  readonly start: () => void;
}

const aborted = (): DOMException => new DOMException('cancelled', 'AbortError');

/** `read()`, or an `AbortError` as soon as it is cancelled, so that its place is free then. */
function untilAborted<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  if (signal === undefined) return read();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(aborted());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    read()
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener('abort', onAbort);
      });
  });
}

export class ReadGate {
  readonly #most: number;
  #running = 0;
  #waiting: Waiting[] = [];

  constructor(most: number) {
    this.#most = most;
  }

  /** Runs `read` when there is room: of those that wait the lowest rank first, else the longest waiting. */
  async run<T>(rank: number, signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
    if (signal?.aborted === true) throw aborted();
    if (this.#running >= this.#most) await this.#turn(rank, signal);
    else this.#running++;
    try {
      return await untilAborted(signal, read);
    } finally {
      const next = this.#waiting.shift();
      // The place goes on to the next, so nobody else takes it in between.
      if (next === undefined) this.#running--;
      else next.start();
    }
  }

  #turn(rank: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#waiting = this.#waiting.filter((w) => w !== own);
        reject(aborted());
      };
      const own: Waiting = {
        rank,
        start: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const at = this.#waiting.findIndex((w) => w.rank > rank);
      this.#waiting.splice(at < 0 ? this.#waiting.length : at, 0, own);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** The API with the page's reads behind the gate. */
export function gatedApi(api: Api, gate: ReadGate): Api {
  const own: Partial<Api> = {
    queryLogs: (tenant, req, signal) =>
      gate.run(0, signal, () => api.queryLogs(tenant, req, signal)),
    queryVolume: (tenant, req, signal) =>
      gate.run(1, signal, () => api.queryVolume(tenant, req, signal)),
    queryPatterns: (tenant, req, signal) =>
      gate.run(1, signal, () => api.queryPatterns(tenant, req, signal)),
    logLabels: (tenant, req, signal) =>
      gate.run(2, signal, () => api.logLabels(tenant, req, signal)),
    logLabelValues: (tenant, name, req, signal) =>
      gate.run(2, signal, () => api.logLabelValues(tenant, name, req, signal)),
    logFields: async (): Promise<LogFieldsApi> => {
      const f = await api.logFields();
      return {
        fields: (tenant, req, signal) => gate.run(1, signal, () => f.fields(tenant, req, signal)),
        values: (tenant, req, signal) => gate.run(2, signal, () => f.values(tenant, req, signal)),
        places: (tenant, req, signal) => gate.run(2, signal, () => f.places(tenant, req, signal)),
      };
    },
  };
  // The rest is the API's own, called on itself: it keeps state of its own.
  const bound = new Map<unknown, unknown>();
  return new Proxy(api, {
    get(target, key) {
      if (Object.hasOwn(own, key)) return own[key as keyof Api];
      const v: unknown = Reflect.get(target, key, target);
      if (typeof v !== 'function') return v;
      let f = bound.get(v);
      if (f === undefined) {
        f = (v as (...a: unknown[]) => unknown).bind(target);
        bound.set(v, f);
      }
      return f;
    },
  });
}
