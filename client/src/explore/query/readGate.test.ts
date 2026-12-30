// unit:log-page reads: at most four at once, the lines first, none that nobody waits for.
import { describe, expect, it, vi } from 'vitest';
import type { Api } from '../../api/Api';
import { gatedApi } from '../logs/gatedApi';
import { ReadGate } from './readGate';

/** A read that ends when told. */
function read() {
  let end: (v: string) => void = () => undefined;
  const p = new Promise<string>((r) => {
    end = r;
  });
  return { start: vi.fn(() => p), end };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('unit:log-page reads', () => {
  it('starts four, and the next by its rank when one ends', async () => {
    const gate = new ReadGate(4);
    const running = Array.from({ length: 4 }, read);
    const all = running.map((r) => gate.run(1, undefined, r.start));
    const [late, first] = [read(), read()];
    const last = gate.run(2, undefined, late.start);
    const next = gate.run(0, undefined, first.start);
    await flush();
    expect(running.every((r) => r.start.mock.calls.length === 1)).toBe(true);
    expect(first.start).not.toHaveBeenCalled();
    running[2]?.end('x');
    await flush();
    expect([first.start.mock.calls.length, late.start.mock.calls.length]).toEqual([1, 0]);
    first.end('first');
    await expect(next).resolves.toBe('first');
    await flush();
    expect(late.start).toHaveBeenCalledOnce();
    late.end('late');
    for (const r of running) r.end('x');
    await expect(Promise.all([last, ...all])).resolves.toEqual(['late', 'x', 'x', 'x', 'x']);
  });

  it('a read that is cancelled while it waits never starts, and one that fails makes room', async () => {
    const gate = new ReadGate(1);
    const a = read();
    void gate.run(0, undefined, a.start);
    const stop = new AbortController();
    const b = read();
    const waits = gate.run(0, stop.signal, b.start);
    stop.abort();
    await expect(waits).rejects.toMatchObject({ name: 'AbortError' });
    const c = gate.run(0, undefined, () => Promise.reject(new Error('no')));
    const d = gate.run(0, undefined, () => Promise.resolve('d'));
    a.end('a');
    await expect(c).rejects.toThrow('no');
    await expect(d).resolves.toBe('d');
    expect(b.start).not.toHaveBeenCalled();
    await expect(gate.run(0, AbortSignal.abort(), b.start)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(b.start).not.toHaveBeenCalled();
  });

  it('a read that is cancelled frees its place at once', async () => {
    const gate = new ReadGate(1);
    const stop = new AbortController();
    const never = gate.run(0, stop.signal, () => new Promise(() => undefined));
    const next = gate.run(0, undefined, () => Promise.resolve('next'));
    stop.abort();
    await expect(never).rejects.toMatchObject({ name: 'AbortError' });
    await expect(next).resolves.toBe('next');
  });

  it('puts the reads of the page through the gate and leaves the rest of the API as it is', async () => {
    let now = 0;
    let most = 0;
    const slow = async () => {
      most = Math.max(most, ++now);
      await flush();
      now--;
      return {} as never;
    };
    class Fake {
      private readonly own = 'mine';
      queryLogs = slow;
      queryVolume = slow;
      logLabelValues = slow;
      logFields = () => Promise.resolve({ fields: slow, values: slow });
      session() {
        return this.own;
      }
    }
    const fake = new Fake() as unknown as Api;
    const api = gatedApi(fake, new ReadGate(4));
    const fields = await api.logFields();
    await Promise.all([
      ...Array.from({ length: 3 }, () => api.queryLogs('t', {} as never)),
      ...Array.from({ length: 3 }, () => api.queryVolume('t', {} as never)),
      ...Array.from({ length: 3 }, () => fields.values('t', {} as never)),
      api.logLabelValues('t', 'a', {} as never),
    ]);
    expect(most).toBe(4);
    expect((api as unknown as Fake).session()).toBe('mine');
    // The same function each time: hooks compare it.
    expect(Reflect.get(api, 'queryLogs')).toBe(Reflect.get(api, 'queryLogs'));
    expect(Reflect.get(api, 'session')).toBe(Reflect.get(api, 'session'));
  });
});
