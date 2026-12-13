/**
 * The backtest's shard pool (#673 §3.3, §4.1; ALR-011, T03-026): latest-wins runs over fake
 * workers that answer only when told, the main-thread limit, the shard split and a failed spawn.
 */
import { describe, expect, it } from 'vitest';
import { coreRule, synthBacktest } from '../../test/backtestSynth';
import { figures } from '../core/figures';
import { prepare, simulate } from '../core/simulate';
import { handleMessage, newWorkerState, type FromWorker, type ToWorker } from './backtest.worker';
import { createSimEngine, MAIN_THREAD_SAMPLES, type SimWorker } from './pool';

/** A worker running the real handler, holding every message until `deliver`. */
class HeldWorker implements SimWorker {
  readonly seen: ToWorker[] = [];
  private readonly inbox: ToWorker[] = [];
  private readonly state = newWorkerState();
  terminated = false;
  onmessage: ((e: { readonly data: FromWorker }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  postMessage(m: ToWorker): void {
    this.seen.push(m);
    this.inbox.push(m);
  }
  terminate(): void {
    this.terminated = true;
  }
  deliver(): void {
    for (let m = this.inbox.shift(); m !== undefined; m = this.inbox.shift()) {
      const r = handleMessage(this.state, m);
      if (r !== null) this.onmessage?.({ data: r.reply });
    }
  }
}

const above = (value: number) =>
  coreRule({
    forMs: 120_000,
    cond: {
      type: 'threshold',
      op: 'above',
      value,
      low: 0,
      high: 0,
      by: 0,
      percent: false,
      overMs: 0,
    },
  });

const NO_CTX = {
  history: { available: false } as const,
  routing: null,
  ruleLabels: {},
  notify: false,
};

describe('backtest pool (#673 §3.3)', () => {
  it('latest wins', () => {
    const d = synthBacktest(673, 4, 400);
    const workers: HeldWorker[] = [];
    const engine = createSimEngine(d, {
      spawn: () => {
        const w = new HeldWorker();
        workers.push(w);
        return w;
      },
      isolated: false,
      hardwareConcurrency: 4,
      limit: 0,
    });
    expect(workers).toHaveLength(2);
    expect(engine.status).toBe('loading');
    for (const w of workers) w.deliver();
    expect(engine.status).toBe('ready');
    engine.run([{ id: 'draft', rule: above(45) }]);
    engine.run([{ id: 'draft', rule: above(50) }]);
    engine.run([{ id: 'draft', rule: above(55) }]);
    for (const w of workers) w.deliver();
    const first = engine.latest();
    expect(first?.figures.get('draft')).toEqual(
      figures(simulate(prepare(d), above(45)), d, NO_CTX),
    );
    for (const w of workers) w.deliver();
    expect(engine.latest()?.figures.get('draft')).toEqual(
      figures(simulate(prepare(d), above(55)), d, NO_CTX),
    );
    for (const w of workers) {
      const runs = w.seen.flatMap((m) => (m.t === 'run' ? [m.rules[0]?.rule.cond.value] : []));
      expect(runs).toEqual([45, 55]);
    }
    // A message of another generation is dropped.
    const before = engine.latest();
    workers[0]?.onmessage?.({ data: { t: 'error', gen: -1, message: 'old' } });
    expect(engine.status).toBe('ready');
    expect(engine.latest()).toBe(before);
    engine.dispose();
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it('limit and failure', () => {
    let spawns = 0;
    const counting = () => {
      spawns++;
      return new HeldWorker();
    };
    const small = synthBacktest(1, 500, MAIN_THREAD_SAMPLES / 500);
    const main = createSimEngine(small, { spawn: counting, hardwareConcurrency: 8 });
    expect(spawns).toBe(0);
    expect(main.status).toBe('ready');
    main.run([{ id: 'draft', rule: above(50) }]);
    expect(main.latest()?.figures.get('draft')?.fired).toBeGreaterThan(0);
    main.dispose();

    const big = synthBacktest(2, 500, MAIN_THREAD_SAMPLES / 500 + 1);
    const workers: HeldWorker[] = [];
    const pool = createSimEngine(big, {
      spawn: () => {
        const w = new HeldWorker();
        workers.push(w);
        return w;
      },
      isolated: false,
      hardwareConcurrency: 8,
    });
    expect(workers).toHaveLength(4);
    expect(
      workers.map((w) => {
        const m = w.seen[0];
        return m?.t === 'load' ? [m.range.from, m.range.to, m.range.placeholder] : null;
      }),
    ).toEqual([
      [0, 125, true],
      [125, 250, false],
      [250, 375, false],
      [375, 500, false],
    ]);
    pool.dispose();

    const failed = createSimEngine(big, {
      spawn: () => {
        throw new Error('blocked');
      },
      hardwareConcurrency: 8,
    });
    expect(failed.status).toBe('error');
    failed.run([{ id: 'draft', rule: above(50) }]);
    expect(failed.latest()).toBeNull();
    failed.dispose();
  });
});
