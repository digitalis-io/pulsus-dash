/// <reference types="node" />
/**
 * The steady-state cost of a function, for the time budgets of the `perf` project (#774).
 *
 * Two things made such a budget fail on a busy host with the code unchanged. Time spent waiting for a
 * core is excluded by reading this thread's CPU time. And V8 compiles hot code on a helper thread,
 * which a busy host starves: a fixed number of warm-up calls then ends before the optimised code is
 * in, and the samples time the code it replaces, about three times slower. So the samples are taken
 * in rounds with a pause between them, and the round with the lowest median counts. A slower function
 * is slower in every round, so it still fails.
 */

/** The main thread's CPU time, ms. The clock moves in steps of about 1 ms on Linux. */
const cpuMs = (): number => {
  const u = process.threadCpuUsage();
  return (u.user + u.system) / 1000;
};

export interface SteadyOptions {
  /** No further round once a median is within this, ms per call. */
  readonly budgetMs: number;
  /** Calls per sample: a sample should take 10 ms or more, for the clock's step. */
  readonly batch: number;
  /** Samples per round. */
  readonly samples?: number;
  readonly rounds?: number;
}

/** The lowest round's median CPU time of one call of `f`, ms. */
export async function steadyMs(f: () => void, o: SteadyOptions): Promise<number> {
  const { budgetMs, batch, samples = 9, rounds = 10 } = o;
  let best = Infinity;
  for (let r = 0; r < rounds && best > budgetMs; r++) {
    // The pause lets the compiler's thread finish, and its code go in.
    if (r > 0) await new Promise((done) => setTimeout(done, 50));
    const times: number[] = [];
    for (let i = 0; i < samples; i++) {
      const t0 = cpuMs();
      for (let k = 0; k < batch; k++) f();
      times.push((cpuMs() - t0) / batch);
    }
    times.sort((a, b) => a - b);
    best = Math.min(best, times[Math.floor(samples / 2)] ?? Infinity);
  }
  return best;
}
