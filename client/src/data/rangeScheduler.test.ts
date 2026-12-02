import { describe, expect, it } from 'vitest';
import {
  HTTP1_LIMITS,
  MULTIPLEXED_LIMITS,
  apiProtocol,
  connectionLimits,
  createScheduler,
  fixedLimits,
  limitsFor,
  type FetchPriority,
  type Limits,
  type RangeClass,
} from './rangeScheduler';

interface Probe {
  readonly key: string;
  readonly cls: RangeClass;
  started: number;
  aborted: number;
  priority: FetchPriority | null;
  finish: () => void;
}

/** Jobs that run until the test finishes them; counts what runs. */
function harness(limits: Limits) {
  const s = createScheduler(fixedLimits(limits));
  const probes = new Map<string, Probe>();
  const running = new Set<string>();
  let maxRunning = 0;
  let maxLow = 0;
  const lowRunning = () => [...running].filter((k) => probes.get(k)?.cls !== 'interactive').length;
  const add = (key: string, cls: RangeClass): Probe => {
    const p: Probe = { key, cls, started: 0, aborted: 0, priority: null, finish: () => undefined };
    probes.set(key, p);
    s.submit({
      key,
      cls,
      run: (signal, priority) =>
        new Promise<void>((resolve, reject) => {
          p.started++;
          p.priority = priority;
          running.add(key);
          maxRunning = Math.max(maxRunning, running.size);
          maxLow = Math.max(maxLow, lowRunning());
          p.finish = () => {
            running.delete(key);
            resolve();
          };
          signal.addEventListener('abort', () => {
            p.aborted++;
            running.delete(key);
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    return p;
  };
  return {
    s,
    add,
    probes,
    running,
    lowRunning,
    max: () => ({ running: maxRunning, low: maxLow }),
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe.each([
  ['http/1.1', HTTP1_LIMITS],
  ['h2', MULTIPLEXED_LIMITS],
] as const)('rangeScheduler at %s sizes (#304 §4.6, §A.10; #554)', (_name, L) => {
  const MAX_IN_FLIGHT = L.inFlight;
  const MAX_LOW_IN_FLIGHT = L.lowInFlight;

  it('scheduler caps', async () => {
    const h = harness(L);
    for (let i = 0; i < 20; i++) h.add(`i${String(i)}`, 'interactive');
    for (let i = 0; i < 20; i++) h.add(`p${String(i)}`, 'prefetch');
    await flush();
    expect(h.running.size).toBe(MAX_IN_FLIGHT);
    expect(h.lowRunning()).toBe(0);
    // A freed slot goes to the waiting prefetch work: one is reserved for it.
    h.probes.get('i0')?.finish();
    await flush();
    expect(h.running.size).toBe(MAX_IN_FLIGHT);
    expect(h.lowRunning()).toBe(1);
    // Drain: finish everything as it starts.
    for (let round = 0; round < 40 && h.running.size > 0; round++) {
      for (const k of [...h.running]) h.probes.get(k)?.finish();
      await flush();
    }
    expect(h.max().running).toBeLessThanOrEqual(MAX_IN_FLIGHT);
    expect(h.max().low).toBeLessThanOrEqual(MAX_LOW_IN_FLIGHT);
    expect([...h.probes.values()].every((p) => p.started === 1)).toBe(true);
    expect(h.probes.get('i0')?.priority).toBe('high');
    expect(h.probes.get('p0')?.priority).toBe('low');
  });

  it('scheduler preempts', async () => {
    const h = harness(L);
    const low = MAX_LOW_IN_FLIGHT;
    const newest = `low${String(low - 1)}`;
    for (let i = 0; i < low; i++) h.add(`low${String(i)}`, 'prefetch');
    await flush();
    const fill = MAX_IN_FLIGHT - low;
    for (let i = 0; i < fill; i++) h.add(`a${String(i)}`, 'interactive');
    await flush();
    expect(h.running.size).toBe(MAX_IN_FLIGHT);
    expect(h.lowRunning()).toBe(low);
    h.add('c', 'interactive');
    await flush();
    expect(h.probes.get(newest)?.aborted).toBe(1);
    expect(h.probes.get('low0')?.aborted).toBe(0);
    expect(h.running.has('c')).toBe(true);
    expect(h.lowRunning()).toBe(low - 1);
    // The preempted job is requeued and runs again once there is room.
    for (let i = 0; i < fill; i++) h.probes.get(`a${String(i)}`)?.finish();
    h.probes.get('c')?.finish();
    await flush();
    expect(h.probes.get(newest)?.started).toBe(2);
  });

  it('sustained interactive', async () => {
    // Virtual time: each job ends 50 ms after it starts; the test steps 10 ms at a time.
    const s = createScheduler(fixedLimits(L));
    let now = 0;
    const due: { at: number; done: () => void }[] = [];
    const sleep50 = (signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        due.push({ at: now + 50, done: resolve });
        signal.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    let interactiveRunning = 0;
    let lowRunning = 0;
    let lowQueued = 3;
    let lowAlways = true;
    let interactiveOverReserve = false;
    let prefetchDone = 0;
    let submitted = 0;
    const interactive = (): void => {
      s.submit({
        key: `i${String(submitted++)}`,
        cls: 'interactive',
        run: async (signal) => {
          interactiveRunning++;
          if (lowQueued > 0 && interactiveRunning > MAX_IN_FLIGHT - 1)
            interactiveOverReserve = true;
          try {
            await sleep50(signal);
          } finally {
            interactiveRunning--;
          }
        },
      });
    };
    for (let i = 0; i < 3; i++) {
      s.submit({
        key: `p${String(i)}`,
        cls: 'prefetch',
        run: async (signal) => {
          lowQueued--;
          lowRunning++;
          try {
            await sleep50(signal);
            prefetchDone++;
          } finally {
            lowRunning--;
          }
        },
      });
    }
    for (let i = 0; i < 2 * MAX_IN_FLIGHT; i++) interactive();
    for (now = 0; now < 2000; now += 10) {
      for (let n = 0; n < MAX_IN_FLIGHT && s.stats().queued - lowQueued < MAX_IN_FLIGHT; n++)
        interactive();
      for (const d of due.filter((x) => x.at <= now)) {
        due.splice(due.indexOf(d), 1);
        d.done();
      }
      await flush();
      if (lowQueued > 0 && lowRunning === 0) lowAlways = false;
    }
    expect(prefetchDone).toBe(3);
    expect(lowAlways).toBe(true);
    expect(interactiveOverReserve).toBe(false);
  });
});

describe('rangeScheduler (#304 §4.6, §A.10)', () => {
  it('exec runs interactive and its signal cancels', async () => {
    const s = createScheduler();
    const c = new AbortController();
    let aborted = false;
    const p = s.exec(c.signal, (signal, priority) => {
      expect(priority).toBe('high');
      return new Promise<number>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    });
    await flush();
    expect(s.stats().inFlight).toBe(1);
    c.abort();
    await expect(p).rejects.toThrow();
    expect(aborted).toBe(true);
    expect(s.stats().inFlight).toBe(0);
  });
});

describe('connection limits (#554)', () => {
  const H2 = { inFlight: 24, lowInFlight: 12 };

  it('limits by protocol', () => {
    for (const p of ['http/1.1', 'http/1.0', '', undefined]) {
      expect(limitsFor(p, MULTIPLEXED_LIMITS)).toEqual({ inFlight: 6, lowInFlight: 4 });
    }
    expect(limitsFor('h2', MULTIPLEXED_LIMITS)).toEqual({ inFlight: 16, lowInFlight: 10 });
    expect(limitsFor('h3', MULTIPLEXED_LIMITS)).toEqual({ inFlight: 16, lowInFlight: 10 });
    expect(limitsFor('h2', H2)).toEqual(H2);
    // No configured caps (an old BFF's bootstrap): HTTP/1.1's.
    expect(limitsFor('h2', undefined)).toEqual(HTTP1_LIMITS);
  });

  const ORIGIN = 'https://dash.example';
  const api = (protocol: string, path = '/api/dash/v1/bootstrap', origin = ORIGIN) => ({
    name: `${origin}${path}`,
    nextHopProtocol: protocol,
  });

  it('protocol of the latest own API response', () => {
    expect(apiProtocol([], ORIGIN)).toBeUndefined();
    // Assets, other paths and other origins never count.
    expect(
      apiProtocol(
        [
          api('h2', '/assets/app.js'),
          api('h2', '/api/other'),
          api('h2', '/api/dash/v1/bootstrap', 'https://elsewhere.example'),
          { name: 'not a url', nextHopProtocol: 'h2' },
        ],
        ORIGIN,
      ),
    ).toBeUndefined();
    expect(
      apiProtocol(
        [
          api('http/1.1'),
          api('h2', '/api/dash/v1/boards'),
          api('h3', '/api/dash/v1/me', 'https://elsewhere.example'),
        ],
        ORIGIN,
      ),
    ).toBe('h2');
    // An empty value on the latest own entry is unknown: no fallback to the older h2.
    expect(apiProtocol([api('h2'), api(''), api('h3', '/assets/x.js')], ORIGIN)).toBeUndefined();
    expect(apiProtocol([api('h2'), { name: `${ORIGIN}/api/dash/v1/me` }], ORIGIN)).toBeUndefined();
  });

  it('connection limits from Resource Timing and the bootstrap', () => {
    let entries: { name: string; nextHopProtocol: string }[] = [];
    let t = 0;
    const src = connectionLimits({ entries: () => entries, now: () => t, origin: ORIGIN });
    // Unknown protocol, no configured caps.
    expect(src.current()).toEqual(HTTP1_LIMITS);
    src.configure(H2);
    expect(src.current()).toEqual(HTTP1_LIMITS);
    entries = [api('h2')];
    // Rechecked at most once a second while unknown.
    expect(src.current()).toEqual(HTTP1_LIMITS);
    t = 1_000;
    expect(src.current()).toEqual(H2);
    // Latched once seen from an own entry: a newer unknown entry keeps it; the caps follow the
    // bootstrap.
    entries = [api('h2'), api('')];
    t = 5_000;
    expect(src.current()).toEqual(H2);
    src.configure(undefined);
    expect(src.current()).toEqual(HTTP1_LIMITS);
    src.configure(MULTIPLEXED_LIMITS);
    expect(src.current()).toEqual(MULTIPLEXED_LIMITS);

    const h1 = connectionLimits({ entries: () => [api('http/1.1')], now: () => 0, origin: ORIGIN });
    h1.configure(H2);
    expect(h1.current()).toEqual(HTTP1_LIMITS);
  });

  it('never latches from a foreign entry or an unknown newer entry', () => {
    let entries = [api('h2', '/api/dash/v1/bootstrap', 'https://elsewhere.example')];
    let t = 0;
    const src = connectionLimits({ entries: () => entries, now: () => t, origin: ORIGIN });
    src.configure(H2);
    expect(src.current()).toEqual(HTTP1_LIMITS);
    // Not latched before: an older own h2 under a newer unknown own entry stays 6/4.
    entries = [api('h2'), api(''), ...entries];
    t = 1_000;
    expect(src.current()).toEqual(HTTP1_LIMITS);
    // The latest own entry reports h2: latched.
    entries = [...entries, api('h2', '/api/dash/v1/boards')];
    t = 2_000;
    expect(src.current()).toEqual(H2);
  });

  it('the scheduler reads its limits when it pumps', async () => {
    let entries: { name: string; nextHopProtocol: string }[] = [];
    let t = 0;
    const s = createScheduler(
      connectionLimits({ entries: () => entries, now: () => t, origin: 'https://d.example' }),
    );
    const run = () => new Promise<void>(() => undefined);
    for (let i = 0; i < 20; i++) s.submit({ key: `i${String(i)}`, cls: 'interactive', run });
    await flush();
    expect(s.stats().inFlight).toBe(6);
    entries = [{ name: 'https://d.example/api/dash/v1/bootstrap', nextHopProtocol: 'h2' }];
    t = 5_000;
    // Configuring the caps refills the freed slots without a new submit.
    s.configure(MULTIPLEXED_LIMITS);
    await flush();
    expect(s.stats().inFlight).toBe(16);
  });
});
