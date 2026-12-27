/** The report's ranks and its limit (#888; review r2 B9). */
import { describe, expect, it } from 'vitest';
import { makeReport, MAX_REPORT_BYTES, note, ordered, verdictOf, type PanelReport } from './report';

const panel = (over: Partial<PanelReport>): PanelReport => ({
  source: '1',
  title: 'P',
  kind: 'stat',
  target: ['p1'],
  verdict: 'exact',
  notes: [],
  ...over,
});

describe('ranks', () => {
  it('only a value that may differ makes a panel approximated', () => {
    const [look, info] = [note('panelDescription', '', { text: 'x' }), note('bareSelector', '')];
    expect(verdictOf([])).toBe('exact');
    expect(verdictOf([look, info])).toBe('exact');
    expect(verdictOf([look, note('repeat', '', { name: 'v' })])).toBe('approximated');
    expect(
      verdictOf([note('repeat', '', { name: 'v' }), note('refused', '', { error: 'x' })]),
    ).toBe('missing');
  });

  it('worst first, each once', () => {
    const notes = [
      note('bareSelector', '/a'),
      note('panelDescription', '/a', { text: 'x' }),
      note('repeat', '/a', { name: 'v' }),
      note('bareSelector', '/a'),
    ];
    expect(ordered(notes).map((n) => n.level)).toEqual(['approximated', 'look', 'info']);
  });

  it('exact panels with a lost detail are counted apart', () => {
    const lost = panel({ notes: [note('panelDescription', '', { text: 'x' })] });
    const r = makeReport(
      [],
      [],
      [
        panel({}),
        lost,
        panel({ verdict: 'approximated', notes: lost.notes }),
        panel({ verdict: 'missing' }),
      ],
    );
    expect([r.verdicts, r.look]).toEqual([{ exact: 2, approximated: 1, missing: 1 }, 1]);
  });
});

describe('the limit', () => {
  const size = (v: unknown): number => new TextEncoder().encode(JSON.stringify(v)).length;

  it('drops the longest queries first, and says how many', () => {
    const queries = [1, 2, 3].map((n) => 'é'.repeat(n * 50_000));
    const r = makeReport(
      [],
      [],
      [
        panel({ queries: [queries[2] ?? '', 'short'] }),
        panel({ queries: [queries[1] ?? '', queries[0] ?? ''] }),
      ],
    );
    expect(size(r)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(r.cut).toBe(1);
    expect(r.panels.map((p) => p.queries?.map((q) => q.length))).toEqual([[5], [100_000, 50_000]]);
  });

  it('then lesser notes, never the reason why a panel is approximated', () => {
    const notes = [
      note('repeat', '', { name: 'v' }),
      ...Array.from({ length: 8 }, (_, i) =>
        note('panelDescription', '', { text: `${String(i)}${'x'.repeat(299)}` }),
      ),
      note('bareSelector', ''),
    ];
    const r = makeReport(
      [],
      [],
      Array.from({ length: 200 }, () => panel({ verdict: 'approximated', notes })),
    );
    expect(size(r)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(r.panels.every((p) => p.notes[0]?.code === 'repeat')).toBe(true);
    expect(r.cut).toBeGreaterThan(0);
  });

  it('an argument is cut, and holds no text that the server refuses', () => {
    const n = note('panelDescription', '', {
      text: 'y'.repeat(400),
      other: 'a\u0000\ud800b',
      n: 3,
    });
    expect(n.args).toEqual({ text: `${'y'.repeat(300)}…`, other: 'a\ufffdb', n: 3 });
  });
});
