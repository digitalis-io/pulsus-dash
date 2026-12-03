import { describe, expect, it } from 'vitest';
import {
  HTTP1_LIMITS,
  MULTIPLEXED_LIMITS,
  apiProtocol,
  connectionLimits,
  contextCap,
  createScheduler,
  fixedLimits,
  isContext,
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
  let maxContext = 0;
  const lowRunning = () => [...running].filter((k) => probes.get(k)?.cls !== 'interactive').length;
  const contextRunning = () =>
    [...running].filter((k) => {
      const c = probes.get(k)?.cls;
      return c !== undefined && isContext(c);
    }).length;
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
          maxContext = Math.max(maxContext, contextRunning());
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
    contextRunning,
    max: () => ({ running: maxRunning, low: maxLow, context: maxContext }),
    /** Finishes every running job as it starts, until none runs. */
    drain: async () => {
      for (let round = 0; round < 80 && running.size > 0; round++) {
        for (const k of [...running]) probes.get(k)?.finish();
        await flush();
      }
    },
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
    await h.drain();
    expect(h.max().running).toBeLessThanOrEqual(MAX_IN_FLIGHT);
    expect(h.max().low).toBeLessThanOrEqual(MAX_LOW_IN_FLIGHT);
    expect(h.max().context).toBeLessThanOrEqual(contextCap(L));
    expect([...h.probes.values()].every((p) => p.started === 1)).toBe(true);
    expect(h.probes.get('i0')?.priority).toBe('high');
    expect(h.probes.get('p0')?.priority).toBe('low');
  });

  it('S1 context waits while held', async () => {
    const h = harness(L);
    h.s.hold(true);
    h.add('r0', 'refine');
    h.add('r1', 'refine');
    h.add('i0', 'interactive');
    for (let i = 0; i < 4; i++) h.add(`p${String(i)}`, 'prefetch');
    for (let i = 0; i < 2; i++) h.add(`b${String(i)}`, 'background');
    await flush();
    expect([...h.running].sort()).toEqual(['i0', 'r0', 'r1']);
    expect(h.s.stats()).toMatchObject({ contextInFlight: 0, held: true });
    h.s.hold(false);
    await flush();
    expect(h.s.stats()).toMatchObject({ contextInFlight: contextCap(L), held: false });
    expect(h.contextRunning()).toBe(contextCap(L));
  });

  it('S2 context cap', async () => {
    const h = harness(L);
    for (let i = 0; i < 20; i++) h.add(`p${String(i)}`, 'prefetch');
    for (let i = 0; i < 20; i++) h.add(`b${String(i)}`, 'background');
    await flush();
    expect(h.s.stats().contextInFlight).toBe(contextCap(L));
    await h.drain();
    expect(h.max().context).toBe(contextCap(L));
    expect([...h.probes.values()].every((p) => p.started === 1)).toBe(true);
  });

  it('S3 refine is never preempted', async () => {
    const h = harness(L);
    for (let i = 0; i < MAX_LOW_IN_FLIGHT; i++) h.add(`r${String(i)}`, 'refine');
    await flush();
    const fill = MAX_IN_FLIGHT - MAX_LOW_IN_FLIGHT;
    for (let i = 0; i < fill; i++) h.add(`a${String(i)}`, 'interactive');
    await flush();
    expect(h.running.size).toBe(MAX_IN_FLIGHT);
    h.add('c', 'interactive');
    await flush();
    expect([...h.probes.values()].filter((p) => p.cls === 'refine' && p.aborted > 0)).toEqual([]);
    expect(h.running.has('c')).toBe(false);
    h.probes.get('a0')?.finish();
    await flush();
    expect(h.running.has('c')).toBe(true);
    expect([...h.probes.values()].every((p) => p.aborted === 0)).toBe(true);
  });

  it('S4 preempts the newest context job', async () => {
    const h = harness(L);
    const cap = contextCap(L);
    const newest = `p${String(cap - 1)}`;
    for (let i = 0; i < cap; i++) h.add(`p${String(i)}`, 'prefetch');
    await flush();
    const fill = MAX_IN_FLIGHT - cap;
    for (let i = 0; i < fill; i++) h.add(`a${String(i)}`, 'interactive');
    await flush();
    expect(h.running.size).toBe(MAX_IN_FLIGHT);
    expect(h.contextRunning()).toBe(cap);
    h.add('c', 'interactive');
    await flush();
    expect(h.probes.get(newest)?.aborted).toBe(1);
    expect(h.probes.get('p0')?.aborted).toBe(0);
    expect(h.running.has('c')).toBe(true);
    expect(h.contextRunning()).toBe(cap - 1);
    // The preempted job is requeued and runs again once there is room.
    for (let i = 0; i < fill; i++) h.probes.get(`a${String(i)}`)?.finish();
    h.probes.get('c')?.finish();
    await flush();
    expect(h.probes.get(newest)?.started).toBe(2);
  });

  it('a disposable job gives its slot to waiting visible work only', async () => {
    const h = harness(L);
    let dropped = 0;
    h.s.submit({
      key: 'kept',
      cls: 'refine',
      onDropped: () => {
        dropped++;
      },
      run: (signal) =>
        new Promise<void>((resolve) => {
          h.running.add('kept');
          signal.addEventListener('abort', () => {
            h.running.delete('kept');
            resolve();
          });
        }),
    });
    await flush();
    h.s.disposable('kept', true);
    // Context work waiting at no cap: the kept job stays.
    h.add('p0', 'prefetch');
    await flush();
    expect(dropped).toBe(0);
    for (let i = 0; i < MAX_IN_FLIGHT - 2; i++) h.add(`a${String(i)}`, 'interactive');
    await flush();
    expect(h.running.size).toBe(MAX_IN_FLIGHT);
    expect(dropped).toBe(0);
    // A visible request at the cap: the kept job is aborted for good, never requeued.
    h.add('c', 'interactive');
    await flush();
    expect(dropped).toBe(1);
    expect(h.running.has('kept')).toBe(false);
    expect(h.running.has('c')).toBe(true);
    expect(h.s.has('kept')).toBe(false);
  });

  it('S5 held context does not reserve a slot', async () => {
    const h = harness(L);
    h.s.hold(true);
    h.add('p0', 'prefetch');
    for (let i = 0; i < MAX_IN_FLIGHT; i++) h.add(`i${String(i)}`, 'interactive');
    await flush();
    expect(h.running.size).toBe(MAX_IN_FLIGHT);
    expect(h.running.has('p0')).toBe(false);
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

  /** A source over a fake observer: `emit` delivers a batch of resource entries. */
  const observed = (origin = ORIGIN) => {
    let cb: (entries: readonly { name: string; nextHopProtocol?: string }[]) => void = () =>
      undefined;
    const src = connectionLimits({
      observe: (f) => {
        cb = f;
        return true;
      },
      origin,
    });
    return {
      src,
      emit: (...e: { name: string; nextHopProtocol?: string }[]) => {
        cb(e);
      },
    };
  };

  it('connection limits from Resource Timing and the bootstrap', () => {
    const { src, emit } = observed();
    // Unknown protocol, no configured caps.
    expect(src.current()).toEqual(HTTP1_LIMITS);
    src.configure(H2);
    expect(src.current()).toEqual(HTTP1_LIMITS);
    emit(api('h2'));
    expect(src.current()).toEqual(H2);
    // The caps follow the bootstrap.
    src.configure(undefined);
    expect(src.current()).toEqual(HTTP1_LIMITS);
    src.configure(MULTIPLEXED_LIMITS);
    expect(src.current()).toEqual(MULTIPLEXED_LIMITS);
    // Foreign entries and other paths never count.
    emit(api('http/1.1', '/api/dash/v1/me', 'https://elsewhere.example'), api('', '/assets/a.js'));
    expect(src.current()).toEqual(MULTIPLEXED_LIMITS);
  });

  it('the latest own entry decides, with no latch', () => {
    const h2ThenUnknown = observed();
    h2ThenUnknown.src.configure(H2);
    h2ThenUnknown.emit(api('h2'));
    expect(h2ThenUnknown.src.current()).toEqual(H2);
    h2ThenUnknown.emit(api('', '/api/dash/v1/me'));
    expect(h2ThenUnknown.src.current()).toEqual(HTTP1_LIMITS);

    const h2ThenH1 = observed();
    h2ThenH1.src.configure(H2);
    h2ThenH1.emit(api('h2'), api('http/1.1', '/api/dash/v1/me'));
    expect(h2ThenH1.src.current()).toEqual(HTTP1_LIMITS);
    h2ThenH1.emit(api('h2'));
    h2ThenH1.emit(api('http/1.1'));
    expect(h2ThenH1.src.current()).toEqual(HTTP1_LIMITS);

    const h1ThenH2 = observed();
    h1ThenH2.src.configure(H2);
    h1ThenH2.emit(api('http/1.1'));
    expect(h1ThenH2.src.current()).toEqual(HTTP1_LIMITS);
    h1ThenH2.emit(api('h3', '/api/dash/v1/me'));
    expect(h1ThenH2.src.current()).toEqual(H2);
  });

  it('no observer: HTTP/1.1 caps', () => {
    const src = connectionLimits({ observe: () => false, origin: ORIGIN });
    src.configure(H2);
    expect(src.current()).toEqual(HTTP1_LIMITS);
  });

  it('the scheduler reads its limits when it pumps', async () => {
    const { src, emit } = observed();
    const s = createScheduler(src);
    const ctrls = new Map<string, { finish: () => void; aborted: boolean }>();
    const job = (key: string) => ({
      key,
      cls: 'interactive' as const,
      run: (signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          const c = { finish: resolve, aborted: false };
          ctrls.set(key, c);
          signal.addEventListener('abort', () => {
            c.aborted = true;
          });
        }),
    });
    for (let i = 0; i < 20; i++) s.submit(job(`i${String(i)}`));
    await flush();
    expect(s.stats().inFlight).toBe(6);
    emit(api('h2'));
    // Configuring the caps refills the freed slots without a new submit.
    s.configure(MULTIPLEXED_LIMITS);
    await flush();
    expect(s.stats().inFlight).toBe(16);
    // A drop to HTTP/1.1 aborts nothing; the scheduler stops filling above 6.
    emit(api('http/1.1', '/api/dash/v1/me'));
    ctrls.get('i0')?.finish();
    await flush();
    expect(s.stats().inFlight).toBe(15);
    expect([...ctrls.values()].some((c) => c.aborted)).toBe(false);
  });

  it('an observer delivery alone refills or stops filling', async () => {
    const { src, emit } = observed();
    src.configure(MULTIPLEXED_LIMITS);
    const s = createScheduler(src);
    const done = new Map<string, () => void>();
    const run = (key: string) => () =>
      new Promise<void>((resolve) => {
        done.set(key, resolve);
      });
    for (let i = 0; i < 30; i++) {
      const key = `i${String(i)}`;
      s.submit({ key, cls: 'interactive', run: run(key) });
    }
    await flush();
    expect(s.stats().inFlight).toBe(6);
    // h2 arrives: the queued jobs start up to the configured cap, no submit or finish needed.
    emit(api('h2'));
    await flush();
    expect(s.stats().inFlight).toBe(16);
    // http/1.1 arrives: the very next pump uses 6/4, so a finished job is not replaced.
    emit(api('http/1.1', '/api/dash/v1/me'));
    done.get('i0')?.();
    await flush();
    expect(s.stats().inFlight).toBe(15);
  });

  it('the most recently completed own entry wins, across batches', () => {
    const at = (protocol: string, start: number, end: number, path = '/api/dash/v1/q') => ({
      ...api(protocol, path),
      startTime: start,
      responseEnd: end,
    });
    // In one batch, in start order: the HTTP/1.1 request started first but finished last.
    const one = observed();
    one.src.configure(H2);
    one.emit(at('http/1.1', 10, 500), at('h2', 20, 100));
    expect(one.src.current()).toEqual(HTTP1_LIMITS);
    expect(apiProtocol([at('http/1.1', 10, 500), at('h2', 20, 100)], ORIGIN)).toBe('http/1.1');
    // Across batches: an entry that completed earlier never overrides a later one.
    const two = observed();
    two.src.configure(H2);
    two.emit(at('h2', 30, 600));
    two.emit(at('http/1.1', 10, 400));
    expect(two.src.current()).toEqual(H2);
    two.emit(at('', 50, 700));
    expect(two.src.current()).toEqual(HTTP1_LIMITS);
    // Without responseEnd: startTime + duration.
    expect(
      apiProtocol(
        [
          { ...api('http/1.1'), startTime: 10, duration: 900 },
          { ...api('h2', '/api/dash/v1/me'), startTime: 20, duration: 10 },
        ],
        ORIGIN,
      ),
    ).toBe('http/1.1');
  });

  it('after a drop, queued interactive work waits for the lower cap', async () => {
    const { src, emit } = observed();
    src.configure(MULTIPLEXED_LIMITS);
    emit(api('h2'));
    const s = createScheduler(src);
    const jobs = new Map<string, { finish: () => void; aborted: boolean; started: number }>();
    const submit = (key: string, cls: RangeClass) => {
      const c: { finish: () => void; aborted: boolean; started: number } = {
        finish: () => undefined,
        aborted: false,
        started: 0,
      };
      jobs.set(key, c);
      s.submit({
        key,
        cls,
        run: (signal) =>
          new Promise<void>((resolve) => {
            c.started++;
            c.finish = resolve;
            signal.addEventListener('abort', () => {
              c.aborted = true;
              resolve();
            });
          }),
      });
    };
    // 5 refine and 5 prefetch (the context cap at 16/10, #562): 10 non-interactive.
    for (let i = 0; i < 10; i++) submit(`low${String(i)}`, i < 5 ? 'refine' : 'prefetch');
    for (let i = 0; i < 6; i++) submit(`a${String(i)}`, 'interactive');
    await flush();
    expect(s.stats()).toMatchObject({ inFlight: 16, lowInFlight: 10 });
    // The caps drop to 6/4 while 16 run: a new interactive job neither preempts nor starts.
    emit(api('http/1.1', '/api/dash/v1/me'));
    submit('c', 'interactive');
    await flush();
    expect(jobs.get('c')?.started).toBe(0);
    expect([...jobs.values()].some((j) => j.aborted)).toBe(false);
    // Running work falls: still nothing starts while above the cap.
    for (let i = 0; i < 6; i++) jobs.get(`a${String(i)}`)?.finish();
    for (let i = 0; i < 3; i++) jobs.get(`low${String(i)}`)?.finish();
    await flush();
    expect(s.stats().inFlight).toBe(7);
    expect(jobs.get('c')?.started).toBe(0);
    expect([...jobs.values()].some((j) => j.aborted)).toBe(false);
    // At the cap the usual rule applies: the newest context job is preempted for it.
    jobs.get('low3')?.finish();
    await flush();
    expect(jobs.get('c')?.started).toBe(1);
    expect(jobs.get('low9')?.aborted).toBe(true);
    expect(s.stats().inFlight).toBe(6);
  });
});
