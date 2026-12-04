/** Detach (ALR-101, #526 §4.4): the spec without the board panel's link, every other link kept. */
import { describe, expect, it } from 'vitest';
import type { AlertRuleSpec } from './spec';
import { detachFromPanel } from './linkIntent';

const link = (board: string, panel: string) => ({
  board,
  panel,
  refs: ['A'],
  origin: false,
  source: { boardVersion: 1, queryHash: 'sha256:00' },
});

describe('detach from panel', () => {
  it('drops only that board panel’s link', () => {
    const spec = {
      title: 't',
      links: [link('b-1', 'p-1'), link('b-1', 'p-2'), link('b-2', 'p-1')],
    } as unknown as AlertRuleSpec;
    const out = detachFromPanel(spec, 'b-1', 'p-1');
    expect(out.links?.map((l) => `${l.board}/${l.panel}`)).toEqual(['b-1/p-2', 'b-2/p-1']);
    expect(spec.links).toHaveLength(3);
  });

  it('omits links when the last goes', () => {
    const spec = { title: 't', links: [link('b-1', 'p-1')] } as unknown as AlertRuleSpec;
    expect('links' in detachFromPanel(spec, 'b-1', 'p-1')).toBe(false);
  });
});
