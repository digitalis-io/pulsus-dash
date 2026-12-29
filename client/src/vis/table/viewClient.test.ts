/**
 * T03-026 (ADR-0042): the table view's default environment starts its worker through the
 * application worker policy, by name.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { manyHosts } from '../../dev/tableSynth';
import { withFormats } from './columns';
import { DEFAULT_TABLE_OPTIONS, tableModel } from './model';
import { NO_QUERY } from './view';
import { disposeTableView, runTableView, setTableViewEnv } from './viewClient';

const spawned = vi.hoisted(() => [] as string[]);
const posted = vi.hoisted(() => [] as string[]);

vi.mock('../../workers/policy', () => ({
  spawnAppWorker: (name: string) => {
    spawned.push(name);
    return {
      postMessage: (m: { type: string }) => {
        posted.push(m.type);
      },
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

  it('new names over the same rows send no rows again (#888)', () => {
    setTableViewEnv(null);
    posted.length = 0;
    const m = tableModel(manyHosts(5000), null, DEFAULT_TABLE_OPTIONS, CTX);
    const named = withFormats(
      m,
      {
        kind: 'table',
        fields: {
          overrides: [{ match: { by: 'name', name: 'Value' }, set: { displayName: 'CPU' } }],
        },
      },
      [{ ref: 'A', rateApplied: false }],
    );
    for (const x of [m, named])
      void runTableView('p', x, NO_QUERY, new AbortController().signal).catch(() => undefined);
    expect(posted).toEqual(['model', 'view', 'view']);
  });
});

it('a mapping added over the same rows sends the new states, once (#423)', () => {
  setTableViewEnv(null);
  posted.length = 0;
  const m = tableModel(manyHosts(5000), null, DEFAULT_TABLE_OPTIONS, CTX);
  const mapped = (displayName: string) =>
    withFormats(
      m,
      {
        kind: 'table',
        fields: {
          overrides: [
            {
              match: { by: 'name', name: 'Value' },
              set: {
                displayName,
                mappings: [
                  {
                    match: { kind: 'range', gte: 0 },
                    colour: { role: 'state', state: 'failing' },
                  },
                ],
              },
            },
          ],
        },
      },
      [{ ref: 'A', rateApplied: false }],
    );
  for (const x of [m, mapped('CPU'), mapped('Load')])
    void runTableView(
      'p',
      x,
      { ...NO_QUERY, issuesOnly: true },
      new AbortController().signal,
    ).catch(() => undefined);
  // Another name over the same mapped cells is the same model.
  expect(posted).toEqual(['model', 'view', 'model', 'view', 'view']);
});
