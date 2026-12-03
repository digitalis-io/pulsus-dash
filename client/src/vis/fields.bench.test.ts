/// <reference types="node" />
/**
 * bench:field-resolve (#421; T28 §7): 1 000 fields against 32 overrides (4 by regex), warm, at
 * most 2 ms median on the main thread; the regexes compile once per field configuration.
 *
 * Made robust to a loaded host by #598 without loosening the budget: the samples are CPU time
 * (no wait for a core), taken after a warm-up and as the mean of a batch (the clock's ~1 ms step
 * no longer decides the result), and the median of them is checked. A regression of the resolver
 * itself still moves every sample, so the median still fails it.
 */
import { describe, expect, it } from 'vitest';
import type { PanelVis } from '../api/types';
import { resolveFields, type FieldInfo } from './fields';

type Override = NonNullable<NonNullable<PanelVis['fields']>['overrides']>[number];

/** T28 §7: the main thread's time for one resolve, unchanged by #598. */
const BUDGET_MS = 2;
/** Untimed calls before the first sample, past V8's tier-up. */
const WARM = 50;
/** Calls per timed sample, so that the CPU clock's ~1 ms step is ≤ 0.1 ms per call. */
const BATCH = 10;
/** Timed samples; the median is checked. */
const SAMPLES = 15;

describe('bench:field-resolve', () => {
  it('1 000 fields × 32 overrides in ≤ 2 ms (median, warm)', () => {
    const fields: FieldInfo[] = Array.from({ length: 1000 }, (_, i) => ({
      key: i.toString(16).padStart(16, '0'),
      shownName: `${i % 2 === 0 ? 'rx' : 'tx'}${String(i)}`,
      labelText: `net{iface="${String(i)}"}`,
      labels: { iface: String(i) },
      type: 'number',
      source: { ref: i % 3 === 0 ? 'B' : 'A', rateApplied: i % 5 === 0 },
    }));
    const overrides: Override[] = Array.from({ length: 32 }, (_, i): Override => {
      if (i < 4) {
        const patterns = ['^rx.*', 'tx[0-9]+', '(rx|tx)1\\d{2}', '.*9$'];
        return { match: { by: 'regex', pattern: patterns[i] ?? '' }, set: { decimals: i } };
      }
      if (i < 20)
        return { match: { by: 'name', name: `rx${String(i * 7)}` }, set: { noValue: 'n/a' } };
      if (i < 26) return { match: { by: 'query', ref: 'B' }, set: { unit: { id: 'bytes' } } };
      return { match: { by: 'type', type: 'number' }, set: { min: 0, max: 100 + i } };
    });
    const vis: PanelVis = { kind: 'line', unit: { id: 'bits' }, fields: { overrides } };
    const r = resolveFields(vis, 'line', fields);
    expect(r).toHaveLength(1000);
    expect(r[0]?.decimals).toBe(0);
    // The main thread's CPU time (`threadCpuUsage`, as `barchart.perf.test.ts`): time spent
    // waiting for a core on a loaded host does not count.
    const cpuMs = (): number => {
      const u = process.threadCpuUsage();
      return (u.user + u.system) / 1000;
    };
    // Warm (#598): the first calls run while V8 still tiers `resolveFields` up, at 2–4 ms each, so
    // `WARM` calls are made before any is timed; the steady state is what the panel pays per run.
    for (let k = 0; k < WARM; k++) resolveFields(vis, 'line', fields);
    // The thread CPU clock moves in steps of about 1 ms on Linux, as large as the budget's margin:
    // one call reads 1 or 2 ms (or 3 when a step lands inside it) for the same work. So each sample
    // times `BATCH` calls and takes their mean; the step is then at most 1/`BATCH` ms per call.
    const times: number[] = [];
    for (let k = 0; k < SAMPLES; k++) {
      const t0 = cpuMs();
      for (let j = 0; j < BATCH; j++) resolveFields(vis, 'line', fields);
      times.push((cpuMs() - t0) / BATCH);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(SAMPLES / 2)] ?? Infinity;
    console.info(`bench:field-resolve median ${median.toFixed(3)} ms per call`);
    expect(median).toBeLessThanOrEqual(BUDGET_MS);
  });
});
