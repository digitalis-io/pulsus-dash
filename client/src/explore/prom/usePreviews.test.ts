// unit:use-previews: when the small charts of the PromQL page are read, and what stays on the screen meanwhile (T07-038).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromPreview } from '../../api/promBrowse';
import { KEEP_MS } from './facts';
import { BATCH, FAILED_MS, Previews, STILL_MS, type SendPreviews } from './usePreviews';

interface Read {
  readonly names: readonly string[];
  readonly signal: AbortSignal;
  readonly give: (of?: (name: string) => PromPreview | null) => Promise<void>;
  readonly fail: () => Promise<void>;
}
const line = (name: string, v = 1): PromPreview => ({ name, points: [v, v + 1] });
const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => `m${from + i}`);

function made(about = 'a') {
  const p = new Previews();
  const reads: Read[] = [];
  const send: SendPreviews = (names, signal) =>
    new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(new DOMException('', 'AbortError'));
      });
      const settle = async (f: () => void) => {
        f();
        await vi.advanceTimersByTimeAsync(0);
      };
      reads.push({
        names,
        signal,
        give: (of = line) =>
          settle(() => {
            resolve(names.flatMap((n) => of(n) ?? []));
          }),
        fail: () =>
          settle(() => {
            reject(new Error('down'));
          }),
      });
    });
  p.look('one', about, send);
  const rest = (ms = STILL_MS) => vi.advanceTimersByTimeAsync(ms);
  const read = (i: number): Read => {
    const r = reads[i];
    if (r === undefined) throw new Error(`no read ${i}`);
    return r;
  };
  return { p, reads, read, send, rest };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('unit:use-previews', () => {
  it('reads after 200 ms at rest, 12 at a time, one read after the other', async () => {
    const { p, reads, read, rest } = made();
    p.want('rows', many(0, 30));
    await rest(STILL_MS - 1);
    expect(reads).toHaveLength(0);
    await rest(1);
    expect(reads.map((r) => r.names)).toEqual([many(0, BATCH)]);
    await rest(5_000);
    expect(reads).toHaveLength(1);
    await read(0).give();
    expect(p.get('m0')).toEqual(line('m0'));
    expect(reads.map((r) => r.names.length)).toEqual([12, 12]);
    await read(1).give();
    await read(2).give();
    expect(reads.map((r) => r.names.length)).toEqual([12, 12, 6]);
    await rest(1_000);
    expect(reads).toHaveLength(3);
  });

  it('nothing is read for what is scrolled past, and a read whose rows are all gone ends', async () => {
    const { p, reads, read, rest } = made();
    for (let i = 0; i < 500; i += 5) {
      p.want('rows', many(i, 12));
      await rest(16);
    }
    expect(reads).toHaveLength(0);
    await rest();
    expect(reads.map((r) => r.names)).toEqual([many(495, 12)]);
    // Some of them are still there: it goes on.
    p.want('rows', many(500, 12));
    expect(read(0).signal.aborted).toBe(false);
    p.want('rows', many(600, 3));
    expect(read(0).signal.aborted).toBe(true);
    await rest();
    expect(read(1).names).toEqual(many(600, 3));
  });

  it('rows and tiles share one answer, which is kept', async () => {
    const { p, reads, read, rest } = made();
    p.want('rows', many(0, 10));
    p.want('tiles', many(0, 8));
    await rest();
    expect(read(0).names).toEqual(many(0, 10));
    await read(0).give();
    p.want('rows', many(50, 1));
    await rest();
    await read(1).give();
    p.want('rows', many(0, 10));
    await rest();
    expect(reads).toHaveLength(2);
    expect(p.get('m9')).toEqual(line('m9'));
  });

  it('is read again after 5 minutes in sight; the old line stays until then, and when that fails', async () => {
    const { p, reads, read, rest } = made();
    p.want('rows', ['a']);
    await rest();
    await read(0).give();
    await rest(KEEP_MS - 1);
    expect(reads).toHaveLength(1);
    await rest(1);
    expect(reads).toHaveLength(2);
    expect(p.get('a')).toEqual(line('a'));
    await read(1).give((n) => line(n, 5));
    expect(p.get('a')).toEqual(line('a', 5));
    await rest(KEEP_MS);
    await read(2).fail();
    expect(p.get('a')).toEqual(line('a', 5));
    // It couldn't be read: soon again.
    await rest(FAILED_MS);
    await read(3).give((name) => ({ name, points: null, reason: 'failed' }));
    expect(p.get('a')).toEqual(line('a', 5));
  });

  it('about other filters: lines in sight stay until the new ones come, no others', async () => {
    const { p, reads, read, send, rest } = made();
    p.want('rows', ['a']);
    await rest();
    await read(0).give();
    p.want('rows', ['b', 'c']);
    await rest();
    await read(1).give();
    p.look('one', 'other', send);
    expect([p.get('a'), p.get('b')]).toEqual([null, line('b')]);
    await rest();
    expect(read(2).names).toEqual(['b', 'c']);
    await read(2).give((n) =>
      n === 'b' ? line(n, 9) : { name: n, points: null, reason: 'no_data' },
    );
    expect(p.get('b')).toEqual(line('b', 9));
    expect(p.get('c')?.reason).toBe('no_data');
    // Back: they are still known.
    p.look('one', 'a', send);
    expect(p.get('b')).toEqual(line('b'));
    await rest();
    expect(reads).toHaveLength(3);
  });

  it('a read about filters that went ends, and another source has none of the lines', async () => {
    const { p, read, send, rest } = made();
    p.want('rows', ['a']);
    await rest();
    p.look('one', 'other', send);
    expect(read(0).signal.aborted).toBe(true);
    await rest();
    await read(1).give();
    p.look('two', 'other', send);
    expect(p.get('a')).toBeNull();
  });

  it('what fails, or isn’t in the answer, has a reason and isn’t asked for again before a minute', async () => {
    const { p, reads, read, rest } = made();
    p.want('rows', ['a', 'b']);
    await rest();
    await read(0).give((n) => (n === 'a' ? line(n) : null));
    expect(p.get('b')).toEqual({ name: 'b', points: null, reason: 'failed' });
    p.want('rows', ['c']);
    await rest();
    await read(1).fail();
    expect(p.get('c')?.reason).toBe('failed');
    await rest(FAILED_MS - 1);
    expect(reads).toHaveLength(2);
    await rest(1);
    expect(reads).toHaveLength(3);
    await read(2).give();
    expect(p.get('c')).toEqual(line('c'));
    // Scrolled back to.
    p.want('rows', ['a', 'b']);
    await rest();
    expect(read(3).names).toEqual(['b']);
  });

  it('while somebody types it waits for longer, whatever else changes meanwhile', async () => {
    const { p, reads, read, rest } = made();
    for (const n of ['a', 'b', 'c']) {
      p.want('rows', [n, 'z'], 300);
      p.want('tiles', [n]);
      await rest(260);
    }
    expect(reads).toHaveLength(0);
    await rest(40);
    expect(read(0).names).toEqual(['c', 'z']);
  });

  it('a tab that nobody sees reads nothing, nor does a page that is left', async () => {
    const { p, reads, read, rest } = made();
    p.show(false);
    p.want('rows', ['a']);
    await rest(1_000);
    expect(reads).toHaveLength(0);
    p.show(true);
    await rest();
    expect(reads).toHaveLength(1);
    p.show(false);
    expect(read(0).signal.aborted).toBe(true);
    p.show(true);
    await rest();
    p.want('rows', []);
    expect(read(1).signal.aborted).toBe(true);
    await rest(KEEP_MS * 2);
    expect(reads).toHaveLength(2);
  });

  it('tells who listens when a line comes', async () => {
    const { p, read, rest } = made();
    const heard = vi.fn();
    const stop = p.subscribe(heard);
    p.want('rows', ['a']);
    await rest();
    heard.mockClear();
    await read(0).give();
    expect(heard).toHaveBeenCalledOnce();
    stop();
    p.look('two', 'a', () => new Promise(() => undefined));
    expect(heard).toHaveBeenCalledOnce();
  });
});
