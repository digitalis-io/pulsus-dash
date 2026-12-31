/**
 * The reads of a query page, at most four at once (T09 §4.9, §4.10): the server allows a tenant 16 for everybody. Those
 * that wait start by rank, what is asked for before what is beside it, and one that is cancelled while it waits never
 * starts.
 */
import type { Api } from '../../api/Api';

/** The reads of a page that may run at once. */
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

/** The API with the page's own methods, those behind the gate, in place of its. */
export function withOwn(api: Api, own: Partial<Api>): Api {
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
