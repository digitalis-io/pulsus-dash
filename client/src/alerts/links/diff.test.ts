/** The token diff of a link's two sides (#674 §3.3; ALR-096 AC 2). */
import { describe, expect, it } from 'vitest';
import { textDiff } from './diff';

describe('textDiff (#674 §3.3)', () => {
  it('a changed range: the deleted and the added token around what is the same', () => {
    const d = textDiff('rate(x[5m])', 'rate(x[1m])');
    expect(d.rule).toEqual([
      { kind: 'same', text: 'rate(x[' },
      { kind: 'del', text: '5m' },
      { kind: 'same', text: '])' },
    ]);
    expect(d.panel).toEqual([
      { kind: 'same', text: 'rate(x[' },
      { kind: 'add', text: '1m' },
      { kind: 'same', text: '])' },
    ]);
  });

  it('equal texts are one same part', () => {
    expect(textDiff('sum(up)', 'sum(up)')).toEqual({
      rule: [{ kind: 'same', text: 'sum(up)' }],
      panel: [{ kind: 'same', text: 'sum(up)' }],
    });
  });

  it('past 4 M token pairs: the whole text deleted and added', () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${String(i)}`).join(' ');
    const b = Array.from({ length: 3000 }, (_, i) => `b${String(i)}`).join(' ');
    expect(textDiff(a, b)).toEqual({
      rule: [{ kind: 'del', text: a }],
      panel: [{ kind: 'add', text: b }],
    });
  });
});
