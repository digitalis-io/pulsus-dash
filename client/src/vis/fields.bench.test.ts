/// <reference types="node" />
/**
 * bench:field-resolve (#421; T28 §7): 1 000 fields against 32 overrides (4 by regex), warm, at
 * most 2 ms median on the main thread; the regexes compile once per field configuration.
 */
import { describe, expect, it } from 'vitest';
import type { PanelVis } from '../api/types';
import { resolveFields, type FieldInfo } from './fields';

type Override = NonNullable<NonNullable<PanelVis['fields']>['overrides']>[number];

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
    const times: number[] = [];
    for (let k = 0; k < 15; k++) {
      const t0 = cpuMs();
      resolveFields(vis, 'line', fields);
      times.push(cpuMs() - t0);
    }
    times.sort((a, b) => a - b);
    console.info(`bench:field-resolve median ${String(times[7])} ms`);
    expect(times[7]).toBeLessThanOrEqual(2);
  });
});
