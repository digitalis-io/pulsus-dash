/**
 * One fetch per identical board request (stub).
 */
export interface RequestShare {
  run<T>(key: string, signal: AbortSignal, start: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

export function createRequestShare(): RequestShare {
  return {
    run: (_key, signal, start) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new DOMException('cancelled', 'AbortError'));
        });
        start(signal).then(resolve, reject);
      }),
  };
}

const shares = new WeakMap<object, RequestShare>();

/** The share of one page's API. */
export function requestShareOf(api: object): RequestShare {
  let s = shares.get(api);
  if (s === undefined) {
    s = createRequestShare();
    shares.set(api, s);
  }
  return s;
}
