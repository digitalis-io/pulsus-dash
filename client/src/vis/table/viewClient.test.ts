/**
 * T03-026 (ADR-0042): the table view's default environment starts its worker through the
 * application worker policy, by name.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { manyHosts } from '../../dev/tableSynth';
import { DEFAULT_TABLE_OPTIONS, tableModel } from './model';
import { NO_QUERY } from './view';
import { disposeTableView, runTableView, setTableViewEnv } from './viewClient';

const spawned = vi.hoisted(() => [] as string[]);

vi.mock('../../workers/policy', () => ({
  spawnAppWorker: (name: string) => {
    spawned.push(name);
    return {
      postMessage: () => undefined,
      onmessage: null,
      onerror: null,
      terminate: () => undefined,
    };
  },
}));

const CTX = { unit: { kind: 'none' } as const, thresholds: null, legendFormat: null };

afterEach(() => {
  disposeTableView('p');
  setTableViewEnv(null);
});

describe('table view worker (T03-026)', () => {
  it('the default environment spawns the table worker by name', () => {
    setTableViewEnv(null);
    const m = tableModel(manyHosts(5000), null, DEFAULT_TABLE_OPTIONS, CTX);
    void runTableView('p', m, NO_QUERY, new AbortController().signal).catch(() => undefined);
    expect(spawned).toEqual(['table']);
  });
});
