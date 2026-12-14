import { describe, expect, it } from 'vitest';
import { backtestKind } from '../pages/board/backtestView';
import { rulePanel } from './rulePanel';

describe('rulePanel (#627 §3.4, ALR-099)', () => {
  it('is a line panel titled as the rule, sized as the server’s new panel', () => {
    const p = rulePanel('checkout 5xx ratio');
    expect(p.vis.kind).toBe('line');
    expect(p.title).toBe('checkout 5xx ratio');
    expect(p.id).toBe('rule');
    expect(p.grid).toEqual({ x: 0, y: 0, w: 12, h: 8 });
    expect(backtestKind(rulePanel('checkout 5xx ratio'), null)).toEqual({
      kind: 'line',
      overTime: false,
    });
  });
});
