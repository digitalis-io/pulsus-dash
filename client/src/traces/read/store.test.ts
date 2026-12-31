/** `unit:trace-read` (T04-020, SRF-086): the page's side: steps that were asked for too early, and a body that ends early. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linesFor, textOf } from '../../api/stub/traces/build';
import { wide } from '../../api/stub/traces/large';
import type { TracesApi } from '../../api/traces';
import { ApiError } from '../../api/types';
import { FakeTraceWorker, traceWorkers } from '../../test/fakeTraceWorker';
import { chunksOf } from '../../test/traceKit';
import { TraceStore } from './store';

const lines = [...linesFor({ id: '7ace', startNs: '0', steps: wide(5000) })];
/** The tree and the attributes of the first 2,000 steps. */
const some = textOf(lines.slice(0, lines.findIndex((l) => l.t === 'detail') + 1));

beforeEach(() => {
  traceWorkers.length = 0;
  vi.stubGlobal('Worker', FakeTraceWorker);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A store that has asked for a step that is here and one that isn't, while `end` hasn't come. */
async function waiting() {
  let end: (e: Error | null) => void = () => undefined;
  const trace: TracesApi['trace'] = (_t, _i, _a, on) => {
    for (const c of chunksOf(some)) on(c);
    return new Promise((done, fail) => {
      end = (e) => {
        if (e === null) done();
        else fail(e);
      };
    });
  };
  const store = new TraceStore();
  store.start(() => Promise.resolve({ trace } as unknown as TracesApi), {
    tenant: 't',
    id: 'x',
    at: null,
  });
  // Before anything came.
  store.detail(7);
  store.detail(4000);
  await vi.waitFor(() => {
    expect(store.get().facts).not.toBeNull();
    expect(store.get().details.get(7)).toBe('loading');
  });
  return { store, end };
}

describe('a step asked for before its attributes came', () => {
  it.each([
    ['the answer ends early', null, 'failed'],
    ['the connection breaks', new ApiError('network', 'gone'), 'failed'],
    ['the user stops it', 'stop', 'stopped'],
  ] as const)(
    '%s: it is shown, and one that didn’t come is said to be missing',
    async (_, how, phase) => {
      const { store, end } = await waiting();
      if (how === 'stop') store.stop();
      else end(how);
      await vi.waitFor(() => {
        expect(store.get().phase).toBe(phase);
        expect(store.get().details.get(7)).toMatchObject({ message: '' });
        expect(store.get().details.get(4000)).toBe('dropped');
      });
      store.end();
    },
  );

  it('a worker that broke down says nothing more, so nothing is waited for', async () => {
    const { store } = await waiting();
    traceWorkers[0]?.onerror?.({ message: 'out of memory' });
    expect(store.get().phase).toBe('failed');
    expect(store.get().details.get(7)).toBe('dropped');
    store.detail(9);
    expect(store.get().details.get(9)).toBe('dropped');
    store.end();
  });
});
